import type { AcceleratorModel, AccountSummary } from '@colab-deck/shared';
import type { AccountManager } from '../auth/manager.js';
import type { ColabBackendAdapter } from '../colab/adapter.js';
import { ColabApiError } from '../colab/errors.js';
import type { ColabDeckDb } from '../db/sqlite.js';
import type { EventBus } from './event-bus.js';

interface BackoffState {
  consecutiveErrors: number;
  cyclesToSkip: number;
}

export class CcuPollerService {
  private readonly db: ColabDeckDb;
  private readonly accounts: AccountManager;
  private readonly getAdapter: () => ColabBackendAdapter;
  private readonly eventBus: EventBus;
  private readonly getActiveAccelerators: (accountId: string) => AcceleratorModel[];

  private timer: NodeJS.Timeout | null = null;
  private readonly backoffByAccount = new Map<string, BackoffState>();
  private readonly inFlight = new Map<string, Promise<AccountSummary>>();

  constructor(deps: {
    db: ColabDeckDb;
    accounts: AccountManager;
    getAdapter: () => ColabBackendAdapter;
    eventBus: EventBus;
    getActiveAccelerators: (accountId: string) => AcceleratorModel[];
  }) {
    this.db = deps.db;
    this.accounts = deps.accounts;
    this.getAdapter = deps.getAdapter;
    this.eventBus = deps.eventBus;
    this.getActiveAccelerators = deps.getActiveAccelerators;
  }

  start(): void {
    this.stop();
    const intervalSec = Math.max(15, this.db.getCcuPollIntervalSec());
    this.timer = setInterval(() => {
      void this.pollCycle().catch(() => undefined);
    }, intervalSec * 1000);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  restart(): void {
    this.start();
  }

  private async pollCycle(): Promise<void> {
    const all = this.accounts.listAccounts();
    let changed = false;

    for (const account of all) {
      if (account.status === 'reauth_required') continue;
      const state = this.backoffByAccount.get(account.id);
      if (state && state.cyclesToSkip > 0) {
        state.cyclesToSkip -= 1;
        continue;
      }

      try {
        await this.refreshAccountInternal(account.id);
        changed = true;
      } catch (err) {
        changed = true;
        if (err instanceof ColabApiError && err.code === 'REAUTH_REQUIRED') {
          continue;
        }
        const prevErrors = state?.consecutiveErrors ?? 0;
        const nextErrors = prevErrors + 1;
        const skip = Math.min(15, Math.pow(2, nextErrors - 1) - 1);
        this.backoffByAccount.set(account.id, {
          consecutiveErrors: nextErrors,
          cyclesToSkip: skip,
        });
      }
    }

    if (changed) {
      this.eventBus.emit({
        type: 'accounts.updated',
        accounts: this.accounts.listAccounts(),
      });
    }
  }

  private refreshAccountInternal(accountId: string): Promise<AccountSummary> {
    const pending = this.inFlight.get(accountId);
    if (pending) return pending;
    const request = this.getAdapter().getUserInfo(accountId, this.getActiveAccelerators(accountId))
      .then((ccu) => {
        this.backoffByAccount.delete(accountId);
        return this.accounts.updateAccountCcu(accountId, ccu);
      })
      .catch((err) => {
        this.accounts.markCcuRefreshFailed(accountId);
        throw err;
      })
      .finally(() => this.inFlight.delete(accountId));
    this.inFlight.set(accountId, request);
    return request;
  }

  async refreshAccountNow(accountId: string): Promise<AccountSummary> {
    try {
      return await this.refreshAccountInternal(accountId);
    } finally {
      this.eventBus.emit({ type: 'accounts.updated', accounts: this.accounts.listAccounts() });
    }
  }

  async refreshAllNow(): Promise<AccountSummary[]> {
    const accounts = this.accounts.listAccounts();
    await Promise.allSettled(accounts
      .filter((account) => account.status !== 'reauth_required')
      .map((account) => this.refreshAccountInternal(account.id)));
    const latest = this.accounts.listAccounts();
    this.eventBus.emit({
      type: 'accounts.updated',
      accounts: latest,
    });
    return latest;
  }
}
