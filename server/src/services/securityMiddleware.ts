import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import type { NextFunction, Request, Response } from 'express';
import { getSharedRedisStore, type RedisStore } from './redisStore.js';

export const SAFE_RESOURCE_ID_REGEX = /^[A-Za-z0-9_-]{1,80}$/;

export interface RateLimiterOptions {
  windowMs: number;
  maxRequests: number;
  keyPrefix?: string;
  enforceInTest?: boolean;
  keyGenerator?: (req: Request) => string;
  redisStore?: RedisStore | null;
}

export interface SsrfGuardOptions {
  allowLocalhostForDemo?: boolean;
  allowedDomains?: string[];
}

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader) return result;

  const pairs = cookieHeader.split(';');
  for (const pair of pairs) {
    const eqIdx = pair.indexOf('=');
    if (eqIdx === -1) continue;
    const key = pair.slice(0, eqIdx).trim();
    const rawValue = pair.slice(eqIdx + 1).trim();
    if (!key) continue;
    try {
      result[key] = decodeURIComponent(rawValue);
    } catch {
      result[key] = rawValue;
    }
  }
  return result;
}

/**
 * Determines whether the incoming request is over HTTPS (or running in production),
 * trusting X-Forwarded-Proto ONLY when Express `trust proxy` is explicitly configured.
 */
export function isRequestSecure(req: Request): boolean {
  if (req.secure) return true;
  if (process.env.NODE_ENV === 'production') return true;
  const trustProxy = req.app?.get('trust proxy');
  if (trustProxy && req.header('x-forwarded-proto')?.toLowerCase() === 'https') {
    return true;
  }
  return false;
}

const SPA_CSP_HEADER = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

const API_CSP_HEADER = "default-src 'none'; frame-ancestors 'none'";

/**
 * Sets strict production HTTP security headers (CSP, COOP, CORP, HSTS, framing, sniffing)
 * on all responses while preserving Vite SPA compatibility.
 */
export function securityHeadersMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), geolocation=()');
  res.setHeader('X-XSS-Protection', '0');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader(
    'Cross-Origin-Resource-Policy',
    process.env.NODE_ENV === 'production' ? 'same-origin' : 'same-site'
  );
  res.setHeader(
    'Content-Security-Policy',
    req.path.startsWith('/api') ? API_CSP_HEADER : SPA_CSP_HEADER
  );

  if (isRequestSecure(req)) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }

  next();
}

const MAX_RATE_LIMIT_BUCKETS = 50_000;

/**
 * Sliding-window / distributed Redis rate limiter.
 * Uses Redis (`REDIS_URL`) when configured and reachable, gracefully falling back to
 * bounded in-memory Maps if Redis is unconfigured or temporarily unavailable.
 * Relies on Express `req.ip` (governed by ECHOFORM_TRUST_PROXY) rather than raw spoofable XFF.
 * Automatically bypassed in Vitest / NODE_ENV=test unless enforceInTest is true.
 */
export function createRateLimiter(options: RateLimiterOptions) {
  const {
    windowMs,
    maxRequests,
    keyPrefix = 'api',
    enforceInTest = false,
    keyGenerator,
    redisStore,
  } = options;
  const buckets = new Map<string, number[]>();
  let lastPruneMs = Date.now();

  const applyInMemoryRateLimit = (bucketKey: string, res: Response, next: NextFunction): void => {
    const now = Date.now();
    const cutoff = now - windowMs;

    // Periodic cleanup to keep memory bounded
    if (now - lastPruneMs > windowMs || buckets.size > MAX_RATE_LIMIT_BUCKETS) {
      lastPruneMs = now;
      for (const [k, timestamps] of buckets.entries()) {
        const fresh = timestamps.filter((ts) => ts > cutoff);
        if (fresh.length === 0) {
          buckets.delete(k);
        } else {
          buckets.set(k, fresh);
        }
      }
      if (buckets.size > MAX_RATE_LIMIT_BUCKETS) {
        const excess = buckets.size - MAX_RATE_LIMIT_BUCKETS;
        let removed = 0;
        for (const k of buckets.keys()) {
          buckets.delete(k);
          removed += 1;
          if (removed >= excess) break;
        }
      }
    }

    const existing = buckets.get(bucketKey) ?? [];
    const recent = existing.filter((ts) => ts > cutoff);

    if (recent.length >= maxRequests) {
      const oldest = recent[0] ?? now;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
      res.setHeader('X-RateLimit-Limit', String(maxRequests));
      res.setHeader('X-RateLimit-Remaining', '0');
      res.setHeader('Retry-After', String(retryAfterSec));
      res.status(429).json({
        error: 'Rate limit exceeded. Please wait before retrying.',
      });
      return;
    }

    recent.push(now);
    buckets.set(bucketKey, recent);

    res.setHeader('X-RateLimit-Limit', String(maxRequests));
    res.setHeader('X-RateLimit-Remaining', String(Math.max(0, maxRequests - recent.length)));
    next();
  };

  return (req: Request, res: Response, next: NextFunction): void => {
    const isTest = process.env.NODE_ENV === 'test' || Boolean(process.env.VITEST);
    if (isTest && !enforceInTest) {
      next();
      return;
    }

    const keyPart = keyGenerator
      ? keyGenerator(req)
      : req.ip || req.socket.remoteAddress || 'unknown';
    const bucketKey = `${keyPrefix}:${keyPart}`;
    const store = redisStore !== undefined ? redisStore : getSharedRedisStore();

    if (!store) {
      applyInMemoryRateLimit(bucketKey, res, next);
      return;
    }

    void store
      .incrementWindow(`echoform:rl:${bucketKey}`, windowMs)
      .then(({ count, ttlMs }) => {
        if (count > maxRequests) {
          const retryAfterSec = Math.max(1, Math.ceil(ttlMs / 1000));
          res.setHeader('X-RateLimit-Limit', String(maxRequests));
          res.setHeader('X-RateLimit-Remaining', '0');
          res.setHeader('Retry-After', String(retryAfterSec));
          res.status(429).json({
            error: 'Rate limit exceeded. Please wait before retrying.',
          });
          return;
        }
        res.setHeader('X-RateLimit-Limit', String(maxRequests));
        res.setHeader('X-RateLimit-Remaining', String(Math.max(0, maxRequests - count)));
        next();
      })
      .catch((err: unknown) => {
        store.recordFallback('rate_limit', err);
        applyInMemoryRateLimit(bucketKey, res, next);
      });
  };
}

