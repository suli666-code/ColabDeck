import { execFileSync } from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { Readable, type Duplex } from 'node:stream';
import tls from 'node:tls';
import zlib from 'node:zlib';

export interface ProxyResolutionOptions {
  env?: NodeJS.ProcessEnv;
  readWindowsRegistry?: boolean;
}

interface WindowsProxySnapshot {
  proxyServer: string | null;
  proxyOverride: string | null;
  source: 'wininet' | 'hkcu-env';
}

const REGISTRY_CACHE_TTL_MS = 5_000;
const MAX_REDIRECTS = 10;
const MAX_CONNECT_HEADER_BYTES = 32 * 1024;
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const GLOBAL_FETCH_GUARD = Symbol.for('colab-deck.proxy-fetch-installed');

let registryCache: { fetchedAt: number; value: WindowsProxySnapshot | null } | null = null;

function isTestEnvironment(): boolean {
  return Boolean(process.env.VITEST) || process.env.NODE_ENV === 'test';
}

function normalizeHostname(raw: string): string {
  let host = raw.trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  return host;
}

function formatHostForConnect(raw: string): string {
  const host = normalizeHostname(raw);
  return host.includes(':') ? `[${host}]` : host;
}

function parseIpv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const octet = Number(part);
    if (octet < 0 || octet > 255) return null;
    value = ((value << 8) | octet) >>> 0;
  }
  return value;
}

function isLoopbackHost(hostname: string): boolean {
  const host = normalizeHostname(hostname);
  if (host === 'localhost' || host === '::1' || host === '0:0:0:0:0:0:0:1') {
    return true;
  }
  const v4 = parseIpv4ToInt(host);
  if (v4 !== null) {
    return (v4 >>> 24) === 127;
  }
  return false;
}

function matchCidrIpv4(hostname: string, rule: string): boolean {
  const slashIdx = rule.indexOf('/');
  if (slashIdx <= 0) return false;
  const baseIp = rule.slice(0, slashIdx).trim();
  const prefixRaw = rule.slice(slashIdx + 1).trim();
  if (!/^\d+$/.test(prefixRaw)) return false;
  const prefix = Number(prefixRaw);
  if (prefix < 0 || prefix > 32) return false;

  const targetInt = parseIpv4ToInt(hostname);
  const baseInt = parseIpv4ToInt(baseIp);
  if (targetInt === null || baseInt === null) return false;

  if (prefix === 0) return true;
  const mask = (0xffffffff << (32 - prefix)) >>> 0;
  return (targetInt & mask) === (baseInt & mask);
}

function matchGlob(hostname: string, pattern: string): boolean {
  const escaped = pattern
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`, 'i').test(hostname);
}

function splitBypassEntries(raw: string | null | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[,;]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function shouldBypassProxy(hostname: string, bypassList: string[]): boolean {
  const host = normalizeHostname(hostname);
  if (!host) return true;
  if (isLoopbackHost(host)) return true;

  for (const rawRule of bypassList) {
    const rule = rawRule.trim().toLowerCase();
    if (!rule) continue;
    if (rule === '*') return true;
    if (rule === '<local>') {
      if (!host.includes('.')) return true;
      continue;
    }
    if (rule.includes('/')) {
      if (matchCidrIpv4(host, rule)) return true;
      continue;
    }
    if (rule.includes('*')) {
      if (matchGlob(host, rule)) return true;
      continue;
    }
    const clean = normalizeHostname(rule.startsWith('.') ? rule.slice(1) : rule);
    if (!clean) continue;
    if (host === clean || host.endsWith(`.${clean}`)) {
      return true;
    }
  }
  return false;
}

function normalizeHttpProxyUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const candidate = trimmed.includes('://') ? trimmed : `http://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (!parsed.hostname) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function parseWindowsProxyServer(raw: string, targetProtocol: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const isSecureTarget = targetProtocol === 'https:' || targetProtocol === 'wss:';

  if (trimmed.includes('=')) {
    const map = new Map<string, string>();
    for (const part of trimmed.split(';')) {
      const entry = part.trim();
      const eqIdx = entry.indexOf('=');
      if (eqIdx <= 0) continue;
      const scheme = entry.slice(0, eqIdx).trim().toLowerCase();
      const value = entry.slice(eqIdx + 1).trim();
      if (value) {
        map.set(scheme, value);
      }
    }
    const preferredOrder = isSecureTarget ? ['https', 'http'] : ['http', 'https'];
    for (const key of preferredOrder) {
      const found = map.get(key);
      if (found) {
        const normalized = normalizeHttpProxyUrl(found);
        if (normalized) return normalized;
      }
    }
    return null;
  }

  return normalizeHttpProxyUrl(trimmed);
}

