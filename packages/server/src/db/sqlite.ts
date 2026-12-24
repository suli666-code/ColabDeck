import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  AccountStatus,
  AccountSummary,
  AppSettings,
  CcuInfo,
  DriveCredentialSource,
  DriveCredentialSummary,
  UsageSession,
} from '@colab-deck/shared';
import type { ServerConfig } from '../config.js';
import { AccountsRepo, type AccountRow, type StoredOAuthTokens } from './accounts-repo.js';
import { CredentialVault, maskSecret } from './crypto.js';
import {
  DriveCredentialsRepo,
  type DriveCredentialRow,
  type StoredDriveCredentialPayload,
} from './drive-credentials-repo.js';
import { LedgerRepo } from './ledger-repo.js';
import { RuntimesRepo, type ManagedRuntimeRow } from './runtimes-repo.js';
import { StatementCache } from './statement-cache.js';

export type {
  AccountRow,
  DriveCredentialRow,
  ManagedRuntimeRow,
  StoredDriveCredentialPayload,
  StoredOAuthTokens,
};

export interface StoredOAuthSecrets {
  colabClientId: string;
  colabClientSecret: string;
  driveClientId: string;
  driveClientSecret: string;
}

interface PersistedSettingsPayload {
  mockMode: boolean;
  ccuPollIntervalSec: number;
  telemetryIntervalSec: number;
  encryptedOAuthSecrets?: string;
}

export class ColabDeckDb {
  readonly db: DatabaseSync;
  readonly vault: CredentialVault;
  readonly stmts: StatementCache;
  readonly accountsRepo: AccountsRepo;
  readonly runtimesRepo: RuntimesRepo;
  readonly driveCredentialsRepo: DriveCredentialsRepo;
  readonly ledgerRepo: LedgerRepo;
  private readonly config: ServerConfig;

