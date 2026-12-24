import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LiveColabAdapter } from '../src/colab/adapter.js';
import { HelperKernelSession } from '../src/colab/helper-kernel.js';
import {
  buildDisableTmuxStatusBarScript,
  TMUX_READY_MARKER,
} from '../src/colab/kernel-scripts/tmux-py.js';
import {
  buildOAuthDriveMountScript,
  buildRcloneDriveMountScript,
} from '../src/colab/kernel-scripts/workspace-drive-py.js';
import { createJupyterTerminalUpstream, createLiveColabTtyUpstream } from '../src/colab/terminal-bridge.js';

vi.mock('../src/colab/terminal-bridge.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/colab/terminal-bridge.js')>(),
  createJupyterTerminalUpstream: vi.fn(),
  createLiveColabTtyUpstream: vi.fn(),
}));

function fixture() {
  const upstream = { write: vi.fn(), resize: vi.fn(), close: vi.fn() };
  vi.mocked(createJupyterTerminalUpstream).mockResolvedValue(upstream);
  vi.mocked(createLiveColabTtyUpstream).mockResolvedValue(upstream);
  const kernel = {
    isBusy: vi.fn().mockReturnValue(false),
    disableTmuxStatusBar: vi.fn().mockResolvedValue(undefined),
    listTmuxClients: vi.fn().mockResolvedValue([]),
    isolateTmuxClient: vi.fn().mockResolvedValue(false),
  };
  const adapter = new LiveColabAdapter({
    kernels: { getOrCreate: () => kernel },
  } as never);
  adapter.setRuntimeAuthResolver(() => ({
    accountId: 'account', endpoint: 'endpoint',
    baseUrl: 'https://runtime.example', proxyToken: 'test',
  }));
  const handlers = { onOutput: vi.fn(), onClose: vi.fn() };
  return { adapter, kernel, upstream, handlers };
}

beforeEach(() => { vi.useFakeTimers(); vi.clearAllMocks(); });
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

