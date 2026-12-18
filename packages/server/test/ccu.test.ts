import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildServerApp, type ColabDeckApp } from '../src/app.js';
import { ColabV1Client } from '../src/colab/v1-client.js';

let app: ColabDeckApp | undefined;
let dir: string | undefined;
async function fixture() {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'colabdeck-ccu-'));
  app = await buildServerApp({
    configOverrides: { initialMockMode: true, dataDir: dir },
    startBackground: false,
  });
  return app;
}

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await app?.close();
  app = undefined;
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

describe('Colab CU balances', () => {
  it('reads the authenticated Colab session balance independently from subscription tier', async () => {
    const server = await fixture();
    const account = server.accounts.getActiveAccount()!;
    const requests: string[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      requests.push(url);
      if (url.includes('/v1beta/subscription')) {
        return Response.json({ tier: 'SUBSCRIPTION_TIER_PRO' });
      }
      if (url.endsWith('/tun/m/ccu-info?authuser=0')) {
        expect(new Headers(init.headers).get('Authorization')).toBe('Bearer mock-access-' + account.id);
        return new Response(")]}'\n" + JSON.stringify({
          currentBalance: 65.236, consumptionRateHourly: 1.4, assignmentsCount: 1,
          eligibleGpus: ['T4', 'A100'], eligibleTpus: ['V5E1'],
        }));
      }
      return new Response('SERVICE_DISABLED', { status: 403 });
    });
    const info = await server.liveAdapter.getUserInfo(account.id, ['T4']);
    expect(info).toMatchObject({
      subscriptionTier: 'PRO', paidComputeUnitsBalance: 65.24, consumptionRateHourly: 1.4,
      rateSource: 'live', eligibleAccelerators: ['CPU', 'T4', 'A100', 'V5E1'],
    });
    expect(requests).toHaveLength(2);
  });

  it('preserves valid zero, rejects absent balances, and can use legacy user-info', async () => {
    const server = await fixture();
    const account = server.accounts.getActiveAccount()!;
    const client = new ColabV1Client();
    const fetcher = vi.fn()
      .mockResolvedValueOnce(Response.json({ currentBalance: 0 }))
      .mockResolvedValueOnce(Response.json({}))
      .mockResolvedValueOnce(Response.json({ paidComputeUnitsBalance: null }));
    vi.stubGlobal('fetch', fetcher);
    expect((await client.getSessionUsage('t', [])).paidComputeUnitsBalance).toBe(0);
    await expect(client.getSessionUsage('t', [])).rejects.toThrow(/CU/);
    await expect(client.getUserInfo('t')).rejects.toThrow(/CU/);
    fetcher.mockImplementation(async (url: string) => url.includes('/v1/user-info')
      ? Response.json({ paidComputeUnitsBalance: 17, subscriptionTier: 'PRO_PLUS' })
      : new Response('Forbidden', { status: 403 }));
    expect((await server.liveAdapter.getUserInfo(account.id, [])).paidComputeUnitsBalance).toBe(17);
  });

  it('uses the selected account, marks failed refreshes and replaces stale data on recovery', async () => {
    const server = await fixture();
    const [a, b] = server.accounts.listAccounts();
    const latest: (number | null)[] = [];
    server.eventBus.subscribe((event) => {
      if (event.type === 'ledger.updated') latest.push(event.summary.remainingQuotaCcu);
    });
    const summary = async () => (await server.fastify.inject({
      url: '/api/ledger/summary', headers: { host: 'localhost' },
    })).json().summary;
    expect((await summary()).remainingQuotaCcu).toBe(a.ccu!.paidComputeUnitsBalance);
    server.accounts.setActiveAccount(b.id);
    expect(latest.at(-1)).toBe(b.ccu!.paidComputeUnitsBalance);
    const original = server.mockAdapter.getUserInfo.bind(server.mockAdapter);
    const fetchUsage = vi.spyOn(server.mockAdapter, 'getUserInfo').mockImplementation(async (id, accs) => {
      if (id === b.id) throw new Error('network error');
      return original(id, accs);
    });
    const result = await server.fastify.inject({
      method: 'POST', url: '/api/accounts/refresh-ccu', headers: { host: 'localhost' },
    });
    const cached = result.json().accounts.find((item: { id: string }) => item.id === b.id);
    expect(cached.ccuRefreshError).toBeTruthy();
    expect(cached.ccu.fetchedAt).toBe(b.ccu!.fetchedAt);
    expect((await summary()).remainingQuotaCcu).toBeNull();
    expect(latest.at(-1)).toBeNull();
    fetchUsage.mockResolvedValue({ ...b.ccu!, paidComputeUnitsBalance: 0 });
    await server.ccuPoller.refreshAccountNow(b.id);
    expect(server.accounts.getAccount(b.id)?.ccuRefreshError).toBeUndefined();
    expect(await summary()).toMatchObject({ balanceAccountId: b.id, remainingQuotaCcu: 0 });
    expect(latest.at(-1)).toBe(0);
  });

  it('refreshes cached balances at startup and broadcasts the next poll without a runtime change', async () => {
    const server = await fixture();
    const account = server.accounts.getActiveAccount()!;
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 86400_000);
    expect(server.ledger.getSummary().remainingQuotaCcu).toBeNull();
    let balance = 42.01;
    vi.spyOn(server.mockAdapter, 'getUserInfo').mockImplementation(async () => ({
      ...account.ccu!, paidComputeUnitsBalance: balance, fetchedAt: new Date().toISOString(),
    }));
    const latest: (number | null)[] = [];
    server.eventBus.subscribe((event) => {
      if (event.type === 'ledger.updated') latest.push(event.summary.remainingQuotaCcu);
    });
    server.startBackgroundServices();
    await vi.advanceTimersByTimeAsync(1);
    expect(latest.at(-1)).toBe(42.01);
    balance = 41.95;
    await vi.advanceTimersByTimeAsync(server.db.getCcuPollIntervalSec() * 1000);
    expect(latest.at(-1)).toBe(41.95);
    expect(server.ledger.getSummary().remainingQuotaCcu).toBe(41.95);
    server.ccuPoller.stop();
    server.telemetryService.stop();
    server.runtimeService.stop();
  });
});
