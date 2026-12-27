import crypto from 'node:crypto';
import type {
  AcceleratorModel,
  ConnectRuntimeSchema,
  DriveMountMethod,
  PreemptedRuntimeNotice,
  RuntimeInstance,
  RuntimeQueueState,
  RuntimeShape,
  RuntimeSpecInfo,
  RuntimeVariant,
} from '@colab-deck/shared';
import type { z } from 'zod';
import type { AccountManager } from '../auth/manager.js';
import type { ColabBackendAdapter } from '../colab/adapter.js';
import { ColabApiError } from '../colab/errors.js';
import { ConnectionRefresher } from '../colab/refresher.js';
import type { ColabDeckDb } from '../db/sqlite.js';
import type { CcuPollerService } from './ccu-poller.js';
import type { EventBus } from './event-bus.js';
import type { LedgerService } from './ledger.js';

export type ConnectRuntimeInput = z.infer<typeof ConnectRuntimeSchema>;

function variantForAccelerator(acc: AcceleratorModel, requestedVariant: RuntimeVariant): RuntimeVariant {
  if (acc === 'CPU') return 'DEFAULT';
  if (acc === 'V5E1' || acc === 'V28') return 'TPU';
  return requestedVariant === 'DEFAULT' || requestedVariant === 'TPU' ? 'GPU' : requestedVariant;
}

export class RuntimeService {
  private readonly db: ColabDeckDb;
  private readonly accounts: AccountManager;
  private readonly getAdapter: () => ColabBackendAdapter;
  private readonly eventBus: EventBus;
  private readonly ledger: LedgerService;
  private readonly ccuPoller: CcuPollerService;
  private readonly refresher: ConnectionRefresher;

  private readonly managedRuntimes = new Map<string, RuntimeInstance>();
  private readonly externalRuntimes = new Map<string, RuntimeInstance>();
  private readonly externalProxyTokens = new Map<string, string>();
  private readonly queueControllers = new Map<string, { cancelled: boolean }>();
  private recentPreempted: PreemptedRuntimeNotice[] = [];
  private backgroundEnabled = false;
  private readonly missingRuntimes = new Map<string, { firstSeen: number; lastSeen: number; count: number }>();
  private readonly verificationInFlight = new Map<string, Promise<void>>();
  private readonly refreshInFlight = new Map<string, Promise<RuntimeInstance>>();
  private readonly disconnectInFlight = new Map<string, Promise<void>>();

  private onBeforeDisconnectHook?: (
    runtimeId: string,
    info?: { driveMounted: boolean; driveMountMethod?: DriveMountMethod },
  ) => Promise<void>;
  private onTokenRefreshedHook?: (runtimeId: string) => Promise<void>;
  private onRuntimeReadyHook?: (runtime: RuntimeInstance) => void;

  constructor(deps: {
    db: ColabDeckDb;
    accounts: AccountManager;
    getAdapter: () => ColabBackendAdapter;
    eventBus: EventBus;
    ledger: LedgerService;
    ccuPoller: CcuPollerService;
  }) {
    this.db = deps.db;
    this.accounts = deps.accounts;
    this.getAdapter = deps.getAdapter;
    this.eventBus = deps.eventBus;
    this.ledger = deps.ledger;
    this.ccuPoller = deps.ccuPoller;

    this.refresher = new ConnectionRefresher({
      onRefresh: async (runtimeId) => {
        try {
          const updated = await this.refreshRuntimeConnection(runtimeId);
          return { tokenExpiresAt: updated.tokenExpiresAt };
        } catch (err) {
          if (!this.refresher.has(runtimeId)) return null;
          if (err instanceof ColabApiError && err.code === 'RUNTIME_NOT_FOUND') {
            await this.verifyRuntimePresence(runtimeId);
            if (!this.getRuntime(runtimeId)) return null;
          }
          throw err;
        }
      },
      onError: () => {
        // Ignore transient refresh failure; next poll or request will reconcile
      },
    });

    this.rehydrateFromDb();
  }

  setBackgroundEnabled(enabled: boolean): void {
    this.backgroundEnabled = enabled;
  }

  isBackgroundEnabled(): boolean {
    return this.backgroundEnabled;
  }

