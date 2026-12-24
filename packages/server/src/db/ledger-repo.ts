import type { UsageSession } from '@colab-deck/shared';
import type { StatementCache } from './statement-cache.js';

export class LedgerRepo {
  constructor(private readonly stmts: StatementCache) {}

  insertUsageSession(session: UsageSession): void {
    this.stmts
      .prepare(
        `INSERT OR REPLACE INTO usage_sessions (
          id, account_id, account_email, runtime_id, accelerator, shape,
          profile_name, started_at, ended_at, start_ccu, end_ccu, consumed_ccu, stop_reason
        ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        session.id,
        session.accountId,
        session.accountEmail,
        session.runtimeId,
        session.accelerator,
        session.shape,
        session.startedAt,
        session.endedAt,
        session.startCcu,
        session.endCcu,
        session.consumedCcu,
        session.stopReason,
      );
  }

  listUsageSessions(limit = 200): UsageSession[] {
    const rows = this.stmts
      .prepare('SELECT * FROM usage_sessions ORDER BY started_at DESC LIMIT ?')
      .all(limit) as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      accountId: String(r.account_id),
      accountEmail: String(r.account_email),
      runtimeId: String(r.runtime_id),
      accelerator: r.accelerator as UsageSession['accelerator'],
      shape: r.shape as UsageSession['shape'],
      startedAt: String(r.started_at),
      endedAt: r.ended_at ? String(r.ended_at) : null,
      startCcu: Number(r.start_ccu),
      endCcu: r.end_ccu !== null && r.end_ccu !== undefined ? Number(r.end_ccu) : null,
      consumedCcu: Number(r.consumed_ccu),
      stopReason: r.stop_reason ? String(r.stop_reason) : null,
    }));
  }

  getActiveSessionForRuntime(runtimeId: string): UsageSession | null {
    const row = this.stmts
      .prepare(
        'SELECT * FROM usage_sessions WHERE runtime_id = ? AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1',
      )
      .get(runtimeId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      accountId: String(row.account_id),
      accountEmail: String(row.account_email),
      runtimeId: String(row.runtime_id),
      accelerator: row.accelerator as UsageSession['accelerator'],
      shape: row.shape as UsageSession['shape'],
      startedAt: String(row.started_at),
      endedAt: null,
      startCcu: Number(row.start_ccu),
      endCcu: null,
      consumedCcu: Number(row.consumed_ccu),
      stopReason: null,
    };
  }

  closeUsageSession(params: {
    runtimeId: string;
    endedAt: string;
    endCcu: number | null;
    consumedCcu: number;
    stopReason: string;
  }): void {
    this.stmts
      .prepare(
        `UPDATE usage_sessions
         SET ended_at = ?, end_ccu = ?, consumed_ccu = ?, stop_reason = ?
         WHERE runtime_id = ? AND ended_at IS NULL`,
      )
      .run(params.endedAt, params.endCcu, params.consumedCcu, params.stopReason, params.runtimeId);
  }

  getLatestEndedSessionForRuntime(runtimeId: string): UsageSession | null {
    const row = this.stmts
      .prepare(
        'SELECT * FROM usage_sessions WHERE runtime_id = ? AND ended_at IS NOT NULL ORDER BY ended_at DESC LIMIT 1',
      )
      .get(runtimeId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      accountId: String(row.account_id),
      accountEmail: String(row.account_email),
      runtimeId: String(row.runtime_id),
      accelerator: row.accelerator as UsageSession['accelerator'],
      shape: row.shape as UsageSession['shape'],
      startedAt: String(row.started_at),
      endedAt: row.ended_at ? String(row.ended_at) : null,
      startCcu: Number(row.start_ccu),
      endCcu: row.end_ccu !== null && row.end_ccu !== undefined ? Number(row.end_ccu) : null,
      consumedCcu: Number(row.consumed_ccu),
      stopReason: row.stop_reason ? String(row.stop_reason) : null,
    };
  }

  updateEndedSessionCcu(params: { id: string; endCcu: number; consumedCcu: number }): void {
    this.stmts
      .prepare('UPDATE usage_sessions SET end_ccu = ?, consumed_ccu = ? WHERE id = ?')
      .run(params.endCcu, params.consumedCcu, params.id);
  }
}
