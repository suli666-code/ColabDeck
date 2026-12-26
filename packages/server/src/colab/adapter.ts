import crypto from 'node:crypto';
import path from 'node:path';
import type {
  AcceleratorModel,
  BackgroundExecResult,
  CcuInfo,
  DriveChannel,
  DriveEntry,
  DriveMountMethod,
  DriveMountTimings,
  RuntimeInstance,
  RuntimeOwnership,
  RuntimeShape,
  RuntimeSpecInfo,
  RuntimeVariant,
  TelemetrySnapshot,
} from '@colab-deck/shared';
import type { DriveCredentialManager } from '../auth/drive-credentials.js';
import type { AccountManager } from '../auth/manager.js';
import type { ColabDeckDb } from '../db/sqlite.js';
import { ColabApiError } from './errors.js';
import {
  type EphemeralAuthType,
  type HelperKernelManager,
  PERSISTENT_WORKSPACE_SETUP_PY,
} from './helper-kernel.js';
import { TMUX_MOUNT_GUARD_PY } from './kernel-scripts/tmux-py.js';
import { assertDeletablePath, assertMutablePath, assertSafeRemotePath, assertValidEntryName } from './path-guard.js';
import { ContentsDeleteError, ContentsHttpError, type RuntimeProxyClient } from './runtime-proxy.js';
import {
  createJupyterTerminalUpstream,
  createLiveColabTtyUpstream,
  type OpenTerminalUpstreamOptions,
  type TerminalUpstreamHandle,
} from './terminal-bridge.js';
import type { ColabV1Client } from './v1-client.js';
import type { ColabRuntimeRecord, ColabV2Client } from './v2-client.js';

export interface DiscoveredRuntimeRecord extends ColabRuntimeRecord {
  ownershipHint?: RuntimeOwnership;
}

export interface DriveMountCallbacks {
  onAuthRequired: (
    consentUrl: string,
    meta?: { fallbackFromRclone?: boolean; fallbackReason?: string },
  ) => void;
  onMounted: (method?: DriveMountMethod, durationMs?: number, timings?: DriveMountTimings) => void;
  onCancelled: () => void;
  onError: (message: string) => void;
}

export interface ColabBackendAdapter {
  readonly isMock: boolean;

  getUserInfo(accountId: string, activeAccelerators: AcceleratorModel[]): Promise<CcuInfo>;
  listRuntimeSpecs(accountId: string): Promise<RuntimeSpecInfo[]>;
  listRuntimes(accountId: string): Promise<DiscoveredRuntimeRecord[]>;
  assignRuntime(
    accountId: string,
    params: {
      variant: RuntimeVariant;
      accelerator: AcceleratorModel;
      shape: RuntimeShape;
      requestId?: string;
    },
  ): Promise<ColabRuntimeRecord>;
  refreshRuntimeConnection(accountId: string, runtimeId: string): Promise<ColabRuntimeRecord>;
  deleteRuntime(
    accountId: string,
    runtimeId: string,
    proxyContext?: { baseUrl: string; proxyToken: string },
  ): Promise<void>;

  onRuntimeConnected?(runtime: RuntimeInstance, proxyToken: string): Promise<void>;
  onRuntimeTokenRefreshed?(runtimeId: string, baseUrl: string, proxyToken: string): Promise<void>;
  onRuntimeDisconnected?(runtimeId: string): Promise<void>;

  getTelemetry(runtimeId: string, mode: 'baseline' | 'deep'): Promise<TelemetrySnapshot>;
  killProcess(runtimeId: string, pid: number, signal: 'SIGTERM' | 'SIGKILL'): Promise<void>;
  touchKeepAlive?(runtimeId: string): Promise<void>;

  mountDrive(runtimeId: string, callbacks: DriveMountCallbacks): Promise<'mounted' | 'auth_required'>;
  probeDriveAuthReady?(runtimeId: string): Promise<boolean>;
  continueDriveAuth(runtimeId: string): Promise<void>;
  cancelDriveAuth(runtimeId: string): Promise<void>;
  onBeforeRuntimeDisconnect?(
    runtimeId: string,
    opts?: { driveMounted?: boolean; driveMountMethod?: DriveMountMethod },
  ): Promise<void>;

  listFiles(params: {
    channel: DriveChannel;
    runtimeId: string;
    dirPath: string;
    query?: string;
  }): Promise<DriveEntry[]>;
  readFile(params: {
    channel: DriveChannel;
    runtimeId: string;
    filePath: string;
  }): Promise<{ buffer: Buffer; mimeType: string }>;
  writeFile(params: {
    channel: DriveChannel;
    runtimeId: string;
    filePath: string;
    content: Buffer;
  }): Promise<void>;
  writeFileStream(params: {
    channel: DriveChannel;
    runtimeId: string;
    filePath: string;
    stream: AsyncIterable<Buffer>;
    totalBytes?: number;
    chunkBytes?: number;
    signal?: AbortSignal;
    onProgress?: (info: {
      bytesTransferred: number;
      chunksCompleted: number;
      chunksTotal: number;
    }) => void;
  }): Promise<void>;
  extractArchive(params: {
    channel: DriveChannel;
    runtimeId: string;
    archivePath: string;
    targetDir: string;
    signal?: AbortSignal;
  }): Promise<{ extractedFiles: number }>;
  deletePath(params: {
    channel: DriveChannel;
    runtimeId: string;
    targetPath: string;
  }): Promise<void>;
  renamePath(params: {
    channel: DriveChannel;
    runtimeId: string;
    oldPath: string;
    newPath: string;
  }): Promise<void>;
  createDirectory(params: {
    channel: DriveChannel;
    runtimeId: string;
    dirPath: string;
  }): Promise<void>;

  openTerminalUpstream(
    runtimeId: string,
    handlers: { onOutput: (data: string) => void; onClose: () => void },
    options?: OpenTerminalUpstreamOptions,
  ): Promise<TerminalUpstreamHandle>;

