import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type {
  AgentRun,
  AgentSpec,
  AuditVerificationResult,
  DesktopWorkerJob,
  ProductionReadinessReport,
  RecordingSession,
  RetentionRunSummary,
  WorkerTokenSummary,
} from '@cloner/shared';
import { createApp } from '../app.js';
import { ClonerDatabase } from '../db/database.js';
import { translatePlaceholders } from '../db/sqlExecutor.js';
import { appendAudit, verifyAuditChain } from '../services/auditService.js';
import {
  startScheduler,
  stopScheduler,
  verifyRetentionArchiveFile,
} from '../services/triggerEngine.js';

const { Client } = pg;

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL?.trim() || '';

function extractCookiePair(res: Response): string {
  const raw = res.headers.get('set-cookie') ?? '';
  return raw.split(';')[0] ?? '';
}

function buildAppRoleUrl(superuserUrl: string, roleUser: string, rolePass: string): string {
  const parsed = new URL(superuserUrl);
  parsed.username = roleUser;
  parsed.password = rolePass;
  return parsed.toString();
}

describe('PostgreSQL Placeholder Translation Unit Tests (always runs)', () => {
  it('translates ? placeholders to $1, $2, ... outside single-quoted SQL literals and comments', () => {
    expect(
      translatePlaceholders(
        "SELECT * FROM users WHERE email = ? AND note = 'is this? a literal?' AND active = ?"
      )
    ).toBe(
      "SELECT * FROM users WHERE email = $1 AND note = 'is this? a literal?' AND active = $2"
    );

    expect(
      translatePlaceholders(
        "UPDATE sessions SET title = 'don''t touch ?' WHERE id = ? -- trailing ? comment\n AND status = ?"
      )
    ).toBe(
      "UPDATE sessions SET title = 'don''t touch ?' WHERE id = $1 -- trailing ? comment\n AND status = $2"
    );

    expect(
      translatePlaceholders('SELECT /* block ? comment */ id FROM agents WHERE id = ?')
    ).toBe('SELECT /* block ? comment */ id FROM agents WHERE id = $1');
  });
});

