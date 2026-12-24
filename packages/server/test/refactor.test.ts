import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { TerminalRingBuffer } from '../src/colab/terminal-ring-buffer.js';
import { loadConfig } from '../src/config.js';
import { ColabDeckDb } from '../src/db/sqlite.js';
import { EventBus } from '../src/services/event-bus.js';
import { LedgerService } from '../src/services/ledger.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('TerminalRingBuffer', () => {
  it('bounds memory by byte budget and reads chunks since sequence', () => {
    const buf = new TerminalRingBuffer(1024);
    for (let i = 1; i <= 10; i++) {
      const data = `chunk-${i}-` + 'x'.repeat(200);
      buf.push({ seq: i, data, bytes: Buffer.byteLength(data, 'utf8'), ts: i });
    }

    expect(buf.totalBytes).toBeLessThanOrEqual(1024);
    expect(buf.length).toBeGreaterThanOrEqual(1);
    const all = buf.toArray();
    expect(all[all.length - 1].seq).toBe(10);

    const tail = buf.readSince(8);
    expect(tail.map((c) => c.seq)).toEqual([9, 10]);

    buf.clear();
    expect(buf.length).toBe(0);
    expect(buf.totalBytes).toBe(0);
  });

  it('compacts head cursor safely over many pushes', () => {
    const buf = new TerminalRingBuffer(1024);
    for (let i = 1; i <= 200; i++) {
      const data = 'a'.repeat(120);
      buf.push({ seq: i, data, bytes: 120, ts: i });
    }
    const items = buf.toArray();
    expect(items[items.length - 1].seq).toBe(200);
    expect(buf.totalBytes).toBeLessThanOrEqual(1024);
  });
});

describe('ColabDeckDb modular repositories & WAL/statement cache', () => {
  it('caches prepared statements, runs account transactions, and cleans up on close', () => {
    const dir = makeTempDir('colabdeck-db-refactor-');
    const cfg = loadConfig({ dataDir: dir, initialMockMode: false });
    const db = new ColabDeckDb(cfg);

    const a1 = db.upsertAccount({
      id: 'acct-1',
      email: 'one@example.com',
      name: 'One',
      scopes: ['email'],
      tokens: { accessToken: 'a1', refreshToken: 'r1', expiryDate: Date.now() + 60_000 },
      isActive: true,
    });
    const a2 = db.upsertAccount({
      id: 'acct-2',
      email: 'two@example.com',
      name: 'Two',
      scopes: ['email'],
      tokens: { accessToken: 'a2', refreshToken: 'r2', expiryDate: Date.now() + 60_000 },
      isActive: false,
    });

    expect(a1.isActive).toBe(true);
    expect(a2.isActive).toBe(false);

    db.setActiveAccount('acct-2');
    expect(db.getAccountRow('acct-1')?.is_active).toBe(0);
    expect(db.getAccountRow('acct-2')?.is_active).toBe(1);

    const sizeBefore = db.stmts.size;
    expect(sizeBefore).toBeGreaterThan(0);
    // Repeated lookups reuse cached statements instead of growing cache size
    db.getAccountRow('acct-1');
    db.getAccountRow('acct-2');
    expect(db.stmts.size).toBe(sizeBefore);

    // Deleting active account promotes remaining account cleanly in transaction
    db.deleteAccount('acct-2');
    expect(db.getAccountRow('acct-1')?.is_active).toBe(1);

    // Indexes created for ledger queries
    const indexes = db.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'usage_sessions'")
      .all() as Array<{ name: string }>;
    expect(indexes.some((idx) => idx.name === 'idx_usage_sessions_runtime_open')).toBe(true);
    expect(indexes.some((idx) => idx.name === 'idx_usage_sessions_started_at')).toBe(true);

    db.close();
    expect(db.stmts.size).toBe(0);
  });
});

describe('LedgerService local timezone & float accumulation', () => {
  it('groups sessions by local calendar month/day and preserves sub-cent accumulation', () => {
    const dir = makeTempDir('colabdeck-ledger-tz-');
    const cfg = loadConfig({ dataDir: dir, initialMockMode: false });
    const db = new ColabDeckDb(cfg);
    const eventBus = new EventBus();
    const ledger = new LedgerService({
      db,
      eventBus,
      getAccounts: () => [],
      getRuntimes: () => [],
    });

    const localDay = new Date(2026, 11, 24, 0, 30, 0); // 00:30 local time (previous day in UTC+ zones)
    const expectedMonth = `${localDay.getFullYear()}-${String(localDay.getMonth() + 1).padStart(2, '0')}`;
    const expectedDate = `${expectedMonth}-${String(localDay.getDate()).padStart(2, '0')}`;

    for (let i = 0; i < 5; i++) {
      db.insertUsageSession({
        id: `sess-small-${i}`,
        accountId: 'acct-1',
        accountEmail: 'user@example.com',
        runtimeId: `rt-${i}`,
        accelerator: 'T4',
        shape: 'SHAPE_STANDARD',
        startedAt: new Date(localDay.getTime() + i * 60_000).toISOString(),
        endedAt: new Date(localDay.getTime() + (i + 1) * 60_000).toISOString(),
        startCcu: 100,
        endCcu: 99.996,
        consumedCcu: 0.004,
        stopReason: 'manual_release',
      });
    }

    const summary = ledger.getSummary(expectedMonth);
    expect(summary.month).toBe(expectedMonth);
    expect(summary.dailySeries).toHaveLength(1);
    expect(summary.dailySeries[0].date).toBe(expectedDate);
    // 5 * 0.004 = 0.02 (would have rounded to 0.00 if each session rounded prematurely)
    expect(summary.dailySeries[0].ccu).toBe(0.02);
    expect(summary.byAccelerator.T4?.ccu).toBe(0.02);
    expect(summary.totalConsumedCcu).toBe(0.02);

    db.close();
  });
});
