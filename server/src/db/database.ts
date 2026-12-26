import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type {
  AIProviderId,
  AgentArchetype,
  AgentBlueprintStep,
  AgentCapability,
  AgentChatCitation,
  AgentChatMessage,
  AgentKnowledgeDoc,
  AgentLifecycleStage,
  AgentMemoryItem,
  AgentRun,
  AgentSpec,
  AuditLogEntry,
  AuthUser,
  ClarificationQuestion,
  ConnectorAuthType,
  ConnectorCategory,
  ConnectorRiskTier,
  CreateConnectorPayload,
  DesktopWorkerJob,
  EnterpriseConnector,
  GovernancePolicy,
  HandoffPackage,
  LiveSandboxState,
  MediaAsset,
  MediaKind,
  PendingApprovalItem,
  PlatformType,
  ProviderSettings,
  RecordingSession,
  RecordingSessionSummary,
  RetentionRunSummary,
  SandboxComplianceCase,
  SandboxMailMessage,
  SandboxReconEntry,
  SandboxWireRecord,
  SecurityGovernanceConfig,
  SessionStage,
  SessionStatus,
  StepMarker,
  TranscriptSegment,
  UpdateConnectorPayload,
  UpdateSettingsPayload,
  UserRole,
  WebhookConfigInfo,
  WorkerTokenSummary,
  WorkflowAnalysis,
} from '@cloner/shared';
import {
  buildDefaultSecurityConfig,
  ensureEnterpriseSeeded,
} from '../services/enterpriseSeed.js';
import {
  decryptSecret,
  encryptSecret,
  formatSecretPreview,
} from '../services/cryptoService.js';
import {
  PostgresExecutor,
  SqliteExecutor,
  type SqlDialect,
  type SqlExecutor,
  type SqlTransactionOptions,
} from './sqlExecutor.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SERVER_ROOT = path.resolve(__dirname, '..', '..');

export const DEFAULT_WORKER_LEASE_MS = 60_000;

export interface InternalSettings {
  activeProvider: AIProviderId;
  privacyMode: 'local_only' | 'redacted_cloud' | 'standard_cloud';
  geminiApiKey?: string;
  openaiApiKey?: string;
  anthropicApiKey?: string;
  geminiModel: string;
  openaiModel: string;
  anthropicModel: string;
  captureKeyframeIntervalSec: number;
  speechLanguage: string;
  smtpHost?: string;
  smtpPort?: number;
  smtpUser?: string;
  smtpPass?: string;
  smtpFrom?: string;
  updatedAt: string;
}

export interface DatabaseOptions {
  dbPath?: string;
  uploadsDir?: string;
  /** Optional PostgreSQL connection URL (overrides DATABASE_URL env). Pass `""` to force SQLite. */
  databaseUrl?: string;
  /** Optional tenant ID for PostgreSQL RLS context (defaults to ECHOFORM_TENANT_ID or "ten_default"). */
  tenantId?: string;
}

/** AuthUser as stored (safe to return from list endpoints). */
export type DbAuthUser = AuthUser & { mustChangePassword: boolean };

/** Single-user lookup including credential/session-revocation material. Never serialize. */
export type DbAuthUserWithSecrets = DbAuthUser & { passwordHash: string; tokenVersion: number };

export interface RunRuntimeState {
  initiatedById?: string;
  blueprintSnapshot?: AgentBlueprintStep[];
  executionContext?: Record<string, unknown>;
  deadlineAt?: string;
  waitingJobId?: string | null;
}

export type ClaimWorkerJobResult =
  | { outcome: 'claimed'; job: DesktopWorkerJob }
  | { outcome: 'not_found' }
  | { outcome: 'conflict'; reason: string; job: DesktopWorkerJob };

export type CompleteWorkerJobResult =
  | { outcome: 'completed'; job: DesktopWorkerJob; idempotent?: boolean }
  | { outcome: 'not_found' }
  | { outcome: 'conflict'; reason: string; job: DesktopWorkerJob };

export interface WorkerQueueStats {
  queued: number;
  claimed: number;
  expiredLeases: number;
  failed: number;
  completed: number;
  total: number;
}

function nowIso(): string {
  return new Date().toISOString();
}

let monotonicIdCounter = 0;

export function createId(prefix: string): string {
  monotonicIdCounter = (monotonicIdCounter + 1) & 0xffff;
  const tsHex = Date.now().toString(16).padStart(12, '0');
  const seqHex = monotonicIdCounter.toString(16).padStart(4, '0');
  const randHex = crypto.randomBytes(4).toString('hex');
  return `${prefix}_${tsHex}${seqHex}${randHex}`;
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (raw === null || raw === undefined) return fallback;
  if (typeof raw === 'string') {
    if (!raw) return fallback;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }
  if (typeof raw === 'object') {
    return raw as T;
  }
  return fallback;
}

function asString(val: unknown, fallback = ''): string {
  if (typeof val === 'string') return val;
  if (val instanceof Date) return val.toISOString();
  return fallback;
}

function asOptionalString(val: unknown): string | undefined {
  if (typeof val === 'string' && val.length > 0) return val;
  if (val instanceof Date) return val.toISOString();
  return undefined;
}

