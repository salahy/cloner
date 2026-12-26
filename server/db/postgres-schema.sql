-- =============================================================================
-- Echoform Control Plane — Multi-Node PostgreSQL 17 Schema with Row-Level Security
--
-- STATUS: DESIGN REFERENCE ONLY — NOT WIRED INTO THE SERVER.
--   The running server persists exclusively to SQLite (server/src/db/database.ts,
--   node:sqlite). There is no PostgreSQL driver or migration runner in the codebase.
--   This file documents the target multi-tenant layout for a future HA migration.
--   Known divergences to resolve before adoption:
--     * Application IDs are prefixed TEXT (e.g. `ses_<hex>`, `agt_<hex>`), not UUID.
--       Either switch the PK/FK columns below to TEXT or add an ID mapping layer.
--     * SQLite stores timestamps as ISO-8601 TEXT and JSON as TEXT; here they are
--       TIMESTAMPTZ / JSONB.
--     * Demo-only mock bank tables (sandbox_mails, sandbox_wires, sandbox_recon,
--       sandbox_compliance) are intentionally NOT part of the production schema.
--     * Columns added to SQLite after this file was written (e.g. worker job lease
--       columns, webhook replay nonces) must be ported when the migration happens.
--
-- Idempotent: safe to re-run (IF NOT EXISTS / DROP POLICY IF EXISTS / OR REPLACE).
--
-- Expected session variables per transaction:
--   SET LOCAL app.tenant_id = '<tenant-uuid>';
--   SET LOCAL app.actor_role = 'maker' | 'checker' | 'admin' | 'auditor';
--
-- Connect the application as a NON-OWNER role (see "Application role" at the end).
-- FORCE ROW LEVEL SECURITY makes policies bind the table owner too, but superusers
-- and roles with BYPASSRLS always bypass RLS.
-- =============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS tenants (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('maker', 'checker', 'admin', 'auditor')),
  title TEXT NOT NULL DEFAULT '',
  department TEXT NOT NULL DEFAULT '',
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_login_at TIMESTAMPTZ,
  UNIQUE (tenant_id, email)
);

CREATE TABLE IF NOT EXISTS sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  platform TEXT NOT NULL CHECK (platform IN ('desktop', 'mobile', 'web', 'cross-platform')),
  stage TEXT NOT NULL CHECK (stage IN ('capture', 'understand', 'interview', 'agent')),
  status TEXT NOT NULL,
  duration_ms BIGINT NOT NULL DEFAULT 0,
  recorded_by TEXT,
  handoff_json JSONB,
  agent_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS media_assets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  session_id UUID NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  object_key TEXT NOT NULL,
  original_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes BIGINT NOT NULL,
  duration_ms BIGINT,
  timestamp_ms BIGINT,
  label TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS step_markers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  session_id UUID NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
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

CREATE TABLE IF NOT EXISTS agents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  session_id UUID REFERENCES sessions(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  codename TEXT NOT NULL,
  archetype TEXT NOT NULL DEFAULT 'workflow_ops',
  tagline TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL CHECK (status IN ('draft', 'active', 'paused')),
  environment TEXT NOT NULL CHECK (environment IN ('draft', 'staging', 'production')) DEFAULT 'draft',
  created_by TEXT,
  approved_by TEXT,
  spec_json JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, codename)
);

CREATE TABLE IF NOT EXISTS agent_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  agent_id UUID NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  initiated_by TEXT,
  initiated_role TEXT,
  mode TEXT NOT NULL CHECK (mode IN ('dry_run', 'live')),
  status TEXT NOT NULL CHECK (status IN ('running', 'awaiting_approval', 'completed', 'failed', 'cancelled')),
  inputs_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  steps_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  summary TEXT,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS connectors (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  vendor TEXT NOT NULL,
  category TEXT NOT NULL,
  capabilities_json JSONB NOT NULL,
  risk_tier TEXT NOT NULL CHECK (risk_tier IN ('READ_ONLY', 'REVERSIBLE_WRITE', 'HIGH_RISK_APPROVAL')),
  auth_type TEXT NOT NULL,
  endpoint_url TEXT NOT NULL,
  vault_secret_path TEXT NOT NULL,
  allowed_domains_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  rate_limit_per_hour INTEGER NOT NULL DEFAULT 120,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  status TEXT NOT NULL DEFAULT 'disconnected',
  secret_encrypted TEXT,
  config_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, slug)
);