function parseRegValues(output: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*([^\s]+)\s+REG_[A-Z_]+\s+(.*)$/i.exec(line);
    if (!match) continue;
    map.set(match[1].toLowerCase(), match[2].trim());
  }
  return map;
}

function queryRegKey(key: string): Map<string, string> | null {
  try {
    const output = execFileSync('reg.exe', ['query', key], {
      encoding: 'utf8',
      timeout: 1500,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return parseRegValues(output);
  } catch {
    return null;
  }
}

function readWindowsProxySnapshot(targetProtocol: string): WindowsProxySnapshot | null {
  if (process.platform !== 'win32') return null;

  const now = Date.now();
  if (registryCache && now - registryCache.fetchedAt < REGISTRY_CACHE_TTL_MS) {
    return registryCache.value;
  }

  let value: WindowsProxySnapshot | null = null;

  const winInet = queryRegKey(
    'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
  );
  if (winInet) {
    const enableRaw = (winInet.get('proxyenable') || '').toLowerCase();
    const enabled = enableRaw === '0x1' || enableRaw === '1';
    const proxyServer = winInet.get('proxyserver') || '';
    if (enabled && proxyServer) {
      value = {
        proxyServer,
        proxyOverride: winInet.get('proxyoverride') || null,
        source: 'wininet',
      };
    }
  }

  if (!value) {
    const userEnv = queryRegKey('HKCU\\Environment');
    if (userEnv) {
      const isSecure = targetProtocol === 'https:' || targetProtocol === 'wss:';
      const candidates = isSecure
        ? ['colab_deck_proxy', 'https_proxy', 'http_proxy', 'all_proxy']
        : ['colab_deck_proxy', 'http_proxy', 'https_proxy', 'all_proxy'];
      for (const name of candidates) {
        const rawVal = userEnv.get(name);
        if (rawVal) {
          value = {
            proxyServer: rawVal,
            proxyOverride: userEnv.get('no_proxy') || null,
            source: 'hkcu-env',
          };
          break;
        }
      }
    }
  }

  registryCache = { fetchedAt: now, value };
  return value;
}

function pickEnvProxy(env: NodeJS.ProcessEnv, targetProtocol: string): string | null {
  const isSecure = targetProtocol === 'https:' || targetProtocol === 'wss:';
  const keys = isSecure
    ? ['COLAB_DECK_PROXY', 'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']
    : ['COLAB_DECK_PROXY', 'HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy'];
  for (const key of keys) {
    const raw = env[key];
    if (raw && raw.trim()) {
      const normalized = normalizeHttpProxyUrl(raw);
      if (normalized) return normalized;
    }
  }
  return null;
}

export function resolveProxyUrlForTarget(
  targetUrl: string,
  options: ProxyResolutionOptions = {},
): string | null {
  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return null;
  }

  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== 'http:' && protocol !== 'https:' && protocol !== 'ws:' && protocol !== 'wss:') {
    return null;
  }

  if (isLoopbackHost(parsed.hostname)) {
    return null;
  }

  const env = options.env ?? process.env;
  const envProxy = pickEnvProxy(env, protocol);
  if (envProxy) {
    const envBypass = splitBypassEntries(env.NO_PROXY ?? env.no_proxy);
    if (shouldBypassProxy(parsed.hostname, envBypass)) {
      return null;
    }
    return envProxy;
  }

  const allowRegistry =
    options.readWindowsRegistry ?? (process.platform === 'win32' && !isTestEnvironment());
  if (!allowRegistry) {
    return null;
  }

  const snapshot = readWindowsProxySnapshot(protocol);
  if (!snapshot?.proxyServer) {
    return null;
  }

  const regBypass = splitBypassEntries(snapshot.proxyOverride);
  if (shouldBypassProxy(parsed.hostname, regBypass)) {
    return null;
  }

  return parseWindowsProxyServer(snapshot.proxyServer, protocol);
}