function asNumber(val: unknown, fallback = 0): number {
  if (typeof val === 'number') return Number.isFinite(val) ? val : fallback;
  if (typeof val === 'bigint') return Number(val);
  if (typeof val === 'string' && val.trim() !== '') {
    const parsed = Number(val);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function asOptionalNumber(val: unknown): number | undefined {
  if (typeof val === 'number') return Number.isFinite(val) ? val : undefined;
  if (typeof val === 'bigint') return Number(val);
  if (typeof val === 'string' && val.trim() !== '') {
    const parsed = Number(val);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function resolvePostgresSchemaPath(): string {
  const candidates = [
    path.resolve(SERVER_ROOT, 'db', 'postgres-schema.sql'),
    path.resolve(process.cwd(), 'server', 'db', 'postgres-schema.sql'),
    path.resolve(process.cwd(), 'db', 'postgres-schema.sql'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    `Unable to locate PostgreSQL schema file postgres-schema.sql (checked: ${candidates.join(', ')}).`
  );
}

export class ClonerDatabase {
  public readonly dialect: SqlDialect;
  public readonly dbPath: string;
  public readonly uploadsDir: string;
  public readonly sql: SqlExecutor;
  private initialized = false;
  private initPromise: Promise<void> | null = null;

  constructor(options: DatabaseOptions = {}) {
    this.uploadsDir =
      options.uploadsDir ??
      process.env.CLONER_UPLOADS_DIR ??
      path.resolve(SERVER_ROOT, 'uploads');
    fs.mkdirSync(this.uploadsDir, { recursive: true });

    const explicitDatabaseUrl =
      options.databaseUrl !== undefined ? options.databaseUrl.trim() : undefined;
    const effectiveDatabaseUrl =
      explicitDatabaseUrl !== undefined
        ? explicitDatabaseUrl || undefined
        : options.dbPath !== undefined
          ? undefined
          : process.env.DATABASE_URL?.trim() || undefined;

    if (effectiveDatabaseUrl) {
      const pgExecutor = new PostgresExecutor({
        connectionString: effectiveDatabaseUrl,
        tenantId: options.tenantId,
      });
      this.dialect = 'postgres';
      this.dbPath = pgExecutor.redactedUrl;
      this.sql = pgExecutor;
    } else {
      const sqlitePath =
        options.dbPath ??
        process.env.CLONER_DB_PATH ??
        path.resolve(SERVER_ROOT, 'data', 'cloner.sqlite');
      const sqliteExecutor = new SqliteExecutor(sqlitePath);
      this.dialect = 'sqlite';
      this.dbPath = sqlitePath;
      this.sql = sqliteExecutor;
    }
  }

  public static async open(options: DatabaseOptions = {}): Promise<ClonerDatabase> {
    const db = new ClonerDatabase(options);
    await db.init();
    return db;
  }

  public async init(): Promise<void> {
    if (this.initialized) return;
    if (!this.initPromise) {
      this.initPromise = (async () => {
        if (this.dialect === 'postgres') {
          await this.initializePostgresSchema();
        } else {
          await this.initializeSqliteSchema();
        }
        await this.ensureDefaultSettings();
        await this.reconcileStaleRuns('Server restarted while run was in progress');
        await ensureEnterpriseSeeded(this);
        this.initialized = true;
      })().catch((err) => {
        this.initPromise = null;
        throw err;
      });
    }
    await this.initPromise;
  }

  public async close(): Promise<void> {
    await this.sql.close();
  }

  public async ping(): Promise<boolean> {
    try {
      await this.sql.ping();
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Acquires a transaction-scoped advisory lock on PostgreSQL so concurrent HA nodes
   * append to the HMAC-SHA256 audit chain strictly sequentially without seq collisions.
   */
  public async acquireAuditChainLock(): Promise<void> {
    if (this.dialect !== 'postgres') return;
    await this.sql.queryOne(
      `SELECT pg_advisory_xact_lock(
         hashtext('echoform_audit_chain:' || COALESCE(NULLIF(current_setting('app.current_tenant_id', true), ''), 'ten_default'))
       ) AS locked`
    );
  }

  private async initializePostgresSchema(): Promise<void> {
    const schemaPath = resolvePostgresSchemaPath();
    const schemaSql = fs.readFileSync(schemaPath, 'utf8');
    try {
      await this.sql.execBatch(schemaSql);
    } catch (err) {
      const pgCode =
        typeof err === 'object' && err !== null && 'code' in err
          ? String((err as { code?: unknown }).code)
          : '';
      // If connected as least-privilege non-owner role (e.g. `echoform_app`), DDL fails with 42501;
      // allow startup if a DBA already applied the schema and core tables are present.
      if (pgCode === '42501') {
        const row = await this.sql.queryOne<{ count?: unknown }>(
          `SELECT COUNT(*) AS count
           FROM information_schema.tables
           WHERE table_schema = 'public'
             AND table_name IN (
               'sessions', 'users', 'agents', 'agent_runs',
               'audit_logs', 'worker_tokens', 'retention_runs'
             )`
        );
        if (asNumber(row?.count, 0) >= 7) {
          return;
        }
      }
      throw err;
    }
  }

  private async ensureColumn(table: string, column: string, definition: string): Promise<void> {
    const cols = await this.sql.queryAll<Record<string, unknown>>(`PRAGMA table_info(${table})`);
    if (!cols.some((c) => asString(c.name) === column)) {
      await this.sql.execBatch(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  private async initializeSqliteSchema(): Promise<void> {
    await this.sql.execBatch('PRAGMA foreign_keys = ON;');

    await this.sql.execBatch(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        platform TEXT NOT NULL,
        stage TEXT NOT NULL DEFAULT 'capture',
        status TEXT NOT NULL DEFAULT 'recording',
        duration_ms INTEGER NOT NULL DEFAULT 0,
        agent_id TEXT,
        recorded_by TEXT,
        handoff_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS media_assets (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        filename TEXT NOT NULL,
        original_name TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        url TEXT NOT NULL,
        duration_ms INTEGER,
        timestamp_ms INTEGER,
        label TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_media_assets_session
        ON media_assets(session_id, timestamp_ms, created_at);

      CREATE TABLE IF NOT EXISTS transcript_segments (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        start_ms INTEGER NOT NULL,
        end_ms INTEGER NOT NULL,
        text TEXT NOT NULL,
        speaker TEXT NOT NULL DEFAULT 'user',
        source TEXT NOT NULL DEFAULT 'manual'
      );

      CREATE INDEX IF NOT EXISTS idx_transcript_session
        ON transcript_segments(session_id, start_ms);

      CREATE TABLE IF NOT EXISTS step_markers (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        timestamp_ms INTEGER NOT NULL,
        label TEXT NOT NULL,
        note TEXT,
        app_context TEXT,
        window_title TEXT,
        process_name TEXT,
        ui_control TEXT,
        hotkey TEXT,
        keyframe_url TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_markers_session
        ON step_markers(session_id, timestamp_ms);

      CREATE TABLE IF NOT EXISTS workflow_analyses (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL UNIQUE REFERENCES sessions(id) ON DELETE CASCADE,
        summary TEXT NOT NULL,
        goal_statement TEXT NOT NULL,
        detected_platform TEXT NOT NULL,
        provider_used TEXT NOT NULL,
        steps_json TEXT NOT NULL,
        detected_apps_json TEXT NOT NULL,
        detected_variables_json TEXT NOT NULL,
        ambiguities_json TEXT NOT NULL,
        estimated_time_saved_minutes INTEGER NOT NULL DEFAULT 15,
        automation_feasibility TEXT NOT NULL DEFAULT 'high',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS clarification_questions (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        round INTEGER NOT NULL DEFAULT 1,
        order_index INTEGER NOT NULL DEFAULT 0,
        category TEXT NOT NULL,
        question TEXT NOT NULL,
        why_asking TEXT NOT NULL,
        suggested_options_json TEXT NOT NULL,
        required INTEGER NOT NULL DEFAULT 1,
        answer TEXT,
        answer_audio_url TEXT,
        answered_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_questions_session
        ON clarification_questions(session_id, round, order_index);

      CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        name TEXT NOT NULL,
        codename TEXT NOT NULL,
        tagline TEXT NOT NULL,
        description TEXT NOT NULL,
        archetype TEXT,
        avatar_color TEXT NOT NULL,
        avatar_initials TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'active',
        environment TEXT NOT NULL DEFAULT 'draft',
        created_by TEXT,
        approved_by TEXT,
        target_platform TEXT NOT NULL,
        persona_json TEXT NOT NULL,
        system_prompt TEXT NOT NULL,
        trigger_json TEXT NOT NULL,
        inputs_json TEXT NOT NULL,
        tools_json TEXT NOT NULL,
        blueprint_json TEXT NOT NULL,
        guardrails_json TEXT NOT NULL,
        edge_case_rules_json TEXT NOT NULL,
        success_criteria_json TEXT NOT NULL,
        provider_used TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agent_runs (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
        mode TEXT NOT NULL,
        status TEXT NOT NULL,
        inputs_json TEXT NOT NULL,
        steps_json TEXT NOT NULL,
        summary TEXT,
        initiated_by TEXT,
        initiated_role TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_agent_runs_agent
        ON agent_runs(agent_id, started_at);

      CREATE TABLE IF NOT EXISTS settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        active_provider TEXT NOT NULL DEFAULT 'local',
        privacy_mode TEXT NOT NULL DEFAULT 'local_only',
        gemini_api_key TEXT,
        openai_api_key TEXT,
        anthropic_api_key TEXT,
        gemini_model TEXT NOT NULL DEFAULT 'gemini-2.5-flash',
        openai_model TEXT NOT NULL DEFAULT 'gpt-4o',
        anthropic_model TEXT NOT NULL DEFAULT 'claude-sonnet-4-5',
        capture_keyframe_interval_sec INTEGER NOT NULL DEFAULT 4,
        speech_language TEXT NOT NULL DEFAULT 'en-US',
        smtp_host TEXT,
        smtp_port INTEGER,
        smtp_user TEXT,
        smtp_pass TEXT,
        smtp_from TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS connectors (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        vendor TEXT NOT NULL,
        category TEXT NOT NULL,
        description TEXT NOT NULL,
        capabilities_json TEXT NOT NULL,
        risk_tier TEXT NOT NULL,
        auth_type TEXT NOT NULL,
        endpoint_url TEXT NOT NULL,
        vault_secret_path TEXT NOT NULL,
        allowed_domains_json TEXT NOT NULL DEFAULT '[]',
        rate_limit_per_hour INTEGER NOT NULL DEFAULT 120,
        enabled INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'connected',
        secret_value TEXT,
        last_tested_at TEXT,
        last_test_message TEXT,
        config_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS governance_policies (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        category TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        enforcement TEXT NOT NULL,
        threshold_amount REAL,
        allowed_domains_json TEXT,
        require_four_eyes INTEGER,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS security_governance (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        config_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audit_logs (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        timestamp TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        actor_name TEXT NOT NULL,
        actor_role TEXT NOT NULL,
        app_source TEXT NOT NULL,
        action TEXT NOT NULL,
        resource_type TEXT NOT NULL,
        resource_id TEXT NOT NULL,
        summary TEXT NOT NULL,
        outcome TEXT NOT NULL,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        prev_hash TEXT NOT NULL,
        entry_hash TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_audit_logs_timestamp
        ON audit_logs(timestamp DESC);

      CREATE TRIGGER IF NOT EXISTS trg_audit_logs_no_update
      BEFORE UPDATE ON audit_logs
      BEGIN
        SELECT RAISE(ABORT, 'audit_logs is append-only: UPDATE forbidden');
      END;

      CREATE TRIGGER IF NOT EXISTS trg_audit_logs_no_delete
      BEFORE DELETE ON audit_logs
      BEGIN
        SELECT RAISE(ABORT, 'audit_logs is append-only: DELETE forbidden');
      END;

      CREATE TABLE IF NOT EXISTS sandbox_mails (
        id TEXT PRIMARY KEY,
        folder TEXT NOT NULL,
        sender TEXT NOT NULL,
        recipient TEXT NOT NULL,
        cc TEXT,
        subject TEXT NOT NULL,
        body TEXT NOT NULL,
        wire_ref TEXT,
        severity TEXT,
        received_at TEXT NOT NULL,
        is_read INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS sandbox_wires (
        wire_ref TEXT PRIMARY KEY,
        account_number TEXT NOT NULL,
        counterparty TEXT NOT NULL,
        currency TEXT NOT NULL,
        instructed_amount REAL NOT NULL,
        settled_amount REAL NOT NULL,
        variance_amount REAL NOT NULL,
        value_date TEXT NOT NULL,
        cutoff_window TEXT NOT NULL,
        status TEXT NOT NULL,
        hold_reference TEXT,
        hold_placed_by TEXT,
        hold_placed_at TEXT,
        notes TEXT
      );

      CREATE TABLE IF NOT EXISTS sandbox_recon (
        id TEXT PRIMARY KEY,
        batch_id TEXT NOT NULL,
        wire_ref TEXT NOT NULL,
        instructed_amount REAL NOT NULL,
        settled_amount REAL NOT NULL,
        variance_amount REAL NOT NULL,
        threshold_exceeded INTEGER NOT NULL DEFAULT 0,
        reconciled_by TEXT NOT NULL,
        reconciled_at TEXT NOT NULL,
        status TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sandbox_compliance (
        case_id TEXT PRIMARY KEY,
        wire_ref TEXT NOT NULL,
        counterparty TEXT NOT NULL,
        variance_amount REAL NOT NULL,
        severity TEXT NOT NULL,
        status TEXT NOT NULL,
        sanctions_screen_result TEXT NOT NULL,
        filed_by TEXT NOT NULL,
        filed_at TEXT NOT NULL,
        summary TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        department TEXT NOT NULL DEFAULT '',
        active INTEGER NOT NULL DEFAULT 1,
        token_version INTEGER NOT NULL DEFAULT 0,
        must_change_password INTEGER NOT NULL DEFAULT 0,
        oidc_issuer TEXT,
        oidc_sub TEXT,
        created_at TEXT NOT NULL,
        last_login_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_users_email
        ON users(email);

      CREATE TABLE IF NOT EXISTS agent_knowledge_docs (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        source_type TEXT NOT NULL DEFAULT 'sop',
        content TEXT NOT NULL,
        chunk_count INTEGER NOT NULL DEFAULT 1,
        size_bytes INTEGER NOT NULL DEFAULT 0,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_knowledge_agent
        ON agent_knowledge_docs(agent_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS agent_memories (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
        mem_key TEXT NOT NULL,
        mem_value TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'fact',
        updated_by TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(agent_id, mem_key)
      );

      CREATE INDEX IF NOT EXISTS idx_memories_agent
        ON agent_memories(agent_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS agent_chat_messages (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        citations_json TEXT,
        triggered_run_id TEXT,
        memory_updates_json TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_chat_agent
        ON agent_chat_messages(agent_id, created_at ASC);

      CREATE TABLE IF NOT EXISTS agent_webhooks (
        agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
        enabled INTEGER NOT NULL DEFAULT 0,
        secret_encrypted TEXT,
        secret_preview TEXT,
        last_triggered_at TEXT,
        trigger_count INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS desktop_worker_jobs (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        step_id TEXT NOT NULL,
        platform TEXT NOT NULL,
        target_app TEXT NOT NULL,
        action_script TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued',
        worker_id TEXT,
        output TEXT,
        claimed_at TEXT,
        lease_expires_at TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 3,
        last_error TEXT,
        created_at TEXT NOT NULL,
        completed_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_worker_jobs_status
        ON desktop_worker_jobs(status, created_at ASC);
    `);

    // Safe idempotent migrations for pre-existing SQLite databases
    await this.ensureColumn('sessions', 'recorded_by', 'TEXT');
    await this.ensureColumn('sessions', 'handoff_json', 'TEXT');
    await this.ensureColumn('agents', 'archetype', 'TEXT');
    await this.ensureColumn('agents', 'environment', "TEXT NOT NULL DEFAULT 'draft'");
    await this.ensureColumn('agents', 'created_by', 'TEXT');
    await this.ensureColumn('agents', 'approved_by', 'TEXT');
    await this.ensureColumn('agent_runs', 'initiated_by', 'TEXT');
    await this.ensureColumn('agent_runs', 'initiated_role', 'TEXT');
    await this.ensureColumn('step_markers', 'window_title', 'TEXT');
    await this.ensureColumn('step_markers', 'process_name', 'TEXT');
    await this.ensureColumn('step_markers', 'ui_control', 'TEXT');
    await this.ensureColumn('step_markers', 'hotkey', 'TEXT');
    await this.ensureColumn('clarification_questions', 'ambiguity_id', 'TEXT');

    // User lifecycle (session revocation, forced password rotation, OIDC linking)
    await this.ensureColumn('users', 'token_version', 'INTEGER NOT NULL DEFAULT 0');
    await this.ensureColumn('users', 'must_change_password', 'INTEGER NOT NULL DEFAULT 0');
    await this.ensureColumn('users', 'oidc_issuer', 'TEXT');
    await this.ensureColumn('users', 'oidc_sub', 'TEXT');

    // Actor identity by id (Four-Eyes compares ids, never display names)
    await this.ensureColumn('agents', 'created_by_id', 'TEXT');
    await this.ensureColumn('agent_runs', 'initiated_by_id', 'TEXT');

    // Run execution state: immutable blueprint snapshot, persisted context, deadline, worker wait
    await this.ensureColumn('agent_runs', 'blueprint_snapshot_json', 'TEXT');
    await this.ensureColumn('agent_runs', 'context_json', 'TEXT');
    await this.ensureColumn('agent_runs', 'deadline_at', 'TEXT');
    await this.ensureColumn('agent_runs', 'waiting_job_id', 'TEXT');

    // Desktop worker job leases / retries
    await this.ensureColumn('desktop_worker_jobs', 'claimed_at', 'TEXT');
    await this.ensureColumn('desktop_worker_jobs', 'lease_expires_at', 'TEXT');
    await this.ensureColumn('desktop_worker_jobs', 'attempts', 'INTEGER NOT NULL DEFAULT 0');
    await this.ensureColumn('desktop_worker_jobs', 'max_attempts', 'INTEGER NOT NULL DEFAULT 3');
    await this.ensureColumn('desktop_worker_jobs', 'last_error', 'TEXT');

    await this.sql.execBatch(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_users_oidc_identity
        ON users(oidc_issuer, oidc_sub)
        WHERE oidc_issuer IS NOT NULL AND oidc_sub IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_worker_jobs_run ON desktop_worker_jobs(run_id);
      CREATE INDEX IF NOT EXISTS idx_worker_jobs_queue_fifo ON desktop_worker_jobs(status, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_agent_runs_status ON agent_runs(status);

      CREATE TABLE IF NOT EXISTS webhook_nonces (
        agent_id TEXT NOT NULL,
        nonce TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        PRIMARY KEY (agent_id, nonce)
      );
      CREATE INDEX IF NOT EXISTS idx_webhook_nonces_expiry ON webhook_nonces(expires_at);

      CREATE TABLE IF NOT EXISTS scheduler_fires (
        agent_id TEXT NOT NULL,
        minute_key TEXT NOT NULL,
        fired_at TEXT NOT NULL,
        PRIMARY KEY (agent_id, minute_key)
      );

      CREATE TABLE IF NOT EXISTS worker_tokens (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        worker_id_prefix TEXT,
        token_hash TEXT NOT NULL UNIQUE,
        token_prefix TEXT NOT NULL,
        scopes_json TEXT NOT NULL DEFAULT '["worker:jobs"]',
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_used_at TEXT,
        expires_at TEXT,
        revoked_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_worker_tokens_created
        ON worker_tokens(created_at DESC);

      CREATE TABLE IF NOT EXISTS retention_runs (
        id TEXT PRIMARY KEY,
        seq INTEGER NOT NULL DEFAULT 0,
        archived_runs INTEGER NOT NULL DEFAULT 0,
        pruned_runs INTEGER NOT NULL DEFAULT 0,
        archived_jobs INTEGER NOT NULL DEFAULT 0,
        pruned_jobs INTEGER NOT NULL DEFAULT 0,
        archived_audit_rows INTEGER NOT NULL DEFAULT 0,
        last_archived_audit_seq INTEGER NOT NULL DEFAULT 0,
        archive_path TEXT,
        ran_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_retention_runs_ran_at
        ON retention_runs(ran_at DESC);
    `);

    await this.ensureColumn('retention_runs', 'seq', 'INTEGER NOT NULL DEFAULT 0');
    await this.sql.execBatch(
      'CREATE INDEX IF NOT EXISTS idx_retention_runs_seq ON retention_runs(seq DESC);'
    );
  }

  /**
   * Runs `fn` inside a database transaction (BEGIN IMMEDIATE on SQLite, BEGIN + RLS
   * session vars on PostgreSQL). Nested calls reuse the active transaction via SAVEPOINTs.
   */
  public transaction<T>(
    fn: (tx: SqlExecutor) => Promise<T>,
    opts?: SqlTransactionOptions
  ): Promise<T> {
    return this.sql.transaction(fn, opts);
  }

  private async ensureDefaultSettings(): Promise<void> {
    const existing = await this.sql.queryOne('SELECT id FROM settings WHERE id = 1');
    if (!existing) {
      await this.transaction(
        async () => {
          await this.sql.execute(
            `INSERT INTO settings (
              id, active_provider, privacy_mode,
              gemini_model, openai_model, anthropic_model,
              capture_keyframe_interval_sec, speech_language, updated_at
            ) VALUES (1, 'local', 'local_only', 'gemini-2.5-flash', 'gpt-4o', 'claude-sonnet-4-5', 4, 'en-US', ?)
            ON CONFLICT DO NOTHING`,
            [nowIso()]
          );
        },
        { actorRole: 'admin' }
      );
    }
  }

  // ==================== COUNTS ====================

  public async getCounts(): Promise<{
    sessionCount: number;
    agentCount: number;
    connectorCount: number;
    pendingApprovalCount: number;
  }> {
    const sRow = await this.sql.queryOne<Record<string, unknown>>(
      'SELECT COUNT(*) AS count FROM sessions'
    );
    const aRow = await this.sql.queryOne<Record<string, unknown>>(
      'SELECT COUNT(*) AS count FROM agents'
    );
    const cRow = await this.sql.queryOne<Record<string, unknown>>(
      'SELECT COUNT(*) AS count FROM connectors'
    );
    const pRow = await this.sql.queryOne<Record<string, unknown>>(
      "SELECT COUNT(*) AS count FROM agent_runs WHERE status = 'awaiting_approval'"
    );
    return {
      sessionCount: asNumber(sRow?.count, 0),
      agentCount: asNumber(aRow?.count, 0),
      connectorCount: asNumber(cRow?.count, 0),
      pendingApprovalCount: asNumber(pRow?.count, 0),
    };
  }

  // ==================== SETTINGS ====================

  public async getInternalSettings(): Promise<InternalSettings> {
    const row = await this.sql.queryOne<Record<string, unknown>>(
      'SELECT * FROM settings WHERE id = 1'
    );

    const envSmtpPort = process.env.SMTP_PORT ? Number(process.env.SMTP_PORT) : undefined;

    return {
      activeProvider: (asString(row?.active_provider, 'local') as AIProviderId) || 'local',
      privacyMode:
        (asString(row?.privacy_mode, 'local_only') as InternalSettings['privacyMode']) ||
        'local_only',
      geminiApiKey:
        decryptSecret(asOptionalString(row?.gemini_api_key)) ??
        (process.env.GEMINI_API_KEY || undefined),
      openaiApiKey:
        decryptSecret(asOptionalString(row?.openai_api_key)) ??
        (process.env.OPENAI_API_KEY || undefined),
      anthropicApiKey:
        decryptSecret(asOptionalString(row?.anthropic_api_key)) ??
        (process.env.ANTHROPIC_API_KEY || undefined),
      geminiModel: asString(row?.gemini_model, 'gemini-2.5-flash'),
      openaiModel: asString(row?.openai_model, 'gpt-4o'),
      anthropicModel: asString(row?.anthropic_model, 'claude-sonnet-4-5'),
      captureKeyframeIntervalSec: asNumber(row?.capture_keyframe_interval_sec, 4),
      speechLanguage: asString(row?.speech_language, 'en-US'),
      smtpHost: asOptionalString(row?.smtp_host) ?? (process.env.SMTP_HOST || undefined),
      smtpPort:
        asOptionalNumber(row?.smtp_port) ??
        (envSmtpPort && !Number.isNaN(envSmtpPort) ? envSmtpPort : undefined),
      smtpUser: asOptionalString(row?.smtp_user) ?? (process.env.SMTP_USER || undefined),
      smtpPass:
        decryptSecret(asOptionalString(row?.smtp_pass)) ?? (process.env.SMTP_PASS || undefined),
      smtpFrom: asOptionalString(row?.smtp_from) ?? (process.env.SMTP_FROM || undefined),
      updatedAt: asString(row?.updated_at, nowIso()),
    };
  }

  public async getPublicSettings(): Promise<ProviderSettings> {
    const s = await this.getInternalSettings();
    return {
      activeProvider: s.activeProvider,
      privacyMode: s.privacyMode,
      geminiModel: s.geminiModel,
      openaiModel: s.openaiModel,
      anthropicModel: s.anthropicModel,
      hasGeminiKey: Boolean(s.geminiApiKey),
      hasOpenaiKey: Boolean(s.openaiApiKey),
      hasAnthropicKey: Boolean(s.anthropicApiKey),
      captureKeyframeIntervalSec: s.captureKeyframeIntervalSec,
      speechLanguage: s.speechLanguage,
      smtpConfigured: Boolean(s.smtpHost && s.smtpUser && s.smtpPass),
      smtpHost: s.smtpHost,
      smtpPort: s.smtpPort,
      smtpFrom: s.smtpFrom,
    };
  }

  public async updateSettings(payload: UpdateSettingsPayload): Promise<ProviderSettings> {
    return this.transaction(
      async () => {
        const currentRow = await this.sql.queryOne<Record<string, unknown>>(
          'SELECT * FROM settings WHERE id = 1'
        );

        const encryptOrNull = (
          incoming: string | undefined,
          existingRaw: unknown
        ): string | null => {
          if (incoming !== undefined) {
            const trimmed = incoming.trim();
            return trimmed ? encryptSecret(trimmed) : null;
          }
          const existing = asOptionalString(existingRaw);
          return existing ? encryptSecret(existing) : null;
        };

        const nextActiveProvider =
          payload.activeProvider ?? asString(currentRow?.active_provider, 'local');
        const nextPrivacyMode =
          payload.privacyMode ?? asString(currentRow?.privacy_mode, 'local_only');
        const nextGeminiKey = encryptOrNull(payload.geminiApiKey, currentRow?.gemini_api_key);
        const nextOpenaiKey = encryptOrNull(payload.openaiApiKey, currentRow?.openai_api_key);
        const nextAnthropicKey = encryptOrNull(
          payload.anthropicApiKey,
          currentRow?.anthropic_api_key
        );
        const nextGeminiModel =
          payload.geminiModel?.trim() || asString(currentRow?.gemini_model, 'gemini-2.5-flash');
        const nextOpenaiModel =
          payload.openaiModel?.trim() || asString(currentRow?.openai_model, 'gpt-4o');
        const nextAnthropicModel =
          payload.anthropicModel?.trim() ||
          asString(currentRow?.anthropic_model, 'claude-sonnet-4-5');
        const nextKeyframeInterval =
          payload.captureKeyframeIntervalSec !== undefined
            ? Math.max(1, Math.min(60, Math.round(payload.captureKeyframeIntervalSec)))
            : asNumber(currentRow?.capture_keyframe_interval_sec, 4);
        const nextSpeechLang =
          payload.speechLanguage?.trim() || asString(currentRow?.speech_language, 'en-US');

        const nextSmtpHost =
          payload.smtpHost !== undefined
            ? payload.smtpHost.trim() || null
            : (asOptionalString(currentRow?.smtp_host) ?? null);
        const nextSmtpPort =
          payload.smtpPort !== undefined
            ? payload.smtpPort || null
            : (asOptionalNumber(currentRow?.smtp_port) ?? null);
        const nextSmtpUser =
          payload.smtpUser !== undefined
            ? payload.smtpUser.trim() || null
            : (asOptionalString(currentRow?.smtp_user) ?? null);
        const nextSmtpPass = encryptOrNull(payload.smtpPass, currentRow?.smtp_pass);
        const nextSmtpFrom =
          payload.smtpFrom !== undefined
            ? payload.smtpFrom.trim() || null
            : (asOptionalString(currentRow?.smtp_from) ?? null);

        await this.sql.execute(
          `UPDATE settings SET
            active_provider = ?,
            privacy_mode = ?,
            gemini_api_key = ?,
            openai_api_key = ?,
            anthropic_api_key = ?,
            gemini_model = ?,
            openai_model = ?,
            anthropic_model = ?,
            capture_keyframe_interval_sec = ?,
            speech_language = ?,
            smtp_host = ?,
            smtp_port = ?,
            smtp_user = ?,
            smtp_pass = ?,
            smtp_from = ?,
            updated_at = ?
          WHERE id = 1`,
          [
            nextActiveProvider,
            nextPrivacyMode,
            nextGeminiKey,
            nextOpenaiKey,
            nextAnthropicKey,
            nextGeminiModel,
            nextOpenaiModel,
            nextAnthropicModel,
            nextKeyframeInterval,
            nextSpeechLang,
            nextSmtpHost,
            nextSmtpPort,
            nextSmtpUser,
            nextSmtpPass,
            nextSmtpFrom,
            nowIso(),
          ]
        );

        return this.getPublicSettings();
      },
      { actorRole: 'admin' }
    );
  }

  // ==================== SESSIONS ====================

  public async createSession(input: {
    id?: string;
    title: string;
    description?: string;
    platform: PlatformType;
    stage?: SessionStage;
    status?: SessionStatus;
    durationMs?: number;
    recordedBy?: string;
  }): Promise<RecordingSession> {
    const id = input.id ?? createId('ses');
    const ts = nowIso();
    await this.sql.execute(
      `INSERT INTO sessions (
        id, title, description, platform, stage, status, duration_ms, agent_id,
        recorded_by, handoff_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?, ?)`,
      [
        id,
        input.title.trim(),
        (input.description ?? '').trim(),
        input.platform,
        input.stage ?? 'capture',
        input.status ?? 'recording',
        Math.max(0, Math.round(input.durationMs ?? 0)),
        input.recordedBy?.trim() || null,
        ts,
        ts,
      ]
    );
    return (await this.getSession(id))!;
  }

  public async getSession(id: string): Promise<RecordingSession | null> {
    const row = await this.sql.queryOne<Record<string, unknown>>(
      'SELECT * FROM sessions WHERE id = ?',
      [id]
    );
    if (!row) return null;

    const media = await this.listMediaAssets(id);
    const transcript = await this.listTranscriptSegments(id);
    const markers = await this.listStepMarkers(id);
    const analysis = (await this.getAnalysis(id)) ?? undefined;
    const questions = await this.listQuestions(id);
    const handoff = row.handoff_json
      ? parseJson<HandoffPackage | undefined>(row.handoff_json, undefined)
      : undefined;

    return {
      id: asString(row.id),
      title: asString(row.title),
      description: asString(row.description),
      platform: asString(row.platform, 'cross-platform') as PlatformType,
      stage: asString(row.stage, 'capture') as SessionStage,
      status: asString(row.status, 'recording') as SessionStatus,
      durationMs: asNumber(row.duration_ms, 0),
      recordedBy: asOptionalString(row.recorded_by),
      handoff,
      createdAt: asString(row.created_at),
      updatedAt: asString(row.updated_at),
      media,
      transcript,
      markers,
      analysis,
      questions,
      agentId: asOptionalString(row.agent_id),
    };
  }

  public async listSessionSummaries(): Promise<RecordingSessionSummary[]> {
    const rows = await this.sql.queryAll<Record<string, unknown>>(
      `SELECT
         s.*,
         a.name AS agent_name,
         COALESCE(m.media_count, 0) AS media_count,
         COALESCE(t.transcript_count, 0) AS transcript_count,
         wa.steps_json AS analysis_steps_json,
         COALESCE(q.total_questions, 0) AS total_questions,
         COALESCE(q.answered_questions, 0) AS answered_questions,
         (
           SELECT ma2.url
           FROM media_assets ma2
           WHERE ma2.session_id = s.id AND ma2.kind = 'keyframe'
           ORDER BY COALESCE(ma2.timestamp_ms, 0) ASC, ma2.created_at ASC
           LIMIT 1
         ) AS thumbnail_url
       FROM sessions s
       LEFT JOIN agents a ON s.agent_id = a.id
       LEFT JOIN (
         SELECT session_id, COUNT(*) AS media_count
         FROM media_assets
         GROUP BY session_id
       ) m ON m.session_id = s.id
       LEFT JOIN (
         SELECT session_id, COUNT(*) AS transcript_count
         FROM transcript_segments
         GROUP BY session_id
       ) t ON t.session_id = s.id
       LEFT JOIN workflow_analyses wa ON wa.session_id = s.id
       LEFT JOIN (
         SELECT
           session_id,
           COUNT(*) AS total_questions,
           SUM(CASE WHEN answer IS NOT NULL AND TRIM(answer) != '' THEN 1 ELSE 0 END) AS answered_questions
         FROM clarification_questions
         GROUP BY session_id
       ) q ON q.session_id = s.id
       ORDER BY s.updated_at DESC, s.created_at DESC`
    );

    return rows.map((row) => {
      const parsedSteps = parseJson<unknown[]>(row.analysis_steps_json, []);
      const handoff = row.handoff_json
        ? parseJson<HandoffPackage | undefined>(row.handoff_json, undefined)
        : undefined;

      return {
        id: asString(row.id),
        title: asString(row.title),
        description: asString(row.description),
        platform: asString(row.platform, 'cross-platform') as PlatformType,
        stage: asString(row.stage, 'capture') as SessionStage,
        status: asString(row.status, 'recording') as SessionStatus,
        durationMs: asNumber(row.duration_ms, 0),
        recordedBy: asOptionalString(row.recorded_by),
        handedOffAt: handoff?.handedOffAt,
        mediaCount: asNumber(row.media_count, 0),
        transcriptCount: asNumber(row.transcript_count, 0),
        stepCount: Array.isArray(parsedSteps) ? parsedSteps.length : 0,
        answeredQuestions: asNumber(row.answered_questions, 0),
        totalQuestions: asNumber(row.total_questions, 0),
        agentId: asOptionalString(row.agent_id),
        agentName: asOptionalString(row.agent_name),
        thumbnailUrl: asOptionalString(row.thumbnail_url),
        createdAt: asString(row.created_at),
        updatedAt: asString(row.updated_at),
      };
    });
  }

  public async updateSession(
    id: string,
    patch: Partial<
      Pick<
        RecordingSession,
        | 'title'
        | 'description'
        | 'platform'
        | 'stage'
        | 'status'
        | 'durationMs'
        | 'agentId'
        | 'recordedBy'
        | 'handoff'
      >
    >
  ): Promise<RecordingSession | null> {
    const existing = await this.sql.queryOne<Record<string, unknown>>(
      'SELECT * FROM sessions WHERE id = ?',
      [id]
    );
    if (!existing) return null;

    const nextTitle = patch.title !== undefined ? patch.title.trim() : asString(existing.title);
    const nextDesc =
      patch.description !== undefined ? patch.description.trim() : asString(existing.description);
    const nextPlatform = patch.platform ?? asString(existing.platform);
    const nextStage = patch.stage ?? asString(existing.stage);
    const nextStatus = patch.status ?? asString(existing.status);
    const nextDuration =
      patch.durationMs !== undefined
        ? Math.max(0, Math.round(patch.durationMs))
        : asNumber(existing.duration_ms, 0);
    const nextAgentId =
      patch.agentId !== undefined
        ? patch.agentId || null
        : (asOptionalString(existing.agent_id) ?? null);
    const nextRecordedBy =
      patch.recordedBy !== undefined
        ? patch.recordedBy?.trim() || null
        : (asOptionalString(existing.recorded_by) ?? null);
    const nextHandoffJson =
      patch.handoff !== undefined
        ? patch.handoff
          ? JSON.stringify(patch.handoff)
          : null
        : (asOptionalString(existing.handoff_json) ?? null);

    await this.sql.execute(
      `UPDATE sessions SET
        title = ?, description = ?, platform = ?, stage = ?, status = ?,
        duration_ms = ?, agent_id = ?, recorded_by = ?, handoff_json = ?, updated_at = ?
       WHERE id = ?`,
      [
        nextTitle,
        nextDesc,
        nextPlatform,
        nextStage,
        nextStatus,
        nextDuration,
        nextAgentId,
        nextRecordedBy,
        nextHandoffJson,
        nowIso(),
        id,
      ]
    );

    return this.getSession(id);
  }

  public async deleteSession(id: string): Promise<boolean> {
    const filesToRemove = await this.transaction(async () => {
      const existing = await this.sql.queryOne('SELECT id FROM sessions WHERE id = ?', [id]);
      if (!existing) return null;

      const mediaRows = await this.sql.queryAll<Record<string, unknown>>(
        'SELECT filename, url FROM media_assets WHERE session_id = ?',
        [id]
      );
      const questionAudioRows = await this.sql.queryAll<Record<string, unknown>>(
        'SELECT answer_audio_url FROM clarification_questions WHERE session_id = ? AND answer_audio_url IS NOT NULL',
        [id]
      );

      await this.sql.execute('DELETE FROM sessions WHERE id = ?', [id]);

      const files = new Set<string>();
      for (const r of mediaRows) {
        const filename = asOptionalString(r.filename);
        if (filename) files.add(filename);
      }
      for (const r of questionAudioRows) {
        const url = asOptionalString(r.answer_audio_url);
        if (url && url.startsWith('/uploads/')) {
          files.add(path.basename(url));
        }
      }
      return files;
    });

    if (!filesToRemove) return false;

    const uploadsRoot = path.resolve(this.uploadsDir);
    for (const filename of filesToRemove) {
      const target = path.resolve(uploadsRoot, path.basename(filename));
      if (target.startsWith(uploadsRoot + path.sep)) {
        try {
          if (fs.existsSync(target)) {
            fs.unlinkSync(target);
          }
        } catch {
          // Ignore best-effort file cleanup errors
        }
      }
    }

    return true;
  }

  // ==================== MEDIA ASSETS ====================

  public async addMediaAsset(input: {
    id?: string;
    sessionId: string;
    kind: MediaKind;
    filename: string;
    originalName: string;
    mimeType: string;
    sizeBytes: number;
    url: string;
    durationMs?: number;
    timestampMs?: number;
    label?: string;
  }): Promise<MediaAsset> {
    return this.transaction(async () => {
      const id = input.id ?? createId('med');
      const createdAt = nowIso();
      await this.sql.execute(
        `INSERT INTO media_assets (
          id, session_id, kind, filename, original_name, mime_type, size_bytes,
          url, duration_ms, timestamp_ms, label, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          input.sessionId,
          input.kind,
          input.filename,
          input.originalName,
          input.mimeType,
          input.sizeBytes,
          input.url,
          input.durationMs !== undefined ? Math.round(input.durationMs) : null,
          input.timestampMs !== undefined ? Math.round(input.timestampMs) : null,
          input.label ?? null,
          createdAt,
        ]
      );

      // Update session duration & status cleanly if appropriate
      const sessionRow = await this.sql.queryOne<Record<string, unknown>>(
        'SELECT duration_ms, status FROM sessions WHERE id = ?',
        [input.sessionId]
      );
      if (sessionRow) {
        const currentDuration = asNumber(sessionRow.duration_ms, 0);
        const candidateDuration = Math.max(
          currentDuration,
          Math.round(input.durationMs ?? 0),
          Math.round(input.timestampMs ?? 0)
        );
        const currentStatus = asString(sessionRow.status);
        const nextStatus = currentStatus === 'recording' ? 'captured' : currentStatus;
        await this.sql.execute(
          'UPDATE sessions SET duration_ms = ?, status = ?, updated_at = ? WHERE id = ?',
          [candidateDuration, nextStatus, nowIso(), input.sessionId]
        );
      }

      return {
        id,
        sessionId: input.sessionId,
        kind: input.kind,
        filename: input.filename,
        originalName: input.originalName,
        mimeType: input.mimeType,
        sizeBytes: input.sizeBytes,
        url: input.url,
        durationMs: input.durationMs !== undefined ? Math.round(input.durationMs) : undefined,
        timestampMs: input.timestampMs !== undefined ? Math.round(input.timestampMs) : undefined,
        label: input.label,
        createdAt,
      };
    });
  }

  public async listMediaAssets(sessionId: string): Promise<MediaAsset[]> {
    const rows = await this.sql.queryAll<Record<string, unknown>>(
      `SELECT * FROM media_assets
       WHERE session_id = ?
       ORDER BY COALESCE(timestamp_ms, 0) ASC, created_at ASC`,
      [sessionId]
    );

    return rows.map((row) => ({
      id: asString(row.id),
      sessionId: asString(row.session_id),
      kind: asString(row.kind) as MediaKind,
      filename: asString(row.filename),
      originalName: asString(row.original_name),
      mimeType: asString(row.mime_type),
      sizeBytes: asNumber(row.size_bytes, 0),
      url: asString(row.url),
      durationMs: asOptionalNumber(row.duration_ms),
      timestampMs: asOptionalNumber(row.timestamp_ms),
      label: asOptionalString(row.label),
      createdAt: asString(row.created_at),
    }));
  }

  // ==================== TRANSCRIPTS ====================

  public async addTranscriptSegments(
    sessionId: string,
    segments: Array<{
      id?: string;
      startMs: number;
      endMs: number;
      text: string;
      speaker?: 'user' | 'system';
      source?: TranscriptSegment['source'];
    }>
  ): Promise<TranscriptSegment[]> {
    return this.transaction(async () => {
      let maxEndMs = 0;
      for (const seg of segments) {
        const text = seg.text.trim();
        if (!text) continue;
        const startMs = Math.max(0, Math.round(seg.startMs));
        const endMs = Math.max(startMs, Math.round(seg.endMs));
        maxEndMs = Math.max(maxEndMs, endMs);
        await this.sql.execute(
          `INSERT INTO transcript_segments (id, session_id, start_ms, end_ms, text, speaker, source)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [
            seg.id ?? createId('tr'),
            sessionId,
            startMs,
            endMs,
            text,
            seg.speaker ?? 'user',
            seg.source ?? 'manual',
          ]
        );
      }

      const sessionRow = await this.sql.queryOne<Record<string, unknown>>(
        'SELECT duration_ms, status FROM sessions WHERE id = ?',
        [sessionId]
      );
      if (sessionRow) {
        const nextDuration = Math.max(asNumber(sessionRow.duration_ms, 0), maxEndMs);
        const currentStatus = asString(sessionRow.status);
        const nextStatus = currentStatus === 'recording' ? 'captured' : currentStatus;
        await this.sql.execute(
          'UPDATE sessions SET duration_ms = ?, status = ?, updated_at = ? WHERE id = ?',
          [nextDuration, nextStatus, nowIso(), sessionId]
        );
      }

      return this.listTranscriptSegments(sessionId);
    });
  }

  public async replaceTranscriptSegments(
    sessionId: string,
    segments: Array<{
      id?: string;
      startMs: number;
      endMs: number;
      text: string;
      speaker?: 'user' | 'system';
      source?: TranscriptSegment['source'];
    }>
  ): Promise<TranscriptSegment[]> {
    return this.transaction(async () => {
      await this.sql.execute('DELETE FROM transcript_segments WHERE session_id = ?', [sessionId]);
      return this.addTranscriptSegments(sessionId, segments);
    });
  }

  public async listTranscriptSegments(sessionId: string): Promise<TranscriptSegment[]> {
    const rows = await this.sql.queryAll<Record<string, unknown>>(
      `SELECT * FROM transcript_segments
       WHERE session_id = ?
       ORDER BY start_ms ASC, id ASC`,
      [sessionId]
    );

    return rows.map((row) => ({
      id: asString(row.id),
      sessionId: asString(row.session_id),
      startMs: asNumber(row.start_ms, 0),
      endMs: asNumber(row.end_ms, 0),
      text: asString(row.text),
      speaker: (asString(row.speaker, 'user') as 'user' | 'system') || 'user',
      source: (asString(row.source, 'manual') as TranscriptSegment['source']) || 'manual',
    }));
  }

  // ==================== STEP MARKERS ====================

  public async addStepMarker(input: {
    id?: string;
    sessionId: string;
    timestampMs: number;
    label: string;
    note?: string;
    appContext?: string;
    windowTitle?: string;
    processName?: string;
    uiControl?: string;
    hotkey?: string;
    keyframeUrl?: string;
  }): Promise<StepMarker> {
    return this.transaction(async () => {
      const id = input.id ?? createId('mrk');
      const timestampMs = Math.max(0, Math.round(input.timestampMs));
      await this.sql.execute(
        `INSERT INTO step_markers (
           id, session_id, timestamp_ms, label, note,
           app_context, window_title, process_name, ui_control, hotkey, keyframe_url
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          input.sessionId,
          timestampMs,
          input.label.trim(),
          input.note?.trim() || null,
          input.appContext?.trim() || null,
          input.windowTitle?.trim() || null,
          input.processName?.trim() || null,
          input.uiControl?.trim() || null,
          input.hotkey?.trim() || null,
          input.keyframeUrl?.trim() || null,
        ]
      );

      await this.sql.execute(
        `UPDATE sessions
         SET duration_ms = CASE WHEN duration_ms > ? THEN duration_ms ELSE ? END, updated_at = ?
         WHERE id = ?`,
        [timestampMs, timestampMs, nowIso(), input.sessionId]
      );

      return {
        id,
        sessionId: input.sessionId,
        timestampMs,
        label: input.label.trim(),
        note: input.note?.trim() || undefined,
        appContext: input.appContext?.trim() || undefined,
        windowTitle: input.windowTitle?.trim() || undefined,
        processName: input.processName?.trim() || undefined,
        uiControl: input.uiControl?.trim() || undefined,
        hotkey: input.hotkey?.trim() || undefined,
        keyframeUrl: input.keyframeUrl?.trim() || undefined,
      };
    });
  }

  public async listStepMarkers(sessionId: string): Promise<StepMarker[]> {
    const rows = await this.sql.queryAll<Record<string, unknown>>(
      `SELECT * FROM step_markers
       WHERE session_id = ?
       ORDER BY timestamp_ms ASC, id ASC`,
      [sessionId]
    );

    return rows.map((row) => ({
      id: asString(row.id),
      sessionId: asString(row.session_id),
      timestampMs: asNumber(row.timestamp_ms, 0),
      label: asString(row.label),
      note: asOptionalString(row.note),
      appContext: asOptionalString(row.app_context),
      windowTitle: asOptionalString(row.window_title),
      processName: asOptionalString(row.process_name),
      uiControl: asOptionalString(row.ui_control),
      hotkey: asOptionalString(row.hotkey),
      keyframeUrl: asOptionalString(row.keyframe_url),
    }));
  }

  // ==================== WORKFLOW ANALYSIS ====================

  public async saveAnalysis(analysis: WorkflowAnalysis): Promise<WorkflowAnalysis> {
    return this.transaction(async () => {
      const existing = await this.sql.queryOne<Record<string, unknown>>(
        'SELECT id, created_at FROM workflow_analyses WHERE session_id = ?',
        [analysis.sessionId]
      );

      const ts = nowIso();
      const id = existing ? asString(existing.id) : analysis.id || createId('ana');
      const createdAt = existing ? asString(existing.created_at) : analysis.createdAt || ts;

      if (existing) {
        await this.sql.execute(
          `UPDATE workflow_analyses SET
            summary = ?,
            goal_statement = ?,
            detected_platform = ?,
            provider_used = ?,
            steps_json = ?,
            detected_apps_json = ?,
            detected_variables_json = ?,
            ambiguities_json = ?,
            estimated_time_saved_minutes = ?,
            automation_feasibility = ?,
            updated_at = ?
           WHERE session_id = ?`,
          [
            analysis.summary,
            analysis.goalStatement,
            analysis.detectedPlatform,
            analysis.providerUsed,
            JSON.stringify(analysis.steps),
            JSON.stringify(analysis.detectedApps),
            JSON.stringify(analysis.detectedVariables),
            JSON.stringify(analysis.ambiguities),
            analysis.estimatedTimeSavedMinutes,
            analysis.automationFeasibility,
            ts,
            analysis.sessionId,
          ]
        );
      } else {
        await this.sql.execute(
          `INSERT INTO workflow_analyses (
            id, session_id, summary, goal_statement, detected_platform, provider_used,
            steps_json, detected_apps_json, detected_variables_json, ambiguities_json,
            estimated_time_saved_minutes, automation_feasibility, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            id,
            analysis.sessionId,
            analysis.summary,
            analysis.goalStatement,
            analysis.detectedPlatform,
            analysis.providerUsed,
            JSON.stringify(analysis.steps),
            JSON.stringify(analysis.detectedApps),
            JSON.stringify(analysis.detectedVariables),
            JSON.stringify(analysis.ambiguities),
            analysis.estimatedTimeSavedMinutes,
            analysis.automationFeasibility,
            createdAt,
            ts,
          ]
        );
      }

      await this.sql.execute('UPDATE sessions SET updated_at = ? WHERE id = ?', [
        ts,
        analysis.sessionId,
      ]);

      return (await this.getAnalysis(analysis.sessionId))!;
    });
  }

  public async getAnalysis(sessionId: string): Promise<WorkflowAnalysis | null> {
    const row = await this.sql.queryOne<Record<string, unknown>>(
      'SELECT * FROM workflow_analyses WHERE session_id = ?',
      [sessionId]
    );
    if (!row) return null;

    return {
      id: asString(row.id),
      sessionId: asString(row.session_id),
      summary: asString(row.summary),
      goalStatement: asString(row.goal_statement),
      detectedPlatform: asString(row.detected_platform, 'cross-platform') as PlatformType,
      providerUsed: asString(row.provider_used, 'local') as AIProviderId,
      steps: parseJson(row.steps_json, []),
      detectedApps: parseJson(row.detected_apps_json, []),
      detectedVariables: parseJson(row.detected_variables_json, []),
      ambiguities: parseJson(row.ambiguities_json, []),
      estimatedTimeSavedMinutes: asNumber(row.estimated_time_saved_minutes, 15),
      automationFeasibility: asString(row.automation_feasibility, 'high') as
        | 'high'
        | 'medium'
        | 'assisted',
      createdAt: asString(row.created_at),
      updatedAt: asString(row.updated_at),
    };
  }

  // ==================== CLARIFICATION QUESTIONS ====================

  public async replaceQuestions(
    sessionId: string,
    questions: Array<ClarificationQuestion & { ambiguityId?: string }>
  ): Promise<ClarificationQuestion[]> {
    return this.transaction(async () => {
      await this.sql.execute('DELETE FROM clarification_questions WHERE session_id = ?', [
        sessionId,
      ]);
      return this.appendQuestions(sessionId, questions);
    });
  }

  public async appendQuestions(
    sessionId: string,
    questions: Array<ClarificationQuestion & { ambiguityId?: string }>
  ): Promise<ClarificationQuestion[]> {
    return this.transaction(async () => {
      const analysis = await this.getAnalysis(sessionId);
      const existingAmbRows = await this.sql.queryAll<Record<string, unknown>>(
        'SELECT ambiguity_id FROM clarification_questions WHERE session_id = ? AND ambiguity_id IS NOT NULL',
        [sessionId]
      );
      const usedAmbiguityIds = new Set<string>(
        existingAmbRows
          .map((r) => asOptionalString(r.ambiguity_id))
          .filter((v): v is string => Boolean(v))
      );

      for (const q of questions) {
        let linkedAmbiguityId = q.ambiguityId ?? null;
        if (!linkedAmbiguityId && analysis) {
          const match = analysis.ambiguities.find(
            (a) => a.category === q.category && !a.resolved && !usedAmbiguityIds.has(a.id)
          );
          if (match) {
            linkedAmbiguityId = match.id;
            usedAmbiguityIds.add(match.id);
          }
        }
        await this.sql.execute(
          `INSERT INTO clarification_questions (
            id, session_id, round, order_index, category, question, why_asking,
            suggested_options_json, required, answer, answer_audio_url, answered_at, ambiguity_id
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            q.id || createId('qst'),
            sessionId,
            q.round,
            q.orderIndex,
            q.category,
            q.question,
            q.whyAsking,
            JSON.stringify(q.suggestedOptions ?? []),
            q.required ? 1 : 0,
            q.answer ?? null,
            q.answerAudioUrl ?? null,
            q.answeredAt ?? null,
            linkedAmbiguityId,
          ]
        );
      }

      await this.sql.execute('UPDATE sessions SET updated_at = ? WHERE id = ?', [
        nowIso(),
        sessionId,
      ]);
      return this.listQuestions(sessionId);
    });
  }

  public async listQuestions(sessionId: string): Promise<ClarificationQuestion[]> {
    const rows = await this.sql.queryAll<Record<string, unknown>>(
      `SELECT * FROM clarification_questions
       WHERE session_id = ?
       ORDER BY round ASC, order_index ASC, id ASC`,
      [sessionId]
    );

    return rows.map((row) => ({
      id: asString(row.id),
      sessionId: asString(row.session_id),
      round: asNumber(row.round, 1),
      orderIndex: asNumber(row.order_index, 0),
      category: asString(row.category) as ClarificationQuestion['category'],
      question: asString(row.question),
      whyAsking: asString(row.why_asking),
      suggestedOptions: parseJson<string[]>(row.suggested_options_json, []),
      required: asNumber(row.required, 1) === 1,
      answer: asOptionalString(row.answer),
      answerAudioUrl: asOptionalString(row.answer_audio_url),
      answeredAt: asOptionalString(row.answered_at),
    }));
  }

  public async getQuestion(
    sessionId: string,
    questionId: string
  ): Promise<ClarificationQuestion | null> {
    const row = await this.sql.queryOne<Record<string, unknown>>(
      'SELECT * FROM clarification_questions WHERE session_id = ? AND id = ?',
      [sessionId, questionId]
    );
    if (!row) return null;

    return {
      id: asString(row.id),
      sessionId: asString(row.session_id),
      round: asNumber(row.round, 1),
      orderIndex: asNumber(row.order_index, 0),
      category: asString(row.category) as ClarificationQuestion['category'],
      question: asString(row.question),
      whyAsking: asString(row.why_asking),
      suggestedOptions: parseJson<string[]>(row.suggested_options_json, []),
      required: asNumber(row.required, 1) === 1,
      answer: asOptionalString(row.answer),
      answerAudioUrl: asOptionalString(row.answer_audio_url),
      answeredAt: asOptionalString(row.answered_at),
    };
  }

  public async answerQuestion(
    sessionId: string,
    questionId: string,
    answer: string,
    answerAudioUrl?: string
  ): Promise<ClarificationQuestion | null> {
    return this.transaction(async () => {
      const row = await this.sql.queryOne<Record<string, unknown>>(
        'SELECT * FROM clarification_questions WHERE session_id = ? AND id = ?',
        [sessionId, questionId]
      );
      if (!row) return null;

      const existingCategory = asString(row.category);
      const linkedAmbiguityId = asOptionalString(row.ambiguity_id);
      const answeredAt = nowIso();
      const audioUrl = answerAudioUrl ?? asOptionalString(row.answer_audio_url) ?? null;

      await this.sql.execute(
        `UPDATE clarification_questions
         SET answer = ?, answer_audio_url = ?, answered_at = ?
         WHERE session_id = ? AND id = ?`,
        [answer.trim(), audioUrl, answeredAt, sessionId, questionId]
      );

      // Resolve ONLY the linked ambiguity (or at most the first unresolved ambiguity in this category)
      const analysis = await this.getAnalysis(sessionId);
      if (analysis) {
        let resolvedOne = false;
        const updatedAmbiguities = analysis.ambiguities.map((amb) => {
          if (amb.resolved) return amb;
          if (linkedAmbiguityId) {
            if (amb.id === linkedAmbiguityId) {
              resolvedOne = true;
              return { ...amb, resolved: true };
            }
            return amb;
          }
          if (!resolvedOne && amb.category === existingCategory) {
            resolvedOne = true;
            return { ...amb, resolved: true };
          }
          return amb;
        });
        if (resolvedOne) {
          await this.saveAnalysis({ ...analysis, ambiguities: updatedAmbiguities });
        }
      }

      await this.sql.execute('UPDATE sessions SET updated_at = ? WHERE id = ?', [
        answeredAt,
        sessionId,
      ]);
      return this.getQuestion(sessionId, questionId);
    });
  }

  // ==================== AGENTS ====================

  public async saveAgent(agent: AgentSpec & { createdById?: string }): Promise<AgentSpec> {
    return this.transaction(async () => {
      const existing = await this.sql.queryOne<Record<string, unknown>>(
        'SELECT id, created_at, created_by_id FROM agents WHERE id = ?',
        [agent.id]
      );

      const ts = nowIso();
      const id = agent.id || createId('agt');
      const createdAt = existing ? asString(existing.created_at) : agent.createdAt || ts;
      const createdById =
        agent.createdById ??
        (existing ? asOptionalString(existing.created_by_id) : undefined) ??
        null;
      const environment: AgentLifecycleStage = agent.environment ?? 'draft';

      if (existing) {
        await this.sql.execute(
          `UPDATE agents SET
            session_id = ?, name = ?, codename = ?, tagline = ?, description = ?,
            archetype = ?, avatar_color = ?, avatar_initials = ?, version = ?, status = ?,
            environment = ?, created_by = ?, created_by_id = ?, approved_by = ?, target_platform = ?,
            persona_json = ?, system_prompt = ?, trigger_json = ?, inputs_json = ?,
            tools_json = ?, blueprint_json = ?, guardrails_json = ?,
            edge_case_rules_json = ?, success_criteria_json = ?, provider_used = ?,
            updated_at = ?
           WHERE id = ?`,
          [
            agent.sessionId,
            agent.name,
            agent.codename,
            agent.tagline,
            agent.description,
            agent.archetype ?? null,
            agent.avatarColor,
            agent.avatarInitials,
            agent.version,
            agent.status,
            environment,
            agent.createdBy ?? null,
            createdById,
            agent.approvedBy ?? null,
            agent.targetPlatform,
            JSON.stringify(agent.persona),
            agent.systemPrompt,
            JSON.stringify(agent.trigger),
            JSON.stringify(agent.inputs),
            JSON.stringify(agent.tools),
            JSON.stringify(agent.blueprint),
            JSON.stringify(agent.guardrails),
            JSON.stringify(agent.edgeCaseRules),
            JSON.stringify(agent.successCriteria),
            agent.providerUsed,
            ts,
            id,
          ]
        );
      } else {
        await this.sql.execute(
          `INSERT INTO agents (
            id, session_id, name, codename, tagline, description,
            archetype, avatar_color, avatar_initials, version, status,
            environment, created_by, created_by_id, approved_by, target_platform,
            persona_json, system_prompt, trigger_json, inputs_json,
            tools_json, blueprint_json, guardrails_json,
            edge_case_rules_json, success_criteria_json, provider_used,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            id,
            agent.sessionId,
            agent.name,
            agent.codename,
            agent.tagline,
            agent.description,
            agent.archetype ?? null,
            agent.avatarColor,
            agent.avatarInitials,
            agent.version,
            agent.status,
            environment,
            agent.createdBy ?? null,
            createdById,
            agent.approvedBy ?? null,
            agent.targetPlatform,
            JSON.stringify(agent.persona),
            agent.systemPrompt,
            JSON.stringify(agent.trigger),
            JSON.stringify(agent.inputs),
            JSON.stringify(agent.tools),
            JSON.stringify(agent.blueprint),
            JSON.stringify(agent.guardrails),
            JSON.stringify(agent.edgeCaseRules),
            JSON.stringify(agent.successCriteria),
            agent.providerUsed,
            createdAt,
            ts,
          ]
        );
      }

      return (await this.getAgent(id))!;
    });
  }

  public async getAgentCreatedById(id: string): Promise<string | undefined> {
    const row = await this.sql.queryOne<Record<string, unknown>>(
      'SELECT created_by_id FROM agents WHERE id = ?',
      [id]
    );
    return asOptionalString(row?.created_by_id);
  }

  public async setAgentCreatorId(id: string, createdById: string): Promise<void> {
    const clean = createdById.trim();
    if (!clean) return;
    await this.sql.execute('UPDATE agents SET created_by_id = ? WHERE id = ?', [clean, id]);
  }

  private mapAgentRow(row: Record<string, unknown>): AgentSpec {
    const rawEnv = asString(row.environment, 'draft');
    const environment: AgentLifecycleStage =
      rawEnv === 'staging' || rawEnv === 'production' ? rawEnv : 'draft';
    const rawArchetype = asOptionalString(row.archetype);

    return {
      id: asString(row.id),
      sessionId: asString(row.session_id),
      name: asString(row.name),
      codename: asString(row.codename),
      tagline: asString(row.tagline),
      description: asString(row.description),
      archetype: rawArchetype as AgentArchetype | undefined,
      avatarColor: asString(row.avatar_color, '#1D6F52'),
      avatarInitials: asString(row.avatar_initials, 'AG'),
      version: asNumber(row.version, 1),
      status: (asString(row.status, 'active') as AgentSpec['status']) || 'active',
      environment,
      createdBy: asOptionalString(row.created_by),
      approvedBy: asOptionalString(row.approved_by),
      targetPlatform: asString(row.target_platform, 'cross-platform') as PlatformType,
      persona: parseJson(row.persona_json, {
        role: 'Operations Specialist',
        tone: 'Professional & Audit-Ready',
        communicationStyle: 'Concise and structured',
      }),
      systemPrompt: asString(row.system_prompt),
      trigger: parseJson(row.trigger_json, {
        type: 'manual',
        description: 'Manual execution',
        enabled: true,
      }),
      webhookEnabled: asNumber(row.webhook_enabled, 0) === 1,
      hasWebhookSecret: Boolean(asOptionalString(row.webhook_secret_encrypted)),
      inputs: parseJson(row.inputs_json, []),
      tools: parseJson(row.tools_json, []),
      blueprint: parseJson(row.blueprint_json, []),
      guardrails: parseJson(row.guardrails_json, []),
      edgeCaseRules: parseJson(row.edge_case_rules_json, []),
      successCriteria: parseJson(row.success_criteria_json, []),
      providerUsed: asString(row.provider_used, 'local') as AIProviderId,
      createdAt: asString(row.created_at),
      updatedAt: asString(row.updated_at),
    };
  }

  public async getAgent(id: string): Promise<AgentSpec | null> {
    const row = await this.sql.queryOne<Record<string, unknown>>(
      `SELECT a.*, w.enabled AS webhook_enabled, w.secret_encrypted AS webhook_secret_encrypted
       FROM agents a
       LEFT JOIN agent_webhooks w ON a.id = w.agent_id
       WHERE a.id = ?`,
      [id]
    );
    if (!row) return null;
    return this.mapAgentRow(row);
  }

  public async listAgents(): Promise<AgentSpec[]> {
    const rows = await this.sql.queryAll<Record<string, unknown>>(
      `SELECT a.*, w.enabled AS webhook_enabled, w.secret_encrypted AS webhook_secret_encrypted
       FROM agents a
       LEFT JOIN agent_webhooks w ON a.id = w.agent_id
       ORDER BY a.updated_at DESC, a.created_at DESC`
    );
    return rows.map((row) => this.mapAgentRow(row));
  }

  public async updateAgent(
    id: string,
    patch: Partial<AgentSpec> & { createdById?: string }
  ): Promise<AgentSpec | null> {
    return this.transaction(async () => {
      const current = await this.getAgent(id);
      if (!current) return null;
      const existingCreatedById = await this.getAgentCreatedById(id);

      const merged: AgentSpec & { createdById?: string } = {
        ...current,
        ...patch,
        id: current.id,
        sessionId: current.sessionId,
        createdAt: current.createdAt,
        createdById: patch.createdById ?? existingCreatedById,
        environment: patch.environment ?? current.environment ?? 'draft',
        approvedBy: 'approvedBy' in patch ? patch.approvedBy : current.approvedBy,
        persona: patch.persona ? { ...current.persona, ...patch.persona } : current.persona,
        trigger: patch.trigger ? { ...current.trigger, ...patch.trigger } : current.trigger,
        version: patch.version ?? current.version + 1,
        updatedAt: nowIso(),
      };

      return this.saveAgent(merged);
    });
  }

  public async deleteAgent(id: string): Promise<boolean> {
    return this.transaction(async () => {
      const existing = await this.sql.queryOne('SELECT id FROM agents WHERE id = ?', [id]);
      if (!existing) return false;
      await this.sql.execute('UPDATE sessions SET agent_id = NULL WHERE agent_id = ?', [id]);
      await this.sql.execute('DELETE FROM desktop_worker_jobs WHERE agent_id = ?', [id]);
      await this.sql.execute('DELETE FROM webhook_nonces WHERE agent_id = ?', [id]);
      await this.sql.execute('DELETE FROM scheduler_fires WHERE agent_id = ?', [id]);
      await this.sql.execute('DELETE FROM agents WHERE id = ?', [id]);
      return true;
    });
  }

  // ==================== AGENT RUNS & PENDING APPROVALS ====================

  public async saveAgentRun(run: AgentRun, runtime?: RunRuntimeState): Promise<AgentRun> {
    return this.transaction(async () => {
      const existing = await this.sql.queryOne<Record<string, unknown>>(
        `SELECT id, initiated_by_id, blueprint_snapshot_json, context_json, deadline_at, waiting_job_id
         FROM agent_runs WHERE id = ?`,
        [run.id]
      );

      const initiatedById =
        runtime?.initiatedById ??
        (existing ? asOptionalString(existing.initiated_by_id) : undefined) ??
        null;
      const blueprintSnapshotJson =
        runtime?.blueprintSnapshot !== undefined
          ? JSON.stringify(runtime.blueprintSnapshot)
          : (existing ? asOptionalString(existing.blueprint_snapshot_json) : undefined) ?? null;
      const contextJson =
        runtime?.executionContext !== undefined
          ? JSON.stringify(runtime.executionContext)
          : (existing ? asOptionalString(existing.context_json) : undefined) ?? null;
      const deadlineAt =
        runtime?.deadlineAt !== undefined
          ? runtime.deadlineAt
          : (existing ? asOptionalString(existing.deadline_at) : undefined) ?? null;
      const waitingJobId =
        runtime && 'waitingJobId' in runtime
          ? (runtime.waitingJobId ?? null)
          : (existing ? asOptionalString(existing.waiting_job_id) : undefined) ?? null;

      if (existing) {
        await this.sql.execute(
          `UPDATE agent_runs SET
            status = ?, inputs_json = ?, steps_json = ?, summary = ?,
            initiated_by = COALESCE(?, initiated_by),
            initiated_by_id = COALESCE(?, initiated_by_id),
            initiated_role = COALESCE(?, initiated_role),
            blueprint_snapshot_json = COALESCE(?, blueprint_snapshot_json),
            context_json = ?,
            deadline_at = ?,
            waiting_job_id = ?,
            finished_at = ?
           WHERE id = ?`,
          [
            run.status,
            JSON.stringify(run.inputs),
            JSON.stringify(run.steps),
            run.summary ?? null,
            run.initiatedBy ?? null,
            initiatedById,
            run.initiatedRole ?? null,
            blueprintSnapshotJson,
            contextJson,
            deadlineAt,
            waitingJobId,
            run.finishedAt ?? null,
            run.id,
          ]
        );
      } else {
        await this.sql.execute(
          `INSERT INTO agent_runs (
            id, agent_id, mode, status, inputs_json, steps_json, summary,
            initiated_by, initiated_by_id, initiated_role,
            blueprint_snapshot_json, context_json, deadline_at, waiting_job_id,
            started_at, finished_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            run.id,
            run.agentId,
            run.mode,
            run.status,
            JSON.stringify(run.inputs),
            JSON.stringify(run.steps),
            run.summary ?? null,
            run.initiatedBy ?? null,
            initiatedById,
            run.initiatedRole ?? null,
            blueprintSnapshotJson,
            contextJson,
            deadlineAt,
            waitingJobId,
            run.startedAt,
            run.finishedAt ?? null,
          ]
        );
      }

      return (await this.getAgentRun(run.id))!;
    });
  }

  private mapRunRow(row: Record<string, unknown>): AgentRun {
    const rawRole = asOptionalString(row.initiated_role);
    return {
      id: asString(row.id),
      agentId: asString(row.agent_id),
      agentName: asOptionalString(row.agent_name),
      initiatedBy: asOptionalString(row.initiated_by),
      initiatedRole: rawRole as UserRole | undefined,
      mode: (asString(row.mode, 'dry_run') as 'dry_run' | 'live') || 'dry_run',
      status: asString(row.status, 'running') as AgentRun['status'],
      inputs: parseJson<Record<string, unknown>>(row.inputs_json, {}),
      steps: parseJson(row.steps_json, []),
      summary: asOptionalString(row.summary),
      startedAt: asString(row.started_at),
      finishedAt: asOptionalString(row.finished_at),
    };
  }

  private mapRunRuntimeState(row: Record<string, unknown>): RunRuntimeState {
    return {
      initiatedById: asOptionalString(row.initiated_by_id),
      blueprintSnapshot: row.blueprint_snapshot_json
        ? parseJson<AgentBlueprintStep[] | undefined>(row.blueprint_snapshot_json, undefined)
        : undefined,
      executionContext: row.context_json
        ? parseJson<Record<string, unknown> | undefined>(row.context_json, undefined)
        : undefined,
      deadlineAt: asOptionalString(row.deadline_at),
      waitingJobId: asOptionalString(row.waiting_job_id) ?? null,
    };
  }

  public async getAgentRun(runId: string): Promise<AgentRun | null> {
    const row = await this.sql.queryOne<Record<string, unknown>>(
      `SELECT r.*, a.name AS agent_name
       FROM agent_runs r
       LEFT JOIN agents a ON r.agent_id = a.id
       WHERE r.id = ?`,
      [runId]
    );
    if (!row) return null;
    return this.mapRunRow(row);
  }

  public async getRunRuntimeState(runId: string): Promise<RunRuntimeState | null> {
    const row = await this.sql.queryOne<Record<string, unknown>>(
      `SELECT initiated_by_id, blueprint_snapshot_json, context_json, deadline_at, waiting_job_id
       FROM agent_runs WHERE id = ?`,
      [runId]
    );
    if (!row) return null;
    return this.mapRunRuntimeState(row);
  }

  public async findRunByWaitingJobId(
    jobId: string
  ): Promise<{ run: AgentRun; runtime: RunRuntimeState } | null> {
    const row = await this.sql.queryOne<Record<string, unknown>>(
      `SELECT r.*, a.name AS agent_name
       FROM agent_runs r
       LEFT JOIN agents a ON r.agent_id = a.id
       WHERE r.waiting_job_id = ?
       LIMIT 1`,
      [jobId]
    );
    if (!row) return null;
    return {
      run: this.mapRunRow(row),
      runtime: this.mapRunRuntimeState(row),
    };
  }

  public async listAgentRuns(agentId: string, limit = 100): Promise<AgentRun[]> {
    const safeLimit = Math.max(1, Math.min(500, Math.round(limit)));
    const rows = await this.sql.queryAll<Record<string, unknown>>(
      `SELECT r.*, a.name AS agent_name
       FROM agent_runs r
       LEFT JOIN agents a ON r.agent_id = a.id
       WHERE r.agent_id = ?
       ORDER BY r.started_at DESC
       LIMIT ?`,
      [agentId, safeLimit]
    );
    return rows.map((row) => this.mapRunRow(row));
  }

  /**
   * Reconciles orphaned `running` runs on startup (e.g. after crash/restart).
   * Runs actively waiting on a still-live DesktopWorkerJob within deadline are preserved;
   * all other in-flight `running` runs are marked `failed`.
   */
  public async reconcileStaleRuns(
    reason = 'Run interrupted by server restart before completion'
  ): Promise<number> {
    return this.transaction(async () => {
      const ts = nowIso();
      const rows = await this.sql.queryAll<Record<string, unknown>>(
        "SELECT * FROM agent_runs WHERE status = 'running'"
      );

      let reconciled = 0;
      for (const row of rows) {
        const waitingJobId = asOptionalString(row.waiting_job_id);
        const deadlineAt = asOptionalString(row.deadline_at);
        const isExpired = Boolean(deadlineAt && deadlineAt <= ts);

        if (waitingJobId && !isExpired) {
          const job = await this.getWorkerJob(waitingJobId);
          if (job && (job.status === 'queued' || job.status === 'claimed')) {
            continue;
          }
        }

        const run = this.mapRunRow(row);
        const failureText = isExpired
          ? `Run exceeded execution deadline (${deadlineAt})`
          : reason;
        const updatedSteps = run.steps.map((s) =>
          s.status === 'running'
            ? {
                ...s,
                status: 'failed' as const,
                finishedAt: ts,
                outputSummary: failureText,
              }
            : s
        );

        await this.sql.execute(
          `UPDATE agent_runs
           SET status = 'failed', steps_json = ?, summary = ?, waiting_job_id = NULL, finished_at = ?
           WHERE id = ?`,
          [JSON.stringify(updatedSteps), failureText, ts, run.id]
        );
        reconciled += 1;
      }

      return reconciled;
    });
  }

  /**
   * Marks any `running` run whose `deadline_at` has elapsed as `failed`,
   * and fails any linked pending/claimed worker job.
   */
  public async reconcileExpiredRuns(nowMs = Date.now()): Promise<number> {
    return this.transaction(async () => {
      const ts = new Date(nowMs).toISOString();
      const rows = await this.sql.queryAll<Record<string, unknown>>(
        `SELECT * FROM agent_runs
         WHERE status = 'running' AND deadline_at IS NOT NULL AND deadline_at <= ?`,
        [ts]
      );

      let failedCount = 0;
      for (const row of rows) {
        const run = this.mapRunRow(row);
        const waitingJobId = asOptionalString(row.waiting_job_id);
        const reason = `Run timed out after exceeding execution deadline (${asString(row.deadline_at)}).`;
        const updatedSteps = run.steps.map((s) =>
          s.status === 'running'
            ? {
                ...s,
                status: 'failed' as const,
                finishedAt: ts,
                outputSummary: reason,
              }
            : s
        );

        await this.sql.execute(
          `UPDATE agent_runs
           SET status = 'failed', steps_json = ?, summary = ?, waiting_job_id = NULL, finished_at = ?
           WHERE id = ?`,
          [JSON.stringify(updatedSteps), reason, ts, run.id]
        );

        if (waitingJobId) {
          await this.sql.execute(
            `UPDATE desktop_worker_jobs
             SET status = 'failed', completed_at = ?, lease_expires_at = NULL,
                 last_error = ?, output = COALESCE(output, ?)
             WHERE id = ? AND status IN ('queued', 'claimed')`,
            [ts, reason, reason, waitingJobId]
          );
        }
        failedCount += 1;
      }

      return failedCount;
    });
  }

  public async countStaleRunningRuns(staleAfterMs = 10 * 60_000): Promise<number> {
    const cutoffIso = new Date(Date.now() - staleAfterMs).toISOString();
    const now = nowIso();
    const row = await this.sql.queryOne<Record<string, unknown>>(
      `SELECT COUNT(*) AS count FROM agent_runs
       WHERE status = 'running'
         AND (
           (deadline_at IS NOT NULL AND deadline_at <= ?)
           OR (started_at <= ?)
         )`,
      [now, cutoffIso]
    );
    return asNumber(row?.count, 0);
  }

  public async listPendingApprovals(): Promise<PendingApprovalItem[]> {
    const rows = await this.sql.queryAll<Record<string, unknown>>(
      `SELECT r.*, a.name AS agent_name, a.codename AS agent_codename
       FROM agent_runs r
       INNER JOIN agents a ON r.agent_id = a.id
       WHERE r.status = 'awaiting_approval'
       ORDER BY r.started_at DESC`
    );

    const items: PendingApprovalItem[] = [];
    for (const row of rows) {
      const run = this.mapRunRow(row);
      const awaitingStep = run.steps.find((s) => s.status === 'awaiting_approval');
      if (!awaitingStep) continue;
      items.push({
        runId: run.id,
        agentId: run.agentId,
        agentName: asString(row.agent_name, 'Echoform Agent'),
        agentCodename: asString(row.agent_codename, 'agent'),
        mode: run.mode,
        initiatedBy: run.initiatedBy ?? 'Maya Chen',
        initiatedRole: run.initiatedRole ?? 'maker',
        stepId: awaitingStep.stepId,
        stepOrder: awaitingStep.order,
        stepTitle: awaitingStep.title,
        capability: awaitingStep.capability,
        connectorName: awaitingStep.connectorName,
        approvalPrompt:
          awaitingStep.approvalPrompt ??
          `Approve Step ${awaitingStep.order} ("${awaitingStep.title}") before continuing execution.`,
        policyTriggered: awaitingStep.policyTriggered,
        artifacts: awaitingStep.artifacts ?? [],
        startedAt: run.startedAt,
      });
    }
    return items;
  }

  // ==================== ENTERPRISE CONNECTORS ====================

  private mapConnectorRow(row: Record<string, unknown>): EnterpriseConnector {
    return {
      id: asString(row.id),
      slug: asString(row.slug),
      name: asString(row.name),
      vendor: asString(row.vendor),
      category: asString(row.category, 'mcp_custom') as ConnectorCategory,
      description: asString(row.description),
      capabilities: parseJson<AgentCapability[]>(row.capabilities_json, []),
      riskTier: asString(row.risk_tier, 'READ_ONLY') as ConnectorRiskTier,
      authType: asString(row.auth_type, 'vault_api_key') as ConnectorAuthType,
      endpointUrl: asString(row.endpoint_url),
      vaultSecretPath: asString(row.vault_secret_path),
      allowedDomains: parseJson<string[]>(row.allowed_domains_json, []),
      rateLimitPerHour: asNumber(row.rate_limit_per_hour, 120),
      enabled: asNumber(row.enabled, 1) === 1,
      status: asString(row.status, 'connected') as EnterpriseConnector['status'],
      // NEVER expose raw secret_value — boolean indicator only
      hasSecretConfigured: Boolean(asOptionalString(row.secret_value)),
      lastTestedAt: asOptionalString(row.last_tested_at),
      lastTestMessage: asOptionalString(row.last_test_message),
      config: parseJson<Record<string, string>>(row.config_json, {}),
      createdAt: asString(row.created_at),
      updatedAt: asString(row.updated_at),
    };
  }

  public async countConnectors(): Promise<number> {
    const row = await this.sql.queryOne<Record<string, unknown>>(
      'SELECT COUNT(*) AS count FROM connectors'
    );
    return asNumber(row?.count, 0);
  }

  public async listConnectors(): Promise<EnterpriseConnector[]> {
    const rows = await this.sql.queryAll<Record<string, unknown>>(
      'SELECT * FROM connectors ORDER BY created_at ASC, name ASC'
    );
    return rows.map((row) => this.mapConnectorRow(row));
  }

  public async getConnector(id: string): Promise<EnterpriseConnector | null> {
    const row = await this.sql.queryOne<Record<string, unknown>>(
      'SELECT * FROM connectors WHERE id = ?',
      [id]
    );
    if (!row) return null;
    return this.mapConnectorRow(row);
  }

  public async getConnectorBySlug(slug: string): Promise<EnterpriseConnector | null> {
    const row = await this.sql.queryOne<Record<string, unknown>>(
      'SELECT * FROM connectors WHERE slug = ?',
      [slug]
    );
    if (!row) return null;
    return this.mapConnectorRow(row);
  }

  public async getConnectorDecryptedSecret(id: string): Promise<string | undefined> {
    const row = await this.sql.queryOne<Record<string, unknown>>(
      'SELECT secret_value FROM connectors WHERE id = ?',
      [id]
    );
    return decryptSecret(asOptionalString(row?.secret_value));
  }

  public async createConnector(
    payload: CreateConnectorPayload & {
      id?: string;
      slug?: string;
      status?: EnterpriseConnector['status'];
      lastTestedAt?: string;
      lastTestMessage?: string;
    }
  ): Promise<EnterpriseConnector> {
    return this.transaction(
      async () => {
        const id = payload.id ?? createId('conn');
        const baseSlug =
          (
            payload.slug ??
            payload.name
              .toLowerCase()
              .replace(/[^a-z0-9]+/g, '-')
              .replace(/^-+|-+$/g, '')
              .slice(0, 48)
          ) || id;

        let slug = baseSlug;
        let suffix = 1;
        while (await this.getConnectorBySlug(slug)) {
          slug = `${baseSlug}-${suffix++}`;
        }

        const ts = nowIso();
        const enabled = payload.enabled ?? true;
        const defaultStatus: EnterpriseConnector['status'] =
          payload.status ??
          (!enabled
            ? 'disconnected'
            : payload.authType === 'local_sandbox'
              ? 'sandbox_live'
              : 'connected');

        const encryptedSecret = payload.secretValue?.trim()
          ? encryptSecret(payload.secretValue.trim())
          : null;

        await this.sql.execute(
          `INSERT INTO connectors (
            id, slug, name, vendor, category, description,
            capabilities_json, risk_tier, auth_type, endpoint_url, vault_secret_path,
            allowed_domains_json, rate_limit_per_hour, enabled, status,
            secret_value, last_tested_at, last_test_message, config_json,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            id,
            slug,
            payload.name.trim(),
            payload.vendor.trim(),
            payload.category,
            payload.description.trim(),
            JSON.stringify(payload.capabilities),
            payload.riskTier,
            payload.authType,
            payload.endpointUrl.trim(),
            payload.vaultSecretPath.trim(),
            JSON.stringify(payload.allowedDomains ?? []),
            Math.max(1, Math.round(payload.rateLimitPerHour ?? 120)),
            enabled ? 1 : 0,
            defaultStatus,
            encryptedSecret,
            payload.lastTestedAt ?? null,
            payload.lastTestMessage ?? null,
            JSON.stringify(payload.config ?? {}),
            ts,
            ts,
          ]
        );

        return (await this.getConnector(id))!;
      },
      { actorRole: 'admin' }
    );
  }

  public async updateConnector(
    id: string,
    payload: UpdateConnectorPayload & {
      status?: EnterpriseConnector['status'];
      lastTestedAt?: string;
      lastTestMessage?: string;
    }
  ): Promise<EnterpriseConnector | null> {
    return this.transaction(
      async () => {
        const existing = await this.sql.queryOne<Record<string, unknown>>(
          'SELECT * FROM connectors WHERE id = ?',
          [id]
        );
        if (!existing) return null;

        const nextName = payload.name !== undefined ? payload.name.trim() : asString(existing.name);
        const nextDesc =
          payload.description !== undefined
            ? payload.description.trim()
            : asString(existing.description);
        const nextRiskTier = payload.riskTier ?? asString(existing.risk_tier);
        const nextAuthType = payload.authType ?? asString(existing.auth_type);
        const nextEndpointUrl =
          payload.endpointUrl !== undefined
            ? payload.endpointUrl.trim()
            : asString(existing.endpoint_url);
        const nextVaultPath =
          payload.vaultSecretPath !== undefined
            ? payload.vaultSecretPath.trim()
            : asString(existing.vault_secret_path);
        const nextAllowedDomains =
          payload.allowedDomains !== undefined
            ? JSON.stringify(payload.allowedDomains)
            : asString(existing.allowed_domains_json, '[]');
        const nextRateLimit =
          payload.rateLimitPerHour !== undefined
            ? Math.max(1, Math.round(payload.rateLimitPerHour))
            : asNumber(existing.rate_limit_per_hour, 120);
        const nextEnabled =
          payload.enabled !== undefined
            ? payload.enabled
              ? 1
              : 0
            : asNumber(existing.enabled, 1);
        const nextStatus =
          payload.status ??
          (payload.enabled === false
            ? 'disconnected'
            : payload.enabled === true && asString(existing.status) === 'disconnected'
              ? nextAuthType === 'local_sandbox'
                ? 'sandbox_live'
                : 'connected'
              : asString(existing.status, 'connected'));
        const existingSecretRaw = asOptionalString(existing.secret_value);
        const nextSecretValue =
          payload.secretValue !== undefined
            ? payload.secretValue.trim()
              ? encryptSecret(payload.secretValue.trim())
              : null
            : existingSecretRaw
              ? encryptSecret(existingSecretRaw)
              : null;
        const nextLastTestedAt =
          payload.lastTestedAt !== undefined
            ? payload.lastTestedAt
            : (asOptionalString(existing.last_tested_at) ?? null);
        const nextLastTestMessage =
          payload.lastTestMessage !== undefined
            ? payload.lastTestMessage
            : (asOptionalString(existing.last_test_message) ?? null);
        const nextConfigJson =
          payload.config !== undefined
            ? JSON.stringify(payload.config)
            : asString(existing.config_json, '{}');

        await this.sql.execute(
          `UPDATE connectors SET
            name = ?, description = ?, risk_tier = ?, auth_type = ?,
            endpoint_url = ?, vault_secret_path = ?, allowed_domains_json = ?,
            rate_limit_per_hour = ?, enabled = ?, status = ?, secret_value = ?,
            last_tested_at = ?, last_test_message = ?, config_json = ?, updated_at = ?
           WHERE id = ?`,
          [
            nextName,
            nextDesc,
            nextRiskTier,
            nextAuthType,
            nextEndpointUrl,
            nextVaultPath,
            nextAllowedDomains,
            nextRateLimit,
            nextEnabled,
            nextStatus,
            nextSecretValue,
            nextLastTestedAt,
            nextLastTestMessage,
            nextConfigJson,
            nowIso(),
            id,
          ]
        );

        return this.getConnector(id);
      },
      { actorRole: 'admin' }
    );
  }

  public async deleteConnector(id: string): Promise<boolean> {
    return this.transaction(
      async () => {
        const existing = await this.sql.queryOne('SELECT id FROM connectors WHERE id = ?', [id]);
        if (!existing) return false;
        await this.sql.execute('DELETE FROM connectors WHERE id = ?', [id]);
        return true;
      },
      { actorRole: 'admin' }
    );
  }

  // ==================== GOVERNANCE POLICIES ====================

  private mapPolicyRow(row: Record<string, unknown>): GovernancePolicy {
    return {
      id: asString(row.id),
      name: asString(row.name),
      description: asString(row.description),
      category: asString(row.category, 'maker_checker') as GovernancePolicy['category'],
      enabled: asNumber(row.enabled, 1) === 1,
      enforcement: asString(row.enforcement, 'require_approval') as GovernancePolicy['enforcement'],
      thresholdAmount: asOptionalNumber(row.threshold_amount),
      allowedDomains: row.allowed_domains_json
        ? parseJson<string[] | undefined>(row.allowed_domains_json, undefined)
        : undefined,
      requireFourEyes:
        row.require_four_eyes !== null && row.require_four_eyes !== undefined
          ? asNumber(row.require_four_eyes, 0) === 1
          : undefined,
      updatedAt: asString(row.updated_at),
    };
  }

  public async countPolicies(): Promise<number> {
    const row = await this.sql.queryOne<Record<string, unknown>>(
      'SELECT COUNT(*) AS count FROM governance_policies'
    );
    return asNumber(row?.count, 0);
  }

  public async listPolicies(): Promise<GovernancePolicy[]> {
    const rows = await this.sql.queryAll<Record<string, unknown>>(
      'SELECT * FROM governance_policies ORDER BY id ASC'
    );
    return rows.map((row) => this.mapPolicyRow(row));
  }

  public async getPolicy(id: string): Promise<GovernancePolicy | null> {
    const row = await this.sql.queryOne<Record<string, unknown>>(
      'SELECT * FROM governance_policies WHERE id = ?',
      [id]
    );
    if (!row) return null;
    return this.mapPolicyRow(row);
  }

  public async upsertPolicy(policy: GovernancePolicy): Promise<GovernancePolicy> {
    return this.transaction(
      async () => {
        const existing = await this.sql.queryOne(
          'SELECT id FROM governance_policies WHERE id = ?',
          [policy.id]
        );
        const ts = policy.updatedAt || nowIso();

        if (existing) {
          await this.sql.execute(
            `UPDATE governance_policies SET
              name = ?, description = ?, category = ?, enabled = ?, enforcement = ?,
              threshold_amount = ?, allowed_domains_json = ?, require_four_eyes = ?, updated_at = ?
             WHERE id = ?`,
            [
              policy.name,
              policy.description,
              policy.category,
              policy.enabled ? 1 : 0,
              policy.enforcement,
              policy.thresholdAmount ?? null,
              policy.allowedDomains ? JSON.stringify(policy.allowedDomains) : null,
              policy.requireFourEyes !== undefined ? (policy.requireFourEyes ? 1 : 0) : null,
              ts,
              policy.id,
            ]
          );
        } else {
          await this.sql.execute(
            `INSERT INTO governance_policies (
              id, name, description, category, enabled, enforcement,
              threshold_amount, allowed_domains_json, require_four_eyes, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              policy.id,
              policy.name,
              policy.description,
              policy.category,
              policy.enabled ? 1 : 0,
              policy.enforcement,
              policy.thresholdAmount ?? null,
              policy.allowedDomains ? JSON.stringify(policy.allowedDomains) : null,
              policy.requireFourEyes !== undefined ? (policy.requireFourEyes ? 1 : 0) : null,
              ts,
            ]
          );
        }

        return (await this.getPolicy(policy.id))!;
      },
      { actorRole: 'admin' }
    );
  }

  public async updatePolicy(
    id: string,
    patch: Partial<
      Pick<
        GovernancePolicy,
        'enabled' | 'enforcement' | 'thresholdAmount' | 'allowedDomains' | 'requireFourEyes'
      >
    >
  ): Promise<GovernancePolicy | null> {
    const current = await this.getPolicy(id);
    if (!current) return null;
    return this.upsertPolicy({
      ...current,
      ...patch,
      updatedAt: nowIso(),
    });
  }

  // ==================== SECURITY GOVERNANCE CONFIG ====================

  public async hasSecurityConfig(): Promise<boolean> {
    const row = await this.sql.queryOne('SELECT id FROM security_governance WHERE id = 1');
    return Boolean(row);
  }

  public async getSecurityConfig(): Promise<SecurityGovernanceConfig> {
    const row = await this.sql.queryOne<Record<string, unknown>>(
      'SELECT * FROM security_governance WHERE id = 1'
    );
    const defaults = buildDefaultSecurityConfig();
    if (!row) return defaults;
    const parsed = parseJson<Partial<SecurityGovernanceConfig>>(row.config_json, {});
    return {
      ...defaults,
      ...parsed,
      updatedAt: asString(row.updated_at, defaults.updatedAt),
    };
  }

  public async saveSecurityConfig(
    config: SecurityGovernanceConfig
  ): Promise<SecurityGovernanceConfig> {
    return this.transaction(
      async () => {
        const ts = nowIso();
        const merged: SecurityGovernanceConfig = { ...config, updatedAt: ts };
        const existing = await this.sql.queryOne('SELECT id FROM security_governance WHERE id = 1');
        if (existing) {
          await this.sql.execute(
            'UPDATE security_governance SET config_json = ?, updated_at = ? WHERE id = 1',
            [JSON.stringify(merged), ts]
          );
        } else {
          await this.sql.execute(
            'INSERT INTO security_governance (id, config_json, updated_at) VALUES (1, ?, ?)',
            [JSON.stringify(merged), ts]
          );
        }
        return this.getSecurityConfig();
      },
      { actorRole: 'admin' }
    );
  }

  public async updateSecurityConfig(
    patch: Partial<SecurityGovernanceConfig>
  ): Promise<SecurityGovernanceConfig> {
    const current = await this.getSecurityConfig();
    return this.saveSecurityConfig({
      ...current,
      ...patch,
    });
  }

  // ==================== HASH-CHAINED AUDIT LOGS ====================

  private mapAuditRow(row: Record<string, unknown>): AuditLogEntry {
    return {
      id: asString(row.id),
      seq: asNumber(row.seq, 0),
      timestamp: asString(row.timestamp),
      actorId: asString(row.actor_id),
      actorName: asString(row.actor_name),
      actorRole: asString(row.actor_role, 'maker') as UserRole,
      appSource: asString(row.app_source, 'workforce') as AuditLogEntry['appSource'],
      action: asString(row.action),
      resourceType: asString(row.resource_type, 'agent') as AuditLogEntry['resourceType'],
      resourceId: asString(row.resource_id),
      summary: asString(row.summary),
      outcome: asString(row.outcome, 'success') as AuditLogEntry['outcome'],
      metadata: parseJson<Record<string, unknown>>(row.metadata_json, {}),
      prevHash: asString(row.prev_hash),
      entryHash: asString(row.entry_hash),
    };
  }

  public async countAuditLogs(): Promise<number> {
    const row = await this.sql.queryOne<Record<string, unknown>>(
      'SELECT COUNT(*) AS count FROM audit_logs'
    );
    return asNumber(row?.count, 0);
  }

  public async getLatestAuditEntry(): Promise<{ seq: number; entryHash: string } | null> {
    const row = await this.sql.queryOne<Record<string, unknown>>(
      'SELECT seq, entry_hash FROM audit_logs ORDER BY seq DESC LIMIT 1'
    );
    if (!row) return null;
    return {
      seq: asNumber(row.seq, 0),
      entryHash: asString(row.entry_hash),
    };
  }

  public async insertAuditLog(entry: AuditLogEntry): Promise<AuditLogEntry> {
    await this.sql.execute(
      `INSERT INTO audit_logs (
        seq, id, timestamp, actor_id, actor_name, actor_role,
        app_source, action, resource_type, resource_id, summary,
        outcome, metadata_json, prev_hash, entry_hash
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        entry.seq,
        entry.id,
        entry.timestamp,
        entry.actorId,
        entry.actorName,
        entry.actorRole,
        entry.appSource,
        entry.action,
        entry.resourceType,
        entry.resourceId,
        entry.summary,
        entry.outcome,
        JSON.stringify(entry.metadata ?? {}),
        entry.prevHash,
        entry.entryHash,
      ]
    );
    return entry;
  }

  public async listAuditLogs(limit = 100): Promise<AuditLogEntry[]> {
    const safeLimit = Math.max(1, Math.min(500, Math.round(limit)));
    const rows = await this.sql.queryAll<Record<string, unknown>>(
      'SELECT * FROM audit_logs ORDER BY seq DESC LIMIT ?',
      [safeLimit]
    );
    return rows.map((row) => this.mapAuditRow(row));
  }

  public async listAllAuditLogsAsc(): Promise<AuditLogEntry[]> {
    const rows = await this.sql.queryAll<Record<string, unknown>>(
      'SELECT * FROM audit_logs ORDER BY seq ASC'
    );
    return rows.map((row) => this.mapAuditRow(row));
  }

  public async listAuditLogsAfter(afterSeq: number, limit = 500): Promise<AuditLogEntry[]> {
    const safeLimit = Math.max(1, Math.min(2000, Math.round(limit)));
    const rows = await this.sql.queryAll<Record<string, unknown>>(
      'SELECT * FROM audit_logs WHERE seq > ? ORDER BY seq ASC LIMIT ?',
      [afterSeq, safeLimit]
    );
    return rows.map((row) => this.mapAuditRow(row));
  }

  // ==================== LIVE STATEFUL BANK-OPS SANDBOX ====================

  public async clearLiveSandbox(): Promise<void> {
    await this.transaction(async () => {
      await this.sql.execute('DELETE FROM sandbox_mails');
      await this.sql.execute('DELETE FROM sandbox_wires');
      await this.sql.execute('DELETE FROM sandbox_recon');
      await this.sql.execute('DELETE FROM sandbox_compliance');
    });
  }

  public async countSandboxWires(): Promise<number> {
    const row = await this.sql.queryOne<Record<string, unknown>>(
      'SELECT COUNT(*) AS count FROM sandbox_wires'
    );
    return asNumber(row?.count, 0);
  }

  private mapMailRow(row: Record<string, unknown>): SandboxMailMessage {
    return {
      id: asString(row.id),
      folder: (asString(row.folder, 'inbox') as 'inbox' | 'sent') || 'inbox',
      from: asString(row.sender),
      to: asString(row.recipient),
      cc: asOptionalString(row.cc),
      subject: asString(row.subject),
      body: asString(row.body),
      wireRef: asOptionalString(row.wire_ref),
      severity: asOptionalString(row.severity) as 'urgent' | 'normal' | undefined,
      receivedAt: asString(row.received_at),
      read: asNumber(row.is_read, 0) === 1,
    };
  }

  public async listSandboxMails(folder?: 'inbox' | 'sent'): Promise<SandboxMailMessage[]> {
    const rows = folder
      ? await this.sql.queryAll<Record<string, unknown>>(
          'SELECT * FROM sandbox_mails WHERE folder = ? ORDER BY received_at DESC',
          [folder]
        )
      : await this.sql.queryAll<Record<string, unknown>>(
          'SELECT * FROM sandbox_mails ORDER BY received_at DESC'
        );
    return rows.map((row) => this.mapMailRow(row));
  }

  public async insertSandboxMail(mail: SandboxMailMessage): Promise<SandboxMailMessage> {
    await this.sql.execute(
      `INSERT INTO sandbox_mails (
        id, folder, sender, recipient, cc, subject, body, wire_ref, severity, received_at, is_read
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET
        folder = EXCLUDED.folder,
        sender = EXCLUDED.sender,
        recipient = EXCLUDED.recipient,
        cc = EXCLUDED.cc,
        subject = EXCLUDED.subject,
        body = EXCLUDED.body,
        wire_ref = EXCLUDED.wire_ref,
        severity = EXCLUDED.severity,
        received_at = EXCLUDED.received_at,
        is_read = EXCLUDED.is_read`,
      [
        mail.id,
        mail.folder,
        mail.from,
        mail.to,
        mail.cc ?? null,
        mail.subject,
        mail.body,
        mail.wireRef ?? null,
        mail.severity ?? null,
        mail.receivedAt,
        mail.read ? 1 : 0,
      ]
    );
    return mail;
  }

  public async insertSentMail(input: {
    from: string;
    to: string;
    cc?: string;
    subject: string;
    body: string;
    wireRef?: string;
    severity?: 'urgent' | 'normal';
  }): Promise<SandboxMailMessage> {
    const mail: SandboxMailMessage = {
      id: createId('mail'),
      folder: 'sent',
      from: input.from,
      to: input.to,
      cc: input.cc,
      subject: input.subject,
      body: input.body,
      wireRef: input.wireRef,
      severity: input.severity ?? 'urgent',
      receivedAt: nowIso(),
      read: true,
    };
    return this.insertSandboxMail(mail);
  }

  public async markMailRead(id: string): Promise<SandboxMailMessage | null> {
    const existing = await this.sql.queryOne<Record<string, unknown>>(
      'SELECT * FROM sandbox_mails WHERE id = ?',
      [id]
    );
    if (!existing) return null;
    await this.sql.execute('UPDATE sandbox_mails SET is_read = 1 WHERE id = ?', [id]);
    const updated = await this.sql.queryOne<Record<string, unknown>>(
      'SELECT * FROM sandbox_mails WHERE id = ?',
      [id]
    );
    return updated ? this.mapMailRow(updated) : null;
  }

  private mapWireRow(row: Record<string, unknown>): SandboxWireRecord {
    return {
      wireRef: asString(row.wire_ref),
      accountNumber: asString(row.account_number),
      counterparty: asString(row.counterparty),
      currency: asString(row.currency, 'USD'),
      instructedAmount: asNumber(row.instructed_amount, 0),
      settledAmount: asNumber(row.settled_amount, 0),
      varianceAmount: asNumber(row.variance_amount, 0),
      valueDate: asString(row.value_date),
      cutoffWindow: asString(row.cutoff_window),
      status: asString(row.status, 'UNRECONCILED') as SandboxWireRecord['status'],
      holdReference: asOptionalString(row.hold_reference),
      holdPlacedBy: asOptionalString(row.hold_placed_by),
      holdPlacedAt: asOptionalString(row.hold_placed_at),
      notes: asOptionalString(row.notes),
    };
  }

  public async upsertSandboxWire(wire: SandboxWireRecord): Promise<SandboxWireRecord> {
    await this.sql.execute(
      `INSERT INTO sandbox_wires (
        wire_ref, account_number, counterparty, currency,
        instructed_amount, settled_amount, variance_amount,
        value_date, cutoff_window, status,
        hold_reference, hold_placed_by, hold_placed_at, notes
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (wire_ref) DO UPDATE SET
        account_number = EXCLUDED.account_number,
        counterparty = EXCLUDED.counterparty,
        currency = EXCLUDED.currency,
        instructed_amount = EXCLUDED.instructed_amount,
        settled_amount = EXCLUDED.settled_amount,
        variance_amount = EXCLUDED.variance_amount,
        value_date = EXCLUDED.value_date,
        cutoff_window = EXCLUDED.cutoff_window,
        status = EXCLUDED.status,
        hold_reference = EXCLUDED.hold_reference,
        hold_placed_by = EXCLUDED.hold_placed_by,
        hold_placed_at = EXCLUDED.hold_placed_at,
        notes = EXCLUDED.notes`,
      [
        wire.wireRef,
        wire.accountNumber,
        wire.counterparty,
        wire.currency,
        wire.instructedAmount,
        wire.settledAmount,
        wire.varianceAmount,
        wire.valueDate,
        wire.cutoffWindow,
        wire.status,
        wire.holdReference ?? null,
        wire.holdPlacedBy ?? null,
        wire.holdPlacedAt ?? null,
        wire.notes ?? null,
      ]
    );
    return (await this.getWire(wire.wireRef))!;
  }

  public async getWire(wireRef: string): Promise<SandboxWireRecord | null> {
    const row = await this.sql.queryOne<Record<string, unknown>>(
      'SELECT * FROM sandbox_wires WHERE UPPER(wire_ref) = UPPER(?)',
      [wireRef.trim()]
    );
    if (!row) return null;
    return this.mapWireRow(row);
  }

  public async listSandboxWires(): Promise<SandboxWireRecord[]> {
    const rows = await this.sql.queryAll<Record<string, unknown>>(
      'SELECT * FROM sandbox_wires ORDER BY wire_ref DESC'
    );
    return rows.map((row) => this.mapWireRow(row));
  }

  public async placeWireHold(
    wireRef: string,
    placedBy: string,
    notes?: string
  ): Promise<SandboxWireRecord | null> {
    const existing = await this.getWire(wireRef);
    if (!existing) return null;

    const holdReference =
      existing.holdReference ?? `HLD-2026-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
    const holdPlacedAt = nowIso();
    const combinedNotes = notes
      ? `${existing.notes ? `${existing.notes} | ` : ''}${notes}`
      : existing.notes;

    await this.sql.execute(
      `UPDATE sandbox_wires SET
        status = 'HOLD_PLACED',
        hold_reference = ?,
        hold_placed_by = ?,
        hold_placed_at = ?,
        notes = ?
       WHERE wire_ref = ?`,
      [holdReference, placedBy, holdPlacedAt, combinedNotes ?? null, existing.wireRef]
    );

    return this.getWire(existing.wireRef);
  }

  private mapReconRow(row: Record<string, unknown>): SandboxReconEntry {
    return {
      id: asString(row.id),
      batchId: asString(row.batch_id),
      wireRef: asString(row.wire_ref),
      instructedAmount: asNumber(row.instructed_amount, 0),
      settledAmount: asNumber(row.settled_amount, 0),
      varianceAmount: asNumber(row.variance_amount, 0),
      thresholdExceeded: asNumber(row.threshold_exceeded, 0) === 1,
      reconciledBy: asString(row.reconciled_by),
      reconciledAt: asString(row.reconciled_at),
      status: asString(row.status, 'OPEN_VARIANCE') as SandboxReconEntry['status'],
    };
  }

  public async insertReconEntry(
    entry: Omit<SandboxReconEntry, 'id' | 'reconciledAt'> & { id?: string; reconciledAt?: string }
  ): Promise<SandboxReconEntry> {
    const record: SandboxReconEntry = {
      id: entry.id ?? createId('rec'),
      batchId: entry.batchId,
      wireRef: entry.wireRef,
      instructedAmount: entry.instructedAmount,
      settledAmount: entry.settledAmount,
      varianceAmount: entry.varianceAmount,
      thresholdExceeded: entry.thresholdExceeded,
      reconciledBy: entry.reconciledBy,
      reconciledAt: entry.reconciledAt ?? nowIso(),
      status: entry.status,
    };
    await this.sql.execute(
      `INSERT INTO sandbox_recon (
        id, batch_id, wire_ref, instructed_amount, settled_amount,
        variance_amount, threshold_exceeded, reconciled_by, reconciled_at, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        record.id,
        record.batchId,
        record.wireRef,
        record.instructedAmount,
        record.settledAmount,
        record.varianceAmount,
        record.thresholdExceeded ? 1 : 0,
        record.reconciledBy,
        record.reconciledAt,
        record.status,
      ]
    );
    return record;
  }

  public async listReconEntries(): Promise<SandboxReconEntry[]> {
    const rows = await this.sql.queryAll<Record<string, unknown>>(
      'SELECT * FROM sandbox_recon ORDER BY reconciled_at DESC'
    );
    return rows.map((row) => this.mapReconRow(row));
  }

  private mapComplianceRow(row: Record<string, unknown>): SandboxComplianceCase {
    return {
      caseId: asString(row.case_id),
      wireRef: asString(row.wire_ref),
      counterparty: asString(row.counterparty),
      varianceAmount: asNumber(row.variance_amount, 0),
      severity: asString(row.severity, 'HIGH') as SandboxComplianceCase['severity'],
      status: asString(row.status, 'OPEN_PENDING_REVIEW') as SandboxComplianceCase['status'],
      sanctionsScreenResult: asString(
        row.sanctions_screen_result,
        'PENDING_SCREENING'
      ) as SandboxComplianceCase['sanctionsScreenResult'],
      filedBy: asString(row.filed_by),
      filedAt: asString(row.filed_at),
      summary: asString(row.summary),
    };
  }

  public async insertComplianceCase(
    input: Omit<SandboxComplianceCase, 'caseId' | 'filedAt' | 'sanctionsScreenResult'> & {
      caseId?: string;
      filedAt?: string;
      sanctionsScreenResult: SandboxComplianceCase['sanctionsScreenResult'] | 'PENDING_SCREENING';
    }
  ): Promise<SandboxComplianceCase> {
    const record: SandboxComplianceCase = {
      caseId: input.caseId ?? `EXC-2026-${crypto.randomBytes(2).toString('hex').toUpperCase()}`,
      wireRef: input.wireRef,
      counterparty: input.counterparty,
      varianceAmount: input.varianceAmount,
      severity: input.severity,
      status: input.status,
      sanctionsScreenResult:
        input.sanctionsScreenResult as SandboxComplianceCase['sanctionsScreenResult'],
      filedBy: input.filedBy,
      filedAt: input.filedAt ?? nowIso(),
      summary: input.summary,
    };
    await this.sql.execute(
      `INSERT INTO sandbox_compliance (
        case_id, wire_ref, counterparty, variance_amount, severity,
        status, sanctions_screen_result, filed_by, filed_at, summary
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        record.caseId,
        record.wireRef,
        record.counterparty,
        record.varianceAmount,
        record.severity,
        record.status,
        record.sanctionsScreenResult,
        record.filedBy,
        record.filedAt,
        record.summary,
      ]
    );
    return record;
  }

  public async listComplianceCases(): Promise<SandboxComplianceCase[]> {
    const rows = await this.sql.queryAll<Record<string, unknown>>(
      'SELECT * FROM sandbox_compliance ORDER BY filed_at DESC'
    );
    return rows.map((row) => this.mapComplianceRow(row));
  }

  public async getLiveSandboxState(): Promise<LiveSandboxState> {
    const [mails, wires, reconEntries, complianceCases] = await Promise.all([
      this.listSandboxMails(),
      this.listSandboxWires(),
      this.listReconEntries(),
      this.listComplianceCases(),
    ]);
    return {
      mails,
      wires,
      reconEntries,
      complianceCases,
      lastUpdatedAt: nowIso(),
    };
  }

  // ==================== USERS & AUTH ====================

  private mapUserRow(row: Record<string, unknown>): DbAuthUser {
    return {
      id: asString(row.id),
      email: asString(row.email),
      name: asString(row.name),
      role: asString(row.role, 'maker') as UserRole,
      title: asString(row.title, ''),
      department: asString(row.department, ''),
      active: asNumber(row.active, 1) === 1,
      createdAt: asString(row.created_at),
      lastLoginAt: asOptionalString(row.last_login_at),
      mustChangePassword: asNumber(row.must_change_password, 0) === 1,
    };
  }

  private mapUserRowWithSecrets(row: Record<string, unknown>): DbAuthUserWithSecrets {
    return {
      ...this.mapUserRow(row),
      passwordHash: asString(row.password_hash),
      tokenVersion: asNumber(row.token_version, 0),
    };
  }

  public async countUsers(): Promise<number> {
    const row = await this.sql.queryOne<Record<string, unknown>>(
      'SELECT COUNT(*) AS count FROM users'
    );
    return asNumber(row?.count, 0);
  }

  /** Never includes passwordHash or tokenVersion. */
  public async listUsers(): Promise<DbAuthUser[]> {
    const rows = await this.sql.queryAll<Record<string, unknown>>(
      'SELECT * FROM users ORDER BY created_at ASC, name ASC'
    );
    return rows.map((row) => this.mapUserRow(row));
  }

  public async getUserById(id: string): Promise<DbAuthUserWithSecrets | null> {
    const row = await this.sql.queryOne<Record<string, unknown>>(
      'SELECT * FROM users WHERE id = ?',
      [id]
    );
    if (!row) return null;
    return this.mapUserRowWithSecrets(row);
  }

  public async getUserByEmail(email: string): Promise<DbAuthUserWithSecrets | null> {
    const row = await this.sql.queryOne<Record<string, unknown>>(
      'SELECT * FROM users WHERE LOWER(email) = LOWER(?)',
      [email.trim()]
    );
    if (!row) return null;
    return this.mapUserRowWithSecrets(row);
  }

  public async getUserByOidcIdentity(
    issuer: string,
    sub: string
  ): Promise<DbAuthUserWithSecrets | null> {
    const cleanIssuer = issuer.trim();
    const cleanSub = sub.trim();
    if (!cleanIssuer || !cleanSub) return null;
    const row = await this.sql.queryOne<Record<string, unknown>>(
      'SELECT * FROM users WHERE oidc_issuer = ? AND oidc_sub = ?',
      [cleanIssuer, cleanSub]
    );
    if (!row) return null;
    return this.mapUserRowWithSecrets(row);
  }

  public async linkUserOidcIdentity(id: string, issuer: string, sub: string): Promise<void> {
    const cleanIssuer = issuer.trim();
    const cleanSub = sub.trim();
    if (!cleanIssuer || !cleanSub) return;
    await this.sql.execute('UPDATE users SET oidc_issuer = ?, oidc_sub = ? WHERE id = ?', [
      cleanIssuer,
      cleanSub,
      id,
    ]);
  }

  /** Atomically replaces the password hash and revokes all existing sessions (token_version++). */
  public async updateUserPassword(
    id: string,
    passwordHash: string,
    mustChangePassword: boolean
  ): Promise<DbAuthUser | null> {
    const result = await this.sql.execute(
      `UPDATE users
       SET password_hash = ?, must_change_password = ?, token_version = token_version + 1
       WHERE id = ?`,
      [passwordHash, mustChangePassword ? 1 : 0, id]
    );
    if (result.changes === 0) return null;
    const row = await this.sql.queryOne<Record<string, unknown>>(
      'SELECT * FROM users WHERE id = ?',
      [id]
    );
    return row ? this.mapUserRow(row) : null;
  }

  /** Activates/deactivates a user and revokes all existing sessions (token_version++). */
  public async setUserActive(id: string, active: boolean): Promise<DbAuthUser | null> {
    const result = await this.sql.execute(
      'UPDATE users SET active = ?, token_version = token_version + 1 WHERE id = ?',
      [active ? 1 : 0, id]
    );
    if (result.changes === 0) return null;
    const row = await this.sql.queryOne<Record<string, unknown>>(
      'SELECT * FROM users WHERE id = ?',
      [id]
    );
    return row ? this.mapUserRow(row) : null;
  }

  /** Increments token_version (logout / revoke-all) and returns the new version, or -1 if unknown user. */
  public async bumpUserTokenVersion(id: string): Promise<number> {
    const row = await this.sql.queryOne<Record<string, unknown>>(
      'UPDATE users SET token_version = token_version + 1 WHERE id = ? RETURNING token_version',
      [id]
    );
    return row ? asNumber(row.token_version, 0) : -1;
  }

  public async getUserByRole(role: UserRole): Promise<DbAuthUser | null> {
    const row = await this.sql.queryOne<Record<string, unknown>>(
      'SELECT * FROM users WHERE role = ? AND active = 1 ORDER BY created_at ASC LIMIT 1',
      [role]
    );
    if (!row) return null;
    return this.mapUserRow(row);
  }

  public async createUser(input: {
    id?: string;
    email: string;
    name: string;
    passwordHash: string;
    role: UserRole;
    title?: string;
    department?: string;
    active?: boolean;
    mustChangePassword?: boolean;
    oidcIssuer?: string;
    oidcSub?: string;
  }): Promise<DbAuthUser> {
    const id = input.id ?? createId('usr');
    const createdAt = nowIso();
    await this.sql.execute(
      `INSERT INTO users (
        id, email, name, password_hash, role, title, department, active, created_at, last_login_at,
        must_change_password, token_version, oidc_issuer, oidc_sub
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 0, ?, ?)`,
      [
        id,
        input.email.trim().toLowerCase(),
        input.name.trim(),
        input.passwordHash,
        input.role,
        input.title?.trim() ?? '',
        input.department?.trim() ?? '',
        input.active === false ? 0 : 1,
        createdAt,
        input.mustChangePassword ? 1 : 0,
        input.oidcIssuer?.trim() || null,
        input.oidcSub?.trim() || null,
      ]
    );
    const row = (await this.sql.queryOne<Record<string, unknown>>(
      'SELECT * FROM users WHERE id = ?',
      [id]
    ))!;
    return this.mapUserRow(row);
  }

  public async updateUserLastLogin(id: string): Promise<AuthUser | null> {
    const ts = nowIso();
    await this.sql.execute('UPDATE users SET last_login_at = ? WHERE id = ?', [ts, id]);
    const row = await this.sql.queryOne<Record<string, unknown>>(
      'SELECT * FROM users WHERE id = ?',
      [id]
    );
    return row ? this.mapUserRow(row) : null;
  }

  // ==================== AGENT KNOWLEDGE BASE (RAG) ====================

  private mapKnowledgeRow(row: Record<string, unknown>): AgentKnowledgeDoc {
    return {
      id: asString(row.id),
      agentId: asString(row.agent_id),
      title: asString(row.title),
      sourceType: asString(row.source_type, 'sop') as AgentKnowledgeDoc['sourceType'],
      content: asString(row.content),
      chunkCount: asNumber(row.chunk_count, 1),
      sizeBytes: asNumber(row.size_bytes, 0),
      createdBy: asString(row.created_by, 'System'),
      createdAt: asString(row.created_at),
    };
  }

  public async listKnowledgeDocs(agentId: string): Promise<AgentKnowledgeDoc[]> {
    const rows = await this.sql.queryAll<Record<string, unknown>>(
      'SELECT * FROM agent_knowledge_docs WHERE agent_id = ? ORDER BY created_at DESC',
      [agentId]
    );
    return rows.map((row) => this.mapKnowledgeRow(row));
  }

  public async addKnowledgeDoc(input: {
    id?: string;
    agentId: string;
    title: string;
    sourceType: AgentKnowledgeDoc['sourceType'];
    content: string;
    chunkCount: number;
    createdBy: string;
  }): Promise<AgentKnowledgeDoc> {
    const id = input.id ?? createId('kdoc');
    const createdAt = nowIso();
    const content = input.content.trim();
    const sizeBytes = Buffer.byteLength(content, 'utf8');
    await this.sql.execute(
      `INSERT INTO agent_knowledge_docs (
        id, agent_id, title, source_type, content, chunk_count, size_bytes, created_by, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        input.agentId,
        input.title.trim(),
        input.sourceType,
        content,
        Math.max(1, Math.round(input.chunkCount)),
        sizeBytes,
        input.createdBy,
        createdAt,
      ]
    );
    const row = (await this.sql.queryOne<Record<string, unknown>>(
      'SELECT * FROM agent_knowledge_docs WHERE id = ?',
      [id]
    ))!;
    return this.mapKnowledgeRow(row);
  }

  public async deleteKnowledgeDoc(agentId: string, docId: string): Promise<boolean> {
    const existing = await this.sql.queryOne(
      'SELECT id FROM agent_knowledge_docs WHERE id = ? AND agent_id = ?',
      [docId, agentId]
    );
    if (!existing) return false;
    await this.sql.execute('DELETE FROM agent_knowledge_docs WHERE id = ? AND agent_id = ?', [
      docId,
      agentId,
    ]);
    return true;
  }

  // ==================== AGENT LONG-TERM MEMORY ====================

  private mapMemoryRow(row: Record<string, unknown>): AgentMemoryItem {
    return {
      id: asString(row.id),
      agentId: asString(row.agent_id),
      key: asString(row.mem_key),
      value: asString(row.mem_value),
      kind: asString(row.kind, 'fact') as AgentMemoryItem['kind'],
      updatedBy: asString(row.updated_by, 'System'),
      updatedAt: asString(row.updated_at),
    };
  }

  public async listAgentMemories(agentId: string): Promise<AgentMemoryItem[]> {
    const rows = await this.sql.queryAll<Record<string, unknown>>(
      'SELECT * FROM agent_memories WHERE agent_id = ? ORDER BY updated_at DESC',
      [agentId]
    );
    return rows.map((row) => this.mapMemoryRow(row));
  }

  public async upsertAgentMemory(input: {
    agentId: string;
    key: string;
    value: string;
    kind: AgentMemoryItem['kind'];
    updatedBy: string;
  }): Promise<AgentMemoryItem> {
    const key = input.key.trim();
    const value = input.value.trim();
    const updatedAt = nowIso();
    const existing = await this.sql.queryOne<Record<string, unknown>>(
      'SELECT id FROM agent_memories WHERE agent_id = ? AND mem_key = ?',
      [input.agentId, key]
    );

    if (existing) {
      const id = asString(existing.id);
      await this.sql.execute(
        `UPDATE agent_memories
         SET mem_value = ?, kind = ?, updated_by = ?, updated_at = ?
         WHERE id = ?`,
        [value, input.kind, input.updatedBy, updatedAt, id]
      );
      const row = (await this.sql.queryOne<Record<string, unknown>>(
        'SELECT * FROM agent_memories WHERE id = ?',
        [id]
      ))!;
      return this.mapMemoryRow(row);
    }

    const id = createId('mem');
    await this.sql.execute(
      `INSERT INTO agent_memories (id, agent_id, mem_key, mem_value, kind, updated_by, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [id, input.agentId, key, value, input.kind, input.updatedBy, updatedAt]
    );
    const row = (await this.sql.queryOne<Record<string, unknown>>(
      'SELECT * FROM agent_memories WHERE id = ?',
      [id]
    ))!;
    return this.mapMemoryRow(row);
  }

  public async deleteAgentMemory(agentId: string, memoryId: string): Promise<boolean> {
    const existing = await this.sql.queryOne(
      'SELECT id FROM agent_memories WHERE id = ? AND agent_id = ?',
      [memoryId, agentId]
    );
    if (!existing) return false;
    await this.sql.execute('DELETE FROM agent_memories WHERE id = ? AND agent_id = ?', [
      memoryId,
      agentId,
    ]);
    return true;
  }

  // ==================== AGENT CONVERSATIONAL CHAT ====================

  private mapChatMessageRow(row: Record<string, unknown>): AgentChatMessage {
    return {
      id: asString(row.id),
      agentId: asString(row.agent_id),
      role: (asString(row.role, 'user') as 'user' | 'assistant') || 'user',
      content: asString(row.content),
      citations: row.citations_json
        ? parseJson<AgentChatCitation[] | undefined>(row.citations_json, undefined)
        : undefined,
      triggeredRunId: asOptionalString(row.triggered_run_id),
      memoryUpdates: row.memory_updates_json
        ? parseJson<string[] | undefined>(row.memory_updates_json, undefined)
        : undefined,
      createdAt: asString(row.created_at),
    };
  }

  public async listChatMessages(agentId: string, limit = 200): Promise<AgentChatMessage[]> {
    const safeLimit = Math.max(1, Math.min(500, Math.round(limit)));
    const rows = await this.sql.queryAll<Record<string, unknown>>(
      `SELECT * FROM (
         SELECT * FROM agent_chat_messages
         WHERE agent_id = ?
         ORDER BY created_at DESC, id DESC
         LIMIT ?
       ) sub
       ORDER BY created_at ASC, id ASC`,
      [agentId, safeLimit]
    );
    return rows.map((row) => this.mapChatMessageRow(row));
  }

  public async addChatMessage(input: {
    agentId: string;
    role: 'user' | 'assistant';
    content: string;
    citations?: AgentChatCitation[];
    triggeredRunId?: string;
    memoryUpdates?: string[];
  }): Promise<AgentChatMessage> {
    const id = createId('msg');
    const createdAt = nowIso();
    await this.sql.execute(
      `INSERT INTO agent_chat_messages (
        id, agent_id, role, content, citations_json, triggered_run_id, memory_updates_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        input.agentId,
        input.role,
        input.content,
        input.citations && input.citations.length > 0 ? JSON.stringify(input.citations) : null,
        input.triggeredRunId ?? null,
        input.memoryUpdates && input.memoryUpdates.length > 0
          ? JSON.stringify(input.memoryUpdates)
          : null,
        createdAt,
      ]
    );
    const row = (await this.sql.queryOne<Record<string, unknown>>(
      'SELECT * FROM agent_chat_messages WHERE id = ?',
      [id]
    ))!;
    return this.mapChatMessageRow(row);
  }

  public async clearChatHistory(agentId: string): Promise<void> {
    await this.sql.execute('DELETE FROM agent_chat_messages WHERE agent_id = ?', [agentId]);
  }

  // ==================== AGENT SIGNED WEBHOOKS & SCHEDULER STATE ====================

  public async getWebhookConfig(agentId: string): Promise<WebhookConfigInfo> {
    const row = await this.sql.queryOne<Record<string, unknown>>(
      'SELECT * FROM agent_webhooks WHERE agent_id = ?',
      [agentId]
    );

    if (!row) {
      return {
        agentId,
        enabled: false,
        webhookPath: `/api/webhooks/${agentId}`,
        hasSecret: false,
        triggerCount: 0,
      };
    }

    return {
      agentId,
      enabled: asNumber(row.enabled, 0) === 1,
      webhookPath: `/api/webhooks/${agentId}`,
      hasSecret: Boolean(asOptionalString(row.secret_encrypted)),
      secretPreview: asOptionalString(row.secret_preview),
      lastTriggeredAt: asOptionalString(row.last_triggered_at),
      triggerCount: asNumber(row.trigger_count, 0),
    };
  }

  public async getWebhookSecretDecrypted(agentId: string): Promise<string | undefined> {
    const row = await this.sql.queryOne<Record<string, unknown>>(
      'SELECT secret_encrypted FROM agent_webhooks WHERE agent_id = ?',
      [agentId]
    );
    return decryptSecret(asOptionalString(row?.secret_encrypted));
  }

  public async upsertWebhookConfig(
    agentId: string,
    patch: { enabled?: boolean; plainSecret?: string }
  ): Promise<WebhookConfigInfo> {
    return this.transaction(async () => {
      const existing = await this.sql.queryOne<Record<string, unknown>>(
        'SELECT * FROM agent_webhooks WHERE agent_id = ?',
        [agentId]
      );

      const ts = nowIso();
      const nextEnabled =
        patch.enabled !== undefined
          ? patch.enabled
            ? 1
            : 0
          : existing
            ? asNumber(existing.enabled, 0)
            : 0;
      const nextEncrypted =
        patch.plainSecret !== undefined
          ? encryptSecret(patch.plainSecret)
          : (asOptionalString(existing?.secret_encrypted) ?? null);
      const nextPreview =
        patch.plainSecret !== undefined
          ? formatSecretPreview(patch.plainSecret)
          : (asOptionalString(existing?.secret_preview) ?? null);

      if (existing) {
        await this.sql.execute(
          `UPDATE agent_webhooks
           SET enabled = ?, secret_encrypted = ?, secret_preview = ?, updated_at = ?
           WHERE agent_id = ?`,
          [nextEnabled, nextEncrypted, nextPreview, ts, agentId]
        );
      } else {
        await this.sql.execute(
          `INSERT INTO agent_webhooks (
            agent_id, enabled, secret_encrypted, secret_preview, last_triggered_at, trigger_count, updated_at
          ) VALUES (?, ?, ?, ?, NULL, 0, ?)`,
          [agentId, nextEnabled, nextEncrypted, nextPreview, ts]
        );
      }

      return this.getWebhookConfig(agentId);
    });
  }

  public async recordWebhookTrigger(agentId: string): Promise<WebhookConfigInfo> {
    const ts = nowIso();
    await this.sql.execute(
      `UPDATE agent_webhooks
       SET last_triggered_at = ?, trigger_count = trigger_count + 1, updated_at = ?
       WHERE agent_id = ?`,
      [ts, ts, agentId]
    );
    return this.getWebhookConfig(agentId);
  }

  /**
   * DB-backed webhook replay protection. Returns true if the nonce is fresh and recorded,
   * or false if an unexpired matching nonce already exists (replay detected).
   */
  public async recordWebhookNonce(
    agentId: string,
    nonce: string,
    ttlMs: number,
    nowMs = Date.now()
  ): Promise<boolean> {
    return this.transaction(async () => {
      const nowStr = new Date(nowMs).toISOString();
      const expiresStr = new Date(nowMs + Math.max(1_000, ttlMs)).toISOString();
      await this.sql.execute('DELETE FROM webhook_nonces WHERE expires_at <= ?', [nowStr]);
      const res = await this.sql.execute(
        `INSERT INTO webhook_nonces (agent_id, nonce, expires_at)
         VALUES (?, ?, ?)
         ON CONFLICT (agent_id, nonce) DO NOTHING`,
        [agentId, nonce, expiresStr]
      );
      return res.changes === 1;
    });
  }

  /**
   * Persists a cron fire claim for `(agentId, minuteKey)` so restarts or multiple nodes
   * never double-fire the same scheduled minute. Returns true if claimed by this caller.
   */
  public async claimSchedulerFire(
    agentId: string,
    minuteKey: string,
    firedAtIso: string
  ): Promise<boolean> {
    return this.transaction(async () => {
      const pruneCutoff = new Date(Date.now() - 7 * 24 * 60 * 60_000).toISOString();
      await this.sql.execute('DELETE FROM scheduler_fires WHERE fired_at < ?', [pruneCutoff]);
      const res = await this.sql.execute(
        `INSERT INTO scheduler_fires (agent_id, minute_key, fired_at)
         VALUES (?, ?, ?)
         ON CONFLICT (agent_id, minute_key) DO NOTHING`,
        [agentId, minuteKey, firedAtIso]
      );
      return res.changes === 1;
    });
  }

  public async recordManualSchedulerFire(agentId: string, firedAtIso: string): Promise<void> {
    const key = `manual:${firedAtIso}:${createId('sf')}`;
    await this.sql.execute(
      `INSERT INTO scheduler_fires (agent_id, minute_key, fired_at)
       VALUES (?, ?, ?)
       ON CONFLICT (agent_id, minute_key) DO NOTHING`,
      [agentId, key, firedAtIso]
    );
  }

  public async getLastSchedulerFires(): Promise<Map<string, string>> {
    const rows = await this.sql.queryAll<Record<string, unknown>>(
      'SELECT agent_id, MAX(fired_at) AS last_fired_at FROM scheduler_fires GROUP BY agent_id'
    );
    const map = new Map<string, string>();
    for (const r of rows) {
      const id = asOptionalString(r.agent_id);
      const fired = asOptionalString(r.last_fired_at);
      if (id && fired) map.set(id, fired);
    }
    return map;
  }

  // ==================== DESKTOP / VDI WORKER JOB QUEUE ====================

  private mapWorkerJobRow(row: Record<string, unknown>): DesktopWorkerJob {
    return {
      id: asString(row.id),
      agentId: asString(row.agent_id),
      runId: asString(row.run_id),
      stepId: asString(row.step_id),
      platform: asString(row.platform, 'desktop') as PlatformType,
      targetApp: asString(row.target_app),
      actionScript: asString(row.action_script),
      status: asString(row.status, 'queued') as DesktopWorkerJob['status'],
      workerId: asOptionalString(row.worker_id),
      output: asOptionalString(row.output),
      createdAt: asString(row.created_at),
      completedAt: asOptionalString(row.completed_at),
    };
  }

  /**
   * Reaps expired worker leases: re-queues jobs with remaining attempts or permanently
   * fails jobs that exhausted `max_attempts` (and fails any run waiting on them).
   */
  public async reapExpiredWorkerJobs(nowMs = Date.now()): Promise<{
    requeuedIds: string[];
    failedJobs: DesktopWorkerJob[];
  }> {
    return this.transaction(async () => {
      const nowStr = new Date(nowMs).toISOString();
      const expiredRows = await this.sql.queryAll<Record<string, unknown>>(
        `SELECT * FROM desktop_worker_jobs
         WHERE status = 'claimed' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?
         ORDER BY created_at ASC, id ASC`,
        [nowStr]
      );

      const requeuedIds: string[] = [];
      const failedJobs: DesktopWorkerJob[] = [];

      for (const row of expiredRows) {
        const id = asString(row.id);
        const attempts = asNumber(row.attempts, 1);
        const maxAttempts = Math.max(1, asNumber(row.max_attempts, 3));

        if (attempts >= maxAttempts) {
          const reason = `Worker lease expired after ${attempts}/${maxAttempts} attempt(s); job permanently failed.`;
          await this.sql.execute(
            `UPDATE desktop_worker_jobs
             SET status = 'failed', completed_at = ?, lease_expires_at = NULL,
                 last_error = ?, output = COALESCE(output, ?)
             WHERE id = ? AND status = 'claimed'`,
            [nowStr, reason, reason, id]
          );

          const updated = await this.getWorkerJob(id);
          if (updated) failedJobs.push(updated);

          // Fail any run actively waiting on this permanently-failed job
          const waitingRunRow = await this.sql.queryOne<Record<string, unknown>>(
            `SELECT * FROM agent_runs WHERE waiting_job_id = ? AND status = 'running' LIMIT 1`,
            [id]
          );
          if (waitingRunRow) {
            const run = this.mapRunRow(waitingRunRow);
            const updatedSteps = run.steps.map((s) =>
              s.stepId === asString(row.step_id) || s.status === 'running'
                ? {
                    ...s,
                    status: 'failed' as const,
                    finishedAt: nowStr,
                    outputSummary: reason,
                  }
                : s
            );
            await this.sql.execute(
              `UPDATE agent_runs
               SET status = 'failed', steps_json = ?, summary = ?, waiting_job_id = NULL, finished_at = ?
               WHERE id = ?`,
              [JSON.stringify(updatedSteps), reason, nowStr, run.id]
            );
          }
        } else {
          const reason = `Worker lease expired on attempt ${attempts}/${maxAttempts}; re-queued for retry.`;
          await this.sql.execute(
            `UPDATE desktop_worker_jobs
             SET status = 'queued', worker_id = NULL, claimed_at = NULL,
                 lease_expires_at = NULL, last_error = ?
             WHERE id = ? AND status = 'claimed'`,
            [reason, id]
          );
          requeuedIds.push(id);
        }
      }

      return { requeuedIds, failedJobs };
    });
  }

  public async listWorkerJobs(
    filter?:
      | DesktopWorkerJob['status']
      | { status?: DesktopWorkerJob['status']; runId?: string; limit?: number }
  ): Promise<DesktopWorkerJob[]> {
    await this.reapExpiredWorkerJobs();

    const status = typeof filter === 'string' ? filter : filter?.status;
    const runId = typeof filter === 'object' ? filter?.runId?.trim() : undefined;
    const rawLimit = typeof filter === 'object' ? filter?.limit : undefined;
    const safeLimit = Math.max(1, Math.min(500, Math.round(rawLimit ?? 100)));

    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (status) {
      clauses.push('status = ?');
      params.push(status);
    }
    if (runId) {
      clauses.push('run_id = ?');
      params.push(runId);
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    params.push(safeLimit);

    // FIFO ordering so older queued jobs are never starved
    const rows = await this.sql.queryAll<Record<string, unknown>>(
      `SELECT * FROM desktop_worker_jobs ${whereSql} ORDER BY created_at ASC, id ASC LIMIT ?`,
      params
    );

    return rows.map((row) => this.mapWorkerJobRow(row));
  }

  public async getWorkerJob(id: string): Promise<DesktopWorkerJob | null> {
    const row = await this.sql.queryOne<Record<string, unknown>>(
      'SELECT * FROM desktop_worker_jobs WHERE id = ?',
      [id]
    );
    return row ? this.mapWorkerJobRow(row) : null;
  }

  public async getWorkerJobMetadata(id: string): Promise<{
    claimedAt?: string;
    leaseExpiresAt?: string;
    attempts: number;
    maxAttempts: number;
    lastError?: string;
  } | null> {
    const row = await this.sql.queryOne<Record<string, unknown>>(
      'SELECT claimed_at, lease_expires_at, attempts, max_attempts, last_error FROM desktop_worker_jobs WHERE id = ?',
      [id]
    );
    if (!row) return null;
    return {
      claimedAt: asOptionalString(row.claimed_at),
      leaseExpiresAt: asOptionalString(row.lease_expires_at),
      attempts: asNumber(row.attempts, 0),
      maxAttempts: asNumber(row.max_attempts, 3),
      lastError: asOptionalString(row.last_error),
    };
  }

  public async createWorkerJob(input: {
    agentId: string;
    runId: string;
    stepId: string;
    platform: PlatformType;
    targetApp: string;
    actionScript: string;
    maxAttempts?: number;
  }): Promise<DesktopWorkerJob> {
    const id = createId('wjob');
    const createdAt = nowIso();
    const maxAttempts = Math.max(1, Math.min(10, Math.round(input.maxAttempts ?? 3)));
    await this.sql.execute(
      `INSERT INTO desktop_worker_jobs (
        id, agent_id, run_id, step_id, platform, target_app, action_script,
        status, attempts, max_attempts, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', 0, ?, ?)`,
      [
        id,
        input.agentId,
        input.runId,
        input.stepId,
        input.platform,
        input.targetApp,
        input.actionScript,
        maxAttempts,
        createdAt,
      ]
    );
    return (await this.getWorkerJob(id))!;
  }

  /**
   * Atomically claims a `queued` job with a lease. Returns `conflict` if already
   * claimed, completed, or failed (caller responds HTTP 409).
   */
  public async claimWorkerJob(
    id: string,
    workerId: string,
    leaseMs = DEFAULT_WORKER_LEASE_MS
  ): Promise<ClaimWorkerJobResult> {
    return this.transaction(async () => {
      await this.reapExpiredWorkerJobs();

      const existing = await this.getWorkerJob(id);
      if (!existing) return { outcome: 'not_found' };

      const cleanWorker = workerId.trim();
      const nowMs = Date.now();
      const claimedAt = new Date(nowMs).toISOString();
      const leaseExpiresAt = new Date(nowMs + Math.max(1_000, leaseMs)).toISOString();

      const res = await this.sql.execute(
        `UPDATE desktop_worker_jobs
         SET status = 'claimed', worker_id = ?, claimed_at = ?, lease_expires_at = ?,
             attempts = attempts + 1
         WHERE id = ? AND status = 'queued'`,
        [cleanWorker, claimedAt, leaseExpiresAt, id]
      );

      if (res.changes !== 1) {
        const current = (await this.getWorkerJob(id))!;
        return {
          outcome: 'conflict',
          reason: `Job ${id} cannot be claimed because its status is "${current.status}"${
            current.workerId ? ` (claimed by "${current.workerId}")` : ''
          }.`,
          job: current,
        };
      }

      return { outcome: 'claimed', job: (await this.getWorkerJob(id))! };
    });
  }

  /** Renews the lease on a currently claimed job, only for the worker that claimed it. */
  public async heartbeatWorkerJob(
    id: string,
    workerId: string,
    leaseMs = DEFAULT_WORKER_LEASE_MS
  ): Promise<ClaimWorkerJobResult> {
    return this.transaction(async () => {
      const existing = await this.getWorkerJob(id);
      if (!existing) return { outcome: 'not_found' };

      const cleanWorker = workerId.trim();
      const leaseExpiresAt = new Date(Date.now() + Math.max(1_000, leaseMs)).toISOString();
      const res = await this.sql.execute(
        `UPDATE desktop_worker_jobs
         SET lease_expires_at = ?
         WHERE id = ? AND status = 'claimed' AND worker_id = ?`,
        [leaseExpiresAt, id, cleanWorker]
      );

      if (res.changes !== 1) {
        const current = (await this.getWorkerJob(id))!;
        return {
          outcome: 'conflict',
          reason: `Cannot renew lease on job ${id} (status="${current.status}", owner="${current.workerId ?? 'none'}").`,
          job: current,
        };
      }

      return { outcome: 'claimed', job: (await this.getWorkerJob(id))! };
    });
  }

  /**
   * Completes a claimed job ONLY if currently `claimed` by the same `workerId`.
   * Re-submitting the identical terminal status from the same worker is idempotent.
   * All other state/owner mismatches return `conflict` (HTTP 409).
   */
  public async completeWorkerJob(
    id: string,
    input: { status: 'completed' | 'failed'; output?: string; workerId?: string }
  ): Promise<CompleteWorkerJobResult> {
    return this.transaction(async () => {
      const existing = await this.getWorkerJob(id);
      if (!existing) return { outcome: 'not_found' };

      const cleanWorker = input.workerId?.trim() ?? '';
      if (!cleanWorker) {
        return {
          outcome: 'conflict',
          reason: 'workerId is required and must match the worker that claimed this job.',
          job: existing,
        };
      }

      if (existing.status === 'completed' || existing.status === 'failed') {
        if (existing.workerId === cleanWorker && existing.status === input.status) {
          return { outcome: 'completed', job: existing, idempotent: true };
        }
        return {
          outcome: 'conflict',
          reason: `Job ${id} is already in terminal state "${existing.status}" (worker "${existing.workerId ?? 'unknown'}").`,
          job: existing,
        };
      }

      if (existing.status !== 'claimed') {
        return {
          outcome: 'conflict',
          reason: `Job ${id} must be claimed before reporting a result (current status: "${existing.status}").`,
          job: existing,
        };
      }

      if (existing.workerId !== cleanWorker) {
        return {
          outcome: 'conflict',
          reason: `Job ${id} is claimed by worker "${existing.workerId ?? 'unknown'}", not "${cleanWorker}".`,
          job: existing,
        };
      }

      const completedAt = nowIso();
      const lastError =
        input.status === 'failed' ? (input.output?.slice(0, 500) ?? 'Worker reported failure') : null;
      const res = await this.sql.execute(
        `UPDATE desktop_worker_jobs
         SET status = ?, output = ?, completed_at = ?, lease_expires_at = NULL, last_error = ?
         WHERE id = ? AND status = 'claimed' AND worker_id = ?`,
        [input.status, input.output ?? null, completedAt, lastError, id, cleanWorker]
      );

      if (res.changes !== 1) {
        const current = (await this.getWorkerJob(id))!;
        return {
          outcome: 'conflict',
          reason: `Job ${id} changed state concurrently while submitting result.`,
          job: current,
        };
      }

      return { outcome: 'completed', job: (await this.getWorkerJob(id))!, idempotent: false };
    });
  }

  public async getWorkerQueueStats(): Promise<WorkerQueueStats> {
    const nowStr = nowIso();
    const row = await this.sql.queryOne<Record<string, unknown>>(
      `SELECT
         COUNT(*) AS total,
         SUM(CASE WHEN status = 'queued' THEN 1 ELSE 0 END) AS queued,
         SUM(CASE WHEN status = 'claimed' THEN 1 ELSE 0 END) AS claimed,
         SUM(CASE WHEN status = 'claimed' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ? THEN 1 ELSE 0 END) AS expired_leases,
         SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
         SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed
       FROM desktop_worker_jobs`,
      [nowStr]
    );

    return {
      total: asNumber(row?.total, 0),
      queued: asNumber(row?.queued, 0),
      claimed: asNumber(row?.claimed, 0),
      expiredLeases: asNumber(row?.expired_leases, 0),
      failed: asNumber(row?.failed, 0),
      completed: asNumber(row?.completed, 0),
    };
  }

  // ==================== DEDICATED WORKER API TOKENS ====================

  private mapWorkerTokenRow(row: Record<string, unknown>): WorkerTokenSummary {
    return {
      id: asString(row.id),
      name: asString(row.name),
      workerIdPrefix: asOptionalString(row.worker_id_prefix),
      tokenPrefix: asString(row.token_prefix),
      scopes: parseJson<string[]>(row.scopes_json, ['worker:jobs']),
      createdBy: asString(row.created_by),
      createdAt: asString(row.created_at),
      lastUsedAt: asOptionalString(row.last_used_at),
      expiresAt: asOptionalString(row.expires_at),
      revokedAt: asOptionalString(row.revoked_at),
    };
  }

  public async createWorkerToken(input: {
    name: string;
    workerIdPrefix?: string;
    tokenHash: string;
    tokenPrefix: string;
    scopes?: string[];
    createdBy: string;
    expiresAt?: string;
  }): Promise<WorkerTokenSummary> {
    const id = createId('wktok');
    const createdAt = nowIso();
    const scopes = input.scopes && input.scopes.length > 0 ? input.scopes : ['worker:jobs'];
    const cleanPrefix = input.workerIdPrefix?.trim() || null;

    await this.sql.execute(
      `INSERT INTO worker_tokens (
        id, name, worker_id_prefix, token_hash, token_prefix, scopes_json,
        created_by, created_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        input.name.trim(),
        cleanPrefix,
        input.tokenHash,
        input.tokenPrefix,
        JSON.stringify(scopes),
        input.createdBy,
        createdAt,
        input.expiresAt ?? null,
      ]
    );

    return (await this.getWorkerToken(id))!;
  }

  public async getWorkerToken(id: string): Promise<WorkerTokenSummary | null> {
    const row = await this.sql.queryOne<Record<string, unknown>>(
      `SELECT id, name, worker_id_prefix, token_prefix, scopes_json,
              created_by, created_at, last_used_at, expires_at, revoked_at
       FROM worker_tokens WHERE id = ?`,
      [id]
    );
    return row ? this.mapWorkerTokenRow(row) : null;
  }

  public async listWorkerTokens(): Promise<WorkerTokenSummary[]> {
    const rows = await this.sql.queryAll<Record<string, unknown>>(
      `SELECT id, name, worker_id_prefix, token_prefix, scopes_json,
              created_by, created_at, last_used_at, expires_at, revoked_at
       FROM worker_tokens
       ORDER BY created_at DESC, id DESC`
    );
    return rows.map((row) => this.mapWorkerTokenRow(row));
  }

  public async verifyWorkerToken(
    plaintextToken: string,
    nowMs = Date.now()
  ): Promise<WorkerTokenSummary | null> {
    const trimmed = plaintextToken.trim();
    if (!trimmed.startsWith('efw_') || trimmed.length < 16) {
      return null;
    }

    const digestHex = crypto.createHash('sha256').update(trimmed, 'utf8').digest('hex');
    const row = await this.sql.queryOne<Record<string, unknown>>(
      'SELECT * FROM worker_tokens WHERE token_hash = ?',
      [digestHex]
    );
    if (!row) return null;

    const storedHash = asString(row.token_hash);
    const a = Buffer.from(digestHex, 'utf8');
    const b = Buffer.from(storedHash, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return null;
    }

    if (asOptionalString(row.revoked_at)) {
      return null;
    }

    const expiresAt = asOptionalString(row.expires_at);
    if (expiresAt) {
      const expMs = Date.parse(expiresAt);
      if (!Number.isFinite(expMs) || expMs <= nowMs) {
        return null;
      }
    }

    const usedAt = new Date(nowMs).toISOString();
    const tokenId = asString(row.id);
    await this.sql.execute('UPDATE worker_tokens SET last_used_at = ? WHERE id = ?', [
      usedAt,
      tokenId,
    ]);

    return this.mapWorkerTokenRow({ ...row, last_used_at: usedAt });
  }

  public async revokeWorkerToken(id: string): Promise<WorkerTokenSummary | null> {
    const existing = await this.getWorkerToken(id);
    if (!existing) return null;
    if (!existing.revokedAt) {
      await this.sql.execute(
        'UPDATE worker_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL',
        [nowIso(), id]
      );
    }
    return this.getWorkerToken(id);
  }

  public async countActiveWorkerTokens(nowMs = Date.now()): Promise<number> {
    const nowStr = new Date(nowMs).toISOString();
    const row = await this.sql.queryOne<Record<string, unknown>>(
      `SELECT COUNT(*) AS count
       FROM worker_tokens
       WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)`,
      [nowStr]
    );
    return asNumber(row?.count, 0);
  }

  // ==================== DATA RETENTION & COLD ARCHIVE ====================

  public async listAgedTerminalRuns(cutoffIso: string): Promise<AgentRun[]> {
    const rows = await this.sql.queryAll<Record<string, unknown>>(
      `SELECT r.*, a.name AS agent_name
       FROM agent_runs r
       LEFT JOIN agents a ON a.id = r.agent_id
       WHERE r.status IN ('completed', 'failed', 'cancelled')
         AND COALESCE(r.finished_at, r.started_at) < ?
       ORDER BY r.started_at ASC`,
      [cutoffIso]
    );
    return rows.map((row) => this.mapRunRow(row));
  }

  public async listAgedTerminalWorkerJobs(cutoffIso: string): Promise<DesktopWorkerJob[]> {
    const rows = await this.sql.queryAll<Record<string, unknown>>(
      `SELECT * FROM desktop_worker_jobs
       WHERE status IN ('completed', 'failed')
         AND COALESCE(completed_at, created_at) < ?
       ORDER BY created_at ASC, id ASC`,
      [cutoffIso]
    );
    return rows.map((row) => this.mapWorkerJobRow(row));
  }

  public async listAgedAuditLogsForArchive(
    cutoffIso: string,
    afterSeq = 0
  ): Promise<AuditLogEntry[]> {
    const rows = await this.sql.queryAll<Record<string, unknown>>(
      `SELECT * FROM audit_logs
       WHERE timestamp < ? AND seq > ?
       ORDER BY seq ASC`,
      [cutoffIso, Math.max(0, Math.floor(afterSeq))]
    );
    return rows.map((row) => this.mapAuditRow(row));
  }

  public async pruneArchivedTerminalRecords(
    runIds: string[],
    jobIds: string[]
  ): Promise<{ prunedRuns: number; prunedJobs: number }> {
    return this.transaction(async () => {
      let prunedRuns = 0;
      let prunedJobs = 0;

      for (const id of runIds) {
        const res = await this.sql.execute(
          `DELETE FROM agent_runs
           WHERE id = ? AND status IN ('completed', 'failed', 'cancelled')`,
          [id]
        );
        prunedRuns += res.changes;
      }

      for (const id of jobIds) {
        const res = await this.sql.execute(
          `DELETE FROM desktop_worker_jobs
           WHERE id = ? AND status IN ('completed', 'failed')`,
          [id]
        );
        prunedJobs += res.changes;
      }

      return { prunedRuns, prunedJobs };
    });
  }

  public async recordRetentionRun(
    summary: RetentionRunSummary,
    lastArchivedAuditSeq: number
  ): Promise<void> {
    const id = createId('ret');
    await this.transaction(async () => {
      const seqRow = await this.sql.queryOne<Record<string, unknown>>(
        'SELECT COALESCE(MAX(seq), 0) AS max_seq FROM retention_runs'
      );
      const nextSeq = asNumber(seqRow?.max_seq, 0) + 1;
      await this.sql.execute(
        `INSERT INTO retention_runs (
          id, seq, archived_runs, pruned_runs, archived_jobs, pruned_jobs,
          archived_audit_rows, last_archived_audit_seq, archive_path, ran_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          nextSeq,
          summary.archivedRuns,
          summary.prunedRuns,
          summary.archivedJobs,
          summary.prunedJobs,
          summary.archivedAuditRows,
          Math.max(0, Math.floor(lastArchivedAuditSeq)),
          summary.archivePath,
          summary.ranAt,
        ]
      );
    });
  }

  public async getLastRetentionRun(): Promise<{
    summary: RetentionRunSummary;
    lastArchivedAuditSeq: number;
  } | null> {
    const row = await this.sql.queryOne<Record<string, unknown>>(
      'SELECT * FROM retention_runs ORDER BY seq DESC, ran_at DESC, id DESC LIMIT 1'
    );
    if (!row) return null;
    return {
      summary: {
        archivedRuns: asNumber(row.archived_runs, 0),
        prunedRuns: asNumber(row.pruned_runs, 0),
        archivedJobs: asNumber(row.archived_jobs, 0),
        prunedJobs: asNumber(row.pruned_jobs, 0),
        archivedAuditRows: asNumber(row.archived_audit_rows, 0),
        archivePath:
          typeof row.archive_path === 'string' && row.archive_path.length > 0
            ? row.archive_path
            : null,
        ranAt: asString(row.ran_at),
      },
      lastArchivedAuditSeq: asNumber(row.last_archived_audit_seq, 0),
    };
  }
}