  executeCommand(
    runtimeId: string,
    params: { command: string; cwd?: string; timeoutMs?: number },
  ): Promise<BackgroundExecResult>;

  archiveRemoteDir(params: {
    channel: DriveChannel;
    runtimeId: string;
    dirPath: string;
  }): Promise<Buffer>;
}

interface PendingLiveDriveMount {
  accountId: string;
  endpoint: string;
  colabMsgId: number;
  authType: EphemeralAuthType;
  callbacks: DriveMountCallbacks;
  completionPromise: Promise<void>;
}

function isFallbackDeletableError(err: unknown): boolean {
  if (
    !(err instanceof ContentsDeleteError) &&
    !(err instanceof Error && err.name === 'ContentsDeleteError')
  ) {
    return false;
  }
  const status = (err as { status?: unknown }).status;
  return status === 400 || status === 500;
}

function isFallbackContentsError(err: unknown): boolean {
  if (!(err instanceof ContentsHttpError) && !(err instanceof Error && 'status' in err)) {
    return false;
  }
  const status = (err as { status?: unknown }).status;
  return status === 400 || status === 403 || status === 404 || status === 405 || status === 500;
}

export class LiveColabAdapter implements ColabBackendAdapter {
  readonly isMock = false;
  private readonly db: ColabDeckDb;
  private readonly accounts: AccountManager;
  private readonly v1: ColabV1Client;
  private readonly v2: ColabV2Client;
  private readonly proxy: RuntimeProxyClient;
  private readonly kernels: HelperKernelManager;
  private readonly driveCredentials?: DriveCredentialManager;
  private readonly pendingDriveMounts = new Map<string, PendingLiveDriveMount>();
  private readonly tmuxCleanupTimers = new Map<string, Set<NodeJS.Timeout>>();
  private readonly terminalOpenedRuntimes = new Set<string>();
  private runtimeAuthResolver?: (runtimeId: string) => {
    accountId: string;
    endpoint: string;
    baseUrl: string;
    proxyToken: string;
  } | null;

  constructor(deps: {
    db: ColabDeckDb;
    accounts: AccountManager;
    v1: ColabV1Client;
    v2: ColabV2Client;
    proxy: RuntimeProxyClient;
    kernels: HelperKernelManager;
    driveCredentials?: DriveCredentialManager;
  }) {
    this.db = deps.db;
    this.accounts = deps.accounts;
    this.v1 = deps.v1;
    this.v2 = deps.v2;
    this.proxy = deps.proxy;
    this.kernels = deps.kernels;
    this.driveCredentials = deps.driveCredentials;
  }

  setRuntimeAuthResolver(
    resolver: (runtimeId: string) => {
      accountId: string;
      endpoint: string;
      baseUrl: string;
      proxyToken: string;
    } | null,
  ): void {
    this.runtimeAuthResolver = resolver;
  }

  private getRuntimeProxyAuth(runtimeId: string): {
    accountId: string;
    endpoint: string;
    baseUrl: string;
    proxyToken: string;
  } {
    const resolved = this.runtimeAuthResolver?.(runtimeId);
    if (resolved) {
      return resolved;
    }
    const row = this.db.getManagedRuntimeRow(runtimeId);
    const proxyToken = this.db.getRuntimeProxyToken(runtimeId);
    if (!row || !proxyToken) {
      throw new ColabApiError('RUNTIME_NOT_FOUND', `Runtime ${runtimeId} not found`, 404);
    }
    return {
      accountId: row.account_id,
      endpoint: row.endpoint,
      baseUrl: row.base_url,
      proxyToken,
    };
  }

  async getUserInfo(accountId: string, activeAccelerators: AcceleratorModel[]): Promise<CcuInfo> {
    const token = await this.accounts.getValidAccessToken(accountId);
    const [usage, tier] = await Promise.allSettled([
      this.v1.getSessionUsage(token, activeAccelerators),
      this.v2.getSubscriptionTier(token),
    ]);
    if (usage.status === 'rejected') {
      // Some clients only have access to the legacy endpoint.
      return this.v1.getUserInfo(token, activeAccelerators);
    }
    return {
      ...usage.value,
      subscriptionTier: tier.status === 'fulfilled'
        ? tier.value
        : this.accounts.getAccount(accountId)?.ccu?.subscriptionTier ?? 'NONE',
    };
  }

  async listRuntimeSpecs(accountId: string): Promise<RuntimeSpecInfo[]> {
    const token = await this.accounts.getValidAccessToken(accountId);
    return this.v2.listRuntimeSpecs(token);
  }

  async listRuntimes(accountId: string): Promise<DiscoveredRuntimeRecord[]> {
    const token = await this.accounts.getValidAccessToken(accountId);
    return this.v2.listRuntimes(token);
  }

  async assignRuntime(
    accountId: string,
    params: {
      variant: RuntimeVariant;
      accelerator: AcceleratorModel;
      shape: RuntimeShape;
      requestId?: string;
    },
  ): Promise<ColabRuntimeRecord> {
    const token = await this.accounts.getValidAccessToken(accountId);
    return this.v2.assignRuntime(token, params);
  }

  async refreshRuntimeConnection(
    accountId: string,
    runtimeId: string,
  ): Promise<ColabRuntimeRecord> {
    const token = await this.accounts.getValidAccessToken(accountId);
    return this.v2.getRuntime(token, runtimeId);
  }

  private clearTmuxCleanupTimers(runtimeId: string): void {
    const timers = this.tmuxCleanupTimers.get(runtimeId);
    if (!timers) return;
    for (const timer of timers) {
      clearTimeout(timer);
    }
    this.tmuxCleanupTimers.delete(runtimeId);
  }

  async deleteRuntime(
    accountId: string,
    runtimeId: string,
    _proxyContext?: { baseUrl: string; proxyToken: string },
  ): Promise<void> {
    const token = await this.accounts.getValidAccessToken(accountId);
    await this.kernels.close(runtimeId, { skipRemoteDelete: true });
    await this.v2.deleteRuntime(token, runtimeId);
  }