describe.skipIf(!TEST_DATABASE_URL)('PostgreSQL 17 HA Live Runtime E2E Suite', () => {
  let prevAuthMode: string | undefined;
  let prevMasterKey: string | undefined;
  let prevBootEmail: string | undefined;
  let prevBootPass: string | undefined;
  let prevDatabaseUrl: string | undefined;
  let prevArchiveDir: string | undefined;
  let prevRunsDays: string | undefined;
  let prevJobsDays: string | undefined;
  let prevAuditDays: string | undefined;

  let tempUploadsDir = '';
  let tempArchiveDir = '';

  beforeAll(() => {
    prevAuthMode = process.env.ECHOFORM_AUTH_MODE;
    prevMasterKey = process.env.ECHOFORM_MASTER_KEY;
    prevBootEmail = process.env.ECHOFORM_BOOTSTRAP_ADMIN_EMAIL;
    prevBootPass = process.env.ECHOFORM_BOOTSTRAP_ADMIN_PASSWORD;
    prevDatabaseUrl = process.env.DATABASE_URL;
    prevArchiveDir = process.env.ECHOFORM_ARCHIVE_DIR;
    prevRunsDays = process.env.ECHOFORM_RETENTION_RUNS_DAYS;
    prevJobsDays = process.env.ECHOFORM_RETENTION_JOBS_DAYS;
    prevAuditDays = process.env.ECHOFORM_RETENTION_AUDIT_ARCHIVE_DAYS;

    tempUploadsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'echoform-pg-uploads-'));
    tempArchiveDir = fs.mkdtempSync(path.join(os.tmpdir(), 'echoform-pg-archives-'));

    process.env.ECHOFORM_AUTH_MODE = 'enforced';
    process.env.ECHOFORM_MASTER_KEY = 'b'.repeat(64);
    process.env.ECHOFORM_BOOTSTRAP_ADMIN_EMAIL = 'pg.admin@meridianbank.internal';
    process.env.ECHOFORM_BOOTSTRAP_ADMIN_PASSWORD = 'PgBootstrap#2026!';
    process.env.ECHOFORM_ARCHIVE_DIR = tempArchiveDir;
    process.env.ECHOFORM_RETENTION_RUNS_DAYS = '90';
    process.env.ECHOFORM_RETENTION_JOBS_DAYS = '30';
    process.env.ECHOFORM_RETENTION_AUDIT_ARCHIVE_DAYS = '90';
  });

  afterAll(() => {
    stopScheduler();
    const restore = (key: string, prev: string | undefined) => {
      if (prev === undefined) delete process.env[key];
      else process.env[key] = prev;
    };
    restore('ECHOFORM_AUTH_MODE', prevAuthMode);
    restore('ECHOFORM_MASTER_KEY', prevMasterKey);
    restore('ECHOFORM_BOOTSTRAP_ADMIN_EMAIL', prevBootEmail);
    restore('ECHOFORM_BOOTSTRAP_ADMIN_PASSWORD', prevBootPass);
    restore('DATABASE_URL', prevDatabaseUrl);
    restore('ECHOFORM_ARCHIVE_DIR', prevArchiveDir);
    restore('ECHOFORM_RETENTION_RUNS_DAYS', prevRunsDays);
    restore('ECHOFORM_RETENTION_JOBS_DAYS', prevJobsDays);
    restore('ECHOFORM_RETENTION_AUDIT_ARCHIVE_DAYS', prevAuditDays);

    if (tempUploadsDir) fs.rmSync(tempUploadsDir, { recursive: true, force: true });
    if (tempArchiveDir) fs.rmSync(tempArchiveDir, { recursive: true, force: true });
  });

  it('applies postgres-schema.sql idempotently, enforces RLS + audit immutability on non-owner echoform_app role, and runs full Echoform E2E + restart persistence', async () => {
    // 1. Clean schema & test idempotent schema application (2 consecutive opens)
    const adminClient = new Client({ connectionString: TEST_DATABASE_URL });
    await adminClient.connect();
    try {
      await adminClient.query('DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;');
    } finally {
      await adminClient.end();
    }

    const firstOpen = await ClonerDatabase.open({
      databaseUrl: TEST_DATABASE_URL,
      uploadsDir: tempUploadsDir,
    });
    expect(firstOpen.dialect).toBe('postgres');
    expect(await firstOpen.ping()).toBe(true);
    await firstOpen.close();

    // Second open MUST re-apply schema idempotently without error
    const secondOpen = await ClonerDatabase.open({
      databaseUrl: TEST_DATABASE_URL,
      uploadsDir: tempUploadsDir,
    });
    expect(secondOpen.dialect).toBe('postgres');
    await secondOpen.close();

    // 2. Provision least-privilege non-owner `echoform_app` role (NOBYPASSRLS)
    const appRolePass = 'echoform_app_rls_test_pw';
    const grantClient = new Client({ connectionString: TEST_DATABASE_URL });
    await grantClient.connect();
    try {
      await grantClient.query(`
        DO $$
        BEGIN
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'echoform_app') THEN
            CREATE ROLE echoform_app LOGIN PASSWORD '${appRolePass}' NOBYPASSRLS;
          ELSE
            ALTER ROLE echoform_app WITH LOGIN PASSWORD '${appRolePass}' NOBYPASSRLS;
          END IF;
        END $$;
      `);
      await grantClient.query('GRANT USAGE ON SCHEMA public TO echoform_app');
      await grantClient.query('GRANT SELECT ON tenants TO echoform_app');
      await grantClient.query(
        'GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO echoform_app'
      );
      await grantClient.query('REVOKE UPDATE, DELETE, TRUNCATE ON audit_logs FROM echoform_app');
      await grantClient.query(
        'GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO echoform_app'
      );
    } finally {
      await grantClient.end();
    }

    const appRoleUrl = buildAppRoleUrl(TEST_DATABASE_URL, 'echoform_app', appRolePass);

    // 3. Boot full Echoform server using least-privilege non-owner `echoform_app` over PostgreSQL 17!
    process.env.DATABASE_URL = appRoleUrl;
    const created = await createApp({
      databaseUrl: appRoleUrl,
      uploadsDir: tempUploadsDir,
    });
    expect(created.db.dialect).toBe('postgres');

    let server: Server | undefined;
    startScheduler(created.db, 60_000);

    let createdSessionId = '';
    let createdAgentId = '';
    let completedRunId = '';

    try {
      // 3a. Verify PostgreSQL RLS blocks non-admin writes on `connectors` & `governance_policies`
      await expect(
        created.db.transaction(
          async (tx) => {
            await tx.execute(
              `INSERT INTO connectors (
                id, slug, name, vendor, category, description,
                capabilities_json, risk_tier, auth_type, endpoint_url, vault_secret_path,
                allowed_domains_json, rate_limit_per_hour, enabled, status, config_json,
                created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              [
                'conn_rls_blocked',
                'rls-blocked-slug',
                'Blocked Maker Connector',
                'Rogue',
                'email',
                'Should be blocked by RLS',
                '["email.read"]',
                'READ_ONLY',
                'local_sandbox',
                'sandbox://blocked',
                '',
                '[]',
                60,
                1,
                'connected',
                '{}',
                new Date().toISOString(),
                new Date().toISOString(),
              ]
            );
          },
          { actorRole: 'maker' }
        )
      ).rejects.toThrow(/row-level security/i);

      // For UPDATE under PostgreSQL RLS USING(), non-admin roles match 0 rows (zero mutation);
      // for INSERT WITH CHECK(), PostgreSQL rejects with 42501 row-level security error.
      const auditorUpdate = await created.db.transaction(
        async (tx) =>
          tx.execute(
            `UPDATE governance_policies SET enabled = 0 WHERE id = 'pol_maker_checker_wire'`
          ),
        { actorRole: 'auditor' }
      );
      expect(auditorUpdate.changes).toBe(0);
      expect((await created.db.getPolicy('pol_maker_checker_wire'))?.enabled).toBe(true);

      await expect(
        created.db.transaction(
          async (tx) => {
            await tx.execute(
              `INSERT INTO governance_policies (
                id, name, description, category, enabled, enforcement, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
              [
                'pol_rls_blocked',
                'Blocked Auditor Policy',
                'Must fail RLS WITH CHECK',
                'egress',
                1,
                'block',
                new Date().toISOString(),
              ]
            );
          },
          { actorRole: 'auditor' }
        )
      ).rejects.toThrow(/row-level security/i);

      // 3b. Verify PostgreSQL append-only audit_logs immutability trigger + privileges reject UPDATE/DELETE/TRUNCATE
      await expect(
        created.db.sql.execute("UPDATE audit_logs SET summary = 'tampered' WHERE seq = 1")
      ).rejects.toThrow();
      await expect(
        created.db.sql.execute('DELETE FROM audit_logs WHERE seq = 1')
      ).rejects.toThrow();
      await expect(created.db.sql.execute('TRUNCATE audit_logs')).rejects.toThrow();

      // 3c. Verify transaction rollback atomicity on PostgreSQL
      const txSession = await created.db.createSession({
        title: 'PG Tx Rollback Session',
        platform: 'desktop',
      });
      await created.db.replaceTranscriptSegments(txSession.id, [
        { startMs: 0, endMs: 1000, text: 'PG committed segment' },
      ]);
      await expect(
        created.db.transaction(async () => {
          await created.db.replaceTranscriptSegments(txSession.id, [
            { startMs: 0, endMs: 1000, text: 'PG rolled-back segment' },
          ]);
          throw new Error('pg-tx-rollback');
        })
      ).rejects.toThrow('pg-tx-rollback');
      expect((await created.db.listTranscriptSegments(txSession.id))[0]?.text).toBe(
        'PG committed segment'
      );

      // 4. Start HTTP server and verify /api/ready reports databaseDialect: 'postgres'
      await new Promise<void>((resolve) => {
        server = created.app.listen(0, '127.0.0.1', () => resolve());
      });
      const baseUrl = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;

      const readyRes = await fetch(`${baseUrl}/api/ready`);
      expect(readyRes.status).toBe(200);
      const readyJson = (await readyRes.json()) as {
        ok: boolean;
        db: string;
        databaseDialect: string;
      };
      expect(readyJson.ok).toBe(true);
      expect(readyJson.db).toBe('connected');
      expect(readyJson.databaseDialect).toBe('postgres');

      // 5. Bootstrap Admin login -> mandatory password rotation
      const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'pg.admin@meridianbank.internal',
          password: 'PgBootstrap#2026!',
        }),
      });
      expect(loginRes.status).toBe(200);
      let adminCookie = extractCookiePair(loginRes);

      const rotateRes = await fetch(`${baseUrl}/api/auth/change-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          currentPassword: 'PgBootstrap#2026!',
          newPassword: 'PgRotatedAdmin#2026!',
        }),
      });
      expect(rotateRes.status).toBe(200);
      adminCookie = extractCookiePair(rotateRes) || adminCookie;

      // Provision independent Checker for Four-Eyes promotion & approval
      const checkerCreate = await fetch(`${baseUrl}/api/admin/users`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          email: 'pg.checker@meridianbank.internal',
          name: 'PG Checker',
          password: 'PgCheckerPass#2026!',
          role: 'checker',
          mustChangePassword: false,
        }),
      });
      expect(checkerCreate.status).toBe(201);
      const checkerCookie = extractCookiePair(
        await fetch(`${baseUrl}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email: 'pg.checker@meridianbank.internal',
            password: 'PgCheckerPass#2026!',
          }),
        })
      );

      // Verify 100% production readiness report with database_ha === 'pass'
      const readinessRes = await fetch(`${baseUrl}/api/admin/readiness`, {
        headers: { Cookie: adminCookie },
      });
      expect(readinessRes.status).toBe(200);
      const readiness = (await readinessRes.json()) as ProductionReadinessReport;
      expect(readiness.scorePercent).toBe(100);
      const dbHaCheck = readiness.checks.find((c) => c.id === 'database_ha');
      expect(dbHaCheck?.status).toBe('pass');
      expect(dbHaCheck?.detail).toContain('PostgreSQL 17 HA');

      // 6. Create recording session -> create universal agent -> promote (Four-Eyes) -> LIVE run
      const sesRes = await fetch(`${baseUrl}/api/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          title: 'PG HA Treasury Wire Ops Session',
          description: 'End-to-end PostgreSQL 17 HA verification',
          platform: 'desktop',
        }),
      });
      expect(sesRes.status).toBe(201);
      const ses = (await sesRes.json()) as RecordingSession;
      createdSessionId = ses.id;

      const agentRes = await fetch(`${baseUrl}/api/agents/create-universal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          archetype: 'mcp_specialist',
          name: 'PG HA Swift Specialist',
        }),
      });
      expect(agentRes.status).toBe(201);
      const agent = (await agentRes.json()) as AgentSpec;
      createdAgentId = agent.id;

      // Self-promotion blocked by Four-Eyes; independent Checker succeeds
      const selfPromo = await fetch(`${baseUrl}/api/agents/${agent.id}/promote`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ targetEnvironment: 'production' }),
      });
      expect(selfPromo.status).toBe(403);

      const checkerPromo = await fetch(`${baseUrl}/api/agents/${agent.id}/promote`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: checkerCookie },
        body: JSON.stringify({ targetEnvironment: 'production' }),
      });
      expect(checkerPromo.status).toBe(200);

      // Execute LIVE run on PostgreSQL
      const runRes = await fetch(`${baseUrl}/api/agents/${agent.id}/runs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ mode: 'live', inputs: { reference_id: 'WR-88412' } }),
      });
      expect(runRes.status).toBe(201);
      const run = (await runRes.json()) as AgentRun;
      expect(run.status).toBe('completed');
      completedRunId = run.id;

      // 7. Dedicated Worker API Token -> atomic claim -> 409 conflict -> heartbeat -> complete
      const tokenIssueRes = await fetch(`${baseUrl}/api/admin/worker-tokens`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          name: 'PG HA VDI Worker Pool',
          workerIdPrefix: 'pg-vdi-',
          expiresInDays: 7,
        }),
      });
      expect(tokenIssueRes.status).toBe(201);
      const { token: workerToken, plaintextToken } = (await tokenIssueRes.json()) as {
        token: WorkerTokenSummary;
        plaintextToken: string;
      };
      expect(workerToken.tokenPrefix).toBe(plaintextToken.slice(0, 12));

      const wJob = await created.db.createWorkerJob({
        agentId: agent.id,
        runId: run.id,
        stepId: 'step_pg_1',
        platform: 'desktop',
        targetApp: 'CoreBank.exe',
        actionScript: '# pg worker job',
      });

      const claim1 = await fetch(`${baseUrl}/api/worker/jobs/${wJob.id}/claim`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${plaintextToken}`,
        },
        body: JSON.stringify({ workerId: 'pg-vdi-01', leaseMs: 30_000 }),
      });
      expect(claim1.status).toBe(200);

      // Competing worker gets atomic HTTP 409 conflict
      const claimConflict = await fetch(`${baseUrl}/api/worker/jobs/${wJob.id}/claim`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${plaintextToken}`,
        },
        body: JSON.stringify({ workerId: 'pg-vdi-02', leaseMs: 30_000 }),
      });
      expect(claimConflict.status).toBe(409);

      const hbRes = await fetch(`${baseUrl}/api/worker/jobs/${wJob.id}/heartbeat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${plaintextToken}`,
        },
        body: JSON.stringify({ workerId: 'pg-vdi-01', leaseMs: 30_000 }),
      });
      expect(hbRes.status).toBe(200);

      const completeRes = await fetch(`${baseUrl}/api/worker/jobs/${wJob.id}/result`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${plaintextToken}`,
        },
        body: JSON.stringify({
          workerId: 'pg-vdi-01',
          status: 'completed',
          output: 'PG HA worker execution succeeded',
        }),
      });
      expect(completeRes.status).toBe(200);
      const completedJob = (await completeRes.json()) as DesktopWorkerJob;
      expect(completedJob.status).toBe('completed');

      // 8. Verify HMAC-SHA256 hash-chained audit ledger on PostgreSQL (including concurrent appends!)
      await Promise.all([
        appendAudit(created.db, {
          actorId: 'usr_concurrent_1',
          actorName: 'Node A',
          actorRole: 'admin',
          appSource: 'runtime',
          action: 'ha.concurrent_audit_a',
          resourceType: 'security',
          resourceId: 'node_a',
          summary: 'Concurrent HA node A audit entry',
          outcome: 'success',
        }),
        appendAudit(created.db, {
          actorId: 'usr_concurrent_2',
          actorName: 'Node B',
          actorRole: 'admin',
          appSource: 'runtime',
          action: 'ha.concurrent_audit_b',
          resourceType: 'security',
          resourceId: 'node_b',
          summary: 'Concurrent HA node B audit entry',
          outcome: 'success',
        }),
      ]);

      const verifyRes = await fetch(`${baseUrl}/api/admin/audit/verify`, {
        headers: { Cookie: adminCookie },
      });
      expect(verifyRes.status).toBe(200);
      const auditVerify = (await verifyRes.json()) as AuditVerificationResult;
      expect(auditVerify.valid).toBe(true);
      expect(auditVerify.checkedEntries).toBeGreaterThanOrEqual(6);

      // 9. Data Retention & HMAC-Signed Cold Archive on PostgreSQL
      const agedIso = new Date(Date.now() - 120 * 86_400_000).toISOString();
      await created.db.saveAgentRun({
        id: 'run_pg_aged_1',
        agentId: agent.id,
        mode: 'dry_run',
        status: 'completed',
        inputs: {},
        steps: [],
        summary: 'Aged PG run for retention archive',
        startedAt: agedIso,
        finishedAt: agedIso,
      });

      const retentionRes = await fetch(`${baseUrl}/api/admin/retention/run`, {
        method: 'POST',
        headers: { Cookie: adminCookie },
      });
      expect(retentionRes.status).toBe(200);
      const retentionSummary = (await retentionRes.json()) as RetentionRunSummary;
      expect(retentionSummary.archivedRuns).toBe(1);
      expect(retentionSummary.prunedRuns).toBe(1);
      expect(retentionSummary.archivePath).toBeTruthy();
      expect(verifyRetentionArchiveFile(retentionSummary.archivePath!).valid).toBe(true);
      expect(await created.db.getAgentRun('run_pg_aged_1')).toBeNull();
      expect(await created.db.getAgentRun(completedRunId)).not.toBeNull();
    } finally {
      stopScheduler();
      if (server) {
        await new Promise<void>((resolve) => server!.close(() => resolve()));
      }
      await created.db.close();
    }

    // 10. Close & Reopen Persistence Verification on PostgreSQL
    const reopened = await ClonerDatabase.open({
      databaseUrl: appRoleUrl,
      uploadsDir: tempUploadsDir,
    });
    try {
      expect(reopened.dialect).toBe('postgres');
      expect((await reopened.getSession(createdSessionId))?.title).toBe(
        'PG HA Treasury Wire Ops Session'
      );
      expect((await reopened.getAgent(createdAgentId))?.environment).toBe('production');
      expect((await reopened.getAgentRun(completedRunId))?.status).toBe('completed');
      expect((await verifyAuditChain(reopened)).valid).toBe(true);
    } finally {
      await reopened.close();
    }
  }, 30_000);
});