interface LockoutRecord {
  failures: number;
  firstFailureMs: number;
  lockedUntilMs: number;
}

function parseLockoutRecord(raw: string | null): LockoutRecord | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<LockoutRecord>;
    if (
      typeof parsed.failures === 'number' &&
      typeof parsed.firstFailureMs === 'number' &&
      typeof parsed.lockedUntilMs === 'number'
    ) {
      return {
        failures: parsed.failures,
        firstFailureMs: parsed.firstFailureMs,
        lockedUntilMs: parsed.lockedUntilMs,
      };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Per-account exponential-backoff login lockout guard to resist credential stuffing
 * and password spraying across rotating source IPs.
 * Uses distributed Redis storage when `REDIS_URL` is configured and reachable,
 * falling back cleanly to bounded in-memory Maps if Redis is unavailable.
 */
export class LoginLockoutTracker {
  private readonly records = new Map<string, LockoutRecord>();
  private readonly maxFailures: number;
  private readonly windowMs: number;
  private readonly baseLockoutMs: number;
  private readonly maxLockoutMs: number;
  private readonly enforceInTest: boolean;
  private readonly keyPrefix: string;
  private readonly injectedRedisStore?: RedisStore | null;

  constructor(opts?: {
    maxFailures?: number;
    windowMs?: number;
    baseLockoutMs?: number;
    maxLockoutMs?: number;
    enforceInTest?: boolean;
    keyPrefix?: string;
    redisStore?: RedisStore | null;
  }) {
    this.maxFailures = opts?.maxFailures ?? 5;
    this.windowMs = opts?.windowMs ?? 15 * 60_000;
    this.baseLockoutMs = opts?.baseLockoutMs ?? 60_000;
    this.maxLockoutMs = opts?.maxLockoutMs ?? 15 * 60_000;
    this.enforceInTest = opts?.enforceInTest ?? false;
    this.keyPrefix = opts?.keyPrefix ?? 'echoform:lockout';
    this.injectedRedisStore = opts?.redisStore;
  }

  private isDisabled(): boolean {
    const isTest = process.env.NODE_ENV === 'test' || Boolean(process.env.VITEST);
    return isTest && !this.enforceInTest;
  }

  private getStore(): RedisStore | null {
    return this.injectedRedisStore !== undefined
      ? this.injectedRedisStore
      : getSharedRedisStore();
  }

  private computeNextFailureRecord(
    existing: LockoutRecord | null,
    nowMs: number
  ): LockoutRecord {
    if (!existing || nowMs - existing.firstFailureMs > this.windowMs) {
      return {
        failures: 1,
        firstFailureMs: nowMs,
        lockedUntilMs: 0,
      };
    }
    const nextFailures = existing.failures + 1;
    let lockedUntilMs = existing.lockedUntilMs;
    if (nextFailures >= this.maxFailures) {
      const exponent = Math.min(4, nextFailures - this.maxFailures);
      const duration = Math.min(this.maxLockoutMs, this.baseLockoutMs * Math.pow(2, exponent));
      lockedUntilMs = nowMs + duration;
    }
    return {
      failures: nextFailures,
      firstFailureMs: existing.firstFailureMs,
      lockedUntilMs,
    };
  }

  public check(accountKey: string, nowMs = Date.now()): { locked: boolean; retryAfterSec: number } {
    if (this.isDisabled()) return { locked: false, retryAfterSec: 0 };
    const key = accountKey.trim().toLowerCase();
    const rec = this.records.get(key);
    if (!rec) return { locked: false, retryAfterSec: 0 };
    if (rec.lockedUntilMs > nowMs) {
      return {
        locked: true,
        retryAfterSec: Math.max(1, Math.ceil((rec.lockedUntilMs - nowMs) / 1000)),
      };
    }
    if (nowMs - rec.firstFailureMs > this.windowMs) {
      this.records.delete(key);
    }
    return { locked: false, retryAfterSec: 0 };
  }

  public async checkAsync(
    accountKey: string,
    nowMs = Date.now()
  ): Promise<{ locked: boolean; retryAfterSec: number }> {
    if (this.isDisabled()) return { locked: false, retryAfterSec: 0 };
    const store = this.getStore();
    if (!store) return this.check(accountKey, nowMs);

    const key = accountKey.trim().toLowerCase();
    const redisKey = `${this.keyPrefix}:${key}`;
    try {
      const rec = parseLockoutRecord(await store.get(redisKey));
      if (!rec) return { locked: false, retryAfterSec: 0 };
      if (rec.lockedUntilMs > nowMs) {
        return {
          locked: true,
          retryAfterSec: Math.max(1, Math.ceil((rec.lockedUntilMs - nowMs) / 1000)),
        };
      }
      if (nowMs - rec.firstFailureMs > this.windowMs) {
        await store.del(redisKey);
      }
      return { locked: false, retryAfterSec: 0 };
    } catch (err) {
      store.recordFallback('lockout_check', err);
      return this.check(accountKey, nowMs);
    }
  }

  public recordFailure(accountKey: string, nowMs = Date.now()): void {
    if (this.isDisabled()) return;
    if (this.records.size > 20_000) {
      for (const [k, v] of this.records.entries()) {
        if (v.lockedUntilMs <= nowMs && nowMs - v.firstFailureMs > this.windowMs) {
          this.records.delete(k);
        }
      }
    }
    const key = accountKey.trim().toLowerCase();
    const next = this.computeNextFailureRecord(this.records.get(key) ?? null, nowMs);
    this.records.set(key, next);
  }

  public async recordFailureAsync(accountKey: string, nowMs = Date.now()): Promise<void> {
    if (this.isDisabled()) return;
    const store = this.getStore();
    if (!store) {
      this.recordFailure(accountKey, nowMs);
      return;
    }

    const key = accountKey.trim().toLowerCase();
    const redisKey = `${this.keyPrefix}:${key}`;
    try {
      const existing = parseLockoutRecord(await store.get(redisKey));
      const next = this.computeNextFailureRecord(existing, nowMs);
      const ttlMs = Math.max(
        this.windowMs,
        next.lockedUntilMs > nowMs ? next.lockedUntilMs - nowMs : this.windowMs
      );
      await store.setPx(redisKey, JSON.stringify(next), ttlMs);
    } catch (err) {
      store.recordFallback('lockout_record_failure', err);
      this.recordFailure(accountKey, nowMs);
    }
  }

  public recordSuccess(accountKey: string): void {
    this.records.delete(accountKey.trim().toLowerCase());
  }

  public async recordSuccessAsync(accountKey: string): Promise<void> {
    const key = accountKey.trim().toLowerCase();
    this.records.delete(key);
    const store = this.getStore();
    if (!store) return;

    try {
      await store.del(`${this.keyPrefix}:${key}`);
    } catch (err) {
      store.recordFallback('lockout_record_success', err);
    }
  }

  public reset(): void {
    this.records.clear();
  }
}

// ==================== HARDENED SSRF GUARD (IPv4 + FULL IPv6 CIDR) ====================

function normalizeHost(hostname: string): string {
  return hostname.replace(/^\[|\]$/g, '').toLowerCase().trim().replace(/\.+$/, '');
}

function parseIpv4ToUint32(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet < 0 || octet > 255) return null;
    value = ((value << 8) | octet) >>> 0;
  }
  return value >>> 0;
}