CREATE TABLE IF NOT EXISTS agent_knowledge_docs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  agent_id UUID NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  source_type TEXT NOT NULL,
  content TEXT NOT NULL,
  chunk_count INTEGER NOT NULL DEFAULT 1,
  size_bytes BIGINT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS agent_memories (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  agent_id UUID NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  kind TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, agent_id, key)
);

CREATE TABLE IF NOT EXISTS governance_policies (
  id TEXT NOT NULL,
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  category TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  enforcement TEXT NOT NULL,
  threshold_amount NUMERIC(18, 2),
  allowed_domains_json JSONB,
  require_four_eyes BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);

CREATE TABLE IF NOT EXISTS audit_logs (
  seq BIGSERIAL PRIMARY KEY,
  id UUID NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  timestamp TIMESTAMPTZ NOT NULL DEFAULT now(),
  actor_id TEXT NOT NULL,
  actor_name TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  app_source TEXT NOT NULL,
  action TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  summary TEXT NOT NULL,
  outcome TEXT NOT NULL,
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  prev_hash TEXT NOT NULL,
  entry_hash TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS desktop_worker_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  agent_id UUID NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  run_id UUID NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
  step_id TEXT NOT NULL,
  platform TEXT NOT NULL,
  target_app TEXT NOT NULL,
  action_script TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'claimed', 'completed', 'failed')),
  worker_id TEXT,
  output TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ
);

-- -----------------------------------------------------------------------------
-- Tables mirrored from the SQLite runtime schema (server/src/db/database.ts)
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS transcript_segments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  session_id UUID NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  start_ms BIGINT NOT NULL,
  end_ms BIGINT NOT NULL,
  text TEXT NOT NULL,
  speaker TEXT NOT NULL DEFAULT 'user',
  source TEXT NOT NULL DEFAULT 'manual'
);

CREATE TABLE IF NOT EXISTS workflow_analyses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  session_id UUID NOT NULL UNIQUE REFERENCES sessions(id) ON DELETE CASCADE,
  summary TEXT NOT NULL,
  goal_statement TEXT NOT NULL,
  detected_platform TEXT NOT NULL,
  provider_used TEXT NOT NULL,
  steps_json JSONB NOT NULL,
  detected_apps_json JSONB NOT NULL,
  detected_variables_json JSONB NOT NULL,
  ambiguities_json JSONB NOT NULL,
  estimated_time_saved_minutes INTEGER NOT NULL DEFAULT 15,
  automation_feasibility TEXT NOT NULL DEFAULT 'high',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS clarification_questions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  session_id UUID NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  round INTEGER NOT NULL DEFAULT 1,
  order_index INTEGER NOT NULL DEFAULT 0,
  category TEXT NOT NULL,
  question TEXT NOT NULL,
  why_asking TEXT NOT NULL,
  suggested_options_json JSONB NOT NULL,
  required BOOLEAN NOT NULL DEFAULT TRUE,
  answer TEXT,
  answer_audio_url TEXT,
  answered_at TIMESTAMPTZ
);

