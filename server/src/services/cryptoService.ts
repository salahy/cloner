import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { UserRole } from '@cloner/shared';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SERVER_ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_MASTER_KEY_FILE = path.resolve(SERVER_ROOT, 'data', '.master.key');

const ENC_V1_PREFIX = 'enc:v1:';
const ENC_V2_PREFIX = 'enc:v2:';
const SCRYPT_V1_PREFIX = 'scrypt:v1:';
const SCRYPT_V2_PREFIX = 'scrypt:v2:';
const SESSION_TOKEN_VERSION = 'v1';

export const SESSION_ABSOLUTE_TTL_SEC = 60 * 60 * 8; // 8 hours absolute maximum
export const DEFAULT_SESSION_IDLE_TIMEOUT_SEC = 60 * 30; // 30 minutes idle timeout

const SCRYPT_PROD_N = 131072; // 2^17 (OWASP recommended)
const SCRYPT_TEST_N = 16384; // 2^14 for fast test execution
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_MAXMEM = 256 * 1024 * 1024;

export interface SessionTokenPayload {
  sub: string;
  email: string;
  name: string;
  role: UserRole;
  tv: number;
  jti: string;
  iat: number;
  exp: number;
  idleExp: number;
}

export interface SignSessionTokenOptions {
  idleTimeoutSeconds?: number;
  nowSec?: number;
  absoluteExp?: number;
}

export interface EncryptionStatus {
  enabled: boolean;
  algorithm: 'AES-256-GCM';
  keySource: 'env' | 'file' | 'ephemeral';
}

let cachedEnvRawKey: string | undefined;
let cachedEnvMasterKey: Buffer | undefined;
let cachedFallbackKey: Buffer | undefined;
let cachedFallbackSource: 'file' | 'ephemeral' | undefined;
let cachedFallbackPath: string | undefined;
let cachedDummyHash: string | undefined;
let warnedPassphraseMasterKey = false;

function isTestEnvironment(): boolean {
  return process.env.NODE_ENV === 'test' || Boolean(process.env.VITEST);
}

export function resetCryptoKeyCacheForTesting(): void {
  cachedEnvRawKey = undefined;
  cachedEnvMasterKey = undefined;
  cachedFallbackKey = undefined;
  cachedFallbackSource = undefined;
  cachedFallbackPath = undefined;
  cachedDummyHash = undefined;
  warnedPassphraseMasterKey = false;
}

export function getSessionIdleTimeoutSec(): number {
  const raw = process.env.ECHOFORM_SESSION_IDLE_TIMEOUT_SEC?.trim();
  if (raw) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 10 && parsed <= SESSION_ABSOLUTE_TTL_SEC) {
      return Math.floor(parsed);
    }
  }
  return DEFAULT_SESSION_IDLE_TIMEOUT_SEC;
}

function parseMasterKeyInput(raw: string): Buffer {
  const trimmed = raw.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }
  try {
    const b64 = Buffer.from(trimmed, 'base64');
    if (
      b64.length === 32 &&
      b64.toString('base64').replace(/=+$/, '') === trimmed.replace(/=+$/, '')
    ) {
      return b64;
    }
  } catch {
    // Fall through to scrypt derivation
  }
  if (!warnedPassphraseMasterKey && !isTestEnvironment()) {
    warnedPassphraseMasterKey = true;
    console.warn(
      '[Echoform Security] ECHOFORM_MASTER_KEY is a passphrase rather than a 32-byte hex/base64 key; deriving via scrypt. Prefer a 64-char hex or 32-byte base64 random key from a KMS/secrets manager.'
    );
  }
  return crypto.scryptSync(trimmed, 'echoform-master-key-salt-v1', 32, {
    N: 32768,
    r: 8,
    p: 1,
    maxmem: 64 * 1024 * 1024,
  });
}

