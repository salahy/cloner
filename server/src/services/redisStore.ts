import net from 'node:net';
import tls from 'node:tls';

export type RespValue = string | number | null | RespValue[];

interface RespErrorMarker {
  __respError: true;
  message: string;
}

type InternalRespValue = RespValue | RespErrorMarker;

export interface RedisStoreOptions {
  connectTimeoutMs?: number;
  commandTimeoutMs?: number;
  retryCooldownMs?: number;
}

export interface RedisStoreHealth {
  configured: boolean;
  status: 'disabled' | 'connected' | 'connecting' | 'degraded';
  endpoint?: string;
  tls: boolean;
  lastError?: string;
  lastConnectedAt?: string;
  fallbackCount: number;
}

interface ParsedRedisUrl {
  host: string;
  port: number;
  username?: string;
  password?: string;
  db: number;
  tls: boolean;
  sanitizedEndpoint: string;
}

interface PendingCommand {
  resolve: (value: RespValue) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

const MAX_RESP_BUFFER_BYTES = 16 * 1024 * 1024;
const MAX_RESP_BULK_BYTES = 8 * 1024 * 1024;
const DEFAULT_CONNECT_TIMEOUT_MS = 1_500;
const DEFAULT_COMMAND_TIMEOUT_MS = 1_000;
const DEFAULT_RETRY_COOLDOWN_MS = 5_000;
const WARN_THROTTLE_MS = 10_000;

function isRespErrorMarker(val: InternalRespValue): val is RespErrorMarker {
  return typeof val === 'object' && val !== null && !Array.isArray(val) && '__respError' in val;
}

export function parseRedisUrl(rawUrl: string): ParsedRedisUrl {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('Invalid REDIS_URL format. Expected redis:// or rediss:// URL.');
  }

  if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') {
    throw new Error(
      `Unsupported Redis protocol "${parsed.protocol}". Expected redis: or rediss:.`
    );
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, '').trim();
  if (!host) {
    throw new Error('REDIS_URL is missing a hostname.');
  }

  const port = parsed.port ? Number(parsed.port) : 6379;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid Redis port "${parsed.port}".`);
  }

  let db = 0;
  const pathSegment = parsed.pathname.replace(/^\/+/, '').trim();
  if (pathSegment.length > 0) {
    const parsedDb = Number(pathSegment);
    if (!Number.isInteger(parsedDb) || parsedDb < 0 || parsedDb > 15) {
      throw new Error(`Invalid Redis DB index "${pathSegment}". Expected integer 0-15.`);
    }
    db = parsedDb;
  }

  const username = parsed.username ? decodeURIComponent(parsed.username) : undefined;
  const password = parsed.password ? decodeURIComponent(parsed.password) : undefined;
  const useTls = parsed.protocol === 'rediss:';

  return {
    host,
    port,
    username,
    password,
    db,
    tls: useTls,
    sanitizedEndpoint: `${useTls ? 'rediss' : 'redis'}://${host}:${port}/${db}`,
  };
}

/**
 * Encodes a Redis command array into RESP2 multibulk wire format.
 */
export function encodeRespCommand(args: string[]): Buffer {
  const chunks: Buffer[] = [Buffer.from(`*${args.length}\r\n`, 'utf8')];
  for (const arg of args) {
    const argBuf = Buffer.from(arg, 'utf8');
    chunks.push(Buffer.from(`$${argBuf.length}\r\n`, 'utf8'), argBuf, Buffer.from('\r\n', 'utf8'));
  }
  return Buffer.concat(chunks);
}

function findCrlf(buf: Buffer, start: number): number {
  for (let i = start; i < buf.length - 1; i++) {
    if (buf[i] === 0x0d && buf[i + 1] === 0x0a) {
      return i;
    }
  }
  return -1;
}

/**
 * Parses a single RESP2 reply frame starting at `offset`.
 * Returns `null` if more bytes are needed from the TCP stream.
 */
