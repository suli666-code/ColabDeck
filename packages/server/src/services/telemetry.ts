import type { TelemetrySnapshot } from '@colab-deck/shared';
import type { ColabBackendAdapter } from '../colab/adapter.js';
import { ColabApiError } from '../colab/errors.js';
import { ContentsHttpError } from '../colab/runtime-proxy.js';
import type { ColabDeckDb } from '../db/sqlite.js';
import type { EventBus } from './event-bus.js';
import type { RuntimeService } from './runtimes.js';

export class TelemetryService {
  private readonly db: ColabDeckDb;
  private readonly getAdapter: () => ColabBackendAdapter;
  private readonly runtimeService: RuntimeService;
  private readonly eventBus: EventBus;
  private readonly historyByRuntime = new Map<string, TelemetrySnapshot[]>();
  private readonly inFlight = new Map<
    string,
    { mode: 'baseline' | 'deep'; request: Promise<TelemetrySnapshot> }
  >();
  private readonly tickCountByRuntime = new Map<string, number>();
  private readonly lastKeepAliveAtByRuntime = new Map<string, number>();
  private readonly maxHistoryPoints = 60;
  private timer: NodeJS.Timeout | null = null;

  constructor(deps: {
    db: ColabDeckDb;
    getAdapter: () => ColabBackendAdapter;
    runtimeService: RuntimeService;
    eventBus: EventBus;
  }) {
    this.db = deps.db;
    this.getAdapter = deps.getAdapter;
    this.runtimeService = deps.runtimeService;
    this.eventBus = deps.eventBus;
  }

  start(): void {
    this.stop();
    const intervalSec = Math.max(2, this.db.getSettings().telemetryIntervalSec);
    this.timer = setInterval(() => {
      void this.pollAll();
    }, intervalSec * 1000);
    this.timer.unref?.();
  }

  stop(): void {
    this.inFlight.clear();
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  restart(): void {
    this.start();
  }

  getLatest(runtimeId: string): TelemetrySnapshot | null {
    const list = this.historyByRuntime.get(runtimeId);
    if (!list || list.length === 0) return null;
    return list[list.length - 1];
  }

  getHistory(runtimeId: string): TelemetrySnapshot[] {
    return [...(this.historyByRuntime.get(runtimeId) ?? [])];
  }

  clearRuntime(runtimeId: string): void {
    this.inFlight.delete(runtimeId);
    this.historyByRuntime.delete(runtimeId);
    this.tickCountByRuntime.delete(runtimeId);
    this.lastKeepAliveAtByRuntime.delete(runtimeId);
  }

  private recordSnapshot(snapshot: TelemetrySnapshot): void {
    const list = this.historyByRuntime.get(snapshot.runtimeId) ?? [];
    list.push(snapshot);
    if (list.length > this.maxHistoryPoints) {
      list.splice(0, list.length - this.maxHistoryPoints);
    }
    this.historyByRuntime.set(snapshot.runtimeId, list);
    this.eventBus.emit({ type: 'telemetry.tick', snapshot });
  }

  async fetchNow(runtimeId: string, mode: 'baseline' | 'deep' = 'deep'): Promise<TelemetrySnapshot> {
    const rt = this.runtimeService.getRuntime(runtimeId);
    if (rt?.status !== 'connected') {
      throw new ColabApiError('RUNTIME_NOT_FOUND', `Runtime ${runtimeId} not found`, 404);
    }
    const pending = this.inFlight.get(runtimeId);
    if (pending && (pending.mode === 'deep' || mode === 'baseline')) return pending.request;

    const isCurrent = () => this.inFlight.get(runtimeId)?.request === request;
    const request: Promise<TelemetrySnapshot> = this.collectSnapshot(runtimeId, mode, isCurrent);
    this.inFlight.set(runtimeId, { mode, request });
    try {
      return await request;
    } finally {
      if (isCurrent()) this.inFlight.delete(runtimeId);
    }
  }

  private async collectSnapshot(
    runtimeId: string,
    mode: 'baseline' | 'deep',
    isCurrent: () => boolean,
  ): Promise<TelemetrySnapshot> {
    const adapter = this.getAdapter();
    try {
      const snap = await adapter.getTelemetry(runtimeId, mode);
      // A deep sample or a post-kill refresh supersedes an older poll.
      if (!isCurrent() || this.runtimeService.getRuntime(runtimeId)?.status !== 'connected') {
        return this.getLatest(runtimeId) ?? snap;
      }
      const active = Boolean(snap.hasActiveWorkload);
      if (active) {
        snap.keepAliveActive = true;
        const lastKeepAlive = this.lastKeepAliveAtByRuntime.get(runtimeId) ?? 0;
        if (Date.now() - lastKeepAlive >= 45_000) {
          this.lastKeepAliveAtByRuntime.set(runtimeId, Date.now());
          void adapter.touchKeepAlive?.(runtimeId).catch(() => undefined);
        }
      } else {
        snap.keepAliveActive = false;
      }
      this.recordSnapshot(snap);
      return snap;
    } catch (err) {
      const needsVerification =
        (err instanceof ColabApiError && (err.code === 'RUNTIME_NOT_FOUND' || err.code === 'REAUTH_REQUIRED')) ||
        (err instanceof ContentsHttpError && (err.status === 404 || err.status === 401));
      if (isCurrent() && needsVerification) {
        await this.runtimeService.verifyRuntimePresence(runtimeId);
      }
      throw err;
    }
  }

  async killProcess(
    runtimeId: string,
    pid: number,
    signal: 'SIGTERM' | 'SIGKILL',
  ): Promise<TelemetrySnapshot> {
    await this.getAdapter().killProcess(runtimeId, pid, signal);
    this.inFlight.delete(runtimeId);
    return this.fetchNow(runtimeId, 'deep');
  }

  private async pollAll(): Promise<void> {
    const runtimes = this.runtimeService.getAllRuntimes().filter((rt) => rt.status === 'connected');
    await Promise.allSettled(
      runtimes.map((rt) => {
        const latest = this.getLatest(rt.id);
        const tick = (this.tickCountByRuntime.get(rt.id) ?? 0) + 1;
        this.tickCountByRuntime.set(rt.id, tick);
        const mode: 'baseline' | 'deep' =
          latest?.hasActiveWorkload || tick % 3 === 0 ? 'deep' : 'baseline';
        return this.fetchNow(rt.id, mode);
      }),
    );
  }
}