  async onRuntimeConnected(runtime: RuntimeInstance, proxyToken: string): Promise<void> {
    const session = this.kernels.getOrCreate(runtime.id, runtime.baseUrl, proxyToken);
    await session.ensureConnected().catch(() => undefined);
  }

  async onRuntimeTokenRefreshed(
    runtimeId: string,
    baseUrl: string,
    proxyToken: string,
  ): Promise<void> {
    await this.kernels.updateProxyToken(runtimeId, proxyToken, baseUrl);
  }

  async onRuntimeDisconnected(runtimeId: string): Promise<void> {
    this.clearTmuxCleanupTimers(runtimeId);
    this.terminalOpenedRuntimes.delete(runtimeId);
    this.pendingDriveMounts.delete(runtimeId);
    await this.kernels.close(runtimeId, { skipRemoteDelete: true });
  }

  async getTelemetry(runtimeId: string, mode: 'baseline' | 'deep'): Promise<TelemetrySnapshot> {
    const { baseUrl, proxyToken } = this.getRuntimeProxyAuth(runtimeId);
    const initialKernel = this.kernels.get?.(runtimeId);
    const baseline = await this.proxy.getResources(baseUrl, proxyToken);

    let gpus = baseline.gpuName
      ? [
          {
            index: 0,
            name: baseline.gpuName,
            uuid: `gpu-${runtimeId}-0`,
            utilizationGpuPct: baseline.gpuUtilizationPct ?? 0,
            memoryUsedMb: baseline.gpuMemoryUsedMb ?? 0,
            memoryTotalMb: baseline.gpuMemoryTotalMb ?? 0,
            temperatureC: 0,
            powerDrawW: 0,
            powerLimitW: 0,
            clockSmMhz: 0,
          },
        ]
      : [];
    let processes: TelemetrySnapshot['processes'] = [];
    let cpuUtilPct = baseline.cpuUtilizationPct;
    let resolvedMode: TelemetrySnapshot['source'] = 'baseline';
    let hasActiveWorkload = Boolean(
      baseline.gpuUtilizationPct !== undefined && baseline.gpuUtilizationPct > 5,
    );

    if (mode === 'deep' && initialKernel === this.kernels.get?.(runtimeId) && !initialKernel?.isBusy?.()) {
      try {
        const kernel = this.kernels.getOrCreate(runtimeId, baseUrl, proxyToken);
        if (!kernel.isBusy?.()) {
          const deep = await kernel.collectDeepTelemetry();
          if (deep.gpus.length > 0) {
            gpus = deep.gpus;
          }
          if (typeof deep.cpuUtilPct === 'number' && Number.isFinite(deep.cpuUtilPct)) {
            cpuUtilPct = Math.max(0, Math.min(100, Math.round(deep.cpuUtilPct)));
          }
          processes = deep.processes;
          hasActiveWorkload = deep.hasActiveWorkload;
          resolvedMode = 'deep';
        }
      } catch {
        // Fall back gracefully to baseline
      }
    }

    return {
      runtimeId,
      timestamp: new Date().toISOString(),
      cpuUtilPct: cpuUtilPct ?? 0,
      ramUsedMb: baseline.ramUsedMb,
      ramTotalMb: baseline.ramTotalMb,
      diskUsedGb: baseline.diskUsedGb,
      diskTotalGb: baseline.diskTotalGb,
      gpus,
      processes,
      source: resolvedMode,
      hasActiveWorkload,
    };
  }

  async touchKeepAlive(runtimeId: string): Promise<void> {
    const { baseUrl, proxyToken } = this.getRuntimeProxyAuth(runtimeId);
    const kernel = this.kernels.getOrCreate(runtimeId, baseUrl, proxyToken);
    await kernel.touchKeepAlive();
  }

  async killProcess(
    runtimeId: string,
    pid: number,
    signal: 'SIGTERM' | 'SIGKILL',
  ): Promise<void> {
    const { baseUrl, proxyToken } = this.getRuntimeProxyAuth(runtimeId);
    const kernel = this.kernels.getOrCreate(runtimeId, baseUrl, proxyToken);
    await kernel.killProcess(pid, signal);
  }

