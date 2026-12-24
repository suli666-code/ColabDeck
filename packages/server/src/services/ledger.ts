import crypto from 'node:crypto';
import {
  type AccountSummary,
  type LedgerSummary,
  REFERENCE_CCU_RATES,
  type RuntimeInstance,
  type UsageSession,
} from '@colab-deck/shared';
import type { ColabDeckDb } from '../db/sqlite.js';
import type { EventBus } from './event-bus.js';

function formatLocalMonth(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  return `${year}-${month}`;
}

function formatLocalDate(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export class LedgerService {
  private readonly db: ColabDeckDb;
  private readonly eventBus: EventBus;
  private readonly getAccounts: () => AccountSummary[];
  private readonly getRuntimes: () => RuntimeInstance[];

  constructor(deps: {
    db: ColabDeckDb;
    eventBus: EventBus;
    getAccounts: () => AccountSummary[];
    getRuntimes: () => RuntimeInstance[];
  }) {
    this.db = deps.db;
    this.eventBus = deps.eventBus;
    this.getAccounts = deps.getAccounts;
    this.getRuntimes = deps.getRuntimes;
  }

  startSession(params: {
    runtime: RuntimeInstance;
    startCcu: number;
  }): UsageSession {
    const session: UsageSession = {
      id: `sess-${crypto.randomUUID().slice(0, 10)}`,
      accountId: params.runtime.accountId,
      accountEmail: params.runtime.accountEmail,
      runtimeId: params.runtime.id,
      accelerator: params.runtime.accelerator,
      shape: params.runtime.shape,
      startedAt: new Date().toISOString(),
      endedAt: null,
      startCcu: params.startCcu,
      endCcu: null,
      consumedCcu: 0,
      stopReason: null,
    };
    this.db.insertUsageSession(session);
    this.eventBus.emit({ type: 'ledger.updated', summary: this.getSummary() });
    return session;
  }

  endSession(params: {
    runtimeId: string;
    endCcu: number | null;
    stopReason: string;
  }): void {
    const active = this.db.getActiveSessionForRuntime(params.runtimeId);
    if (!active) return;

    const endedAt = new Date().toISOString();
    const elapsedHours = Math.max(
      0,
      (Date.parse(endedAt) - Date.parse(active.startedAt)) / 3600_000,
    );
    const rate = REFERENCE_CCU_RATES[active.accelerator] ?? 1.0;

    let consumed = elapsedHours * rate;
    if (params.endCcu !== null && active.startCcu > params.endCcu) {
      const delta = active.startCcu - params.endCcu;
      if (delta > 0.005) {
        consumed = delta;
      }
    }

    this.db.closeUsageSession({
      runtimeId: params.runtimeId,
      endedAt,
      endCcu: params.endCcu,
      consumedCcu: Number(consumed.toFixed(4)),
      stopReason: params.stopReason,
    });
    this.eventBus.emit({ type: 'ledger.updated', summary: this.getSummary() });
  }

  reconcileEndedSessionCcu(runtimeId: string, endCcu: number): void {
    if (!Number.isFinite(endCcu)) return;
    const ended = this.db.getLatestEndedSessionForRuntime(runtimeId);
    if (!ended) return;

    let consumedCcu = ended.consumedCcu;
    if (ended.startCcu > endCcu) {
      const delta = ended.startCcu - endCcu;
      if (delta > 0.005) {
        consumedCcu = Number(delta.toFixed(4));
      }
    }

    this.db.updateEndedSessionCcu({
      id: ended.id,
      endCcu,
      consumedCcu,
    });
    this.eventBus.emit({ type: 'ledger.updated', summary: this.getSummary() });
  }

  listSessions(limit = 200): UsageSession[] {
    return this.db.listUsageSessions(limit);
  }

  getSummary(month?: string): LedgerSummary {
    const targetMonth = month || formatLocalMonth(new Date());
    const sessions = this.db.listUsageSessions(1000);
    const inMonth = sessions.filter((s) => {
      const startMs = Date.parse(s.startedAt);
      if (Number.isNaN(startMs)) return s.startedAt.startsWith(targetMonth);
      return formatLocalMonth(new Date(startMs)) === targetMonth;
    });

    let totalConsumedCcu = 0;
    const rawByAccelerator = new Map<string, { hours: number; ccu: number; sessions: number }>();
    const dailyMap = new Map<string, { ccu: number; hours: number }>();

    for (const sess of inMonth) {
      const startMs = Date.parse(sess.startedAt);
      const endMs = sess.endedAt ? Date.parse(sess.endedAt) : Date.now();
      const hours = Number.isNaN(startMs) ? 0 : Math.max(0, (endMs - startMs) / 3600_000);
      const ccu =
        sess.endedAt !== null
          ? sess.consumedCcu
          : hours * (REFERENCE_CCU_RATES[sess.accelerator] ?? 1.0);

      totalConsumedCcu += ccu;

      const accStats = rawByAccelerator.get(sess.accelerator) ?? { hours: 0, ccu: 0, sessions: 0 };
      accStats.hours += hours;
      accStats.ccu += ccu;
      accStats.sessions += 1;
      rawByAccelerator.set(sess.accelerator, accStats);

      const dateKey = Number.isNaN(startMs)
        ? sess.startedAt.slice(0, 10)
        : formatLocalDate(new Date(startMs));
      const dayStats = dailyMap.get(dateKey) ?? { ccu: 0, hours: 0 };
      dayStats.ccu += ccu;
      dayStats.hours += hours;
      dailyMap.set(dateKey, dayStats);
    }

    const byAccelerator: LedgerSummary['byAccelerator'] = {};
    for (const [acc, stats] of rawByAccelerator.entries()) {
      byAccelerator[acc] = {
        hours: Number(stats.hours.toFixed(2)),
        ccu: Number(stats.ccu.toFixed(2)),
        sessions: stats.sessions,
      };
    }

    const dailySeries = Array.from(dailyMap.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, stats]) => ({
        date,
        ccu: Number(stats.ccu.toFixed(2)),
        hours: Number(stats.hours.toFixed(2)),
      }));

    // Colab credits can roll over, expire or be topped up independently of
    // this machine's session history. Always use the selected account's reading.
    const accounts = this.getAccounts();
    const active = accounts.find((account) => account.isActive) ?? accounts[0];
    const balance = active?.ccuRefreshError ? null : active?.ccu;
    const rates = new Map<string, number>();
    for (const rt of this.getRuntimes()) {
      rates.set(rt.accountId, (rates.get(rt.accountId) ?? 0) + REFERENCE_CCU_RATES[rt.accelerator]);
    }
    for (const account of accounts) {
      const ccu = account.ccu;
      if (!account.ccuRefreshError && ccu && ccu.consumptionRateHourly > 0) {
        rates.set(account.id, ccu.consumptionRateHourly);
      }
    }
    const activeBurnRateHourly = Array.from(rates.values()).reduce((sum, rate) => sum + rate, 0);
    return {
      month: targetMonth,
      totalConsumedCcu: Number(totalConsumedCcu.toFixed(2)),
      remainingQuotaCcu: balance?.paidComputeUnitsBalance ?? null,
      balanceAccountId: active?.id ?? null,
      balanceFetchedAt: balance?.fetchedAt ?? null,
      activeBurnRateHourly: Number(activeBurnRateHourly.toFixed(2)),
      byAccelerator,
      dailySeries,
    };
  }

  exportSessions(format: 'csv' | 'json'): string {
    const sessions = this.listSessions(1000);
    if (format === 'json') {
      return JSON.stringify(sessions, null, 2);
    }

    const headers = [
      'id',
      'accountId',
      'accountEmail',
      'runtimeId',
      'accelerator',
      'shape',
      'startedAt',
      'endedAt',
      'startCcu',
      'endCcu',
      'consumedCcu',
      'stopReason',
    ];
    const escapeCsv = (val: unknown) => {
      const str = val === null || val === undefined ? '' : String(val);
      return /[",\n\r]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
    };
    const rows = sessions.map((s) =>
      [
        s.id,
        s.accountId,
        s.accountEmail,
        s.runtimeId,
        s.accelerator,
        s.shape,
        s.startedAt,
        s.endedAt ?? '',
        s.startCcu,
        s.endCcu ?? '',
        s.consumedCcu,
        s.stopReason ?? '',
      ]
        .map(escapeCsv)
        .join(','),
    );
    return [headers.join(','), ...rows].join('\n');
  }
}