function buildProxyAuthHeader(proxy: URL): string | undefined {
  if (!proxy.username && !proxy.password) return undefined;
  const user = decodeURIComponent(proxy.username);
  const pass = decodeURIComponent(proxy.password);
  return `Basic ${Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')}`;
}

export interface HttpConnectProxyAgentOptions {
  secureTarget?: boolean;
  timeoutMs?: number;
}

export class HttpConnectProxyAgent extends http.Agent {
  readonly protocol: string;
  readonly defaultPort: number;
  private readonly proxyUrl: URL;
  private readonly secureTarget: boolean;
  private readonly timeoutMs: number;

  constructor(proxyUrl: string, options: HttpConnectProxyAgentOptions = {}) {
    super({ keepAlive: false });
    const parsed = new URL(proxyUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`Unsupported proxy protocol: ${parsed.protocol}`);
    }
    this.proxyUrl = parsed;
    this.secureTarget = options.secureTarget ?? false;
    this.protocol = this.secureTarget ? 'https:' : 'http:';
    this.defaultPort = this.secureTarget ? 443 : 80;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  }

  override createConnection(
    options: http.ClientRequestArgs,
    callback?: (err: Error | null, stream: Duplex) => void,
  ): Duplex | null | undefined {
    const tlsOpts = options as http.ClientRequestArgs & tls.ConnectionOptions;
    const rawHost = String(options.hostname || options.host || '');
    const targetPort = Number(options.port || this.defaultPort);
    const connectTarget = `${formatHostForConnect(rawHost)}:${targetPort}`;

    const proxyPort = Number(this.proxyUrl.port || (this.proxyUrl.protocol === 'https:' ? 443 : 80));
    const proxyHost = normalizeHostname(this.proxyUrl.hostname);

    const socket =
      this.proxyUrl.protocol === 'https:'
        ? tls.connect({
            host: proxyHost,
            port: proxyPort,
            servername: net.isIP(proxyHost) ? undefined : proxyHost,
          })
        : net.connect({
            host: proxyHost,
            port: proxyPort,
          });

    let settled = false;
    let buffer = Buffer.alloc(0);

    const cleanup = () => {
      socket.removeListener('data', onData);
      socket.removeListener('error', onError);
      socket.removeListener('close', onClose);
      socket.removeListener('timeout', onTimeout);
      socket.setTimeout(0);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      callback?.(err, socket);
    };

    const onError = (err: Error) => fail(err);
    const onClose = () => fail(new Error(`Proxy tunnel closed before CONNECT to ${connectTarget} completed`));
    const onTimeout = () => fail(new Error(`Proxy CONNECT to ${connectTarget} timed out`));

    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      const headerEnd = buffer.indexOf('\r\n\r\n');
      if (headerEnd === -1) {
        if (buffer.length > MAX_CONNECT_HEADER_BYTES) {
          fail(new Error('Proxy CONNECT response headers exceeded size limit'));
        }
        return;
      }

      const headerText = buffer.slice(0, headerEnd).toString('latin1');
      const remainder = buffer.slice(headerEnd + 4);
      const statusLine = headerText.split('\r\n', 1)[0] || '';
      if (!/^HTTP\/1\.[01]\s+200\b/i.test(statusLine)) {
        fail(new Error(`Proxy CONNECT to ${connectTarget} failed: ${statusLine || 'invalid response'}`));
        return;
      }

      settled = true;
      cleanup();

      if (remainder.length > 0) {
        socket.unshift(remainder);
      }

      if (!this.secureTarget) {
        callback?.(null, socket);
        return;
      }

      const unbracketedHost = normalizeHostname(rawHost);
      const servername =
        tlsOpts.servername || (net.isIP(unbracketedHost) ? undefined : unbracketedHost);
      const tlsSocket = tls.connect({
        socket,
        servername,
        rejectUnauthorized: tlsOpts.rejectUnauthorized ?? true,
      });
      callback?.(null, tlsSocket);
    };

    socket.setTimeout(this.timeoutMs, onTimeout);
    socket.on('error', onError);
    socket.on('close', onClose);
    socket.on('data', onData);

    const authHeader = buildProxyAuthHeader(this.proxyUrl);
    const lines = [
      `CONNECT ${connectTarget} HTTP/1.1`,
      `Host: ${connectTarget}`,
      'Proxy-Connection: Keep-Alive',
    ];
    if (authHeader) {
      lines.push(`Proxy-Authorization: ${authHeader}`);
    }
    lines.push('', '');

    socket.once(this.proxyUrl.protocol === 'https:' ? 'secureConnect' : 'connect', () => {
      if (!settled) {
        socket.write(lines.join('\r\n'));
      }
    });

    return undefined;
  }
}

