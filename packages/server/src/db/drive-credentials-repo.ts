import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { DriveCredentialSource, DriveCredentialSummary } from '@colab-deck/shared';
import type { CredentialVault } from './crypto.js';
import { runInTransaction, type StatementCache } from './statement-cache.js';

export interface StoredDriveCredentialPayload {
  source: DriveCredentialSource;
  remoteName: string;
  rcloneSectionIni: string;
  clientId?: string;
  clientSecret?: string;
  tokenJson?: string;
  rootFolderId?: string;
  teamDrive?: string;
}

export interface DriveCredentialRow {
  id: string;
  account_id: string | null;
  source: DriveCredentialSource;
  label: string;
  drive_email: string | null;
  remote_name: string;
  has_custom_client: number;
  is_default: number;
  status: 'active' | 'error';
  status_message: string | null;
  encrypted_payload: string;
  updated_at: string;
}

export class DriveCredentialsRepo {
  constructor(
    private readonly db: DatabaseSync,
    private readonly stmts: StatementCache,
    private readonly vault: CredentialVault,
  ) {}

  rowToDriveCredentialSummary(row: DriveCredentialRow): DriveCredentialSummary {
    return {
      id: row.id,
      accountId: row.account_id,
      source: row.source,
      label: row.label,
      driveEmail: row.drive_email,
      remoteName: row.remote_name,
      hasCustomClient: row.has_custom_client === 1,
      isDefault: row.is_default === 1,
      status: row.status,
      statusMessage: row.status_message,
      updatedAt: row.updated_at,
    };
  }

  listDriveCredentials(): DriveCredentialSummary[] {
    const rows = this.stmts
      .prepare('SELECT * FROM drive_credentials ORDER BY is_default DESC, updated_at DESC')
      .all() as unknown as DriveCredentialRow[];
    return rows.map((row) => this.rowToDriveCredentialSummary(row));
  }

  getDriveCredentialRow(id: string): DriveCredentialRow | null {
    const row = this.stmts
      .prepare('SELECT * FROM drive_credentials WHERE id = ?')
      .get(id) as DriveCredentialRow | undefined;
    return row ? { ...row } : null;
  }

  getDriveCredentialByAccountId(accountId: string): DriveCredentialRow | null {
    const row = this.stmts
      .prepare('SELECT * FROM drive_credentials WHERE account_id = ?')
      .get(accountId) as DriveCredentialRow | undefined;
    return row ? { ...row } : null;
  }

  getUnscopedDriveCredentialRow(): DriveCredentialRow | null {
    const row = this.stmts
      .prepare(
        'SELECT * FROM drive_credentials WHERE account_id IS NULL ORDER BY updated_at DESC LIMIT 1',
      )
      .get() as DriveCredentialRow | undefined;
    return row ? { ...row } : null;
  }

  getDriveCredentialSummary(id: string): DriveCredentialSummary | null {
    const row = this.getDriveCredentialRow(id);
    return row ? this.rowToDriveCredentialSummary(row) : null;
  }

  getDriveCredentialPayload(id: string): StoredDriveCredentialPayload {
    const row = this.getDriveCredentialRow(id);
    if (!row) {
      throw new Error(`Drive credential not found: ${id}`);
    }
    return this.vault.decryptJson<StoredDriveCredentialPayload>(row.encrypted_payload);
  }

  resolveDriveCredentialForAccount(accountId: string): {
    summary: DriveCredentialSummary;
    payload: StoredDriveCredentialPayload;
  } | null {
    const accountRow = this.stmts
      .prepare('SELECT * FROM drive_credentials WHERE account_id = ? LIMIT 1')
      .get(accountId) as DriveCredentialRow | undefined;
    const targetRow =
      accountRow ??
      (this.stmts
        .prepare(
          'SELECT * FROM drive_credentials WHERE is_default = 1 ORDER BY updated_at DESC LIMIT 1',
        )
        .get() as DriveCredentialRow | undefined);
    if (!targetRow) {
      return null;
    }
    return {
      summary: this.rowToDriveCredentialSummary(targetRow),
      payload: this.vault.decryptJson<StoredDriveCredentialPayload>(targetRow.encrypted_payload),
    };
  }