function uint32ToIpv4(val: number): string {
  return `${(val >>> 24) & 0xff}.${(val >>> 16) & 0xff}.${(val >>> 8) & 0xff}.${val & 0xff}`;
}

function ipv4InCidr(ipUint32: number, baseIp: string, prefixLen: number): boolean {
  const base = parseIpv4ToUint32(baseIp);
  if (base === null) return false;
  if (prefixLen === 0) return true;
  const mask = (0xffffffff << (32 - prefixLen)) >>> 0;
  return (ipUint32 & mask) === (base & mask);
}

function parseIpv6ToBigInt(rawIp: string): bigint | null {
  // Strip optional zone ID (e.g. fe80::1%eth0)
  const ip = rawIp.split('%')[0].toLowerCase();
  if (!ip.includes(':')) return null;

  const doubleColonParts = ip.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(':');
    const groups: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.includes('.')) {
        if (i !== tokens.length - 1) return null;
        const v4 = parseIpv4ToUint32(tok);
        if (v4 === null) return null;
        groups.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        groups.push(Number.parseInt(tok, 16));
      }
    }
    return groups;
  };

  let groups: number[];
  if (doubleColonParts.length === 2) {
    const left = parseSide(doubleColonParts[0]);
    const right = parseSide(doubleColonParts[1]);
    if (!left || !right) return null;
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    groups = [...left, ...Array.from({ length: missing }, () => 0), ...right];
  } else {
    const all = parseSide(ip);
    if (!all || all.length !== 8) return null;
    groups = all;
  }

  let result = 0n;
  for (const g of groups) {
    result = (result << 16n) | BigInt(g);
  }
  return result;
}

