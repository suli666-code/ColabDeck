import crypto from 'node:crypto';
import type { CudaProcessInfo, DriveMountTimings, GpuDeviceMetrics } from '@colab-deck/shared';
import WebSocket from 'ws';
import { getProxyAgentForUrl } from '../utils/network-proxy.js';
import { ColabApiError } from './errors.js';
import {
  buildCreateDirectoryScript,
  buildDeletePathRecursiveScript,
  buildExtractTarGzScript,
  buildMoveFileScript,
  buildRenamePathScript,
} from './kernel-scripts/fs-archive-py.js';
import {
  buildCollectDeepTelemetryScript,
  buildKillProcessScript,
} from './kernel-scripts/telemetry-process-py.js';
import {
  buildDisableTmuxStatusBarScript,
  buildIsolateTmuxClientScript,
  buildKillTmuxSessionScript,
  buildListTmuxClientsScript,
  TMUX_READY_MARKER,
} from './kernel-scripts/tmux-py.js';
import {
  buildEnsurePersistentWorkspaceScript,
  buildOAuthDriveMountScript,
  buildRcloneDriveMountScript,
  buildUnmountManagedDriveScript,
  OAUTH_MOUNT_MARKER,
  PERSISTENT_WORKSPACE_SETUP_PY,
  RCLONE_MOUNT_MARKER,
} from './kernel-scripts/workspace-drive-py.js';
import { safeCloseWebSocket } from './ws-utils.js';

export { PERSISTENT_WORKSPACE_SETUP_PY };

export type EphemeralAuthType = 'dfs_ephemeral' | 'auth_user_ephemeral';

interface JupyterMessage {
  header: {
    msg_id: string;
    session: string;
    username: string;
    date: string;
    msg_type: string;
    version: string;
  };
  parent_header: Record<string, unknown>;
  metadata: Record<string, unknown>;
  content: Record<string, unknown>;
  buffers?: unknown[];
  channel?: string;
}

interface PendingExecution {
  resolve: (result: { stdout: string; stderr: string; error?: string }) => void;
  reject: (err: Error) => void;
  stdoutChunks: string[];
  stderrChunks: string[];
  hasActivity: boolean;
  idle?: boolean;
  reply?: { error?: string };
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
  onColabAuthRequest?: (colabMsgId: number, authType: EphemeralAuthType) => void;
  timer?: NodeJS.Timeout;
}

export interface DeepTelemetryResult {
  cpuUtilPct?: number;
  gpus: GpuDeviceMetrics[];
  processes: CudaProcessInfo[];
  helperPid: number;
  hasActiveWorkload: boolean;
}