export function getProxyAgentForUrl(
  targetUrl: string,
  options: ProxyResolutionOptions = {},
): http.Agent | undefined {
  const proxyUrl = resolveProxyUrlForTarget(targetUrl, options);
  if (!proxyUrl) return undefined;

  const parsed = new URL(targetUrl);
  const secureTarget = parsed.protocol === 'https:' || parsed.protocol === 'wss:';
  return new HttpConnectProxyAgent(proxyUrl, { secureTarget });
}

function makeAbortError(signal?: AbortSignal | null): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === 'string' && reason ? reason : 'The operation was aborted.');
  err.name = 'AbortError';
  return err;
}

async function serializeBody(body: BodyInit | null | undefined): Promise<{
  buffer: Buffer | undefined;
  defaultContentType?: string;
}> {
  if (body === null || body === undefined) {
    return { buffer: undefined };
  }
  if (typeof body === 'string') {
    return { buffer: Buffer.from(body, 'utf8'), defaultContentType: 'text/plain;charset=UTF-8' };
  }
  if (Buffer.isBuffer(body)) {
    return { buffer: body };
  }
  if (body instanceof ArrayBuffer) {
    return { buffer: Buffer.from(body) };
  }
  if (ArrayBuffer.isView(body)) {
    return { buffer: Buffer.from(body.buffer, body.byteOffset, body.byteLength) };
  }
  if (body instanceof URLSearchParams) {
    return {
      buffer: Buffer.from(body.toString(), 'utf8'),
      defaultContentType: 'application/x-www-form-urlencoded;charset=UTF-8',
    };
  }
  if (typeof Blob !== 'undefined' && body instanceof Blob) {
    const ab = await body.arrayBuffer();
    return { buffer: Buffer.from(ab), defaultContentType: body.type || undefined };
  }
  throw new TypeError('Unsupported request body type for proxied fetch');
}

function decompressResponseStream(
  res: http.IncomingMessage,
): { stream: Readable; strippedEncoding: boolean } {
  const encodingHeader = String(res.headers['content-encoding'] || '').trim().toLowerCase();
  if (encodingHeader === 'gzip' || encodingHeader === 'x-gzip') {
    return { stream: res.pipe(zlib.createGunzip()), strippedEncoding: true };
  }
  if (encodingHeader === 'deflate') {
    return { stream: res.pipe(zlib.createInflate()), strippedEncoding: true };
  }
  if (encodingHeader === 'br') {
    return { stream: res.pipe(zlib.createBrotliDecompress()), strippedEncoding: true };
  }
  return { stream: res, strippedEncoding: false };
}

