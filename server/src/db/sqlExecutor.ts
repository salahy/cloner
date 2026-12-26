import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import pg, { type Pool, type PoolClient, type PoolConfig } from 'pg';

const { Pool: PgPool } = pg;

export type SqlDialect = 'sqlite' | 'postgres';

export interface SqlTransactionOptions {
  tenantId?: string;
  actorRole?: string;
}

export interface SqlExecutor {
  readonly dialect: SqlDialect;
  queryOne<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | undefined>;
  queryAll<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  execute(sql: string, params?: unknown[]): Promise<{ changes: number }>;
  execBatch(sql: string): Promise<void>;
  transaction<T>(fn: (tx: SqlExecutor) => Promise<T>, opts?: SqlTransactionOptions): Promise<T>;
  ping(): Promise<void>;
  close(): Promise<void>;
}

/**
 * Redacts credentials from a PostgreSQL connection URL so passwords are never
 * logged or exposed in diagnostics.
 */
export function redactDatabaseUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.password) {
      parsed.password = '***';
    }
    return parsed.toString();
  } catch {
    return 'postgres://***';
  }
}

/**
 * Translates SQLite-style positional `?` bind placeholders into PostgreSQL `$1, $2, ...`
 * placeholders while ignoring `?` inside:
 * - single-quoted string literals (`'...'` with `''` escapes)
 * - double-quoted identifiers (`"..."` with `""` escapes)
 * - SQL line comments (`-- ...\n`)
 * - SQL block comments (`/* ... *\/`)
 * - PostgreSQL dollar-quoted strings (`$$...$$` or `$tag$...$tag$`)
 */