export function tryParseRespFrame(
  buf: Buffer,
  offset = 0
): { value: InternalRespValue; nextOffset: number } | null {
  if (offset >= buf.length) return null;

  const prefix = buf[offset];
  const lineEnd = findCrlf(buf, offset + 1);
  if (lineEnd === -1) return null;

  const headerLine = buf.subarray(offset + 1, lineEnd).toString('utf8');
  const afterLine = lineEnd + 2;

  switch (prefix) {
    case 0x2b: // '+' Simple String
      return { value: headerLine, nextOffset: afterLine };

    case 0x2d: // '-' Error
      return {
        value: { __respError: true, message: headerLine },
        nextOffset: afterLine,
      };

    case 0x3a: {
      // ':' Integer
      const num = Number(headerLine);
      if (!Number.isFinite(num)) {
        throw new Error(`Malformed RESP2 integer: "${headerLine}"`);
      }
      return { value: num, nextOffset: afterLine };
    }

    case 0x24: {
      // '$' Bulk String
      const len = Number(headerLine);
      if (!Number.isInteger(len) || len < -1 || len > MAX_RESP_BULK_BYTES) {
        throw new Error(`Malformed or oversized RESP2 bulk length: "${headerLine}"`);
      }
      if (len === -1) {
        return { value: null, nextOffset: afterLine };
      }
      const dataEnd = afterLine + len;
      if (dataEnd + 2 > buf.length) return null;
      if (buf[dataEnd] !== 0x0d || buf[dataEnd + 1] !== 0x0a) {
        throw new Error('Malformed RESP2 bulk string terminator.');
      }
      return {
        value: buf.subarray(afterLine, dataEnd).toString('utf8'),
        nextOffset: dataEnd + 2,
      };
    }

    case 0x2a: {
      // '*' Array
      const count = Number(headerLine);
      if (!Number.isInteger(count) || count < -1 || count > 10_000) {
        throw new Error(`Malformed or oversized RESP2 array length: "${headerLine}"`);
      }
      if (count === -1) {
        return { value: null, nextOffset: afterLine };
      }
      const items: RespValue[] = [];
      let cursor = afterLine;
      for (let i = 0; i < count; i++) {
        const parsedItem = tryParseRespFrame(buf, cursor);
        if (!parsedItem) return null;
        if (isRespErrorMarker(parsedItem.value)) {
          items.push(parsedItem.value.message);
        } else {
          items.push(parsedItem.value);
        }
        cursor = parsedItem.nextOffset;
      }
      return { value: items, nextOffset: cursor };
    }

    default:
      throw new Error(`Unexpected RESP2 type prefix byte: 0x${prefix.toString(16)}`);
  }
}

/**
 * Zero-dependency minimal RESP2 Redis client over node:net / node:tls with
 * AUTH/SELECT support, strict connect & command timeouts, reconnect cooldown,
 * and structured degraded-mode fallback tracking.
 */
export class RedisStore {
  public readonly rawUrl: string;
  private readonly parsed: ParsedRedisUrl;
  private readonly connectTimeoutMs: number;
  private readonly commandTimeoutMs: number;
  private readonly retryCooldownMs: number;

  private socket: net.Socket | tls.TLSSocket | null = null;
  private connected = false;
  private connectingPromise: Promise<void> | null = null;
  private recvBuffer: Buffer = Buffer.alloc(0);
  private pendingQueue: PendingCommand[] = [];
  private status: 'connecting' | 'connected' | 'degraded' = 'connecting';
  private lastError?: string;
  private lastConnectedAt?: string;
  private nextRetryAtMs = 0;
  private fallbackCount = 0;
  private lastWarnLoggedAtMs = 0;
  private closed = false;

  constructor(url: string, options: RedisStoreOptions = {}) {
    this.rawUrl = url.trim();
    this.parsed = parseRedisUrl(this.rawUrl);
    this.connectTimeoutMs = Math.max(100, options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS);
    this.commandTimeoutMs = Math.max(100, options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS);
    this.retryCooldownMs = Math.max(100, options.retryCooldownMs ?? DEFAULT_RETRY_COOLDOWN_MS);
  }

  public getHealth(): RedisStoreHealth {
    return {
      configured: true,
      status: this.status,
      endpoint: this.parsed.sanitizedEndpoint,
      tls: this.parsed.tls,
      lastError: this.lastError,
      lastConnectedAt: this.lastConnectedAt,
      fallbackCount: this.fallbackCount,
    };
  }

