import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { DriveCredentialManager } from '../src/auth/drive-credentials.js';
import { AccountManager } from '../src/auth/manager.js';
import { createPkcePair } from '../src/auth/oauth.js';
import { LiveColabAdapter } from '../src/colab/adapter.js';
import {
  ColabApiError,
  mapGoogleRpcError,
  parseColabJson,
  stripXssiPrefix,
} from '../src/colab/errors.js';
import { HelperKernelManager, HelperKernelSession } from '../src/colab/helper-kernel.js';
import { MockColabAdapter } from '../src/colab/mock-adapter.js';
import { assertDeletablePath } from '../src/colab/path-guard.js';
import { buildRcloneIniFromOAuth, parseRcloneDriveInput } from '../src/colab/rclone-config.js';
import { ConnectionRefresher } from '../src/colab/refresher.js';
import { ContentsDeleteError, RuntimeProxyClient } from '../src/colab/runtime-proxy.js';
import {
  createJupyterTerminalUpstream,
  createLiveColabTtyUpstream,
  stripTerminalAutoResponses,
  stripTerminalQuerySequences,
  TerminalBridge,
} from '../src/colab/terminal-bridge.js';
import { ColabV1Client } from '../src/colab/v1-client.js';
import { ColabV2Client } from '../src/colab/v2-client.js';
import { loadConfig } from '../src/config.js';
import { CredentialVault } from '../src/db/crypto.js';
import { ColabDeckDb } from '../src/db/sqlite.js';
import { DriveSyncService } from '../src/services/drive-sync.js';
import { EventBus } from '../src/services/event-bus.js';
import { RuntimeService } from '../src/services/runtimes.js';
import {
  extractTarGzBuffer,
  sanitizeRelativePath,
  writeTarGzFile,
} from '../src/services/tar-archive.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('CredentialVault (AES-256-GCM)', () => {
  it('encrypts and decrypts JSON payloads and rejects tampered ciphertext', () => {
    const dir = makeTempDir('colabdeck-vault-');
    const vault = new CredentialVault(path.join(dir, 'master.key'));
    const secret = { refreshToken: '1//0g-secret-token', clientSecret: 'test-client-secret-123456' };

    const cipherText = vault.encryptJson(secret);
    expect(cipherText).toMatch(/^v1:/);
    expect(cipherText).not.toContain('secret-token');

    const decoded = vault.decryptJson<typeof secret>(cipherText);
    expect(decoded).toEqual(secret);

    const parts = cipherText.split(':');
    const lastChar = parts[3].slice(-1) === 'a' ? 'b' : 'a';
    parts[3] = parts[3].slice(0, -1) + lastChar;
    expect(() => vault.decryptJson(parts.join(':'))).toThrow();
  });
});

describe('OAuth PKCE & invalid_grant multi-account isolation', () => {
  it('generates valid S256 PKCE codeVerifier/codeChallenge pairs', () => {
    const { codeVerifier, codeChallenge } = createPkcePair();
    const expected = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
    expect(codeVerifier.length).toBeGreaterThanOrEqual(43);
    expect(codeChallenge).toBe(expected);
  });

  it('isolates invalid_grant to the affected account without disrupting healthy accounts', async () => {
    const dir = makeTempDir('colabdeck-oauth-');
    const config = loadConfig({
      dataDir: dir,
      initialMockMode: false,
      envColabClientId: 'test-client-id',
      envColabClientSecret: 'test-client-secret',
    });
    const db = new ColabDeckDb(config);
    try {
      db.upsertAccount({
        id: 'acct-bad',
        email: 'bad@gmail.com',
        name: 'Bad Account',
        scopes: ['profile', 'email'],
        tokens: {
          accessToken: 'expired-bad',
          refreshToken: 'rt-bad',
          expiryDate: Date.now() - 10_000,
        },
        isActive: true,
      });

      db.upsertAccount({
        id: 'acct-good',
        email: 'good@gmail.com',
        name: 'Good Account',
        scopes: ['profile', 'email'],
        tokens: {
          accessToken: 'expired-good',
          refreshToken: 'rt-good',
          expiryDate: Date.now() - 10_000,
        },
        isActive: false,
      });

      const manager = new AccountManager(db, {
        refreshTokensFn: async ({ refreshToken }) => {
          if (refreshToken === 'rt-bad') {
            const err = new Error('invalid_grant') as Error & {
              response?: { data?: { error?: string } };
            };
            err.response = { data: { error: 'invalid_grant' } };
            throw err;
          }
          return {
            accessToken: 'fresh-good-token',
            refreshToken: 'rt-good',
            expiryDate: Date.now() + 3600_000,
          };
        },
      });

      await expect(manager.getValidAccessToken('acct-bad')).rejects.toMatchObject({
        code: 'REAUTH_REQUIRED',
      });
      expect(manager.getAccount('acct-bad')?.status).toBe('reauth_required');

      const goodToken = await manager.getValidAccessToken('acct-good');
      expect(goodToken).toBe('fresh-good-token');
      expect(manager.getAccount('acct-good')?.status).toBe('active');
    } finally {
      db.close();
    }
  });
});

describe('Colab API XSSI stripping & Google RPC error mapping', () => {
  it('strips Google XSSI prefix before parsing JSON', () => {
    const raw = `)]}'\n{"subscriptionTier":"PRO_PLUS","paidComputeUnitsBalance":198.5}`;
    expect(stripXssiPrefix(raw)).toBe(
      '{"subscriptionTier":"PRO_PLUS","paidComputeUnitsBalance":198.5}',
    );
    expect(parseColabJson<{ subscriptionTier: string }>(raw).subscriptionTier).toBe('PRO_PLUS');
  });

  it('maps Google RPC errors to structured ColabErrorCode', () => {
    expect(
      mapGoogleRpcError(409, JSON.stringify({ error: { message: 'TOO_MANY_ACTIVE_RUNTIMES' } }))
        .code,
    ).toBe('TOO_MANY_ACTIVE_RUNTIMES');
    expect(
      mapGoogleRpcError(429, JSON.stringify({ error: { message: 'QUOTA_EXCEEDED_USAGE_TIME' } }))
        .code,
    ).toBe('QUOTA_EXCEEDED_USAGE_TIME');
    expect(
      mapGoogleRpcError(403, JSON.stringify({ error: { message: 'DENYLISTED user' } })).code,
    ).toBe('DENYLISTED');
    expect(
      mapGoogleRpcError(503, JSON.stringify({ error: { status: 'FAILED_PRECONDITION' } })).code,
    ).toBe('ACCELERATOR_UNAVAILABLE');
    expect(mapGoogleRpcError(401, 'UNAUTHENTICATED').code).toBe('REAUTH_REQUIRED');
    expect(mapGoogleRpcError(404, 'NOT_FOUND').code).toBe('RUNTIME_NOT_FOUND');
  });
});

describe('ConnectionRefresher token renewal scheduling', () => {
  it('schedules renewal 5 minutes before expiry and reschedules after refresh', async () => {
    vi.useFakeTimers();
    const baseNow = new Date('2026-11-23T12:00:00.000Z').getTime();
    vi.setSystemTime(baseNow);

    const refreshedIds: string[] = [];
    const refresher = new ConnectionRefresher({
      leadTimeMs: 5 * 60_000,
      minDelayMs: 100,
      onRefresh: async (runtimeId) => {
        refreshedIds.push(runtimeId);
        return {
          tokenExpiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
        };
      },
    });

    refresher.schedule('rt-1', new Date(baseNow + 5 * 60_000 + 1000).toISOString());
    expect(refreshedIds).toEqual([]);

    await vi.advanceTimersByTimeAsync(1100);
    expect(refreshedIds).toEqual(['rt-1']);

    await vi.advanceTimersByTimeAsync(5 * 60_000 + 100);
    expect(refreshedIds).toEqual(['rt-1', 'rt-1']);

    refresher.cancelAll();
  });

  it('retries with exponential backoff on transient refresh failure and recovers without dropping the schedule', async () => {
    vi.useFakeTimers();
    const baseNow = new Date('2026-11-24T00:00:00.000Z').getTime();
    vi.setSystemTime(baseNow);

    let attempts = 0;
    const errors: string[] = [];
    const refresher = new ConnectionRefresher({
      leadTimeMs: 5 * 60_000,
      minDelayMs: 100,
      retryBaseDelayMs: 1000,
      maxRetryDelayMs: 5000,
      onRefresh: async () => {
        attempts += 1;
        if (attempts <= 2) {
          throw new Error(`transient network error #${attempts}`);
        }
        return {
          tokenExpiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
        };
      },
      onError: (_id, err) => {
        errors.push(err instanceof Error ? err.message : String(err));
      },
    });

    refresher.schedule('rt-backoff', new Date(baseNow + 5 * 60_000 + 200).toISOString());

    await vi.advanceTimersByTimeAsync(250);
    expect(attempts).toBe(1);
    expect(errors).toEqual(['transient network error #1']);
    expect(refresher.has('rt-backoff')).toBe(true);

    // Retry 1 fires after retryBaseDelayMs (1000ms)
    await vi.advanceTimersByTimeAsync(1000);
    expect(attempts).toBe(2);
    expect(refresher.has('rt-backoff')).toBe(true);

    // Retry 2 fires after 2000ms (exponential backoff) and succeeds
    await vi.advanceTimersByTimeAsync(2000);
    expect(attempts).toBe(3);
    expect(refresher.has('rt-backoff')).toBe(true);

    // Next normal renewal runs 5 minutes later
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 100);
    expect(attempts).toBe(4);

    refresher.cancelAll();
  });
});