export function translatePlaceholders(sql: string): string {
  let out = '';
  let paramIdx = 0;
  let i = 0;
  const len = sql.length;

  while (i < len) {
    const ch = sql[i];
    const next = i + 1 < len ? sql[i + 1] : '';

    // Single-quoted string literal
    if (ch === "'") {
      out += ch;
      i += 1;
      while (i < len) {
        const c = sql[i];
        out += c;
        i += 1;
        if (c === "'") {
          if (i < len && sql[i] === "'") {
            out += "'";
            i += 1;
          } else {
            break;
          }
        }
      }
      continue;
    }

    // Double-quoted identifier
    if (ch === '"') {
      out += ch;
      i += 1;
      while (i < len) {
        const c = sql[i];
        out += c;
        i += 1;
        if (c === '"') {
          if (i < len && sql[i] === '"') {
            out += '"';
            i += 1;
          } else {
            break;
          }
        }
      }
      continue;
    }

    // Line comment
    if (ch === '-' && next === '-') {
      const nl = sql.indexOf('\n', i + 2);
      if (nl === -1) {
        out += sql.slice(i);
        break;
      }
      out += sql.slice(i, nl + 1);
      i = nl + 1;
      continue;
    }

    // Block comment
    if (ch === '/' && next === '*') {
      const end = sql.indexOf('*/', i + 2);
      if (end === -1) {
        out += sql.slice(i);
        break;
      }
      out += sql.slice(i, end + 2);
      i = end + 2;
      continue;
    }

    // Dollar-quoted string ($tag$...$tag$)
    if (ch === '$') {
      const tagMatch = sql.slice(i).match(/^\$([A-Za-z_][A-Za-z0-9_]*)?\$/);
      if (tagMatch) {
        const delim = tagMatch[0];
        const closeIdx = sql.indexOf(delim, i + delim.length);
        if (closeIdx === -1) {
          out += sql.slice(i);
          break;
        }
        out += sql.slice(i, closeIdx + delim.length);
        i = closeIdx + delim.length;
        continue;
      }
    }

    if (ch === '?') {
      paramIdx += 1;
      out += `$${paramIdx}`;
      i += 1;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

function normalizeSqliteParams(params?: unknown[]): SQLInputValue[] {
  if (!params || params.length === 0) return [];
  return params.map((value): SQLInputValue => {
    if (value === undefined || value === null) return null;
    if (typeof value === 'boolean') return value ? 1 : 0;
    if (
      typeof value === 'string' ||
      typeof value === 'number' ||
      typeof value === 'bigint' ||
      value instanceof Uint8Array
    ) {
      return value;
    }
    return String(value);
  });
}

function normalizePostgresParams(params?: unknown[]): unknown[] {
  if (!params || params.length === 0) return [];
  return params.map((value) => (value === undefined ? null : value));
}

// ==================== SQLITE EXECUTOR ====================

class SqliteTxExecutor implements SqlExecutor {
  public readonly dialect: SqlDialect = 'sqlite';

  constructor(
    private readonly db: DatabaseSync,
    private readonly depth: number,
    private readonly txStorage: AsyncLocalStorage<SqliteTxExecutor>
  ) {}

  public async queryOne<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[]
  ): Promise<T | undefined> {
    const row = this.db.prepare(sql).get(...normalizeSqliteParams(params));
    return row as T | undefined;
  }

  public async queryAll<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[]
  ): Promise<T[]> {
    const rows = this.db.prepare(sql).all(...normalizeSqliteParams(params));
    return rows as T[];
  }

  public async execute(sql: string, params?: unknown[]): Promise<{ changes: number }> {
    const res = this.db.prepare(sql).run(...normalizeSqliteParams(params));
    return { changes: Number(res.changes ?? 0) };
  }

  public async execBatch(sql: string): Promise<void> {
    this.db.exec(sql);
  }

  public async transaction<T>(
    fn: (tx: SqlExecutor) => Promise<T>,
    _opts?: SqlTransactionOptions
  ): Promise<T> {
    const sp = `sp_${this.depth}`;
    this.db.exec(`SAVEPOINT ${sp}`);
    const child = new SqliteTxExecutor(this.db, this.depth + 1, this.txStorage);
    try {
      const result = await this.txStorage.run(child, () => fn(child));
      this.db.exec(`RELEASE SAVEPOINT ${sp}`);
      return result;
    } catch (err) {
      try {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
        this.db.exec(`RELEASE SAVEPOINT ${sp}`);
      } catch {
        // Ignore secondary rollback errors
      }
      throw err;
    }
  }

  public async ping(): Promise<void> {
    const row = await this.queryOne<{ ok?: unknown }>('SELECT 1 AS ok');
    if (Number(row?.ok ?? 0) !== 1) {
      throw new Error('SQLite health ping returned unexpected result.');
    }
  }

  public async close(): Promise<void> {
    // Scoped transaction executors do not own the underlying DatabaseSync lifecycle.
  }
}

export class SqliteExecutor implements SqlExecutor {
  public readonly dialect: SqlDialect = 'sqlite';
  public readonly dbPath: string;
  private readonly db: DatabaseSync;
  private readonly txStorage = new AsyncLocalStorage<SqliteTxExecutor>();
  private mutexTail: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath, {
      enableForeignKeyConstraints: true,
    });
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    if (dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
      this.db.exec('PRAGMA synchronous = NORMAL;');
    }
  }

  private async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.mutexTail;
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.mutexTail = previous.then(() => current);
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  public async queryOne<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[]
  ): Promise<T | undefined> {
    const activeTx = this.txStorage.getStore();
    if (activeTx) {
      return activeTx.queryOne<T>(sql, params);
    }
    return this.runExclusive(async () => {
      const row = this.db.prepare(sql).get(...normalizeSqliteParams(params));
      return row as T | undefined;
    });
  }

  public async queryAll<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[]
  ): Promise<T[]> {
    const activeTx = this.txStorage.getStore();
    if (activeTx) {
      return activeTx.queryAll<T>(sql, params);
    }
    return this.runExclusive(async () => {
      const rows = this.db.prepare(sql).all(...normalizeSqliteParams(params));
      return rows as T[];
    });
  }

  public async execute(sql: string, params?: unknown[]): Promise<{ changes: number }> {
    const activeTx = this.txStorage.getStore();
    if (activeTx) {
      return activeTx.execute(sql, params);
    }
    return this.runExclusive(async () => {
      const res = this.db.prepare(sql).run(...normalizeSqliteParams(params));
      return { changes: Number(res.changes ?? 0) };
    });
  }

  public async execBatch(sql: string): Promise<void> {
    const activeTx = this.txStorage.getStore();
    if (activeTx) {
      return activeTx.execBatch(sql);
    }
    return this.runExclusive(async () => {
      this.db.exec(sql);
    });
  }

  public async transaction<T>(
    fn: (tx: SqlExecutor) => Promise<T>,
    opts?: SqlTransactionOptions
  ): Promise<T> {
    const activeTx = this.txStorage.getStore();
    if (activeTx) {
      return activeTx.transaction(fn, opts);
    }
    return this.runExclusive(async () => {
      this.db.exec('BEGIN IMMEDIATE');
      const tx = new SqliteTxExecutor(this.db, 1, this.txStorage);
      try {
        const result = await this.txStorage.run(tx, () => fn(tx));
        this.db.exec('COMMIT');
        return result;
      } catch (err) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          // Ignore rollback errors if transaction was already aborted
        }
        throw err;
      }
    });
  }

  public async ping(): Promise<void> {
    const row = await this.queryOne<{ ok?: unknown }>('SELECT 1 AS ok');
    if (Number(row?.ok ?? 0) !== 1) {
      throw new Error('SQLite health ping returned unexpected result.');
    }
  }

  public async close(): Promise<void> {
    if (this.closed) return;
    await this.runExclusive(async () => {
      if (this.closed) return;
      this.closed = true;
      this.db.close();
    });
  }
}

