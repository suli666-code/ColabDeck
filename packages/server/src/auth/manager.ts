import crypto from 'node:crypto';
import type { AccountSummary, CcuInfo, SubscriptionTier } from '@colab-deck/shared';
import { ColabApiError } from '../colab/errors.js';
import type { ColabDeckDb } from '../db/sqlite.js';
import {
  COLAB_BASE_SCOPES,
  isInvalidGrantError,
  type OAuthFlowHandle,
  refreshGoogleToken,
  startLoopbackOAuthFlow,
} from './oauth.js';

export interface OAuthLoginStatus {
  state: string;
  status: 'pending' | 'completed' | 'failed';
  authUrl: string;
  account?: AccountSummary;
  error?: string;
}

export class AccountManager {
  private readonly db: ColabDeckDb;
  private readonly activeLogins = new Map<string, OAuthLoginStatus & { handle: OAuthFlowHandle }>();
  private readonly refreshInFlight = new Map<string, Promise<string>>();
  private readonly ccuErrors = new Map<string, string>();
  private readonly refreshTokensFn: typeof refreshGoogleToken;
  private onAccountsChanged?: () => void;

  constructor(
    db: ColabDeckDb,
    deps?: {
      refreshTokensFn?: typeof refreshGoogleToken;
      onAccountsChanged?: () => void;
    },
  ) {
    this.db = db;
    this.refreshTokensFn = deps?.refreshTokensFn ?? refreshGoogleToken;
    this.onAccountsChanged = deps?.onAccountsChanged;
  }

  setOnAccountsChanged(cb: () => void): void {
    this.onAccountsChanged = cb;
  }

  private withCcuStatus(account: AccountSummary, intervalSec: number): AccountSummary {
    const error = this.ccuErrors.get(account.id);
    if (account.status === 'reauth_required') {
      account.ccuRefreshError = '需要重新登录';
    } else if (error) {
      account.ccuRefreshError = error;
    } else if (account.ccu) {
      const age = Date.now() - Date.parse(account.ccu.fetchedAt);
      if (!Number.isFinite(age) || age > intervalSec * 2000 + 10_000) {
        account.ccuRefreshError = '余额已过期';
      }
    }
    return account;
  }

  listAccounts(): AccountSummary[] {
    const intervalSec = this.db.getCcuPollIntervalSec();
    return this.db.listAccountRows().map((row) => this.withCcuStatus(this.db.rowToAccountSummary(row), intervalSec));
  }

  getActiveAccount(): AccountSummary | null {
    const accounts = this.listAccounts();
    return accounts.find((a) => a.isActive) ?? accounts[0] ?? null;
  }

  getAccount(accountId: string): AccountSummary | null {
    const row = this.db.getAccountRow(accountId);
    return row ? this.withCcuStatus(this.db.rowToAccountSummary(row), this.db.getCcuPollIntervalSec()) : null;
  }

  setActiveAccount(accountId: string): AccountSummary[] {
    this.db.setActiveAccount(accountId);
    const list = this.listAccounts();
    this.onAccountsChanged?.();
    return list;
  }

  removeAccount(accountId: string): AccountSummary[] {
    this.db.deleteAccount(accountId);
    this.ccuErrors.delete(accountId);
    const list = this.listAccounts();
    this.onAccountsChanged?.();
    return list;
  }

  markCcuRefreshFailed(accountId: string): void {
    this.ccuErrors.set(accountId, '余额刷新失败');
  }

  updateAccountCcu(accountId: string, ccu: CcuInfo): AccountSummary {
    this.db.updateAccountCcu(accountId, ccu);
    this.ccuErrors.delete(accountId);
    const row = this.db.getAccountRow(accountId)!;
    return this.db.rowToAccountSummary(row);
  }

  createMockAccount(params: {
    email: string;
    name: string;
    subscriptionTier: SubscriptionTier;
    balance: number;
  }): AccountSummary {
    const id = `acct-mock-${crypto.createHash('sha1').update(params.email).digest('hex').slice(0, 8)}`;
    const eligible =
      params.subscriptionTier === 'NONE'
        ? (['T4', 'CPU'] as const)
        : (['A100', 'L4', 'T4', 'V5E1', 'CPU'] as const);
    const summary = this.db.upsertAccount({
      id,
      email: params.email,
      name: params.name,
      scopes: [...COLAB_BASE_SCOPES],
      tokens: {
        accessToken: `mock-access-${id}`,
        refreshToken: `mock-refresh-${id}`,
        expiryDate: Date.now() + 86400_000,
      },
      status: 'active',
      isActive: true,
      ccu: {
        subscriptionTier: params.subscriptionTier,
        paidComputeUnitsBalance: params.balance,
        consumptionRateHourly: 0,
        rateSource: 'live',
        estimatedHoursRemaining: null,
        assignmentsCount: 0,
        eligibleAccelerators: [...eligible],
        freeCcuQuotaInfo:
          params.subscriptionTier === 'NONE'
            ? { remainingTokens: 30, nextRefillTimestampSec: Math.floor(Date.now() / 1000) + 10800 }
            : undefined,
        fetchedAt: new Date().toISOString(),
      },
    });
    this.onAccountsChanged?.();
    return summary;
  }