describe('tmux status display on terminal creation and restoration', () => {
  it('applies after both initial connection and reconnection without changing the upstream', async () => {
    const f = fixture();
    for (let attempt = 0; attempt < 2; attempt++) {
      const upstream = await f.adapter.openTerminalUpstream('runtime', f.handlers);
      expect(upstream).toBe(f.upstream);
      await vi.advanceTimersByTimeAsync(1200);
    }
    expect(f.kernel.disableTmuxStatusBar).toHaveBeenCalledTimes(4);
    expect(f.upstream.close).not.toHaveBeenCalled();
    expect(f.upstream.write).not.toHaveBeenCalled();
  });

  it('also applies after successful Jupyter terminal creation', async () => {
    const f = fixture();
    const upstream = await f.adapter.openTerminalUpstream('runtime', f.handlers, { ephemeral: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.kernel.disableTmuxStatusBar).toHaveBeenCalledOnce();
    expect(upstream).toBe(f.upstream);
    expect(createLiveColabTtyUpstream).not.toHaveBeenCalled();
  });

  it('retries display cleanup when the helper kernel is temporarily busy', async () => {
    const f = fixture();
    f.kernel.isBusy.mockReturnValue(true);
    await f.adapter.openTerminalUpstream('runtime', f.handlers, { ephemeral: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.kernel.disableTmuxStatusBar).not.toHaveBeenCalled();
    f.kernel.isBusy.mockReturnValue(false);
    await vi.advanceTimersByTimeAsync(3000);
    expect(f.kernel.disableTmuxStatusBar).toHaveBeenCalledOnce();
  });

  it('keeps the fallback TTY and cleans up sessions that were already independent', async () => {
    const f = fixture();
    vi.mocked(createJupyterTerminalUpstream).mockRejectedValueOnce(new Error('disabled'));
    const upstream = await f.adapter.openTerminalUpstream('runtime', f.handlers, { ephemeral: true });
    await vi.advanceTimersByTimeAsync(1200);
    expect(f.kernel.disableTmuxStatusBar).toHaveBeenCalledTimes(2);
    expect(upstream).toBe(f.upstream);
    expect(f.upstream.close).not.toHaveBeenCalled();
  });

  it('continues retrying past 18s when Drive auto-mount keeps the kernel busy', async () => {
    const f = fixture();
    f.kernel.isBusy.mockReturnValue(true);
    await f.adapter.openTerminalUpstream('runtime', f.handlers);
    await vi.advanceTimersByTimeAsync(18_000);
    expect(f.kernel.disableTmuxStatusBar).not.toHaveBeenCalled();
    f.kernel.isBusy.mockReturnValue(false);
    await vi.advanceTimersByTimeAsync(3500);
    expect(f.kernel.disableTmuxStatusBar).toHaveBeenCalledOnce();
  });

  it('retries when no tmux client is attached yet until a client appears', async () => {
    const f = fixture();
    f.kernel.disableTmuxStatusBar
      .mockResolvedValueOnce({ sessions: 0, clients: 0 })
      .mockResolvedValueOnce({ sessions: 1, clients: 0 })
      .mockResolvedValueOnce({ sessions: 1, clients: 1 });
    await f.adapter.openTerminalUpstream('runtime', f.handlers, { ephemeral: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.kernel.disableTmuxStatusBar).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2500);
    expect(f.kernel.disableTmuxStatusBar).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2500);
    expect(f.kernel.disableTmuxStatusBar).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.kernel.disableTmuxStatusBar).toHaveBeenCalledTimes(3);
  });

  it('clears pending tmux cleanup timers on disconnect hooks', async () => {
    const f = fixture();
    const close = vi.fn().mockResolvedValue(undefined);
    const adapter = new LiveColabAdapter({
      kernels: { getOrCreate: () => f.kernel, close },
    } as never);
    adapter.setRuntimeAuthResolver(() => ({
      accountId: 'account', endpoint: 'endpoint',
      baseUrl: 'https://runtime.example', proxyToken: 'test',
    }));
    f.kernel.isBusy.mockReturnValue(true);
    await adapter.openTerminalUpstream('rt-before', f.handlers, { ephemeral: true });
    await adapter.onBeforeRuntimeDisconnect('rt-before', { driveMounted: false });
    f.kernel.isBusy.mockReturnValue(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.kernel.disableTmuxStatusBar).not.toHaveBeenCalled();

    f.kernel.isBusy.mockReturnValue(true);
    await adapter.openTerminalUpstream('rt-after', f.handlers, { ephemeral: true });
    await adapter.onRuntimeDisconnected('rt-after');
    f.kernel.isBusy.mockReturnValue(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.kernel.disableTmuxStatusBar).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledWith('rt-after', { skipRemoteDelete: true });
  });

  it('builds a cleanup script with /proc socket discovery, targeted refresh-client, and hooks', () => {
    const script = buildDisableTmuxStatusBarScript();
    expect(script).toContain('/proc/[0-9]*/cmdline');
    expect(script).toContain('"refresh-client", "-t", tty');
    expect(script).toContain('set-hook');
    expect(script).toContain('client-attached');
    expect(script).toContain('session-created');
    expect(script).toContain('/etc/tmux.conf');
    expect(script).toContain('{"sessions": total_sessions, "clients": total_clients}');
  });

  it('guards OAuth and rclone Drive mount scripts before downloading or mounting', () => {
    const oauthScript = buildOAuthDriveMountScript('[colabdeck_drive]\n');
    expect(oauthScript).toContain(TMUX_READY_MARKER);
    expect(oauthScript.indexOf('_colabdeck_start_tmux_status_guard()')).toBeGreaterThan(0);
    expect(oauthScript.indexOf('_colabdeck_start_tmux_status_guard()')).toBeLessThan(
      oauthScript.indexOf('_colabdeck_oauth_mount('),
    );
    expect(oauthScript).toContain('finally:\n    _tmux_guard_stop.set()');

    const rcloneScript = buildRcloneDriveMountScript('[colabdeck_drive]\n');
    expect(rcloneScript).toContain(TMUX_READY_MARKER);
    expect(rcloneScript.indexOf('_colabdeck_start_tmux_status_guard()')).toBeGreaterThan(0);
    expect(rcloneScript.indexOf('_colabdeck_start_tmux_status_guard()')).toBeLessThan(
      rcloneScript.indexOf('t_prep0 = time.monotonic()'),
    );
    expect(rcloneScript).toContain('finally:\n    _tmux_guard_stop.set()');
  });

  it('resolves waitForTmuxPreconfigured immediately when stdout emits TMUX_READY_MARKER or on close', async () => {
    const session = new HelperKernelSession({
      runtimeId: 'rt-marker',
      baseUrl: 'http://127.0.0.1:1',
      proxyToken: 'tok',
    });
    const waitPromise = session.waitForTmuxPreconfigured(5000);
    const pendingMap = (session as unknown as { pendingExecutions: Map<string, { stdoutChunks: string[]; stderrChunks: string[]; hasActivity: boolean; resolve: (v: unknown) => void; reject: (e: unknown) => void }> }).pendingExecutions;
    pendingMap.set('msg-1', {
      stdoutChunks: [],
      stderrChunks: [],
      hasActivity: false,
      resolve: () => undefined,
      reject: () => undefined,
    });
    (session as unknown as { handleIncomingMessage: (msg: unknown) => void }).handleIncomingMessage({
      header: { msg_type: 'stream' },
      parent_header: { msg_id: 'msg-1' },
      content: { name: 'stdout', text: `${TMUX_READY_MARKER}\n` },
    });
    await expect(waitPromise).resolves.toBeUndefined();

    const session2 = new HelperKernelSession({
      runtimeId: 'rt-close',
      baseUrl: 'http://127.0.0.1:1',
      proxyToken: 'tok',
    });
    const waitClose = session2.waitForTmuxPreconfigured(5000);
    await session2.close({ skipRemoteDelete: true });
    await expect(waitClose).resolves.toBeUndefined();
  });

  it('waits for waitForTmuxPreconfigured when kernel is busy before opening primary TTY', async () => {
    const upstream = { write: vi.fn(), resize: vi.fn(), close: vi.fn() };
    let resolvePreconfig!: () => void;
    const preconfigPromise = new Promise<void>((resolve) => {
      resolvePreconfig = resolve;
    });
    const waitForTmuxPreconfigured = vi.fn().mockReturnValue(preconfigPromise);
    const kernel = {
      isBusy: vi.fn().mockReturnValue(true),
      disableTmuxStatusBar: vi.fn().mockResolvedValue(null),
      waitForTmuxPreconfigured,
      listTmuxClients: vi.fn().mockResolvedValue([]),
      isolateTmuxClient: vi.fn().mockResolvedValue(false),
    };
    vi.mocked(createLiveColabTtyUpstream).mockResolvedValue(upstream);
    const adapter = new LiveColabAdapter({
      kernels: { getOrCreate: () => kernel },
    } as never);
    adapter.setRuntimeAuthResolver(() => ({
      accountId: 'account',
      endpoint: 'endpoint',
      baseUrl: 'https://runtime.example',
      proxyToken: 'test',
    }));

    const openPromise = adapter.openTerminalUpstream('runtime', {
      onOutput: vi.fn(),
      onClose: vi.fn(),
    });
    await Promise.resolve();
    expect(waitForTmuxPreconfigured).toHaveBeenCalledWith(2200);
    expect(createLiveColabTtyUpstream).not.toHaveBeenCalled();

    resolvePreconfig();
    const res = await openPromise;
    expect(res).toBe(upstream);
    expect(createLiveColabTtyUpstream).toHaveBeenCalledTimes(1);
  });
});