-- Per-tenant singleton (SQLite uses a single row with id = 1).
-- Provider/SMTP secrets must be stored AES-256-GCM encrypted (enc:v1:...).
CREATE TABLE IF NOT EXISTS settings (
  tenant_id UUID PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  active_provider TEXT NOT NULL DEFAULT 'local',
  privacy_mode TEXT NOT NULL DEFAULT 'local_only'
    CHECK (privacy_mode IN ('local_only', 'redacted_cloud', 'standard_cloud')),
  gemini_api_key_encrypted TEXT,
  openai_api_key_encrypted TEXT,
  anthropic_api_key_encrypted TEXT,
  gemini_model TEXT NOT NULL DEFAULT 'gemini-2.5-flash',
  openai_model TEXT NOT NULL DEFAULT 'gpt-4o',
  anthropic_model TEXT NOT NULL DEFAULT 'claude-sonnet-4-5',
  capture_keyframe_interval_sec INTEGER NOT NULL DEFAULT 4,
  speech_language TEXT NOT NULL DEFAULT 'en-US',
  smtp_host TEXT,
  smtp_port INTEGER,
  smtp_user TEXT,
  smtp_pass_encrypted TEXT,
  smtp_from TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Per-tenant singleton security/governance configuration.
CREATE TABLE IF NOT EXISTS security_governance (
  tenant_id UUID PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  config_json JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS agent_chat_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  agent_id UUID NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  citations_json JSONB,
  triggered_run_id UUID REFERENCES agent_runs(id) ON DELETE SET NULL,
  memory_updates_json JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS agent_webhooks (
  agent_id UUID PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  secret_encrypted TEXT,
  secret_preview TEXT,
  last_triggered_at TIMESTAMPTZ,
  trigger_count INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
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
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'users', 'sessions', 'media_assets', 'step_markers', 'agents', 'agent_runs',
    'connectors', 'agent_knowledge_docs', 'agent_memories', 'governance_policies',
    'audit_logs', 'desktop_worker_jobs', 'transcript_segments', 'workflow_analyses',
    'clarification_questions', 'settings', 'security_governance',
    'agent_chat_messages', 'agent_webhooks'
  ]
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', tbl || '_tenant_isolation', tbl);
    EXECUTE format(
      'CREATE POLICY %I ON %I AS PERMISSIVE FOR ALL '
      'USING (tenant_id = current_setting(''app.tenant_id'', true)::uuid) '
      'WITH CHECK (tenant_id = current_setting(''app.tenant_id'', true)::uuid)',
      tbl || '_tenant_isolation', tbl
    );
  END LOOP;
END $$;

-- Remove the legacy (ineffective) permissive admin-write policies from older versions.
DROP POLICY IF EXISTS connectors_admin_write ON connectors;
DROP POLICY IF EXISTS policies_admin_write ON governance_policies;

-- Admin-only mutations on tenant configuration tables (reads stay tenant-scoped).
-- Separate INSERT/UPDATE/DELETE policies so SELECT is not restricted.
DO $$
DECLARE
  tbl TEXT;
  admin_expr CONSTANT TEXT := 'current_setting(''app.actor_role'', true) = ''admin''';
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

CREATE INDEX IF NOT EXISTS idx_audit_tenant_seq ON audit_logs (tenant_id, seq DESC);
CREATE INDEX IF NOT EXISTS idx_runs_tenant_status ON agent_runs (tenant_id, status);
CREATE INDEX IF NOT EXISTS idx_worker_jobs_queue ON desktop_worker_jobs (tenant_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_worker_jobs_run ON desktop_worker_jobs (run_id);
CREATE INDEX IF NOT EXISTS idx_transcript_session ON transcript_segments (session_id, start_ms);
CREATE INDEX IF NOT EXISTS idx_questions_session ON clarification_questions (session_id, round, order_index);
CREATE INDEX IF NOT EXISTS idx_chat_agent_created ON agent_chat_messages (agent_id, created_at);

-- =============================================================================
-- Application role (run once as a privileged user; adjust the password source).
-- The app must NOT connect as the table owner or a superuser.
-- =============================================================================
-- CREATE ROLE echoform_app LOGIN PASSWORD :'echoform_app_password' NOBYPASSRLS;
-- GRANT USAGE ON SCHEMA public TO echoform_app;
-- GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO echoform_app;
-- REVOKE UPDATE, DELETE, TRUNCATE ON audit_logs FROM echoform_app;
-- GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO echoform_app;
