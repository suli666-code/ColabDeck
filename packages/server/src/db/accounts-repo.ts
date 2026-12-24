import type { DatabaseSync } from 'node:sqlite';
import type { AccountStatus, AccountSummary, CcuInfo } from '@colab-deck/shared';
import type { CredentialVault } from './crypto.js';
import { runInTransaction, type StatementCache } from './statement-cache.js';

export interface StoredOAuthTokens {
  accessToken: string;
  refreshToken: string;
  expiryDate: number;
  tokenType?: string;
  idToken?: string;
}

export interface AccountRow {
  id: string;
  email: string;
  name: string;
  avatar_url: string | null;
  scopes_json: string;
  encrypted_tokens: string;
  status: AccountStatus;
  status_message: string | null;
  is_active: number;
  last_ccu_json: string | null;
  updated_at: string;
}

export class AccountsRepo {
  constructor(
    private readonly db: DatabaseSync,
    private readonly stmts: StatementCache,
    private readonly vault: CredentialVault,
  ) {}

  listAccountRows(): AccountRow[] {
    const rows = this.stmts
      .prepare('SELECT * FROM accounts ORDER BY is_active DESC, updated_at DESC')
      .all() as unknown as AccountRow[];
    return rows.map((row) => ({ ...row }));
  }

  getAccountRow(id: string): AccountRow | null {
    const row = this.stmts
      .prepare('SELECT * FROM accounts WHERE id = ?')
      .get(id) as AccountRow | undefined;
    return row ? { ...row } : null;
  }

  getAccountRowByEmail(email: string): AccountRow | null {
    const row = this.stmts
      .prepare('SELECT * FROM accounts WHERE email = ?')
      .get(email) as AccountRow | undefined;
    return row ? { ...row } : null;
  }

  rowToAccountSummary(row: AccountRow): AccountSummary {
    return {
      id: row.id,
      email: row.email,
      name: row.name,
      avatarUrl: row.avatar_url,
      scopes: JSON.parse(row.scopes_json) as string[],
      status: row.status,
      statusMessage: row.status_message,
      isActive: row.is_active === 1,
      ccu: row.last_ccu_json ? (JSON.parse(row.last_ccu_json) as CcuInfo) : null,
      updatedAt: row.updated_at,
    };
  }

  upsertAccount(params: {
    id: string;
    email: string;
    name: string;
    avatarUrl?: string | null;
    scopes: string[];
    tokens: StoredOAuthTokens;
    status?: AccountStatus;
    statusMessage?: string | null;
    isActive?: boolean;
    ccu?: CcuInfo | null;
  }): AccountSummary {
    const now = new Date().toISOString();
    const encryptedTokens = this.vault.encryptJson(params.tokens);

    return runInTransaction(this.db, () => {
      if (params.isActive) {
        this.stmts.prepare('UPDATE accounts SET is_active = 0').run();
      }

      const existing = this.getAccountRow(params.id) || this.getAccountRowByEmail(params.email);
      const id = existing ? existing.id : params.id;
      const isActiveNum =
        params.isActive !== undefined
          ? params.isActive
            ? 1
            : 0
          : existing
            ? existing.is_active
            : 0;

      if (existing) {
        this.stmts
          .prepare(
            `UPDATE accounts SET
              name = ?, avatar_url = ?, scopes_json = ?, encrypted_tokens = ?,
              status = ?, status_message = ?, is_active = ?,
              last_ccu_json = COALESCE(?, last_ccu_json), updated_at = ?
             WHERE id = ?`,
          )
          .run(
            params.name,
            params.avatarUrl ?? existing.avatar_url,
            JSON.stringify(params.scopes),
            encryptedTokens,
            params.status ?? 'active',
            params.statusMessage ?? null,
            isActiveNum,
            params.ccu !== undefined ? (params.ccu ? JSON.stringify(params.ccu) : null) : null,
            now,
            id,
          );
      } else {
        const hasAnyActive =
          (
            this.stmts
              .prepare('SELECT COUNT(*) AS cnt FROM accounts WHERE is_active = 1')
              .get() as { cnt: number }
          ).cnt > 0;
        const activeFlag =
          params.isActive !== undefined ? (params.isActive ? 1 : 0) : hasAnyActive ? 0 : 1;

        this.stmts
          .prepare(
            `INSERT INTO accounts (
              id, email, name, avatar_url, scopes_json, encrypted_tokens,
              status, status_message, is_active, last_ccu_json, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            id,
            params.email,
            params.name,
            params.avatarUrl ?? null,
            JSON.stringify(params.scopes),
            encryptedTokens,
            params.status ?? 'active',
            params.statusMessage ?? null,
            activeFlag,
            params.ccu ? JSON.stringify(params.ccu) : null,
            now,
          );
      }

      const updated = this.getAccountRow(id)!;
      return this.rowToAccountSummary(updated);
    });
  }

  getAccountTokens(accountId: string): StoredOAuthTokens {
    const row = this.getAccountRow(accountId);
    if (!row) {
      throw new Error(`Account not found: ${accountId}`);
    }
    return this.vault.decryptJson<StoredOAuthTokens>(row.encrypted_tokens);
  }

  updateAccountTokens(accountId: string, tokens: StoredOAuthTokens): void {
    const encrypted = this.vault.encryptJson(tokens);
    this.stmts
      .prepare(
        'UPDATE accounts SET encrypted_tokens = ?, status = ?, status_message = NULL, updated_at = ? WHERE id = ?',
      )
      .run(encrypted, 'active', new Date().toISOString(), accountId);
  }

  updateAccountStatus(accountId: string, status: AccountStatus, statusMessage: string | null): void {
    this.stmts
      .prepare('UPDATE accounts SET status = ?, status_message = ?, updated_at = ? WHERE id = ?')
      .run(status, statusMessage, new Date().toISOString(), accountId);
  }

  updateAccountCcu(accountId: string, ccu: CcuInfo): void {
    this.stmts
      .prepare(
        `UPDATE accounts
         SET last_ccu_json = ?,
             status = CASE WHEN status = 'error' THEN 'active' ELSE status END,
             status_message = CASE WHEN status = 'error' THEN NULL ELSE status_message END,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(JSON.stringify(ccu), new Date().toISOString(), accountId);
  }

  setActiveAccount(accountId: string): void {
    runInTransaction(this.db, () => {
      const target = this.getAccountRow(accountId);
      if (!target) {
        throw new Error(`Account not found: ${accountId}`);
      }
      this.stmts.prepare('UPDATE accounts SET is_active = 0').run();
      this.stmts
        .prepare('UPDATE accounts SET is_active = 1, updated_at = ? WHERE id = ?')
        .run(new Date().toISOString(), accountId);
    });
  }

  deleteAccount(accountId: string): void {
    runInTransaction(this.db, () => {
      const target = this.getAccountRow(accountId);
      if (!target) return;
      this.stmts.prepare('DELETE FROM accounts WHERE id = ?').run(accountId);
      if (target.is_active === 1) {
        const next = this.stmts
          .prepare('SELECT id FROM accounts ORDER BY updated_at DESC LIMIT 1')
          .get() as { id: string } | undefined;
        if (next) {
          this.stmts.prepare('UPDATE accounts SET is_active = 0').run();
          this.stmts
            .prepare('UPDATE accounts SET is_active = 1, updated_at = ? WHERE id = ?')
            .run(new Date().toISOString(), next.id);
        }
      }
    });
  }
}