function ipv6InCidr(ipVal: bigint, baseIp: string, prefixLen: number): boolean {
  const base = parseIpv6ToBigInt(baseIp);
  if (base === null) return false;
  if (prefixLen === 0) return true;
  const shift = BigInt(128 - prefixLen);
  return (ipVal >> shift) === (base >> shift);
}

/**
 * Extracts an embedded IPv4 address from IPv6 transition/translation mechanisms:
 * - ::ffff:0:0/96 (IPv4-mapped)
 * - ::ffff:0:0:0/96 (IPv4-translated)
 * - ::/96 (deprecated IPv4-compatible, e.g. ::a9fe:a9fe, ::7f00:1)
 * - 64:ff9b::/96 (RFC6052 NAT64 well-known prefix, e.g. 64:ff9b::a9fe:a9fe)
 * - 2002::/16 (6to4 — bits 16..47 carry the IPv4 address)
 */
function extractEmbeddedIpv4FromIpv6(ipVal: bigint): number | null {
  if (
    ipv6InCidr(ipVal, '::ffff:0:0', 96) ||
    ipv6InCidr(ipVal, '::ffff:0:0:0', 96) ||
    ipv6InCidr(ipVal, '64:ff9b::', 96)
  ) {
    return Number(ipVal & 0xffffffffn) >>> 0;
  }
  // Deprecated IPv4-compatible (::/96) excluding ::/128 and ::1/128
  if (ipv6InCidr(ipVal, '::', 96) && ipVal > 1n) {
    return Number(ipVal & 0xffffffffn) >>> 0;
  }
  // 6to4 (2002::/16): embedded IPv4 sits in bits 16..47 from MSB (shift right by 80)
  if (ipv6InCidr(ipVal, '2002::', 16)) {
    return Number((ipVal >> 80n) & 0xffffffffn) >>> 0;
  }
  return null;
}

function isCloudMetadataIpv4(v4: number): boolean {
  return (
    ipv4InCidr(v4, '169.254.0.0', 16) || // AWS/GCP/Azure IMDS + link-local
    ipv4InCidr(v4, '100.100.100.200', 32) // Alibaba Cloud metadata
  );
}

function isLoopbackIpv4(v4: number): boolean {
  return ipv4InCidr(v4, '127.0.0.0', 8);
}

function isPrivateOrReservedIpv4(v4: number): boolean {
  return (
    ipv4InCidr(v4, '0.0.0.0', 8) || // Unspecified / "this" network
    ipv4InCidr(v4, '10.0.0.0', 8) || // RFC1918
    ipv4InCidr(v4, '100.64.0.0', 10) || // RFC6598 CGNAT
    ipv4InCidr(v4, '127.0.0.0', 8) || // Loopback
    ipv4InCidr(v4, '169.254.0.0', 16) || // Link-local / IMDS
    ipv4InCidr(v4, '172.16.0.0', 12) || // RFC1918
    ipv4InCidr(v4, '192.0.0.0', 24) || // IETF protocol assignments
    ipv4InCidr(v4, '192.0.2.0', 24) || // TEST-NET-1
    ipv4InCidr(v4, '192.168.0.0', 16) || // RFC1918
    ipv4InCidr(v4, '198.18.0.0', 15) || // RFC2544 benchmarking
    ipv4InCidr(v4, '198.51.100.0', 24) || // TEST-NET-2
    ipv4InCidr(v4, '203.0.113.0', 24) || // TEST-NET-3
    ipv4InCidr(v4, '224.0.0.0', 4) || // Multicast
    ipv4InCidr(v4, '240.0.0.0', 4) // Reserved + broadcast
  );
}