function toWebSocketUrl(baseUrl: string, pathSuffix: string): string {
  const url = new URL(baseUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const cleanBase = url.toString().replace(/\/$/, '');
  return `${cleanBase}${pathSuffix}`;
}

export class HelperKernelSession {
  readonly runtimeId: string;
  private baseUrl: string;
  private proxyToken: string;
  private kernelId: string | null = null;
  private jupyterSessionId: string | null = null;
  private ws: WebSocket | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private sessionId = crypto.randomUUID();
  private helperPid: number | null = null;
  private connectPromise: Promise<void> | null = null;
  private closed = false;
  private priorityLocks = 0;
  private tmuxPreconfigured = false;
  private readonly tmuxPreconfiguredWaiters = new Set<() => void>();
  private pendingExecutions = new Map<string, PendingExecution>();
  private readonly handshakeTimeoutMs: number;

  constructor(params: {
    runtimeId: string;
    baseUrl: string;
    proxyToken: string;
    handshakeTimeoutMs?: number;
  }) {
    this.runtimeId = params.runtimeId;
    this.baseUrl = params.baseUrl.replace(/\/$/, '');
    this.proxyToken = params.proxyToken;
    this.handshakeTimeoutMs = params.handshakeTimeoutMs ?? 15_000;
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    return {
      'X-Colab-Runtime-Proxy-Token': this.proxyToken,
      'X-Colab-Client-Agent': 'vscode',
      ...extra,
    };
  }

  private clearPingTimer(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  syncAuth(baseUrl: string, proxyToken: string): boolean {
    const normalizedBase = baseUrl.replace(/\/$/, '');
    const changed = this.baseUrl !== normalizedBase || this.proxyToken !== proxyToken;
    this.baseUrl = normalizedBase;
    this.proxyToken = proxyToken;
    return changed;
  }

  isIdleOpen(): boolean {
    return Boolean(
      this.ws &&
        this.ws.readyState === WebSocket.OPEN &&
        this.pendingExecutions.size === 0,
    );
  }

  acquirePriorityLock(): () => void {
    this.priorityLocks += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.priorityLocks = Math.max(0, this.priorityLocks - 1);
    };
  }

  isBusy(): boolean {
    return this.priorityLocks > 0 || this.pendingExecutions.size > 0;
  }

  private notifyTmuxPreconfigured(): void {
    this.tmuxPreconfigured = true;
    for (const resolve of Array.from(this.tmuxPreconfiguredWaiters)) {
      this.tmuxPreconfiguredWaiters.delete(resolve);
      resolve();
    }
  }

  waitForTmuxPreconfigured(timeoutMs: number): Promise<void> {
    if (this.tmuxPreconfigured || this.closed) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.tmuxPreconfiguredWaiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, Math.max(0, timeoutMs));
      timer.unref?.();
      this.tmuxPreconfiguredWaiters.add(done);
    });
  }

  private async createKernel(): Promise<void> {
    if (this.closed) throw new Error('Helper kernel closed');
    try {
      const sessRes = await fetch(`${this.baseUrl}/api/sessions`, {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          path: '__colabdeck_helper__.ipynb',
          name: '__colabdeck_helper__.ipynb',
          type: 'notebook',
          kernel: { name: 'python3' },
        }),
      });
      if (sessRes.ok) {
        const created = (await sessRes.json()) as { id?: string; kernel?: { id?: string } };
        if (created.kernel?.id) {
          this.jupyterSessionId = created.id ?? null;
          this.kernelId = created.kernel.id;
          return;
        }
      }
    } catch {
      // Fall back to direct /api/kernels creation if /api/sessions is unavailable
    }

    let lastStatus = 500;
    let lastErr: unknown = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (this.closed) throw new Error('Helper kernel closed');
      try {
        const res = await fetch(`${this.baseUrl}/api/kernels`, {
          method: 'POST',
          headers: this.headers({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ name: 'python3' }),
        });
        if (res.ok) {
          const created = (await res.json()) as { id: string };
          this.jupyterSessionId = null;
          this.kernelId = created.id;
          return;
        }
        lastStatus = res.status;
        if (res.status < 500 || attempt === 2) {
          throw new ColabApiError(
            res.status === 404 ? 'RUNTIME_NOT_FOUND' : 'INTERNAL_ERROR',
            `Failed to start helper kernel: HTTP ${res.status}`,
            res.status,
          );
        }
      } catch (err) {
        if (err instanceof ColabApiError) {
          throw err;
        }
        lastErr = err;
        if (attempt === 2) {
          throw err;
        }
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 500 * (attempt + 1));
        timer.unref?.();
      });
    }

    throw lastErr instanceof Error
      ? lastErr
      : new ColabApiError(
          'INTERNAL_ERROR',
          `Failed to start helper kernel: HTTP ${lastStatus}`,
          lastStatus,
        );
  }

  async ensureConnected(): Promise<void> {
    if (this.closed) throw new Error('Helper kernel closed');
    if (this.connectPromise) {
      return this.connectPromise;
    }
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.kernelId) {
      return;
    }

    this.connectPromise = (async () => {
      try {
        if (this.kernelId) {
          try {
            await this.openChannelSocket();
            return;
          } catch {
            // Stale kernelId or rejected WS upgrade: discard and allocate a fresh kernel
            this.kernelId = null;
            this.jupyterSessionId = null;
          }
        }

        await this.createKernel();
        await this.openChannelSocket();
      } finally {
        this.connectPromise = null;
      }
    })();

    return this.connectPromise;
  }

  private async openChannelSocket(): Promise<void> {
    if (this.closed) throw new Error('Helper kernel closed');
    if (!this.kernelId) {
      throw new Error('Missing kernelId');
    }
    this.clearPingTimer();
    if (this.ws) {
      safeCloseWebSocket(this.ws, 'close');
      this.ws = null;
    }

    const wsUrl = toWebSocketUrl(
      this.baseUrl,
      `/api/kernels/${encodeURIComponent(this.kernelId)}/channels?session_id=${encodeURIComponent(this.sessionId)}`,
    );

    const ws = new WebSocket(wsUrl, {
      headers: this.headers(),
      agent: getProxyAgentForUrl(wsUrl),
    });

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const handshakeTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        safeCloseWebSocket(ws, 'terminate');
        reject(new Error('Helper kernel WebSocket handshake timed out'));
      }, this.handshakeTimeoutMs);
      handshakeTimer.unref?.();

      const onOpen = () => {
        if (settled) return;
        settled = true;
        clearTimeout(handshakeTimer);
        resolve();
      };
      const onError = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(handshakeTimer);
        ws.removeListener('open', onOpen);
        safeCloseWebSocket(ws, 'terminate');
        reject(err);
      };
      ws.once('open', onOpen);
      ws.on('error', onError);
    });

    if (this.closed) {
      safeCloseWebSocket(ws, 'close');
      throw new Error('Helper kernel closed');
    }
    ws.on('message', (raw) => {
      if (this.ws !== ws) return;
      try {
        const text = typeof raw === 'string' ? raw : raw.toString('utf8');
        const msg = JSON.parse(text) as JupyterMessage;
        this.handleIncomingMessage(msg);
      } catch {
        // Ignore malformed frame
      }
    });

    ws.on('close', (code, reasonBuf) => {
      if (this.ws !== ws) return;
      this.clearPingTimer();
      this.ws = null;
      const reason = typeof reasonBuf === 'string' ? reasonBuf : reasonBuf?.toString('utf8') || '';
      const detail = reason ? `code=${code}, reason=${reason}` : `code=${code}`;
      for (const [, pending] of this.pendingExecutions) {
        if (pending.timer) clearTimeout(pending.timer);
        const err = new Error(`Helper kernel WebSocket closed (${detail})`) as Error & {
          wsClosedWithoutActivity?: boolean;
        };
        err.wsClosedWithoutActivity = !pending.hasActivity;
        pending.reject(err);
      }
      this.pendingExecutions.clear();
    });

    this.ws = ws;
    this.pingTimer = setInterval(() => {
      if (this.ws === ws && ws.readyState === WebSocket.OPEN) {
        try {
          ws.ping();
        } catch {
          // Ignore ping error on closing socket
        }
      }
    }, 25_000);
    this.pingTimer.unref?.();
  }

  async updateProxyToken(newToken: string, newBaseUrl?: string): Promise<void> {
    this.proxyToken = newToken;
    if (newBaseUrl) {
      this.baseUrl = newBaseUrl.replace(/\/$/, '');
    }
    if (this.pendingExecutions.size > 0) {
      return;
    }
    if (this.kernelId) {
      if (this.connectPromise) {
        await this.connectPromise.catch(() => undefined);
      }
      const p = (async () => {
        try {
          await this.openChannelSocket();
        } catch {
          this.kernelId = null;
          this.jupyterSessionId = null;
          await this.createKernel();
          await this.openChannelSocket();
        }
      })().finally(() => {
        if (this.connectPromise === p) {
          this.connectPromise = null;
        }
      });
      this.connectPromise = p;
      await p;
    }
  }

  private createHeader(msgType: string, version = '5.2'): JupyterMessage['header'] {
    return {
      msg_id: crypto.randomUUID(),
      session: this.sessionId,
      username: 'username',
      date: new Date().toISOString(),
      msg_type: msgType,
      version,
    };
  }

  private sendMessage(msg: JupyterMessage): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('Helper kernel WebSocket is not open');
    }
    this.ws.send(JSON.stringify({ buffers: [], ...msg }));
  }

  private handleIncomingMessage(msg: JupyterMessage): void {
    const msgType = msg.header?.msg_type;
    const parentId = String(msg.parent_header?.msg_id || '');

    if (msgType === 'colab_request') {
      const reqType = String(
        msg.metadata?.colab_request_type ?? msg.content?.colab_request_type ?? '',
      );
      const rawMsgId = msg.metadata?.colab_msg_id ?? msg.content?.colab_msg_id;
      const colabMsgId = typeof rawMsgId === 'number' ? rawMsgId : Number(rawMsgId);
      const req = (msg.content?.request ?? msg.content) as Record<string, unknown> | undefined;
      const rawAuthType = String(req?.authType ?? msg.content?.authType ?? '');

      let targetPending = parentId ? this.pendingExecutions.get(parentId) : undefined;
      if (!targetPending) {
        for (const candidate of this.pendingExecutions.values()) {
          if (candidate.onColabAuthRequest) {
            targetPending = candidate;
            break;
          }
        }
      }

      if (
        targetPending?.onColabAuthRequest &&
        Number.isFinite(colabMsgId) &&
        (reqType === 'request_auth' ||
          rawAuthType === 'dfs_ephemeral' ||
          rawAuthType === 'auth_user_ephemeral')
      ) {
        targetPending.hasActivity = true;
        const authType: EphemeralAuthType =
          rawAuthType === 'auth_user_ephemeral' ? 'auth_user_ephemeral' : 'dfs_ephemeral';
        targetPending.onColabAuthRequest(colabMsgId, authType);
      }
      return;
    }

    const pending = this.pendingExecutions.get(parentId);
    if (!pending) return;

    if (msgType === 'status') {
      pending.hasActivity = true;
      if (msg.content?.execution_state === 'idle') {
        pending.idle = true;
        this.finishExecution(parentId, pending);
      }
      return;
    }

    if (msgType === 'stream') {
      pending.hasActivity = true;
      const name = String(msg.content?.name || 'stdout');
      const text = String(msg.content?.text || '');
      if (name === 'stderr') {
        pending.stderrChunks.push(text);
        pending.onStderr?.(text);
      } else {
        if (text.includes(TMUX_READY_MARKER)) {
          this.notifyTmuxPreconfigured();
        }
        pending.stdoutChunks.push(text);
        pending.onStdout?.(text);
      }
      return;
    }

    if (msgType === 'execute_result' || msgType === 'display_data') {
      pending.hasActivity = true;
      const data = msg.content?.data as Record<string, unknown> | undefined;
      const text = data?.['text/plain'];
      if (typeof text === 'string' && text.length > 0) {
        pending.stdoutChunks.push(`${text}\n`);
        pending.onStdout?.(`${text}\n`);
      }
      return;
    }

    if (msgType === 'error') {
      pending.hasActivity = true;
      const ename = String(msg.content?.ename || 'Error');
      const evalue = String(msg.content?.evalue || '');
      const errLine = `${ename}: ${evalue}`;
      pending.stderrChunks.push(`${errLine}\n`);
      pending.onStderr?.(`${errLine}\n`);
      return;
    }

    if (msgType === 'execute_reply') {
      pending.hasActivity = true;
      const status = String(msg.content?.status || 'ok');
      pending.reply = {
        error: status === 'ok' ? undefined : String(msg.content?.evalue || `Execution ${status}`),
      };
      if (status === 'aborted' || status === 'abort') pending.idle = true;
      this.finishExecution(parentId, pending);
    }
  }

  private finishExecution(id: string, pending: PendingExecution): void {
    if (!pending.idle || !pending.reply) return;
    this.pendingExecutions.delete(id);
    if (pending.timer) clearTimeout(pending.timer);
    pending.resolve({
      stdout: pending.stdoutChunks.join(''),
      stderr: pending.stderrChunks.join(''),
      error: pending.reply.error,
    });
  }

  sendColabInputReply(colabMsgId: number, payload?: { error?: string }): void {
    const value: { type: 'colab_reply'; colab_msg_id: number; error?: string } = {
      type: 'colab_reply',
      colab_msg_id: colabMsgId,
      ...(payload?.error ? { error: payload.error } : {}),
    };
    this.sendMessage({
      header: this.createHeader('input_reply', '5.0'),
      parent_header: {},
      metadata: {},
      channel: 'stdin',
      buffers: [],
      content: { value },
    });
  }

  private async runExecuteOnce(
    code: string,
    options: {
      onStdout?: (chunk: string) => void;
      onStderr?: (chunk: string) => void;
      onColabAuthRequest?: (colabMsgId: number, authType: EphemeralAuthType) => void;
      timeoutMs?: number;
    },
  ): Promise<{ stdout: string; stderr: string; error?: string }> {
    await this.ensureConnected();
    const header = this.createHeader('execute_request', '5.2');
    const timeoutMs = options.timeoutMs ?? 60_000;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingExecutions.delete(header.msg_id);
        reject(new Error(`Helper kernel execution timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();

      this.pendingExecutions.set(header.msg_id, {
        resolve,
        reject,
        stdoutChunks: [],
        stderrChunks: [],
        hasActivity: false,
        onStdout: options.onStdout,
        onStderr: options.onStderr,
        onColabAuthRequest: options.onColabAuthRequest,
        timer,
      });

      try {
        this.sendMessage({
          header,
          parent_header: {},
          metadata: {},
          channel: 'shell',
          buffers: [],
          content: {
            code,
            silent: false,
            store_history: false,
            user_expressions: {},
            allow_stdin: true,
            stop_on_error: false,
          },
        });
      } catch (err) {
        this.pendingExecutions.delete(header.msg_id);
        clearTimeout(timer);
        const sendErr = err instanceof Error ? err : new Error(String(err));
        (sendErr as Error & { wsClosedWithoutActivity?: boolean }).wsClosedWithoutActivity = true;
        reject(sendErr);
      }
    });
  }

  async executePython(
    code: string,
    options: {
      onStdout?: (chunk: string) => void;
      onStderr?: (chunk: string) => void;
      onColabAuthRequest?: (colabMsgId: number, authType: EphemeralAuthType) => void;
      timeoutMs?: number;
    } = {},
  ): Promise<{ stdout: string; stderr: string; error?: string }> {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await this.runExecuteOnce(code, options);
      } catch (err) {
        const closedBeforeActivity = Boolean(
          err &&
            typeof err === 'object' &&
            (err as { wsClosedWithoutActivity?: boolean }).wsClosedWithoutActivity,
        );
        if (attempt === 0 && closedBeforeActivity) {
          this.clearPingTimer();
          if (this.ws) {
            safeCloseWebSocket(this.ws, 'close');
            this.ws = null;
          }
          this.kernelId = null;
          this.jupyterSessionId = null;
          this.sessionId = crypto.randomUUID();
          await this.ensureConnected();
          continue;
        }
        throw err;
      }
    }
    throw new Error('Helper kernel execution failed');
  }

  private async executeJsonResult<T>(
    script: string,
    timeoutMs: number,
    fallbackError: string,
  ): Promise<T> {
    const res = await this.executePython(script, { timeoutMs });
    const line = res.stdout.trim().split(/\r?\n/).filter(Boolean).pop();
    if (!line) {
      throw new ColabApiError('INTERNAL_ERROR', res.error || res.stderr || fallbackError, 500);
    }
    const parsed = JSON.parse(line) as T;
    if (res.error && typeof parsed === 'object' && parsed !== null && (parsed as { ok?: boolean }).ok) {
      throw new ColabApiError('INTERNAL_ERROR', res.error, 500);
    }
    return parsed;
  }

  async disableTmuxStatusBar(): Promise<{ sessions: number; clients: number } | null> {
    try {
      const res = await this.executePython(buildDisableTmuxStatusBarScript(), { timeoutMs: 10_000 });
      this.notifyTmuxPreconfigured();
      const line = res.stdout.trim().split(/\r?\n/).filter(Boolean).pop();
      if (!line) return null;
      const parsed = JSON.parse(line) as { sessions?: unknown; clients?: unknown };
      if (typeof parsed.sessions === 'number' && typeof parsed.clients === 'number') {
        return { sessions: parsed.sessions, clients: parsed.clients };
      }
      return null;
    } catch {
      return null;
    }
  }

  async listTmuxClients(): Promise<Array<{ tty: string; session: string }>> {
    try {
      const res = await this.executePython(buildListTmuxClientsScript(), { timeoutMs: 6_000 });
      const line = res.stdout.trim().split(/\r?\n/).filter(Boolean).pop();
      if (!line) return [];
      const parsed = JSON.parse(line);
      return Array.isArray(parsed)
        ? parsed.filter(
            (item): item is { tty: string; session: string } =>
              Boolean(item) && typeof item.tty === 'string' && typeof item.session === 'string',
          )
        : [];
    } catch {
      return [];
    }
  }

  async isolateTmuxClient(params: {
    beforeTtys: string[];
    sessionName: string;
    cwd?: string;
  }): Promise<boolean> {
    const safeSession =
      params.sessionName.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48) || 'colabdeck_tab';
    try {
      const script = buildIsolateTmuxClientScript({
        beforeTtys: params.beforeTtys,
        safeSession,
        cwd: params.cwd ?? '',
      });
      const res = await this.executePython(script, { timeoutMs: 8_000 });
      const line = res.stdout.trim().split(/\r?\n/).filter(Boolean).pop();
      if (!line) return false;
      const parsed = JSON.parse(line) as { isolated?: boolean };
      return Boolean(parsed.isolated);
    } catch {
      return false;
    }
  }

  async killTmuxSession(sessionName: string): Promise<void> {
    const safeSession = sessionName.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48);
    if (!safeSession) return;
    await this.executePython(buildKillTmuxSessionScript(safeSession), { timeoutMs: 6_000 }).catch(
      () => undefined,
    );
  }

  async ensurePersistentWorkspace(): Promise<boolean> {
    const res = await this.executePython(buildEnsurePersistentWorkspaceScript(), {
      timeoutMs: 20_000,
    });
    const line = res.stdout.trim().split(/\r?\n/).filter(Boolean).pop();
    if (!line) return false;
    try {
      const parsed = JSON.parse(line) as { ok?: boolean };
      return Boolean(parsed.ok);
    } catch {
      return false;
    }
  }

  async mountOAuthDrive(ini: string): Promise<{
    ok: boolean;
    alreadyMounted?: boolean;
    error?: string;
    code?: string;
    durationMs?: number;
    timingsMs?: DriveMountTimings;
  }> {
    const res = await this.executePython(buildOAuthDriveMountScript(ini), {
      timeoutMs: 120_000,
    });
    const line = res.stdout.split(/\r?\n/).find((s) => s.startsWith(OAUTH_MOUNT_MARKER));
    if (!line) return { ok: false, error: 'Drive 挂载未返回状态' };
    return JSON.parse(line.slice(OAUTH_MOUNT_MARKER.length));
  }

  async mountDriveWithRclone(params: {
    rcloneIni: string;
    timeoutMs?: number;
  }): Promise<{
    ok: boolean;
    alreadyMounted?: boolean;
    code?: string;
    error?: string;
    durationMs?: number;
    timingsMs?: DriveMountTimings;
  }> {
    try {
      const res = await this.executePython(buildRcloneDriveMountScript(params.rcloneIni), {
        timeoutMs: params.timeoutMs ?? 150_000,
      });
      const line = [...res.stdout.split(/\r?\n/)]
        .reverse()
        .find((l) => l.startsWith(RCLONE_MOUNT_MARKER));
      if (!line) {
        return {
          ok: false,
          code: 'RCLONE_MOUNT_FAILED',
          error: res.error || res.stderr.trim() || 'rclone mount produced no structured result',
        };
      }
      return JSON.parse(line.slice(RCLONE_MOUNT_MARKER.length)) as {
        ok: boolean;
        alreadyMounted?: boolean;
        code?: string;
        error?: string;
        durationMs?: number;
        timingsMs?: DriveMountTimings;
      };
    } catch (err) {
      return {
        ok: false,
        code: 'RCLONE_MOUNT_FAILED',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async unmountManagedDrive(timeoutMs = 8000): Promise<void> {
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    await this.executePython(buildUnmountManagedDriveScript(), { timeoutMs }).catch(
      () => undefined,
    );
  }

  async touchKeepAlive(): Promise<void> {
    await this.ensureConnected();
    if (this.kernelId) {
      await fetch(`${this.baseUrl}/api/kernels/${encodeURIComponent(this.kernelId)}`, {
        headers: this.headers(),
      }).catch(() => undefined);
    }
    await fetch(`${this.baseUrl}/api/sessions`, {
      headers: this.headers(),
    }).catch(() => undefined);
    if (this.pendingExecutions.size === 0) {
      await this.executePython('pass', { timeoutMs: 10_000 }).catch(() => undefined);
    }
  }

  async collectDeepTelemetry(): Promise<DeepTelemetryResult> {
    const res = await this.executePython(buildCollectDeepTelemetryScript(), { timeoutMs: 15_000 });
    const line = res.stdout.trim().split(/\r?\n/).filter(Boolean).pop();
    if (!line) {
      return {
        gpus: [],
        processes: [],
        helperPid: this.helperPid ?? -1,
        hasActiveWorkload: false,
      };
    }
    const parsed = JSON.parse(line) as DeepTelemetryResult;
    this.helperPid = parsed.helperPid;
    return parsed;
  }

  async killProcess(pid: number, signal: 'SIGTERM' | 'SIGKILL'): Promise<void> {
    if (!Number.isInteger(pid) || pid <= 1 || (this.helperPid && pid === this.helperPid)) {
      throw new ColabApiError(
        'VALIDATION_ERROR',
        `Process PID ${pid} is protected and cannot be killed`,
        400,
      );
    }
    const res = await this.executePython(buildKillProcessScript(pid, signal), {
      timeoutMs: 10_000,
    });
    const line = res.stdout.trim().split(/\r?\n/).filter(Boolean).pop();
    if (line) {
      const parsed = JSON.parse(line) as { ok: boolean; error?: string };
      if (!parsed.ok) {
        throw new ColabApiError('VALIDATION_ERROR', parsed.error || `Failed to kill PID ${pid}`, 400);
      }
    }
  }

  async extractTarGzArchive(params: {
    archiveCandidates: string[];
    targetDir: string;
    timeoutMs?: number;
  }): Promise<{ extractedFiles: number }> {
    const parsed = await this.executeJsonResult<{
      ok: boolean;
      extractedFiles?: number;
      error?: string;
    }>(
      buildExtractTarGzScript(params.archiveCandidates, params.targetDir),
      params.timeoutMs ?? 300_000,
      'Remote archive extraction produced no output',
    );
    if (!parsed.ok) {
      throw new ColabApiError(
        'INTERNAL_ERROR',
        parsed.error || 'Remote archive extraction failed',
        500,
      );
    }
    return { extractedFiles: parsed.extractedFiles ?? 0 };
  }

  async deletePathRecursive(params: {
    targetPath: string;
    fallbackCandidates?: string[];
    timeoutMs?: number;
  }): Promise<void> {
    const candidates = Array.from(
      new Set([params.targetPath, ...(params.fallbackCandidates ?? [])].filter(Boolean)),
    );
    const parsed = await this.executeJsonResult<{ ok: boolean; code?: string; error?: string }>(
      buildDeletePathRecursiveScript(candidates),
      params.timeoutMs ?? 60_000,
      'Remote delete produced no output',
    );
    if (!parsed.ok) {
      const isValidation = parsed.code === 'VALIDATION_ERROR';
      throw new ColabApiError(
        isValidation ? 'VALIDATION_ERROR' : 'INTERNAL_ERROR',
        parsed.error || 'Remote delete failed',
        isValidation ? 400 : 500,
      );
    }
  }

  async renamePath(params: {
    oldPath: string;
    newPath: string;
    fallbackOldCandidates?: string[];
    timeoutMs?: number;
  }): Promise<void> {
    const candidates = Array.from(
      new Set([params.oldPath, ...(params.fallbackOldCandidates ?? [])].filter(Boolean)),
    );
    const parsed = await this.executeJsonResult<{ ok: boolean; code?: string; error?: string }>(
      buildRenamePathScript(candidates, params.newPath),
      params.timeoutMs ?? 30_000,
      'Remote rename produced no output',
    );
    if (!parsed.ok) {
      const status =
        parsed.code === 'CONFLICT'
          ? 409
          : parsed.code === 'NOT_FOUND'
            ? 404
            : parsed.code === 'VALIDATION_ERROR'
              ? 400
              : 500;
      const errCode =
        parsed.code === 'CONFLICT' || parsed.code === 'VALIDATION_ERROR'
          ? 'VALIDATION_ERROR'
          : parsed.code === 'NOT_FOUND'
            ? 'RUNTIME_NOT_FOUND'
            : 'INTERNAL_ERROR';
      throw new ColabApiError(errCode, parsed.error || 'Remote rename failed', status);
    }
  }

  async createDirectory(params: { targetPath: string; timeoutMs?: number }): Promise<void> {
    const parsed = await this.executeJsonResult<{ ok: boolean; code?: string; error?: string }>(
      buildCreateDirectoryScript(params.targetPath),
      params.timeoutMs ?? 30_000,
      'Remote mkdir produced no output',
    );
    if (!parsed.ok) {
      const isConflict = parsed.code === 'CONFLICT';
      throw new ColabApiError(
        isConflict ? 'VALIDATION_ERROR' : 'INTERNAL_ERROR',
        parsed.error || 'Remote mkdir failed',
        isConflict ? 409 : 500,
      );
    }
  }

  async moveFile(params: { srcPath: string; dstPath: string; timeoutMs?: number }): Promise<void> {
    const parsed = await this.executeJsonResult<{ ok: boolean; error?: string }>(
      buildMoveFileScript(params.srcPath, params.dstPath),
      params.timeoutMs ?? 60_000,
      'Remote file move produced no output',
    );
    if (!parsed.ok) {
      throw new ColabApiError('INTERNAL_ERROR', parsed.error || 'Remote file move failed', 500);
    }
  }

  async close(opts?: { skipRemoteDelete?: boolean }): Promise<void> {
    this.closed = true;
    this.clearPingTimer();
    this.notifyTmuxPreconfigured();
    for (const [, pending] of this.pendingExecutions) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(new Error('Helper kernel closed'));
    }
    this.pendingExecutions.clear();
    if (this.ws) {
      safeCloseWebSocket(this.ws, 'close');
      this.ws = null;
    }
    const sessId = this.jupyterSessionId;
    const id = this.kernelId;
    this.jupyterSessionId = null;
    this.kernelId = null;
    if (opts?.skipRemoteDelete) {
      return;
    }
    if (sessId) {
      await fetch(`${this.baseUrl}/api/sessions/${encodeURIComponent(sessId)}`, {
        method: 'DELETE',
        headers: this.headers(),
        signal: AbortSignal.timeout(1500),
      }).catch(() => undefined);
    } else if (id) {
      await fetch(`${this.baseUrl}/api/kernels/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: this.headers(),
        signal: AbortSignal.timeout(1500),
      }).catch(() => undefined);
    }
  }
}

