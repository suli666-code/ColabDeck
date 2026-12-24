import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { RuntimeInstance } from '@colab-deck/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LiveColabAdapter } from '../src/colab/adapter.js';
import { buildUnmountManagedDriveScript } from '../src/colab/kernel-scripts/workspace-drive-py.js';
import { loadConfig } from '../src/config.js';
import { ColabDeckDb } from '../src/db/sqlite.js';
import { EventBus } from '../src/services/event-bus.js';
import { LedgerService } from '../src/services/ledger.js';
import { RuntimeService } from '../src/services/runtimes.js';

const tempDirs: string[] = [];

function makeTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'colabdeck-disconnect-'));
  tempDirs.push(dir);
  const db = new ColabDeckDb(
    loadConfig({
      dataDir: dir,
      dbPath: path.join(dir, 'test.sqlite'),
      masterKeyPath: path.join(dir, 'master.key'),
    }),
  );
  return db;
}

afterEach(() => {
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('disconnect performance and correctness', () => {
  it('resolves disconnectRuntime without waiting for CCU refresh and reconciles ledger endCcu asynchronously', async () => {
    const db = makeTempDb();
    try {
      db.upsertAccount({
        id: 'acct-1',
        email: 'user@example.com',
        name: 'User',
        scopes: ['email'],
        tokens: { accessToken: 'tok', refreshToken: 'ref', expiryDate: Date.now() + 3600_000 },
        isActive: true,
      });
      const eventBus = new EventBus();
      const emittedEvents: string[] = [];
      eventBus.subscribe((ev) => emittedEvents.push(ev.type));

      const runtime: RuntimeInstance = {
        id: 'rt-1',
        accountId: 'acct-1',
        accountEmail: 'user@example.com',
        label: 'T4',
        variant: 'GPU',
        accelerator: 'T4',
        shape: 'SHAPE_STANDARD',
        endpoint: 'ep-1',
        baseUrl: 'https://runtime.example',
        tokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
        status: 'connected',
        ownership: 'managed',
        driveMounted: true,
        driveMountMethod: 'ocamlfuse',
        workspaceReady: true,
        createdAt: new Date(Date.now() - 60_000).toISOString(),
      };

      db.saveManagedRuntime({
        runtimeId: runtime.id,
        accountId: runtime.accountId,
        label: runtime.label,
        variant: runtime.variant,
        accelerator: runtime.accelerator,
        shape: runtime.shape,
        endpoint: runtime.endpoint,
        baseUrl: runtime.baseUrl,
        proxyToken: 'proxy-tok',
        tokenExpiry: runtime.tokenExpiresAt,
        driveMounted: true,
        createdAt: runtime.createdAt,
      });

      let resolveCcu!: (value: unknown) => void;
      const ccuPromise = new Promise((resolve) => {
        resolveCcu = resolve;
      });

      const deleteRuntime = vi.fn().mockResolvedValue(undefined);
      const onRuntimeDisconnected = vi.fn().mockResolvedValue(undefined);
      const refreshAccountNow = vi.fn().mockReturnValue(ccuPromise);

      const ledger = new LedgerService({
        db,
        eventBus,
        getAccounts: () => [],
        getRuntimes: () => [],
      });
      ledger.startSession({ runtime, startCcu: 100 });

      const service = new RuntimeService({
        db,
        accounts: {
          getAccount: (id: string) => (id === 'acct-1' ? { id: 'acct-1', email: 'user@example.com' } : null),
          listAccounts: () => [{ id: 'acct-1', email: 'user@example.com' }],
        } as never,
        getAdapter: () => ({ deleteRuntime, onRuntimeDisconnected }) as never,
        eventBus,
        ledger,
        ccuPoller: { refreshAccountNow } as never,
      });

      const hookCalls: unknown[] = [];
      service.setLifecycleHooks({
        onBeforeDisconnect: async (id, info) => {
          hookCalls.push({ id, info });
        },
      });
      service.setDriveMounted(runtime.id, true, true, 'ocamlfuse');

      // Deduplicate concurrent disconnect calls
      await Promise.all([
        service.disconnectRuntime(runtime.id, 'manual_release'),
        service.disconnectRuntime(runtime.id, 'manual_release'),
      ]);

      expect(deleteRuntime).toHaveBeenCalledTimes(1);
      expect(onRuntimeDisconnected).toHaveBeenCalledTimes(1);
      expect(refreshAccountNow).toHaveBeenCalledTimes(1);
      expect(hookCalls).toEqual([
        { id: 'rt-1', info: { driveMounted: true, driveMountMethod: 'ocamlfuse' } },
      ]);
      expect(service.getRuntime(runtime.id)).toBeNull();

      // Ledger session is closed immediately with endCcu = null while CCU is still pending
      const endedBeforeCcu = db.getLatestEndedSessionForRuntime(runtime.id);
      expect(endedBeforeCcu).not.toBeNull();
      expect(endedBeforeCcu!.endCcu).toBeNull();
      expect(endedBeforeCcu!.stopReason).toBe('manual_release');

      // Once CCU refresh resolves, endCcu and consumedCcu are reconciled asynchronously
      resolveCcu({ ccu: { paidComputeUnitsBalance: 98.5 } });
      await Promise.resolve();
      await Promise.resolve();

      const endedAfterCcu = db.getLatestEndedSessionForRuntime(runtime.id);
      expect(endedAfterCcu).not.toBeNull();
      expect(endedAfterCcu!.endCcu).toBe(98.5);
      expect(endedAfterCcu!.consumedCcu).toBe(1.5);
      expect(emittedEvents).toContain('runtimes.updated');
      expect(emittedEvents).toContain('ledger.updated');
    } finally {
      db.close();
    }
  });

  it('skips remote Drive unmount when unmounted, using ocamlfuse, or kernel is busy, and caps rclone unmount wait', async () => {
    vi.useFakeTimers();
    const unmountManagedDrive = vi.fn().mockImplementation(
      () =>
        new Promise<void>(() => {
          // Never resolves to verify timeout cap
        }),
    );
    const kernel = {
      isIdleOpen: vi.fn().mockReturnValue(true),
      unmountManagedDrive,
    };
    const adapter = new LiveColabAdapter({
      kernels: { get: () => kernel },
    } as never);

    await adapter.onBeforeRuntimeDisconnect('rt-unmounted', { driveMounted: false });
    await adapter.onBeforeRuntimeDisconnect('rt-ocamlfuse', {
      driveMounted: true,
      driveMountMethod: 'ocamlfuse',
    });
    expect(unmountManagedDrive).not.toHaveBeenCalled();

    kernel.isIdleOpen.mockReturnValue(false);
    await adapter.onBeforeRuntimeDisconnect('rt-busy', {
      driveMounted: true,
      driveMountMethod: 'rclone',
    });
    expect(unmountManagedDrive).not.toHaveBeenCalled();

    kernel.isIdleOpen.mockReturnValue(true);
    let settled = false;
    const unmountPromise = adapter
      .onBeforeRuntimeDisconnect('rt-rclone', {
        driveMounted: true,
        driveMountMethod: 'rclone',
      })
      .then(() => {
        settled = true;
      });
    expect(unmountManagedDrive).toHaveBeenCalledWith(1800);
    await vi.advanceTimersByTimeAsync(1999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await unmountPromise;
    expect(settled).toBe(true);
  });

  it('closes helper kernel with skipRemoteDelete and omits proxyContext in LiveColabAdapter.deleteRuntime', async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    const v2Delete = vi.fn().mockResolvedValue(undefined);
    const adapter = new LiveColabAdapter({
      accounts: { getValidAccessToken: vi.fn().mockResolvedValue('oauth-tok') },
      kernels: { close },
      v2: { deleteRuntime: v2Delete },
    } as never);

    await adapter.deleteRuntime('acct-1', 'rt-1', {
      baseUrl: 'https://runtime.example',
      proxyToken: 'proxy-tok',
    });

    expect(close).toHaveBeenCalledWith('rt-1', { skipRemoteDelete: true });
    expect(v2Delete).toHaveBeenCalledWith('oauth-tok', 'rt-1');
    expect(v2Delete.mock.calls[0]).toHaveLength(2);
  });

  it('falls back immediately to lazy unmount in buildUnmountManagedDriveScript without a 4s busy-sleep loop', () => {
    const script = buildUnmountManagedDriveScript();
    expect(script).toContain('res.returncode != 0 or os.path.ismount(mount_point)');
    expect(script).toContain('timeout=1.5');
    expect(script).not.toContain('time.time() + 4.0');
  });
});