function performSingleProxiedRequest(params: {
  url: URL;
  proxyUrl: string;
  method: string;
  headers: Headers;
  bodyBuffer?: Buffer;
  signal?: AbortSignal | null;
}): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    const { url, proxyUrl, method, headers, bodyBuffer, signal } = params;
    if (signal?.aborted) {
      reject(makeAbortError(signal));
      return;
    }

    const outHeaders: Record<string, string> = {};
    headers.forEach((value, key) => {
      outHeaders[key] = value;
    });
    if (bodyBuffer !== undefined && !headers.has('content-length')) {
      outHeaders['content-length'] = String(bodyBuffer.byteLength);
    }

    const isSecureTarget = url.protocol === 'https:';
    const proxy = new URL(proxyUrl);
    let req: http.ClientRequest;

    if (isSecureTarget) {
      const agent = new HttpConnectProxyAgent(proxyUrl, { secureTarget: true });
      req = https.request(
        {
          protocol: 'https:',
          hostname: normalizeHostname(url.hostname),
          port: Number(url.port || 443),
          path: `${url.pathname}${url.search}`,
          method,
          headers: outHeaders,
          agent,
        },
        (res) => {
          cleanupAbort();
          resolve(res);
        },
      );
    } else {
      const proxyAuth = buildProxyAuthHeader(proxy);
      outHeaders.host = url.host;
      if (proxyAuth) {
        outHeaders['proxy-authorization'] = proxyAuth;
      }
      const transport = proxy.protocol === 'https:' ? https : http;
      req = transport.request(
        {
          protocol: proxy.protocol,
          hostname: normalizeHostname(proxy.hostname),
          port: Number(proxy.port || (proxy.protocol === 'https:' ? 443 : 80)),
          path: url.toString(),
          method,
          headers: outHeaders,
        },
        (res) => {
          cleanupAbort();
          resolve(res);
        },
      );
    }

    const onAbort = () => {
      req.destroy(makeAbortError(signal));
    };

    const cleanupAbort = () => {
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    req.on('error', (err) => {
      cleanupAbort();
      reject(err);
    });

    if (bodyBuffer !== undefined) {
      req.write(bodyBuffer);
    }
    req.end();
  });
}

function toWebResponse(
  res: http.IncomingMessage,
  method: string,
  responseUrl: string,
  signal?: AbortSignal | null,
): Response {
  const status = res.statusCode ?? 500;
  const { stream, strippedEncoding } = decompressResponseStream(res);
  const resHeaders = new Headers();

  for (const [key, value] of Object.entries(res.headers)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (strippedEncoding && (lower === 'content-encoding' || lower === 'content-length')) {
      continue;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        resHeaders.append(key, item);
      }
    } else {
      resHeaders.set(key, value);
    }
  }

  const nullBodyStatus = status === 101 || status === 204 || status === 205 || status === 304;
  let webBody: BodyInit | null = null;
  if (nullBodyStatus || method === 'HEAD') {
    stream.resume();
    res.resume();
  } else {
    if (signal) {
      const onAbort = () => {
        stream.destroy(makeAbortError(signal));
        res.destroy(makeAbortError(signal));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      stream.once('close', () => signal.removeEventListener('abort', onAbort));
      stream.once('end', () => signal.removeEventListener('abort', onAbort));
    }
    webBody = Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>;
  }

  const response = new Response(webBody, {
    status,
    statusText: res.statusMessage || '',
    headers: resHeaders,
  });
  try {
    Object.defineProperty(response, 'url', { value: responseUrl });
  } catch {
    // Ignore if runtime marks url non-configurable
  }
  return response;
}

