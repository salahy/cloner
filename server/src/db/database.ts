import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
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

export function createId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function asString(val: unknown, fallback = ''): string {
  return typeof val === 'string' ? val : fallback;
}

function asOptionalString(val: unknown): string | undefined {
  return typeof val === 'string' && val.length > 0 ? val : undefined;
}

function asNumber(val: unknown, fallback = 0): number {
  if (typeof val === 'number') return val;
  if (typeof val === 'bigint') return Number(val);
  return fallback;
}

function asOptionalNumber(val: unknown): number | undefined {
  if (typeof val === 'number') return val;
  if (typeof val === 'bigint') return Number(val);
  return undefined;
}

export class ClonerDatabase {
  public readonly dbPath: string;
  public readonly uploadsDir: string;
  private readonly db: DatabaseSync;
  private txDepth = 0;

  constructor(options: DatabaseOptions = {}) {
    this.dbPath =
      options.dbPath ??
      process.env.CLONER_DB_PATH ??
      path.resolve(SERVER_ROOT, 'data', 'cloner.sqlite');

    this.uploadsDir =
      options.uploadsDir ??
      process.env.CLONER_UPLOADS_DIR ??
      path.resolve(SERVER_ROOT, 'uploads');

    if (this.dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    }
    fs.mkdirSync(this.uploadsDir, { recursive: true });

    this.db = new DatabaseSync(this.dbPath, {
      enableForeignKeyConstraints: true,
    });
    this.db.exec('PRAGMA busy_timeout = 5000;');
    if (this.dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
      this.db.exec('PRAGMA synchronous = NORMAL;');
    }

    this.initializeSchema();
    this.ensureDefaultSettings();
    this.reconcileStaleRuns('Server restarted while run was in progress');
    ensureEnterpriseSeeded(this);
  }

  public close(): void {
    this.db.close();
  }

