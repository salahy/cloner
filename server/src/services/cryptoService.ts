import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { UserRole } from '@cloner/shared';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SERVER_ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_MASTER_KEY_FILE = path.resolve(SERVER_ROOT, 'data', '.master.key');

const ENC_PREFIX = 'enc:v1:';
const SCRYPT_PREFIX = 'scrypt:v1:';
const SESSION_TOKEN_VERSION = 'v1';

export interface SessionTokenPayload {
  sub: string;
  email: string;
  name: string;
  role: UserRole;
  iat: number;
  exp: number;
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
let warnedProductionAutoKey = false;

function isTestEnvironment(): boolean {
  return process.env.NODE_ENV === 'test' || Boolean(process.env.VITEST);
}

function parseMasterKeyInput(raw: string): Buffer {
  const trimmed = raw.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }
  try {
    const b64 = Buffer.from(trimmed, 'base64');
    if (b64.length === 32 && b64.toString('base64').replace(/=+$/, '') === trimmed.replace(/=+$/, '')) {
      return b64;
    }
  } catch {
    // Fall through to scrypt derivation
  }
  return crypto.scryptSync(trimmed, 'echoform-master-key-salt-v1', 32);
}

export function getMasterKey(): { key: Buffer; source: 'env' | 'file' | 'ephemeral' } {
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

  if (cachedFallbackKey && cachedFallbackSource) {
    return { key: cachedFallbackKey, source: cachedFallbackSource };
  }

  if (isTestEnvironment() || process.env.CLONER_DB_PATH === ':memory:') {
    cachedFallbackKey = crypto.randomBytes(32);
    cachedFallbackSource = 'ephemeral';
    return { key: cachedFallbackKey, source: 'ephemeral' };
  }

  if (process.env.NODE_ENV === 'production' && !warnedProductionAutoKey) {
    warnedProductionAutoKey = true;
    console.warn(
      '[Echoform Security] ECHOFORM_MASTER_KEY is not set in production. Falling back to local file-backed key; configure ECHOFORM_MASTER_KEY via secrets manager for production deployments.'
    );
  }

  const keyFilePath = process.env.ECHOFORM_MASTER_KEY_FILE?.trim() || DEFAULT_MASTER_KEY_FILE;
  try {
    if (fs.existsSync(keyFilePath)) {
      const existing = fs.readFileSync(keyFilePath, 'utf8').trim();
      if (existing.length > 0) {
        cachedFallbackKey = parseMasterKeyInput(existing);
        cachedFallbackSource = 'file';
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
    return { key: cachedFallbackKey, source: 'file' };
  } catch {
    cachedFallbackKey = crypto.randomBytes(32);
    cachedFallbackSource = 'ephemeral';
    return { key: cachedFallbackKey, source: 'ephemeral' };
  }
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
  return typeof value === 'string' && value.startsWith(ENC_PREFIX);
}

/**
 * Encrypts sensitive strings at rest using AES-256-GCM.
 * Output format: `enc:v1:<ivHex>:<tagHex>:<cipherHex>`
 */
export function encryptSecret(plaintext: string): string {
  if (!plaintext) return '';
  if (plaintext.startsWith(ENC_PREFIX)) return plaintext;

  const { key } = getMasterKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return `${ENC_PREFIX}${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

/**
 * Decrypts `enc:v1:<ivHex>:<tagHex>:<cipherHex>` secrets.
 * Gracefully returns legacy plaintext values to support seamless migration.
 */
export function decryptSecret(stored: string | null | undefined): string | undefined {
  if (!stored || stored.length === 0) return undefined;
  if (!stored.startsWith(ENC_PREFIX)) {
    return stored;
  }

  const body = stored.slice(ENC_PREFIX.length);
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
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return decrypted.toString('utf8');
  } catch {
    return undefined;
  }
}

/**
 * Hashes a user password with Node scrypt + random 16-byte salt.
 */
export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(password, salt, 64);
  return `${SCRYPT_PREFIX}${salt.toString('hex')}:${derived.toString('hex')}`;
}

/**
 * Verifies a plaintext password against a stored scrypt hash using timingSafeEqual.
 */
export function verifyPassword(password: string, storedHash: string): boolean {
  if (!password || !storedHash || !storedHash.startsWith(SCRYPT_PREFIX)) {
    return false;
  }
  const rest = storedHash.slice(SCRYPT_PREFIX.length);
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

function getSessionSecret(): Buffer {
  const explicit = process.env.ECHOFORM_SESSION_SECRET?.trim();
  if (explicit && explicit.length > 0) {
    return crypto.createHash('sha256').update(explicit, 'utf8').digest();
  }
  const { key } = getMasterKey();
  return crypto.createHmac('sha256', key).update('echoform-session-signing-v1').digest();
}

export function signSessionToken(
  payload: Omit<SessionTokenPayload, 'iat' | 'exp'>,
  ttlSeconds = 60 * 60 * 24 * 7
): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const fullPayload: SessionTokenPayload = {
    ...payload,
    iat: nowSec,
    exp: nowSec + ttlSeconds,
  };
  const encoded = Buffer.from(JSON.stringify(fullPayload), 'utf8').toString('base64url');
  const signature = crypto
    .createHmac('sha256', getSessionSecret())
    .update(encoded)
    .digest('base64url');

  return `${SESSION_TOKEN_VERSION}.${encoded}.${signature}`;
}

const VALID_ROLES = new Set<UserRole>(['maker', 'checker', 'admin', 'auditor']);

export function verifySessionToken(token: string | undefined | null): SessionTokenPayload | null {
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

    if (decoded.exp <= Math.floor(Date.now() / 1000)) {
      return null;
    }

    return {
      sub: decoded.sub,
      email: decoded.email,
      name: decoded.name,
      role: decoded.role as UserRole,
      iat: typeof decoded.iat === 'number' ? decoded.iat : 0,
      exp: decoded.exp,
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