describe('TerminalBridge transparent upstream auto-reconnect', () => {
  it('keeps the browser WebSocket open and reconnects upstream with auth refresh on transient drops', async () => {
    let openCalls = 0;
    let authRefreshes = 0;
    const firstHandlers: { onOutput?: (d: string) => void; onClose?: () => void } = {};
    let recoveredResized: Array<{ cols: number; rows: number }> = [];

    const bridge = new TerminalBridge({
      isRuntimeActive: () => true,
      refreshRuntimeAuth: async () => {
        authRefreshes += 1;
      },
      openTerminalUpstream: async (_runtimeId, handlers) => {
        openCalls += 1;
        if (openCalls === 1) {
          firstHandlers.onOutput = handlers.onOutput;
          firstHandlers.onClose = handlers.onClose;
          return {
            write: () => undefined,
            resize: () => undefined,
            close: () => undefined,
          };
        }
        if (openCalls === 2) {
          throw new Error('temporary upstream 502');
        }
        return {
          write: () => undefined,
          resize: (cols, rows) => {
            recoveredResized.push({ cols, rows });
          },
          close: () => {
            // Reconnected handle closed only on teardown
          },
        };
      },
    });

    const srv = http.createServer();
    const wss = new WebSocketServer({ noServer: true });
    srv.on('upgrade', (req, socket, head) => {
      wss.handleUpgrade(req, socket, head, (ws) => {
        void bridge.attachClient('rt-reconn', ws);
      });
    });

    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const port = (srv.address() as { port: number }).port;
    const { default: WsClient } = await import('ws');
    const client = new WsClient(`ws://127.0.0.1:${port}/ws/terminal/rt-reconn`);
    const messages: string[] = [];
    let clientClosed = false;
    client.on('close', () => {
      clientClosed = true;
    });
    client.on('message', (raw) => {
      const parsed = JSON.parse(raw.toString()) as { data?: string };
      if (parsed.data) messages.push(parsed.data);
    });

    await new Promise<void>((resolve, reject) => {
      client.once('open', () => resolve());
      client.once('error', reject);
    });
    await new Promise((r) => setTimeout(r, 40));

    try {
      client.send(JSON.stringify({ cols: 140, rows: 40 }));
      firstHandlers.onOutput?.('INITIAL_OUTPUT\n');
      // Simulate unexpected upstream TTY drop while runtime is still live
      firstHandlers.onClose?.();

      // Wait for backoff attempt 1 (600ms, fails) + attempt 2 (1500ms, refreshes auth & succeeds)
      await new Promise((r) => setTimeout(r, 2500));

      expect(clientClosed).toBe(false);
      expect(openCalls).toBe(3);
      expect(authRefreshes).toBe(1);
      expect(recoveredResized).toContainEqual({ cols: 140, rows: 40 });
      expect(messages.join('')).toContain('INITIAL_OUTPUT');
      expect(messages.join('')).toContain('终端已自动恢复连接');
    } finally {
      bridge.closeAll();
      client.close();
      wss.close();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });
});

describe('TerminalBridge query/response sanitization & multi-session isolation', () => {
  it('strips DA1/DA2/XTVERSION/OSC queries and terminal auto-responses while preserving normal ANSI and live CPR', () => {
    const liveOut = stripTerminalQuerySequences(
      '\x1b[32m/content\x1b[0m# \x1b[c\x1b[0c\x1b[>c\x1b[>0c\x1b[=c\x1b[>q\x1b[?2004$p\x1b]10;?\x07\x1b[6n',
    );
    expect(liveOut).toBe('\x1b[32m/content\x1b[0m# \x1b[6n');

    const replayOut = stripTerminalQuerySequences(
      '\x1b[32m/content\x1b[0m# \x1b[c\x1b[>c\x1b[6n\x1b[5n',
      { includeCursorQueries: true },
    );
    expect(replayOut).toBe('\x1b[32m/content\x1b[0m# ');

    const liveIn = stripTerminalAutoResponses(
      '\x1b[?1;2c\x1b[>0;276;0c\x1bP!|00000000\x1b\\\x1bP>|xterm.js(5.5.0)\x1b\\\x1b[?2004;2$y\x1b]10;rgb:ffff/ffff/ffff\x07ls\r\x1b[12;1R',
    );
    expect(liveIn).toBe('ls\r\x1b[12;1R');

    const replayIn = stripTerminalAutoResponses('\x1b[0n\x1b[12;1R\x1b[?1;2c', {
      includeCursorReports: true,
    });
    expect(replayIn).toBe('');
  });

  it('sanitizes live/replay streams, prevents DA responses from blocking auto cd, and isolates ephemeral tabs', async () => {
    const upstreams: Array<{
      sessionId?: string;
      ephemeral?: boolean;
      initialCwd?: string;
      writes: string[];
      closed: boolean;
      onOutput?: (d: string) => void;
    }> = [];

    const bridge = new TerminalBridge({
      isRuntimeActive: () => true,
      isWorkspaceReady: () => true,
      openTerminalUpstream: async (_runtimeId, handlers, options) => {
        const record = {
          sessionId: options?.sessionId,
          ephemeral: options?.ephemeral,
          initialCwd: options?.initialCwd,
          writes: [] as string[],
          closed: false,
          onOutput: handlers.onOutput,
        };
        upstreams.push(record);
        return {
          write: (data) => record.writes.push(data),
          resize: () => undefined,
          close: () => {
            record.closed = true;
          },
        };
      },
    });

    const srv = http.createServer();
    const wss = new WebSocketServer({ noServer: true });
    srv.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const sessionId = url.searchParams.get('sessionId') ?? undefined;
      wss.handleUpgrade(req, socket, head, (ws) => {
        void bridge.attachClient('rt-iso', ws, { sessionId });
      });
    });

    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const port = (srv.address() as { port: number }).port;
    const { default: WsClient } = await import('ws');

    const mainClient = new WsClient(`ws://127.0.0.1:${port}/ws/terminal/rt-iso`);
    const mainFrames: Array<{ data?: string; replay?: boolean }> = [];
    mainClient.on('message', (raw) => {
      mainFrames.push(JSON.parse(raw.toString()) as { data?: string; replay?: boolean });
    });
    await new Promise<void>((resolve) => mainClient.once('open', () => resolve()));
    await new Promise((r) => setTimeout(r, 40));

    let mainReplayClient: InstanceType<typeof WsClient> | null = null;
    let tabClient: InstanceType<typeof WsClient> | null = null;

    try {
      expect(upstreams).toHaveLength(1);
      expect(upstreams[0].sessionId).toBe('main');
      expect(upstreams[0].ephemeral).toBe(false);
      expect(upstreams[0].initialCwd).toBe('/content/workspace');

      // Upstream emits DA1/DA2 queries + CPR query + normal text
      upstreams[0].onOutput?.('MAIN_HISTORY\x1b[c\x1b[>c\x1b[6n\r\n');
      await new Promise((r) => setTimeout(r, 30));

      const mainJoined = mainFrames.map((f) => f.data ?? '').join('');
      expect(mainJoined).toContain('MAIN_HISTORY');
      expect(mainJoined).not.toContain('\x1b[c');
      expect(mainJoined).not.toContain('\x1b[>c');
      // Live CPR is preserved
      expect(mainJoined).toContain('\x1b[6n');

      // Browser sends unsolicited DA1/DA2 auto-responses; bridge must drop them and NOT mark hasUserInput
      mainClient.send(JSON.stringify({ data: '\x1b[?1;2c\x1b[>0;276;0c' }));
      await new Promise((r) => setTimeout(r, 30));
      expect(upstreams[0].writes).toEqual([]);

      bridge.notifyWorkspaceReady('rt-iso');
      expect(upstreams[0].writes).toContain('cd /content/workspace\r');

      // Open ephemeral second tab -> separate upstream, zero main history, isolated output
      tabClient = new WsClient(`ws://127.0.0.1:${port}/ws/terminal/rt-iso?sessionId=tab-2`);
      const tabFrames: Array<{ data?: string; replay?: boolean }> = [];
      tabClient.on('message', (raw) => {
        tabFrames.push(JSON.parse(raw.toString()) as { data?: string; replay?: boolean });
      });
      await new Promise<void>((resolve) => tabClient.once('open', () => resolve()));
      await new Promise((r) => setTimeout(r, 40));

      expect(upstreams).toHaveLength(2);
      expect(upstreams[1].sessionId).toBe('tab-2');
      expect(upstreams[1].ephemeral).toBe(true);
      expect(upstreams[1].initialCwd).toBe('/content/workspace');

      upstreams[1].onOutput?.('TAB2_CLEAN_SHELL\r\n');
      await new Promise((r) => setTimeout(r, 30));
      const tabJoined = tabFrames.map((f) => f.data ?? '').join('');
      expect(tabJoined).toContain('TAB2_CLEAN_SHELL');
      expect(tabJoined).not.toContain('MAIN_HISTORY');
      expect(mainFrames.map((f) => f.data ?? '').join('')).not.toContain('TAB2_CLEAN_SHELL');

      // Closing main client keeps primary session alive while runtime is active
      mainClient.close();
      await new Promise((r) => setTimeout(r, 40));
      expect(upstreams[0].closed).toBe(false);

      // Reattaching main client receives replay:true with CPR stripped
      mainReplayClient = new WsClient(`ws://127.0.0.1:${port}/ws/terminal/rt-iso`);
      const replayFrames: Array<{ data?: string; replay?: boolean }> = [];
      mainReplayClient.on('message', (raw) => {
        replayFrames.push(JSON.parse(raw.toString()) as { data?: string; replay?: boolean });
      });
      await new Promise<void>((resolve) => mainReplayClient.once('open', () => resolve()));
      await new Promise((r) => setTimeout(r, 40));
      expect(replayFrames.some((f) => f.replay === true)).toBe(true);
      const replayJoined = replayFrames.map((f) => f.data ?? '').join('');
      expect(replayJoined).toContain('MAIN_HISTORY');
      expect(replayJoined).not.toContain('\x1b[6n');

      // Explicit close with code 4000 destroys ephemeral session immediately
      tabClient.close(4000, 'tab_closed');
      await new Promise((r) => setTimeout(r, 40));
      expect(upstreams[1].closed).toBe(true);
      expect(upstreams[0].closed).toBe(false);

      // Runtime disconnect closes remaining primary session too
      bridge.closeRuntimeTerminals('rt-iso');
      expect(upstreams[0].closed).toBe(true);
    } finally {
      bridge.closeAll();
      mainClient.close();
      mainReplayClient?.close();
      tabClient?.close();
      wss.close();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it('createJupyterTerminalUpstream speaks Terminado protocol and deletes remote terminal on close', async () => {
    const requests: Array<{ method: string; url: string; body: string }> = [];
    const serverMessages: unknown[] = [];

    const srv = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        requests.push({ method: req.method ?? '', url: req.url ?? '', body });
        if (req.method === 'POST' && req.url === '/api/terminals') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ name: 'term-99' }));
          return;
        }
        if (req.method === 'DELETE' && req.url === '/api/terminals/term-99') {
          res.writeHead(204);
          res.end();
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    const wss = new WebSocketServer({ noServer: true });
    srv.on('upgrade', (req, socket, head) => {
      if (req.url === '/terminals/websocket/term-99') {
        wss.handleUpgrade(req, socket, head, (ws) => {
          ws.send(JSON.stringify(['stdout', 'JUPYTER_HELLO\r\n']));
          ws.on('message', (raw) => {
            serverMessages.push(JSON.parse(raw.toString()));
          });
        });
      }
    });

    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const port = (srv.address() as { port: number }).port;
    const output: string[] = [];

    try {
      const handle = await createJupyterTerminalUpstream({
        baseUrl: `http://127.0.0.1:${port}`,
        proxyToken: 'tok-123',
        cwd: '/content/workspace',
        handlers: {
          onOutput: (d) => output.push(d),
          onClose: () => undefined,
        },
      });
      await new Promise((r) => setTimeout(r, 40));
      handle.resize(100, 30);
      handle.write('pwd\r');
      await new Promise((r) => setTimeout(r, 40));

      expect(output.join('')).toContain('JUPYTER_HELLO');
      expect(serverMessages).toContainEqual(['set_size', 30, 100]);
      expect(serverMessages).toContainEqual(['stdin', 'pwd\r']);

      handle.close();
      await new Promise((r) => setTimeout(r, 60));

      expect(requests.some((r) => r.method === 'POST' && r.url === '/api/terminals')).toBe(true);
      expect(requests[0].body).toContain('/content/workspace');
      expect(
        requests.some((r) => r.method === 'DELETE' && r.url === '/api/terminals/term-99'),
      ).toBe(true);
    } finally {
      wss.close();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });
});