export class HelperKernelManager {
  private readonly sessions = new Map<string, HelperKernelSession>();

  getOrCreate(runtimeId: string, baseUrl: string, proxyToken: string): HelperKernelSession {
    const existing = this.sessions.get(runtimeId);
    if (existing) {
      const changed = existing.syncAuth(baseUrl, proxyToken);
      if (changed && existing.isIdleOpen()) {
        void existing.updateProxyToken(proxyToken, baseUrl).catch(() => undefined);
      }
      return existing;
    }
    const session = new HelperKernelSession({ runtimeId, baseUrl, proxyToken });
    this.sessions.set(runtimeId, session);
    return session;
  }

  get(runtimeId: string): HelperKernelSession | undefined {
    return this.sessions.get(runtimeId);
  }

  async updateProxyToken(runtimeId: string, newToken: string, newBaseUrl?: string): Promise<void> {
    const existing = this.sessions.get(runtimeId);
    if (existing) {
      await existing.updateProxyToken(newToken, newBaseUrl);
    }
  }

  async close(runtimeId: string, opts?: { skipRemoteDelete?: boolean }): Promise<void> {
    const existing = this.sessions.get(runtimeId);
    if (existing) {
      this.sessions.delete(runtimeId);
      await existing.close(opts);
    }
  }

  async closeAll(): Promise<void> {
    for (const id of Array.from(this.sessions.keys())) {
      await this.close(id);
    }
  }
}
