import { afterEach, describe, expect, it, vi } from 'vitest';
import { ColabApiError } from '../src/colab/errors.js';
import { ContentsHttpError } from '../src/colab/runtime-proxy.js';
import { EventBus } from '../src/services/event-bus.js';
import { RuntimeService } from '../src/services/runtimes.js';
import { TelemetryService } from '../src/services/telemetry.js';

const services: RuntimeService[] = [];
afterEach(() => {
  services.splice(0).forEach((s) => s.stop());
  vi.useRealTimers();
});

async function fixture() {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-18T12:00:00Z'));
  const account = { id: 'acct-test', email: 'test@example.com', status: 'active' };
  const record = {
    id: 'rt-test', endpoint: 'ep-test', name: 'runtimes/rt-test',
    variant: 'GPU', accelerator: 'T4', shape: 'SHAPE_STANDARD',
    baseUrl: 'https://runtime.example.com', proxyToken: 'proxy-test',
    tokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
  };
  const db = {
    listManagedRuntimeRows: () => [], saveManagedRuntime: vi.fn(),
    updateRuntimeProxyToken: vi.fn(), deleteManagedRuntime: vi.fn(),
    getRuntimeProxyToken: vi.fn().mockReturnValue(record.proxyToken),
  };
  const adapter = {
    assignRuntime: vi.fn().mockResolvedValue(record),
    listRuntimes: vi.fn().mockResolvedValue([]),
    refreshRuntimeConnection: vi.fn().mockResolvedValue(record),
    deleteRuntime: vi.fn().mockResolvedValue(undefined),
    onRuntimeTokenRefreshed: vi.fn().mockResolvedValue(undefined),
    killProcess: vi.fn().mockResolvedValue(undefined),
    onRuntimeDisconnected: vi.fn().mockResolvedValue(undefined),
    getTelemetry: vi.fn(),
  };
  const ledger = { startSession: vi.fn(), endSession: vi.fn() };
  const eventBus = new EventBus();
  const service = new RuntimeService({
    db: db as never, accounts: {
      getAccount: () => account, getActiveAccount: () => account, listAccounts: () => [account],
    } as never,
    getAdapter: () => adapter as never, eventBus, ledger: ledger as never,
    ccuPoller: { refreshAccountNow: vi.fn().mockResolvedValue(account) } as never,
  });
  services.push(service);
  const connect = () => service.connectRuntime({
    accelerator: 'T4', variant: 'GPU', highMem: false, fallbackAccelerators: [],
    retryOnUnavailable: false, maxRetryAttempts: 1, retryIntervalSec: 10,
  });
  const telemetry = new TelemetryService({
    db: db as never, getAdapter: () => adapter as never, runtimeService: service, eventBus,
  });
  return { service, adapter, db, ledger, eventBus, record, connect, telemetry };
}