function isCloudMetadataHost(host: string): boolean {
  if (
    host === 'metadata.google.internal' ||
    host === 'metadata.goog' ||
    host === 'metadata' ||
    host === 'instance-data'
  ) {
    return true;
  }

  const v4 = parseIpv4ToUint32(host);
  if (v4 !== null) {
    return isCloudMetadataIpv4(v4);
  }

  const v6 = parseIpv6ToBigInt(host);
  if (v6 !== null) {
    if (ipv6InCidr(v6, 'fe80::', 10)) return true; // IPv6 link-local
    const embedded = extractEmbeddedIpv4FromIpv6(v6);
    if (embedded !== null && isCloudMetadataIpv4(embedded)) return true;
  }

  return false;
}

function isLoopbackHost(host: string): boolean {
  if (host === 'localhost') return true;
  const v4 = parseIpv4ToUint32(host);
  if (v4 !== null) return isLoopbackIpv4(v4);
  const v6 = parseIpv6ToBigInt(host);
  if (v6 !== null) {
    if (v6 === 1n) return true; // ::1
    const embedded = extractEmbeddedIpv4FromIpv6(v6);
    if (embedded !== null && isLoopbackIpv4(embedded)) return true;
  }
  return false;
}

function isPrivateOrInternalHost(host: string): boolean {
  if (
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localhost')
  ) {
    return true;
  }

  const v4 = parseIpv4ToUint32(host);
  if (v4 !== null) {
    return isPrivateOrReservedIpv4(v4);
  }

  const v6 = parseIpv6ToBigInt(host);
  if (v6 !== null) {
    if (
      v6 === 0n || // ::
      v6 === 1n || // ::1
      ipv6InCidr(v6, '::', 96) || // IPv4-compatible (deprecated)
      ipv6InCidr(v6, '::ffff:0:0:0', 96) || // IPv4-translated
      ipv6InCidr(v6, '64:ff9b::', 96) || // NAT64 well-known
      ipv6InCidr(v6, '64:ff9b:1::', 48) || // NAT64 local-use
      ipv6InCidr(v6, '100::', 64) || // Discard-only
      ipv6InCidr(v6, '2001::', 32) || // Teredo
      ipv6InCidr(v6, '2001:db8::', 32) || // Documentation
      ipv6InCidr(v6, '2002::', 16) || // 6to4
      ipv6InCidr(v6, 'fc00::', 7) || // Unique local (ULA)
      ipv6InCidr(v6, 'fe80::', 10) || // Link-local
      ipv6InCidr(v6, 'fec0::', 10) || // Deprecated site-local
      ipv6InCidr(v6, 'ff00::', 8) // Multicast
    ) {
      return true;
    }
    const embedded = extractEmbeddedIpv4FromIpv6(v6);
    if (embedded !== null && isPrivateOrReservedIpv4(embedded)) {
      return true;
    }
  }

  return false;
}

function matchesDomainAllowlist(host: string, allowedDomains: string[]): boolean {
  return allowedDomains.some((raw) => {
    const domain = normalizeHost(raw);
    if (!domain) return false;
    return host === domain || host.endsWith(`.${domain}`);
  });
}

/**
 * SSRF URL Guard: validates outbound HTTP/HTTPS URLs and blocks dangerous schemes,
 * cloud metadata IPs, link-local, loopback, NAT64/IPv4-compatible/6to4/site-local IPv6,
 * and all RFC1918/special-purpose ranges unless explicitly allowlisted.
 */
export function assertSafeOutboundUrl(
  rawUrl: string,
  options: SsrfGuardOptions | boolean = false
): URL {
  const opts: SsrfGuardOptions =
    typeof options === 'boolean' ? { allowLocalhostForDemo: options } : options;

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`SSRF Guard blocked invalid outbound URL: "${rawUrl}"`);
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(
      `SSRF Guard blocked disallowed URL protocol "${parsed.protocol}". Only http: and https: are permitted.`
    );
  }

  const host = normalizeHost(parsed.hostname);
  if (!host) {
    throw new Error('SSRF Guard blocked outbound URL with empty hostname.');
  }

  // Cloud metadata & link-local are NEVER permitted, even if allowlisted
  if (isCloudMetadataHost(host)) {
    throw new Error(`SSRF Guard blocked metadata/link-local target "${host}".`);
  }

  const allowedDomains = (opts.allowedDomains ?? []).filter((d) => d.trim().length > 0);
  const explicitlyAllowlisted =
    allowedDomains.length > 0 && matchesDomainAllowlist(host, allowedDomains);

  if (isLoopbackHost(host)) {
    if (!opts.allowLocalhostForDemo && !explicitlyAllowlisted) {
      throw new Error(`SSRF Guard blocked loopback target "${host}".`);
    }
    return parsed;
  }

  if (isPrivateOrInternalHost(host) && !explicitlyAllowlisted) {
    throw new Error(`SSRF Guard blocked private/internal network target "${host}".`);
  }

  if (allowedDomains.length > 0 && !explicitlyAllowlisted) {
    throw new Error(
      `SSRF Guard blocked outbound host "${host}" — not in allowed domains [${allowedDomains.join(', ')}].`
    );
  }

  return parsed;
}