  public recordFallback(operation: string, err: unknown): void {
    const msg = err instanceof Error ? err.message : String(err);
    this.fallbackCount += 1;
    this.lastError = msg;
    this.status = 'degraded';

    const now = Date.now();
    if (now - this.lastWarnLoggedAtMs >= WARN_THROTTLE_MS) {
      this.lastWarnLoggedAtMs = now;
      console.warn(
        JSON.stringify({
          level: 'warn',
          type: 'redis_store_fallback',
          ts: new Date(now).toISOString(),
          endpoint: this.parsed.sanitizedEndpoint,
          operation,
          reason: msg,
          fallbackCount: this.fallbackCount,
        })
      );
    }
  }

  private tearDownSocket(reason: Error, scheduleCooldown = true): void {
    const sock = this.socket;
    this.socket = null;
    this.connected = false;
    this.recvBuffer = Buffer.alloc(0);

    if (sock) {
      sock.removeAllListeners();
      try {
        sock.destroy();
      } catch {
        // ignore socket destroy errors
      }
    }

    if (!this.closed) {
      this.status = 'degraded';
      this.lastError = reason.message;
      if (scheduleCooldown) {
        this.nextRetryAtMs = Date.now() + this.retryCooldownMs;
      }
    }

    const queued = this.pendingQueue.splice(0, this.pendingQueue.length);
    for (const item of queued) {
      clearTimeout(item.timer);
      item.reject(reason);
    }
  }

  private handleData(chunk: Buffer): void {
    this.recvBuffer =
      this.recvBuffer.length === 0 ? chunk : Buffer.concat([this.recvBuffer, chunk]);

    if (this.recvBuffer.length > MAX_RESP_BUFFER_BYTES) {
      this.tearDownSocket(new Error('Redis response buffer exceeded maximum size.'));
      return;
    }

    try {
      let offset = 0;
      while (offset < this.recvBuffer.length) {
        const frame = tryParseRespFrame(this.recvBuffer, offset);
        if (!frame) break;
        offset = frame.nextOffset;

        const nextPending = this.pendingQueue.shift();
        if (!nextPending) {
          continue;
        }
        clearTimeout(nextPending.timer);
        if (isRespErrorMarker(frame.value)) {
          nextPending.reject(new Error(`Redis error: ${frame.value.message}`));
        } else {
          nextPending.resolve(frame.value);
        }
      }

      if (offset > 0) {
        this.recvBuffer =
          offset >= this.recvBuffer.length
            ? Buffer.alloc(0)
            : Buffer.from(this.recvBuffer.subarray(offset));
      }

      if (this.pendingQueue.length === 0 && this.socket) {
        this.socket.unref();
      }
    } catch (err) {
      this.tearDownSocket(
        err instanceof Error ? err : new Error(`Redis protocol parse failure: ${String(err)}`)
      );
    }
  }

  private sendRawCommand(socket: net.Socket | tls.TLSSocket, args: string[]): Promise<RespValue> {
    return new Promise<RespValue>((resolve, reject) => {
      if (socket.destroyed) {
        reject(new Error('Redis socket is closed.'));
        return;
      }

      socket.ref();
      const timer = setTimeout(() => {
        const err = new Error(
          `Redis command "${args[0] ?? ''}" timed out after ${this.commandTimeoutMs}ms.`
        );
        this.tearDownSocket(err);
      }, this.commandTimeoutMs);
      timer.unref();

      this.pendingQueue.push({ resolve, reject, timer });

      try {
        socket.write(encodeRespCommand(args));
      } catch (err) {
        const writeErr = err instanceof Error ? err : new Error(String(err));
        this.tearDownSocket(writeErr);
      }
    });
  }