// ==================== POSTGRESQL EXECUTOR ====================

export interface PostgresExecutorOptions {
  connectionString: string;
  tenantId?: string;
  statementTimeoutMs?: number;
  maxPoolSize?: number;
  idleTimeoutMs?: number;
  connectionTimeoutMs?: number;
}

function resolvePostgresSslConfig(connectionString: string): PoolConfig['ssl'] {
  let urlSslMode = '';
  try {
    const parsed = new URL(connectionString);
    urlSslMode = parsed.searchParams.get('sslmode')?.trim().toLowerCase() ?? '';
  } catch {
    // ignore invalid URL parse; pg will validate connectionString
  }

  const envSslMode = process.env.PGSSLMODE?.trim().toLowerCase() ?? '';
  const effectiveMode = urlSslMode || envSslMode;

  if (!effectiveMode || effectiveMode === 'disable') {
    return false;
  }

  const rootCertPath = process.env.PGSSLROOTCERT?.trim();
  const ca = rootCertPath && fs.existsSync(rootCertPath) ? fs.readFileSync(rootCertPath, 'utf8') : undefined;

  if (effectiveMode === 'verify-full' || effectiveMode === 'verify-ca') {
    return {
      rejectUnauthorized: true,
      ...(ca ? { ca } : {}),
    };
  }

  // require / prefer / allow / no-verify
  return {
    rejectUnauthorized: false,
    ...(ca ? { ca } : {}),
  };
}

function parsePositiveIntEnv(raw: string | undefined, fallback: number, min: number, max: number): number {
  const trimmed = raw?.trim();
  if (!trimmed) return fallback;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(parsed)));
}

class PostgresTxExecutor implements SqlExecutor {
  public readonly dialect: SqlDialect = 'postgres';

  constructor(
    private readonly client: PoolClient,
    private readonly depth: number,
    private readonly txStorage: AsyncLocalStorage<PostgresTxExecutor>,
    private readonly defaultTenantId: string
  ) {}

