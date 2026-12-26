-- =============================================================================
-- Echoform Control Plane — Live Multi-Node PostgreSQL 17 HA Schema with RLS
--
-- STATUS: LIVE RUNTIME SCHEMA
--   Applied automatically and idempotently by `ClonerDatabase.init()` whenever
--   `DATABASE_URL` is configured (or pre-applied by a DBA prior to connecting
--   the runtime as the least-privilege non-owner `echoform_app` role).
--
-- Alignment with SQLite runtime (`server/src/db/database.ts`):
--   * Prefixed TEXT primary keys (`ses_...`, `usr_...`, `agt_...`, `run_...`,
--     `wjob_...`, `wktok_...`, `ret_...`, etc.) match runtime IDs directly.
--   * Column names and scalar types (`INTEGER` for 0/1 flags, `BIGINT` /
--     `INTEGER` / `DOUBLE PRECISION` for numbers, `TEXT` for ISO-8601
--     timestamps and JSON payloads) match `ClonerDatabase` so identical ANSI
--     SQL queries run seamlessly on both SQLite WAL and PostgreSQL 17 HA.
--   * Covers ALL runtime tables including `worker_tokens`, `retention_runs`,
--     `webhook_nonces`, `scheduler_fires`, `desktop_worker_jobs`, and stateful
--     `sandbox_*` tables.
--
-- Idempotent: safe to re-run (`IF NOT EXISTS` / `DROP POLICY IF EXISTS` /
--   `CREATE OR REPLACE` / `DROP TRIGGER IF EXISTS` / `ON CONFLICT DO NOTHING`).
--
-- Expected transaction-local session variables (set via `PostgresExecutor`):
--   SET LOCAL app.current_tenant_id = '<tenant-id>';   -- (fallback: app.tenant_id)
--   SET LOCAL app.current_actor_role = 'maker' | 'checker' | 'admin' | 'auditor';
--
-- Connect the application in production as a NON-OWNER role (see "Application
-- role" at the end). `FORCE ROW LEVEL SECURITY` binds the table owner too,
-- while superusers and roles with `BYPASSRLS` always bypass RLS.
-- =============================================================================

DO $$
BEGIN
  CREATE EXTENSION IF NOT EXISTS pgcrypto;
EXCEPTION
  WHEN insufficient_privilege THEN
    NULL;
END $$;

CREATE TABLE IF NOT EXISTS tenants (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL
);

INSERT INTO tenants (id, slug, name, created_at)
VALUES ('ten_default', 'default', 'Default Tenant', '2026-01-01T00:00:00.000Z')
ON CONFLICT (id) DO NOTHING;

-- ==================== CORE CAPTURE & SESSIONS ====================

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL
    DEFAULT COALESCE(NULLIF(current_setting('app.current_tenant_id', true), ''), 'ten_default')
    REFERENCES tenants(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  platform TEXT NOT NULL CHECK (platform IN ('desktop', 'mobile', 'web', 'cross-platform')),
  stage TEXT NOT NULL DEFAULT 'capture' CHECK (stage IN ('capture', 'understand', 'interview', 'agent')),
  status TEXT NOT NULL DEFAULT 'recording',
  duration_ms BIGINT NOT NULL DEFAULT 0,
  agent_id TEXT,
  recorded_by TEXT,
  handoff_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS media_assets (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL
    DEFAULT COALESCE(NULLIF(current_setting('app.current_tenant_id', true), ''), 'ten_default')
    REFERENCES tenants(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  filename TEXT NOT NULL,
  original_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes BIGINT NOT NULL,
  url TEXT NOT NULL,
  duration_ms BIGINT,
  timestamp_ms BIGINT,
  label TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS transcript_segments (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL
    DEFAULT COALESCE(NULLIF(current_setting('app.current_tenant_id', true), ''), 'ten_default')
    REFERENCES tenants(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  start_ms BIGINT NOT NULL,
  end_ms BIGINT NOT NULL,
  text TEXT NOT NULL,
  speaker TEXT NOT NULL DEFAULT 'user',
  source TEXT NOT NULL DEFAULT 'manual'
);

CREATE TABLE IF NOT EXISTS step_markers (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL
    DEFAULT COALESCE(NULLIF(current_setting('app.current_tenant_id', true), ''), 'ten_default')
    REFERENCES tenants(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  timestamp_ms BIGINT NOT NULL,
  label TEXT NOT NULL,
  note TEXT,
  app_context TEXT,
  window_title TEXT,
  process_name TEXT,
  ui_control TEXT,
  hotkey TEXT,
  keyframe_url TEXT
);

CREATE TABLE IF NOT EXISTS workflow_analyses (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL
    DEFAULT COALESCE(NULLIF(current_setting('app.current_tenant_id', true), ''), 'ten_default')
    REFERENCES tenants(id) ON DELETE CASCADE,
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
  tenant_id TEXT NOT NULL
    DEFAULT COALESCE(NULLIF(current_setting('app.current_tenant_id', true), ''), 'ten_default')
    REFERENCES tenants(id) ON DELETE CASCADE,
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
  answered_at TEXT,
  ambiguity_id TEXT
);

-- ==================== AGENTS & RUNS ====================

CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL
    DEFAULT COALESCE(NULLIF(current_setting('app.current_tenant_id', true), ''), 'ten_default')
    REFERENCES tenants(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  name TEXT NOT NULL,
  codename TEXT NOT NULL,
  tagline TEXT NOT NULL,
  description TEXT NOT NULL,
  archetype TEXT,
  avatar_color TEXT NOT NULL,
  avatar_initials TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('draft', 'active', 'paused')),
  environment TEXT NOT NULL DEFAULT 'draft' CHECK (environment IN ('draft', 'staging', 'production')),
  created_by TEXT,
  created_by_id TEXT,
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
  tenant_id TEXT NOT NULL
    DEFAULT COALESCE(NULLIF(current_setting('app.current_tenant_id', true), ''), 'ten_default')
    REFERENCES tenants(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  mode TEXT NOT NULL CHECK (mode IN ('dry_run', 'live')),
  status TEXT NOT NULL CHECK (status IN ('running', 'awaiting_approval', 'completed', 'failed', 'cancelled')),
  inputs_json TEXT NOT NULL,
  steps_json TEXT NOT NULL,
  summary TEXT,
  initiated_by TEXT,
  initiated_by_id TEXT,
  initiated_role TEXT,
  blueprint_snapshot_json TEXT,
  context_json TEXT,
  deadline_at TEXT,
  waiting_job_id TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT
);

-- ==================== SETTINGS, CONNECTORS, GOVERNANCE ====================

-- Per-tenant singleton (id = 1). Provider/SMTP secrets are AES-256-GCM encrypted (`enc:v1:...`).
CREATE TABLE IF NOT EXISTS settings (
  id INTEGER NOT NULL DEFAULT 1 CHECK (id = 1),
  tenant_id TEXT NOT NULL
    DEFAULT COALESCE(NULLIF(current_setting('app.current_tenant_id', true), ''), 'ten_default')
    REFERENCES tenants(id) ON DELETE CASCADE,
  active_provider TEXT NOT NULL DEFAULT 'local',
  privacy_mode TEXT NOT NULL DEFAULT 'local_only'
    CHECK (privacy_mode IN ('local_only', 'redacted_cloud', 'standard_cloud')),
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
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE TABLE IF NOT EXISTS connectors (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL
    DEFAULT COALESCE(NULLIF(current_setting('app.current_tenant_id', true), ''), 'ten_default')
    REFERENCES tenants(id) ON DELETE CASCADE,
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  vendor TEXT NOT NULL,
  category TEXT NOT NULL,
  description TEXT NOT NULL,
  capabilities_json TEXT NOT NULL,
  risk_tier TEXT NOT NULL CHECK (risk_tier IN ('READ_ONLY', 'REVERSIBLE_WRITE', 'HIGH_RISK_APPROVAL')),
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
  updated_at TEXT NOT NULL,
  UNIQUE (tenant_id, slug)
);

CREATE TABLE IF NOT EXISTS governance_policies (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL
    DEFAULT COALESCE(NULLIF(current_setting('app.current_tenant_id', true), ''), 'ten_default')
    REFERENCES tenants(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  category TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  enforcement TEXT NOT NULL,
  threshold_amount DOUBLE PRECISION,
  allowed_domains_json TEXT,
  require_four_eyes INTEGER,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

-- Per-tenant singleton (id = 1) security/governance configuration.
CREATE TABLE IF NOT EXISTS security_governance (
  id INTEGER NOT NULL DEFAULT 1 CHECK (id = 1),
  tenant_id TEXT NOT NULL
    DEFAULT COALESCE(NULLIF(current_setting('app.current_tenant_id', true), ''), 'ten_default')
    REFERENCES tenants(id) ON DELETE CASCADE,
  config_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

-- ==================== APPEND-ONLY HMAC AUDIT LOGS ====================

CREATE TABLE IF NOT EXISTS audit_logs (
  seq BIGSERIAL NOT NULL,
  id TEXT NOT NULL UNIQUE,
  tenant_id TEXT NOT NULL
    DEFAULT COALESCE(NULLIF(current_setting('app.current_tenant_id', true), ''), 'ten_default')
    REFERENCES tenants(id) ON DELETE CASCADE,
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
  entry_hash TEXT NOT NULL,
  PRIMARY KEY (tenant_id, seq)
);

-- ==================== USERS, KNOWLEDGE, MEMORY, CHAT ====================

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL
    DEFAULT COALESCE(NULLIF(current_setting('app.current_tenant_id', true), ''), 'ten_default')
    REFERENCES tenants(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('maker', 'checker', 'admin', 'auditor')),
  title TEXT NOT NULL DEFAULT '',
  department TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
  token_version INTEGER NOT NULL DEFAULT 0,
  must_change_password INTEGER NOT NULL DEFAULT 0,
  oidc_issuer TEXT,
  oidc_sub TEXT,
  created_at TEXT NOT NULL,
  last_login_at TEXT,
  UNIQUE (tenant_id, email)
);

CREATE TABLE IF NOT EXISTS agent_knowledge_docs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL
    DEFAULT COALESCE(NULLIF(current_setting('app.current_tenant_id', true), ''), 'ten_default')
    REFERENCES tenants(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  source_type TEXT NOT NULL DEFAULT 'sop',
  content TEXT NOT NULL,
  chunk_count INTEGER NOT NULL DEFAULT 1,
  size_bytes BIGINT NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_memories (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL
    DEFAULT COALESCE(NULLIF(current_setting('app.current_tenant_id', true), ''), 'ten_default')
    REFERENCES tenants(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  mem_key TEXT NOT NULL,
  mem_value TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'fact',
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (tenant_id, agent_id, mem_key)
);

CREATE TABLE IF NOT EXISTS agent_chat_messages (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL
    DEFAULT COALESCE(NULLIF(current_setting('app.current_tenant_id', true), ''), 'ten_default')
    REFERENCES tenants(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  citations_json TEXT,
  triggered_run_id TEXT,
  memory_updates_json TEXT,
  created_at TEXT NOT NULL
);

-- ==================== WEBHOOKS, SCHEDULER, WORKERS, RETENTION ====================

CREATE TABLE IF NOT EXISTS agent_webhooks (
  agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL
    DEFAULT COALESCE(NULLIF(current_setting('app.current_tenant_id', true), ''), 'ten_default')
    REFERENCES tenants(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL DEFAULT 0,
  secret_encrypted TEXT,
  secret_preview TEXT,
  last_triggered_at TEXT,
  trigger_count INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS desktop_worker_jobs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL
    DEFAULT COALESCE(NULLIF(current_setting('app.current_tenant_id', true), ''), 'ten_default')
    REFERENCES tenants(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  platform TEXT NOT NULL,
  target_app TEXT NOT NULL,
  action_script TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'claimed', 'completed', 'failed')),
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

CREATE TABLE IF NOT EXISTS webhook_nonces (
  tenant_id TEXT NOT NULL
    DEFAULT COALESCE(NULLIF(current_setting('app.current_tenant_id', true), ''), 'ten_default')
    REFERENCES tenants(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL,
  nonce TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  PRIMARY KEY (agent_id, nonce)
);

CREATE TABLE IF NOT EXISTS scheduler_fires (
  tenant_id TEXT NOT NULL
    DEFAULT COALESCE(NULLIF(current_setting('app.current_tenant_id', true), ''), 'ten_default')
    REFERENCES tenants(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL,
  minute_key TEXT NOT NULL,
  fired_at TEXT NOT NULL,
  PRIMARY KEY (agent_id, minute_key)
);

CREATE TABLE IF NOT EXISTS worker_tokens (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL
    DEFAULT COALESCE(NULLIF(current_setting('app.current_tenant_id', true), ''), 'ten_default')
    REFERENCES tenants(id) ON DELETE CASCADE,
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

CREATE TABLE IF NOT EXISTS retention_runs (
  id TEXT PRIMARY KEY,
  seq BIGINT NOT NULL DEFAULT 0,
  tenant_id TEXT NOT NULL
    DEFAULT COALESCE(NULLIF(current_setting('app.current_tenant_id', true), ''), 'ten_default')
    REFERENCES tenants(id) ON DELETE CASCADE,
  archived_runs INTEGER NOT NULL DEFAULT 0,
  pruned_runs INTEGER NOT NULL DEFAULT 0,
  archived_jobs INTEGER NOT NULL DEFAULT 0,
  pruned_jobs INTEGER NOT NULL DEFAULT 0,
  archived_audit_rows INTEGER NOT NULL DEFAULT 0,
  last_archived_audit_seq BIGINT NOT NULL DEFAULT 0,
  archive_path TEXT,
  ran_at TEXT NOT NULL
);
ALTER TABLE retention_runs ADD COLUMN IF NOT EXISTS seq BIGINT NOT NULL DEFAULT 0;

-- ==================== LIVE STATEFUL BANK-OPS SANDBOX ====================

CREATE TABLE IF NOT EXISTS sandbox_mails (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL
    DEFAULT COALESCE(NULLIF(current_setting('app.current_tenant_id', true), ''), 'ten_default')
    REFERENCES tenants(id) ON DELETE CASCADE,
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
  tenant_id TEXT NOT NULL
    DEFAULT COALESCE(NULLIF(current_setting('app.current_tenant_id', true), ''), 'ten_default')
    REFERENCES tenants(id) ON DELETE CASCADE,
  account_number TEXT NOT NULL,
  counterparty TEXT NOT NULL,
  currency TEXT NOT NULL,
  instructed_amount DOUBLE PRECISION NOT NULL,
  settled_amount DOUBLE PRECISION NOT NULL,
  variance_amount DOUBLE PRECISION NOT NULL,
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
  tenant_id TEXT NOT NULL
    DEFAULT COALESCE(NULLIF(current_setting('app.current_tenant_id', true), ''), 'ten_default')
    REFERENCES tenants(id) ON DELETE CASCADE,
  batch_id TEXT NOT NULL,
  wire_ref TEXT NOT NULL,
  instructed_amount DOUBLE PRECISION NOT NULL,
  settled_amount DOUBLE PRECISION NOT NULL,
  variance_amount DOUBLE PRECISION NOT NULL,
  threshold_exceeded INTEGER NOT NULL DEFAULT 0,
  reconciled_by TEXT NOT NULL,
  reconciled_at TEXT NOT NULL,
  status TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sandbox_compliance (
  case_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL
    DEFAULT COALESCE(NULLIF(current_setting('app.current_tenant_id', true), ''), 'ten_default')
    REFERENCES tenants(id) ON DELETE CASCADE,
  wire_ref TEXT NOT NULL,
  counterparty TEXT NOT NULL,
  variance_amount DOUBLE PRECISION NOT NULL,
  severity TEXT NOT NULL,
  status TEXT NOT NULL,
  sanctions_screen_result TEXT NOT NULL,
  filed_by TEXT NOT NULL,
  filed_at TEXT NOT NULL,
  summary TEXT NOT NULL
);

-- =============================================================================
-- Row-Level Security (strict multi-tenant isolation + append-only audit logs)
--
-- PostgreSQL ORs together all PERMISSIVE policies for a command, and ANDs in
-- every RESTRICTIVE policy. Tenant isolation is the single permissive policy per
-- table. Role-based write limits MUST be RESTRICTIVE: as permissive policies they
-- would be OR'd with tenant isolation and have no effect.
-- =============================================================================

DO $$
DECLARE
  tbl TEXT;
  tenant_expr CONSTANT TEXT :=
    'tenant_id = COALESCE('
    'NULLIF(current_setting(''app.current_tenant_id'', true), ''''), '
    'NULLIF(current_setting(''app.tenant_id'', true), '''')'
    ')';
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'users', 'sessions', 'media_assets', 'step_markers', 'agents', 'agent_runs',
    'connectors', 'agent_knowledge_docs', 'agent_memories', 'governance_policies',
    'audit_logs', 'desktop_worker_jobs', 'transcript_segments', 'workflow_analyses',
    'clarification_questions', 'settings', 'security_governance',
    'agent_chat_messages', 'agent_webhooks', 'webhook_nonces', 'scheduler_fires',
    'worker_tokens', 'retention_runs', 'sandbox_mails', 'sandbox_wires',
    'sandbox_recon', 'sandbox_compliance'
  ]
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', tbl || '_tenant_isolation', tbl);
    EXECUTE format(
      'CREATE POLICY %I ON %I AS PERMISSIVE FOR ALL USING (%s) WITH CHECK (%s)',
      tbl || '_tenant_isolation', tbl, tenant_expr, tenant_expr
    );
  END LOOP;
END $$;

-- Remove legacy permissive admin-write policies from older versions.
DROP POLICY IF EXISTS connectors_admin_write ON connectors;
DROP POLICY IF EXISTS policies_admin_write ON governance_policies;

-- Admin-only mutations on tenant configuration tables (reads stay tenant-scoped).
-- Separate INSERT/UPDATE/DELETE policies so SELECT is not restricted.
DO $$
DECLARE
  tbl TEXT;
  admin_expr CONSTANT TEXT :=
    'COALESCE('
    'NULLIF(current_setting(''app.current_actor_role'', true), ''''), '
    'NULLIF(current_setting(''app.actor_role'', true), '''')'
    ') = ''admin''';
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'connectors', 'governance_policies', 'settings', 'security_governance'
  ]
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', tbl || '_admin_insert', tbl);
    EXECUTE format(
      'CREATE POLICY %I ON %I AS RESTRICTIVE FOR INSERT WITH CHECK (%s)',
      tbl || '_admin_insert', tbl, admin_expr
    );
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', tbl || '_admin_update', tbl);
    EXECUTE format(
      'CREATE POLICY %I ON %I AS RESTRICTIVE FOR UPDATE USING (%s) WITH CHECK (%s)',
      tbl || '_admin_update', tbl, admin_expr, admin_expr
    );
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', tbl || '_admin_delete', tbl);
    EXECUTE format(
      'CREATE POLICY %I ON %I AS RESTRICTIVE FOR DELETE USING (%s)',
      tbl || '_admin_delete', tbl, admin_expr
    );
  END LOOP;
END $$;

-- Append-only (WORM-style) audit_logs.
-- 1) RESTRICTIVE policies deny UPDATE/DELETE for every non-BYPASSRLS role,
--    including the table owner (FORCE ROW LEVEL SECURITY is set above).
DROP POLICY IF EXISTS audit_logs_no_update ON audit_logs;
CREATE POLICY audit_logs_no_update ON audit_logs AS RESTRICTIVE FOR UPDATE USING (false);
DROP POLICY IF EXISTS audit_logs_no_delete ON audit_logs;
CREATE POLICY audit_logs_no_delete ON audit_logs AS RESTRICTIVE FOR DELETE USING (false);

-- 2) Triggers also reject UPDATE/DELETE/TRUNCATE (TRUNCATE is not covered by RLS).
--    Note: this also blocks ON DELETE CASCADE from tenants; offboarding a tenant
--    requires a superuser-run, separately audited archival procedure.
CREATE OR REPLACE FUNCTION echoform_audit_logs_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_logs is append-only (% rejected)', TG_OP
    USING ERRCODE = 'insufficient_privilege';
END $$;

DROP TRIGGER IF EXISTS audit_logs_immutable_row ON audit_logs;
CREATE TRIGGER audit_logs_immutable_row
  BEFORE UPDATE OR DELETE ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION echoform_audit_logs_immutable();

DROP TRIGGER IF EXISTS audit_logs_immutable_truncate ON audit_logs;
CREATE TRIGGER audit_logs_immutable_truncate
  BEFORE TRUNCATE ON audit_logs
  FOR EACH STATEMENT EXECUTE FUNCTION echoform_audit_logs_immutable();

-- 3) Privilege layer for non-owner roles.
REVOKE UPDATE, DELETE, TRUNCATE ON audit_logs FROM PUBLIC;

-- ==================== RUNTIME INDEXES ====================

CREATE INDEX IF NOT EXISTS idx_media_assets_session ON media_assets (session_id, timestamp_ms, created_at);
CREATE INDEX IF NOT EXISTS idx_transcript_session ON transcript_segments (session_id, start_ms);
CREATE INDEX IF NOT EXISTS idx_markers_session ON step_markers (session_id, timestamp_ms);
CREATE INDEX IF NOT EXISTS idx_questions_session ON clarification_questions (session_id, round, order_index);
CREATE INDEX IF NOT EXISTS idx_agent_runs_agent ON agent_runs (agent_id, started_at);
CREATE INDEX IF NOT EXISTS idx_agent_runs_status ON agent_runs (status);
CREATE INDEX IF NOT EXISTS idx_runs_tenant_status ON agent_runs (tenant_id, status);
CREATE INDEX IF NOT EXISTS idx_audit_tenant_seq ON audit_logs (tenant_id, seq DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_timestamp ON audit_logs (timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_users_email ON users (email);
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_oidc_identity
  ON users (oidc_issuer, oidc_sub)
  WHERE oidc_issuer IS NOT NULL AND oidc_sub IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_knowledge_agent ON agent_knowledge_docs (agent_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_memories_agent ON agent_memories (agent_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_chat_agent_created ON agent_chat_messages (agent_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_worker_jobs_queue ON desktop_worker_jobs (tenant_id, status, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_worker_jobs_status ON desktop_worker_jobs (status, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_worker_jobs_run ON desktop_worker_jobs (run_id);
CREATE INDEX IF NOT EXISTS idx_webhook_nonces_expiry ON webhook_nonces (expires_at);
CREATE INDEX IF NOT EXISTS idx_worker_tokens_created ON worker_tokens (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_retention_runs_ran_at ON retention_runs (ran_at DESC);
CREATE INDEX IF NOT EXISTS idx_retention_runs_seq ON retention_runs (seq DESC);

-- =============================================================================
-- Application role (run once as a privileged user; adjust the password source).
-- The app should NOT connect as the table owner or a superuser in production.
-- =============================================================================
-- CREATE ROLE echoform_app LOGIN PASSWORD :'echoform_app_password' NOBYPASSRLS;
-- GRANT USAGE ON SCHEMA public TO echoform_app;
-- GRANT SELECT ON tenants TO echoform_app;
-- GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO echoform_app;
-- REVOKE UPDATE, DELETE, TRUNCATE ON audit_logs FROM echoform_app;
-- GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO echoform_app;