export interface ValidatedOutboundTarget {
  url: URL;
  pinnedAddress: string;
  pinnedFamily: 4 | 6;
}

/**
 * Resolves and validates an outbound URL via DNS (failing closed on DNS errors),
 * returning the validated URL alongside a pinned IP address to prevent DNS rebinding TOCTOU.
 */
export async function resolveAndValidateOutboundUrl(
  rawUrl: string,
  options: SsrfGuardOptions | boolean = false
): Promise<ValidatedOutboundTarget> {
  const opts: SsrfGuardOptions =
    typeof options === 'boolean' ? { allowLocalhostForDemo: options } : options;
  const parsed = assertSafeOutboundUrl(rawUrl, opts);
  const host = normalizeHost(parsed.hostname);

  // If hostname is already an IP literal, validate family directly
  const ipFamily = net.isIP(host);
  if (ipFamily === 4 || ipFamily === 6) {
    return {
      url: parsed,
      pinnedAddress: ipFamily === 4 ? uint32ToIpv4(parseIpv4ToUint32(host)!) : host,
      pinnedFamily: ipFamily,
    };
  }

  const allowedDomains = (opts.allowedDomains ?? []).filter((d) => d.trim().length > 0);
  const explicitlyAllowlisted =
    allowedDomains.length > 0 && matchesDomainAllowlist(host, allowedDomains);

  let records: Array<{ address: string; family: number }>;
  try {
    records = await dns.promises.lookup(host, { all: true, verbatim: true });
  } catch (err) {
    const code = (err as { code?: string })?.code ?? 'DNS_LOOKUP_FAILED';
    throw new Error(
      `SSRF Guard blocked outbound host "${host}": DNS resolution failed (${code}).`
    );
  }

  if (!records || records.length === 0) {
    throw new Error(
      `SSRF Guard blocked outbound host "${host}": DNS returned no IP records.`
    );
  }

  for (const rec of records) {
    const addr = normalizeHost(rec.address);
    if (isCloudMetadataHost(addr)) {
      throw new Error(
        `SSRF Guard blocked DNS resolution for "${host}" to metadata/link-local IP "${addr}".`
      );
    }
    if (isLoopbackHost(addr) && !opts.allowLocalhostForDemo && !explicitlyAllowlisted) {
      throw new Error(
        `SSRF Guard blocked DNS resolution for "${host}" to loopback IP "${addr}".`
      );
    }
    if (isPrivateOrInternalHost(addr) && !explicitlyAllowlisted) {
      throw new Error(
        `SSRF Guard blocked DNS resolution for "${host}" to private/internal IP "${addr}".`
      );
    }
  }

  const first = records[0];
  return {
    url: parsed,
    pinnedAddress: normalizeHost(first.address),
    pinnedFamily: first.family === 6 ? 6 : 4,
  };
}

/**
 * Async SSRF URL Guard with fail-closed DNS resolution check to defeat DNS rebinding into
 * cloud metadata, link-local, loopback, NAT64, or private/reserved address ranges.
 */
export async function assertSafeOutboundUrlAsync(
  rawUrl: string,
  options: SsrfGuardOptions | boolean = false
): Promise<URL> {
  const target = await resolveAndValidateOutboundUrl(rawUrl, options);
  return target.url;
}

export function isSafeOutboundUrl(
  rawUrl: string,
  options: SsrfGuardOptions | boolean = false
): boolean {
  try {
    assertSafeOutboundUrl(rawUrl, options);
    return true;
  } catch {
    return false;
  }
}

export interface PinnedHttpResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  bodyText: string;
}

/**
 * Performs an HTTP/HTTPS request pinned to the already SSRF-validated IP address via a custom
 * Node lookup callback, preventing DNS-rebinding TOCTOU, blocking all redirects, capping body size,
 * and always draining the response stream cleanly.
 */