  private async ensureConnected(): Promise<net.Socket | tls.TLSSocket> {
    if (this.closed) {
      throw new Error('RedisStore has been disconnected.');
    }
    if (this.connected && this.socket && !this.socket.destroyed) {
      return this.socket;
    }
    if (this.connectingPromise) {
      await this.connectingPromise;
      if (this.connected && this.socket && !this.socket.destroyed) {
        return this.socket;
      }
      throw new Error(this.lastError ?? 'Redis connection unavailable.');
    }

    const now = Date.now();
    if (now < this.nextRetryAtMs) {
      throw new Error(this.lastError ?? 'Redis store temporarily degraded (reconnect cooldown).');
    }

    this.status = 'connecting';
    this.connectingPromise = this.openConnection();
    try {
      await this.connectingPromise;
      if (!this.socket || !this.connected || this.socket.destroyed) {
        throw new Error(this.lastError ?? 'Redis connection failed.');
      }
      return this.socket;
    } finally {
      this.connectingPromise = null;
    }
  }

  private async openConnection(): Promise<void> {
    const socket = await new Promise<net.Socket | tls.TLSSocket>((resolve, reject) => {
      let settled = false;
      const isIp = net.isIP(this.parsed.host) !== 0;

      const sock: net.Socket | tls.TLSSocket = this.parsed.tls
        ? tls.connect({
            host: this.parsed.host,
            port: this.parsed.port,
            servername: isIp ? undefined : this.parsed.host,
            rejectUnauthorized: process.env.ECHOFORM_REDIS_TLS_INSECURE !== 'true',
          })
        : net.createConnection({
            host: this.parsed.host,
            port: this.parsed.port,
          });

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        sock.removeAllListeners();
        sock.destroy();
        reject(
          new Error(
            `Redis connection to ${this.parsed.sanitizedEndpoint} timed out after ${this.connectTimeoutMs}ms.`
          )
        );
      }, this.connectTimeoutMs);
      timer.unref();

      const onConnect = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        sock.removeListener('error', onError);
        sock.setNoDelay(true);
        resolve(sock);
      };

      const onError = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        sock.removeAllListeners();
        sock.destroy();
        reject(err);
      };

      sock.once(this.parsed.tls ? 'secureConnect' : 'connect', onConnect);
      sock.once('error', onError);
    }).catch((err: unknown) => {
      const e = err instanceof Error ? err : new Error(String(err));
      this.status = 'degraded';
      this.lastError = e.message;
      this.nextRetryAtMs = Date.now() + this.retryCooldownMs;
      throw e;
    });

    this.socket = socket;
    this.recvBuffer = Buffer.alloc(0);

    socket.on('data', (chunk: Buffer) => this.handleData(chunk));
    socket.on('error', (err: Error) => {
      this.tearDownSocket(err);
    });
    socket.on('close', () => {
      if (this.socket === socket) {
        this.tearDownSocket(new Error('Redis TCP connection closed.'), !this.closed);
      }
    });

    try {
      if (this.parsed.password !== undefined) {
        const authArgs =
          this.parsed.username && this.parsed.username.length > 0
            ? ['AUTH', this.parsed.username, this.parsed.password]
            : ['AUTH', this.parsed.password];
        await this.sendRawCommand(socket, authArgs);
      }
      if (this.parsed.db > 0) {
        await this.sendRawCommand(socket, ['SELECT', String(this.parsed.db)]);
      }

      this.connected = true;
      this.status = 'connected';
      this.lastError = undefined;
      this.lastConnectedAt = new Date().toISOString();
      this.nextRetryAtMs = 0;
      if (this.pendingQueue.length === 0) {
        socket.unref();
      }
    } catch (err) {
      const e = err instanceof Error ? err : new Error(String(err));
      this.tearDownSocket(e, true);
      throw e;
    }
  }

  public async command(args: string[]): Promise<RespValue> {
    const sock = await this.ensureConnected();
    return this.sendRawCommand(sock, args);
  }

  public async ping(): Promise<string> {
    const res = await this.command(['PING']);
    return typeof res === 'string' ? res : String(res ?? '');
  }

  public async get(key: string): Promise<string | null> {
    const res = await this.command(['GET', key]);
    if (res === null) return null;
    return typeof res === 'string' ? res : String(res);
  }

  public async setPx(key: string, value: string, ttlMs: number): Promise<void> {
    const safeTtl = Math.max(1, Math.ceil(ttlMs));
    await this.command(['SET', key, value, 'PX', String(safeTtl)]);
  }

  public async del(key: string): Promise<number> {
    const res = await this.command(['DEL', key]);
    return typeof res === 'number' ? res : Number(res ?? 0);
  }

  /**
   * Atomically increments a fixed/rolling window counter with `INCR` and binds TTL with `PEXPIRE`.
   * If a prior process crashed between INCR and PEXPIRE (PTTL === -1), repairs the expiry safely.
   */
  public async incrementWindow(
    key: string,
    windowMs: number
  ): Promise<{ count: number; ttlMs: number }> {
    const safeWindowMs = Math.max(100, Math.ceil(windowMs));
    const rawCount = await this.command(['INCR', key]);
    const count = typeof rawCount === 'number' ? rawCount : Number(rawCount);
    if (!Number.isFinite(count)) {
      throw new Error(`Unexpected Redis INCR reply: ${String(rawCount)}`);
    }

    if (count === 1) {
      await this.command(['PEXPIRE', key, String(safeWindowMs)]);
      return { count, ttlMs: safeWindowMs };
    }

    try {
      const rawTtl = await this.command(['PTTL', key]);
      const pttl = typeof rawTtl === 'number' ? rawTtl : Number(rawTtl);
      if (Number.isFinite(pttl) && pttl > 0) {
        return { count, ttlMs: pttl };
      }
      if (pttl === -1) {
        await this.command(['PEXPIRE', key, String(safeWindowMs)]);
      }
    } catch {
      // Minimal RESP servers without PTTL fall back to configured windowMs
    }

    return { count, ttlMs: safeWindowMs };
  }

  public async disconnect(): Promise<void> {
    this.closed = true;
    this.tearDownSocket(new Error('RedisStore disconnected.'), false);
  }
}