  public async queryOne<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[]
  ): Promise<T | undefined> {
    const pgSql = translatePlaceholders(sql);
    const res = await this.client.query(pgSql, normalizePostgresParams(params));
    return res.rows[0] as T | undefined;
  }

  public async queryAll<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[]
  ): Promise<T[]> {
    const pgSql = translatePlaceholders(sql);
    const res = await this.client.query(pgSql, normalizePostgresParams(params));
    return res.rows as T[];
  }

  public async execute(sql: string, params?: unknown[]): Promise<{ changes: number }> {
    const pgSql = translatePlaceholders(sql);
    const res = await this.client.query(pgSql, normalizePostgresParams(params));
    return { changes: res.rowCount ?? 0 };
  }

  public async execBatch(sql: string): Promise<void> {
    await this.client.query(sql);
  }

  public async transaction<T>(
    fn: (tx: SqlExecutor) => Promise<T>,
    opts?: SqlTransactionOptions
  ): Promise<T> {
    const sp = `sp_${this.depth}`;
    await this.client.query(`SAVEPOINT ${sp}`);
    const child = new PostgresTxExecutor(
      this.client,
      this.depth + 1,
      this.txStorage,
      this.defaultTenantId
    );
    try {
      if (opts?.tenantId !== undefined) {
        await this.client.query(
          `SELECT set_config('app.current_tenant_id', $1, true), set_config('app.tenant_id', $1, true)`,
          [opts.tenantId]
        );
      }
      if (opts?.actorRole !== undefined) {
        await this.client.query(
          `SELECT set_config('app.current_actor_role', $1, true), set_config('app.actor_role', $1, true)`,
          [opts.actorRole]
        );
      }
      const result = await this.txStorage.run(child, () => fn(child));
      await this.client.query(`RELEASE SAVEPOINT ${sp}`);
      return result;
    } catch (err) {
      try {
        await this.client.query(`ROLLBACK TO SAVEPOINT ${sp}`);
        await this.client.query(`RELEASE SAVEPOINT ${sp}`);
      } catch {
        // Ignore secondary rollback errors
      }
      throw err;
    }
  }

  public async ping(): Promise<void> {
    const res = await this.client.query('SELECT 1 AS ok');
    if (Number(res.rows[0]?.ok ?? 0) !== 1) {
      throw new Error('PostgreSQL health ping returned unexpected result.');
    }
  }

  public async close(): Promise<void> {
    // Scoped transaction executors do not own the underlying Pool lifecycle.
  }
}

export class PostgresExecutor implements SqlExecutor {
  public readonly dialect: SqlDialect = 'postgres';
  public readonly redactedUrl: string;
  public readonly defaultTenantId: string;
  private readonly pool: Pool;
  private readonly statementTimeoutMs: number;
  private readonly txStorage = new AsyncLocalStorage<PostgresTxExecutor>();
  private readonly configuredClients = new WeakSet<PoolClient>();
  private closed = false;

  constructor(options: PostgresExecutorOptions) {
    this.redactedUrl = redactDatabaseUrl(options.connectionString);
    this.defaultTenantId =
      options.tenantId?.trim() ||
      process.env.ECHOFORM_TENANT_ID?.trim() ||
      'ten_default';
    this.statementTimeoutMs =
      options.statementTimeoutMs ??
      parsePositiveIntEnv(
        process.env.ECHOFORM_PG_STATEMENT_TIMEOUT_MS ?? process.env.PGSTATEMENT_TIMEOUT_MS,
        30_000,
        1_000,
        600_000
      );

    const maxPoolSize =
      options.maxPoolSize ??
      parsePositiveIntEnv(
        process.env.ECHOFORM_PG_POOL_MAX ?? process.env.PGPOOL_MAX,
        20,
        1,
        200
      );

    const ssl = resolvePostgresSslConfig(options.connectionString);
    const poolConfig: PoolConfig = {
      connectionString: options.connectionString,
      max: maxPoolSize,
      idleTimeoutMillis: options.idleTimeoutMs ?? 30_000,
      connectionTimeoutMillis: options.connectionTimeoutMs ?? 10_000,
      statement_timeout: this.statementTimeoutMs,
      ...(ssl ? { ssl } : {}),
    };

    this.pool = new PgPool(poolConfig);
    this.pool.on('error', (err) => {
      console.error(
        JSON.stringify({
          level: 'error',
          type: 'postgres_pool_error',
          ts: new Date().toISOString(),
          endpoint: this.redactedUrl,
          message: err instanceof Error ? err.message : String(err),
        })
      );
    });
  }