export async function safePinnedHttpRequest(
  rawUrl: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string | Buffer;
    timeoutMs?: number;
    maxResponseBytes?: number;
    ssrf?: SsrfGuardOptions | boolean;
  } = {}
): Promise<PinnedHttpResponse> {
  const target = await resolveAndValidateOutboundUrl(rawUrl, options.ssrf ?? false);
  const { url, pinnedAddress, pinnedFamily } = target;
  const isHttps = url.protocol === 'https:';
  const timeoutMs = options.timeoutMs ?? 5_000;
  const maxBytes = options.maxResponseBytes ?? 2 * 1024 * 1024;

  return new Promise<PinnedHttpResponse>((resolve, reject) => {
    const transport = isHttps ? https : http;
    const reqHeaders: Record<string, string> = { ...options.headers };
    if (options.body !== undefined) {
      const len = Buffer.isBuffer(options.body)
        ? options.body.length
        : Buffer.byteLength(options.body, 'utf8');
      if (!Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-length')) {
        reqHeaders['Content-Length'] = String(len);
      }
    }

    const requestOptions: https.RequestOptions = {
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port ? Number(url.port) : isHttps ? 443 : 80,
      path: `${url.pathname}${url.search}`,
      method: options.method ?? 'GET',
      headers: reqHeaders,
      timeout: timeoutMs,
      servername: isHttps && net.isIP(normalizeHost(url.hostname)) === 0 ? url.hostname : undefined,
      rejectUnauthorized: true,
      lookup: (_hostname, lookupOpts, cb) => {
        if (typeof lookupOpts === 'object' && lookupOpts !== null && lookupOpts.all) {
          cb(null, [{ address: pinnedAddress, family: pinnedFamily }]);
        } else {
          cb(null, pinnedAddress, pinnedFamily);
        }
      },
    };

    const req = transport.request(requestOptions, (res) => {
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400 && res.headers.location) {
        res.resume();
        reject(new Error(`SSRF Guard blocked HTTP redirect (${status}) from "${url.origin}".`));
        return;
      }

      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let truncated = false;

      res.on('data', (chunk: Buffer) => {
        if (totalBytes < maxBytes) {
          const remaining = maxBytes - totalBytes;
          chunks.push(chunk.length > remaining ? chunk.subarray(0, remaining) : chunk);
        } else {
          truncated = true;
        }
        totalBytes += chunk.length;
        if (totalBytes > maxBytes * 4) {
          res.destroy();
        }
      });

      res.on('end', () => {
        const bodyText = Buffer.concat(chunks).toString('utf8');
        if (truncated && options.method !== 'HEAD') {
          resolve({ status, headers: res.headers, bodyText });
          return;
        }
        resolve({ status, headers: res.headers, bodyText });
      });

      res.on('error', (err) => reject(err));
    });

    req.on('timeout', () => {
      req.destroy(new Error(`Outbound request to "${url.host}" timed out after ${timeoutMs}ms.`));
    });
    req.on('error', (err) => reject(err));

    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

// ==================== UPLOAD MAGIC-BYTE VALIDATION ====================

export interface MagicByteValidationResult {
  ok: boolean;
  mimeType?: string;
  error?: string;
}

const EXTENSION_MIME_MAP: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.aac': 'audio/aac',
  '.m4a': 'audio/mp4',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.mp4': 'video/mp4',
  '.m4v': 'video/x-m4v',
  '.mov': 'video/quicktime',
  '.avi': 'video/x-msvideo',
};

/**
 * Verifies uploaded media/audio file headers (magic bytes) against the declared extension,
 * rejects disguised executables/HTML/scripts, and returns a server-derived MIME type.
 */
export function validateUploadedFileMagicBytes(
  filePath: string,
  rawExt: string,
  context: 'media' | 'audio' = 'media'
): MagicByteValidationResult {
  const ext = rawExt.toLowerCase();
  const mimeType =
    context === 'audio' && ext === '.webm' ? 'audio/webm' : EXTENSION_MIME_MAP[ext];
  if (!mimeType) {
    return { ok: false, error: `Unsupported file extension "${ext}".` };
  }

  let buf: Buffer;
  let bytesRead = 0;
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      buf = Buffer.alloc(1024);
      bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return { ok: false, error: 'Unable to read uploaded file for signature verification.' };
  }

  if (bytesRead === 0) {
    return { ok: false, error: 'Uploaded file is empty.' };
  }

  const head = buf.subarray(0, bytesRead);

  // Reject obvious executable / script payloads regardless of extension
  if (
    (bytesRead >= 2 && head[0] === 0x4d && head[1] === 0x5a) || // PE/MZ executable
    (bytesRead >= 4 && head[0] === 0x7f && head[1] === 0x45 && head[2] === 0x4c && head[3] === 0x46) || // ELF
    (bytesRead >= 2 && head[0] === 0x23 && head[1] === 0x21) // #! shebang script
  ) {
    return { ok: false, error: 'Executable or script payload rejected by magic-byte filter.' };
  }

  const headAscii = head.toString('utf8').trimStart();
  if (
    ext !== '.svg' &&
    (/^(?:<!doctype\s+html|<html\b|<script\b|<\?php)/i.test(headAscii))
  ) {
    return { ok: false, error: 'Disguised HTML or script payload rejected by magic-byte filter.' };
  }

  const startsWithBytes = (sig: number[]): boolean =>
    bytesRead >= sig.length && sig.every((b, idx) => head[idx] === b);

  switch (ext) {
    case '.png':
      return startsWithBytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
        ? { ok: true, mimeType }
        : { ok: false, error: 'File content does not match PNG magic bytes.' };

    case '.jpg':
    case '.jpeg':
      return startsWithBytes([0xff, 0xd8, 0xff])
        ? { ok: true, mimeType }
        : { ok: false, error: 'File content does not match JPEG magic bytes.' };

    case '.gif': {
      const sig = head.subarray(0, 6).toString('ascii');
      return sig === 'GIF87a' || sig === 'GIF89a'
        ? { ok: true, mimeType }
        : { ok: false, error: 'File content does not match GIF magic bytes.' };
    }

    case '.webp':
      return bytesRead >= 12 &&
        head.subarray(0, 4).toString('ascii') === 'RIFF' &&
        head.subarray(8, 12).toString('ascii') === 'WEBP'
        ? { ok: true, mimeType }
        : { ok: false, error: 'File content does not match WebP magic bytes.' };

    case '.svg': {
      // Read up to 64KB to check for dangerous active SVG elements
      let svgText = headAscii;
      try {
        const stat = fs.statSync(filePath);
        if (stat.size <= 512 * 1024) {
          svgText = fs.readFileSync(filePath, 'utf8').trimStart();
        }
      } catch {
        // use headAscii
      }
      const isSvgRoot =
        /^<svg[\s>]/i.test(svgText) ||
        (/^<\?xml\b/i.test(svgText) && /<svg[\s>]/i.test(svgText));
      if (!isSvgRoot) {
        return { ok: false, error: 'File content does not match SVG markup.' };
      }
      if (/<script\b|<foreignObject\b|\bon[a-z]+\s*=|javascript:/i.test(svgText)) {
        return { ok: false, error: 'Active script or event handlers inside SVG are not permitted.' };
      }
      return { ok: true, mimeType };
    }

    case '.wav':
      return bytesRead >= 12 &&
        head.subarray(0, 4).toString('ascii') === 'RIFF' &&
        head.subarray(8, 12).toString('ascii') === 'WAVE'
        ? { ok: true, mimeType }
        : { ok: false, error: 'File content does not match WAV magic bytes.' };

    case '.avi':
      return bytesRead >= 12 &&
        head.subarray(0, 4).toString('ascii') === 'RIFF' &&
        head.subarray(8, 12).toString('ascii') === 'AVI '
        ? { ok: true, mimeType }
        : { ok: false, error: 'File content does not match AVI magic bytes.' };

    case '.webm':
    case '.mkv':
      return startsWithBytes([0x1a, 0x45, 0xdf, 0xa3])
        ? { ok: true, mimeType }
        : { ok: false, error: `File content does not match ${ext.toUpperCase()} EBML magic bytes.` };

    case '.ogg':
      return head.subarray(0, 4).toString('ascii') === 'OggS'
        ? { ok: true, mimeType }
        : { ok: false, error: 'File content does not match OGG magic bytes.' };

    case '.mp3': {
      const hasId3 = head.subarray(0, 3).toString('ascii') === 'ID3';
      const hasFrameSync = bytesRead >= 2 && head[0] === 0xff && (head[1] & 0xe0) === 0xe0;
      return hasId3 || hasFrameSync
        ? { ok: true, mimeType }
        : { ok: false, error: 'File content does not match MP3 magic bytes.' };
    }

    case '.aac': {
      const hasAdts = bytesRead >= 2 && head[0] === 0xff && (head[1] & 0xf0) === 0xf0;
      const hasAdif = head.subarray(0, 4).toString('ascii') === 'ADIF';
      return hasAdts || hasAdif
        ? { ok: true, mimeType }
        : { ok: false, error: 'File content does not match AAC magic bytes.' };
    }

    case '.mp4':
    case '.m4a':
    case '.m4v':
    case '.mov': {
      const boxType = bytesRead >= 8 ? head.subarray(4, 8).toString('ascii') : '';
      const validBox =
        boxType === 'ftyp' ||
        (ext === '.mov' && (boxType === 'moov' || boxType === 'mdat' || boxType === 'wide' || boxType === 'free'));
      return validBox
        ? { ok: true, mimeType }
        : { ok: false, error: `File content does not match ${ext.toUpperCase()} ISO-BMFF container header.` };
    }

    default:
      return { ok: false, error: `Unsupported file extension "${ext}".` };
  }
}