describe('runtime disappearance confirmation', () => {
  it('keeps a live runtime when a list snapshot omits it', async () => {
    const f = await fixture();
    await f.connect();
    await f.service.reconcileRuntimes();
    expect(f.adapter.refreshRuntimeConnection).toHaveBeenCalledWith('acct-test', 'rt-test');
    expect(f.service.getRuntime('rt-test')).not.toBeNull();
    expect(f.ledger.endSession).not.toHaveBeenCalled();
  });

  it('protects new runtimes from startup 404s and requires spaced confirmations afterward', async () => {
    const f = await fixture();
    await f.connect();
    f.adapter.refreshRuntimeConnection.mockRejectedValue(new ColabApiError('RUNTIME_NOT_FOUND', 'not found', 404));
    vi.setSystemTime(Date.now() + 40_000);
    await f.service.reconcileRuntimes();
    expect(f.service.getRuntime('rt-test')).not.toBeNull();
    vi.setSystemTime(Date.now() + 50_000);
    await f.service.reconcileRuntimes();
    await f.service.reconcileRuntimes();
    await f.service.reconcileRuntimes();
    expect(f.service.getRuntime('rt-test')).not.toBeNull();
    vi.setSystemTime(Date.now() + 15_000);
    await f.service.reconcileRuntimes();
    expect(f.service.getRuntime('rt-test')).not.toBeNull();
    vi.setSystemTime(Date.now() + 15_000);
    await f.service.reconcileRuntimes();
    expect(f.service.getRuntime('rt-test')).toBeNull();
    expect(f.ledger.endSession).toHaveBeenCalledTimes(1);
    expect(f.service.getRecentPreempted()[0].reason).toContain('具体释放原因未知');
  });

  it.each(['REAUTH_REQUIRED', 'INTERNAL_ERROR'] as const)('does not classify %s as preemption', async (code) => {
    const f = await fixture();
    await f.connect();
    f.adapter.refreshRuntimeConnection.mockRejectedValue(new ColabApiError(code, 'unavailable'));
    for (let i = 0; i < 5; i++) {
      vi.setSystemTime(Date.now() + 60_000);
      await f.service.reconcileRuntimes();
    }
    expect(f.service.getRuntime('rt-test')).not.toBeNull();
    expect(f.adapter.onRuntimeDisconnected).not.toHaveBeenCalled();
  });

  it('resets missing evidence after a successful observation', async () => {
    const f = await fixture();
    await f.connect();
    vi.setSystemTime(Date.now() + 90_000);
    f.adapter.refreshRuntimeConnection.mockRejectedValue(new ColabApiError('RUNTIME_NOT_FOUND', 'missing', 404));
    await f.service.reconcileRuntimes();
    vi.setSystemTime(Date.now() + 15_000);
    await f.service.reconcileRuntimes();
    f.adapter.listRuntimes.mockResolvedValueOnce([f.record]);
    await f.service.reconcileRuntimes();
    vi.setSystemTime(Date.now() + 15_000);
    await f.service.reconcileRuntimes();
    expect(f.service.getRuntime('rt-test')).not.toBeNull();
  });

  it('ignores a list request started before allocation', async () => {
    const f = await fixture();
    let resolve!: (records: never[]) => void;
    f.adapter.listRuntimes.mockImplementation(() => new Promise((r) => { resolve = r; }));
    const reconcile = f.service.reconcileRuntimes();
    await f.connect();
    resolve([]);
    await reconcile;
    expect(f.adapter.refreshRuntimeConnection).not.toHaveBeenCalled();
    expect(f.service.getRuntime('rt-test')).not.toBeNull();
  });

  it.each(['managed', 'external'])('does not rediscover a released %s runtime from an older listing', async (kind) => {
    const f = await fixture();
    if (kind === 'managed') await f.connect();
    else {
      f.adapter.listRuntimes.mockResolvedValueOnce([f.record]);
      await f.service.reconcileRuntimes();
    }
    const ready = vi.fn();
    f.service.setLifecycleHooks({ onRuntimeReady: ready });
    f.service.setBackgroundEnabled(true);
    const listing = Promise.withResolvers<typeof f.record[]>();
    f.adapter.listRuntimes.mockReturnValueOnce(listing.promise);
    const pending = f.service.reconcileRuntimes();
    await f.service.disconnectRuntime(f.record.id);
    listing.resolve([f.record]);
    expect(await pending).toEqual([]);
    expect(ready).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ignores a token refresh that finishes while releasing the runtime', async () => {
    const f = await fixture();
    await f.connect();
    const refresh = Promise.withResolvers<typeof f.record>();
    const removal = Promise.withResolvers<void>();
    f.adapter.refreshRuntimeConnection.mockReturnValueOnce(refresh.promise);
    f.adapter.deleteRuntime.mockReturnValueOnce(removal.promise);
    const pending = f.service.refreshRuntimeConnection(f.record.id);
    const disconnect = f.service.disconnectRuntime(f.record.id);
    refresh.resolve(f.record);
    await expect(pending).rejects.toMatchObject({ code: 'RUNTIME_NOT_FOUND' });
    expect(f.service.getRuntime(f.record.id)?.status).toBe('releasing');
    expect(f.db.updateRuntimeProxyToken).not.toHaveBeenCalled();
    expect(f.adapter.onRuntimeTokenRefreshed).not.toHaveBeenCalled();
    removal.resolve();
    await disconnect;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('shares concurrent refreshes and does not reconnect terminals after disconnect during a hook', async () => {
    const f = await fixture();
    await f.connect();
    const hook = Promise.withResolvers<void>();
    const reconnect = vi.fn();
    f.service.setLifecycleHooks({ onTokenRefreshed: reconnect });
    f.adapter.onRuntimeTokenRefreshed.mockReturnValue(hook.promise);
    const first = f.service.refreshRuntimeConnection(f.record.id);
    const second = f.service.refreshRuntimeConnection(f.record.id);
    await Promise.resolve();
    expect(f.adapter.onRuntimeTokenRefreshed).toHaveBeenCalledTimes(1);
    await f.service.disconnectRuntime(f.record.id);
    hook.resolve();
    for (const result of await Promise.allSettled([first, second])) {
      expect(result).toMatchObject({ status: 'rejected', reason: { code: 'RUNTIME_NOT_FOUND' } });
    }
    expect(reconnect).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('resumes scheduled token refresh when a release fails', async () => {
    const f = await fixture();
    await f.connect();
    f.adapter.deleteRuntime.mockRejectedValueOnce(new Error('network unavailable'));
    await expect(f.service.disconnectRuntime(f.record.id)).rejects.toThrow('network unavailable');
    expect(f.service.getRuntime(f.record.id)?.status).toBe('connected');
    await vi.advanceTimersByTimeAsync(55 * 60_000);
    expect(f.adapter.refreshRuntimeConnection).toHaveBeenCalledTimes(1);
  });

  it('drops telemetry that completes after the runtime has been removed', async () => {
    const f = await fixture();
    await f.connect();
    const touchKeepAlive = vi.fn().mockResolvedValue(undefined);
    const telemetry = new TelemetryService({
      db: f.db as never, getAdapter: () => ({ ...f.adapter, touchKeepAlive }) as never,
      runtimeService: f.service, eventBus: f.eventBus,
    });
    let resolve!: (value: unknown) => void;
    f.adapter.getTelemetry.mockReturnValue(new Promise((r) => { resolve = r; }));
    const request = telemetry.fetchNow('rt-test');
    await f.service.handleRuntimePreempted('rt-test');
    resolve({ runtimeId: 'rt-test', hasActiveWorkload: true });
    await request;
    expect(touchKeepAlive).not.toHaveBeenCalled();
    expect(telemetry.getHistory('rt-test')).toEqual([]);
  });

  it('shares concurrent telemetry requests without letting a slow baseline overwrite a deep sample', async () => {
    const { connect, adapter, telemetry, record } = await fixture();
    await connect();
    const slow = Promise.withResolvers<unknown>();
    const deep = { runtimeId: record.id, source: 'deep', processes: [{ pid: 42 }] };
    adapter.getTelemetry.mockReturnValueOnce(slow.promise).mockResolvedValue(deep);
    const older = telemetry.fetchNow(record.id, 'baseline');
    await Promise.all([
      telemetry.fetchNow(record.id, 'deep'),
      telemetry.fetchNow(record.id, 'baseline'),
      telemetry.fetchNow(record.id, 'deep'),
    ]);
    slow.resolve({ runtimeId: record.id, source: 'baseline', processes: [] });
    await older;
    expect(adapter.getTelemetry).toHaveBeenCalledTimes(2);
    expect(telemetry.getHistory(record.id)).toEqual([deep]);
  });

  it('takes a new snapshot after killing a process even with a deep poll pending', async () => {
    const { connect, adapter, telemetry, record } = await fixture();
    await connect();
    const slow = Promise.withResolvers<unknown>();
    const after = { runtimeId: record.id, source: 'deep', processes: [] };
    adapter.getTelemetry.mockReturnValueOnce(slow.promise).mockResolvedValue(after);
    const older = telemetry.fetchNow(record.id);
    const result = await telemetry.killProcess(record.id, 42, 'SIGTERM');
    slow.resolve({ ...after, processes: [{ pid: 42 }] });
    await older;
    expect(result).toEqual(after);
    expect(telemetry.getLatest(record.id)).toEqual(after);
  });

  it('rechecks the control plane after a proxy 404 without cleaning up a healthy runtime', async () => {
    const f = await fixture();
    await f.connect();
    const telemetry = new TelemetryService({
      db: f.db as never, getAdapter: () => f.adapter as never,
      runtimeService: f.service, eventBus: f.eventBus,
    });
    f.adapter.getTelemetry.mockRejectedValue(new ContentsHttpError('Runtime resources', 404, '404 page not found'));
    await expect(telemetry.fetchNow('rt-test')).rejects.toThrow('HTTP 404');
    expect(f.adapter.refreshRuntimeConnection).toHaveBeenCalledTimes(1);
    expect(f.service.getRuntime('rt-test')).not.toBeNull();
    expect(f.adapter.onRuntimeDisconnected).not.toHaveBeenCalled();
  });
});