describe('Live production defaults & Colab v1/v2 wire protocol', () => {
  it('defaults to Live mode with empty OAuth credentials when env vars are unset and no fake accounts', () => {
    const prevClientId = process.env.COLAB_OAUTH_CLIENT_ID;
    const prevClientSecret = process.env.COLAB_OAUTH_CLIENT_SECRET;
    delete process.env.COLAB_OAUTH_CLIENT_ID;
    delete process.env.COLAB_OAUTH_CLIENT_SECRET;

    try {
      const dir = makeTempDir('colabdeck-live-cfg-');
      const config = loadConfig({ dataDir: dir });
      expect(config.initialMockMode).toBe(false);
      expect(config.envColabClientId).toBe('');
      expect(config.envColabClientSecret).toBe('');

      const db = new ColabDeckDb(config);
      expect(db.getSettings().mockMode).toBe(false);
      expect(db.getSettings().colabOAuthConfigured).toBe(false);
      expect(db.listAccountRows()).toHaveLength(0);
      db.close();

      const configuredDir = makeTempDir('colabdeck-live-cfg-set-');
      const configuredConfig = loadConfig({
        dataDir: configuredDir,
        envColabClientId: 'test-client-id',
        envColabClientSecret: 'test-client-secret',
      });
      const configuredDb = new ColabDeckDb(configuredConfig);
      expect(configuredDb.getSettings().colabOAuthConfigured).toBe(true);
      configuredDb.close();
    } finally {
      if (prevClientId !== undefined) {
        process.env.COLAB_OAUTH_CLIENT_ID = prevClientId;
      }
      if (prevClientSecret !== undefined) {
        process.env.COLAB_OAUTH_CLIENT_SECRET = prevClientSecret;
      }
    }
  });

  it('sends production Google.colab-0.9.7 headers and parses nested wire responses', async () => {
    let seenV1Path = '';
    let seenCredentialBody: Record<string, unknown> | null = null;
    let seenCreateBody: Record<string, unknown> | null = null;

    const srv = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        res.setHeader('Content-Type', 'application/json');

        if (req.url?.startsWith('/v1/user-info')) {
          seenV1Path = req.url;
          expect(req.headers['x-colab-client-agent']).toBe('vscode');
          expect(req.headers['x-colab-vs-code-extension-version']).toBe('0.9.7');
          res.end(
            `)]}'\n` +
              JSON.stringify({
                subscriptionTier: 'SUBSCRIPTION_TIER_PRO',
                paidComputeUnitsBalance: 199.5,
                consumptionRateHourly: 2.3,
                assignmentsCount: 1,
                eligibleAccelerators: ['T4', 'L4', 'A100'],
                freeCcuQuotaInfo: { remainingTokens: '25', nextRefillTimestampSec: 1700000000 },
              }),
          );
          return;
        }

        if (req.url?.startsWith('/v1/credential-propagation:enable')) {
          seenCredentialBody = JSON.parse(rawBody) as Record<string, unknown>;
          res.end(`)]}'\n{}`);
          return;
        }

        if (req.url === '/v1beta/runtimespecs') {
          res.end(
            `)]}'\n` +
              JSON.stringify({
                runtimeSpecs: [
                  {
                    eligible: true,
                    key: { variant: 'VARIANT_GPU', accelerator: 'L4', shape: 'SHAPE_STANDARD' },
                  },
                  {
                    eligible: false,
                    key: { variant: 'VARIANT_GPU', accelerator: 'A100', shape: 'SHAPE_HIGHMEM' },
                  },
                ],
              }),
          );
          return;
        }

        if (req.url?.startsWith('/v1beta/runtimes?requestId=')) {
          seenCreateBody = JSON.parse(rawBody) as Record<string, unknown>;
          res.end(
            `)]}'\n` +
              JSON.stringify({
                done: true,
                response: {
                  name: 'runtimes/m-s-abc123',
                  runtimeSpec: {
                    variant: 'VARIANT_GPU',
                    accelerator: 'L4',
                    shape: 'SHAPE_STANDARD',
                  },
                  connectionInfo: {
                    endpoint: 'm-s-abc123',
                    url: 'https://m-s-abc123.colab.googleusercontent.com/',
                    token: 'proxy-tok-xyz',
                    expireTime: '2026-11-24T00:00:00Z',
                  },
                },
              }),
          );
          return;
        }

        res.statusCode = 404;
        res.end('{}');
      });
    });

    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const port = (srv.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const v1 = new ColabV1Client(baseUrl);
      const ccu = await v1.getUserInfo('tok-1');
      expect(seenV1Path).toBe('/v1/user-info?get_ccu_consumption_info=true');
      expect(ccu.subscriptionTier).toBe('PRO');
      expect(ccu.freeCcuQuotaInfo?.remainingTokens).toBe(25);
      expect(ccu.eligibleAccelerators).toEqual(['T4', 'L4', 'A100']);

      await v1.enableCredentialPropagation({
        accessToken: 'tok-1',
        endpoint: 'm-s-abc123',
        dryRun: true,
      });
      expect(seenCredentialBody).toEqual({
        endpoint: 'm-s-abc123',
        accessTokenType: 'ACCESS_TOKEN_TYPE_DFS_EPHEMERAL',
        dryRun: true,
        version: '2',
      });

      const v2 = new ColabV2Client(baseUrl);
      const specs = await v2.listRuntimeSpecs('tok-1');
      expect(specs).toHaveLength(1);
      expect(specs[0].accelerator).toBe('L4');

      const rt = await v2.assignRuntime('tok-1', {
        variant: 'GPU',
        accelerator: 'L4',
        shape: 'SHAPE_STANDARD',
      });
      expect(seenCreateBody).toEqual({
        runtimeSpec: {
          variant: 'VARIANT_GPU',
          accelerator: 'L4',
          shape: 'SHAPE_STANDARD',
        },
      });
      expect(rt.id).toBe('m-s-abc123');
      expect(rt.endpoint).toBe('m-s-abc123');
      expect(rt.proxyToken).toBe('proxy-tok-xyz');
      expect(rt.accelerator).toBe('L4');
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it('distinguishes runtime resource id from endpoint on listRuntimes/deleteRuntime and strips XSSI on /api/colab/resources', async () => {
    let deletedPath = '';
    const srv = http.createServer((req, res) => {
      if (req.url === '/v1beta/runtimes' && req.method === 'GET') {
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            runtimes: [
              {
                name: 'runtimes/r-928c0bbe-2e28-492b-a7c2-fcb06e32bc74',
                runtimeSpec: { variant: 'VARIANT_CPU', accelerator: 'NONE', shape: 'SHAPE_STANDARD' },
                connectionInfo: {
                  endpoint: 'm-s-euw4b10-mdutkt32kbq0',
                  url: 'https://8080-m-s-euw4b10.colab.dev',
                  token: 'proxy-ext-tok',
                  expireTime: '2026-11-24T00:00:00Z',
                },
              },
            ],
          }),
        );
        return;
      }
      if (req.url?.startsWith('/v1beta/runtimes/') && req.method === 'DELETE') {
        deletedPath = req.url;
        res.statusCode = 200;
        res.end('{}');
        return;
      }
      if (req.url === '/api/colab/resources') {
        res.setHeader('Content-Type', 'application/json');
        res.end(
          `)]}'\n` +
            JSON.stringify({
              memory: { totalBytes: 13605818368, freeBytes: 12624900096 },
              disks: [{ filesystem: { label: 'kernel', totalBytes: 242486079488, usedBytes: 88150016 } }],
              gpus: [],
            }),
        );
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });

    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const port = (srv.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const v2 = new ColabV2Client(baseUrl);
      const list = await v2.listRuntimes('tok-1');
      expect(list).toHaveLength(1);
      expect(list[0].id).toBe('r-928c0bbe-2e28-492b-a7c2-fcb06e32bc74');
      expect(list[0].endpoint).toBe('m-s-euw4b10-mdutkt32kbq0');

      await v2.deleteRuntime('tok-1', list[0].id);
      expect(deletedPath).toBe('/v1beta/runtimes/r-928c0bbe-2e28-492b-a7c2-fcb06e32bc74?allowMissing=true');

      const proxy = new RuntimeProxyClient();
      const resources = await proxy.getResources(baseUrl, 'proxy-ext-tok');
      expect(resources.ramTotalMb).toBe(Math.round(13605818368 / (1024 * 1024)));
      expect(resources.ramUsedMb).toBe(Math.round((13605818368 - 12624900096) / (1024 * 1024)));
      expect(resources.diskTotalGb).toBeGreaterThan(200);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });
});

describe('POSIX tar-archive utility', () => {
  it('round-trips ASCII, long >100-char PAX, UTF-8 Chinese, binary, and 0-byte entries', async () => {
    const dir = makeTempDir('colabdeck-tar-');
    const srcDir = path.join(dir, 'src');
    fs.mkdirSync(srcDir, { recursive: true });

    const longRel = `deep/${'segment_'.repeat(14)}file.txt`;
    const files: Array<{ rel: string; data: Buffer }> = [
      { rel: 'nested/train.py', data: Buffer.from('print("hello")\n', 'utf8') },
      { rel: longRel, data: Buffer.from('long-path-content', 'utf8') },
      { rel: '数据集/中文配置.yaml', data: Buffer.from('lr: 1e-4\n', 'utf8') },
      { rel: 'weights/blob.bin', data: Buffer.from([0x00, 0xfe, 0xff, 0x42, 0x10]) },
      { rel: 'empty.txt', data: Buffer.alloc(0) },
    ];

    const entries = files.map((f) => {
      const fullPath = path.join(srcDir, ...f.rel.split('/'));
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, f.data);
      return { relativePath: f.rel, filePath: fullPath, size: f.data.length };
    });

    const outArchive = path.join(dir, 'bundle.tar.gz');
    const result = await writeTarGzFile(entries, outArchive);
    expect(result.rawBytes).toBe(files.reduce((s, f) => s + f.data.length, 0));
    expect(result.archiveBytes).toBeGreaterThan(0);

    const extracted = extractTarGzBuffer(fs.readFileSync(outArchive));
    expect(extracted).toHaveLength(files.length);
    for (let i = 0; i < files.length; i++) {
      expect(extracted[i].relativePath).toBe(files[i].rel);
      expect(extracted[i].content.equals(files[i].data)).toBe(true);
    }
  });

  it('rejects path traversal and absolute paths with VALIDATION_ERROR', () => {
    expect(() => sanitizeRelativePath('../escape.txt')).toThrowError(/Unsafe path segment/);
    expect(() => sanitizeRelativePath('/abs/path')).toThrowError(/Absolute path not allowed/);
    expect(() => sanitizeRelativePath('C:\\windows\\file.txt')).toThrowError(/Drive prefix/);
    expect(() => sanitizeRelativePath('foo/../../bar')).toThrowError(/Unsafe path segment/);
    try {
      sanitizeRelativePath('../escape.txt');
    } catch (err) {
      expect((err as { code?: string }).code).toBe('VALIDATION_ERROR');
    }
  });
});