  public ping(): boolean {
    try {
      const row = this.db.prepare('SELECT 1 AS ok').get() as Record<string, unknown> | undefined;
      return asNumber(row?.ok, 0) === 1;
    } catch {
      return false;
    }
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<
      Record<string, unknown>
    >;
    if (!cols.some((c) => asString(c.name) === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  private initializeSchema(): void {
    this.db.exec('PRAGMA foreign_keys = ON;');

    this.db.exec(`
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
    this.ensureColumn('sessions', 'recorded_by', 'TEXT');
    this.ensureColumn('sessions', 'handoff_json', 'TEXT');
    this.ensureColumn('agents', 'archetype', 'TEXT');
    this.ensureColumn('agents', 'environment', "TEXT NOT NULL DEFAULT 'draft'");
    this.ensureColumn('agents', 'created_by', 'TEXT');
    this.ensureColumn('agents', 'approved_by', 'TEXT');
    this.ensureColumn('agent_runs', 'initiated_by', 'TEXT');
    this.ensureColumn('agent_runs', 'initiated_role', 'TEXT');
    this.ensureColumn('step_markers', 'window_title', 'TEXT');
    this.ensureColumn('step_markers', 'process_name', 'TEXT');
    this.ensureColumn('step_markers', 'ui_control', 'TEXT');
    this.ensureColumn('step_markers', 'hotkey', 'TEXT');
    this.ensureColumn('clarification_questions', 'ambiguity_id', 'TEXT');

    // User lifecycle (session revocation, forced password rotation, OIDC linking)
    this.ensureColumn('users', 'token_version', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('users', 'must_change_password', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('users', 'oidc_issuer', 'TEXT');
    this.ensureColumn('users', 'oidc_sub', 'TEXT');

    // Actor identity by id (Four-Eyes compares ids, never display names)
    this.ensureColumn('agents', 'created_by_id', 'TEXT');
    this.ensureColumn('agent_runs', 'initiated_by_id', 'TEXT');

    // Run execution state: immutable blueprint snapshot, persisted context, deadline, worker wait
    this.ensureColumn('agent_runs', 'blueprint_snapshot_json', 'TEXT');
    this.ensureColumn('agent_runs', 'context_json', 'TEXT');
    this.ensureColumn('agent_runs', 'deadline_at', 'TEXT');
    this.ensureColumn('agent_runs', 'waiting_job_id', 'TEXT');

    // Desktop worker job leases / retries
    this.ensureColumn('desktop_worker_jobs', 'claimed_at', 'TEXT');
    this.ensureColumn('desktop_worker_jobs', 'lease_expires_at', 'TEXT');
    this.ensureColumn('desktop_worker_jobs', 'attempts', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('desktop_worker_jobs', 'max_attempts', 'INTEGER NOT NULL DEFAULT 3');
    this.ensureColumn('desktop_worker_jobs', 'last_error', 'TEXT');

    this.db.exec(`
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
    `);
  }

  /**
   * Runs `fn` inside a SQLite transaction (BEGIN IMMEDIATE). Nested calls reuse the
   * outer transaction via SAVEPOINTs so helpers can compose safely. Rolls back on throw.
   */
  public transaction<T>(fn: () => T): T {
    if (this.txDepth > 0) {
      const sp = `sp_${this.txDepth}`;
      this.db.exec(`SAVEPOINT ${sp}`);
      this.txDepth += 1;
      try {
        const out = fn();
        this.db.exec(`RELEASE SAVEPOINT ${sp}`);
        return out;
      } catch (err) {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
        this.db.exec(`RELEASE SAVEPOINT ${sp}`);
        throw err;
      } finally {
        this.txDepth -= 1;
      }
    }
    this.db.exec('BEGIN IMMEDIATE');
    this.txDepth = 1;
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback errors (e.g. transaction already aborted)
      }
      throw err;
    } finally {
      this.txDepth = 0;
    }
  }

  private ensureDefaultSettings(): void {
    const existing = this.db.prepare('SELECT id FROM settings WHERE id = 1').get();
    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO settings (
            id, active_provider, privacy_mode,
            gemini_model, openai_model, anthropic_model,
            capture_keyframe_interval_sec, speech_language, updated_at
          ) VALUES (1, 'local', 'local_only', 'gemini-2.5-flash', 'gpt-4o', 'claude-sonnet-4-5', 4, 'en-US', ?)`
        )
        .run(nowIso());
    }
  }

  // ==================== COUNTS ====================

  public getCounts(): {
    sessionCount: number;
    agentCount: number;
    connectorCount: number;
    pendingApprovalCount: number;
  } {
    const sRow = this.db.prepare('SELECT COUNT(*) AS count FROM sessions').get() as
      | Record<string, unknown>
      | undefined;
    const aRow = this.db.prepare('SELECT COUNT(*) AS count FROM agents').get() as
      | Record<string, unknown>
      | undefined;
    const cRow = this.db.prepare('SELECT COUNT(*) AS count FROM connectors').get() as
      | Record<string, unknown>
      | undefined;
    const pRow = this.db
      .prepare("SELECT COUNT(*) AS count FROM agent_runs WHERE status = 'awaiting_approval'")
      .get() as Record<string, unknown> | undefined;
    return {
      sessionCount: asNumber(sRow?.count, 0),
      agentCount: asNumber(aRow?.count, 0),
      connectorCount: asNumber(cRow?.count, 0),
      pendingApprovalCount: asNumber(pRow?.count, 0),
    };
  }

  // ==================== SETTINGS ====================

  public getInternalSettings(): InternalSettings {
    const row = this.db.prepare('SELECT * FROM settings WHERE id = 1').get() as
      | Record<string, unknown>
      | undefined;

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

  public getPublicSettings(): ProviderSettings {
    const s = this.getInternalSettings();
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

  public updateSettings(payload: UpdateSettingsPayload): ProviderSettings {
    const currentRow = this.db.prepare('SELECT * FROM settings WHERE id = 1').get() as
      | Record<string, unknown>
      | undefined;

    const encryptOrNull = (incoming: string | undefined, existingRaw: unknown): string | null => {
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
    const nextAnthropicKey = encryptOrNull(payload.anthropicApiKey, currentRow?.anthropic_api_key);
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

    this.db
      .prepare(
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
        WHERE id = 1`
      )
      .run(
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
        nowIso()
      );

    return this.getPublicSettings();
  }

  // ==================== SESSIONS ====================

  public createSession(input: {
    id?: string;
    title: string;
    description?: string;
    platform: PlatformType;
    stage?: SessionStage;
    status?: SessionStatus;
    durationMs?: number;
    recordedBy?: string;
  }): RecordingSession {
    const id = input.id ?? createId('ses');
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO sessions (
          id, title, description, platform, stage, status, duration_ms, agent_id,
          recorded_by, handoff_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?, ?)`
      )
      .run(
        id,
        input.title.trim(),
        (input.description ?? '').trim(),
        input.platform,
        input.stage ?? 'capture',
        input.status ?? 'recording',
        Math.max(0, Math.round(input.durationMs ?? 0)),
        input.recordedBy?.trim() || null,
        ts,
        ts
      );
    return this.getSession(id)!;
  }

  public getSession(id: string): RecordingSession | null {
    const row = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;

    const media = this.listMediaAssets(id);
    const transcript = this.listTranscriptSegments(id);
    const markers = this.listStepMarkers(id);
    const analysis = this.getAnalysis(id) ?? undefined;
    const questions = this.listQuestions(id);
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

  public listSessionSummaries(): RecordingSessionSummary[] {
    const rows = this.db
      .prepare(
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
      )
      .all() as Array<Record<string, unknown>>;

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

  public updateSession(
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
  ): RecordingSession | null {
    const existing = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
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

    this.db
      .prepare(
        `UPDATE sessions SET
          title = ?, description = ?, platform = ?, stage = ?, status = ?,
          duration_ms = ?, agent_id = ?, recorded_by = ?, handoff_json = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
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
        id
      );

    return this.getSession(id);
  }

  public deleteSession(id: string): boolean {
    const filesToRemove = this.transaction(() => {
      const existing = this.db.prepare('SELECT id FROM sessions WHERE id = ?').get(id);
      if (!existing) return null;

      const mediaRows = this.db
        .prepare('SELECT filename, url FROM media_assets WHERE session_id = ?')
        .all(id) as Array<Record<string, unknown>>;
      const questionAudioRows = this.db
        .prepare(
          'SELECT answer_audio_url FROM clarification_questions WHERE session_id = ? AND answer_audio_url IS NOT NULL'
        )
        .all(id) as Array<Record<string, unknown>>;

      this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);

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

  public addMediaAsset(input: {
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
  }): MediaAsset {
    return this.transaction(() => {
      const id = input.id ?? createId('med');
      const createdAt = nowIso();
      this.db
        .prepare(
          `INSERT INTO media_assets (
            id, session_id, kind, filename, original_name, mime_type, size_bytes,
            url, duration_ms, timestamp_ms, label, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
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
          createdAt
        );

      // Update session duration & status cleanly if appropriate
      const sessionRow = this.db
        .prepare('SELECT duration_ms, status FROM sessions WHERE id = ?')
        .get(input.sessionId) as Record<string, unknown> | undefined;
      if (sessionRow) {
        const currentDuration = asNumber(sessionRow.duration_ms, 0);
        const candidateDuration = Math.max(
          currentDuration,
          Math.round(input.durationMs ?? 0),
          Math.round(input.timestampMs ?? 0)
        );
        const currentStatus = asString(sessionRow.status);
        const nextStatus = currentStatus === 'recording' ? 'captured' : currentStatus;
        this.db
          .prepare('UPDATE sessions SET duration_ms = ?, status = ?, updated_at = ? WHERE id = ?')
          .run(candidateDuration, nextStatus, nowIso(), input.sessionId);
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

  public listMediaAssets(sessionId: string): MediaAsset[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM media_assets
         WHERE session_id = ?
         ORDER BY COALESCE(timestamp_ms, 0) ASC, created_at ASC`
      )
      .all(sessionId) as Array<Record<string, unknown>>;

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

  public addTranscriptSegments(
    sessionId: string,
    segments: Array<{
      id?: string;
      startMs: number;
      endMs: number;
      text: string;
      speaker?: 'user' | 'system';
      source?: TranscriptSegment['source'];
    }>
  ): TranscriptSegment[] {
    return this.transaction(() => {
      const stmt = this.db.prepare(
        `INSERT INTO transcript_segments (id, session_id, start_ms, end_ms, text, speaker, source)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      );

      let maxEndMs = 0;
      for (const seg of segments) {
        const text = seg.text.trim();
        if (!text) continue;
        const startMs = Math.max(0, Math.round(seg.startMs));
        const endMs = Math.max(startMs, Math.round(seg.endMs));
        maxEndMs = Math.max(maxEndMs, endMs);
        stmt.run(
          seg.id ?? createId('tr'),
          sessionId,
          startMs,
          endMs,
          text,
          seg.speaker ?? 'user',
          seg.source ?? 'manual'
        );
      }

      const sessionRow = this.db
        .prepare('SELECT duration_ms, status FROM sessions WHERE id = ?')
        .get(sessionId) as Record<string, unknown> | undefined;
      if (sessionRow) {
        const nextDuration = Math.max(asNumber(sessionRow.duration_ms, 0), maxEndMs);
        const currentStatus = asString(sessionRow.status);
        const nextStatus = currentStatus === 'recording' ? 'captured' : currentStatus;
        this.db
          .prepare('UPDATE sessions SET duration_ms = ?, status = ?, updated_at = ? WHERE id = ?')
          .run(nextDuration, nextStatus, nowIso(), sessionId);
      }

      return this.listTranscriptSegments(sessionId);
    });
  }

  public replaceTranscriptSegments(
    sessionId: string,
    segments: Array<{
      id?: string;
      startMs: number;
      endMs: number;
      text: string;
      speaker?: 'user' | 'system';
      source?: TranscriptSegment['source'];
    }>
  ): TranscriptSegment[] {
    return this.transaction(() => {
      this.db.prepare('DELETE FROM transcript_segments WHERE session_id = ?').run(sessionId);
      return this.addTranscriptSegments(sessionId, segments);
    });
  }

  public listTranscriptSegments(sessionId: string): TranscriptSegment[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM transcript_segments
         WHERE session_id = ?
         ORDER BY start_ms ASC, rowid ASC`
      )
      .all(sessionId) as Array<Record<string, unknown>>;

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

  public addStepMarker(input: {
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
  }): StepMarker {
    return this.transaction(() => {
      const id = input.id ?? createId('mrk');
      const timestampMs = Math.max(0, Math.round(input.timestampMs));
      this.db
        .prepare(
          `INSERT INTO step_markers (
             id, session_id, timestamp_ms, label, note,
             app_context, window_title, process_name, ui_control, hotkey, keyframe_url
           )
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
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
          input.keyframeUrl?.trim() || null
        );

      this.db
        .prepare(
          'UPDATE sessions SET duration_ms = MAX(duration_ms, ?), updated_at = ? WHERE id = ?'
        )
        .run(timestampMs, nowIso(), input.sessionId);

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

  public listStepMarkers(sessionId: string): StepMarker[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM step_markers
         WHERE session_id = ?
         ORDER BY timestamp_ms ASC, rowid ASC`
      )
      .all(sessionId) as Array<Record<string, unknown>>;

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

  public saveAnalysis(analysis: WorkflowAnalysis): WorkflowAnalysis {
    return this.transaction(() => {
      const existing = this.db
        .prepare('SELECT id, created_at FROM workflow_analyses WHERE session_id = ?')
        .get(analysis.sessionId) as Record<string, unknown> | undefined;

      const ts = nowIso();
      const id = existing ? asString(existing.id) : analysis.id || createId('ana');
      const createdAt = existing ? asString(existing.created_at) : analysis.createdAt || ts;

      if (existing) {
        this.db
          .prepare(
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
             WHERE session_id = ?`
          )
          .run(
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
            analysis.sessionId
          );
      } else {
        this.db
          .prepare(
            `INSERT INTO workflow_analyses (
              id, session_id, summary, goal_statement, detected_platform, provider_used,
              steps_json, detected_apps_json, detected_variables_json, ambiguities_json,
              estimated_time_saved_minutes, automation_feasibility, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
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
            ts
          );
      }

      this.db
        .prepare('UPDATE sessions SET updated_at = ? WHERE id = ?')
        .run(ts, analysis.sessionId);

      return this.getAnalysis(analysis.sessionId)!;
    });
  }

  public getAnalysis(sessionId: string): WorkflowAnalysis | null {
    const row = this.db
      .prepare('SELECT * FROM workflow_analyses WHERE session_id = ?')
      .get(sessionId) as Record<string, unknown> | undefined;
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
      automationFeasibility: (asString(row.automation_feasibility, 'high') as
        | 'high'
        | 'medium'
        | 'assisted'),
      createdAt: asString(row.created_at),
      updatedAt: asString(row.updated_at),
    };
  }

  // ==================== CLARIFICATION QUESTIONS ====================

  public replaceQuestions(
    sessionId: string,
    questions: Array<ClarificationQuestion & { ambiguityId?: string }>
  ): ClarificationQuestion[] {
    return this.transaction(() => {
      this.db.prepare('DELETE FROM clarification_questions WHERE session_id = ?').run(sessionId);
      return this.appendQuestions(sessionId, questions);
    });
  }

  public appendQuestions(
    sessionId: string,
    questions: Array<ClarificationQuestion & { ambiguityId?: string }>
  ): ClarificationQuestion[] {
    return this.transaction(() => {
      const analysis = this.getAnalysis(sessionId);
      const usedAmbiguityIds = new Set<string>(
        (
          this.db
            .prepare(
              'SELECT ambiguity_id FROM clarification_questions WHERE session_id = ? AND ambiguity_id IS NOT NULL'
            )
            .all(sessionId) as Array<Record<string, unknown>>
        )
          .map((r) => asOptionalString(r.ambiguity_id))
          .filter((v): v is string => Boolean(v))
      );

      const stmt = this.db.prepare(
        `INSERT INTO clarification_questions (
          id, session_id, round, order_index, category, question, why_asking,
          suggested_options_json, required, answer, answer_audio_url, answered_at, ambiguity_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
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
        stmt.run(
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
          linkedAmbiguityId
        );
      }

      this.db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(nowIso(), sessionId);
      return this.listQuestions(sessionId);
    });
  }

  public listQuestions(sessionId: string): ClarificationQuestion[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM clarification_questions
         WHERE session_id = ?
         ORDER BY round ASC, order_index ASC, rowid ASC`
      )
      .all(sessionId) as Array<Record<string, unknown>>;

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

  public getQuestion(sessionId: string, questionId: string): ClarificationQuestion | null {
    const row = this.db
      .prepare('SELECT * FROM clarification_questions WHERE session_id = ? AND id = ?')
      .get(sessionId, questionId) as Record<string, unknown> | undefined;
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

  public answerQuestion(
    sessionId: string,
    questionId: string,
    answer: string,
    answerAudioUrl?: string
  ): ClarificationQuestion | null {
    return this.transaction(() => {
      const row = this.db
        .prepare('SELECT * FROM clarification_questions WHERE session_id = ? AND id = ?')
        .get(sessionId, questionId) as Record<string, unknown> | undefined;
      if (!row) return null;

      const existingCategory = asString(row.category);
      const linkedAmbiguityId = asOptionalString(row.ambiguity_id);
      const answeredAt = nowIso();
      const audioUrl = answerAudioUrl ?? asOptionalString(row.answer_audio_url) ?? null;

      this.db
        .prepare(
          `UPDATE clarification_questions
           SET answer = ?, answer_audio_url = ?, answered_at = ?
           WHERE session_id = ? AND id = ?`
        )
        .run(answer.trim(), audioUrl, answeredAt, sessionId, questionId);

      // Resolve ONLY the linked ambiguity (or at most the first unresolved ambiguity in this category)
      const analysis = this.getAnalysis(sessionId);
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
          this.saveAnalysis({ ...analysis, ambiguities: updatedAmbiguities });
        }
      }

      this.db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(answeredAt, sessionId);
      return this.getQuestion(sessionId, questionId);
    });
  }

  // ==================== AGENTS ====================

  public saveAgent(agent: AgentSpec & { createdById?: string }): AgentSpec {
    return this.transaction(() => {
      const existing = this.db
        .prepare('SELECT id, created_at, created_by_id FROM agents WHERE id = ?')
        .get(agent.id) as Record<string, unknown> | undefined;

      const ts = nowIso();
      const id = agent.id || createId('agt');
      const createdAt = existing ? asString(existing.created_at) : agent.createdAt || ts;
      const createdById =
        agent.createdById ?? (existing ? asOptionalString(existing.created_by_id) : undefined) ?? null;
      const environment: AgentLifecycleStage = agent.environment ?? 'draft';

      if (existing) {
        this.db
          .prepare(
            `UPDATE agents SET
              session_id = ?, name = ?, codename = ?, tagline = ?, description = ?,
              archetype = ?, avatar_color = ?, avatar_initials = ?, version = ?, status = ?,
              environment = ?, created_by = ?, created_by_id = ?, approved_by = ?, target_platform = ?,
              persona_json = ?, system_prompt = ?, trigger_json = ?, inputs_json = ?,
              tools_json = ?, blueprint_json = ?, guardrails_json = ?,
              edge_case_rules_json = ?, success_criteria_json = ?, provider_used = ?,
              updated_at = ?
             WHERE id = ?`
          )
          .run(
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
            id
          );
      } else {
        this.db
          .prepare(
            `INSERT INTO agents (
              id, session_id, name, codename, tagline, description,
              archetype, avatar_color, avatar_initials, version, status,
              environment, created_by, created_by_id, approved_by, target_platform,
              persona_json, system_prompt, trigger_json, inputs_json,
              tools_json, blueprint_json, guardrails_json,
              edge_case_rules_json, success_criteria_json, provider_used,
              created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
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
            ts
          );
      }

      return this.getAgent(id)!;
    });
  }

  public getAgentCreatedById(id: string): string | undefined {
    const row = this.db.prepare('SELECT created_by_id FROM agents WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return asOptionalString(row?.created_by_id);
  }

  public setAgentCreatorId(id: string, createdById: string): void {
    const clean = createdById.trim();
    if (!clean) return;
    this.db.prepare('UPDATE agents SET created_by_id = ? WHERE id = ?').run(clean, id);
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

  public getAgent(id: string): AgentSpec | null {
    const row = this.db
      .prepare(
        `SELECT a.*, w.enabled AS webhook_enabled, w.secret_encrypted AS webhook_secret_encrypted
         FROM agents a
         LEFT JOIN agent_webhooks w ON a.id = w.agent_id
         WHERE a.id = ?`
      )
      .get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    return this.mapAgentRow(row);
  }

  public listAgents(): AgentSpec[] {
    const rows = this.db
      .prepare(
        `SELECT a.*, w.enabled AS webhook_enabled, w.secret_encrypted AS webhook_secret_encrypted
         FROM agents a
         LEFT JOIN agent_webhooks w ON a.id = w.agent_id
         ORDER BY a.updated_at DESC, a.created_at DESC`
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapAgentRow(row));
  }

  public updateAgent(
    id: string,
    patch: Partial<AgentSpec> & { createdById?: string }
  ): AgentSpec | null {
    return this.transaction(() => {
      const current = this.getAgent(id);
      if (!current) return null;
      const existingCreatedById = this.getAgentCreatedById(id);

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

  public deleteAgent(id: string): boolean {
    return this.transaction(() => {
      const existing = this.db.prepare('SELECT id FROM agents WHERE id = ?').get(id);
      if (!existing) return false;
      this.db.prepare('UPDATE sessions SET agent_id = NULL WHERE agent_id = ?').run(id);
      this.db.prepare('DELETE FROM desktop_worker_jobs WHERE agent_id = ?').run(id);
      this.db.prepare('DELETE FROM webhook_nonces WHERE agent_id = ?').run(id);
      this.db.prepare('DELETE FROM scheduler_fires WHERE agent_id = ?').run(id);
      this.db.prepare('DELETE FROM agents WHERE id = ?').run(id);
      return true;
    });
  }

  // ==================== AGENT RUNS & PENDING APPROVALS ====================

  public saveAgentRun(run: AgentRun, runtime?: RunRuntimeState): AgentRun {
    return this.transaction(() => {
      const existing = this.db
        .prepare(
          `SELECT id, initiated_by_id, blueprint_snapshot_json, context_json, deadline_at, waiting_job_id
           FROM agent_runs WHERE id = ?`
        )
        .get(run.id) as Record<string, unknown> | undefined;

      const initiatedById =
        runtime?.initiatedById ?? (existing ? asOptionalString(existing.initiated_by_id) : undefined) ?? null;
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
        this.db
          .prepare(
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
             WHERE id = ?`
          )
          .run(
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
            run.id
          );
      } else {
        this.db
          .prepare(
            `INSERT INTO agent_runs (
              id, agent_id, mode, status, inputs_json, steps_json, summary,
              initiated_by, initiated_by_id, initiated_role,
              blueprint_snapshot_json, context_json, deadline_at, waiting_job_id,
              started_at, finished_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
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
            run.finishedAt ?? null
          );
      }

      return this.getAgentRun(run.id)!;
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

  public getAgentRun(runId: string): AgentRun | null {
    const row = this.db
      .prepare(
        `SELECT r.*, a.name AS agent_name
         FROM agent_runs r
         LEFT JOIN agents a ON r.agent_id = a.id
         WHERE r.id = ?`
      )
      .get(runId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return this.mapRunRow(row);
  }

  public getRunRuntimeState(runId: string): RunRuntimeState | null {
    const row = this.db
      .prepare(
        `SELECT initiated_by_id, blueprint_snapshot_json, context_json, deadline_at, waiting_job_id
         FROM agent_runs WHERE id = ?`
      )
      .get(runId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return this.mapRunRuntimeState(row);
  }

  public findRunByWaitingJobId(
    jobId: string
  ): { run: AgentRun; runtime: RunRuntimeState } | null {
    const row = this.db
      .prepare(
        `SELECT r.*, a.name AS agent_name
         FROM agent_runs r
         LEFT JOIN agents a ON r.agent_id = a.id
         WHERE r.waiting_job_id = ?
         LIMIT 1`
      )
      .get(jobId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      run: this.mapRunRow(row),
      runtime: this.mapRunRuntimeState(row),
    };
  }

  public listAgentRuns(agentId: string, limit = 100): AgentRun[] {
    const safeLimit = Math.max(1, Math.min(500, Math.round(limit)));
    const rows = this.db
      .prepare(
        `SELECT r.*, a.name AS agent_name
         FROM agent_runs r
         LEFT JOIN agents a ON r.agent_id = a.id
         WHERE r.agent_id = ?
         ORDER BY r.started_at DESC
         LIMIT ?`
      )
      .all(agentId, safeLimit) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapRunRow(row));
  }

  /**
   * Reconciles orphaned `running` runs on startup (e.g. after crash/restart).
   * Runs actively waiting on a still-live DesktopWorkerJob within deadline are preserved;
   * all other in-flight `running` runs are marked `failed`.
   */
  public reconcileStaleRuns(
    reason = 'Run interrupted by server restart before completion'
  ): number {
    return this.transaction(() => {
      const ts = nowIso();
      const rows = this.db
        .prepare("SELECT * FROM agent_runs WHERE status = 'running'")
        .all() as Array<Record<string, unknown>>;

      let reconciled = 0;
      for (const row of rows) {
        const waitingJobId = asOptionalString(row.waiting_job_id);
        const deadlineAt = asOptionalString(row.deadline_at);
        const isExpired = Boolean(deadlineAt && deadlineAt <= ts);

        if (waitingJobId && !isExpired) {
          const job = this.getWorkerJob(waitingJobId);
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

        this.db
          .prepare(
            `UPDATE agent_runs
             SET status = 'failed', steps_json = ?, summary = ?, waiting_job_id = NULL, finished_at = ?
             WHERE id = ?`
          )
          .run(JSON.stringify(updatedSteps), failureText, ts, run.id);
        reconciled += 1;
      }

      return reconciled;
    });
  }

  /**
   * Marks any `running` run whose `deadline_at` has elapsed as `failed`,
   * and fails any linked pending/claimed worker job.
   */
  public reconcileExpiredRuns(nowMs = Date.now()): number {
    return this.transaction(() => {
      const ts = new Date(nowMs).toISOString();
      const rows = this.db
        .prepare(
          `SELECT * FROM agent_runs
           WHERE status = 'running' AND deadline_at IS NOT NULL AND deadline_at <= ?`
        )
        .all(ts) as Array<Record<string, unknown>>;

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

        this.db
          .prepare(
            `UPDATE agent_runs
             SET status = 'failed', steps_json = ?, summary = ?, waiting_job_id = NULL, finished_at = ?
             WHERE id = ?`
          )
          .run(JSON.stringify(updatedSteps), reason, ts, run.id);

        if (waitingJobId) {
          this.db
            .prepare(
              `UPDATE desktop_worker_jobs
               SET status = 'failed', completed_at = ?, lease_expires_at = NULL,
                   last_error = ?, output = COALESCE(output, ?)
               WHERE id = ? AND status IN ('queued', 'claimed')`
            )
            .run(ts, reason, reason, waitingJobId);
        }
        failedCount += 1;
      }

      return failedCount;
    });
  }

  public countStaleRunningRuns(staleAfterMs = 10 * 60_000): number {
    const cutoffIso = new Date(Date.now() - staleAfterMs).toISOString();
    const now = nowIso();
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count FROM agent_runs
         WHERE status = 'running'
           AND (
             (deadline_at IS NOT NULL AND deadline_at <= ?)
             OR (started_at <= ?)
           )`
      )
      .get(now, cutoffIso) as Record<string, unknown> | undefined;
    return asNumber(row?.count, 0);
  }

  public listPendingApprovals(): PendingApprovalItem[] {
    const rows = this.db
      .prepare(
        `SELECT r.*, a.name AS agent_name, a.codename AS agent_codename
         FROM agent_runs r
         INNER JOIN agents a ON r.agent_id = a.id
         WHERE r.status = 'awaiting_approval'
         ORDER BY r.started_at DESC`
      )
      .all() as Array<Record<string, unknown>>;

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

  public countConnectors(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS count FROM connectors').get() as
      | Record<string, unknown>
      | undefined;
    return asNumber(row?.count, 0);
  }

  public listConnectors(): EnterpriseConnector[] {
    const rows = this.db
      .prepare('SELECT * FROM connectors ORDER BY created_at ASC, name ASC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapConnectorRow(row));
  }

  public getConnector(id: string): EnterpriseConnector | null {
    const row = this.db.prepare('SELECT * FROM connectors WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    return this.mapConnectorRow(row);
  }

  public getConnectorBySlug(slug: string): EnterpriseConnector | null {
    const row = this.db.prepare('SELECT * FROM connectors WHERE slug = ?').get(slug) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    return this.mapConnectorRow(row);
  }

  public getConnectorDecryptedSecret(id: string): string | undefined {
    const row = this.db.prepare('SELECT secret_value FROM connectors WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return decryptSecret(asOptionalString(row?.secret_value));
  }

  public createConnector(
    payload: CreateConnectorPayload & {
      id?: string;
      slug?: string;
      status?: EnterpriseConnector['status'];
      lastTestedAt?: string;
      lastTestMessage?: string;
    }
  ): EnterpriseConnector {
    const id = payload.id ?? createId('conn');
    const baseSlug = (
      payload.slug ??
      payload.name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 48)
    ) || id;

    let slug = baseSlug;
    let suffix = 1;
    while (this.getConnectorBySlug(slug)) {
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

    this.db
      .prepare(
        `INSERT INTO connectors (
          id, slug, name, vendor, category, description,
          capabilities_json, risk_tier, auth_type, endpoint_url, vault_secret_path,
          allowed_domains_json, rate_limit_per_hour, enabled, status,
          secret_value, last_tested_at, last_test_message, config_json,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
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
        ts
      );

    return this.getConnector(id)!;
  }

  public updateConnector(
    id: string,
    payload: UpdateConnectorPayload & {
      status?: EnterpriseConnector['status'];
      lastTestedAt?: string;
      lastTestMessage?: string;
    }
  ): EnterpriseConnector | null {
    const existing = this.db.prepare('SELECT * FROM connectors WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    if (!existing) return null;

    const nextName = payload.name !== undefined ? payload.name.trim() : asString(existing.name);
    const nextDesc =
      payload.description !== undefined ? payload.description.trim() : asString(existing.description);
    const nextRiskTier = payload.riskTier ?? asString(existing.risk_tier);
    const nextAuthType = payload.authType ?? asString(existing.auth_type);
    const nextEndpointUrl =
      payload.endpointUrl !== undefined ? payload.endpointUrl.trim() : asString(existing.endpoint_url);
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
      payload.enabled !== undefined ? (payload.enabled ? 1 : 0) : asNumber(existing.enabled, 1);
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

    this.db
      .prepare(
        `UPDATE connectors SET
          name = ?, description = ?, risk_tier = ?, auth_type = ?,
          endpoint_url = ?, vault_secret_path = ?, allowed_domains_json = ?,
          rate_limit_per_hour = ?, enabled = ?, status = ?, secret_value = ?,
          last_tested_at = ?, last_test_message = ?, config_json = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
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
        id
      );

    return this.getConnector(id);
  }

  public deleteConnector(id: string): boolean {
    const existing = this.db.prepare('SELECT id FROM connectors WHERE id = ?').get(id);
    if (!existing) return false;
    this.db.prepare('DELETE FROM connectors WHERE id = ?').run(id);
    return true;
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

  public countPolicies(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS count FROM governance_policies').get() as
      | Record<string, unknown>
      | undefined;
    return asNumber(row?.count, 0);
  }

  public listPolicies(): GovernancePolicy[] {
    const rows = this.db
      .prepare('SELECT * FROM governance_policies ORDER BY rowid ASC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapPolicyRow(row));
  }

  public getPolicy(id: string): GovernancePolicy | null {
    const row = this.db.prepare('SELECT * FROM governance_policies WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    return this.mapPolicyRow(row);
  }

  public upsertPolicy(policy: GovernancePolicy): GovernancePolicy {
    const existing = this.db.prepare('SELECT id FROM governance_policies WHERE id = ?').get(policy.id);
    const ts = policy.updatedAt || nowIso();

    if (existing) {
      this.db
        .prepare(
          `UPDATE governance_policies SET
            name = ?, description = ?, category = ?, enabled = ?, enforcement = ?,
            threshold_amount = ?, allowed_domains_json = ?, require_four_eyes = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(
          policy.name,
          policy.description,
          policy.category,
          policy.enabled ? 1 : 0,
          policy.enforcement,
          policy.thresholdAmount ?? null,
          policy.allowedDomains ? JSON.stringify(policy.allowedDomains) : null,
          policy.requireFourEyes !== undefined ? (policy.requireFourEyes ? 1 : 0) : null,
          ts,
          policy.id
        );
    } else {
      this.db
        .prepare(
          `INSERT INTO governance_policies (
            id, name, description, category, enabled, enforcement,
            threshold_amount, allowed_domains_json, require_four_eyes, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          policy.id,
          policy.name,
          policy.description,
          policy.category,
          policy.enabled ? 1 : 0,
          policy.enforcement,
          policy.thresholdAmount ?? null,
          policy.allowedDomains ? JSON.stringify(policy.allowedDomains) : null,
          policy.requireFourEyes !== undefined ? (policy.requireFourEyes ? 1 : 0) : null,
          ts
        );
    }

    return this.getPolicy(policy.id)!;
  }

  public updatePolicy(
    id: string,
    patch: Partial<
      Pick<
        GovernancePolicy,
        'enabled' | 'enforcement' | 'thresholdAmount' | 'allowedDomains' | 'requireFourEyes'
      >
    >
  ): GovernancePolicy | null {
    const current = this.getPolicy(id);
    if (!current) return null;
    return this.upsertPolicy({
      ...current,
      ...patch,
      updatedAt: nowIso(),
    });
  }

  // ==================== SECURITY GOVERNANCE CONFIG ====================

  public hasSecurityConfig(): boolean {
    const row = this.db.prepare('SELECT id FROM security_governance WHERE id = 1').get();
    return Boolean(row);
  }

  public getSecurityConfig(): SecurityGovernanceConfig {
    const row = this.db.prepare('SELECT * FROM security_governance WHERE id = 1').get() as
      | Record<string, unknown>
      | undefined;
    const defaults = buildDefaultSecurityConfig();
    if (!row) return defaults;
    const parsed = parseJson<Partial<SecurityGovernanceConfig>>(row.config_json, {});
    return {
      ...defaults,
      ...parsed,
      updatedAt: asString(row.updated_at, defaults.updatedAt),
    };
  }

  public saveSecurityConfig(config: SecurityGovernanceConfig): SecurityGovernanceConfig {
    const ts = nowIso();
    const merged: SecurityGovernanceConfig = { ...config, updatedAt: ts };
    const existing = this.db.prepare('SELECT id FROM security_governance WHERE id = 1').get();
    if (existing) {
      this.db
        .prepare('UPDATE security_governance SET config_json = ?, updated_at = ? WHERE id = 1')
        .run(JSON.stringify(merged), ts);
    } else {
      this.db
        .prepare('INSERT INTO security_governance (id, config_json, updated_at) VALUES (1, ?, ?)')
        .run(JSON.stringify(merged), ts);
    }
    return this.getSecurityConfig();
  }

  public updateSecurityConfig(
    patch: Partial<SecurityGovernanceConfig>
  ): SecurityGovernanceConfig {
    const current = this.getSecurityConfig();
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

  public countAuditLogs(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS count FROM audit_logs').get() as
      | Record<string, unknown>
      | undefined;
    return asNumber(row?.count, 0);
  }

  public getLatestAuditEntry(): { seq: number; entryHash: string } | null {
    const row = this.db
      .prepare('SELECT seq, entry_hash FROM audit_logs ORDER BY seq DESC LIMIT 1')
      .get() as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      seq: asNumber(row.seq, 0),
      entryHash: asString(row.entry_hash),
    };
  }

  public insertAuditLog(entry: AuditLogEntry): AuditLogEntry {
    this.db
      .prepare(
        `INSERT INTO audit_logs (
          seq, id, timestamp, actor_id, actor_name, actor_role,
          app_source, action, resource_type, resource_id, summary,
          outcome, metadata_json, prev_hash, entry_hash
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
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
        entry.entryHash
      );
    return entry;
  }

  public listAuditLogs(limit = 100): AuditLogEntry[] {
    const safeLimit = Math.max(1, Math.min(500, Math.round(limit)));
    const rows = this.db
      .prepare('SELECT * FROM audit_logs ORDER BY seq DESC LIMIT ?')
      .all(safeLimit) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapAuditRow(row));
  }

  public listAllAuditLogsAsc(): AuditLogEntry[] {
    const rows = this.db
      .prepare('SELECT * FROM audit_logs ORDER BY seq ASC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapAuditRow(row));
  }

  public listAuditLogsAfter(afterSeq: number, limit = 500): AuditLogEntry[] {
    const safeLimit = Math.max(1, Math.min(2000, Math.round(limit)));
    const rows = this.db
      .prepare('SELECT * FROM audit_logs WHERE seq > ? ORDER BY seq ASC LIMIT ?')
      .all(afterSeq, safeLimit) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapAuditRow(row));
  }

  // ==================== LIVE STATEFUL BANK-OPS SANDBOX ====================

  public clearLiveSandbox(): void {
    this.transaction(() => {
      this.db.prepare('DELETE FROM sandbox_mails').run();
      this.db.prepare('DELETE FROM sandbox_wires').run();
      this.db.prepare('DELETE FROM sandbox_recon').run();
      this.db.prepare('DELETE FROM sandbox_compliance').run();
    });
  }

  public countSandboxWires(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS count FROM sandbox_wires').get() as
      | Record<string, unknown>
      | undefined;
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

  public listSandboxMails(folder?: 'inbox' | 'sent'): SandboxMailMessage[] {
    const rows = folder
      ? (this.db
          .prepare('SELECT * FROM sandbox_mails WHERE folder = ? ORDER BY received_at DESC')
          .all(folder) as Array<Record<string, unknown>>)
      : (this.db
          .prepare('SELECT * FROM sandbox_mails ORDER BY received_at DESC')
          .all() as Array<Record<string, unknown>>);
    return rows.map((row) => this.mapMailRow(row));
  }

  public insertSandboxMail(mail: SandboxMailMessage): SandboxMailMessage {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO sandbox_mails (
          id, folder, sender, recipient, cc, subject, body, wire_ref, severity, received_at, is_read
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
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
        mail.read ? 1 : 0
      );
    return mail;
  }

  public insertSentMail(input: {
    from: string;
    to: string;
    cc?: string;
    subject: string;
    body: string;
    wireRef?: string;
    severity?: 'urgent' | 'normal';
  }): SandboxMailMessage {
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

  public markMailRead(id: string): SandboxMailMessage | null {
    const existing = this.db.prepare('SELECT * FROM sandbox_mails WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    if (!existing) return null;
    this.db.prepare('UPDATE sandbox_mails SET is_read = 1 WHERE id = ?').run(id);
    const updated = this.db.prepare('SELECT * FROM sandbox_mails WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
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

  public upsertSandboxWire(wire: SandboxWireRecord): SandboxWireRecord {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO sandbox_wires (
          wire_ref, account_number, counterparty, currency,
          instructed_amount, settled_amount, variance_amount,
          value_date, cutoff_window, status,
          hold_reference, hold_placed_by, hold_placed_at, notes
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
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
        wire.notes ?? null
      );
    return this.getWire(wire.wireRef)!;
  }

  public getWire(wireRef: string): SandboxWireRecord | null {
    const row = this.db
      .prepare('SELECT * FROM sandbox_wires WHERE UPPER(wire_ref) = UPPER(?)')
      .get(wireRef.trim()) as Record<string, unknown> | undefined;
    if (!row) return null;
    return this.mapWireRow(row);
  }

  public listSandboxWires(): SandboxWireRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM sandbox_wires ORDER BY wire_ref DESC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapWireRow(row));
  }

  public placeWireHold(
    wireRef: string,
    placedBy: string,
    notes?: string
  ): SandboxWireRecord | null {
    const existing = this.getWire(wireRef);
    if (!existing) return null;

    const holdReference =
      existing.holdReference ?? `HLD-2026-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
    const holdPlacedAt = nowIso();
    const combinedNotes = notes
      ? `${existing.notes ? `${existing.notes} | ` : ''}${notes}`
      : existing.notes;

    this.db
      .prepare(
        `UPDATE sandbox_wires SET
          status = 'HOLD_PLACED',
          hold_reference = ?,
          hold_placed_by = ?,
          hold_placed_at = ?,
          notes = ?
         WHERE wire_ref = ?`
      )
      .run(holdReference, placedBy, holdPlacedAt, combinedNotes ?? null, existing.wireRef);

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

  public insertReconEntry(
    entry: Omit<SandboxReconEntry, 'id' | 'reconciledAt'> & { id?: string; reconciledAt?: string }
  ): SandboxReconEntry {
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
    this.db
      .prepare(
        `INSERT INTO sandbox_recon (
          id, batch_id, wire_ref, instructed_amount, settled_amount,
          variance_amount, threshold_exceeded, reconciled_by, reconciled_at, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        record.id,
        record.batchId,
        record.wireRef,
        record.instructedAmount,
        record.settledAmount,
        record.varianceAmount,
        record.thresholdExceeded ? 1 : 0,
        record.reconciledBy,
        record.reconciledAt,
        record.status
      );
    return record;
  }

  public listReconEntries(): SandboxReconEntry[] {
    const rows = this.db
      .prepare('SELECT * FROM sandbox_recon ORDER BY reconciled_at DESC')
      .all() as Array<Record<string, unknown>>;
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

  public insertComplianceCase(
    input: Omit<SandboxComplianceCase, 'caseId' | 'filedAt' | 'sanctionsScreenResult'> & {
      caseId?: string;
      filedAt?: string;
      sanctionsScreenResult: SandboxComplianceCase['sanctionsScreenResult'] | 'PENDING_SCREENING';
    }
  ): SandboxComplianceCase {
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
    this.db
      .prepare(
        `INSERT INTO sandbox_compliance (
          case_id, wire_ref, counterparty, variance_amount, severity,
          status, sanctions_screen_result, filed_by, filed_at, summary
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        record.caseId,
        record.wireRef,
        record.counterparty,
        record.varianceAmount,
        record.severity,
        record.status,
        record.sanctionsScreenResult,
        record.filedBy,
        record.filedAt,
        record.summary
      );
    return record;
  }

  public listComplianceCases(): SandboxComplianceCase[] {
    const rows = this.db
      .prepare('SELECT * FROM sandbox_compliance ORDER BY filed_at DESC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapComplianceRow(row));
  }

  public getLiveSandboxState(): LiveSandboxState {
    return {
      mails: this.listSandboxMails(),
      wires: this.listSandboxWires(),
      reconEntries: this.listReconEntries(),
      complianceCases: this.listComplianceCases(),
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

  public countUsers(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS count FROM users').get() as
      | Record<string, unknown>
      | undefined;
    return asNumber(row?.count, 0);
  }

  /** Never includes passwordHash or tokenVersion. */
  public listUsers(): DbAuthUser[] {
    const rows = this.db
      .prepare('SELECT * FROM users ORDER BY created_at ASC, name ASC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapUserRow(row));
  }

  public getUserById(id: string): DbAuthUserWithSecrets | null {
    const row = this.db.prepare('SELECT * FROM users WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    return this.mapUserRowWithSecrets(row);
  }

  public getUserByEmail(email: string): DbAuthUserWithSecrets | null {
    const row = this.db
      .prepare('SELECT * FROM users WHERE LOWER(email) = LOWER(?)')
      .get(email.trim()) as Record<string, unknown> | undefined;
    if (!row) return null;
    return this.mapUserRowWithSecrets(row);
  }

  public getUserByOidcIdentity(issuer: string, sub: string): DbAuthUserWithSecrets | null {
    const cleanIssuer = issuer.trim();
    const cleanSub = sub.trim();
    if (!cleanIssuer || !cleanSub) return null;
    const row = this.db
      .prepare('SELECT * FROM users WHERE oidc_issuer = ? AND oidc_sub = ?')
      .get(cleanIssuer, cleanSub) as Record<string, unknown> | undefined;
    if (!row) return null;
    return this.mapUserRowWithSecrets(row);
  }

  public linkUserOidcIdentity(id: string, issuer: string, sub: string): void {
    const cleanIssuer = issuer.trim();
    const cleanSub = sub.trim();
    if (!cleanIssuer || !cleanSub) return;
    this.db
      .prepare('UPDATE users SET oidc_issuer = ?, oidc_sub = ? WHERE id = ?')
      .run(cleanIssuer, cleanSub, id);
  }

  /** Atomically replaces the password hash and revokes all existing sessions (token_version++). */
  public updateUserPassword(
    id: string,
    passwordHash: string,
    mustChangePassword: boolean
  ): DbAuthUser | null {
    const result = this.db
      .prepare(
        `UPDATE users
         SET password_hash = ?, must_change_password = ?, token_version = token_version + 1
         WHERE id = ?`
      )
      .run(passwordHash, mustChangePassword ? 1 : 0, id);
    if (asNumber(result.changes, 0) === 0) return null;
    const row = this.db.prepare('SELECT * FROM users WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapUserRow(row) : null;
  }

  /** Activates/deactivates a user and revokes all existing sessions (token_version++). */
  public setUserActive(id: string, active: boolean): DbAuthUser | null {
    const result = this.db
      .prepare('UPDATE users SET active = ?, token_version = token_version + 1 WHERE id = ?')
      .run(active ? 1 : 0, id);
    if (asNumber(result.changes, 0) === 0) return null;
    const row = this.db.prepare('SELECT * FROM users WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapUserRow(row) : null;
  }

  /** Increments token_version (logout / revoke-all) and returns the new version, or -1 if unknown user. */
  public bumpUserTokenVersion(id: string): number {
    const row = this.db
      .prepare('UPDATE users SET token_version = token_version + 1 WHERE id = ? RETURNING token_version')
      .get(id) as Record<string, unknown> | undefined;
    return row ? asNumber(row.token_version, 0) : -1;
  }

  public getUserByRole(role: UserRole): DbAuthUser | null {
    const row = this.db
      .prepare('SELECT * FROM users WHERE role = ? AND active = 1 ORDER BY created_at ASC LIMIT 1')
      .get(role) as Record<string, unknown> | undefined;
    if (!row) return null;
    return this.mapUserRow(row);
  }

  public createUser(input: {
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
  }): DbAuthUser {
    const id = input.id ?? createId('usr');
    const createdAt = nowIso();
    this.db
      .prepare(
        `INSERT INTO users (
          id, email, name, password_hash, role, title, department, active, created_at, last_login_at,
          must_change_password, token_version, oidc_issuer, oidc_sub
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 0, ?, ?)`
      )
      .run(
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
        input.oidcSub?.trim() || null
      );
    return this.mapUserRow(
      this.db.prepare('SELECT * FROM users WHERE id = ?').get(id) as Record<string, unknown>
    );
  }

  public updateUserLastLogin(id: string): AuthUser | null {
    const ts = nowIso();
    this.db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(ts, id);
    const row = this.db.prepare('SELECT * FROM users WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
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

  public listKnowledgeDocs(agentId: string): AgentKnowledgeDoc[] {
    const rows = this.db
      .prepare('SELECT * FROM agent_knowledge_docs WHERE agent_id = ? ORDER BY created_at DESC')
      .all(agentId) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapKnowledgeRow(row));
  }

  public addKnowledgeDoc(input: {
    id?: string;
    agentId: string;
    title: string;
    sourceType: AgentKnowledgeDoc['sourceType'];
    content: string;
    chunkCount: number;
    createdBy: string;
  }): AgentKnowledgeDoc {
    const id = input.id ?? createId('kdoc');
    const createdAt = nowIso();
    const content = input.content.trim();
    const sizeBytes = Buffer.byteLength(content, 'utf8');
    this.db
      .prepare(
        `INSERT INTO agent_knowledge_docs (
          id, agent_id, title, source_type, content, chunk_count, size_bytes, created_by, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.agentId,
        input.title.trim(),
        input.sourceType,
        content,
        Math.max(1, Math.round(input.chunkCount)),
        sizeBytes,
        input.createdBy,
        createdAt
      );
    const row = this.db.prepare('SELECT * FROM agent_knowledge_docs WHERE id = ?').get(id) as Record<
      string,
      unknown
    >;
    return this.mapKnowledgeRow(row);
  }

  public deleteKnowledgeDoc(agentId: string, docId: string): boolean {
    const existing = this.db
      .prepare('SELECT id FROM agent_knowledge_docs WHERE id = ? AND agent_id = ?')
      .get(docId, agentId);
    if (!existing) return false;
    this.db
      .prepare('DELETE FROM agent_knowledge_docs WHERE id = ? AND agent_id = ?')
      .run(docId, agentId);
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

  public listAgentMemories(agentId: string): AgentMemoryItem[] {
    const rows = this.db
      .prepare('SELECT * FROM agent_memories WHERE agent_id = ? ORDER BY updated_at DESC')
      .all(agentId) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapMemoryRow(row));
  }

  public upsertAgentMemory(input: {
    agentId: string;
    key: string;
    value: string;
    kind: AgentMemoryItem['kind'];
    updatedBy: string;
  }): AgentMemoryItem {
    const key = input.key.trim();
    const value = input.value.trim();
    const updatedAt = nowIso();
    const existing = this.db
      .prepare('SELECT id FROM agent_memories WHERE agent_id = ? AND mem_key = ?')
      .get(input.agentId, key) as Record<string, unknown> | undefined;

    if (existing) {
      const id = asString(existing.id);
      this.db
        .prepare(
          `UPDATE agent_memories
           SET mem_value = ?, kind = ?, updated_by = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(value, input.kind, input.updatedBy, updatedAt, id);
      const row = this.db.prepare('SELECT * FROM agent_memories WHERE id = ?').get(id) as Record<
        string,
        unknown
      >;
      return this.mapMemoryRow(row);
    }

    const id = createId('mem');
    this.db
      .prepare(
        `INSERT INTO agent_memories (id, agent_id, mem_key, mem_value, kind, updated_by, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(id, input.agentId, key, value, input.kind, input.updatedBy, updatedAt);
    const row = this.db.prepare('SELECT * FROM agent_memories WHERE id = ?').get(id) as Record<
      string,
      unknown
    >;
    return this.mapMemoryRow(row);
  }

  public deleteAgentMemory(agentId: string, memoryId: string): boolean {
    const existing = this.db
      .prepare('SELECT id FROM agent_memories WHERE id = ? AND agent_id = ?')
      .get(memoryId, agentId);
    if (!existing) return false;
    this.db
      .prepare('DELETE FROM agent_memories WHERE id = ? AND agent_id = ?')
      .run(memoryId, agentId);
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

  public listChatMessages(agentId: string, limit = 200): AgentChatMessage[] {
    const safeLimit = Math.max(1, Math.min(500, Math.round(limit)));
    const rows = this.db
      .prepare(
        `SELECT * FROM (
           SELECT * FROM agent_chat_messages
           WHERE agent_id = ?
           ORDER BY created_at DESC, rowid DESC
           LIMIT ?
         ) sub
         ORDER BY created_at ASC, rowid ASC`
      )
      .all(agentId, safeLimit) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapChatMessageRow(row));
  }

  public addChatMessage(input: {
    agentId: string;
    role: 'user' | 'assistant';
    content: string;
    citations?: AgentChatCitation[];
    triggeredRunId?: string;
    memoryUpdates?: string[];
  }): AgentChatMessage {
    const id = createId('msg');
    const createdAt = nowIso();
    this.db
      .prepare(
        `INSERT INTO agent_chat_messages (
          id, agent_id, role, content, citations_json, triggered_run_id, memory_updates_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.agentId,
        input.role,
        input.content,
        input.citations && input.citations.length > 0 ? JSON.stringify(input.citations) : null,
        input.triggeredRunId ?? null,
        input.memoryUpdates && input.memoryUpdates.length > 0
          ? JSON.stringify(input.memoryUpdates)
          : null,
        createdAt
      );
    const row = this.db.prepare('SELECT * FROM agent_chat_messages WHERE id = ?').get(id) as Record<
      string,
      unknown
    >;
    return this.mapChatMessageRow(row);
  }

  public clearChatHistory(agentId: string): void {
    this.db.prepare('DELETE FROM agent_chat_messages WHERE agent_id = ?').run(agentId);
  }

  // ==================== AGENT SIGNED WEBHOOKS & SCHEDULER STATE ====================

  public getWebhookConfig(agentId: string): WebhookConfigInfo {
    const row = this.db
      .prepare('SELECT * FROM agent_webhooks WHERE agent_id = ?')
      .get(agentId) as Record<string, unknown> | undefined;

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

  public getWebhookSecretDecrypted(agentId: string): string | undefined {
    const row = this.db
      .prepare('SELECT secret_encrypted FROM agent_webhooks WHERE agent_id = ?')
      .get(agentId) as Record<string, unknown> | undefined;
    return decryptSecret(asOptionalString(row?.secret_encrypted));
  }

  public upsertWebhookConfig(
    agentId: string,
    patch: { enabled?: boolean; plainSecret?: string }
  ): WebhookConfigInfo {
    return this.transaction(() => {
      const existing = this.db
        .prepare('SELECT * FROM agent_webhooks WHERE agent_id = ?')
        .get(agentId) as Record<string, unknown> | undefined;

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
        this.db
          .prepare(
            `UPDATE agent_webhooks
             SET enabled = ?, secret_encrypted = ?, secret_preview = ?, updated_at = ?
             WHERE agent_id = ?`
          )
          .run(nextEnabled, nextEncrypted, nextPreview, ts, agentId);
      } else {
        this.db
          .prepare(
            `INSERT INTO agent_webhooks (
              agent_id, enabled, secret_encrypted, secret_preview, last_triggered_at, trigger_count, updated_at
            ) VALUES (?, ?, ?, ?, NULL, 0, ?)`
          )
          .run(agentId, nextEnabled, nextEncrypted, nextPreview, ts);
      }

      return this.getWebhookConfig(agentId);
    });
  }

  public recordWebhookTrigger(agentId: string): WebhookConfigInfo {
    const ts = nowIso();
    this.db
      .prepare(
        `UPDATE agent_webhooks
         SET last_triggered_at = ?, trigger_count = trigger_count + 1, updated_at = ?
         WHERE agent_id = ?`
      )
      .run(ts, ts, agentId);
    return this.getWebhookConfig(agentId);
  }

  /**
   * DB-backed webhook replay protection. Returns true if the nonce is fresh and recorded,
   * or false if an unexpired matching nonce already exists (replay detected).
   */
  public recordWebhookNonce(
    agentId: string,
    nonce: string,
    ttlMs: number,
    nowMs = Date.now()
  ): boolean {
    return this.transaction(() => {
      const nowStr = new Date(nowMs).toISOString();
      const expiresStr = new Date(nowMs + Math.max(1_000, ttlMs)).toISOString();
      this.db.prepare('DELETE FROM webhook_nonces WHERE expires_at <= ?').run(nowStr);
      const res = this.db
        .prepare(
          `INSERT OR IGNORE INTO webhook_nonces (agent_id, nonce, expires_at)
           VALUES (?, ?, ?)`
        )
        .run(agentId, nonce, expiresStr);
      return asNumber(res.changes, 0) === 1;
    });
  }

  /**
   * Persists a cron fire claim for `(agentId, minuteKey)` so restarts or multiple nodes
   * never double-fire the same scheduled minute. Returns true if claimed by this caller.
   */
  public claimSchedulerFire(agentId: string, minuteKey: string, firedAtIso: string): boolean {
    return this.transaction(() => {
      const pruneCutoff = new Date(Date.now() - 7 * 24 * 60 * 60_000).toISOString();
      this.db.prepare('DELETE FROM scheduler_fires WHERE fired_at < ?').run(pruneCutoff);
      const res = this.db
        .prepare(
          `INSERT OR IGNORE INTO scheduler_fires (agent_id, minute_key, fired_at)
           VALUES (?, ?, ?)`
        )
        .run(agentId, minuteKey, firedAtIso);
      return asNumber(res.changes, 0) === 1;
    });
  }

  public recordManualSchedulerFire(agentId: string, firedAtIso: string): void {
    const key = `manual:${firedAtIso}:${createId('sf')}`;
    this.db
      .prepare(
        `INSERT OR IGNORE INTO scheduler_fires (agent_id, minute_key, fired_at)
         VALUES (?, ?, ?)`
      )
      .run(agentId, key, firedAtIso);
  }

  public getLastSchedulerFires(): Map<string, string> {
    const rows = this.db
      .prepare('SELECT agent_id, MAX(fired_at) AS last_fired_at FROM scheduler_fires GROUP BY agent_id')
      .all() as Array<Record<string, unknown>>;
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
  public reapExpiredWorkerJobs(nowMs = Date.now()): {
    requeuedIds: string[];
    failedJobs: DesktopWorkerJob[];
  } {
    return this.transaction(() => {
      const nowStr = new Date(nowMs).toISOString();
      const expiredRows = this.db
        .prepare(
          `SELECT * FROM desktop_worker_jobs
           WHERE status = 'claimed' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?
           ORDER BY created_at ASC, rowid ASC`
        )
        .all(nowStr) as Array<Record<string, unknown>>;

      const requeuedIds: string[] = [];
      const failedJobs: DesktopWorkerJob[] = [];

      for (const row of expiredRows) {
        const id = asString(row.id);
        const attempts = asNumber(row.attempts, 1);
        const maxAttempts = Math.max(1, asNumber(row.max_attempts, 3));

        if (attempts >= maxAttempts) {
          const reason = `Worker lease expired after ${attempts}/${maxAttempts} attempt(s); job permanently failed.`;
          this.db
            .prepare(
              `UPDATE desktop_worker_jobs
               SET status = 'failed', completed_at = ?, lease_expires_at = NULL,
                   last_error = ?, output = COALESCE(output, ?)
               WHERE id = ? AND status = 'claimed'`
            )
            .run(nowStr, reason, reason, id);

          const updated = this.getWorkerJob(id);
          if (updated) failedJobs.push(updated);

          // Fail any run actively waiting on this permanently-failed job
          const waitingRunRow = this.db
            .prepare(
              `SELECT * FROM agent_runs WHERE waiting_job_id = ? AND status = 'running' LIMIT 1`
            )
            .get(id) as Record<string, unknown> | undefined;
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
            this.db
              .prepare(
                `UPDATE agent_runs
                 SET status = 'failed', steps_json = ?, summary = ?, waiting_job_id = NULL, finished_at = ?
                 WHERE id = ?`
              )
              .run(JSON.stringify(updatedSteps), reason, nowStr, run.id);
          }
        } else {
          const reason = `Worker lease expired on attempt ${attempts}/${maxAttempts}; re-queued for retry.`;
          this.db
            .prepare(
              `UPDATE desktop_worker_jobs
               SET status = 'queued', worker_id = NULL, claimed_at = NULL,
                   lease_expires_at = NULL, last_error = ?
               WHERE id = ? AND status = 'claimed'`
            )
            .run(reason, id);
          requeuedIds.push(id);
        }
      }

      return { requeuedIds, failedJobs };
    });
  }

  public listWorkerJobs(
    filter?:
      | DesktopWorkerJob['status']
      | { status?: DesktopWorkerJob['status']; runId?: string; limit?: number }
  ): DesktopWorkerJob[] {
    this.reapExpiredWorkerJobs();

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
    const rows = this.db
      .prepare(
        `SELECT * FROM desktop_worker_jobs ${whereSql} ORDER BY created_at ASC, rowid ASC LIMIT ?`
      )
      .all(...params) as Array<Record<string, unknown>>;

    return rows.map((row) => this.mapWorkerJobRow(row));
  }

  public getWorkerJob(id: string): DesktopWorkerJob | null {
    const row = this.db.prepare('SELECT * FROM desktop_worker_jobs WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapWorkerJobRow(row) : null;
  }

  public getWorkerJobMetadata(id: string): {
    claimedAt?: string;
    leaseExpiresAt?: string;
    attempts: number;
    maxAttempts: number;
    lastError?: string;
  } | null {
    const row = this.db
      .prepare(
        'SELECT claimed_at, lease_expires_at, attempts, max_attempts, last_error FROM desktop_worker_jobs WHERE id = ?'
      )
      .get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      claimedAt: asOptionalString(row.claimed_at),
      leaseExpiresAt: asOptionalString(row.lease_expires_at),
      attempts: asNumber(row.attempts, 0),
      maxAttempts: asNumber(row.max_attempts, 3),
      lastError: asOptionalString(row.last_error),
    };
  }

  public createWorkerJob(input: {
    agentId: string;
    runId: string;
    stepId: string;
    platform: PlatformType;
    targetApp: string;
    actionScript: string;
    maxAttempts?: number;
  }): DesktopWorkerJob {
    const id = createId('wjob');
    const createdAt = nowIso();
    const maxAttempts = Math.max(1, Math.min(10, Math.round(input.maxAttempts ?? 3)));
    this.db
      .prepare(
        `INSERT INTO desktop_worker_jobs (
          id, agent_id, run_id, step_id, platform, target_app, action_script,
          status, attempts, max_attempts, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', 0, ?, ?)`
      )
      .run(
        id,
        input.agentId,
        input.runId,
        input.stepId,
        input.platform,
        input.targetApp,
        input.actionScript,
        maxAttempts,
        createdAt
      );
    return this.getWorkerJob(id)!;
  }

  /**
   * Atomically claims a `queued` job with a lease. Returns `conflict` if already
   * claimed, completed, or failed (caller responds HTTP 409).
   */
  public claimWorkerJob(
    id: string,
    workerId: string,
    leaseMs = DEFAULT_WORKER_LEASE_MS
  ): ClaimWorkerJobResult {
    return this.transaction(() => {
      this.reapExpiredWorkerJobs();

      const existing = this.getWorkerJob(id);
      if (!existing) return { outcome: 'not_found' };

      const cleanWorker = workerId.trim();
      const nowMs = Date.now();
      const claimedAt = new Date(nowMs).toISOString();
      const leaseExpiresAt = new Date(nowMs + Math.max(1_000, leaseMs)).toISOString();

      const res = this.db
        .prepare(
          `UPDATE desktop_worker_jobs
           SET status = 'claimed', worker_id = ?, claimed_at = ?, lease_expires_at = ?,
               attempts = attempts + 1
           WHERE id = ? AND status = 'queued'`
        )
        .run(cleanWorker, claimedAt, leaseExpiresAt, id);

      if (asNumber(res.changes, 0) !== 1) {
        const current = this.getWorkerJob(id)!;
        return {
          outcome: 'conflict',
          reason: `Job ${id} cannot be claimed because its status is "${current.status}"${
            current.workerId ? ` (claimed by "${current.workerId}")` : ''
          }.`,
          job: current,
        };
      }

      return { outcome: 'claimed', job: this.getWorkerJob(id)! };
    });
  }

  /** Renews the lease on a currently claimed job, only for the worker that claimed it. */
  public heartbeatWorkerJob(
    id: string,
    workerId: string,
    leaseMs = DEFAULT_WORKER_LEASE_MS
  ): ClaimWorkerJobResult {
    return this.transaction(() => {
      const existing = this.getWorkerJob(id);
      if (!existing) return { outcome: 'not_found' };

      const cleanWorker = workerId.trim();
      const leaseExpiresAt = new Date(Date.now() + Math.max(1_000, leaseMs)).toISOString();
      const res = this.db
        .prepare(
          `UPDATE desktop_worker_jobs
           SET lease_expires_at = ?
           WHERE id = ? AND status = 'claimed' AND worker_id = ?`
        )
        .run(leaseExpiresAt, id, cleanWorker);

      if (asNumber(res.changes, 0) !== 1) {
        const current = this.getWorkerJob(id)!;
        return {
          outcome: 'conflict',
          reason: `Cannot renew lease on job ${id} (status="${current.status}", owner="${current.workerId ?? 'none'}").`,
          job: current,
        };
      }

      return { outcome: 'claimed', job: this.getWorkerJob(id)! };
    });
  }

  /**
   * Completes a claimed job ONLY if currently `claimed` by the same `workerId`.
   * Re-submitting the identical terminal status from the same worker is idempotent.
   * All other state/owner mismatches return `conflict` (HTTP 409).
   */
  public completeWorkerJob(
    id: string,
    input: { status: 'completed' | 'failed'; output?: string; workerId?: string }
  ): CompleteWorkerJobResult {
    return this.transaction(() => {
      const existing = this.getWorkerJob(id);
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
      const res = this.db
        .prepare(
          `UPDATE desktop_worker_jobs
           SET status = ?, output = ?, completed_at = ?, lease_expires_at = NULL, last_error = ?
           WHERE id = ? AND status = 'claimed' AND worker_id = ?`
        )
        .run(input.status, input.output ?? null, completedAt, lastError, id, cleanWorker);

      if (asNumber(res.changes, 0) !== 1) {
        const current = this.getWorkerJob(id)!;
        return {
          outcome: 'conflict',
          reason: `Job ${id} changed state concurrently while submitting result.`,
          job: current,
        };
      }

      return { outcome: 'completed', job: this.getWorkerJob(id)!, idempotent: false };
    });
  }

  public getWorkerQueueStats(): WorkerQueueStats {
    const nowStr = nowIso();
    const row = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN status = 'queued' THEN 1 ELSE 0 END) AS queued,
           SUM(CASE WHEN status = 'claimed' THEN 1 ELSE 0 END) AS claimed,
           SUM(CASE WHEN status = 'claimed' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ? THEN 1 ELSE 0 END) AS expired_leases,
           SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
           SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed
         FROM desktop_worker_jobs`
      )
      .get(nowStr) as Record<string, unknown> | undefined;

    return {
      total: asNumber(row?.total, 0),
      queued: asNumber(row?.queued, 0),
      claimed: asNumber(row?.claimed, 0),
      expiredLeases: asNumber(row?.expired_leases, 0),
      failed: asNumber(row?.failed, 0),
      completed: asNumber(row?.completed, 0),
    };
  }
}