export function getMasterKey(options?: {
  allowTestBypass?: boolean;
}): { key: Buffer; source: 'env' | 'file' | 'ephemeral' } {
  const envKey = process.env.ECHOFORM_MASTER_KEY?.trim();
  if (envKey && envKey.length > 0) {
    if (cachedEnvMasterKey && cachedEnvRawKey === envKey) {
      return { key: cachedEnvMasterKey, source: 'env' };
    }
    const derived = parseMasterKeyInput(envKey);
    cachedEnvRawKey = envKey;
    cachedEnvMasterKey = derived;
    return { key: derived, source: 'env' };
  }

  const explicitKeyFile = process.env.ECHOFORM_MASTER_KEY_FILE?.trim();
  const keyFilePath = explicitKeyFile || DEFAULT_MASTER_KEY_FILE;
  const isProd = process.env.NODE_ENV === 'production';
  const allowTestBypass = options?.allowTestBypass ?? true;

  if (
    cachedFallbackKey &&
    cachedFallbackSource &&
    (cachedFallbackSource === 'ephemeral' || cachedFallbackPath === keyFilePath)
  ) {
    // In production, never silently return an earlier ephemeral key if strict check is requested
    if (!(isProd && !allowTestBypass && cachedFallbackSource === 'ephemeral')) {
      return { key: cachedFallbackKey, source: cachedFallbackSource };
    }
  }

  if (explicitKeyFile) {
    if (fs.existsSync(explicitKeyFile)) {
      const existing = fs.readFileSync(explicitKeyFile, 'utf8').trim();
      if (existing.length > 0) {
        cachedFallbackKey = parseMasterKeyInput(existing);
        cachedFallbackSource = 'file';
        cachedFallbackPath = explicitKeyFile;
        return { key: cachedFallbackKey, source: 'file' };
      }
    }
    if (isProd) {
      throw new Error(
        `[Echoform Security] FATAL: ECHOFORM_MASTER_KEY_FILE ("${explicitKeyFile}") does not exist or is empty in production.`
      );
    }
  }

  if (allowTestBypass && (isTestEnvironment() || process.env.CLONER_DB_PATH === ':memory:')) {
    cachedFallbackKey = crypto.randomBytes(32);
    cachedFallbackSource = 'ephemeral';
    cachedFallbackPath = undefined;
    return { key: cachedFallbackKey, source: 'ephemeral' };
  }

  if (isProd && process.env.ECHOFORM_ALLOW_FILE_MASTER_KEY !== 'true') {
    throw new Error(
      '[Echoform Security] FATAL: ECHOFORM_MASTER_KEY (or ECHOFORM_MASTER_KEY_FILE) must be configured when NODE_ENV=production. Refusing to auto-generate a local .master.key next to the database. Set ECHOFORM_ALLOW_FILE_MASTER_KEY=true only if you explicitly accept file-backed local key generation.'
    );
  }

  try {
    if (fs.existsSync(keyFilePath)) {
      const existing = fs.readFileSync(keyFilePath, 'utf8').trim();
      if (existing.length > 0) {
        cachedFallbackKey = parseMasterKeyInput(existing);
        cachedFallbackSource = 'file';
        cachedFallbackPath = keyFilePath;
        return { key: cachedFallbackKey, source: 'file' };
      }
    }
    fs.mkdirSync(path.dirname(keyFilePath), { recursive: true });
    const generated = crypto.randomBytes(32);
    fs.writeFileSync(keyFilePath, generated.toString('hex'), { mode: 0o600 });
    try {
      fs.chmodSync(keyFilePath, 0o600);
    } catch {
      // Best-effort chmod on non-POSIX filesystems
    }
    cachedFallbackKey = generated;
    cachedFallbackSource = 'file';
    cachedFallbackPath = keyFilePath;
    return { key: cachedFallbackKey, source: 'file' };
  } catch (err) {
    if (isProd) {
      throw new Error(
        `[Echoform Security] FATAL: Unable to initialize master encryption key: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
    cachedFallbackKey = crypto.randomBytes(32);
    cachedFallbackSource = 'ephemeral';
    cachedFallbackPath = undefined;
    return { key: cachedFallbackKey, source: 'ephemeral' };
  }
}

/**
 * Validates that master encryption key configuration satisfies production rules at boot.
 */
export function assertMasterKeyReady(options?: { allowTestBypass?: boolean }): EncryptionStatus {
  const { source } = getMasterKey(options);
  return {
    enabled: true,
    algorithm: 'AES-256-GCM',
    keySource: source,
  };
}

export function getEncryptionStatus(): EncryptionStatus {
  const { source } = getMasterKey();
  return {
    enabled: true,
    algorithm: 'AES-256-GCM',
    keySource: source,
  };
}

export function isEncryptedSecret(value: string | null | undefined): boolean {
  return (
    typeof value === 'string' &&
    (value.startsWith(ENC_V1_PREFIX) || value.startsWith(ENC_V2_PREFIX))
  );
}

/**
 * Encrypts sensitive strings at rest using AES-256-GCM with a fresh random 96-bit IV.
 * - With `aad`: outputs `enc:v2:<ivHex>:<tagHex>:<cipherHex>` binding ciphertext to context AAD.
 * - Without `aad`: outputs `enc:v1:<ivHex>:<tagHex>:<cipherHex>`.
 */
export function encryptSecret(plaintext: string, aad?: string): string {
  if (!plaintext) return '';
  if (plaintext.startsWith(ENC_V1_PREFIX) || plaintext.startsWith(ENC_V2_PREFIX)) {
    return plaintext;
  }

  const { key } = getMasterKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const hasAad = typeof aad === 'string' && aad.length > 0;
  if (hasAad) {
    cipher.setAAD(Buffer.from(aad, 'utf8'));
  }
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  const prefix = hasAad ? ENC_V2_PREFIX : ENC_V1_PREFIX;

  return `${prefix}${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

/**
 * Decrypts `enc:v2:` (AAD-authenticated) and `enc:v1:` (legacy backward-compatible) secrets.
 * Gracefully returns legacy plaintext values to support seamless migration.
 */
export function decryptSecret(
  stored: string | null | undefined,
  aad?: string
): string | undefined {
  if (!stored || stored.length === 0) return undefined;

  const isV2 = stored.startsWith(ENC_V2_PREFIX);
  const isV1 = stored.startsWith(ENC_V1_PREFIX);
  if (!isV1 && !isV2) {
    return stored;
  }

  const body = stored.slice(isV2 ? ENC_V2_PREFIX.length : ENC_V1_PREFIX.length);
  const parts = body.split(':');
  if (parts.length !== 3) {
    return undefined;
  }

  const [ivHex, tagHex, cipherHex] = parts;
  try {
    const iv = Buffer.from(ivHex, 'hex');
    const authTag = Buffer.from(tagHex, 'hex');
    const ciphertext = Buffer.from(cipherHex, 'hex');
    if (iv.length !== 12 || authTag.length !== 16) {
      return undefined;
    }

    const { key } = getMasterKey();
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    if (isV2) {
      if (typeof aad !== 'string' || aad.length === 0) {
        return undefined;
      }
      decipher.setAAD(Buffer.from(aad, 'utf8'));
    }
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return decrypted.toString('utf8');
  } catch {
    return undefined;
  }
}

/**
 * Hashes a user password with Node scrypt v2 (N=2^17 in production, N=2^14 in test) + 16-byte random salt.
 */
export function hashPassword(
  password: string,
  opts?: { N?: number; r?: number; p?: number }
): string {
  const N = opts?.N ?? (isTestEnvironment() ? SCRYPT_TEST_N : SCRYPT_PROD_N);
  const r = opts?.r ?? SCRYPT_R;
  const p = opts?.p ?? SCRYPT_P;
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(password, salt, 64, {
    N,
    r,
    p,
    maxmem: SCRYPT_MAXMEM,
  });
  return `${SCRYPT_V2_PREFIX}${N}:${r}:${p}:${salt.toString('hex')}:${derived.toString('hex')}`;
}

function isPowerOfTwo(n: number): boolean {
  return Number.isInteger(n) && n >= 1024 && n <= 262144 && (n & (n - 1)) === 0;
}

/**
 * Verifies a plaintext password against a stored scrypt:v2 or legacy scrypt:v1 hash using timingSafeEqual.
 */
export function verifyPassword(password: string, storedHash: string): boolean {
  if (!password || !storedHash) {
    return false;
  }

  if (storedHash.startsWith(SCRYPT_V2_PREFIX)) {
    const rest = storedHash.slice(SCRYPT_V2_PREFIX.length);
    const parts = rest.split(':');
    if (parts.length !== 5) return false;
    const N = Number(parts[0]);
    const r = Number(parts[1]);
    const p = Number(parts[2]);
    if (!isPowerOfTwo(N) || !Number.isInteger(r) || r < 1 || r > 16 || !Number.isInteger(p) || p < 1 || p > 8) {
      return false;
    }
    try {
      const salt = Buffer.from(parts[3], 'hex');
      const expected = Buffer.from(parts[4], 'hex');
      if (salt.length < 8 || expected.length !== 64) return false;
      const computed = crypto.scryptSync(password, salt, 64, {
        N,
        r,
        p,
        maxmem: SCRYPT_MAXMEM,
      });
      if (computed.length !== expected.length) return false;
      return crypto.timingSafeEqual(computed, expected);
    } catch {
      return false;
    }
  }

  if (storedHash.startsWith(SCRYPT_V1_PREFIX)) {
    const rest = storedHash.slice(SCRYPT_V1_PREFIX.length);
    const parts = rest.split(':');
    if (parts.length !== 2) return false;

    try {
      const salt = Buffer.from(parts[0], 'hex');
      const expected = Buffer.from(parts[1], 'hex');
      if (salt.length < 8 || expected.length !== 64) return false;

      const computed = crypto.scryptSync(password, salt, 64);
      if (computed.length !== expected.length) return false;
      return crypto.timingSafeEqual(computed, expected);
    } catch {
      return false;
    }
  }

  return false;
}

/**
 * Performs a constant-cost dummy scrypt verification for unknown login emails
 * to mitigate timing-based account enumeration.
 */
export function verifyDummyPassword(password: string): void {
  if (!cachedDummyHash) {
    cachedDummyHash = hashPassword('echoform-dummy-timing-guard-not-a-real-password');
  }
  verifyPassword(password || 'x', cachedDummyHash);
}

function getSessionSecret(): Buffer {
  const explicit = process.env.ECHOFORM_SESSION_SECRET?.trim();
  if (explicit && explicit.length > 0) {
    return crypto.createHash('sha256').update(explicit, 'utf8').digest();
  }
  const { key } = getMasterKey();
  return crypto.createHmac('sha256', key).update('echoform-session-signing-v1').digest();
}

/**
 * Returns a domain-separated HMAC-SHA256 key for the tamper-evident audit hash chain.
 */
export function getAuditHmacKey(): Buffer {
  const explicit = process.env.ECHOFORM_AUDIT_HMAC_KEY?.trim();
  if (explicit && explicit.length > 0) {
    return crypto.createHash('sha256').update(explicit, 'utf8').digest();
  }
  const { key } = getMasterKey();
  return crypto.createHmac('sha256', key).update('echoform-audit-chain-hmac-v2').digest();
}

function getOidcStateSecret(): Buffer {
  const { key } = getMasterKey();
  return crypto.createHmac('sha256', key).update('echoform-oidc-state-signing-v1').digest();
}

export function signOidcStateCookie(payload: {
  state: string;
  nonce: string;
  codeVerifier: string;
  exp: number;
}): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', getOidcStateSecret())
    .update(encoded)
    .digest('base64url');
  return `v1.${encoded}.${sig}`;
}

export function verifyOidcStateCookie(
  raw: string | undefined | null
): { state: string; nonce: string; codeVerifier: string; exp: number } | null {
  if (!raw || typeof raw !== 'string') return null;
  const parts = raw.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1' || !parts[1] || !parts[2]) return null;
  try {
    const expected = crypto
      .createHmac('sha256', getOidcStateSecret())
      .update(parts[1])
      .digest('base64url');
    const pBuf = Buffer.from(parts[2], 'utf8');
    const eBuf = Buffer.from(expected, 'utf8');
    if (pBuf.length !== eBuf.length || !crypto.timingSafeEqual(pBuf, eBuf)) return null;
    const decoded = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as {
      state?: unknown;
      nonce?: unknown;
      codeVerifier?: unknown;
      exp?: unknown;
    };
    if (
      typeof decoded.state !== 'string' ||
      typeof decoded.nonce !== 'string' ||
      typeof decoded.codeVerifier !== 'string' ||
      typeof decoded.exp !== 'number'
    ) {
      return null;
    }
    if (decoded.exp <= Math.floor(Date.now() / 1000)) return null;
    return {
      state: decoded.state,
      nonce: decoded.nonce,
      codeVerifier: decoded.codeVerifier,
      exp: decoded.exp,
    };
  } catch {
    return null;
  }
}

export function signSessionToken(
  payload: Omit<SessionTokenPayload, 'iat' | 'exp' | 'idleExp' | 'tv' | 'jti'> & {
    tv?: number;
    jti?: string;
  },
  ttlSeconds = SESSION_ABSOLUTE_TTL_SEC,
  options?: SignSessionTokenOptions
): string {
  const nowSec = options?.nowSec ?? Math.floor(Date.now() / 1000);
  const absExp = options?.absoluteExp ?? nowSec + ttlSeconds;
  const idleTimeoutSec = options?.idleTimeoutSeconds ?? getSessionIdleTimeoutSec();
  const idleExp = Math.min(absExp, nowSec + idleTimeoutSec);

  const fullPayload: SessionTokenPayload = {
    sub: payload.sub,
    email: payload.email,
    name: payload.name,
    role: payload.role,
    tv: typeof payload.tv === 'number' && Number.isInteger(payload.tv) && payload.tv >= 0 ? payload.tv : 0,
    jti: payload.jti || crypto.randomBytes(16).toString('hex'),
    iat: nowSec,
    exp: absExp,
    idleExp,
  };
  const encoded = Buffer.from(JSON.stringify(fullPayload), 'utf8').toString('base64url');
  const signature = crypto
    .createHmac('sha256', getSessionSecret())
    .update(encoded)
    .digest('base64url');

  return `${SESSION_TOKEN_VERSION}.${encoded}.${signature}`;
}

const VALID_ROLES = new Set<UserRole>(['maker', 'checker', 'admin', 'auditor']);

export function verifySessionToken(
  token: string | undefined | null,
  nowSecOverride?: number
): SessionTokenPayload | null {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== SESSION_TOKEN_VERSION) {
    return null;
  }

  const [, encoded, providedSig] = parts;
  if (!encoded || !providedSig) return null;

  try {
    const expectedSig = crypto
      .createHmac('sha256', getSessionSecret())
      .update(encoded)
      .digest('base64url');

    const providedBuf = Buffer.from(providedSig, 'utf8');
    const expectedBuf = Buffer.from(expectedSig, 'utf8');
    if (providedBuf.length !== expectedBuf.length) {
      return null;
    }
    if (!crypto.timingSafeEqual(providedBuf, expectedBuf)) {
      return null;
    }

    const decoded = JSON.parse(
      Buffer.from(encoded, 'base64url').toString('utf8')
    ) as Partial<SessionTokenPayload>;

    if (
      typeof decoded.sub !== 'string' ||
      typeof decoded.email !== 'string' ||
      typeof decoded.name !== 'string' ||
      typeof decoded.role !== 'string' ||
      !VALID_ROLES.has(decoded.role as UserRole) ||
      typeof decoded.exp !== 'number'
    ) {
      return null;
    }

    const nowSec = nowSecOverride ?? Math.floor(Date.now() / 1000);
    if (decoded.exp <= nowSec) {
      return null;
    }
    if (typeof decoded.idleExp === 'number' && decoded.idleExp <= nowSec) {
      return null;
    }

    const tv =
      typeof decoded.tv === 'number' && Number.isInteger(decoded.tv) && decoded.tv >= 0
        ? decoded.tv
        : 0;

    return {
      sub: decoded.sub,
      email: decoded.email,
      name: decoded.name,
      role: decoded.role as UserRole,
      tv,
      jti: typeof decoded.jti === 'string' ? decoded.jti : '',
      iat: typeof decoded.iat === 'number' ? decoded.iat : 0,
      exp: decoded.exp,
      idleExp: typeof decoded.idleExp === 'number' ? decoded.idleExp : decoded.exp,
    };
  } catch {
    return null;
  }
}

export function generateWebhookSecret(): string {
  return `whsec_${crypto.randomBytes(24).toString('hex')}`;
}

export function formatSecretPreview(secret: string): string {
  if (secret.length <= 12) return '****';
  return `${secret.slice(0, 10)}...${secret.slice(-4)}`;
}

export function signWebhookPayload(secret: string, rawBody: string | Buffer): string {
  const digest = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  return `sha256=${digest}`;
}

export function verifyWebhookSignature(
  secret: string,
  rawBody: string | Buffer,
  headerSig: string | undefined | null
): boolean {
  if (!secret || !headerSig || typeof headerSig !== 'string') {
    return false;
  }
  const trimmed = headerSig.trim();
  if (!trimmed.startsWith('sha256=')) {
    return false;
  }

  const expected = signWebhookPayload(secret, rawBody);
  const providedBuf = Buffer.from(trimmed, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (providedBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(providedBuf, expectedBuf);
}