let sharedRedisStore: RedisStore | null = null;
let sharedRedisUrl: string | undefined;
let sharedInvalidUrlError: string | undefined;

/**
 * Returns the shared RedisStore when `REDIS_URL` is configured, or `null` when unset.
 * Automatically reinitializes if `REDIS_URL` changes at runtime (e.g. during tests).
 */
export function getSharedRedisStore(): RedisStore | null {
  const rawUrl = process.env.REDIS_URL?.trim();
  if (!rawUrl) {
    if (sharedRedisStore) {
      void sharedRedisStore.disconnect();
      sharedRedisStore = null;
    }
    sharedRedisUrl = undefined;
    sharedInvalidUrlError = undefined;
    return null;
  }

  if (sharedRedisStore && sharedRedisUrl === rawUrl) {
    return sharedRedisStore;
  }

  if (sharedRedisStore) {
    void sharedRedisStore.disconnect();
    sharedRedisStore = null;
  }

  sharedRedisUrl = rawUrl;
  try {
    sharedRedisStore = new RedisStore(rawUrl);
    sharedInvalidUrlError = undefined;
    return sharedRedisStore;
  } catch (err) {
    sharedInvalidUrlError = err instanceof Error ? err.message : String(err);
    console.warn(
      JSON.stringify({
        level: 'warn',
        type: 'redis_store_invalid_url',
        ts: new Date().toISOString(),
        reason: sharedInvalidUrlError,
      })
    );
    return null;
  }
}

export function getRedisStoreHealth(): RedisStoreHealth {
  const rawUrl = process.env.REDIS_URL?.trim();
  if (!rawUrl) {
    return {
      configured: false,
      status: 'disabled',
      tls: false,
      fallbackCount: 0,
    };
  }

  const store = getSharedRedisStore();
  if (!store) {
    return {
      configured: true,
      status: 'degraded',
      tls: rawUrl.toLowerCase().startsWith('rediss://'),
      lastError: sharedInvalidUrlError ?? 'Invalid REDIS_URL configuration.',
      fallbackCount: 1,
    };
  }

  return store.getHealth();
}

export async function disconnectSharedRedisStore(): Promise<void> {
  if (sharedRedisStore) {
    const store = sharedRedisStore;
    sharedRedisStore = null;
    sharedRedisUrl = undefined;
    sharedInvalidUrlError = undefined;
    await store.disconnect();
  } else {
    sharedRedisUrl = undefined;
    sharedInvalidUrlError = undefined;
  }
}