  getRecentPreempted(): PreemptedRuntimeNotice[] {
    return [...this.recentPreempted];
  }

  dismissPreempted(runtimeId: string): void {
    this.recentPreempted = this.recentPreempted.filter((n) => n.runtimeId !== runtimeId);
  }

  setLifecycleHooks(hooks: {
    onBeforeDisconnect?: (
      runtimeId: string,
      info?: { driveMounted: boolean; driveMountMethod?: DriveMountMethod },
    ) => Promise<void>;
    onTokenRefreshed?: (runtimeId: string) => Promise<void>;
    onRuntimeReady?: (runtime: RuntimeInstance) => void;
  }): void {
    this.onBeforeDisconnectHook = hooks.onBeforeDisconnect;
    this.onTokenRefreshedHook = hooks.onTokenRefreshed;
    this.onRuntimeReadyHook = hooks.onRuntimeReady;
  }

  private rehydrateFromDb(): void {
    const rows = this.db.listManagedRuntimeRows();
    for (const row of rows) {
      const account = this.accounts.getAccount(row.account_id);
      if (!account) continue;
      const rt: RuntimeInstance = {
        id: row.runtime_id,
        accountId: row.account_id,
        accountEmail: account.email,
        label: row.label,
        ownership: 'managed',
        status: 'connected',
        variant: row.variant as RuntimeVariant,
        accelerator: row.accelerator as AcceleratorModel,
        shape: row.shape as RuntimeShape,
        endpoint: row.endpoint,
        baseUrl: row.base_url,
        tokenExpiresAt: row.token_expiry,
        driveMounted: row.drive_mounted === 1,
        workspaceReady: row.drive_mounted === 1,
        createdAt: row.created_at,
      };
      this.managedRuntimes.set(rt.id, rt);
      this.refresher.schedule(rt.id, rt.tokenExpiresAt);
    }
  }

  stop(): void {
    this.setBackgroundEnabled(false);
    this.refresher.cancelAll();
    this.refreshInFlight.clear();
    for (const ctrl of this.queueControllers.values()) {
      ctrl.cancelled = true;
    }
    this.queueControllers.clear();
  }

  getRuntimeProxyAuth(runtimeId: string): {
    accountId: string;
    endpoint: string;
    baseUrl: string;
    proxyToken: string;
  } | null {
    const managed = this.managedRuntimes.get(runtimeId);
    if (managed) {
      const token = this.db.getRuntimeProxyToken(runtimeId);
      if (token) {
        return {
          accountId: managed.accountId,
          endpoint: managed.endpoint,
          baseUrl: managed.baseUrl,
          proxyToken: token,
        };
      }
    }
    const external = this.externalRuntimes.get(runtimeId);
    if (external) {
      const token = this.externalProxyTokens.get(runtimeId);
      if (token) {
        return {
          accountId: external.accountId,
          endpoint: external.endpoint,
          baseUrl: external.baseUrl,
          proxyToken: token,
        };
      }
    }
    return null;
  }

  getRuntime(runtimeId: string): RuntimeInstance | null {
    const rt = this.managedRuntimes.get(runtimeId) ?? this.externalRuntimes.get(runtimeId);
    return rt ? { ...rt } : null;
  }

  getManagedRuntimes(): RuntimeInstance[] {
    return Array.from(this.managedRuntimes.values()).map((rt) => ({ ...rt }));
  }

  getAllRuntimes(): RuntimeInstance[] {
    return [
      ...this.getManagedRuntimes(),
      ...Array.from(this.externalRuntimes.values()).map((rt) => ({ ...rt })),
    ];
  }

  getActiveAcceleratorsForAccount(accountId: string): AcceleratorModel[] {
    return this.getAllRuntimes()
      .filter((r) => r.accountId === accountId)
      .map((r) => r.accelerator);
  }

  async listRuntimeSpecs(accountId?: string): Promise<RuntimeSpecInfo[]> {
    const account = accountId
      ? this.accounts.getAccount(accountId)
      : this.accounts.getActiveAccount();
    if (!account) {
      throw new ColabApiError('VALIDATION_ERROR', 'No active Google account available', 400);
    }
    return this.getAdapter().listRuntimeSpecs(account.id);
  }