describe('RuntimeProxyClient.writeFileStream chunked upload', () => {
  it('uploads small files in a single PUT without chunk property and multi-chunk files with 1, 2, ..., -1', async () => {
    const receivedCalls: Array<{ path: string; chunk?: number; content: string }> = [];

    const srv = http.createServer((req, res) => {
      const parts: Buffer[] = [];
      req.on('data', (c) => parts.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(parts).toString('utf8')) as {
          content: string;
          chunk?: number;
        };
        receivedCalls.push({
          path: req.url || '',
          chunk: body.chunk,
          content: body.content,
        });
        res.statusCode = 200;
        res.end('{}');
      });
    });

    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const port = (srv.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const proxy = new RuntimeProxyClient();

    try {
      const small = Buffer.from('small-payload', 'utf8');
      await proxy.writeFileStream(
        baseUrl,
        'tok',
        '/content/small.txt',
        (async function* () {
          yield small;
        })(),
        { totalBytes: small.length, chunkBytes: 1024 },
      );
      expect(receivedCalls).toHaveLength(1);
      expect(receivedCalls[0].chunk).toBeUndefined();
      expect(Buffer.from(receivedCalls[0].content, 'base64').equals(small)).toBe(true);

      receivedCalls.length = 0;
      const big = crypto.randomBytes(2500);
      await proxy.writeFileStream(
        baseUrl,
        'tok',
        '/content/big.bin',
        (async function* () {
          yield big.subarray(0, 700);
          yield big.subarray(700, 1800);
          yield big.subarray(1800);
        })(),
        { totalBytes: big.length, chunkBytes: 1024 },
      );

      expect(receivedCalls.map((c) => c.chunk)).toEqual([1, 2, -1]);
      const reassembled = Buffer.concat(
        receivedCalls.map((c) => Buffer.from(c.content, 'base64')),
      );
      expect(reassembled.equals(big)).toBe(true);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it('retries transient HTTP 503 on chunk upload and rejects promptly on AbortSignal', async () => {
    let chunk2Attempts = 0;
    const srv = http.createServer((req, res) => {
      const parts: Buffer[] = [];
      req.on('data', (c) => parts.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(parts).toString('utf8')) as { chunk?: number };
        if (body.chunk === -1) {
          chunk2Attempts += 1;
          if (chunk2Attempts === 1) {
            res.statusCode = 503;
            res.end('temporary busy');
            return;
          }
        }
        res.statusCode = 200;
        res.end('{}');
      });
    });

    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const port = (srv.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const proxy = new RuntimeProxyClient();

    try {
      const buf = Buffer.alloc(1500, 0x61);
      await proxy.writeFileStream(
        baseUrl,
        'tok',
        '/content/retry.bin',
        (async function* () {
          yield buf;
        })(),
        { totalBytes: buf.length, chunkBytes: 1024, maxRetries: 2 },
      );
      expect(chunk2Attempts).toBe(2);

      const ac = new AbortController();
      ac.abort();
      await expect(
        proxy.writeFileStream(
          baseUrl,
          'tok',
          '/content/aborted.bin',
          (async function* () {
            yield buf;
          })(),
          { totalBytes: buf.length, chunkBytes: 1024, signal: ac.signal },
        ),
      ).rejects.toMatchObject({ name: 'AbortError' });
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });
});

describe('HelperKernelSession headers & stale kernelId recovery', () => {
  it('does not reopen a closed session when a late background task tries to execute', async () => {
    const session = new HelperKernelSession({
      runtimeId: 'rt-closed', baseUrl: 'http://127.0.0.1:1', proxyToken: 'proxy-test',
    });
    await session.close();
    await expect(session.executePython('pass')).rejects.toThrow('Helper kernel closed');
  });

  it('sends X-Colab-Client-Agent: vscode on kernel creation/WS and recovers from stale kernelId', async () => {
    const seenPostAgents: string[] = [];
    const seenWsAgents: string[] = [];
    let kernelCounter = 0;
    let staleKernelId = '';
    const activeSockets = new Set<import('ws').WebSocket>();

    const srv = http.createServer((req, res) => {
      if (req.url === '/api/kernels' && req.method === 'POST') {
        seenPostAgents.push(String(req.headers['x-colab-client-agent'] || ''));
        kernelCounter += 1;
        const id = `kernel-${kernelCounter}`;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ id }));
        return;
      }
      if (req.url?.startsWith('/api/kernels/') && req.method === 'DELETE') {
        res.statusCode = 204;
        res.end();
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    const wss = new WebSocketServer({ noServer: true });
    srv.on('upgrade', (req, socket, head) => {
      seenWsAgents.push(String(req.headers['x-colab-client-agent'] || ''));
      if (staleKernelId && req.url?.includes(`/api/kernels/${staleKernelId}/channels`)) {
        socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        activeSockets.add(ws);
        ws.on('close', () => activeSockets.delete(ws));
        ws.on('message', (raw) => {
          const msg = JSON.parse(raw.toString()) as {
            header: { msg_id: string; msg_type: string; session: string };
            content: { code?: string };
          };
          if (msg.header.msg_type === 'execute_request') {
            // The shell can reply before the IOPub stream reaches the client.
            ws.send(JSON.stringify({
              header: { msg_type: 'execute_reply' },
              parent_header: { msg_id: msg.header.msg_id },
              content: { status: 'ok' },
            }));
            ws.send(
              JSON.stringify({
                header: { msg_id: crypto.randomUUID(), msg_type: 'stream' },
                parent_header: { msg_id: msg.header.msg_id },
                metadata: {},
                content: { name: 'stdout', text: `ran:${msg.content.code}\n` },
              }),
            );
            ws.send(
              JSON.stringify({
                header: { msg_id: crypto.randomUUID(), msg_type: 'status' },
                parent_header: { msg_id: msg.header.msg_id },
                metadata: {},
                content: { execution_state: 'idle' },
              }),
            );
          }
        });
      });
    });

    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const port = (srv.address() as { port: number }).port;
    const session = new HelperKernelSession({
      runtimeId: 'rt-ws-test',
      baseUrl: `http://127.0.0.1:${port}`,
      proxyToken: 'proxy-tok-1',
    });

    try {
      const r1 = await session.executePython('first');
      expect(r1.stdout).toContain('ran:first');

      // Mark kernel-1 stale and drop active WS connections
      staleKernelId = 'kernel-1';
      for (const s of activeSockets) {
        s.close();
      }
      await new Promise((r) => setTimeout(r, 30));

      const r2 = await session.executePython('second');
      expect(r2.stdout).toContain('ran:second');
      expect(kernelCounter).toBe(2);
      expect(seenPostAgents).toEqual(['vscode', 'vscode']);
      expect(seenWsAgents.every((v) => v === 'vscode')).toBe(true);
    } finally {
      await session.close();
      wss.close();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it('handles session_id WS query, buffers:[], parentless colab_request, raw colab_reply object, and OAUTH_CONSENT_REQUIRED parsing', async () => {
    let seenWsUrl = '';
    let seenSessionDelete = false;
    let seenExecuteRequest: Record<string, unknown> | null = null;
    let seenInputReply: Record<string, unknown> | null = null;

    const srv = http.createServer((req, res) => {
      if (req.url === '/api/sessions' && req.method === 'POST') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ id: 'sess-1', kernel: { id: 'kern-1' } }));
        return;
      }
      if (req.url === '/api/sessions/sess-1' && req.method === 'DELETE') {
        seenSessionDelete = true;
        res.statusCode = 204;
        res.end();
        return;
      }
      if (req.url === '/v1/credential-propagation:enable' && req.method === 'POST') {
        res.statusCode = 400;
        res.setHeader('Content-Type', 'application/json');
        res.end(
          `)]}'\n` +
            JSON.stringify({
              error: {
                code: 400,
                message: 'OAuth consent required',
                status: 'FAILED_PRECONDITION',
                details: [
                  {
                    '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
                    reason: 'OAUTH_CONSENT_REQUIRED',
                    domain: 'colab.googleapis.com',
                    metadata: {
                      unauthorized_redirect_uri:
                        'https://accounts.google.com/o/oauth2/v2/auth?client_id=official&redirect_uri=https://colab.research.google.com',
                    },
                  },
                ],
              },
            }),
        );
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });

    const wss = new WebSocketServer({ noServer: true });
    srv.on('upgrade', (req, socket, head) => {
      seenWsUrl = req.url || '';
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.on('message', (raw) => {
          const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
          const header = msg.header as { msg_id: string; msg_type: string; session: string };
          if (header.msg_type === 'execute_request') {
            seenExecuteRequest = msg;
            // Send Colab request WITHOUT parent_header.msg_id (matches colabtools/_message.py)
            ws.send(
              JSON.stringify({
                header: { msg_id: crypto.randomUUID(), msg_type: 'colab_request' },
                parent_header: { session: header.session },
                metadata: { colab_request_type: 'request_auth', colab_msg_id: 7 },
                content: { request: { authType: 'dfs_ephemeral' } },
              }),
            );
            return;
          }
          if (header.msg_type === 'input_reply') {
            seenInputReply = msg;
            ws.send(JSON.stringify({
              header: { msg_type: 'status' },
              parent_header: { msg_id: (seenExecuteRequest!.header as { msg_id: string }).msg_id },
              content: { execution_state: 'idle' },
            }));
            ws.send(
              JSON.stringify({
                header: { msg_id: crypto.randomUUID(), msg_type: 'execute_reply' },
                parent_header: { msg_id: (seenExecuteRequest!.header as { msg_id: string }).msg_id },
                metadata: {},
                content: { status: 'ok' },
              }),
            );
          }
        });
      });
    });

    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const port = (srv.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const session = new HelperKernelSession({
      runtimeId: 'rt-drive-proto',
      baseUrl,
      proxyToken: 'proxy-tok-drive',
    });

    try {
      const authRequests: Array<{ colabMsgId: number; authType: string }> = [];
      const execResult = await session.executePython('drive.mount("/content/drive")', {
        onColabAuthRequest: (colabMsgId, authType) => {
          authRequests.push({ colabMsgId, authType });
          session.sendColabInputReply(colabMsgId);
        },
      });
      expect(execResult.error).toBeUndefined();
      expect(seenWsUrl).toMatch(/\/api\/kernels\/kern-1\/channels\?session_id=[0-9a-f-]+/);
      expect(seenExecuteRequest).not.toBeNull();
      expect(seenExecuteRequest!.buffers).toEqual([]);
      expect(authRequests).toEqual([{ colabMsgId: 7, authType: 'dfs_ephemeral' }]);

      expect(seenInputReply).not.toBeNull();
      const replyHeader = seenInputReply!.header as { msg_type: string; version: string };
      expect(replyHeader.msg_type).toBe('input_reply');
      expect(replyHeader.version).toBe('5.0');
      expect(seenInputReply!.channel).toBe('stdin');
      expect(seenInputReply!.buffers).toEqual([]);
      expect((seenInputReply!.content as { value: unknown }).value).toEqual({
        type: 'colab_reply',
        colab_msg_id: 7,
      });

      const v1 = new ColabV1Client(baseUrl);
      const prop = await v1.enableCredentialPropagation({
        accessToken: 'tok-1',
        endpoint: 'm-s-abc123',
        authType: 'dfs_ephemeral',
        dryRun: true,
      });
      expect(prop).toEqual({
        consentRequired: true,
        consentUrl:
          'https://accounts.google.com/o/oauth2/v2/auth?client_id=official&redirect_uri=https://colab.research.google.com',
      });
    } finally {
      await session.close();
      expect(seenSessionDelete).toBe(true);
      wss.close();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });
});

describe('Path deletion guard, no-cache listing & recursive directory fallback', () => {
  it('assertDeletablePath rejects protected roots and .. traversal while allowing normal paths', () => {
    const blocked = [
      '',
      '   ',
      '/',
      '/content',
      '/content/',
      '/content/drive',
      '/content/drive/MyDrive',
      '/content/workspace',
      '/content/workspace/',
      '\\content\\workspace\\.',
      '/content/drive/MyDrive/ColabDeck',
      '/content/drive/MyDrive/ColabDeck/workspace',
      '/content/workspace/../workspace',
      '/content/workspace/../../etc/passwd',
    ];
    for (const p of blocked) {
      expect(() => assertDeletablePath(p)).toThrow(ColabApiError);
    }

    expect(assertDeletablePath('/content/workspace/train.py')).toBe('/content/workspace/train.py');
    expect(assertDeletablePath('/content/workspace/logs/')).toBe('/content/workspace/logs');
    expect(assertDeletablePath('content/my dir/file#1.txt')).toBe('/content/my dir/file#1.txt');
  });

  it('RuntimeProxyClient.listContents disables cache, appends cache-buster, and encodes # in paths', async () => {
    let seenUrl = '';
    let seenCacheControl = '';
    const srv = http.createServer((req, res) => {
      seenUrl = req.url || '';
      seenCacheControl = String(req.headers['cache-control'] || '');
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          content: [
            {
              name: 'model.pt',
              path: 'content/dir#1/model.pt',
              type: 'file',
              size: 42,
              last_modified: '2026-01-01T00:00:00.000Z',
            },
          ],
        }),
      );
    });

    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const port = (srv.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const proxy = new RuntimeProxyClient();
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    try {
      const entries = await proxy.listContents(baseUrl, 'tok', 'content/dir#1');
      expect(entries).toHaveLength(1);
      expect(entries[0].path).toBe('/content/dir#1/model.pt');
      expect(seenUrl).toMatch(/^\/api\/contents\/content\/dir%231\?content=1&_=\d+$/);
      expect(seenCacheControl).toBe('no-cache');
      expect(fetchSpy).toHaveBeenCalledWith(
        expect.stringContaining('/api/contents/content/dir%231?content=1&_='),
        expect.objectContaining({ cache: 'no-store' }),
      );
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it('RuntimeProxyClient.deletePath throws ContentsDeleteError with HTTP status on failure', async () => {
    const srv = http.createServer((_req, res) => {
      res.statusCode = 400;
      res.end('Directory /content/workspace/nonempty is not empty');
    });

    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const port = (srv.address() as { port: number }).port;
    const proxy = new RuntimeProxyClient();

    try {
      await expect(
        proxy.deletePath(`http://127.0.0.1:${port}`, 'tok', 'content/workspace/nonempty'),
      ).rejects.toMatchObject({
        name: 'ContentsDeleteError',
        status: 400,
      });
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it('LiveColabAdapter.deletePath falls back to HelperKernelSession.deletePathRecursive on HTTP 400/500 and blocks protected roots', async () => {
    const proxyDelete = vi
      .fn()
      .mockRejectedValueOnce(new ContentsDeleteError(400, 'Directory not empty'))
      .mockRejectedValueOnce(new ContentsDeleteError(500, 'send2trash failed on FUSE'))
      .mockRejectedValueOnce(new ContentsDeleteError(403, 'Permission denied'));
    const deletePathRecursive = vi.fn().mockResolvedValue(undefined);
    const getOrCreate = vi.fn().mockReturnValue({ deletePathRecursive });

    const adapter = new LiveColabAdapter({
      db: {} as never,
      accounts: {} as never,
      v1: {} as never,
      v2: {} as never,
      proxy: { deletePath: proxyDelete } as unknown as RuntimeProxyClient,
      kernels: { getOrCreate } as unknown as HelperKernelManager,
    });
    adapter.setRuntimeAuthResolver(() => ({
      accountId: 'acc-1',
      endpoint: 'ep-1',
      baseUrl: 'http://127.0.0.1:9999',
      proxyToken: 'proxy-tok',
    }));

    await expect(
      adapter.deletePath({
        channel: 'runtime_ssd',
        runtimeId: 'rt-1',
        targetPath: '/content/workspace',
      }),
    ).rejects.toThrow(ColabApiError);
    expect(proxyDelete).not.toHaveBeenCalled();
    expect(getOrCreate).not.toHaveBeenCalled();

    await adapter.deletePath({
      channel: 'runtime_ssd',
      runtimeId: 'rt-1',
      targetPath: '/content/workspace/nonempty',
    });
    expect(proxyDelete).toHaveBeenCalledWith(
      'http://127.0.0.1:9999',
      'proxy-tok',
      'content/workspace/nonempty',
    );
    expect(getOrCreate).toHaveBeenCalledWith('rt-1', 'http://127.0.0.1:9999', 'proxy-tok');
    expect(deletePathRecursive).toHaveBeenCalledWith({
      targetPath: '/content/workspace/nonempty',
      fallbackCandidates: ['/content/workspace/nonempty'],
      timeoutMs: 60_000,
    });

    await adapter.deletePath({
      channel: 'runtime_drive',
      runtimeId: 'rt-1',
      targetPath: '/content/drive/MyDrive/temp-dir',
    });
    expect(deletePathRecursive).toHaveBeenCalledTimes(2);
    expect(deletePathRecursive).toHaveBeenLastCalledWith({
      targetPath: '/content/drive/MyDrive/temp-dir',
      fallbackCandidates: ['/content/drive/MyDrive/temp-dir'],
      timeoutMs: 60_000,
    });

    await expect(
      adapter.deletePath({
        channel: 'runtime_ssd',
        runtimeId: 'rt-1',
        targetPath: '/content/workspace/forbidden',
      }),
    ).rejects.toMatchObject({
      name: 'ContentsDeleteError',
      status: 403,
    });
    expect(deletePathRecursive).toHaveBeenCalledTimes(2);

    const session = new HelperKernelSession({
      runtimeId: 'rt-1',
      baseUrl: 'http://127.0.0.1:9999',
      proxyToken: 'proxy-tok',
    });
    const execSpy = vi
      .spyOn(session, 'executePython')
      .mockResolvedValueOnce({ stdout: '{"ok": true}\n', stderr: '' })
      .mockResolvedValueOnce({
        stdout: '{"ok": false, "code": "VALIDATION_ERROR", "error": "Refusing to delete protected root path"}\n',
        stderr: '',
      });

    await expect(
      session.deletePathRecursive({ targetPath: '/content/workspace/nonempty' }),
    ).resolves.toBeUndefined();
    await expect(
      session.deletePathRecursive({ targetPath: '/content/workspace' }),
    ).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      httpStatus: 400,
    });
    expect(execSpy).toHaveBeenCalledTimes(2);
  });

  it('falls back to /tmp staging when direct first-chunk PUT returns HTTP 500 for single and multi-chunk streams', async () => {
    const stagedWrites: Array<{ path: string; chunk?: number; data: Buffer }> = [];
    const finalizedMoves: Array<{ tempPath: string; targetPath: string }> = [];

    const srv = http.createServer((req, res) => {
      const parts: Buffer[] = [];
      req.on('data', (c) => parts.push(c));
      req.on('end', () => {
        const url = req.url || '';
        if (url.startsWith('/api/contents/content/workspace/')) {
          res.statusCode = 500;
          res.end('Drive FUSE atomic write failed');
          return;
        }
        const body = JSON.parse(Buffer.concat(parts).toString('utf8')) as {
          content: string;
          chunk?: number;
        };
        stagedWrites.push({
          path: url,
          chunk: body.chunk,
          data: Buffer.from(body.content, 'base64'),
        });
        res.statusCode = 200;
        res.end('{}');
      });
    });

    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const port = (srv.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const proxy = new RuntimeProxyClient();

    try {
      const small = Buffer.from('first-upload-small', 'utf8');
      await proxy.writeFileStream(
        baseUrl,
        'tok',
        '/content/workspace/first.txt',
        (async function* () {
          yield small;
        })(),
        {
          totalBytes: small.length,
          chunkBytes: 1024,
          maxRetries: 0,
          stagingFallback: {
            getTempPath: () => '/tmp/stage-1.part',
            finalize: async (tempPath, targetPath) => {
              finalizedMoves.push({ tempPath, targetPath });
            },
            cleanup: async () => undefined,
          },
        },
      );
      expect(finalizedMoves).toEqual([
        { tempPath: '/tmp/stage-1.part', targetPath: '/content/workspace/first.txt' },
      ]);
      expect(stagedWrites).toHaveLength(1);
      expect(stagedWrites[0].data.equals(small)).toBe(true);

      stagedWrites.length = 0;
      finalizedMoves.length = 0;
      const big = crypto.randomBytes(2400);
      await proxy.writeFileStream(
        baseUrl,
        'tok',
        '/content/workspace/big.bin',
        (async function* () {
          yield big;
        })(),
        {
          totalBytes: big.length,
          chunkBytes: 1024,
          maxRetries: 0,
          stagingFallback: {
            getTempPath: () => '/tmp/stage-2.part',
            finalize: async (tempPath, targetPath) => {
              finalizedMoves.push({ tempPath, targetPath });
            },
            cleanup: async () => undefined,
          },
        },
      );
      expect(finalizedMoves).toEqual([
        { tempPath: '/tmp/stage-2.part', targetPath: '/content/workspace/big.bin' },
      ]);
      expect(stagedWrites.map((item) => item.chunk)).toEqual([1, 2, -1]);
      expect(Buffer.concat(stagedWrites.map((item) => item.data)).equals(big)).toBe(true);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });
});

describe('WebSocket handshake timeout safety (no uncaughtException)', () => {
  it('HelperKernelSession rejects cleanly on handshake timeout without emitting uncaughtException', async () => {
    const heldSockets = new Set<import('node:stream').Duplex>();
    const srv = http.createServer((req, res) => {
      if (req.url === '/api/kernels' && req.method === 'POST') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ id: 'kernel-timeout-test' }));
        return;
      }
      if (req.url?.startsWith('/api/kernels/') && req.method === 'DELETE') {
        res.statusCode = 204;
        res.end();
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    srv.on('upgrade', (_req, socket) => {
      heldSockets.add(socket);
      socket.on('close', () => heldSockets.delete(socket));
      // Intentionally leave the HTTP 101 upgrade hanging until client times out
    });

    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const port = (srv.address() as { port: number }).port;
    const session = new HelperKernelSession({
      runtimeId: 'rt-timeout-test',
      baseUrl: `http://127.0.0.1:${port}`,
      proxyToken: 'proxy-tok-timeout',
      handshakeTimeoutMs: 120,
    });

    const uncaught: Error[] = [];
    const onUncaught = (err: Error) => {
      uncaught.push(err);
    };
    process.on('uncaughtException', onUncaught);

    try {
      await expect(session.executePython('print(1)')).rejects.toThrow(/timed out/i);
      await new Promise((r) => setTimeout(r, 50));
      expect(uncaught).toHaveLength(0);
    } finally {
      process.off('uncaughtException', onUncaught);
      await session.close();
      for (const s of heldSockets) {
        s.destroy();
      }
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it('createLiveColabTtyUpstream rejects cleanly on handshake timeout without emitting uncaughtException', async () => {
    const heldSockets = new Set<import('node:stream').Duplex>();
    const srv = http.createServer((_req, res) => {
      res.statusCode = 404;
      res.end();
    });
    srv.on('upgrade', (_req, socket) => {
      heldSockets.add(socket);
      socket.on('close', () => heldSockets.delete(socket));
    });

    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const port = (srv.address() as { port: number }).port;

    const uncaught: Error[] = [];
    const onUncaught = (err: Error) => {
      uncaught.push(err);
    };
    process.on('uncaughtException', onUncaught);

    try {
      await expect(
        createLiveColabTtyUpstream({
          baseUrl: `http://127.0.0.1:${port}`,
          proxyToken: 'proxy-tok-tty',
          handshakeTimeoutMs: 120,
          handlers: {
            onOutput: () => undefined,
            onClose: () => undefined,
          },
        }),
      ).rejects.toThrow(/timed out/i);
      await new Promise((r) => setTimeout(r, 50));
      expect(uncaught).toHaveLength(0);
    } finally {
      process.off('uncaughtException', onUncaught);
      for (const s of heldSockets) {
        s.destroy();
      }
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it('createJupyterTerminalUpstream rejects cleanly on handshake timeout and deletes remote terminal', async () => {
    const heldSockets = new Set<import('node:stream').Duplex>();
    let deletedTerminal = false;
    const srv = http.createServer((req, res) => {
      if (req.url === '/api/terminals' && req.method === 'POST') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ name: '1' }));
        return;
      }
      if (req.url === '/api/terminals/1' && req.method === 'DELETE') {
        deletedTerminal = true;
        res.statusCode = 204;
        res.end();
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    srv.on('upgrade', (_req, socket) => {
      heldSockets.add(socket);
      socket.on('close', () => heldSockets.delete(socket));
    });

    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const port = (srv.address() as { port: number }).port;

    const uncaught: Error[] = [];
    const onUncaught = (err: Error) => {
      uncaught.push(err);
    };
    process.on('uncaughtException', onUncaught);

    try {
      await expect(
        createJupyterTerminalUpstream({
          baseUrl: `http://127.0.0.1:${port}`,
          proxyToken: 'proxy-tok-jup',
          handshakeTimeoutMs: 120,
          handlers: {
            onOutput: () => undefined,
            onClose: () => undefined,
          },
        }),
      ).rejects.toThrow(/timed out/i);
      await new Promise((r) => setTimeout(r, 50));
      expect(uncaught).toHaveLength(0);
      expect(deletedTerminal).toBe(true);
    } finally {
      process.off('uncaughtException', onUncaught);
      for (const s of heldSockets) {
        s.destroy();
      }
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });
});

describe('rclone Drive auto-mount config, credential manager & fallback', () => {
  it('parses rclone authorize output, raw token JSON, multi-section rclone.conf, and builds OAuth INI', () => {
    const authPaste = `2026/12/17 15:00:00 NOTICE: Make sure your Redirect URL is set
Paste the following into your remote machine --->
{"access_token":"ya29.test-access","token_type":"Bearer","refresh_token":"1//0g-test-refresh","expiry":"2026-12-17T16:00:00Z"}
<---End paste`;
    const fromPaste = parseRcloneDriveInput({ configText: authPaste });
    expect(fromPaste.tokenJson).toContain('1//0g-test-refresh');
    expect(fromPaste.rcloneSectionIni).toContain('[colabdeck_drive]');
    expect(fromPaste.rcloneSectionIni).toContain('type = drive');
    expect(fromPaste.hasCustomClient).toBe(false);

    expect(() =>
      parseRcloneDriveInput({
        configText: JSON.stringify({ access_token: 'only-access-no-refresh' }),
      }),
    ).toThrow(ColabApiError);

    const multiIni = `
[s3_backup]
type = s3
access_key_id = abc

[my_gdrive]
type = drive
scope = drive
client_id = custom-cid
client_secret = custom-secret
root_folder_id = folder-123
token = {"access_token":"a","refresh_token":"r1"}
unknown_extra = ignored

[other_drive]
type = drive
token = {"access_token":"b","refresh_token":"r2"}
`;
    const selectedSpecific = parseRcloneDriveInput({
      configText: multiIni,
      remoteName: 'other_drive',
    });
    expect(selectedSpecific.remoteName).toBe('other_drive');
    expect(selectedSpecific.tokenJson).toContain('"r2"');
    expect(selectedSpecific.rcloneSectionIni).toContain('[colabdeck_drive]');

    const firstDrive = parseRcloneDriveInput({ configText: multiIni });
    expect(firstDrive.remoteName).toBe('my_gdrive');
    expect(firstDrive.hasCustomClient).toBe(true);
    expect(firstDrive.rootFolderId).toBe('folder-123');
    expect(firstDrive.rcloneSectionIni).not.toContain('unknown_extra');

    expect(() =>
      parseRcloneDriveInput({ configText: multiIni, remoteName: 's3_backup' }),
    ).toThrow(ColabApiError);

    const built = buildRcloneIniFromOAuth({
      clientId: 'cid-1',
      clientSecret: 'csec-1',
      accessToken: 'acc-1',
      refreshToken: 'ref-1',
      expiryDate: Date.parse('2026-12-17T18:00:00.000Z'),
    });
    expect(built.rcloneSectionIni).toContain('client_id = cid-1');
    expect(built.rcloneSectionIni).toContain('client_secret = csec-1');
    expect(built.tokenJson).toContain('"expiry":"2026-12-17T18:00:00.000Z"');
  });

  it('encrypts Drive credentials, resolves per-account vs global default, refreshes expiring OAuth tokens, and isolates invalid_grant', async () => {
    const dir = makeTempDir('colabdeck-drv-creds-');
    const config = loadConfig({
      dataDir: dir,
      initialMockMode: false,
      envColabClientId: 'colab-id',
      envColabClientSecret: 'colab-sec',
    });
    const db = new ColabDeckDb(config);
    const bus = new EventBus();
    const emitted: string[] = [];
    bus.subscribe((ev) => emitted.push(ev.type));

    try {
      db.upsertAccount({
        id: 'acct-1',
        email: 'user1@gmail.com',
        name: 'User 1',
        scopes: ['profile', 'email'],
        tokens: { accessToken: 't1', refreshToken: 'r1', expiryDate: Date.now() + 3600_000 },
        isActive: true,
      });
      db.upsertAccount({
        id: 'acct-2',
        email: 'user2@gmail.com',
        name: 'User 2',
        scopes: ['profile', 'email'],
        tokens: { accessToken: 't2', refreshToken: 'r2', expiryDate: Date.now() + 3600_000 },
        isActive: false,
      });

      let refreshCalls = 0;
      let forceInvalidGrant = false;
      const mgr = new DriveCredentialManager(db, bus, {
        refreshTokensFn: async () => {
          refreshCalls += 1;
          if (forceInvalidGrant) {
            const err = new Error('invalid_grant') as Error & {
              response?: { data?: { error?: string } };
            };
            err.response = { data: { error: 'invalid_grant' } };
            throw err;
          }
          return {
            accessToken: 'fresh-drive-access',
            refreshToken: 'ref-acct-1',
            expiryDate: Date.now() + 3600_000,
          };
        },
      });

      const globalCred = mgr.importRcloneConfig({
        accountId: null,
        label: 'Global Drive',
        configText: JSON.stringify({
          access_token: 'g-acc',
          refresh_token: 'g-ref-secret-xyz',
        }),
        isDefault: true,
      });
      expect(globalCred.isDefault).toBe(true);
      expect(emitted).toContain('drive.credentials_updated');

      const rawRow = db.getDriveCredentialRow(globalCred.id)!;
      expect(rawRow.encrypted_payload).toMatch(/^v1:/);
      expect(rawRow.encrypted_payload).not.toContain('g-ref-secret-xyz');

      // Expiring OAuth credential bound specifically to acct-1
      const expiredOAuth = buildRcloneIniFromOAuth({
        clientId: 'drv-cid',
        clientSecret: 'drv-csec',
        accessToken: 'stale-access',
        refreshToken: 'ref-acct-1',
        expiryDate: Date.now() - 60_000,
      });
      db.upsertDriveCredential({
        accountId: 'acct-1',
        source: 'oauth',
        label: 'Acct1 OAuth Drive',
        driveEmail: 'user1@gmail.com',
        remoteName: 'colabdeck_drive',
        hasCustomClient: true,
        isDefault: false,
        payload: {
          source: 'oauth',
          remoteName: 'colabdeck_drive',
          rcloneSectionIni: expiredOAuth.rcloneSectionIni,
          clientId: 'drv-cid',
          clientSecret: 'drv-csec',
          tokenJson: expiredOAuth.tokenJson,
        },
      });

      // acct-2 falls back to global default
      const resolved2 = await mgr.resolveForMount('acct-2');
      expect(resolved2?.credentialId).toBe(globalCred.id);
      expect(resolved2?.rcloneIni).toContain('g-ref-secret-xyz');

      // acct-1 uses dedicated credential and auto-refreshes expiring token
      const resolved1 = await mgr.resolveForMount('acct-1');
      expect(refreshCalls).toBe(1);
      expect(resolved1?.rcloneIni).toContain('fresh-drive-access');

      // Force expiration again and test invalid_grant isolation
      db.updateDriveCredentialPayload(resolved1!.credentialId, {
        source: 'oauth',
        remoteName: 'colabdeck_drive',
        rcloneSectionIni: expiredOAuth.rcloneSectionIni,
        clientId: 'drv-cid',
        clientSecret: 'drv-csec',
        tokenJson: expiredOAuth.tokenJson,
      });
      forceInvalidGrant = true;
      await expect(mgr.resolveForMount('acct-1')).rejects.toMatchObject({
        code: 'REAUTH_REQUIRED',
      });
      expect(db.getDriveCredentialSummary(resolved1!.credentialId)?.status).toBe('error');
      // acct-2 global fallback remains healthy
      expect((await mgr.resolveForMount('acct-2'))?.summary.status).toBe('active');
    } finally {
      db.close();
    }
  });

  it.each([true, false])('uses ocamlfuse for Drive OAuth without launching rclone (mount success=%s)', async (ok) => {
    const kernel = {
      mountOAuthDrive: vi.fn().mockResolvedValue({ ok, timingsMs: { totalMs: 100, fuseMethod: 'ocamlfuse' } }),
      mountDriveWithRclone: vi.fn(),
      executePython: vi.fn().mockResolvedValue({ stdout: 'DRIVE_MOUNT_OK\nWS_READY', stderr: '' }),
    };
    const adapter = new LiveColabAdapter({
      db: { getManagedRuntimeRow: () => undefined } as never,
      accounts: {} as never, v1: {} as never, v2: {} as never, proxy: {} as never,
      kernels: { getOrCreate: () => kernel } as never,
      driveCredentials: { resolveForMount: async () => ({
        credentialId: 'drive', summary: { source: 'oauth' }, rcloneIni: 'oauth-profile',
      }) } as never,
    });
    adapter.setRuntimeAuthResolver(() => ({
      accountId: 'acct', endpoint: 'ep', baseUrl: 'http://127.0.0.1:1', proxyToken: 'proxy-test',
    }));
    const onMounted = vi.fn();
    await expect(adapter.mountDrive('rt', {
      onAuthRequired: vi.fn(), onMounted, onCancelled: vi.fn(), onError: vi.fn(),
    })).resolves.toBe('mounted');
    expect(kernel.mountOAuthDrive).toHaveBeenCalledWith('oauth-profile');
    expect(kernel.mountDriveWithRclone).not.toHaveBeenCalled();
    expect(onMounted.mock.calls[0][0]).toBe(ok ? 'ocamlfuse' : 'dfs_ephemeral');
    expect(kernel.executePython).toHaveBeenCalledTimes(ok ? 0 : 1);
  });

  it('does not forward raw kernel tracebacks from OAuth mount scripts', async () => {
    const session = new HelperKernelSession({
      runtimeId: 'rt', baseUrl: 'http://127.0.0.1:1', proxyToken: 'proxy-test',
    });
    const execute = vi.spyOn(session, 'executePython').mockResolvedValue({
      stdout: '', stderr: 'secret-in-code', error: 'secret-in-code',
    });
    const result = await session.mountOAuthDrive('secret-in-code');
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain('secret-in-code');
    const script = execute.mock.calls[0][0];
    expect(script.indexOf('hashlib.sha256(data)')).toBeGreaterThan(0);
    expect(script.indexOf('hashlib.sha256(data)')).toBeLessThan(script.indexOf('dpkg-deb'));
    expect(script).toContain('async_upload_queue=false');
    expect(script).toContain('0o600');
  });

  it('preserves imported rclone remotes and falls back to official dfs_ephemeral on failure, with DriveSync auto-polling completion', async () => {
    const dir = makeTempDir('colabdeck-adapter-rclone-');
    const config = loadConfig({ dataDir: dir, initialMockMode: false });
    const db = new ColabDeckDb(config);
    const bus = new EventBus();

    try {
      db.upsertAccount({
        id: 'acct-live',
        email: 'live@gmail.com',
        name: 'Live User',
        scopes: ['profile', 'email'],
        tokens: { accessToken: 'tok', refreshToken: 'ref', expiryDate: Date.now() + 3600_000 },
        isActive: true,
      });
      const accounts = new AccountManager(db);
      const driveCredentials = new DriveCredentialManager(db, bus);
      driveCredentials.importRcloneConfig({
        accountId: 'acct-live',
        configText: JSON.stringify({ access_token: 'acc', refresh_token: 'ref-live' }),
        isDefault: true,
      });

      const mountDriveWithRclone = vi.fn();
      const executePython = vi.fn();
      const sendColabInputReply = vi.fn();
      const kernels = {
        getOrCreate: () => ({
          mountDriveWithRclone,
          executePython,
          sendColabInputReply,
          unmountManagedDrive: vi.fn(),
        }),
        get: () => undefined,
      } as unknown as HelperKernelManager;

      const v1 = {
        enableCredentialPropagation: vi.fn().mockResolvedValue({
          consentRequired: true,
          consentUrl: 'https://accounts.google.com/consent-fallback',
        }),
      } as unknown as ColabV1Client;

      const adapter = new LiveColabAdapter({
        db,
        accounts,
        v1,
        v2: {} as ColabV2Client,
        proxy: {} as RuntimeProxyClient,
        kernels,
        driveCredentials,
      });
      adapter.setRuntimeAuthResolver(() => ({
        accountId: 'acct-live',
        endpoint: 'ep-live',
        baseUrl: 'http://127.0.0.1:9999',
        proxyToken: 'ptok',
      }));

      // 1. Success path: rclone succeeds, official executePython is never called
      mountDriveWithRclone.mockResolvedValueOnce({ ok: true, alreadyMounted: false });
      const mountedMethods: Array<string | undefined> = [];
      const res1 = await adapter.mountDrive('rt-1', {
        onAuthRequired: () => {
          throw new Error('Unexpected auth_required on rclone success');
        },
        onMounted: (m) => mountedMethods.push(m),
        onCancelled: () => undefined,
        onError: () => undefined,
      });
      expect(res1).toBe('mounted');
      expect(mountedMethods).toEqual(['rclone']);
      expect(executePython).not.toHaveBeenCalled();

      // 2. Fallback path: rclone returns INVALID_GRANT -> marks credential error and triggers official dfs_ephemeral with fallback metadata
      mountDriveWithRclone.mockResolvedValueOnce({
        ok: false,
        code: 'INVALID_GRANT',
        error: 'Token revoked',
      });
      executePython.mockImplementationOnce(
        async (_code: string, opts: { onColabAuthRequest?: (id: number, authType: 'dfs_ephemeral') => void }) => {
          await opts.onColabAuthRequest?.(11, 'dfs_ephemeral');
          return { stdout: '', stderr: '' };
        },
      );
      const authEvents: Array<{ url: string; meta?: { fallbackFromRclone?: boolean; fallbackReason?: string } }> = [];
      const res2 = await adapter.mountDrive('rt-2', {
        onAuthRequired: (url, meta) => authEvents.push({ url, meta }),
        onMounted: () => undefined,
        onCancelled: () => undefined,
        onError: () => undefined,
      });
      expect(res2).toBe('auth_required');
      expect(authEvents).toHaveLength(1);
      expect(authEvents[0].url).toBe('https://accounts.google.com/consent-fallback');
      expect(authEvents[0].meta?.fallbackFromRclone).toBe(true);
      expect(authEvents[0].meta?.fallbackReason).toBe('Token revoked');
      expect(driveCredentials.listCredentials()[0].status).toBe('error');

      // 3. DriveSyncService auto-opens browser once and polls probeDriveAuthReady -> auto-completes mount
      vi.useFakeTimers();
      let ready = false;
      let continueCount = 0;
      const openedUrls: string[] = [];
      let mountedCb!: () => void;
      const fakeAdapter = {
        mountDrive: vi.fn().mockImplementation(async (_id: string, cb: { onAuthRequired: (u: string) => void; onMounted: (m?: string) => void }) => {
          mountedCb = () => cb.onMounted('dfs_ephemeral');
          cb.onAuthRequired('https://accounts.google.com/poll-consent');
          return 'auth_required' as const;
        }),
        probeDriveAuthReady: vi.fn().mockImplementation(async () => ready),
        continueDriveAuth: vi.fn().mockImplementation(async () => {
          continueCount += 1;
          mountedCb();
        }),
        cancelDriveAuth: vi.fn().mockResolvedValue(undefined),
      };
      const fakeRuntimeService = {
        getRuntime: () => null,
        setDriveMounted: vi.fn(),
      };
      const driveSync = new DriveSyncService({
        getAdapter: () => fakeAdapter as never,
        runtimeService: fakeRuntimeService as never,
        eventBus: bus,
        onOpenExternal: (u) => openedUrls.push(u),
      });

      const mountRes = await driveSync.mountDrive('rt-poll');
      expect(mountRes.status).toBe('auth_required');
      expect(openedUrls).toEqual(['https://accounts.google.com/poll-consent']);

      await vi.advanceTimersByTimeAsync(2600);
      expect(continueCount).toBe(0);

      ready = true;
      await vi.advanceTimersByTimeAsync(2600);
      expect(continueCount).toBe(1);
      expect(fakeRuntimeService.setDriveMounted).toHaveBeenCalledWith('rt-poll', true, true, 'dfs_ephemeral');
      driveSync.stop();
    } finally {
      db.close();
    }
  });

  it('HelperKernelSession.mountDriveWithRclone ensures parallel prep, fast mounts, dead-mount healing, and parses durationMs/timingsMs', async () => {
    const session = new HelperKernelSession({
      runtimeId: 'rt-rclone-script',
      baseUrl: 'http://127.0.0.1:9999',
      proxyToken: 'proxy-tok',
    });

    const seenScripts: string[] = [];
    const execSpy = vi
      .spyOn(session, 'executePython')
      .mockImplementationOnce(async (script) => {
        seenScripts.push(script);
        return {
          stdout:
            '__COLABDECK_RCLONE_MOUNT__:{"ok": true, "alreadyMounted": false, "durationMs": 3250, "timingsMs": {"prepMs": 1400, "rcloneDownloadMs": 300, "rcloneExtractMs": 900, "mountMs": 1650, "workspaceMs": 200, "totalMs": 3250, "rcloneSource": "rclone_org", "fuseMethod": "symlink", "attempts": 1}}\n',
          stderr: '',
        };
      })
      .mockImplementationOnce(async (script) => {
        seenScripts.push(script);
        return {
          stdout:
            '__COLABDECK_RCLONE_MOUNT__:{"ok": false, "code": "FUSE_UNAVAILABLE", "error": "rclone 自动挂载失败: CRITICAL: Fatal error: failed to mount FUSE fs: fusermount3 not found"}\n',
          stderr: '',
        };
      });

    const okRes = await session.mountDriveWithRclone({
      rcloneIni: '[colabdeck_drive]\ntype = drive\ntoken = {"refresh_token":"r"}\n',
    });
    expect(okRes).toEqual({
      ok: true,
      alreadyMounted: false,
      durationMs: 3250,
      timingsMs: {
        prepMs: 1400,
        rcloneDownloadMs: 300,
        rcloneExtractMs: 900,
        mountMs: 1650,
        workspaceMs: 200,
        totalMs: 3250,
        rcloneSource: 'rclone_org',
        fuseMethod: 'symlink',
        attempts: 1,
      },
    });

    const failRes = await session.mountDriveWithRclone({
      rcloneIni: '[colabdeck_drive]\ntype = drive\ntoken = {"refresh_token":"r"}\n',
    });
    expect(failRes.ok).toBe(false);
    expect(failRes.code).toBe('FUSE_UNAVAILABLE');
    expect(failRes.error).toContain('CRITICAL: Fatal error');

    expect(execSpy).toHaveBeenCalledTimes(2);
    const script = seenScripts[0];
    expect(script).toContain('ThreadPoolExecutor');
    expect(script).toContain('Dir::Etc::sourcelist');
    expect(script).toContain('/dev/shm/.rclone.zip');
    expect(script).toContain('--speed-limit');
    expect(script).toContain('--speed-time');
    expect(script).toContain('github.com/rclone/rclone/releases');
    expect(script).toContain('wait_sec=10.0');
    expect(script).toContain('tmux_sockets = sorted(set(glob.glob("/tmp/tmux-*/*")))');
    expect(script).toContain('unzip');
    expect(script).toContain('_is_healthy_mount');
    expect(script).toContain('--vfs-fast-fingerprint');
    expect(script).toContain('--retries');
    expect(script).toContain('--drive-pacer-min-sleep');
    expect(script).toContain('oom_score_adj');
    expect(script).toContain('/usr/local/bin/fusermount3');
    expect(script).toContain('DEBIAN_FRONTEND');
    expect(script).toContain('start_new_session=True');
    expect(script).toContain('shared google drive client_id');
    expect(script).not.toContain('--daemon');
    expect(script).not.toContain('capture_output=True');
  });

  it('HelperKernelSession.acquirePriorityLock and isBusy protect mountDrive from concurrent telemetry and release cleanly on success and fallback', async () => {
    const session = new HelperKernelSession({
      runtimeId: 'rt-busy-tele',
      baseUrl: 'http://127.0.0.1:9999',
      proxyToken: 'proxy-tok',
    });
    expect(session.isBusy()).toBe(false);

    const releaseA = session.acquirePriorityLock();
    expect(session.isBusy()).toBe(true);
    releaseA();
    releaseA();
    expect(session.isBusy()).toBe(false);

    (session as unknown as { pendingExecutions: Map<string, unknown> }).pendingExecutions.set(
      'exec-1',
      {},
    );
    expect(session.isBusy()).toBe(true);
    (session as unknown as { pendingExecutions: Map<string, unknown> }).pendingExecutions.clear();
    expect(session.isBusy()).toBe(false);

    let priorityLocks = 0;
    let resolveConnect!: () => void;
    const connectGate = new Promise<void>((res) => {
      resolveConnect = res;
    });
    const collectDeepTelemetry = vi.fn().mockResolvedValue({
      gpus: [
        {
          index: 0,
          name: 'NVIDIA L4',
          uuid: 'gpu-0',
          utilizationGpuPct: 45,
          memoryUsedMb: 4096,
          memoryTotalMb: 24576,
          temperatureC: 55,
          powerDrawW: 40,
          powerLimitW: 72,
          clockSmMhz: 1800,
        },
      ],
      processes: [],
      helperPid: 100,
      hasActiveWorkload: true,
    });
    const mountDriveWithRclone = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        alreadyMounted: false,
        durationMs: 20,
        timingsMs: {
          prepMs: 12,
          rcloneDownloadMs: 4,
          rcloneExtractMs: 8,
          mountMs: 6,
          workspaceMs: 2,
          totalMs: 20,
          rcloneSource: 'rclone_org',
          fuseMethod: 'symlink',
          attempts: 1,
        },
      })
      .mockRejectedValueOnce(new Error('transient kernel failure'));
    const executePython = vi
      .fn()
      .mockResolvedValue({ stdout: 'DRIVE_MOUNT_OK\nWS_READY\n', stderr: '' });

    const fakeKernel = {
      acquirePriorityLock: () => {
        priorityLocks += 1;
        let done = false;
        return () => {
          if (done) return;
          done = true;
          priorityLocks = Math.max(0, priorityLocks - 1);
        };
      },
      isBusy: () => priorityLocks > 0,
      ensureConnected: vi.fn().mockImplementation(async () => {
        await connectGate;
      }),
      mountDriveWithRclone,
      executePython,
      collectDeepTelemetry,
    };
    const kernels = {
      get: () => fakeKernel,
      getOrCreate: () => fakeKernel,
    } as unknown as HelperKernelManager;
    const proxy = {
      getResources: vi.fn().mockResolvedValue({
        ramUsedMb: 2048,
        ramTotalMb: 16384,
        diskUsedGb: 10,
        diskTotalGb: 100,
        gpuName: 'NVIDIA L4',
        gpuUtilizationPct: 0,
        gpuMemoryUsedMb: 0,
        gpuMemoryTotalMb: 24576,
      }),
    } as unknown as RuntimeProxyClient;

    const db = {
      getManagedRuntimeRow: () => undefined,
      updateRuntimeDriveMounted: vi.fn(),
    } as unknown as ColabDeckDb;
    const driveCredentials = {
      resolveForMount: vi.fn().mockResolvedValue({
        credentialId: 'drv-test',
        rcloneIni: '[colabdeck_drive]\ntype = drive\n',
        summary: {} as never,
      }),
      markCredentialError: vi.fn(),
    } as unknown as DriveCredentialManager;

    const adapter = new LiveColabAdapter({
      db,
      accounts: {} as never,
      v1: {} as never,
      v2: {} as never,
      proxy,
      kernels,
      driveCredentials,
    });
    adapter.setRuntimeAuthResolver(() => ({
      accountId: 'acc-1',
      endpoint: 'ep-1',
      baseUrl: 'http://127.0.0.1:9999',
      proxyToken: 'proxy-tok',
    }));

    const mountedPayloads: Array<{
      method?: string;
      durationMs?: number;
      timings?: { kernelMs?: number; prepMs?: number; mountMs?: number; totalMs: number };
    }> = [];

    const mountPromise = adapter.mountDrive('rt-busy-tele', {
      onAuthRequired: () => undefined,
      onMounted: (method, durationMs, timings) =>
        mountedPayloads.push({ method, durationMs, timings }),
      onCancelled: () => undefined,
      onError: () => undefined,
    });

    // Synchronously protected before ensureConnected() even resolves
    expect(fakeKernel.isBusy()).toBe(true);
    const snapDuringMount = await adapter.getTelemetry('rt-busy-tele', 'deep');
    expect(snapDuringMount.source).toBe('baseline');
    expect(collectDeepTelemetry).not.toHaveBeenCalled();

    resolveConnect();
    await expect(mountPromise).resolves.toBe('mounted');
    expect(fakeKernel.isBusy()).toBe(false);
    expect(mountedPayloads).toHaveLength(1);
    expect(mountedPayloads[0].method).toBe('rclone');
    expect(mountedPayloads[0].durationMs).toBeGreaterThanOrEqual(1);
    expect(mountedPayloads[0].timings).toMatchObject({
      prepMs: 12,
      mountMs: 6,
      rcloneSource: 'rclone_org',
      fuseMethod: 'symlink',
      attempts: 1,
    });
    expect(typeof mountedPayloads[0].timings?.kernelMs).toBe('number');

    const snapIdle = await adapter.getTelemetry('rt-busy-tele', 'deep');
    expect(snapIdle.source).toBe('deep');
    expect(collectDeepTelemetry).toHaveBeenCalledTimes(1);

    // Fallback/error path also releases the priority lock cleanly
    await expect(
      adapter.mountDrive('rt-busy-tele', {
        onAuthRequired: () => undefined,
        onMounted: () => undefined,
        onCancelled: () => undefined,
        onError: () => undefined,
      }),
    ).resolves.toBe('mounted');
    expect(fakeKernel.isBusy()).toBe(false);
  });

  it('RuntimeService.connectRuntime triggers onRuntimeReady before runtimes.updated without blocking on onRuntimeConnected', async () => {
    const dir = makeTempDir('colabdeck-runtime-order-');
    const config = loadConfig({ dataDir: dir, initialMockMode: false });
    const db = new ColabDeckDb(config);
    const bus = new EventBus();

    let runtimeService!: RuntimeService;
    try {
      db.upsertAccount({
        id: 'acct-order',
        email: 'order@gmail.com',
        name: 'Order User',
        scopes: ['profile', 'email'],
        tokens: { accessToken: 'tok', refreshToken: 'ref', expiryDate: Date.now() + 3600_000 },
        isActive: true,
      });
      const accounts = new AccountManager(db);
      let releaseSlowConnect!: () => void;
      const slowConnectPromise = new Promise<void>((res) => {
        releaseSlowConnect = res;
      });
      const fakeAdapter = {
        assignRuntime: vi.fn().mockResolvedValue({
          id: 'rt-order-1',
          name: 'runtimes/rt-order-1',
          endpoint: 'ep-order-1',
          variant: 'DEFAULT',
          accelerator: 'CPU',
          shape: 'SHAPE_STANDARD',
          baseUrl: 'http://127.0.0.1:9999',
          proxyToken: 'ptok-order',
          tokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
        }),
        onRuntimeConnected: vi.fn().mockImplementation(() => slowConnectPromise),
      };

      runtimeService = new RuntimeService({
        db,
        accounts,
        getAdapter: () => fakeAdapter as never,
        eventBus: bus,
        ledger: { startSession: vi.fn(), endSession: vi.fn() } as never,
        ccuPoller: { refreshAccountNow: vi.fn().mockResolvedValue(undefined) } as never,
      });
      runtimeService.setBackgroundEnabled(true);

      const order: string[] = [];
      bus.subscribe((ev) => {
        if (ev.type === 'runtimes.updated') {
          order.push('runtimes.updated');
        }
      });
      runtimeService.setLifecycleHooks({
        onRuntimeReady: (rt) => {
          order.push(`onRuntimeReady:${rt.id}`);
        },
      });

      const rt = await runtimeService.connectRuntime({
        accountId: 'acct-order',
        variant: 'DEFAULT',
        accelerator: 'CPU',
        fallbackAccelerators: [],
        highMem: false,
        retryOnUnavailable: false,
        retryIntervalSec: 10,
        maxRetryAttempts: 1,
      });

      expect(rt.id).toBe('rt-order-1');
      expect(fakeAdapter.onRuntimeConnected).toHaveBeenCalledTimes(1);
      expect(order).toEqual(['onRuntimeReady:rt-order-1', 'runtimes.updated']);

      releaseSlowConnect();
      await slowConnectPromise;
    } finally {
      runtimeService?.stop();
      db.close();
    }
  });
});

describe('Colab OAuth config resolution & token recovery', () => {
  it('loadConfig loads dataDir/.env without mutating process.env and honors process.env and overrides precedence', () => {
    const keys = [
      'COLAB_OAUTH_CLIENT_ID',
      'COLAB_OAUTH_CLIENT_SECRET',
      'DRIVE_OAUTH_CLIENT_ID',
      'DRIVE_OAUTH_CLIENT_SECRET',
    ] as const;
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    for (const k of keys) {
      delete process.env[k];
    }

    try {
      const dir = makeTempDir('colabdeck-datadir-env-');
      fs.writeFileSync(
        path.join(dir, '.env'),
        [
          '# User dataDir config',
          'COLAB_OAUTH_CLIENT_ID="datadir-colab-id"',
          'COLAB_OAUTH_CLIENT_SECRET=datadir-colab-sec',
          "DRIVE_OAUTH_CLIENT_ID='datadir-drive-id'",
          'DRIVE_OAUTH_CLIENT_SECRET=datadir-drive-sec',
        ].join('\n'),
        'utf8',
      );

      const cfgFromDataDir = loadConfig({ dataDir: dir });
      expect(cfgFromDataDir.envColabClientId).toBe('datadir-colab-id');
      expect(cfgFromDataDir.envColabClientSecret).toBe('datadir-colab-sec');
      expect(cfgFromDataDir.envDriveClientId).toBe('datadir-drive-id');
      expect(cfgFromDataDir.envDriveClientSecret).toBe('datadir-drive-sec');
      expect(process.env.COLAB_OAUTH_CLIENT_ID).toBeUndefined();
      expect(process.env.DRIVE_OAUTH_CLIENT_ID).toBeUndefined();

      process.env.COLAB_OAUTH_CLIENT_ID = 'env-colab-id';
      const cfgWithEnv = loadConfig({ dataDir: dir });
      expect(cfgWithEnv.envColabClientId).toBe('env-colab-id');
      expect(cfgWithEnv.envColabClientSecret).toBe('datadir-colab-sec');

      const cfgWithOverride = loadConfig({
        dataDir: dir,
        envColabClientId: 'override-colab-id',
      });
      expect(cfgWithOverride.envColabClientId).toBe('override-colab-id');
    } finally {
      for (const k of keys) {
        if (saved[k] === undefined) {
          delete process.env[k];
        } else {
          process.env[k] = saved[k];
        }
      }
    }
  });

  it('AccountManager records error when Colab OAuth config is missing and recovers active status once saved', async () => {
    const dir = makeTempDir('colabdeck-oauth-recover-');
    const config = loadConfig({
      dataDir: dir,
      initialMockMode: false,
      envColabClientId: '',
      envColabClientSecret: '',
    });
    const db = new ColabDeckDb(config);

    try {
      db.upsertAccount({
        id: 'acct-recover',
        email: 'recover@gmail.com',
        name: 'Recover User',
        scopes: ['profile', 'email', 'https://www.googleapis.com/auth/colaboratory'],
        tokens: {
          accessToken: 'stale-access',
          refreshToken: 'ref-tok',
          expiryDate: Date.now() - 60_000,
        },
        status: 'active',
        isActive: true,
      });

      let accountChanges = 0;
      const refreshTokensFn = vi.fn().mockResolvedValue({
        accessToken: 'fresh-access-token',
        refreshToken: 'ref-tok',
        expiryDate: Date.now() + 3600_000,
      });
      const mgr = new AccountManager(db, {
        refreshTokensFn,
        onAccountsChanged: () => {
          accountChanges += 1;
        },
      });

      await expect(mgr.getValidAccessToken('acct-recover')).rejects.toThrow(
        'Missing Colab OAuth client configuration for token refresh',
      );
      expect(refreshTokensFn).not.toHaveBeenCalled();
      expect(accountChanges).toBe(1);
      expect(db.getAccountRow('acct-recover')).toMatchObject({
        status: 'error',
        status_message: 'Missing Colab OAuth client configuration for token refresh',
      });

      db.updateSettings({
        colabOAuthClientId: 'new-cid',
        colabOAuthClientSecret: 'new-csec',
      });

      const freshToken = await mgr.getValidAccessToken('acct-recover');
      expect(freshToken).toBe('fresh-access-token');
      expect(refreshTokensFn).toHaveBeenCalledTimes(1);
      expect(refreshTokensFn).toHaveBeenCalledWith({
        clientId: 'new-cid',
        clientSecret: 'new-csec',
        refreshToken: 'ref-tok',
      });
      expect(accountChanges).toBe(2);
      expect(db.getAccountRow('acct-recover')).toMatchObject({
        status: 'active',
        status_message: null,
      });
    } finally {
      db.close();
    }
  });

  it('falls back to unified Colab OAuth client credentials when starting Drive OAuth', async () => {
    const dir = makeTempDir('colabdeck-drive-oauth-fallback-');
    const config = loadConfig({
      dataDir: dir,
      initialMockMode: false,
      envColabClientId: '',
      envColabClientSecret: '',
      envDriveClientId: '',
      envDriveClientSecret: '',
    });
    const db = new ColabDeckDb(config);
    const bus = new EventBus();
    const startOAuthFlowFn = vi.fn().mockImplementation(async () => ({
      state: 'drv-state-1',
      authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
      waitForCompletion: Promise.resolve({
        profile: { id: 'u1', email: 'unified@gmail.com', name: 'Unified User', avatarUrl: null },
        scopes: ['https://www.googleapis.com/auth/drive'],
        tokens: {
          accessToken: 'acc-tok',
          refreshToken: 'ref-tok',
          expiryDate: Date.now() + 3600_000,
          tokenType: 'Bearer',
        },
      }),
      cancel: () => undefined,
    }));

    try {
      db.updateSettings({
        colabOAuthClientId: 'unified-cid.apps.googleusercontent.com',
        colabOAuthClientSecret: 'unified-secret',
      });
      const mgr = new DriveCredentialManager(db, bus, { startOAuthFlowFn });
      const res = await mgr.startDriveOAuth({ accountId: null, label: 'Unified Drive', isDefault: true });
      expect(res.state).toBe('drv-state-1');
      expect(startOAuthFlowFn).toHaveBeenCalledWith(
        expect.objectContaining({
          clientId: 'unified-cid.apps.googleusercontent.com',
          clientSecret: 'unified-secret',
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
      const creds = mgr.listCredentials();
      expect(creds).toHaveLength(1);
      expect(creds[0].driveEmail).toBe('unified@gmail.com');
    } finally {
      db.close();
    }
  });

  it('includes cpuUtilPct in [0, 100] from MockColabAdapter.getTelemetry', async () => {
    const dir = makeTempDir('colabdeck-mock-cpu-');
    const config = loadConfig({ dataDir: dir, initialMockMode: true });
    const db = new ColabDeckDb(config);
    try {
      db.seedMockDataIfEmpty();
      const accounts = new AccountManager(db);
      const adapter = new MockColabAdapter({ db, accounts });
      const activeAccount = accounts.getActiveAccount()!;
      const rt = await adapter.assignRuntime(activeAccount.id, {
        variant: 'DEFAULT',
        accelerator: 'CPU',
        shape: 'SHAPE_STANDARD',
      });
      const snap = await adapter.getTelemetry(rt.id, 'baseline');
      expect(typeof snap.cpuUtilPct).toBe('number');
      expect(snap.cpuUtilPct!).toBeGreaterThanOrEqual(0);
      expect(snap.cpuUtilPct!).toBeLessThanOrEqual(100);
    } finally {
      db.close();
    }
  });
});