  constructor(config: ServerConfig) {
    this.config = config;
    fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });
    this.vault = new CredentialVault(config.masterKeyPath);
    this.db = new DatabaseSync(config.dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA temp_store = MEMORY;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.stmts = new StatementCache(this.db);
    this.accountsRepo = new AccountsRepo(this.db, this.stmts, this.vault);
    this.runtimesRepo = new RuntimesRepo(this.stmts, this.vault);
    this.driveCredentialsRepo = new DriveCredentialsRepo(this.db, this.stmts, this.vault);
    this.ledgerRepo = new LedgerRepo(this.stmts);
    this.migrate();
    this.seedDefaults();
  }

  close(): void {
    this.stmts.clear();
    this.db.close();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS accounts (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        avatar_url TEXT,
        scopes_json TEXT NOT NULL,
        encrypted_tokens TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        status_message TEXT,
        is_active INTEGER NOT NULL DEFAULT 0,
        last_ccu_json TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS managed_runtimes (
        runtime_id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        label TEXT NOT NULL,
        variant TEXT NOT NULL,
        accelerator TEXT NOT NULL,
        shape TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        base_url TEXT NOT NULL,
        encrypted_proxy_token TEXT NOT NULL,
        token_expiry TEXT NOT NULL,
        profile_id TEXT,
        drive_mounted INTEGER NOT NULL DEFAULT 0,
        guardrail_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS usage_sessions (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        account_email TEXT NOT NULL,
        runtime_id TEXT NOT NULL,
        accelerator TEXT NOT NULL,
        shape TEXT NOT NULL,
        profile_name TEXT,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        start_ccu REAL NOT NULL,
        end_ccu REAL,
        consumed_ccu REAL NOT NULL DEFAULT 0,
        stop_reason TEXT
      );

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS drive_credentials (
        id TEXT PRIMARY KEY,
        account_id TEXT UNIQUE,
        source TEXT NOT NULL,
        label TEXT NOT NULL,
        drive_email TEXT,
        remote_name TEXT NOT NULL DEFAULT 'colabdeck_drive',
        has_custom_client INTEGER NOT NULL DEFAULT 0,
        is_default INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active',
        status_message TEXT,
        encrypted_payload TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_usage_sessions_runtime_open
        ON usage_sessions(runtime_id, ended_at);

      CREATE INDEX IF NOT EXISTS idx_usage_sessions_started_at
        ON usage_sessions(started_at DESC);
    `);
  }

  private seedDefaults(): void {
    const existingSettings = this.stmts
      .prepare('SELECT value_json FROM settings WHERE key = ?')
      .get('app_settings') as { value_json: string } | undefined;

    if (!existingSettings) {
      const secrets: StoredOAuthSecrets = {
        colabClientId: this.config.envColabClientId,
        colabClientSecret: this.config.envColabClientSecret,
        driveClientId: this.config.envDriveClientId,
        driveClientSecret: this.config.envDriveClientSecret,
      };
      const payload: PersistedSettingsPayload = {
        mockMode: this.config.initialMockMode,
        ccuPollIntervalSec: 60,
        telemetryIntervalSec: 5,
        encryptedOAuthSecrets: this.vault.encryptJson(secrets),
      };
      this.stmts
        .prepare('INSERT INTO settings (key, value_json) VALUES (?, ?)')
        .run('app_settings', JSON.stringify(payload));
    }

    if (this.config.initialMockMode) {
      this.seedMockDataIfEmpty();
    } else {
      const current = this.getPersistedSettingsPayload();
      if (current.mockMode) {
        this.stmts
          .prepare('INSERT OR REPLACE INTO settings (key, value_json) VALUES (?, ?)')
          .run('app_settings', JSON.stringify({ ...current, mockMode: false }));
      }
      this.stmts.prepare("DELETE FROM accounts WHERE id LIKE 'acct-mock-%'").run();
      this.stmts.prepare("DELETE FROM usage_sessions WHERE id LIKE 'sess-seed-%'").run();
    }
  }

  seedMockDataIfEmpty(): void {
    const accountCount = (
      this.stmts.prepare('SELECT COUNT(*) AS cnt FROM accounts').get() as { cnt: number }
    ).cnt;

    if (accountCount === 0) {
      const now = new Date().toISOString();
      const mockAccounts: Array<{
        id: string;
        email: string;
        name: string;
        isActive: boolean;
        ccu: CcuInfo;
      }> = [
        {
          id: 'acct-mock-proplus',
          email: 'alex.research@gmail.com',
          name: 'Alex Chen (Pro+)',
          isActive: true,
          ccu: {
            subscriptionTier: 'PRO_PLUS',
            paidComputeUnitsBalance: 418.6,
            consumptionRateHourly: 2.3,
            rateSource: 'live',
            estimatedHoursRemaining: 182.0,
            assignmentsCount: 1,
            eligibleAccelerators: ['A100', 'L4', 'T4', 'V5E1', 'V28', 'CPU'],
            fetchedAt: now,
          },
        },
        {
          id: 'acct-mock-pro',
          email: 'ml.lab.backup@gmail.com',
          name: 'ML Lab Backup (AI Pro)',
          isActive: false,
          ccu: {
            subscriptionTier: 'PRO',
            paidComputeUnitsBalance: 164.2,
            consumptionRateHourly: 0,
            rateSource: 'live',
            estimatedHoursRemaining: null,
            assignmentsCount: 0,
            eligibleAccelerators: ['A100', 'L4', 'T4', 'V5E1', 'CPU'],
            fetchedAt: now,
          },
        },
      ];

      for (const acct of mockAccounts) {
        this.accountsRepo.upsertAccount({
          id: acct.id,
          email: acct.email,
          name: acct.name,
          scopes: ['profile', 'email', 'https://www.googleapis.com/auth/colaboratory'],
          tokens: {
            accessToken: `mock-access-${acct.id}`,
            refreshToken: `mock-refresh-${acct.id}`,
            expiryDate: Date.now() + 3600_000,
          },
          isActive: acct.isActive,
          ccu: acct.ccu,
        });
      }
    }
  }

  private getPersistedSettingsPayload(): PersistedSettingsPayload {
    const row = this.stmts
      .prepare('SELECT value_json FROM settings WHERE key = ?')
      .get('app_settings') as { value_json: string };
    return JSON.parse(row.value_json) as PersistedSettingsPayload;
  }

  getOAuthSecrets(): StoredOAuthSecrets {
    const payload = this.getPersistedSettingsPayload();
    if (!payload.encryptedOAuthSecrets) {
      return {
        colabClientId: this.config.envColabClientId,
        colabClientSecret: this.config.envColabClientSecret,
        driveClientId: this.config.envDriveClientId,
        driveClientSecret: this.config.envDriveClientSecret,
      };
    }
    const stored = this.vault.decryptJson<Partial<StoredOAuthSecrets>>(
      payload.encryptedOAuthSecrets,
    );
    return {
      colabClientId: stored.colabClientId || this.config.envColabClientId,
      colabClientSecret: stored.colabClientSecret || this.config.envColabClientSecret,
      driveClientId: stored.driveClientId || this.config.envDriveClientId,
      driveClientSecret: stored.driveClientSecret || this.config.envDriveClientSecret,
    };
  }

  getCcuPollIntervalSec(): number {
    return this.getPersistedSettingsPayload().ccuPollIntervalSec;
  }

  getSettings(): AppSettings {
    const payload = this.getPersistedSettingsPayload();
    const secrets = this.getOAuthSecrets();
    return {
      mockMode: payload.mockMode,
      colabOAuthConfigured: Boolean(secrets.colabClientId && secrets.colabClientSecret),
      colabOAuthClientIdMask: maskSecret(secrets.colabClientId),
      driveOAuthConfigured: Boolean(secrets.driveClientId && secrets.driveClientSecret),
      driveOAuthClientIdMask: maskSecret(secrets.driveClientId),
      ccuPollIntervalSec: payload.ccuPollIntervalSec,
      telemetryIntervalSec: payload.telemetryIntervalSec,
    };
  }

  updateSettings(patch: {
    mockMode?: boolean;
    colabOAuthClientId?: string;
    colabOAuthClientSecret?: string;
    driveOAuthClientId?: string;
    driveOAuthClientSecret?: string;
    ccuPollIntervalSec?: number;
    telemetryIntervalSec?: number;
  }): AppSettings {
    const current = this.getPersistedSettingsPayload();
    const secrets = this.getOAuthSecrets();

    if (patch.colabOAuthClientId !== undefined) {
      secrets.colabClientId = patch.colabOAuthClientId.trim();
    }
    if (patch.colabOAuthClientSecret !== undefined) {
      secrets.colabClientSecret = patch.colabOAuthClientSecret.trim();
    }
    if (patch.driveOAuthClientId !== undefined) {
      secrets.driveClientId = patch.driveOAuthClientId.trim();
    }
    if (patch.driveOAuthClientSecret !== undefined) {
      secrets.driveClientSecret = patch.driveOAuthClientSecret.trim();
    }

    const next: PersistedSettingsPayload = {
      mockMode: patch.mockMode ?? current.mockMode,
      ccuPollIntervalSec: patch.ccuPollIntervalSec ?? current.ccuPollIntervalSec,
      telemetryIntervalSec: patch.telemetryIntervalSec ?? current.telemetryIntervalSec,
      encryptedOAuthSecrets: this.vault.encryptJson(secrets),
    };

    this.stmts
      .prepare('INSERT OR REPLACE INTO settings (key, value_json) VALUES (?, ?)')
      .run('app_settings', JSON.stringify(next));

    if (next.mockMode) {
      this.seedMockDataIfEmpty();
    }

    return this.getSettings();
  }

  // Accounts facade
  listAccountRows(): AccountRow[] {
    return this.accountsRepo.listAccountRows();
  }

  getAccountRow(id: string): AccountRow | null {
    return this.accountsRepo.getAccountRow(id);
  }

  getAccountRowByEmail(email: string): AccountRow | null {
    return this.accountsRepo.getAccountRowByEmail(email);
  }

  rowToAccountSummary(row: AccountRow): AccountSummary {
    return this.accountsRepo.rowToAccountSummary(row);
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
    return this.accountsRepo.upsertAccount(params);
  }

  getAccountTokens(accountId: string): StoredOAuthTokens {
    return this.accountsRepo.getAccountTokens(accountId);
  }

  updateAccountTokens(accountId: string, tokens: StoredOAuthTokens): void {
    this.accountsRepo.updateAccountTokens(accountId, tokens);
  }

  updateAccountStatus(accountId: string, status: AccountStatus, statusMessage: string | null): void {
    this.accountsRepo.updateAccountStatus(accountId, status, statusMessage);
  }

  updateAccountCcu(accountId: string, ccu: CcuInfo): void {
    this.accountsRepo.updateAccountCcu(accountId, ccu);
  }

  setActiveAccount(accountId: string): void {
    this.accountsRepo.setActiveAccount(accountId);
  }

  deleteAccount(accountId: string): void {
    this.accountsRepo.deleteAccount(accountId);
  }

  // Managed runtimes facade
  saveManagedRuntime(params: {
    runtimeId: string;
    accountId: string;
    label: string;
    variant: string;
    accelerator: string;
    shape: string;
    endpoint: string;
    baseUrl: string;
    proxyToken: string;
    tokenExpiry: string;
    driveMounted: boolean;
    createdAt: string;
  }): void {
    this.runtimesRepo.saveManagedRuntime(params);
  }

  listManagedRuntimeRows(): ManagedRuntimeRow[] {
    return this.runtimesRepo.listManagedRuntimeRows();
  }

  getManagedRuntimeRow(runtimeId: string): ManagedRuntimeRow | null {
    return this.runtimesRepo.getManagedRuntimeRow(runtimeId);
  }

  getRuntimeProxyToken(runtimeId: string): string | null {
    return this.runtimesRepo.getRuntimeProxyToken(runtimeId);
  }

  updateRuntimeProxyToken(runtimeId: string, proxyToken: string, tokenExpiry: string): void {
    this.runtimesRepo.updateRuntimeProxyToken(runtimeId, proxyToken, tokenExpiry);
  }

  updateRuntimeDriveMounted(runtimeId: string, mounted: boolean): void {
    this.runtimesRepo.updateRuntimeDriveMounted(runtimeId, mounted);
  }

  deleteManagedRuntime(runtimeId: string): void {
    this.runtimesRepo.deleteManagedRuntime(runtimeId);
  }

  // Drive credentials facade
  rowToDriveCredentialSummary(row: DriveCredentialRow): DriveCredentialSummary {
    return this.driveCredentialsRepo.rowToDriveCredentialSummary(row);
  }

  listDriveCredentials(): DriveCredentialSummary[] {
    return this.driveCredentialsRepo.listDriveCredentials();
  }

  getDriveCredentialRow(id: string): DriveCredentialRow | null {
    return this.driveCredentialsRepo.getDriveCredentialRow(id);
  }

  getDriveCredentialByAccountId(accountId: string): DriveCredentialRow | null {
    return this.driveCredentialsRepo.getDriveCredentialByAccountId(accountId);
  }

  getUnscopedDriveCredentialRow(): DriveCredentialRow | null {
    return this.driveCredentialsRepo.getUnscopedDriveCredentialRow();
  }

  getDriveCredentialSummary(id: string): DriveCredentialSummary | null {
    return this.driveCredentialsRepo.getDriveCredentialSummary(id);
  }

  getDriveCredentialPayload(id: string): StoredDriveCredentialPayload {
    return this.driveCredentialsRepo.getDriveCredentialPayload(id);
  }

  resolveDriveCredentialForAccount(accountId: string): {
    summary: DriveCredentialSummary;
    payload: StoredDriveCredentialPayload;
  } | null {
    return this.driveCredentialsRepo.resolveDriveCredentialForAccount(accountId);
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
    return this.driveCredentialsRepo.upsertDriveCredential(params);
  }

  updateDriveCredentialMeta(
    id: string,
    patch: { label?: string; isDefault?: boolean; accountId?: string | null },
  ): DriveCredentialSummary | null {
    return this.driveCredentialsRepo.updateDriveCredentialMeta(id, patch);
  }

  updateDriveCredentialStatus(
    id: string,
    status: 'active' | 'error',
    statusMessage: string | null,
  ): void {
    this.driveCredentialsRepo.updateDriveCredentialStatus(id, status, statusMessage);
  }

  updateDriveCredentialPayload(id: string, payload: StoredDriveCredentialPayload): void {
    this.driveCredentialsRepo.updateDriveCredentialPayload(id, payload);
  }

  deleteDriveCredential(id: string): boolean {
    return this.driveCredentialsRepo.deleteDriveCredential(id);
  }

  // Ledger facade
  insertUsageSession(session: UsageSession): void {
    this.ledgerRepo.insertUsageSession(session);
  }

  listUsageSessions(limit = 200): UsageSession[] {
    return this.ledgerRepo.listUsageSessions(limit);
  }

  getActiveSessionForRuntime(runtimeId: string): UsageSession | null {
    return this.ledgerRepo.getActiveSessionForRuntime(runtimeId);
  }

  closeUsageSession(params: {
    runtimeId: string;
    endedAt: string;
    endCcu: number | null;
    consumedCcu: number;
    stopReason: string;
  }): void {
    this.ledgerRepo.closeUsageSession(params);
  }

  getLatestEndedSessionForRuntime(runtimeId: string): UsageSession | null {
    return this.ledgerRepo.getLatestEndedSessionForRuntime(runtimeId);
  }

  updateEndedSessionCcu(params: { id: string; endCcu: number; consumedCcu: number }): void {
    this.ledgerRepo.updateEndedSessionCcu(params);
  }
}
