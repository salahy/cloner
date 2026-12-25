import type { EnterpriseConnector } from '@cloner/shared';

interface CachedVaultSecret {
  value: string;
  expiresAt: number;
}

const CACHE_TTL_MS = 60_000;
const secretCache = new Map<string, CachedVaultSecret>();

function parseVaultPath(vaultUri: string): { mount: string; secretPath: string } | null {
  const trimmed = vaultUri.trim();
  if (!trimmed.startsWith('vault://')) return null;
  const withoutScheme = trimmed.slice('vault://'.length).replace(/^\/+/, '');
  const slashIdx = withoutScheme.indexOf('/');
  if (slashIdx <= 0) return null;
  const mount = withoutScheme.slice(0, slashIdx).replace(/[^a-zA-Z0-9_-]/g, '');
  const secretPath = withoutScheme.slice(slashIdx + 1).replace(/^\/+/, '');
  if (!mount || !secretPath || secretPath.includes('..')) return null;
  return { mount, secretPath };
}

/**
 * Resolves a connector secret from HashiCorp Vault KV v2 when VAULT_ADDR and VAULT_TOKEN
 * are configured in the environment. Falls back cleanly to the AES-256-GCM decrypted
 * local SQLite secret if Vault env vars are unset or unreachable.
 */
export async function resolveConnectorSecret(
  connector: EnterpriseConnector,
  localDecryptedSecret?: string
): Promise<string | undefined> {
  const vaultAddr = process.env.VAULT_ADDR?.trim();
  const vaultToken = process.env.VAULT_TOKEN?.trim();
  if (!vaultAddr || !vaultToken || !connector.vaultSecretPath.startsWith('vault://')) {
    return localDecryptedSecret;
  }

  const parsed = parseVaultPath(connector.vaultSecretPath);
  if (!parsed) {
    return localDecryptedSecret;
  }

  const cacheKey = `${connector.id}:${connector.vaultSecretPath}`;
  const cached = secretCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }

  let baseUrl: URL;
  try {
    baseUrl = new URL(vaultAddr);
    if (baseUrl.protocol !== 'https:' && baseUrl.protocol !== 'http:') {
      return localDecryptedSecret;
    }
  } catch {
    return localDecryptedSecret;
  }

  const endpoint = `${baseUrl.toString().replace(/\/$/, '')}/v1/${parsed.mount}/data/${parsed.secretPath}`;
  try {
    const res = await fetch(endpoint, {
      method: 'GET',
      redirect: 'error',
      headers: {
        'X-Vault-Token': vaultToken,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(3_000),
    });
    if (!res.ok) {
      return localDecryptedSecret;
    }

    const body = (await res.json()) as {
      data?: {
        data?: {
          token?: string;
          secret?: string;
          api_key?: string;
          value?: string;
        };
      };
    };
    const kv = body?.data?.data;
    const resolved =
      (typeof kv?.token === 'string' && kv.token) ||
      (typeof kv?.secret === 'string' && kv.secret) ||
      (typeof kv?.api_key === 'string' && kv.api_key) ||
      (typeof kv?.value === 'string' && kv.value) ||
      undefined;

    if (resolved) {
      secretCache.set(cacheKey, {
        value: resolved,
        expiresAt: Date.now() + CACHE_TTL_MS,
      });
      return resolved;
    }
    return localDecryptedSecret;
  } catch {
    return localDecryptedSecret;
  }
}