  upsertDriveCredential(params: {
    id?: string;
    accountId: string | null;
    source: DriveCredentialSource;
    label: string;
    driveEmail?: string | null;
    remoteName: string;
    hasCustomClient: boolean;
    isDefault?: boolean;
    status?: 'active' | 'error';
    statusMessage?: string | null;
    payload: StoredDriveCredentialPayload;
  }): DriveCredentialSummary {
    const now = new Date().toISOString();
    const encrypted = this.vault.encryptJson(params.payload);

    return runInTransaction(this.db, () => {
      const existing = params.accountId
        ? this.getDriveCredentialByAccountId(params.accountId)
        : this.getUnscopedDriveCredentialRow();
      const id = existing?.id ?? params.id ?? `drv-${crypto.randomUUID().slice(0, 12)}`;

      const hasAnyDefault =
        (
          this.stmts
            .prepare('SELECT COUNT(*) AS cnt FROM drive_credentials WHERE is_default = 1')
            .get() as { cnt: number }
        ).cnt > 0;
      const isDefault =
        params.isDefault !== undefined
          ? params.isDefault
          : existing
            ? existing.is_default === 1
            : !hasAnyDefault;

      if (isDefault) {
        this.stmts.prepare('UPDATE drive_credentials SET is_default = 0').run();
      }

      if (existing) {
        this.stmts
          .prepare(
            `UPDATE drive_credentials SET
              account_id = ?, source = ?, label = ?, drive_email = ?, remote_name = ?,
              has_custom_client = ?, is_default = ?, status = ?, status_message = ?,
              encrypted_payload = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(
            params.accountId,
            params.source,
            params.label,
            params.driveEmail ?? null,
            params.remoteName,
            params.hasCustomClient ? 1 : 0,
            isDefault ? 1 : 0,
            params.status ?? 'active',
            params.statusMessage ?? null,
            encrypted,
            now,
            id,
          );
      } else {
        this.stmts
          .prepare(
            `INSERT INTO drive_credentials (
              id, account_id, source, label, drive_email, remote_name,
              has_custom_client, is_default, status, status_message,
              encrypted_payload, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            id,
            params.accountId,
            params.source,
            params.label,
            params.driveEmail ?? null,
            params.remoteName,
            params.hasCustomClient ? 1 : 0,
            isDefault ? 1 : 0,
            params.status ?? 'active',
            params.statusMessage ?? null,
            encrypted,
            now,
          );
      }

      return this.getDriveCredentialSummary(id)!;
    });
  }

  updateDriveCredentialMeta(
    id: string,
    patch: { label?: string; isDefault?: boolean; accountId?: string | null },
  ): DriveCredentialSummary | null {
    return runInTransaction(this.db, () => {
      const existing = this.getDriveCredentialRow(id);
      if (!existing) return null;

      if (patch.accountId !== undefined && patch.accountId !== null) {
        const owner = this.getDriveCredentialByAccountId(patch.accountId);
        if (owner && owner.id !== id) {
          throw new Error(`Account ${patch.accountId} already has a dedicated Drive credential`);
        }
      }

      if (patch.isDefault === true) {
        this.stmts.prepare('UPDATE drive_credentials SET is_default = 0').run();
      }

      const nextLabel = patch.label !== undefined ? patch.label : existing.label;
      const nextIsDefault =
        patch.isDefault !== undefined ? (patch.isDefault ? 1 : 0) : existing.is_default;
      const nextAccountId = patch.accountId !== undefined ? patch.accountId : existing.account_id;
      const now = new Date().toISOString();

      this.stmts
        .prepare(
          `UPDATE drive_credentials
           SET label = ?, is_default = ?, account_id = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(nextLabel, nextIsDefault, nextAccountId, now, id);

      return this.getDriveCredentialSummary(id);
    });
  }

  updateDriveCredentialStatus(
    id: string,
    status: 'active' | 'error',
    statusMessage: string | null,
  ): void {
    this.stmts
      .prepare(
        'UPDATE drive_credentials SET status = ?, status_message = ?, updated_at = ? WHERE id = ?',
      )
      .run(status, statusMessage, new Date().toISOString(), id);
  }

  updateDriveCredentialPayload(id: string, payload: StoredDriveCredentialPayload): void {
    const encrypted = this.vault.encryptJson(payload);
    this.stmts
      .prepare(
        `UPDATE drive_credentials
         SET encrypted_payload = ?, has_custom_client = ?, status = 'active', status_message = NULL, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        encrypted,
        payload.clientId && payload.clientSecret ? 1 : 0,
        new Date().toISOString(),
        id,
      );
  }

  deleteDriveCredential(id: string): boolean {
    return runInTransaction(this.db, () => {
      const existing = this.getDriveCredentialRow(id);
      if (!existing) return false;
      this.stmts.prepare('DELETE FROM drive_credentials WHERE id = ?').run(id);
      if (existing.is_default === 1) {
        const next = this.stmts
          .prepare('SELECT id FROM drive_credentials ORDER BY updated_at DESC LIMIT 1')
          .get() as { id: string } | undefined;
        if (next) {
          this.stmts.prepare('UPDATE drive_credentials SET is_default = 1 WHERE id = ?').run(next.id);
        }
      }
      return true;
    });
  }
}
