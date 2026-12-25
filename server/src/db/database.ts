import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import type {
  AIProviderId,
  AgentRun,
  AgentSpec,
  ClarificationQuestion,
  MediaAsset,
  MediaKind,
  PlatformType,
  ProviderSettings,
  RecordingSession,
  RecordingSessionSummary,
  SessionStage,
  SessionStatus,
  StepMarker,
  TranscriptSegment,
  UpdateSettingsPayload,
  WorkflowAnalysis,
} from '@cloner/shared';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SERVER_ROOT = path.resolve(__dirname, '..', '..');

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
    }

    this.initializeSchema();
    this.ensureDefaultSettings();
  }

  public close(): void {
    this.db.close();
  }

  private initializeSchema(): void {
    this.db.exec('PRAGMA foreign_keys = ON;');
    if (this.dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
    }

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
        avatar_color TEXT NOT NULL,
        avatar_initials TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'active',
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
    `);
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

  public getCounts(): { sessionCount: number; agentCount: number } {
    const sRow = this.db.prepare('SELECT COUNT(*) AS count FROM sessions').get() as
      | Record<string, unknown>
      | undefined;
    const aRow = this.db.prepare('SELECT COUNT(*) AS count FROM agents').get() as
      | Record<string, unknown>
      | undefined;
    return {
      sessionCount: asNumber(sRow?.count, 0),
      agentCount: asNumber(aRow?.count, 0),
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
      geminiApiKey: asOptionalString(row?.gemini_api_key) ?? (process.env.GEMINI_API_KEY || undefined),
      openaiApiKey: asOptionalString(row?.openai_api_key) ?? (process.env.OPENAI_API_KEY || undefined),
      anthropicApiKey:
        asOptionalString(row?.anthropic_api_key) ?? (process.env.ANTHROPIC_API_KEY || undefined),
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
      smtpPass: asOptionalString(row?.smtp_pass) ?? (process.env.SMTP_PASS || undefined),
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

    const nextActiveProvider =
      payload.activeProvider ?? asString(currentRow?.active_provider, 'local');
    const nextPrivacyMode =
      payload.privacyMode ?? asString(currentRow?.privacy_mode, 'local_only');
    const nextGeminiKey =
      payload.geminiApiKey !== undefined
        ? payload.geminiApiKey.trim() || null
        : (asOptionalString(currentRow?.gemini_api_key) ?? null);
    const nextOpenaiKey =
      payload.openaiApiKey !== undefined
        ? payload.openaiApiKey.trim() || null
        : (asOptionalString(currentRow?.openai_api_key) ?? null);
    const nextAnthropicKey =
      payload.anthropicApiKey !== undefined
        ? payload.anthropicApiKey.trim() || null
        : (asOptionalString(currentRow?.anthropic_api_key) ?? null);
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
    const nextSmtpPass =
      payload.smtpPass !== undefined
        ? payload.smtpPass.trim() || null
        : (asOptionalString(currentRow?.smtp_pass) ?? null);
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
  }): RecordingSession {
    const id = input.id ?? createId('ses');
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO sessions (
          id, title, description, platform, stage, status, duration_ms, agent_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`
      )
      .run(
        id,
        input.title.trim(),
        (input.description ?? '').trim(),
        input.platform,
        input.stage ?? 'capture',
        input.status ?? 'recording',
        Math.max(0, Math.round(input.durationMs ?? 0)),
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

    return {
      id: asString(row.id),
      title: asString(row.title),
      description: asString(row.description),
      platform: asString(row.platform, 'cross-platform') as PlatformType,
      stage: asString(row.stage, 'capture') as SessionStage,
      status: asString(row.status, 'recording') as SessionStatus,
      durationMs: asNumber(row.duration_ms, 0),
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
        `SELECT s.*, a.name AS agent_name
         FROM sessions s
         LEFT JOIN agents a ON s.agent_id = a.id
         ORDER BY s.updated_at DESC, s.created_at DESC`
      )
      .all() as Array<Record<string, unknown>>;

    return rows.map((row) => {
      const id = asString(row.id);
      const mediaCountRow = this.db
        .prepare('SELECT COUNT(*) AS count FROM media_assets WHERE session_id = ?')
        .get(id) as Record<string, unknown> | undefined;
      const transcriptCountRow = this.db
        .prepare('SELECT COUNT(*) AS count FROM transcript_segments WHERE session_id = ?')
        .get(id) as Record<string, unknown> | undefined;
      const analysisRow = this.db
        .prepare('SELECT steps_json FROM workflow_analyses WHERE session_id = ?')
        .get(id) as Record<string, unknown> | undefined;
      const qStats = this.db
        .prepare(
          `SELECT
             COUNT(*) AS total,
             SUM(CASE WHEN answer IS NOT NULL AND TRIM(answer) != '' THEN 1 ELSE 0 END) AS answered
           FROM clarification_questions
           WHERE session_id = ?`
        )
        .get(id) as Record<string, unknown> | undefined;
      const thumbRow = this.db
        .prepare(
          `SELECT url FROM media_assets
           WHERE session_id = ? AND kind = 'keyframe'
           ORDER BY COALESCE(timestamp_ms, 0) ASC, created_at ASC
           LIMIT 1`
        )
        .get(id) as Record<string, unknown> | undefined;

      const parsedSteps = parseJson<unknown[]>(analysisRow?.steps_json, []);

      return {
        id,
        title: asString(row.title),
        description: asString(row.description),
        platform: asString(row.platform, 'cross-platform') as PlatformType,
        stage: asString(row.stage, 'capture') as SessionStage,
        status: asString(row.status, 'recording') as SessionStatus,
        durationMs: asNumber(row.duration_ms, 0),
        mediaCount: asNumber(mediaCountRow?.count, 0),
        transcriptCount: asNumber(transcriptCountRow?.count, 0),
        stepCount: Array.isArray(parsedSteps) ? parsedSteps.length : 0,
        answeredQuestions: asNumber(qStats?.answered, 0),
        totalQuestions: asNumber(qStats?.total, 0),
        agentId: asOptionalString(row.agent_id),
        agentName: asOptionalString(row.agent_name),
        thumbnailUrl: asOptionalString(thumbRow?.url),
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
        'title' | 'description' | 'platform' | 'stage' | 'status' | 'durationMs' | 'agentId'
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

    this.db
      .prepare(
        `UPDATE sessions SET
          title = ?, description = ?, platform = ?, stage = ?, status = ?,
          duration_ms = ?, agent_id = ?, updated_at = ?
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
        nowIso(),
        id
      );

    return this.getSession(id);
  }

  public deleteSession(id: string): boolean {
    const existing = this.db.prepare('SELECT id FROM sessions WHERE id = ?').get(id);
    if (!existing) return false;

    const mediaRows = this.db
      .prepare('SELECT filename, url FROM media_assets WHERE session_id = ?')
      .all(id) as Array<Record<string, unknown>>;
    const questionAudioRows = this.db
      .prepare(
        'SELECT answer_audio_url FROM clarification_questions WHERE session_id = ? AND answer_audio_url IS NOT NULL'
      )
      .all(id) as Array<Record<string, unknown>>;

    this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);

    const filesToRemove = new Set<string>();
    for (const r of mediaRows) {
      const filename = asOptionalString(r.filename);
      if (filename) filesToRemove.add(filename);
    }
    for (const r of questionAudioRows) {
      const url = asOptionalString(r.answer_audio_url);
      if (url && url.startsWith('/uploads/')) {
        filesToRemove.add(path.basename(url));
      }
    }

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
    this.db.prepare('DELETE FROM transcript_segments WHERE session_id = ?').run(sessionId);
    return this.addTranscriptSegments(sessionId, segments);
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
    keyframeUrl?: string;
  }): StepMarker {
    const id = input.id ?? createId('mrk');
    const timestampMs = Math.max(0, Math.round(input.timestampMs));
    this.db
      .prepare(
        `INSERT INTO step_markers (id, session_id, timestamp_ms, label, note, app_context, keyframe_url)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.sessionId,
        timestampMs,
        input.label.trim(),
        input.note?.trim() || null,
        input.appContext?.trim() || null,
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
      keyframeUrl: input.keyframeUrl?.trim() || undefined,
    };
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
      keyframeUrl: asOptionalString(row.keyframe_url),
    }));
  }

  // ==================== WORKFLOW ANALYSIS ====================

  public saveAnalysis(analysis: WorkflowAnalysis): WorkflowAnalysis {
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
    questions: ClarificationQuestion[]
  ): ClarificationQuestion[] {
    this.db.prepare('DELETE FROM clarification_questions WHERE session_id = ?').run(sessionId);
    return this.appendQuestions(sessionId, questions);
  }

  public appendQuestions(
    sessionId: string,
    questions: ClarificationQuestion[]
  ): ClarificationQuestion[] {
    const stmt = this.db.prepare(
      `INSERT INTO clarification_questions (
        id, session_id, round, order_index, category, question, why_asking,
        suggested_options_json, required, answer, answer_audio_url, answered_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );

    for (const q of questions) {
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
        q.answeredAt ?? null
      );
    }

    this.db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(nowIso(), sessionId);
    return this.listQuestions(sessionId);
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
    const existing = this.getQuestion(sessionId, questionId);
    if (!existing) return null;

    const answeredAt = nowIso();
    const audioUrl = answerAudioUrl ?? existing.answerAudioUrl ?? null;

    this.db
      .prepare(
        `UPDATE clarification_questions
         SET answer = ?, answer_audio_url = ?, answered_at = ?
         WHERE session_id = ? AND id = ?`
      )
      .run(answer.trim(), audioUrl, answeredAt, sessionId, questionId);

    // Resolve matching ambiguities in analysis
    const analysis = this.getAnalysis(sessionId);
    if (analysis) {
      let changed = false;
      const updatedAmbiguities = analysis.ambiguities.map((amb) => {
        if (amb.category === existing.category && !amb.resolved) {
          changed = true;
          return { ...amb, resolved: true };
        }
        return amb;
      });
      if (changed) {
        this.saveAnalysis({ ...analysis, ambiguities: updatedAmbiguities });
      }
    }

    this.db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(answeredAt, sessionId);
    return this.getQuestion(sessionId, questionId);
  }

  // ==================== AGENTS ====================

  public saveAgent(agent: AgentSpec): AgentSpec {
    const existing = this.db.prepare('SELECT id, created_at FROM agents WHERE id = ?').get(agent.id) as
      | Record<string, unknown>
      | undefined;

    const ts = nowIso();
    const id = agent.id || createId('agt');
    const createdAt = existing ? asString(existing.created_at) : agent.createdAt || ts;

    if (existing) {
      this.db
        .prepare(
          `UPDATE agents SET
            session_id = ?, name = ?, codename = ?, tagline = ?, description = ?,
            avatar_color = ?, avatar_initials = ?, version = ?, status = ?, target_platform = ?,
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
          agent.avatarColor,
          agent.avatarInitials,
          agent.version,
          agent.status,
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
            avatar_color, avatar_initials, version, status, target_platform,
            persona_json, system_prompt, trigger_json, inputs_json,
            tools_json, blueprint_json, guardrails_json,
            edge_case_rules_json, success_criteria_json, provider_used,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          agent.sessionId,
          agent.name,
          agent.codename,
          agent.tagline,
          agent.description,
          agent.avatarColor,
          agent.avatarInitials,
          agent.version,
          agent.status,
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
  }

  private mapAgentRow(row: Record<string, unknown>): AgentSpec {
    return {
      id: asString(row.id),
      sessionId: asString(row.session_id),
      name: asString(row.name),
      codename: asString(row.codename),
      tagline: asString(row.tagline),
      description: asString(row.description),
      avatarColor: asString(row.avatar_color, '#1D6F52'),
      avatarInitials: asString(row.avatar_initials, 'AG'),
      version: asNumber(row.version, 1),
      status: (asString(row.status, 'active') as AgentSpec['status']) || 'active',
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
    const row = this.db.prepare('SELECT * FROM agents WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    return this.mapAgentRow(row);
  }

  public listAgents(): AgentSpec[] {
    const rows = this.db
      .prepare('SELECT * FROM agents ORDER BY updated_at DESC, created_at DESC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapAgentRow(row));
  }

  public updateAgent(id: string, patch: Partial<AgentSpec>): AgentSpec | null {
    const current = this.getAgent(id);
    if (!current) return null;

    const merged: AgentSpec = {
      ...current,
      ...patch,
      id: current.id,
      sessionId: current.sessionId,
      createdAt: current.createdAt,
      persona: patch.persona ? { ...current.persona, ...patch.persona } : current.persona,
      trigger: patch.trigger ? { ...current.trigger, ...patch.trigger } : current.trigger,
      version: patch.version ?? current.version + 1,
      updatedAt: nowIso(),
    };

    return this.saveAgent(merged);
  }

  public deleteAgent(id: string): boolean {
    const existing = this.db.prepare('SELECT id FROM agents WHERE id = ?').get(id);
    if (!existing) return false;
    this.db.prepare('UPDATE sessions SET agent_id = NULL WHERE agent_id = ?').run(id);
    this.db.prepare('DELETE FROM agents WHERE id = ?').run(id);
    return true;
  }

  // ==================== AGENT RUNS ====================

  public saveAgentRun(run: AgentRun): AgentRun {
    const existing = this.db.prepare('SELECT id FROM agent_runs WHERE id = ?').get(run.id);

    if (existing) {
      this.db
        .prepare(
          `UPDATE agent_runs SET
            status = ?, inputs_json = ?, steps_json = ?, summary = ?, finished_at = ?
           WHERE id = ?`
        )
        .run(
          run.status,
          JSON.stringify(run.inputs),
          JSON.stringify(run.steps),
          run.summary ?? null,
          run.finishedAt ?? null,
          run.id
        );
    } else {
      this.db
        .prepare(
          `INSERT INTO agent_runs (
            id, agent_id, mode, status, inputs_json, steps_json, summary, started_at, finished_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          run.id,
          run.agentId,
          run.mode,
          run.status,
          JSON.stringify(run.inputs),
          JSON.stringify(run.steps),
          run.summary ?? null,
          run.startedAt,
          run.finishedAt ?? null
        );
    }

    return this.getAgentRun(run.id)!;
  }

  private mapRunRow(row: Record<string, unknown>): AgentRun {
    return {
      id: asString(row.id),
      agentId: asString(row.agent_id),
      mode: (asString(row.mode, 'dry_run') as 'dry_run' | 'live') || 'dry_run',
      status: asString(row.status, 'running') as AgentRun['status'],
      inputs: parseJson<Record<string, unknown>>(row.inputs_json, {}),
      steps: parseJson(row.steps_json, []),
      summary: asOptionalString(row.summary),
      startedAt: asString(row.started_at),
      finishedAt: asOptionalString(row.finished_at),
    };
  }

  public getAgentRun(runId: string): AgentRun | null {
    const row = this.db.prepare('SELECT * FROM agent_runs WHERE id = ?').get(runId) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    return this.mapRunRow(row);
  }

  public listAgentRuns(agentId: string): AgentRun[] {
    const rows = this.db
      .prepare('SELECT * FROM agent_runs WHERE agent_id = ? ORDER BY started_at DESC')
      .all(agentId) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapRunRow(row));
  }
}
