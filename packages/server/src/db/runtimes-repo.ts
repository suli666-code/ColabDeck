import type { CredentialVault } from './crypto.js';
import type { StatementCache } from './statement-cache.js';

export interface ManagedRuntimeRow {
  runtime_id: string;
  account_id: string;
  label: string;
  variant: string;
  accelerator: string;
  shape: string;
  endpoint: string;
  base_url: string;
  encrypted_proxy_token: string;
  token_expiry: string;
  drive_mounted: number;
  created_at: string;
}

export class RuntimesRepo {
  constructor(
    private readonly stmts: StatementCache,
    private readonly vault: CredentialVault,
  ) {}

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
    const encryptedToken = this.vault.encryptJson({ token: params.proxyToken });
    this.stmts
      .prepare(
        `INSERT OR REPLACE INTO managed_runtimes (
          runtime_id, account_id, label, variant, accelerator, shape, endpoint,
          base_url, encrypted_proxy_token, token_expiry, profile_id,
          drive_mounted, guardrail_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, '{}', ?)`,
      )
      .run(
        params.runtimeId,
        params.accountId,
        params.label,
        params.variant,
        params.accelerator,
        params.shape,
        params.endpoint,
        params.baseUrl,
        encryptedToken,
        params.tokenExpiry,
        params.driveMounted ? 1 : 0,
        params.createdAt,
      );
  }

  listManagedRuntimeRows(): ManagedRuntimeRow[] {
    const rows = this.stmts
      .prepare('SELECT * FROM managed_runtimes ORDER BY created_at DESC')
      .all() as unknown as ManagedRuntimeRow[];
    return rows.map((r) => ({ ...r }));
  }

  getManagedRuntimeRow(runtimeId: string): ManagedRuntimeRow | null {
    const row = this.stmts
      .prepare('SELECT * FROM managed_runtimes WHERE runtime_id = ?')
      .get(runtimeId) as ManagedRuntimeRow | undefined;
    return row ? { ...row } : null;
  }

  getRuntimeProxyToken(runtimeId: string): string | null {
    const row = this.getManagedRuntimeRow(runtimeId);
    if (!row) return null;
    const decrypted = this.vault.decryptJson<{ token: string }>(row.encrypted_proxy_token);
    return decrypted.token;
  }

  updateRuntimeProxyToken(runtimeId: string, proxyToken: string, tokenExpiry: string): void {
    const encryptedToken = this.vault.encryptJson({ token: proxyToken });
    this.stmts
      .prepare(
        'UPDATE managed_runtimes SET encrypted_proxy_token = ?, token_expiry = ? WHERE runtime_id = ?',
      )
      .run(encryptedToken, tokenExpiry, runtimeId);
  }

  updateRuntimeDriveMounted(runtimeId: string, mounted: boolean): void {
    this.stmts
      .prepare('UPDATE managed_runtimes SET drive_mounted = ? WHERE runtime_id = ?')
      .run(mounted ? 1 : 0, runtimeId);
  }

  deleteManagedRuntime(runtimeId: string): void {
    this.stmts.prepare('DELETE FROM managed_runtimes WHERE runtime_id = ?').run(runtimeId);
  }
}