  async startOAuthLogin(): Promise<{
    state: string;
    authUrl: string;
  }> {
    const secrets = this.db.getOAuthSecrets();
    if (!secrets.colabClientId || !secrets.colabClientSecret) {
      throw new ColabApiError(
        'VALIDATION_ERROR',
        'Google Colab OAuth Client ID and Client Secret are missing.',
        400,
      );
    }

    const scopes = [...COLAB_BASE_SCOPES];

    const handle = await startLoopbackOAuthFlow({
      clientId: secrets.colabClientId,
      clientSecret: secrets.colabClientSecret,
      scopes,
    });

    const entry: OAuthLoginStatus & { handle: OAuthFlowHandle } = {
      state: handle.state,
      status: 'pending',
      authUrl: handle.authUrl,
      handle,
    };
    this.activeLogins.set(handle.state, entry);

    handle.waitForCompletion
      .then((result) => {
        const account = this.db.upsertAccount({
          id: `acct-${result.profile.id}`,
          email: result.profile.email,
          name: result.profile.name,
          avatarUrl: result.profile.avatarUrl,
          scopes: result.scopes,
          tokens: result.tokens,
          status: 'active',
          isActive: true,
        });
        entry.status = 'completed';
        entry.account = account;
        this.onAccountsChanged?.();
      })
      .catch((err) => {
        entry.status = 'failed';
        entry.error = err instanceof Error ? err.message : String(err);
      });

    return {
      state: handle.state,
      authUrl: handle.authUrl,
    };
  }

  getOAuthLoginStatus(state: string): Omit<OAuthLoginStatus, 'handle'> | null {
    const entry = this.activeLogins.get(state);
    if (!entry) return null;
    return {
      state: entry.state,
      status: entry.status,
      authUrl: entry.authUrl,
      account: entry.account,
      error: entry.error,
    };
  }

  async getValidAccessToken(accountId: string, forceRefresh = false): Promise<string> {
    const row = this.db.getAccountRow(accountId);
    if (!row) {
      throw new ColabApiError('VALIDATION_ERROR', `Account ${accountId} not found`, 404);
    }
    if (row.status === 'reauth_required' && !forceRefresh) {
      throw new ColabApiError(
        'REAUTH_REQUIRED',
        `Account ${row.email} requires re-authentication`,
        401,
        { accountId },
      );
    }

    const tokens = this.db.getAccountTokens(accountId);
    if (tokens.accessToken.startsWith('mock-access-') || this.db.getSettings().mockMode) {
      if (tokens.accessToken.startsWith('mock-access-')) {
        return tokens.accessToken;
      }
    }

    const fiveMinutesMs = 5 * 60_000;
    if (!forceRefresh && tokens.expiryDate - fiveMinutesMs > Date.now() && tokens.accessToken) {
      return tokens.accessToken;
    }

    const existing = this.refreshInFlight.get(accountId);
    if (existing) {
      return existing;
    }

    let refreshPromise!: Promise<string>;
    refreshPromise = (async () => {
      await Promise.resolve();
      try {
        if (!tokens.refreshToken) {
          throw new Error('invalid_grant: missing refresh token');
        }
        const secrets = this.db.getOAuthSecrets();
        if (!secrets.colabClientId || !secrets.colabClientSecret) {
          throw new Error('Missing Colab OAuth client configuration for token refresh');
        }
        const nextTokens = await this.refreshTokensFn({
          clientId: secrets.colabClientId,
          clientSecret: secrets.colabClientSecret,
          refreshToken: tokens.refreshToken,
        });
        this.db.updateAccountTokens(accountId, nextTokens);
        if (row.status !== 'active') {
          this.onAccountsChanged?.();
        }
        return nextTokens.accessToken;
      } catch (err) {
        if (isInvalidGrantError(err)) {
          this.db.updateAccountStatus(
            accountId,
            'reauth_required',
            'OAuth refresh token expired or revoked (invalid_grant)',
          );
          this.onAccountsChanged?.();
          throw new ColabApiError(
            'REAUTH_REQUIRED',
            `Account ${row.email} needs re-authentication (invalid_grant)`,
            401,
            { accountId },
          );
        }
        const msg = err instanceof Error ? err.message : String(err);
        this.db.updateAccountStatus(accountId, 'error', msg);
        this.onAccountsChanged?.();
        throw err;
      } finally {
        if (this.refreshInFlight.get(accountId) === refreshPromise) {
          this.refreshInFlight.delete(accountId);
        }
      }
    })();

    this.refreshInFlight.set(accountId, refreshPromise);
    return refreshPromise;
  }
}
