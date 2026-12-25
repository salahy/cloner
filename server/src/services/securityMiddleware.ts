import dns from 'node:dns';
import net from 'node:net';
import type { NextFunction, Request, Response } from 'express';

export interface RateLimiterOptions {
  windowMs: number;
  maxRequests: number;
  keyPrefix?: string;
  enforceInTest?: boolean;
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
 * Sets strict production HTTP security headers on all responses.
 */
export function securityHeadersMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), geolocation=()');
  res.setHeader('X-XSS-Protection', '0');

  const isHttps =
    req.secure ||
    req.header('x-forwarded-proto')?.toLowerCase() === 'https' ||
    process.env.NODE_ENV === 'production';

  if (isHttps) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }

  next();
}

/**
 * Lightweight in-memory sliding-window rate limiter.
 * Automatically bypassed in Vitest / NODE_ENV=test unless enforceInTest is true.
 */
export function createRateLimiter(options: RateLimiterOptions) {
  const { windowMs, maxRequests, keyPrefix = 'api', enforceInTest = false } = options;
  const buckets = new Map<string, number[]>();
  let lastPruneMs = Date.now();

  return (req: Request, res: Response, next: NextFunction): void => {
    const isTest = process.env.NODE_ENV === 'test' || Boolean(process.env.VITEST);
    if (isTest && !enforceInTest) {
      next();
      return;
    }

    const now = Date.now();
    const cutoff = now - windowMs;

    // Periodic cleanup to keep memory bounded
    if (now - lastPruneMs > windowMs) {
      lastPruneMs = now;
      for (const [k, timestamps] of buckets.entries()) {
        const fresh = timestamps.filter((ts) => ts > cutoff);
        if (fresh.length === 0) {
          buckets.delete(k);
        } else {
          buckets.set(k, fresh);
        }
      }
    }

    const clientIp =
      req.ip ||
      req.header('x-forwarded-for')?.split(',')[0]?.trim() ||
      req.socket.remoteAddress ||
      'unknown';
    const bucketKey = `${keyPrefix}:${clientIp}`;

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
}

function normalizeHost(hostname: string): string {
  return hostname.replace(/^\[|\]$/g, '').toLowerCase().trim();
}

function extractIpv4Candidate(host: string): string {
  if (!host.startsWith('::ffff:')) return host;
  const tail = host.slice(7);
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(tail)) {
    return tail;
  }
  const hexPair = tail.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (hexPair) {
    const hi = Number.parseInt(hexPair[1], 16);
    const lo = Number.parseInt(hexPair[2], 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  return tail;
}

function isCloudMetadataHost(host: string): boolean {
  const ipv4Candidate = extractIpv4Candidate(host);
  return (
    ipv4Candidate === '169.254.169.254' ||
    ipv4Candidate === '100.100.100.200' ||
    host === 'metadata.google.internal' ||
    host === 'metadata.goog' ||
    ipv4Candidate.startsWith('169.254.') ||
    host.startsWith('fe80:')
  );
}

function isLoopbackHost(host: string): boolean {
  const ipv4Candidate = extractIpv4Candidate(host);
  return (
    host === 'localhost' ||
    ipv4Candidate === '127.0.0.1' ||
    ipv4Candidate.startsWith('127.') ||
    host === '::1'
  );
}

function isPrivateOrInternalHost(host: string): boolean {
  if (
    host === '0.0.0.0' ||
    host === '::' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localhost')
  ) {
    return true;
  }

  const ipv4Candidate = extractIpv4Candidate(host);
  if (
    ipv4Candidate.startsWith('10.') ||
    ipv4Candidate.startsWith('192.168.') ||
    ipv4Candidate.startsWith('169.254.') ||
    ipv4Candidate.startsWith('0.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(ipv4Candidate) ||
    /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ipv4Candidate)
  ) {
    return true;
  }

  // IPv6 unique local addresses (fc00::/7)
  if (/^f[cd][0-9a-f]{2}:/i.test(host)) {
    return true;
  }

  return false;
}

function matchesDomainAllowlist(host: string, allowedDomains: string[]): boolean {
  return allowedDomains.some((raw) => {
    const domain = raw.toLowerCase().trim();
    if (!domain) return false;
    return host === domain || host.endsWith(`.${domain}`);
  });
}

/**
 * SSRF URL Guard: validates outbound HTTP/HTTPS URLs and blocks dangerous schemes,
 * cloud metadata IPs, link-local, loopback, and RFC1918 private address ranges
 * unless explicitly allowlisted.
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

  // Cloud metadata & link-local are NEVER permitted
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

/**
 * Async SSRF URL Guard with DNS resolution check to defeat DNS rebinding into
 * cloud metadata, link-local, loopback, or RFC1918 private address ranges.
 */
export async function assertSafeOutboundUrlAsync(
  rawUrl: string,
  options: SsrfGuardOptions | boolean = false
): Promise<URL> {
  const opts: SsrfGuardOptions =
    typeof options === 'boolean' ? { allowLocalhostForDemo: options } : options;
  const parsed = assertSafeOutboundUrl(rawUrl, opts);
  const host = normalizeHost(parsed.hostname);

  // Skip DNS lookup when the hostname is already an IP literal
  if (net.isIP(host) !== 0) {
    return parsed;
  }

  const allowedDomains = (opts.allowedDomains ?? []).filter((d) => d.trim().length > 0);
  const explicitlyAllowlisted =
    allowedDomains.length > 0 && matchesDomainAllowlist(host, allowedDomains);

  let records: Array<{ address: string; family: number }> = [];
  try {
    records = await dns.promises.lookup(host, { all: true, verbatim: true });
  } catch {
    // Allow DNS failures (e.g. offline/air-gapped container) to fall through to fetch error handling
    return parsed;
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

  return parsed;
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