  async onBeforeRuntimeDisconnect(
    runtimeId: string,
    opts?: { driveMounted?: boolean; driveMountMethod?: DriveMountMethod },
  ): Promise<void> {
    this.clearTmuxCleanupTimers(runtimeId);
    this.terminalOpenedRuntimes.delete(runtimeId);
    if (opts?.driveMounted === false || opts?.driveMountMethod === 'ocamlfuse') {
      return;
    }
    const kernel = this.kernels.get?.(runtimeId);
    if (!kernel) return;
    if (typeof kernel.isIdleOpen === 'function' && !kernel.isIdleOpen()) {
      return;
    }
    await Promise.race([
      kernel.unmountManagedDrive(1800),
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 2000);
        t.unref?.();
      }),
    ]).catch(() => undefined);
  }

  async mountDrive(
    runtimeId: string,
    callbacks: DriveMountCallbacks,
  ): Promise<'mounted' | 'auth_required'> {
    const mountStartedMs = Date.now();
    const { accountId, endpoint, baseUrl, proxyToken } = this.getRuntimeProxyAuth(runtimeId);
    const kernel = this.kernels.getOrCreate(runtimeId, baseUrl, proxyToken);

    let fallbackFromRclone = false;
    let fallbackReason: string | undefined;

    if (this.driveCredentials) {
      const releasePriority =
        typeof kernel.acquirePriorityLock === 'function'
          ? kernel.acquirePriorityLock()
          : () => undefined;
      try {
        const [, resolved] = await Promise.all([
          typeof kernel.ensureConnected === 'function'
            ? kernel.ensureConnected().catch(() => undefined)
            : Promise.resolve(),
          this.driveCredentials.resolveForMount(accountId),
        ]);
        if (resolved) {
          // OAuth logins are ordinary My Drive credentials. Only explicit imports
          // need rclone-specific options (shared drives, custom remotes, etc.).
          const useOAuth = resolved.summary.source === 'oauth';
          const result = useOAuth
            ? await kernel.mountOAuthDrive(resolved.rcloneIni)
            : await kernel.mountDriveWithRclone({ rcloneIni: resolved.rcloneIni, timeoutMs: 120_000 });
          if (result.ok) {
            if (this.db.getManagedRuntimeRow(runtimeId)) {
              this.db.updateRuntimeDriveMounted(runtimeId, true);
            }
            const method: DriveMountMethod = result.alreadyMounted ? 'existing' : useOAuth ? 'ocamlfuse' : 'rclone';
            const totalMs = Math.max(1, Date.now() - mountStartedMs);
            const pyTotalMs = result.timingsMs?.totalMs ?? result.durationMs ?? 0;
            const kernelMs = pyTotalMs > 0 ? Math.max(0, totalMs - pyTotalMs) : undefined;
            const timings: DriveMountTimings = {
              ...(kernelMs !== undefined ? { kernelMs } : {}),
              ...result.timingsMs,
              totalMs,
            };
            console.info(
              `[ColabDeck][DriveMount] runtime=${runtimeId} method=${method} total=${totalMs}ms kernel=${timings.kernelMs ?? 0}ms prep=${timings.prepMs ?? 0}ms(dl=${timings.rcloneDownloadMs ?? 0}ms,ex=${timings.rcloneExtractMs ?? 0}ms,src=${timings.rcloneSource ?? '-'}) mount=${timings.mountMs ?? 0}ms ws=${timings.workspaceMs ?? 0}ms fuse=${timings.fuseMethod ?? '-'} attempts=${timings.attempts ?? 1}`,
            );
            callbacks.onMounted(method, totalMs, timings);
            return 'mounted';
          }

          fallbackFromRclone = true;
          fallbackReason = result.error || '自动挂载失败，已切换为官方授权';
          if (result.code === 'INVALID_GRANT') {
            this.driveCredentials.markCredentialError(resolved.credentialId, fallbackReason);
          }
        }
      } catch (err) {
        fallbackFromRclone = true;
        fallbackReason = err instanceof Error ? err.message : String(err);
      } finally {
        releasePriority();
        if (this.terminalOpenedRuntimes.has(runtimeId) && !kernel.isBusy?.()) {
          void kernel.disableTmuxStatusBar?.().catch(() => undefined);
        }
      }
    }

    return this.mountDriveOfficial({
      runtimeId,
      accountId,
      endpoint,
      kernel,
      callbacks,
      fallbackFromRclone,
      fallbackReason,
      startedMs: mountStartedMs,
    });
  }

  private async mountDriveOfficial(params: {
    runtimeId: string;
    accountId: string;
    endpoint: string;
    kernel: ReturnType<HelperKernelManager['getOrCreate']>;
    callbacks: DriveMountCallbacks;
    fallbackFromRclone?: boolean;
    fallbackReason?: string;
    startedMs?: number;
  }): Promise<'mounted' | 'auth_required'> {
    const { runtimeId, accountId, endpoint, kernel, callbacks } = params;
    const authMeta = params.fallbackFromRclone
      ? { fallbackFromRclone: true, fallbackReason: params.fallbackReason }
      : undefined;

    const mountScript = [
      TMUX_MOUNT_GUARD_PY,
      '_tmux_guard_stop = _colabdeck_start_tmux_status_guard()',
      'try:',
      '    import os',
      '    from google.colab import drive',
      '    if os.path.ismount("/content/drive") or os.path.ismount("/content/drive/MyDrive"):',
      '        print("DRIVE_ALREADY_MOUNTED")',
      '    else:',
      '        drive.mount("/content/drive", force_remount=False, timeout_ms=180000)',
      '        print("DRIVE_MOUNT_OK")',
      ...PERSISTENT_WORKSPACE_SETUP_PY.split('\n').map((line) => (line ? `    ${line}` : '')),
      '    print("WS_READY" if _colabdeck_setup_workspace() else "WS_SKIP")',
      'finally:',
      '    _tmux_guard_stop.set()',
    ].join('\n');

    return new Promise<'mounted' | 'auth_required'>((resolve, reject) => {
      let settled = false;
      let resolveCompletion!: () => void;
      let rejectCompletion!: (err: Error) => void;
      const completionPromise = new Promise<void>((res, rej) => {
        resolveCompletion = res;
        rejectCompletion = rej;
      });
      completionPromise.catch(() => undefined);

      kernel
        .executePython(mountScript, {
          timeoutMs: 210_000,
          onColabAuthRequest: async (colabMsgId, authType) => {
            try {
              const accessToken = await this.accounts.getValidAccessToken(accountId);
              const prop = await this.v1.enableCredentialPropagation({
                accessToken,
                endpoint,
                authType,
                dryRun: true,
              });

              if (!prop.consentRequired) {
                const propagated = await this.v1.enableCredentialPropagation({
                  accessToken,
                  endpoint,
                  authType,
                  dryRun: false,
                });
                if (propagated.consentRequired) {
                  this.pendingDriveMounts.set(runtimeId, {
                    accountId,
                    endpoint,
                    colabMsgId,
                    authType,
                    callbacks,
                    completionPromise,
                  });
                  callbacks.onAuthRequired(propagated.consentUrl || '', authMeta);
                  if (!settled) {
                    settled = true;
                    resolve('auth_required');
                  }
                  return;
                }
                kernel.sendColabInputReply(colabMsgId);
                return;
              }

              this.pendingDriveMounts.set(runtimeId, {
                accountId,
                endpoint,
                colabMsgId,
                authType,
                callbacks,
                completionPromise,
              });
              callbacks.onAuthRequired(prop.consentUrl || '', authMeta);
              if (!settled) {
                settled = true;
                resolve('auth_required');
              }
            } catch (err) {
              const errorObj = err instanceof Error ? err : new Error(String(err));
              try {
                kernel.sendColabInputReply(colabMsgId, { error: errorObj.message });
              } catch {
                // Ignore if kernel socket closed
              }
              callbacks.onError(errorObj.message);
              rejectCompletion(errorObj);
              if (!settled) {
                settled = true;
                reject(errorObj);
              }
            }
          },
        })
        .then((res) => {
          this.pendingDriveMounts.delete(runtimeId);
          if (res.error) {
            const detail = res.stderr.trim()
              ? `${res.error} (${res.stderr.trim().slice(0, 300)})`
              : res.error;
            const err = new Error(detail);
            callbacks.onError(detail);
            rejectCompletion(err);
            if (!settled) {
              settled = true;
              reject(err);
            }
            return;
          }
          if (this.db.getManagedRuntimeRow(runtimeId)) {
            this.db.updateRuntimeDriveMounted(runtimeId, true);
          }
          const method: DriveMountMethod = res.stdout.includes('DRIVE_ALREADY_MOUNTED')
            ? 'existing'
            : 'dfs_ephemeral';
          const durationMs = params.startedMs ? Date.now() - params.startedMs : undefined;
          callbacks.onMounted(
            method,
            durationMs,
            durationMs !== undefined ? { totalMs: durationMs } : undefined,
          );
          resolveCompletion();
          if (!settled) {
            settled = true;
            resolve('mounted');
          }
        })
        .catch((err) => {
          this.pendingDriveMounts.delete(runtimeId);
          const errorObj = err instanceof Error ? err : new Error(String(err));
          callbacks.onError(errorObj.message);
          rejectCompletion(errorObj);
          if (!settled) {
            settled = true;
            reject(errorObj);
          }
        });
    });
  }

  async probeDriveAuthReady(runtimeId: string): Promise<boolean> {
    const pending = this.pendingDriveMounts.get(runtimeId);
    if (!pending) return false;
    try {
      const accessToken = await this.accounts.getValidAccessToken(pending.accountId);
      const res = await this.v1.enableCredentialPropagation({
        accessToken,
        endpoint: pending.endpoint,
        authType: pending.authType,
        dryRun: true,
      });
      return !res.consentRequired;
    } catch {
      return false;
    }
  }

  async continueDriveAuth(runtimeId: string): Promise<void> {
    const pending = this.pendingDriveMounts.get(runtimeId);
    if (!pending) {
      throw new ColabApiError('VALIDATION_ERROR', 'No pending Drive consent for this runtime', 400);
    }
    const { baseUrl, proxyToken } = this.getRuntimeProxyAuth(runtimeId);
    const kernel = this.kernels.getOrCreate(runtimeId, baseUrl, proxyToken);
    const accessToken = await this.accounts.getValidAccessToken(pending.accountId);
    const res = await this.v1.enableCredentialPropagation({
      accessToken,
      endpoint: pending.endpoint,
      authType: pending.authType,
      dryRun: false,
    });
    if (res.consentRequired) {
      pending.callbacks.onAuthRequired(res.consentUrl || '');
      throw new ColabApiError(
        'DRIVE_CONSENT_REQUIRED',
        'Google Drive 授权尚未完成，请先在浏览器中点击“允许”后再继续',
        400,
      );
    }
    kernel.sendColabInputReply(pending.colabMsgId);
    await pending.completionPromise;
  }

  async cancelDriveAuth(runtimeId: string): Promise<void> {
    const pending = this.pendingDriveMounts.get(runtimeId);
    if (!pending) return;
    this.pendingDriveMounts.delete(runtimeId);
    const { baseUrl, proxyToken } = this.getRuntimeProxyAuth(runtimeId);
    const kernel = this.kernels.getOrCreate(runtimeId, baseUrl, proxyToken);
    try {
      kernel.sendColabInputReply(pending.colabMsgId, { error: 'cancelled' });
    } catch {
      // Ignore if kernel WebSocket closed
    }
    pending.callbacks.onCancelled();
  }

  private normalizeContentsPath(_channel: DriveChannel, p: string): string {
    return p.replace(/^\/+/, '');
  }

  async listFiles(params: {
    channel: DriveChannel;
    runtimeId: string;
    dirPath: string;
    query?: string;
  }): Promise<DriveEntry[]> {
    if (!params.runtimeId) {
      throw new ColabApiError('VALIDATION_ERROR', 'runtimeId is required for runtime file listing', 400);
    }
    const { baseUrl, proxyToken } = this.getRuntimeProxyAuth(params.runtimeId);
    const items = await this.proxy.listContents(
      baseUrl,
      proxyToken,
      this.normalizeContentsPath(params.channel, params.dirPath),
    );
    if (!params.query) return items;
    const lower = params.query.toLowerCase();
    return items.filter((item) => item.name.toLowerCase().includes(lower));
  }

  async readFile(params: {
    channel: DriveChannel;
    runtimeId: string;
    filePath: string;
  }): Promise<{ buffer: Buffer; mimeType: string }> {
    if (!params.runtimeId) {
      throw new ColabApiError('VALIDATION_ERROR', 'runtimeId is required', 400);
    }
    const { baseUrl, proxyToken } = this.getRuntimeProxyAuth(params.runtimeId);
    return this.proxy.readFile(
      baseUrl,
      proxyToken,
      this.normalizeContentsPath(params.channel, params.filePath),
    );
  }

  async writeFile(params: {
    channel: DriveChannel;
    runtimeId: string;
    filePath: string;
    content: Buffer;
  }): Promise<void> {
    if (!params.runtimeId) {
      throw new ColabApiError('VALIDATION_ERROR', 'runtimeId is required', 400);
    }
    const { baseUrl, proxyToken } = this.getRuntimeProxyAuth(params.runtimeId);
    await this.proxy.writeFile(
      baseUrl,
      proxyToken,
      this.normalizeContentsPath(params.channel, params.filePath),
      params.content,
    );
  }

  async writeFileStream(params: {
    channel: DriveChannel;
    runtimeId: string;
    filePath: string;
    stream: AsyncIterable<Buffer>;
    totalBytes?: number;
    chunkBytes?: number;
    signal?: AbortSignal;
    onProgress?: (info: {
      bytesTransferred: number;
      chunksCompleted: number;
      chunksTotal: number;
    }) => void;
  }): Promise<void> {
    if (!params.runtimeId) {
      throw new ColabApiError('VALIDATION_ERROR', 'runtimeId is required', 400);
    }
    const { baseUrl, proxyToken } = this.getRuntimeProxyAuth(params.runtimeId);
    const targetAbsPath = assertSafeRemotePath(params.filePath);
    const contentsPath = this.normalizeContentsPath(params.channel, targetAbsPath);
    await this.proxy.writeFileStream(
      baseUrl,
      proxyToken,
      contentsPath,
      params.stream,
      {
        totalBytes: params.totalBytes,
        chunkBytes: params.chunkBytes,
        signal: params.signal,
        onProgress: params.onProgress,
        stagingFallback: {
          getTempPath: () => `/tmp/.colabdeck_put_${crypto.randomUUID()}.part`,
          finalize: async (tempPath, targetPath) => {
            const kernel = this.kernels.getOrCreate(params.runtimeId, baseUrl, proxyToken);
            const resolvedDst = targetPath.startsWith('/content/')
              ? targetPath
              : targetAbsPath;
            await kernel.moveFile({ srcPath: tempPath, dstPath: resolvedDst });
          },
          cleanup: async (tempPath) => {
            await this.proxy.deletePath(baseUrl, proxyToken, tempPath.replace(/^\/+/, ''));
          },
        },
      },
    );
  }

  async extractArchive(params: {
    channel: DriveChannel;
    runtimeId: string;
    archivePath: string;
    targetDir: string;
    signal?: AbortSignal;
  }): Promise<{ extractedFiles: number }> {
    if (!params.runtimeId) {
      throw new ColabApiError('VALIDATION_ERROR', 'runtimeId is required', 400);
    }
    if (params.signal?.aborted) {
      const err = new Error('Transfer aborted');
      err.name = 'AbortError';
      throw err;
    }
    const { baseUrl, proxyToken } = this.getRuntimeProxyAuth(params.runtimeId);
    const contentsPath = this.normalizeContentsPath(params.channel, params.archivePath);
    const archiveName = path.posix.basename(params.archivePath);
    const archiveCandidates = Array.from(
      new Set([
        params.archivePath,
        `/${contentsPath}`,
        `/content/${contentsPath}`,
        path.posix.join(params.targetDir, archiveName),
      ]),
    );
    const kernel = this.kernels.getOrCreate(params.runtimeId, baseUrl, proxyToken);
    try {
      return await kernel.extractTarGzArchive({
        archiveCandidates,
        targetDir: params.targetDir,
        timeoutMs: 300_000,
      });
    } catch (err) {
      await this.proxy.deletePath(baseUrl, proxyToken, contentsPath).catch(() => undefined);
      throw err;
    }
  }

  async deletePath(params: {
    channel: DriveChannel;
    runtimeId: string;
    targetPath: string;
  }): Promise<void> {
    if (!params.runtimeId) {
      throw new ColabApiError('VALIDATION_ERROR', 'runtimeId is required', 400);
    }
    const safeTarget = assertDeletablePath(params.targetPath);
    const { baseUrl, proxyToken } = this.getRuntimeProxyAuth(params.runtimeId);
    const contentsPath = this.normalizeContentsPath(params.channel, safeTarget);
    try {
      await this.proxy.deletePath(baseUrl, proxyToken, contentsPath);
    } catch (err) {
      if (isFallbackDeletableError(err)) {
        const fallbackCandidates = Array.from(
          new Set([
            safeTarget,
            `/${contentsPath}`,
            ...(contentsPath.startsWith('content/') ? [] : [`/content/${contentsPath}`]),
          ]),
        );
        const kernel = this.kernels.getOrCreate(params.runtimeId, baseUrl, proxyToken);
        await kernel.deletePathRecursive({
          targetPath: safeTarget,
          fallbackCandidates,
          timeoutMs: 60_000,
        });
        return;
      }
      throw err;
    }
  }

  async renamePath(params: {
    channel: DriveChannel;
    runtimeId: string;
    oldPath: string;
    newPath: string;
  }): Promise<void> {
    if (!params.runtimeId) {
      throw new ColabApiError('VALIDATION_ERROR', 'runtimeId is required', 400);
    }
    const safeOld = assertMutablePath(params.oldPath, '不允许重命名系统根目录或工作区根目录');
    const safeNew = assertSafeRemotePath(params.newPath, '非法的目标路径');
    assertValidEntryName(path.posix.basename(safeNew));
    const { baseUrl, proxyToken } = this.getRuntimeProxyAuth(params.runtimeId);
    const contentsOld = this.normalizeContentsPath(params.channel, safeOld);
    const contentsNew = this.normalizeContentsPath(params.channel, safeNew);
    try {
      await this.proxy.renamePath(baseUrl, proxyToken, contentsOld, contentsNew);
    } catch (err) {
      if (err instanceof ContentsHttpError && err.status === 409) {
        throw new ColabApiError('VALIDATION_ERROR', '目标名称已存在', 409);
      }
      if (isFallbackContentsError(err)) {
        const fallbackOldCandidates = Array.from(
          new Set([
            safeOld,
            `/${contentsOld}`,
            ...(contentsOld.startsWith('content/') ? [] : [`/content/${contentsOld}`]),
          ]),
        );
        const kernel = this.kernels.getOrCreate(params.runtimeId, baseUrl, proxyToken);
        await kernel.renamePath({
          oldPath: safeOld,
          newPath: safeNew,
          fallbackOldCandidates,
          timeoutMs: 30_000,
        });
        return;
      }
      throw err;
    }
  }

  async createDirectory(params: {
    channel: DriveChannel;
    runtimeId: string;
    dirPath: string;
  }): Promise<void> {
    if (!params.runtimeId) {
      throw new ColabApiError('VALIDATION_ERROR', 'runtimeId is required', 400);
    }
    const safePath = assertMutablePath(params.dirPath, '无效的目录路径');
    assertValidEntryName(path.posix.basename(safePath));
    const { baseUrl, proxyToken } = this.getRuntimeProxyAuth(params.runtimeId);
    const contentsPath = this.normalizeContentsPath(params.channel, safePath);
    try {
      await this.proxy.createDirectory(baseUrl, proxyToken, contentsPath);
    } catch (err) {
      if (err instanceof ContentsHttpError && err.status === 409) {
        throw new ColabApiError('VALIDATION_ERROR', '同名文件或文件夹已存在', 409);
      }
      if (isFallbackContentsError(err)) {
        const kernel = this.kernels.getOrCreate(params.runtimeId, baseUrl, proxyToken);
        await kernel.createDirectory({ targetPath: safePath, timeoutMs: 30_000 });
        return;
      }
      throw err;
    }
  }

  async openTerminalUpstream(
    runtimeId: string,
    handlers: { onOutput: (data: string) => void; onClose: () => void },
    options?: OpenTerminalUpstreamOptions,
  ): Promise<TerminalUpstreamHandle> {
    const { baseUrl, proxyToken } = this.getRuntimeProxyAuth(runtimeId);
    const kernel = this.kernels.getOrCreate(runtimeId, baseUrl, proxyToken);

    this.terminalOpenedRuntimes.add(runtimeId);

    // Colab may create or reattach tmux after the TTY handshake. Apply the
    // display option after every terminal path, including restored terminals.
    const scheduleTmuxCleanup = (delayMs: number, retriesLeft: number) => {
      let timers = this.tmuxCleanupTimers.get(runtimeId);
      if (!timers) {
        timers = new Set();
        this.tmuxCleanupTimers.set(runtimeId, timers);
      }
      const timer = setTimeout(() => {
        const currentTimers = this.tmuxCleanupTimers.get(runtimeId);
        currentTimers?.delete(timer);
        if (currentTimers && currentTimers.size === 0) {
          this.tmuxCleanupTimers.delete(runtimeId);
        }
        if (kernel.isBusy?.()) {
          if (retriesLeft > 0) {
            scheduleTmuxCleanup(3000, retriesLeft - 1);
          }
          return;
        }
        void Promise.resolve(kernel.disableTmuxStatusBar())
          .then((res) => {
            if (res && typeof res === 'object' && res.clients === 0 && retriesLeft > 0) {
              scheduleTmuxCleanup(2500, Math.min(retriesLeft - 1, 4));
            }
          })
          .catch(() => undefined);
      }, delayMs);
      timer.unref?.();
      timers.add(timer);
    };

    if (options?.ephemeral) {
      try {
        const upstream = await createJupyterTerminalUpstream({
          baseUrl,
          proxyToken,
          cwd: options.initialCwd,
          handlers,
        });
        scheduleTmuxCleanup(0, 20);
        return upstream;
      } catch {
        // Fallback to /colab/tty with tmux client isolation if Jupyter Terminado is disabled
      }

      const beforeTtys = (await kernel.listTmuxClients().catch(() => [])).map((c) => c.tty);
      let gateOpen = false;
      const bufferedOutput: string[] = [];
      const gatedHandlers = {
        onOutput: (data: string) => {
          if (gateOpen) {
            handlers.onOutput(data);
          } else {
            bufferedOutput.push(data);
          }
        },
        onClose: handlers.onClose,
      };

      const upstream = await createLiveColabTtyUpstream({
        baseUrl,
        proxyToken,
        handlers: gatedHandlers,
      });

      const safeSessionName = `colabdeck_${(options.sessionId ?? Date.now().toString(36))
        .replace(/[^a-zA-Z0-9_-]/g, '_')
        .slice(0, 40)}`;
      let isolated = false;
      try {
        isolated = await Promise.race([
          kernel
            .isolateTmuxClient({
              beforeTtys,
              sessionName: safeSessionName,
              cwd: options.initialCwd,
            })
            .catch(() => false),
          new Promise<boolean>((resolve) => {
            const t = setTimeout(() => resolve(false), 2200);
            t.unref?.();
          }),
        ]);
      } finally {
        if (isolated) {
          bufferedOutput.length = 0;
          gateOpen = true;
        } else {
          gateOpen = true;
          for (const chunk of bufferedOutput.splice(0)) {
            handlers.onOutput(chunk);
          }
        }
        void kernel.disableTmuxStatusBar().catch(() => undefined);
        scheduleTmuxCleanup(1200, 20);
      }

      if (!isolated) {
        return upstream;
      }

      return {
        write: upstream.write,
        resize: upstream.resize,
        close: () => {
          upstream.close();
          void kernel.killTmuxSession(safeSessionName).catch(() => undefined);
        },
      };
    }

    if (!kernel.isBusy?.()) {
      await Promise.race([
        kernel.disableTmuxStatusBar().catch(() => undefined),
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 1200);
          t.unref?.();
        }),
      ]);
    } else if (typeof kernel.waitForTmuxPreconfigured === 'function') {
      await kernel.waitForTmuxPreconfigured(2200);
    }

    const upstream = await createLiveColabTtyUpstream({ baseUrl, proxyToken, handlers });
    scheduleTmuxCleanup(kernel.isBusy?.() ? 3500 : 1200, 20);
    return upstream;
  }

  async executeCommand(
    runtimeId: string,
    params: { command: string; cwd?: string; timeoutMs?: number },
  ): Promise<BackgroundExecResult> {
    if (!runtimeId) {
      throw new ColabApiError('VALIDATION_ERROR', 'runtimeId is required', 400);
    }
    const startedMs = Date.now();
    const { baseUrl, proxyToken } = this.getRuntimeProxyAuth(runtimeId);
    const kernel = this.kernels.getOrCreate(runtimeId, baseUrl, proxyToken);
    const timeoutMs = Math.max(1000, Math.min(300_000, params.timeoutMs ?? 30_000));
    const timeoutSec = Math.max(1, Math.floor(timeoutMs / 1000));
    const requestedCwd = params.cwd || '/content/workspace';
    const marker = '__COLABDECK_EXEC_JSON__:';

    const script = `
import json, os, subprocess

requested_cwd = ${JSON.stringify(requestedCwd)}
cmd = ${JSON.stringify(params.command)}
timeout_sec = ${timeoutSec}
marker = ${JSON.stringify(marker)}

actual_cwd = requested_cwd if os.path.isdir(requested_cwd) else ("/content" if os.path.isdir("/content") else os.getcwd())

try:
    proc = subprocess.run(
        ["bash", "-lc", cmd],
        cwd=actual_cwd,
        capture_output=True,
        text=True,
        timeout=timeout_sec,
        errors="replace",
    )
    payload = {
        "ok": True,
        "cwd": actual_cwd,
        "exitCode": proc.returncode,
        "stdout": proc.stdout,
        "stderr": proc.stderr,
    }
except subprocess.TimeoutExpired as exc:
    def _to_str(val):
        if val is None:
            return ""
        if isinstance(val, bytes):
            return val.decode("utf-8", errors="replace")
        return str(val)
    payload = {
        "ok": True,
        "cwd": actual_cwd,
        "exitCode": 124,
        "stdout": _to_str(exc.stdout),
        "stderr": _to_str(exc.stderr) + f"\\n[ColabDeck] Command timed out after {timeout_sec}s",
    }
except Exception as exc:
    payload = {
        "ok": False,
        "cwd": actual_cwd,
        "exitCode": 1,
        "stdout": "",
        "stderr": str(exc),
    }

print(marker + json.dumps(payload, ensure_ascii=False))
`;

    const res = await kernel.executePython(script, { timeoutMs: timeoutMs + 10_000 });
    const lines = res.stdout.split(/\r?\n/);
    const markerLine = [...lines].reverse().find((l) => l.startsWith(marker));
    if (!markerLine) {
      throw new ColabApiError(
        'INTERNAL_ERROR',
        res.error || res.stderr || 'Background command execution produced no result',
        500,
      );
    }
    const parsed = JSON.parse(markerLine.slice(marker.length)) as {
      ok: boolean;
      cwd: string;
      exitCode: number;
      stdout: string;
      stderr: string;
    };
    return {
      runtimeId,
      command: params.command,
      cwd: parsed.cwd || requestedCwd,
      exitCode: parsed.exitCode,
      stdout: parsed.stdout || '',
      stderr: parsed.stderr || '',
      durationMs: Date.now() - startedMs,
    };
  }

  async archiveRemoteDir(params: {
    channel: DriveChannel;
    runtimeId: string;
    dirPath: string;
  }): Promise<Buffer> {
    if (!params.runtimeId) {
      throw new ColabApiError('VALIDATION_ERROR', 'runtimeId is required', 400);
    }
    const { baseUrl, proxyToken } = this.getRuntimeProxyAuth(params.runtimeId);
    const kernel = this.kernels.getOrCreate(params.runtimeId, baseUrl, proxyToken);
    const cleanDir =
      params.channel === 'runtime_drive' && !params.dirPath.startsWith('/content/drive')
        ? `/content/drive/${params.dirPath.replace(/^\/+/, '')}`
        : params.dirPath;
    const tmpName = `.colabdeck-dl-${crypto.randomUUID()}.tar.gz`;
    const tmpAbsPath = `/tmp/${tmpName}`;
    const marker = '__COLABDECK_ARCHIVE_JSON__:';

    const script = `
import json, os, tarfile

target_dir = ${JSON.stringify(cleanDir)}
archive_path = ${JSON.stringify(tmpAbsPath)}
marker = ${JSON.stringify(marker)}

if not os.path.isdir(target_dir):
    print(marker + json.dumps({"ok": False, "error": f"Remote directory not found: {target_dir}"}))
else:
    count = 0
    with tarfile.open(archive_path, "w:gz") as tf:
        for root, dirs, files in os.walk(target_dir):
            dirs.sort()
            files.sort()
            for fname in files:
                full = os.path.join(root, fname)
                rel = os.path.relpath(full, target_dir).replace(os.sep, "/")
                tf.add(full, arcname=rel, recursive=False)
                count += 1
    print(marker + json.dumps({"ok": True, "archivePath": archive_path, "files": count}))
`;

    try {
      const res = await kernel.executePython(script, { timeoutMs: 300_000 });
      const markerLine = [...res.stdout.split(/\r?\n/)]
        .reverse()
        .find((l) => l.startsWith(marker));
      if (!markerLine) {
        throw new ColabApiError(
          'INTERNAL_ERROR',
          res.error || res.stderr || 'Failed to archive remote directory',
          500,
        );
      }
      const parsed = JSON.parse(markerLine.slice(marker.length)) as {
        ok: boolean;
        error?: string;
        archivePath?: string;
      };
      if (!parsed.ok) {
        throw new ColabApiError('VALIDATION_ERROR', parsed.error || 'Archive failed', 400);
      }

      const fileRes = await this.proxy.readFile(
        baseUrl,
        proxyToken,
        tmpAbsPath.replace(/^\/+/, ''),
      );
      return fileRes.buffer;
    } finally {
      await kernel
        .executePython(
          `import os\ntry:\n    os.remove(${JSON.stringify(tmpAbsPath)})\nexcept Exception:\n    pass`,
          { timeoutMs: 10_000 },
        )
        .catch(() => undefined);
    }
  }
}