export function createProxiedFetch(
  baseFetch: typeof fetch,
  options: ProxyResolutionOptions = {},
): typeof fetch {
  return async function proxiedFetch(
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> {
    const isRequest = typeof Request !== 'undefined' && input instanceof Request;
    const initialUrl = isRequest
      ? input.url
      : input instanceof URL
        ? input.toString()
        : String(input);

    const initialProxy = resolveProxyUrlForTarget(initialUrl, options);
    if (!initialProxy) {
      return baseFetch(input, init);
    }

    let currentUrl = new URL(initialUrl);
    let currentMethod = (init?.method ?? (isRequest ? input.method : 'GET')).toUpperCase();
    const currentHeaders = new Headers(isRequest ? input.headers : undefined);
    if (init?.headers) {
      new Headers(init.headers).forEach((val, key) => {
        currentHeaders.set(key, val);
      });
    }
    const redirectMode: RequestRedirect = init?.redirect ?? (isRequest ? input.redirect : 'follow');
    const signal = init?.signal ?? (isRequest ? input.signal : undefined);

    let bodyBuffer: Buffer | undefined;
    if (init?.body !== undefined) {
      const serialized = await serializeBody(init.body);
      bodyBuffer = serialized.buffer;
      if (serialized.defaultContentType && !currentHeaders.has('content-type')) {
        currentHeaders.set('content-type', serialized.defaultContentType);
      }
    } else if (isRequest && input.body !== null && currentMethod !== 'GET' && currentMethod !== 'HEAD') {
      const ab = await input.clone().arrayBuffer();
      bodyBuffer = Buffer.from(ab);
    }

    for (let redirectCount = 0; redirectCount <= MAX_REDIRECTS; redirectCount++) {
      const proxyUrl = resolveProxyUrlForTarget(currentUrl.toString(), options);
      if (!proxyUrl) {
        const forwardHeaders = new Headers(currentHeaders);
        forwardHeaders.delete('host');
        forwardHeaders.delete('proxy-authorization');
        return baseFetch(currentUrl.toString(), {
          method: currentMethod,
          headers: forwardHeaders,
          body: currentMethod === 'GET' || currentMethod === 'HEAD' ? undefined : (bodyBuffer ? new Uint8Array(bodyBuffer) : undefined),
          redirect: redirectMode,
          signal: signal ?? undefined,
        });
      }

      const res = await performSingleProxiedRequest({
        url: currentUrl,
        proxyUrl,
        method: currentMethod,
        headers: currentHeaders,
        bodyBuffer,
        signal,
      });

      const status = res.statusCode ?? 500;
      const location = res.headers.location;
      const isRedirect =
        status === 301 || status === 302 || status === 303 || status === 307 || status === 308;

      if (!isRedirect || !location || redirectMode === 'manual') {
        return toWebResponse(res, currentMethod, currentUrl.toString(), signal);
      }

      res.resume();

      if (redirectMode === 'error') {
        throw new TypeError(`Unexpected redirect (${status}) to ${location}`);
      }

      if (redirectCount >= MAX_REDIRECTS) {
        throw new TypeError(`Too many redirects (${MAX_REDIRECTS})`);
      }

      const nextUrl = new URL(location, currentUrl);
      if (nextUrl.origin !== currentUrl.origin) {
        currentHeaders.delete('authorization');
        currentHeaders.delete('cookie');
      }

      if (
        status === 303 ||
        ((status === 301 || status === 302) && currentMethod === 'POST')
      ) {
        currentMethod = 'GET';
        bodyBuffer = undefined;
        currentHeaders.delete('content-length');
        currentHeaders.delete('content-type');
        currentHeaders.delete('content-encoding');
      }

      currentUrl = nextUrl;
    }

    throw new TypeError(`Too many redirects (${MAX_REDIRECTS})`);
  };
}

export function installGlobalProxyFetch(): void {
  if (process.env.VITEST) return;
  const g = globalThis as Record<symbol, boolean | undefined>;
  if (g[GLOBAL_FETCH_GUARD]) return;
  g[GLOBAL_FETCH_GUARD] = true;
  globalThis.fetch = createProxiedFetch(globalThis.fetch.bind(globalThis));
}