  async reconcileRuntimes(accountId?: string): Promise<RuntimeInstance[]> {
    const targetAccounts = accountId
      ? [this.accounts.getAccount(accountId)].filter((a): a is NonNullable<typeof a> => Boolean(a))
      : this.accounts.listAccounts().filter((a) => a.status !== 'reauth_required');

    const adapter = this.getAdapter();
    // Keep instance identities so an old response cannot remove a new allocation
    // or rediscover an instance that was released while the request was in flight.
    const knownRuntimes = new Map([...this.externalRuntimes, ...this.managedRuntimes]);
    let changed = false;
    const newlyDiscoveredExternal: RuntimeInstance[] = [];

    const settled = await Promise.allSettled(
      targetAccounts.map(async (account) => ({
        account,
        remote: await adapter.listRuntimes(account.id),
      })),
    );

    for (const result of settled) {
      if (result.status === 'rejected') {
        if (result.reason instanceof ColabApiError && result.reason.code === 'REAUTH_REQUIRED') {
          changed = true;
        }
        continue;
      }

      const { account, remote } = result.value;
      const remoteById = new Map(remote.map((r) => [r.id, r]));
      const remoteByEndpoint = new Map(remote.map((r) => [r.endpoint, r]));

      for (const [id, managed] of Array.from(this.managedRuntimes.entries())) {
        if (
          managed.accountId !== account.id ||
          knownRuntimes.get(id) !== managed ||
          managed.status !== 'connected'
        ) continue;
        const matched = remoteById.get(id) ?? remoteByEndpoint.get(managed.endpoint);
        if (!matched) {
          await this.verifyRuntimePresence(id);
          changed ||= !this.managedRuntimes.has(id);
        } else {
          this.missingRuntimes.delete(id);
          if (matched.proxyToken) {
            this.db.updateRuntimeProxyToken(id, matched.proxyToken, matched.tokenExpiresAt);
          }
          managed.baseUrl = matched.baseUrl || managed.baseUrl;
          managed.tokenExpiresAt = matched.tokenExpiresAt;
        }
      }

      for (const [extId, ext] of Array.from(this.externalRuntimes.entries())) {
        if (
          ext.accountId !== account.id ||
          knownRuntimes.get(extId) !== ext ||
          ext.status !== 'connected'
        ) continue;
        if (!remoteById.has(extId) && !remoteByEndpoint.has(ext.endpoint)) {
          await this.verifyRuntimePresence(extId);
          changed ||= !this.externalRuntimes.has(extId);
        } else {
          this.missingRuntimes.delete(extId);
        }
      }

      const knownEndpoints = new Set(
        [...knownRuntimes.values(), ...this.managedRuntimes.values()]
          .filter((rt) => rt.accountId === account.id)
          .map((rt) => rt.endpoint),
      );

      for (const rec of remote) {
        if (this.managedRuntimes.has(rec.id)) continue;
        const existing = this.externalRuntimes.get(rec.id);
        if (existing) {
          if (
            existing !== knownRuntimes.get(rec.id) ||
            existing.accountId !== account.id ||
            existing.status !== 'connected'
          ) continue;
        } else if (knownRuntimes.has(rec.id) || knownEndpoints.has(rec.endpoint)) {
          continue;
        }
        if (rec.proxyToken) {
          this.externalProxyTokens.set(rec.id, rec.proxyToken);
        }
        if (existing) {
          existing.baseUrl = rec.baseUrl || existing.baseUrl;
          existing.tokenExpiresAt = rec.tokenExpiresAt;
          existing.endpoint = rec.endpoint;
          this.refresher.schedule(rec.id, rec.tokenExpiresAt);
        } else {
          const extInstance: RuntimeInstance = {
            id: rec.id,
            accountId: account.id,
            accountEmail: account.email,
            label: `Colab Web · ${rec.accelerator}`,
            ownership: rec.ownershipHint ?? 'external',
            status: 'connected',
            variant: rec.variant,
            accelerator: rec.accelerator,
            shape: rec.shape,
            endpoint: rec.endpoint,
            baseUrl: rec.baseUrl,
            tokenExpiresAt: rec.tokenExpiresAt,
            driveMounted: false,
            workspaceReady: false,
            createdAt: new Date().toISOString(),
          };
          this.externalRuntimes.set(rec.id, extInstance);
          this.refresher.schedule(rec.id, rec.tokenExpiresAt);
          newlyDiscoveredExternal.push(extInstance);
          changed = true;
        }
      }
    }

    if (this.backgroundEnabled) {
      for (const ext of newlyDiscoveredExternal) {
        if (this.externalRuntimes.get(ext.id) !== ext || ext.status !== 'connected') continue;
        const token = this.externalProxyTokens.get(ext.id) || '';
        this.onRuntimeReadyHook?.(ext);
        void adapter.onRuntimeConnected?.(ext, token).catch(() => undefined);
      }
    }
    if (changed) {
      this.eventBus.emit({ type: 'runtimes.updated', runtimes: this.getAllRuntimes() });
    }
    return this.getAllRuntimes();
  }