  private async ensureClientConfigured(client: PoolClient): Promise<void> {
    if (this.configuredClients.has(client)) return;
    await client.query(`SET statement_timeout = ${Math.floor(this.statementTimeoutMs)}`);
    await client.query(
      `SELECT
         set_config('app.current_tenant_id', $1, false),
         set_config('app.tenant_id', $1, false),
         set_config('app.current_actor_role', '', false),
         set_config('app.actor_role', '', false)`,
      [this.defaultTenantId]
    );
    this.configuredClients.add(client);
  }

  private async withClient<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await this.ensureClientConfigured(client);
      return await fn(client);
    } finally {
      client.release();
    }
  }

  public async queryOne<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[]
  ): Promise<T | undefined> {
    const activeTx = this.txStorage.getStore();
    if (activeTx) {
      return activeTx.queryOne<T>(sql, params);
    }
    const pgSql = translatePlaceholders(sql);
    return this.withClient(async (client) => {
      const res = await client.query(pgSql, normalizePostgresParams(params));
      return res.rows[0] as T | undefined;
    });
  }

  public async queryAll<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[]
  ): Promise<T[]> {
    const activeTx = this.txStorage.getStore();
    if (activeTx) {
      return activeTx.queryAll<T>(sql, params);
    }
    const pgSql = translatePlaceholders(sql);
    return this.withClient(async (client) => {
      const res = await client.query(pgSql, normalizePostgresParams(params));
      return res.rows as T[];
    });
  }

  public async execute(sql: string, params?: unknown[]): Promise<{ changes: number }> {
    const activeTx = this.txStorage.getStore();
    if (activeTx) {
      return activeTx.execute(sql, params);
    }
    const pgSql = translatePlaceholders(sql);
    return this.withClient(async (client) => {
      const res = await client.query(pgSql, normalizePostgresParams(params));
      return { changes: res.rowCount ?? 0 };
    });
  }

  public async execBatch(sql: string): Promise<void> {
    const activeTx = this.txStorage.getStore();
    if (activeTx) {
      return activeTx.execBatch(sql);
    }
    await this.withClient(async (client) => {
      await client.query(sql);
    });
  }

  public async transaction<T>(
    fn: (tx: SqlExecutor) => Promise<T>,
    opts?: SqlTransactionOptions
  ): Promise<T> {
    const activeTx = this.txStorage.getStore();
    if (activeTx) {
      return activeTx.transaction(fn, opts);
    }
    const client = await this.pool.connect();
    let releaseDestroy = false;
    try {
      await this.ensureClientConfigured(client);
      await client.query('BEGIN');

      const tenantId = opts?.tenantId !== undefined ? opts.tenantId : this.defaultTenantId;
      const actorRole = opts?.actorRole !== undefined ? opts.actorRole : '';
      await client.query(
        `SELECT
           set_config('app.current_tenant_id', $1, true),
           set_config('app.tenant_id', $1, true),
           set_config('app.current_actor_role', $2, true),
           set_config('app.actor_role', $2, true)`,
        [tenantId, actorRole]
      );

      const tx = new PostgresTxExecutor(client, 1, this.txStorage, this.defaultTenantId);
      const result = await this.txStorage.run(tx, () => fn(tx));
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        releaseDestroy = true;
      }
      throw err;
    } finally {
      client.release(releaseDestroy);
    }
  }

  public async ping(): Promise<void> {
    const row = await this.queryOne<{ ok?: unknown }>('SELECT 1 AS ok');
    if (Number(row?.ok ?? 0) !== 1) {
      throw new Error('PostgreSQL health ping returned unexpected result.');
    }
  }

  public async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.pool.end();
  }
}
