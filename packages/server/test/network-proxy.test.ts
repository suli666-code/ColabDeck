import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import {
  HttpConnectProxyAgent,
  createProxiedFetch,
  parseWindowsProxyServer,
  resolveProxyUrlForTarget,
  shouldBypassProxy,
} from '../src/utils/network-proxy.js';

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

function closeWss(wss: WebSocketServer): Promise<void> {
  return new Promise((resolve) => wss.close(() => resolve()));
}

describe('network-proxy', () => {
  const serversToClose: http.Server[] = [];
  const wssToClose: WebSocketServer[] = [];

  afterEach(async () => {
    while (wssToClose.length > 0) {
      await closeWss(wssToClose.pop()!);
    }
    while (serversToClose.length > 0) {
      await closeServer(serversToClose.pop()!);
    }
  });

  it('parses Windows ProxyServer strings accurately', () => {
    expect(parseWindowsProxyServer('127.0.0.1:10090', 'https:')).toBe('http://127.0.0.1:10090/');
    expect(
      parseWindowsProxyServer(
        'http=127.0.0.1:10090;https=127.0.0.1:10091;socks=127.0.0.1:10092',
        'https:',
      ),
    ).toBe('http://127.0.0.1:10091/');
    expect(
      parseWindowsProxyServer(
        'http=127.0.0.1:10090;https=127.0.0.1:10091;socks=127.0.0.1:10092',
        'http:',
      ),
    ).toBe('http://127.0.0.1:10090/');
    expect(parseWindowsProxyServer('socks=127.0.0.1:10092', 'https:')).toBeNull();
    expect(parseWindowsProxyServer('', 'https:')).toBeNull();
  });

  it('evaluates bypass rules including loopback, CIDR, glob, suffix, <local>, and *', () => {
    expect(shouldBypassProxy('127.0.0.1', [])).toBe(true);
    expect(shouldBypassProxy('localhost', [])).toBe(true);
    expect(shouldBypassProxy('::1', [])).toBe(true);
    expect(shouldBypassProxy('127.5.6.7', [])).toBe(true);

    expect(shouldBypassProxy('100.90.99.59', ['100.64.0.0/10'])).toBe(true);
    expect(shouldBypassProxy('100.128.0.1', ['100.64.0.0/10'])).toBe(false);

    expect(shouldBypassProxy('foo.tail486592.ts.net', ['.ts.net'])).toBe(true);
    expect(shouldBypassProxy('ts.net', ['.ts.net'])).toBe(true);
    expect(shouldBypassProxy('notts.net', ['.ts.net'])).toBe(false);

    expect(shouldBypassProxy('10.198.225.19', ['10.*'])).toBe(true);
    expect(shouldBypassProxy('192.168.1.5', ['10.*'])).toBe(false);

    expect(shouldBypassProxy('intranet', ['<local>'])).toBe(true);
    expect(shouldBypassProxy('oauth2.googleapis.com', ['<local>'])).toBe(false);
    expect(shouldBypassProxy('oauth2.googleapis.com', ['*'])).toBe(true);
  });

  it('resolves proxy URL with env priority, loopback guard, and NO_PROXY', () => {
    expect(
      resolveProxyUrlForTarget('https://oauth2.googleapis.com/token', {
        env: {
          COLAB_DECK_PROXY: 'http://127.0.0.1:8001',
          HTTPS_PROXY: 'http://127.0.0.1:8002',
        },
        readWindowsRegistry: false,
      }),
    ).toBe('http://127.0.0.1:8001/');

    expect(
      resolveProxyUrlForTarget('https://oauth2.googleapis.com/token', {
        env: {
          HTTPS_PROXY: 'http://127.0.0.1:8002',
          HTTP_PROXY: 'http://127.0.0.1:8003',
        },
        readWindowsRegistry: false,
      }),
    ).toBe('http://127.0.0.1:8002/');

    expect(
      resolveProxyUrlForTarget('http://127.0.0.1:3773/api/health', {
        env: { HTTP_PROXY: 'http://127.0.0.1:8003' },
        readWindowsRegistry: false,
      }),
    ).toBeNull();

    expect(
      resolveProxyUrlForTarget('https://laptop.tail486592.ts.net/', {
        env: { HTTPS_PROXY: 'http://127.0.0.1:8002', NO_PROXY: '.ts.net,100.64.0.0/10' },
        readWindowsRegistry: false,
      }),
    ).toBeNull();

    expect(
      resolveProxyUrlForTarget('ftp://example.com/file', {
        env: { HTTPS_PROXY: 'http://127.0.0.1:8002' },
        readWindowsRegistry: false,
      }),
    ).toBeNull();
  });

  it('routes HTTP fetch requests through a forward proxy, enforces redirect:error, AbortSignal, and loopback bypass', async () => {
    const seenRequests: Array<{ method: string; url: string; body: string }> = [];

    const proxyServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        seenRequests.push({ method: req.method || '', url: req.url || '', body });

        if (req.url === 'http://proxy-test.example/redirect') {
          res.writeHead(302, { Location: 'http://proxy-test.example/final' });
          res.end();
          return;
        }
        if (req.url === 'http://proxy-test.example/slow') {
          setTimeout(() => {
            if (!res.writableEnded) {
              res.writeHead(200, { 'Content-Type': 'text/plain' });
              res.end('too late');
            }
          }, 1500);
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, method: req.method, url: req.url, body }));
      });
    });

    await new Promise<void>((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
    serversToClose.push(proxyServer);
    const proxyPort = (proxyServer.address() as AddressInfo).port;

    const baseFetch = vi.fn(async () => new Response('direct-ok', { status: 200 }));
    const proxiedFetch = createProxiedFetch(baseFetch as unknown as typeof fetch, {
      env: { HTTP_PROXY: `http://127.0.0.1:${proxyPort}` },
      readWindowsRegistry: false,
    });

    // GET via proxy
    const getRes = await proxiedFetch('http://proxy-test.example/hello');
    expect(getRes.status).toBe(200);
    expect(await getRes.json()).toEqual({
      ok: true,
      method: 'GET',
      url: 'http://proxy-test.example/hello',
      body: '',
    });

    // POST via proxy
    const postRes = await proxiedFetch('http://proxy-test.example/submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hello: 'world' }),
    });
    expect(postRes.status).toBe(200);
    expect(await postRes.json()).toEqual({
      ok: true,
      method: 'POST',
      url: 'http://proxy-test.example/submit',
      body: '{"hello":"world"}',
    });

    // redirect: 'error'
    await expect(
      proxiedFetch('http://proxy-test.example/redirect', { redirect: 'error' }),
    ).rejects.toThrow(/redirect/i);

    // AbortSignal
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    await expect(
      proxiedFetch('http://proxy-test.example/slow', { signal: controller.signal }),
    ).rejects.toThrow();

    // Loopback bypass delegates straight to baseFetch
    const localRes = await proxiedFetch('http://127.0.0.1:9999/local');
    expect(await localRes.text()).toBe('direct-ok');
    expect(baseFetch).toHaveBeenCalledTimes(1);
    expect(seenRequests.some((r) => r.url.includes('127.0.0.1:9999'))).toBe(false);
  });

  it('tunnels WebSocket traffic through HttpConnectProxyAgent using HTTP CONNECT', async () => {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    wssToClose.push(wss);
    await new Promise<void>((resolve) => wss.once('listening', resolve));
    const wssPort = (wss.address() as AddressInfo).port;

    wss.on('connection', (socket) => {
      socket.on('message', (msg) => {
        socket.send(`echo:${msg.toString()}`);
      });
    });

    let connectTargetSeen = '';
    const connectProxy = http.createServer();
    connectProxy.on('connect', (req, clientSocket, head) => {
      connectTargetSeen = req.url || '';
      const upstream = net.connect(wssPort, '127.0.0.1', () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head && head.length > 0) {
          upstream.write(head);
        }
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      upstream.on('error', () => clientSocket.destroy());
      clientSocket.on('error', () => upstream.destroy());
    });

    await new Promise<void>((resolve) => connectProxy.listen(0, '127.0.0.1', resolve));
    serversToClose.push(connectProxy);
    const proxyPort = (connectProxy.address() as AddressInfo).port;

    const agent = new HttpConnectProxyAgent(`http://127.0.0.1:${proxyPort}`, {
      secureTarget: false,
    });
    expect(agent.protocol).toBe('http:');
    expect(agent.defaultPort).toBe(80);
    const secureAgent = new HttpConnectProxyAgent(`http://127.0.0.1:${proxyPort}`, {
      secureTarget: true,
    });
    expect(secureAgent.protocol).toBe('https:');
    expect(secureAgent.defaultPort).toBe(443);

    // Verify secureTarget without explicit port sends CONNECT ...:443 (not :80)
    let secureConnectTarget = '';
    const mockConnectServer = http.createServer();
    mockConnectServer.on('connect', (req, clientSocket) => {
      secureConnectTarget = req.url || '';
      clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      clientSocket.end();
    });
    await new Promise<void>((resolve) => mockConnectServer.listen(0, '127.0.0.1', resolve));
    serversToClose.push(mockConnectServer);
    const mockProxyPort = (mockConnectServer.address() as AddressInfo).port;
    const defaultPortCheckAgent = new HttpConnectProxyAgent(`http://127.0.0.1:${mockProxyPort}`, {
      secureTarget: true,
    });
    await new Promise<void>((resolve) => {
      defaultPortCheckAgent.createConnection({ hostname: 'oauth2.googleapis.com' }, () => {
        resolve();
      });
    });
    expect(secureConnectTarget).toBe('oauth2.googleapis.com:443');

    const ws = new WebSocket(`ws://127.0.0.1:${wssPort}/channels`, { agent });

    const echoed = await new Promise<string>((resolve, reject) => {
      ws.once('error', reject);
      ws.once('open', () => ws.send('ping-via-connect'));
      ws.once('message', (data) => {
        resolve(data.toString());
        ws.close();
      });
    });

    expect(connectTargetSeen).toBe(`127.0.0.1:${wssPort}`);
    expect(echoed).toBe('echo:ping-via-connect');
  });
});