  cancelQueue(requestId: string): void {
    const ctrl = this.queueControllers.get(requestId);
    if (ctrl) {
      ctrl.cancelled = true;
    }
  }

  async connectRuntime(input: ConnectRuntimeInput): Promise<RuntimeInstance> {
    const account = input.accountId
      ? this.accounts.getAccount(input.accountId)
      : this.accounts.getActiveAccount();
    if (!account) {
      throw new ColabApiError('VALIDATION_ERROR', 'No active Google account selected', 400);
    }

    const requestId = crypto.randomUUID();
    const ctrl = { cancelled: false };
    this.queueControllers.set(requestId, ctrl);

    const fallbackChain: AcceleratorModel[] = [
      input.accelerator,
      ...input.fallbackAccelerators.filter((a, idx, arr) => a !== input.accelerator && arr.indexOf(a) === idx),
    ];
    const shape: RuntimeShape = input.highMem ? 'SHAPE_HIGHMEM' : 'SHAPE_STANDARD';
    const maxAttempts = input.retryOnUnavailable ? input.maxRetryAttempts : 1;
    const adapter = this.getAdapter();

    try {
      let lastUnavailableErr: ColabApiError | null = null;

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        for (const candidate of fallbackChain) {
          if (ctrl.cancelled) {
            throw new ColabApiError('VALIDATION_ERROR', 'Runtime launch cancelled by user', 499);
          }

          const queueState: RuntimeQueueState = {
            attempt,
            activeCandidate: candidate,
            fallbackChain,
            nextRetryAt: null,
            lastError: lastUnavailableErr?.message,
          };
          this.eventBus.emit({
            type: 'runtime.queue_progress',
            requestId,
            accountId: account.id,
            state: queueState,
          });

          try {
            const record = await adapter.assignRuntime(account.id, {
              variant: variantForAccelerator(candidate, input.variant),
              accelerator: candidate,
              shape,
            });

            const createdAt = new Date().toISOString();
            const label =
              input.label ||
              `${record.accelerator} ${record.shape === 'SHAPE_HIGHMEM' ? 'High-RAM' : 'Standard'}`;

            this.db.saveManagedRuntime({
              runtimeId: record.id,
              accountId: account.id,
              label,
              variant: record.variant,
              accelerator: record.accelerator,
              shape: record.shape,
              endpoint: record.endpoint,
              baseUrl: record.baseUrl,
              proxyToken: record.proxyToken,
              tokenExpiry: record.tokenExpiresAt,
              driveMounted: false,
              createdAt,
            });

            const instance: RuntimeInstance = {
              id: record.id,
              accountId: account.id,
              accountEmail: account.email,
              label,
              ownership: 'managed',
              status: 'connected',
              variant: record.variant,
              accelerator: record.accelerator,
              shape: record.shape,
              endpoint: record.endpoint,
              baseUrl: record.baseUrl,
              tokenExpiresAt: record.tokenExpiresAt,
              driveMounted: false,
              workspaceReady: false,
              createdAt,
            };

            this.managedRuntimes.set(instance.id, instance);
            this.refresher.schedule(instance.id, instance.tokenExpiresAt);
            // A long allocation or an earlier failed refresh can leave the
            // original account snapshot too old to measure this session.
            const billingAccount = this.accounts.getAccount(account.id);
            this.ledger.startSession({
              runtime: instance,
              startCcu: billingAccount?.ccuRefreshError ? 0 : billingAccount?.ccu?.paidComputeUnitsBalance ?? 0,
            });
            if (this.backgroundEnabled) {
              // Start Drive auto-mount synchronously BEFORE emitting runtimes.updated so it
              // acquires the helper kernel priority lock ahead of UI telemetry/terminal probes.
              this.onRuntimeReadyHook?.(instance);
              void this.ccuPoller.refreshAccountNow(account.id).catch(() => undefined);
              void adapter.onRuntimeConnected?.(instance, record.proxyToken).catch(() => undefined);
              this.eventBus.emit({ type: 'runtimes.updated', runtimes: this.getAllRuntimes() });
            } else {
              this.eventBus.emit({ type: 'runtimes.updated', runtimes: this.getAllRuntimes() });
              await adapter.onRuntimeConnected?.(instance, record.proxyToken);
              await this.ccuPoller.refreshAccountNow(account.id).catch(() => undefined);
            }

            return this.getRuntime(instance.id)!;
          } catch (err) {
            if (err instanceof ColabApiError && err.code === 'ACCELERATOR_UNAVAILABLE') {
              lastUnavailableErr = err;
              continue;
            }
            throw err;
          }
        }

        if (attempt < maxAttempts) {
          const nextRetryAt = new Date(Date.now() + input.retryIntervalSec * 1000).toISOString();
          this.eventBus.emit({
            type: 'runtime.queue_progress',
            requestId,
            accountId: account.id,
            state: {
              attempt,
              activeCandidate: fallbackChain[fallbackChain.length - 1],
              fallbackChain,
              nextRetryAt,
              lastError: lastUnavailableErr?.message,
            },
          });
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, input.retryIntervalSec * 1000);
            t.unref?.();
          });
        }
      }

      throw (
        lastUnavailableErr ??
        new ColabApiError(
          'ACCELERATOR_UNAVAILABLE',
          `No accelerators available for candidates: ${fallbackChain.join(', ')}`,
          503,
        )
      );
    } finally {
      this.queueControllers.delete(requestId);
    }
  }

  async refreshRuntimeConnection(runtimeId: string): Promise<RuntimeInstance> {
    const managed = this.managedRuntimes.get(runtimeId);
    const existing = managed ?? this.externalRuntimes.get(runtimeId);
    if (!existing || existing.status === 'releasing' || existing.status === 'terminated') {
      throw new ColabApiError('RUNTIME_NOT_FOUND', `Runtime ${runtimeId} not found`, 404);
    }
    const pending = this.refreshInFlight.get(runtimeId);
    if (pending) return pending;

    const adapter = this.getAdapter();
    const assertCurrent = () => {
      if (this.refreshInFlight.get(runtimeId) !== refresh) {
        throw new ColabApiError('RUNTIME_NOT_FOUND', `Runtime ${runtimeId} was disconnected during refresh`, 404);
      }
    };
    const refresh = (async () => {
      const refreshed = await adapter.refreshRuntimeConnection(existing.accountId, runtimeId);
      assertCurrent();
      this.missingRuntimes.delete(runtimeId);
      if (managed) {
        this.db.updateRuntimeProxyToken(runtimeId, refreshed.proxyToken, refreshed.tokenExpiresAt);
      } else if (refreshed.proxyToken) {
        this.externalProxyTokens.set(runtimeId, refreshed.proxyToken);
      }
      existing.baseUrl = refreshed.baseUrl || existing.baseUrl;
      existing.tokenExpiresAt = refreshed.tokenExpiresAt;
      existing.status = 'connected';

      await adapter.onRuntimeTokenRefreshed?.(runtimeId, existing.baseUrl, refreshed.proxyToken);
      assertCurrent();
      await this.onTokenRefreshedHook?.(runtimeId);
      assertCurrent();
      this.refresher.schedule(runtimeId, existing.tokenExpiresAt);
      this.eventBus.emit({ type: 'runtimes.updated', runtimes: this.getAllRuntimes() });
      return { ...existing };
    })();
    this.refreshInFlight.set(runtimeId, refresh);
    try {
      return await refresh;
    } finally {
      if (this.refreshInFlight.get(runtimeId) === refresh) this.refreshInFlight.delete(runtimeId);
    }
  }

  // A proxy 404, an omitted list entry, or an expired OAuth token is not proof
  // of preemption. Require repeated control-plane NOT_FOUND responses over time.
  async verifyRuntimePresence(runtimeId: string): Promise<void> {
    const pending = this.verificationInFlight.get(runtimeId);
    if (pending) return pending;
    const target = this.getRuntime(runtimeId);
    if (!target || target.status === 'releasing' || target.status === 'terminated') return;
    const verification = (async () => {
      try {
        // Only this control-plane request can provide NOT_FOUND evidence.
        // A failing proxy/kernel refresh hook must never count as such evidence.
        await this.getAdapter().refreshRuntimeConnection(target.accountId, runtimeId);
        this.missingRuntimes.delete(runtimeId);
      } catch (err) {
        if (!this.getRuntime(runtimeId) || this.getRuntime(runtimeId)?.status === 'releasing') return;
        if (!(err instanceof ColabApiError) || err.code !== 'RUNTIME_NOT_FOUND') {
          // Failed authorization and network failures provide no evidence of removal.
          this.missingRuntimes.delete(runtimeId);
          return;
        }
        const now = Date.now();
        if (now - Date.parse(target.createdAt) < 90_000) return;
        const previous = this.missingRuntimes.get(runtimeId);
        if (previous && now - previous.lastSeen < 15_000) return;
        const missing = {
          firstSeen: previous?.firstSeen ?? now,
          lastSeen: now,
          count: (previous?.count ?? 0) + 1,
        };
        this.missingRuntimes.set(runtimeId, missing);
        console.warn(`[ColabDeck][RuntimePresence] runtime=${runtimeId} controlPlane=NOT_FOUND confirmations=${missing.count}`);
        if (missing.count >= 3 && now - missing.firstSeen >= 30_000) {
          await this.handleRuntimePreempted(runtimeId, 'Colab 实例管理接口持续返回不存在（已多次复核；具体释放原因未知）');
        }
      }
    })();
    this.verificationInFlight.set(runtimeId, verification);
    try {
      await verification;
    } finally {
      this.verificationInFlight.delete(runtimeId);
    }
  }

  async disconnectRuntime(runtimeId: string, stopReason = 'manual_release'): Promise<void> {
    const existing = this.disconnectInFlight.get(runtimeId);
    if (existing) {
      return existing;
    }

    const managed = this.managedRuntimes.get(runtimeId);
    const external = this.externalRuntimes.get(runtimeId);
    const target = managed ?? external;
    if (!target) {
      throw new ColabApiError('RUNTIME_NOT_FOUND', `Runtime ${runtimeId} not found`, 404);
    }

    const task = (async () => {
      target.status = 'releasing';
      this.missingRuntimes.delete(runtimeId);
      this.refreshInFlight.delete(runtimeId);
      this.refresher.cancel(runtimeId);
      this.eventBus.emit({ type: 'runtimes.updated', runtimes: this.getAllRuntimes() });

      await this.onBeforeDisconnectHook?.(runtimeId, {
        driveMounted: target.driveMounted,
        driveMountMethod: target.driveMountMethod,
      }).catch(() => undefined);

      const adapter = this.getAdapter();
      const auth = this.getRuntimeProxyAuth(runtimeId);
      const proxyToken = auth?.proxyToken ?? this.db.getRuntimeProxyToken(runtimeId);
      try {
        await adapter.deleteRuntime(
          target.accountId,
          target.id,
          proxyToken ? { baseUrl: target.baseUrl, proxyToken } : undefined,
        );
      } catch (err) {
        if (!(err instanceof ColabApiError && err.code === 'RUNTIME_NOT_FOUND')) {
          target.status = 'connected';
          this.refresher.schedule(runtimeId, target.tokenExpiresAt);
          this.eventBus.emit({ type: 'runtimes.updated', runtimes: this.getAllRuntimes() });
          throw err;
        }
      }
      await adapter.onRuntimeDisconnected?.(runtimeId).catch(() => undefined);

      if (managed) {
        this.managedRuntimes.delete(runtimeId);
        this.db.deleteManagedRuntime(runtimeId);
      }
      if (external) {
        this.externalRuntimes.delete(runtimeId);
        this.externalProxyTokens.delete(runtimeId);
      }

      if (managed) {
        this.ledger.endSession({
          runtimeId,
          endCcu: null,
          stopReason,
        });
      }

      this.eventBus.emit({ type: 'runtimes.updated', runtimes: this.getAllRuntimes() });

      void this.ccuPoller
        .refreshAccountNow(target.accountId)
        .then((updatedAcct) => {
          const endCcu = updatedAcct?.ccu?.paidComputeUnitsBalance;
          if (managed && typeof endCcu === 'number' && Number.isFinite(endCcu)) {
            this.ledger.reconcileEndedSessionCcu?.(runtimeId, endCcu);
          }
        })
        .catch(() => undefined);
    })();

    this.disconnectInFlight.set(runtimeId, task);
    try {
      await task;
    } finally {
      this.disconnectInFlight.delete(runtimeId);
    }
  }

  async handleRuntimePreempted(
    runtimeId: string,
    reason = '已被 Google Colab 远端回收或闲置释放',
  ): Promise<void> {
    const managed = this.managedRuntimes.get(runtimeId);
    const external = this.externalRuntimes.get(runtimeId);
    const target = managed ?? external;
    if (!target || target.status === 'terminated') return;
    target.status = 'terminated';
    this.missingRuntimes.delete(runtimeId);
    this.refreshInFlight.delete(runtimeId);

    this.refresher.cancel(runtimeId);
    await this.onBeforeDisconnectHook?.(runtimeId, {
      driveMounted: target.driveMounted,
      driveMountMethod: target.driveMountMethod,
    }).catch(() => undefined);
    await this.getAdapter().onRuntimeDisconnected?.(runtimeId).catch(() => undefined);

    if (managed) {
      this.managedRuntimes.delete(runtimeId);
      this.db.deleteManagedRuntime(runtimeId);

      this.ledger.endSession({
        runtimeId,
        endCcu: null,
        stopReason: 'preempted',
      });
    } else if (external) {
      this.externalRuntimes.delete(runtimeId);
      this.externalProxyTokens.delete(runtimeId);
    }

    const notice: PreemptedRuntimeNotice = {
      runtimeId: target.id,
      accountId: target.accountId,
      accountEmail: target.accountEmail,
      label: target.label,
      variant: target.variant,
      accelerator: target.accelerator,
      shape: target.shape,
      preemptedAt: new Date().toISOString(),
      reason,
    };
    this.recentPreempted = [
      notice,
      ...this.recentPreempted.filter((n) => n.runtimeId !== notice.runtimeId),
    ].slice(0, 5);

    this.eventBus.emit({ type: 'runtimes.updated', runtimes: this.getAllRuntimes() });
    this.eventBus.emit({ type: 'runtime.preempted', notice });

    if (managed) {
      void this.ccuPoller
        .refreshAccountNow(managed.accountId)
        .then((updatedAcct) => {
          const endCcu = updatedAcct?.ccu?.paidComputeUnitsBalance;
          if (typeof endCcu === 'number' && Number.isFinite(endCcu)) {
            this.ledger.reconcileEndedSessionCcu?.(runtimeId, endCcu);
          }
        })
        .catch(() => undefined);
    }
  }

  setDriveMounted(
    runtimeId: string,
    mounted: boolean,
    workspaceReady = mounted,
    method?: DriveMountMethod,
  ): void {
    const rt = this.managedRuntimes.get(runtimeId) ?? this.externalRuntimes.get(runtimeId);
    if (!rt) return;
    rt.driveMounted = mounted;
    rt.workspaceReady = workspaceReady;
    if (mounted && method) {
      rt.driveMountMethod = method;
    } else if (!mounted) {
      rt.driveMountMethod = undefined;
    }
    if (this.managedRuntimes.has(runtimeId)) {
      this.db.updateRuntimeDriveMounted(runtimeId, mounted);
    }
    this.eventBus.emit({ type: 'runtimes.updated', runtimes: this.getAllRuntimes() });
  }
}
