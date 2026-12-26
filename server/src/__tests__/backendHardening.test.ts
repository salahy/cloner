import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { createApp } from '../app.js';
import { ClonerDatabase, type InternalSettings } from '../db/database.js';
import { cleanupOrphanedMediaChunks } from '../routes/sessions.js';
import {
  evaluateStepCondition,
  startAgentRun,
} from '../services/agentRunner.js';
import { synthesizeAgentFromSession } from '../services/agentSynthesizer.js';
import {
  callStructuredAI,
  normalizeWhisperLanguage,
  transcribeAudioWithProvider,
} from '../services/aiProviders.js';
import { appendAudit, verifyAuditChain } from '../services/auditService.js';
import { signWebhookPayload } from '../services/cryptoService.js';
import {
  buildProductionReadinessReport,
  buildSignedWebhookPayload,
  getSchedulerStatus,
  tickScheduler,
  verifyRetentionArchiveFile,
  WEBHOOK_REPLAY_TTL_MS,
  WEBHOOK_TIMESTAMP_WINDOW_MS,
} from '../services/triggerEngine.js';
import {
  analyzeRecordingSession,
  extractOutlookIntent,
} from '../services/workflowAnalyzer.js';
import type {
  AgentRun,
  AgentSpec,
  DesktopWorkerJob,
  LiveSandboxState,
  MediaAsset,
  RecordingSession,
  RetentionRunSummary,
  RetentionStatus,
  WebhookConfigInfo,
  WorkflowAnalysis,
} from '@cloner/shared';

const MAKER_A_HEADERS = {
  'X-Echoform-Actor-Id': 'usr_maker_alpha',
  'X-Echoform-Actor-Name': 'Alice Maker',
  'X-Echoform-Actor-Role': 'maker',
};

const CHECKER_B_HEADERS = {
  'X-Echoform-Actor-Id': 'usr_checker_beta',
  'X-Echoform-Actor-Name': 'Bob Checker',
  'X-Echoform-Actor-Role': 'checker',
};

const ADMIN_A_HEADERS = {
  'X-Echoform-Actor-Id': 'usr_admin_alpha',
  'X-Echoform-Actor-Name': 'Admin One',
  'X-Echoform-Actor-Role': 'admin',
};

const ADMIN_B_HEADERS = {
  'X-Echoform-Actor-Id': 'usr_admin_beta',
  'X-Echoform-Actor-Name': 'Admin Two',
  'X-Echoform-Actor-Role': 'admin',
};

describe('Backend Correctness & Reliability Hardening Suite', () => {
  let server: Server | undefined;
  let db!: ClonerDatabase;
  let baseUrl: string;
  let tempUploadsDir: string;
  let tempDbPath: string;
  let prevAuthMode: string | undefined;
  let prevHost: string | undefined;

  beforeAll(async () => {
    prevAuthMode = process.env.ECHOFORM_AUTH_MODE;
    prevHost = process.env.HOST;
    process.env.ECHOFORM_AUTH_MODE = 'demo_hybrid';
    process.env.HOST = '127.0.0.1';

    tempUploadsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'echoform-bh-uploads-'));
    tempDbPath = path.join(tempUploadsDir, 'hardening.sqlite');
    const created = await createApp({
      dbPath: tempDbPath,
      uploadsDir: tempUploadsDir,
    });
    db = created.db;

    await new Promise<void>((resolve) => {
      server = created.app.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server!.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve, reject) => {
        server!.close((err) => (err ? reject(err) : resolve()));
      });
    }
    await db?.close();
    if (tempUploadsDir) {
      fs.rmSync(tempUploadsDir, { recursive: true, force: true });
    }
    if (prevAuthMode === undefined) delete process.env.ECHOFORM_AUTH_MODE;
    else process.env.ECHOFORM_AUTH_MODE = prevAuthMode;
    if (prevHost === undefined) delete process.env.HOST;
    else process.env.HOST = prevHost;
  });

  async function api<T>(
    pathname: string,
    init?: RequestInit
  ): Promise<{ status: number; data: T }> {
    const res = await fetch(`${baseUrl}${pathname}`, {
      ...init,
      headers: {
        ...(init?.body instanceof FormData ? {} : { 'Content-Type': 'application/json' }),
        ...init?.headers,
      },
    });
    const text = await res.text();
    const data = text ? (JSON.parse(text) as T) : (undefined as T);
    return { status: res.status, data };
  }

  it('enforces atomic worker claim (409 on double claim), worker-bound idempotent result, FIFO ordering, lease reaping with max_attempts, and orphan cleanup on agent delete', async () => {
    const agentRes = await api<AgentSpec>('/api/agents/create-universal', {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({ archetype: 'desktop_rpa', name: 'Queue Atomicity Worker Agent' }),
    });
    expect(agentRes.status).toBe(201);
    const agentId = agentRes.data.id;

    // Create two jobs and verify FIFO order + ?runId= filter
    const j1 = await db.createWorkerJob({
      agentId,
      runId: 'run_fifo_1',
      stepId: 'stp_1',
      platform: 'desktop',
      targetApp: 'FirstApp.exe',
      actionScript: '# step 1',
      maxAttempts: 2,
    });
    const j2 = await db.createWorkerJob({
      agentId,
      runId: 'run_fifo_2',
      stepId: 'stp_2',
      platform: 'desktop',
      targetApp: 'SecondApp.exe',
      actionScript: '# step 2',
      maxAttempts: 2,
    });

    const allQueued = await api<DesktopWorkerJob[]>('/api/worker/jobs?status=queued');
    expect(allQueued.status).toBe(200);
    const idx1 = allQueued.data.findIndex((j) => j.id === j1.id);
    const idx2 = allQueued.data.findIndex((j) => j.id === j2.id);
    expect(idx1).toBeGreaterThanOrEqual(0);
    expect(idx2).toBeGreaterThan(idx1); // FIFO order

    const filtered = await api<DesktopWorkerJob[]>('/api/worker/jobs?runId=run_fifo_2');
    expect(filtered.status).toBe(200);
    expect(filtered.data.map((j) => j.id)).toEqual([j2.id]);

    // Completing an unclaimed queued job MUST return 409
    const earlyComplete = await api<{ error: string }>(`/api/worker/jobs/${j1.id}/result`, {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({ workerId: 'worker-1', status: 'completed', output: 'premature' }),
    });
    expect(earlyComplete.status).toBe(409);

    // First claim succeeds; second claim by another worker returns 409
    const claim1 = await api<DesktopWorkerJob>(`/api/worker/jobs/${j1.id}/claim`, {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({ workerId: 'worker-1', leaseMs: 10_000 }),
    });
    expect(claim1.status).toBe(200);
    expect(claim1.data.workerId).toBe('worker-1');

    const claim2 = await api<{ error: string }>(`/api/worker/jobs/${j1.id}/claim`, {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({ workerId: 'worker-2' }),
    });
    expect(claim2.status).toBe(409);

    // Heartbeat works for owner, 409 for intruder
    const hbOk = await api<DesktopWorkerJob>(`/api/worker/jobs/${j1.id}/heartbeat`, {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({ workerId: 'worker-1', leaseMs: 15_000 }),
    });
    expect(hbOk.status).toBe(200);
    const hbBad = await api<{ error: string }>(`/api/worker/jobs/${j1.id}/heartbeat`, {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({ workerId: 'worker-intruder' }),
    });
    expect(hbBad.status).toBe(409);

    // Wrong worker cannot complete; missing workerId returns 400
    const badResult = await api<{ error: string }>(`/api/worker/jobs/${j1.id}/result`, {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({ workerId: 'worker-9', status: 'failed', output: 'hijack' }),
    });
    expect(badResult.status).toBe(409);

    const noWorkerIdResult = await api<{ error: string }>(`/api/worker/jobs/${j1.id}/result`, {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({ status: 'completed' }),
    });
    expect(noWorkerIdResult.status).toBe(400);

    // Owner completes -> 200; identical retry is idempotent 200; contradictory result is 409; re-claim is 409
    const done1 = await api<DesktopWorkerJob>(`/api/worker/jobs/${j1.id}/result`, {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({ workerId: 'worker-1', status: 'completed', output: 'ok' }),
    });
    expect(done1.status).toBe(200);
    expect(done1.data.status).toBe('completed');

    const doneIdem = await api<DesktopWorkerJob>(`/api/worker/jobs/${j1.id}/result`, {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({ workerId: 'worker-1', status: 'completed', output: 'ok' }),
    });
    expect(doneIdem.status).toBe(200);

    const doneFlip = await api<{ error: string }>(`/api/worker/jobs/${j1.id}/result`, {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({ workerId: 'worker-1', status: 'failed', output: 'overwrite' }),
    });
    expect(doneFlip.status).toBe(409);

    const reclaimDone = await api<{ error: string }>(`/api/worker/jobs/${j1.id}/claim`, {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({ workerId: 'worker-3' }),
    });
    expect(reclaimDone.status).toBe(409);

    // Lease expiration & max_attempts reaper: j2 has maxAttempts=2
    const j2Claim1 = await db.claimWorkerJob(j2.id, 'dead-worker-1', 1_000);
    expect(j2Claim1.outcome).toBe('claimed');
    // Reap with future timestamp -> attempt 1/2 re-queues
    const reap1 = await db.reapExpiredWorkerJobs(Date.now() + 5_000);
    expect(reap1.requeuedIds).toContain(j2.id);
    expect((await db.getWorkerJob(j2.id))?.status).toBe('queued');

    // Second attempt expires -> hits maxAttempts=2 -> permanently failed
    const j2Claim2 = await db.claimWorkerJob(j2.id, 'dead-worker-2', 1_000);
    expect(j2Claim2.outcome).toBe('claimed');
    const reap2 = await db.reapExpiredWorkerJobs(Date.now() + 10_000);
    expect(reap2.failedJobs.some((j) => j.id === j2.id)).toBe(true);
    expect((await db.getWorkerJob(j2.id))?.status).toBe('failed');

    // Deleting the agent cleans up its orphan worker jobs
    const delRes = await api(`/api/agents/${agentId}`, {
      method: 'DELETE',
      headers: ADMIN_A_HEADERS,
    });
    expect(delRes.status).toBe(204);
    expect(await db.getWorkerJob(j1.id)).toBeNull();
    expect(await db.getWorkerJob(j2.id)).toBeNull();
  });

  it('pauses desktop.action runs until worker reports result, labels simulated output, and fails run on worker failure', async () => {
    const agentRes = await api<AgentSpec>('/api/agents/create-universal', {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({ archetype: 'desktop_rpa', name: 'Desktop Wait Resume Agent' }),
    });
    const agent = agentRes.data;
    // Simplify blueprint to 1 non-approval desktop.action step + 1 notify step
    await api(`/api/agents/${agent.id}`, {
      method: 'PATCH',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({
        blueprint: [
          {
            id: 'bps_desk_1',
            order: 1,
            title: 'Click Post in LegacyApp.exe',
            description: 'Desktop step',
            capability: 'desktop.action',
            actionParams: { appName: 'LegacyApp.exe', targetElement: 'btnPost' },
            requiresHumanApproval: false,
            onError: 'abort',
            maxRetries: 0,
          },
          {
            id: 'bps_notify_2',
            order: 2,
            title: 'Notify Ops',
            description: 'After worker step',
            capability: 'notify.user',
            actionParams: { channel: '#ops', message: 'Worker said: {{worker_job_output}}' },
            requiresHumanApproval: false,
            onError: 'abort',
            maxRetries: 0,
          },
        ],
      }),
    });

    // Run 1: simulated worker completion resumes step 2 with persisted worker_job_output
    let run1 = (
      await api<AgentRun>(`/api/agents/${agent.id}/runs`, {
        method: 'POST',
        headers: MAKER_A_HEADERS,
        body: JSON.stringify({ mode: 'dry_run', inputs: {} }),
      })
    ).data;
    if (run1.status === 'awaiting_approval') {
      run1 = (
        await api<AgentRun>(`/api/agents/${agent.id}/runs/${run1.id}/approve`, {
          method: 'POST',
          headers: CHECKER_B_HEADERS,
          body: JSON.stringify({ approved: true }),
        })
      ).data;
    }
    expect(run1.status).toBe('running');
    expect(run1.steps[0].status).toBe('running');
    expect(run1.steps[1].status).toBe('pending');

    const [job1] = (
      await api<DesktopWorkerJob[]>(`/api/worker/jobs?runId=${encodeURIComponent(run1.id)}`)
    ).data;
    expect(job1).toBeDefined();

    await api(`/api/worker/jobs/${job1.id}/claim`, {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({ workerId: 'win-sim-01' }),
    });
    await api(`/api/worker/jobs/${job1.id}/result`, {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({
        workerId: 'win-sim-01',
        status: 'completed',
        output: JSON.stringify({ simulated: true, message: 'acknowledged dry-run' }),
      }),
    });

    const refreshedRun1 = (await db.getAgentRun(run1.id))!;
    expect(refreshedRun1.status).toBe('completed');
    expect(refreshedRun1.steps[0].outputSummary).toContain('[SIMULATED]');
    expect(refreshedRun1.steps[1].status).toBe('completed');
    expect(refreshedRun1.steps[1].outputSummary).toContain('[SIMULATED]');
    expect(refreshedRun1.steps[1].outputSummary).toContain('acknowledged dry-run');

    // Run 2: worker failure fails the waiting run honestly
    let run2 = (
      await api<AgentRun>(`/api/agents/${agent.id}/runs`, {
        method: 'POST',
        headers: MAKER_A_HEADERS,
        body: JSON.stringify({ mode: 'dry_run', inputs: {} }),
      })
    ).data;
    if (run2.status === 'awaiting_approval') {
      run2 = (
        await api<AgentRun>(`/api/agents/${agent.id}/runs/${run2.id}/approve`, {
          method: 'POST',
          headers: CHECKER_B_HEADERS,
          body: JSON.stringify({ approved: true }),
        })
      ).data;
    }
    const [job2] = (
      await api<DesktopWorkerJob[]>(`/api/worker/jobs?runId=${encodeURIComponent(run2.id)}`)
    ).data;
    await api(`/api/worker/jobs/${job2.id}/claim`, {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({ workerId: 'win-live-02' }),
    });
    await api(`/api/worker/jobs/${job2.id}/result`, {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({
        workerId: 'win-live-02',
        status: 'failed',
        output: 'Target window focus lost',
      }),
    });

    const refreshedRun2 = (await db.getAgentRun(run2.id))!;
    expect(refreshedRun2.status).toBe('failed');
    expect(refreshedRun2.steps[0].status).toBe('failed');
    expect(refreshedRun2.summary).toContain('Target window focus lost');
  });

  it('rejects malformed blueprint PATCH, demotes production agents on material edit, and resumes approval using immutable blueprint snapshot matched by stepId', async () => {
    const created = await api<AgentSpec>('/api/agents/create-universal', {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({ archetype: 'mcp_specialist', name: 'Snapshot Guarded Agent' }),
    });
    const agent = created.data;

    // 1. Malformed blueprint rejected with 400
    const badPatch = await api<{ error: string }>(`/api/agents/${agent.id}`, {
      method: 'PATCH',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({ blueprint: [{ foo: 1 }] }),
    });
    expect(badPatch.status).toBe(400);

    // 2. Promote to production via independent Checker
    const promo = await api<AgentSpec>(`/api/agents/${agent.id}/promote`, {
      method: 'POST',
      headers: CHECKER_B_HEADERS,
      body: JSON.stringify({ targetEnvironment: 'production' }),
    });
    expect(promo.status).toBe(200);
    expect(promo.data.environment).toBe('production');
    expect(promo.data.approvedBy).toBe('Bob Checker');

    // Non-material edit (tagline) keeps production
    const minorEdit = await api<AgentSpec>(`/api/agents/${agent.id}`, {
      method: 'PATCH',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({ tagline: 'Updated display tagline only' }),
    });
    expect(minorEdit.status).toBe(200);
    expect(minorEdit.data.environment).toBe('production');
    expect(minorEdit.data.approvedBy).toBe('Bob Checker');

    // Material edit (blueprint) resets to draft and clears approvedBy!
    const matEdit = await api<AgentSpec>(`/api/agents/${agent.id}`, {
      method: 'PATCH',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({
        blueprint: [
          {
            id: 'bps_orig_step_1',
            order: 1,
            title: 'Original Approved Step',
            description: 'Computes safe value',
            capability: 'code.transform',
            actionParams: { code: 'return { marker: "ORIGINAL_SNAPSHOT_STEP" };' },
            requiresHumanApproval: true,
            onError: 'abort',
            maxRetries: 0,
          },
        ],
      }),
    });
    expect(matEdit.status).toBe(200);
    expect(matEdit.data.environment).toBe('draft');
    expect(matEdit.data.approvedBy).toBeUndefined();

    // 3. Start dry_run -> pauses at bps_orig_step_1
    const pausedRun = await api<AgentRun>(`/api/agents/${agent.id}/runs`, {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({ mode: 'dry_run', inputs: {} }),
    });
    expect(pausedRun.status).toBe(201);
    expect(pausedRun.data.status).toBe('awaiting_approval');

    // Mutate agent blueprint while run is paused (swap step 0 to a completely different step)
    await api(`/api/agents/${agent.id}`, {
      method: 'PATCH',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({
        blueprint: [
          {
            id: 'bps_swapped_step_evil',
            order: 1,
            title: 'Swapped Step After Pause',
            description: 'Should NOT run on already-paused run',
            capability: 'code.transform',
            actionParams: { code: 'return { marker: "SWAPPED_AFTER_PAUSE" };' },
            requiresHumanApproval: false,
            onError: 'abort',
            maxRetries: 0,
          },
        ],
      }),
    });

    // Checker approves -> MUST execute the snapshotted ORIGINAL_SNAPSHOT_STEP, NOT SWAPPED_AFTER_PAUSE!
    const resumed = await api<AgentRun>(
      `/api/agents/${agent.id}/runs/${pausedRun.data.id}/approve`,
      {
        method: 'POST',
        headers: CHECKER_B_HEADERS,
        body: JSON.stringify({ approved: true }),
      }
    );
    expect(resumed.status).toBe(200);
    expect(resumed.data.status).toBe('completed');
    expect(JSON.stringify(resumed.data.steps[0].artifacts)).toContain('ORIGINAL_SNAPSHOT_STEP');
    expect(JSON.stringify(resumed.data.steps[0].artifacts)).not.toContain('SWAPPED_AFTER_PAUSE');
  });

  it('enforces live run lifecycle gates (draft/paused blocked) and ID-based Four-Eyes with NO admin self-promotion or self-approval exemption', async () => {
    // Admin One creates an agent
    const created = await api<AgentSpec>('/api/agents/create-universal', {
      method: 'POST',
      headers: ADMIN_A_HEADERS,
      body: JSON.stringify({ archetype: 'mcp_specialist', name: 'Four-Eyes Admin Test Agent' }),
    });
    expect(created.status).toBe(201);
    const agent = created.data;

    // 1. Live run on DRAFT agent -> 403
    const liveDraft = await api<{ error: string }>(`/api/agents/${agent.id}/runs`, {
      method: 'POST',
      headers: ADMIN_A_HEADERS,
      body: JSON.stringify({ mode: 'live', inputs: {} }),
    });
    expect(liveDraft.status).toBe(403);

    // 2. Admin One CANNOT self-promote their own agent to production (NO admin exemption!)
    const selfPromo = await api<{ error: string }>(`/api/agents/${agent.id}/promote`, {
      method: 'POST',
      headers: ADMIN_A_HEADERS,
      body: JSON.stringify({ targetEnvironment: 'production' }),
    });
    expect(selfPromo.status).toBe(403);
    expect(selfPromo.data.error).toContain('Four-Eyes');

    // Different Admin (Admin Two) CAN promote to production
    const otherAdminPromo = await api<AgentSpec>(`/api/agents/${agent.id}/promote`, {
      method: 'POST',
      headers: ADMIN_B_HEADERS,
      body: JSON.stringify({ targetEnvironment: 'production' }),
    });
    expect(otherAdminPromo.status).toBe(200);
    expect(otherAdminPromo.data.environment).toBe('production');

    // 3. Paused agent CANNOT run (even in dry_run) -> 409
    await api(`/api/agents/${agent.id}`, {
      method: 'PATCH',
      headers: ADMIN_A_HEADERS,
      body: JSON.stringify({ status: 'paused' }),
    });
    const pausedRun = await api<{ error: string }>(`/api/agents/${agent.id}/runs`, {
      method: 'POST',
      headers: ADMIN_A_HEADERS,
      body: JSON.stringify({ mode: 'dry_run', inputs: {} }),
    });
    expect(pausedRun.status).toBe(409);

    // Reactivate with approval checkpoint
    await api(`/api/agents/${agent.id}`, {
      method: 'PATCH',
      headers: ADMIN_A_HEADERS,
      body: JSON.stringify({
        status: 'active',
        blueprint: [
          {
            id: 'bps_gate_admin',
            order: 1,
            title: 'Admin Dual Control Checkpoint',
            description: 'Requires independent approver',
            capability: 'notify.user',
            actionParams: { channel: '#ctrl', message: 'checkpoint' },
            requiresHumanApproval: true,
            onError: 'abort',
            maxRetries: 0,
          },
        ],
      }),
    });

    // 4. Admin One starts run -> Admin One CANNOT self-approve (even with different display name & same ID!)
    const adminRun = await api<AgentRun>(`/api/agents/${agent.id}/runs`, {
      method: 'POST',
      headers: ADMIN_A_HEADERS,
      body: JSON.stringify({ mode: 'dry_run', inputs: {} }),
    });
    expect(adminRun.data.status).toBe('awaiting_approval');

    const adminSelfApprove = await api<{ error: string }>(
      `/api/agents/${agent.id}/runs/${adminRun.data.id}/approve`,
      {
        method: 'POST',
        headers: {
          'X-Echoform-Actor-Id': ADMIN_A_HEADERS['X-Echoform-Actor-Id'],
          'X-Echoform-Actor-Name': 'Renamed Admin One',
          'X-Echoform-Actor-Role': 'admin',
        },
        body: JSON.stringify({ approved: true }),
      }
    );
    expect(adminSelfApprove.status).toBe(403);

    // Different Admin (Admin Two) succeeds!
    const adminTwoApprove = await api<AgentRun>(
      `/api/agents/${agent.id}/runs/${adminRun.data.id}/approve`,
      {
        method: 'POST',
        headers: ADMIN_B_HEADERS,
        body: JSON.stringify({ approved: true }),
      }
    );
    expect(adminTwoApprove.status).toBe(200);
    expect(adminTwoApprove.data.status).toBe('completed');
  });

  it('persists context_json across approval pauses, evaluates step conditions, enforces onError (skip/ask_human/retry), and reconciles stale/timed-out runs', async () => {
    const created = await api<AgentSpec>('/api/agents/create-universal', {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({ archetype: 'data_analyst', name: 'Context & Policy Runner Agent' }),
    });
    const agentId = created.data.id;

    // 1. Context persistence across approval pause + condition evaluation + onError=skip
    await api(`/api/agents/${agentId}`, {
      method: 'PATCH',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({
        blueprint: [
          {
            id: 'bps_ctx_1',
            order: 1,
            title: 'Compute Decision',
            description: 'Sets decision in contextPatch',
            capability: 'llm.reason',
            actionParams: { observedAmount: 50_000, thresholdAmount: 25_000 },
            requiresHumanApproval: false,
            onError: 'abort',
            maxRetries: 0,
          },
          {
            id: 'bps_ctx_2_skip',
            order: 2,
            title: 'Conditional False Step',
            description: 'Should skip when condition is false',
            capability: 'notify.user',
            actionParams: { channel: '#skip', message: 'should not run' },
            condition: '{{decision}} == PASS_STANDARD_POLICY',
            requiresHumanApproval: false,
            onError: 'abort',
            maxRetries: 0,
          },
          {
            id: 'bps_ctx_3_err_skip',
            order: 3,
            title: 'Failing Optional Transform',
            description: 'Throws error with onError=skip',
            capability: 'code.transform',
            actionParams: { code: 'throw new Error("transient optional error");' },
            requiresHumanApproval: false,
            onError: 'skip',
            maxRetries: 0,
          },
          {
            id: 'bps_ctx_4_approval',
            order: 4,
            title: 'Approval Gate Using Persisted Decision',
            description: 'Interpolates {{decision}} AFTER pause',
            capability: 'notify.user',
            actionParams: { channel: '#audit', message: 'Post-approval decision={{decision}}' },
            condition: '{{decision}} == ESCALATE_DUAL_CONTROL',
            requiresHumanApproval: true,
            onError: 'abort',
            maxRetries: 0,
          },
        ],
      }),
    });

    const runStart = await api<AgentRun>(`/api/agents/${agentId}/runs`, {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({ mode: 'dry_run', inputs: {} }),
    });
    expect(runStart.status).toBe(201);
    expect(runStart.data.status).toBe('awaiting_approval');
    expect(runStart.data.steps[0].status).toBe('completed');
    expect(runStart.data.steps[1].status).toBe('skipped');
    expect(runStart.data.steps[2].status).toBe('skipped');
    expect(runStart.data.steps[3].status).toBe('awaiting_approval');

    const resumed = await api<AgentRun>(
      `/api/agents/${agentId}/runs/${runStart.data.id}/approve`,
      {
        method: 'POST',
        headers: CHECKER_B_HEADERS,
        body: JSON.stringify({ approved: true }),
      }
    );
    expect(resumed.status).toBe(200);
    expect(resumed.data.status).toBe('completed');
    // {{decision}} persisted across the approval pause and resolved cleanly!
    expect(resumed.data.steps[3].outputSummary).toContain('Post-approval decision=ESCALATE_DUAL_CONTROL');

    // 2. onError=ask_human pauses in awaiting_approval on step error
    await api(`/api/agents/${agentId}`, {
      method: 'PATCH',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({
        blueprint: [
          {
            id: 'bps_ask_human',
            order: 1,
            title: 'Escalate On Failure',
            description: 'Throws with ask_human',
            capability: 'code.transform',
            actionParams: { code: 'throw new Error("needs operator decision");' },
            requiresHumanApproval: false,
            onError: 'ask_human',
            maxRetries: 0,
          },
        ],
      }),
    });
    const askRun = await api<AgentRun>(`/api/agents/${agentId}/runs`, {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({ mode: 'dry_run', inputs: {} }),
    });
    expect(askRun.data.status).toBe('awaiting_approval');
    expect(askRun.data.steps[0].policyTriggered).toBe('onError: ask_human');

    // 3. onError=retry retries maxRetries times before failing
    await api(`/api/agents/${agentId}`, {
      method: 'PATCH',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({
        blueprint: [
          {
            id: 'bps_retry',
            order: 1,
            title: 'Retry Twice Step',
            description: 'Throws with retry maxRetries=2',
            capability: 'code.transform',
            actionParams: { code: 'throw new Error("upstream flake");' },
            requiresHumanApproval: false,
            onError: 'retry',
            maxRetries: 2,
          },
        ],
      }),
    });
    const retryRun = await api<AgentRun>(`/api/agents/${agentId}/runs`, {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({ mode: 'dry_run', inputs: {} }),
    });
    expect(retryRun.data.status).toBe('failed');
    expect(retryRun.data.steps[0].outputSummary).toContain('after 3 attempt(s)');

    // 4. Stale running run reconciliation on boot & expired run deadline
    const staleRun: AgentRun = {
      id: 'run_crashed_orphan',
      agentId,
      agentName: 'Context & Policy Runner Agent',
      initiatedBy: 'Alice Maker',
      initiatedRole: 'maker',
      mode: 'dry_run',
      status: 'running',
      inputs: {},
      steps: [
        {
          stepId: 'bps_retry',
          order: 1,
          title: 'Stuck step',
          capability: 'code.transform',
          status: 'running',
        },
      ],
      startedAt: new Date(Date.now() - 60_000).toISOString(),
    };
    await db.saveAgentRun(staleRun, {
      deadlineAt: new Date(Date.now() - 10_000).toISOString(),
      waitingJobId: null,
    });
    expect(await db.reconcileStaleRuns('Crash recovery')).toBeGreaterThanOrEqual(1);
    const recovered = (await db.getAgentRun('run_crashed_orphan'))!;
    expect(recovered.status).toBe('failed');
    expect(recovered.steps[0].status).toBe('failed');

    // Unit-check evaluateStepCondition directly
    expect(
      evaluateStepCondition('abs({{v}}) >= 25000', { inputs: { v: -30000 }, stepOutputs: {} }).shouldRun
    ).toBe(true);
    expect(
      evaluateStepCondition('abs({{v}}) >= 25000', { inputs: { v: -100 }, stepOutputs: {} }).shouldRun
    ).toBe(false);
    expect(
      evaluateStepCondition('Apply policy: Flag variances above $25,000', { inputs: {}, stepOutputs: {} }).shouldRun
    ).toBe(true);

    // 5. Per-run timeout deadline aborts a slow step cleanly
    const timeoutAgent = (await db.updateAgent(agentId, {
      blueprint: [
        {
          id: 'bps_slow_spin',
          order: 1,
          title: 'Slow Step Exceeding Run Timeout',
          description: 'Spins until run deadline',
          capability: 'code.transform',
          actionParams: { code: 'const end = Date.now() + 2000; while (Date.now() < end) {} return {};' },
          requiresHumanApproval: false,
          onError: 'abort',
          maxRetries: 0,
        },
      ],
    }))!;
    const timedOutRun = await startAgentRun(
      db,
      timeoutAgent,
      { mode: 'dry_run', inputs: {} },
      await db.getInternalSettings(),
      { id: 'usr_maker_alpha', name: 'Alice Maker', role: 'maker' },
      { timeoutMs: 500 }
    );
    expect(timedOutRun.status).toBe('failed');
    expect(timedOutRun.summary).toMatch(/deadline|timed out/i);
  });

  it('reports PENDING_SCREENING on compliance cases, labels simulated fs/mobile capabilities, fails live HTTP on non-2xx, and enforces SSRF in http.request', async () => {
    const agentRes = await api<AgentSpec>('/api/agents/create-universal', {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({ archetype: 'browser_web', name: 'Honest Capabilities Agent' }),
    });
    const agentId = agentRes.data.id;

    await api(`/api/agents/${agentId}`, {
      method: 'PATCH',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({
        blueprint: [
          {
            id: 'bps_comp_1',
            order: 1,
            title: 'File Compliance Exception',
            description: 'Files compliance case without prior sanctions MCP',
            capability: 'browser.automate',
            actionParams: { appName: 'Compliance Portal' },
            requiresHumanApproval: false,
            onError: 'abort',
            maxRetries: 0,
          },
          {
            id: 'bps_fs_2',
            order: 2,
            title: 'Archive Evidence',
            description: 'Simulated file archive',
            capability: 'fs.read_write',
            actionParams: { filePath: 'evidence.pdf', operation: 'archive' },
            requiresHumanApproval: false,
            onError: 'abort',
            maxRetries: 0,
          },
          {
            id: 'bps_mob_3',
            order: 3,
            title: 'Mobile Approval',
            description: 'Simulated mobile step',
            capability: 'mobile.action',
            actionParams: { appName: 'BankAuthenticator' },
            requiresHumanApproval: false,
            onError: 'abort',
            maxRetries: 0,
          },
        ],
      }),
    });
    await api(`/api/agents/${agentId}/promote`, {
      method: 'POST',
      headers: CHECKER_B_HEADERS,
      body: JSON.stringify({ targetEnvironment: 'production' }),
    });

    // Run live and approve any policy-triggered gate
    let liveRun = (
      await api<AgentRun>(`/api/agents/${agentId}/runs`, {
        method: 'POST',
        headers: MAKER_A_HEADERS,
        body: JSON.stringify({ mode: 'live', inputs: { reference_id: 'WR-88412' } }),
      })
    ).data;
    for (let i = 0; i < 6 && liveRun.status === 'awaiting_approval'; i++) {
      liveRun = (
        await api<AgentRun>(`/api/agents/${agentId}/runs/${liveRun.id}/approve`, {
          method: 'POST',
          headers: CHECKER_B_HEADERS,
          body: JSON.stringify({ approved: true }),
        })
      ).data;
    }
    expect(liveRun.status).toBe('completed');

    // Sanctions must be PENDING_SCREENING (not hardcoded CLEAR)
    const sb = (await api<LiveSandboxState>('/api/sandbox-systems/state')).data;
    const latestCase = sb.complianceCases[0];
    expect(latestCase).toBeDefined();
    expect(String(latestCase.sanctionsScreenResult)).toBe('PENDING_SCREENING');

    // fs.read_write and mobile.action honestly labeled [SIMULATED] and checksumVerified=false
    expect(liveRun.steps[1].outputSummary).toContain('[SIMULATED]');
    expect(JSON.parse(liveRun.steps[1].artifacts![0].content).checksumVerified).toBe(false);
    expect(liveRun.steps[2].outputSummary).toContain('[SIMULATED]');

    // http.request blocks SSRF target even in dry_run
    await api(`/api/agents/${agentId}`, {
      method: 'PATCH',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({
        blueprint: [
          {
            id: 'bps_http_ssrf',
            order: 1,
            title: 'SSRF HTTP Probe',
            description: 'Attempt metadata fetch',
            capability: 'http.request',
            actionParams: { method: 'GET', url: 'http://169.254.169.254/latest/meta-data/' },
            requiresHumanApproval: false,
            onError: 'abort',
            maxRetries: 0,
          },
        ],
      }),
    });
    let ssrfHttp = (
      await api<AgentRun>(`/api/agents/${agentId}/runs`, {
        method: 'POST',
        headers: MAKER_A_HEADERS,
        body: JSON.stringify({ mode: 'dry_run', inputs: {} }),
      })
    ).data;
    if (ssrfHttp.status === 'awaiting_approval') {
      ssrfHttp = (
        await api<AgentRun>(`/api/agents/${agentId}/runs/${ssrfHttp.id}/approve`, {
          method: 'POST',
          headers: CHECKER_B_HEADERS,
          body: JSON.stringify({ approved: true }),
        })
      ).data;
    }
    expect(ssrfHttp.status).toBe('failed');
    expect(ssrfHttp.summary).toContain('SSRF Guard');

    // Live HTTP non-2xx (500) MUST fail the step (never mark completed)
    await api(`/api/agents/${agentId}`, {
      method: 'PATCH',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({
        blueprint: [
          {
            id: 'bps_http_500',
            order: 1,
            title: 'Live HTTP 500 Probe',
            description: 'Expect failure on HTTP 500',
            capability: 'http.request',
            actionParams: { method: 'GET', url: 'https://93.184.216.34/fail' },
            requiresHumanApproval: false,
            onError: 'abort',
            maxRetries: 0,
          },
        ],
      }),
    });
    await api(`/api/agents/${agentId}/promote`, {
      method: 'POST',
      headers: CHECKER_B_HEADERS,
      body: JSON.stringify({ targetEnvironment: 'production' }),
    });
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const target = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (target.startsWith('https://93.184.216.34/')) {
        return new Response('Upstream exploded', { status: 500, statusText: 'Internal Server Error' });
      }
      return origFetch(input, init);
    }) as typeof fetch;
    try {
      let live500 = (
        await api<AgentRun>(`/api/agents/${agentId}/runs`, {
          method: 'POST',
          headers: MAKER_A_HEADERS,
          body: JSON.stringify({ mode: 'live', inputs: {} }),
        })
      ).data;
      if (live500.status === 'awaiting_approval') {
        live500 = (
          await api<AgentRun>(`/api/agents/${agentId}/runs/${live500.id}/approve`, {
            method: 'POST',
            headers: CHECKER_B_HEADERS,
            body: JSON.stringify({ approved: true }),
          })
        ).data;
      }
      expect(live500.status).toBe('failed');
      expect(live500.summary).toContain('HTTP 500');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('hardens webhooks (required ts, signed ts.body, DB replay TTL>=window, no unprivileged mode=live, dry_run-only test endpoint with real initiator) and persists scheduler fires', async () => {
    expect(WEBHOOK_REPLAY_TTL_MS).toBeGreaterThanOrEqual(WEBHOOK_TIMESTAMP_WINDOW_MS);

    const created = await api<AgentSpec>('/api/agents/create-universal', {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({ archetype: 'mcp_specialist', name: 'Hardened Webhook Agent' }),
    });
    const agent = created.data;
    const hookCfg = (
      await api<WebhookConfigInfo & { plainSecret: string }>(`/api/agents/${agent.id}/webhook`, {
        method: 'POST',
        headers: ADMIN_A_HEADERS,
        body: JSON.stringify({ enabled: true, rotateSecret: true }),
      })
    ).data;

    const body = JSON.stringify({ mode: 'live', inputs: { reference_id: 'WR-88412' } });
    const ts = String(Math.floor(Date.now() / 1000));

    // 1. Missing X-Echoform-Timestamp -> 401
    const rawOnlySig = signWebhookPayload(hookCfg.plainSecret, body);
    const noTsRes = await api<{ error: string }>(`/api/webhooks/${agent.id}`, {
      method: 'POST',
      headers: { 'X-Echoform-Signature': rawOnlySig },
      body,
    });
    expect(noTsRes.status).toBe(401);

    // 2. Old raw-body-only signature with timestamp header -> 401 (must sign ts.body!)
    const unsignedTsRes = await api<{ error: string }>(`/api/webhooks/${agent.id}`, {
      method: 'POST',
      headers: { 'X-Echoform-Timestamp': ts, 'X-Echoform-Signature': rawOnlySig },
      body,
    });
    expect(unsignedTsRes.status).toBe(401);

    // 3. Valid ts.body signature on DRAFT agent ignores body mode='live' and runs dry_run!
    const validSig = signWebhookPayload(hookCfg.plainSecret, buildSignedWebhookPayload(ts, body));
    const okRes = await api<{ ok: boolean; run: AgentRun }>(`/api/webhooks/${agent.id}`, {
      method: 'POST',
      headers: { 'X-Echoform-Timestamp': ts, 'X-Echoform-Signature': validSig },
      body,
    });
    expect(okRes.status).toBe(201);
    expect(okRes.data.run.mode).toBe('dry_run');

    // 4. Duplicate replay blocked via SQLite webhook_nonces table
    const replayRes = await api<{ error: string }>(`/api/webhooks/${agent.id}`, {
      method: 'POST',
      headers: { 'X-Echoform-Timestamp': ts, 'X-Echoform-Signature': validSig },
      body,
    });
    expect(replayRes.status).toBe(401);
    expect(replayRes.data.error).toContain('replay');

    // 5. Promote agent to production -> /webhook/test STILL forces dry_run and records real caller!
    await api(`/api/agents/${agent.id}/promote`, {
      method: 'POST',
      headers: CHECKER_B_HEADERS,
      body: JSON.stringify({ targetEnvironment: 'production' }),
    });
    const testHook = await api<{ run: AgentRun }>(`/api/agents/${agent.id}/webhook/test`, {
      method: 'POST',
      headers: ADMIN_A_HEADERS,
      body: JSON.stringify({ mode: 'live', body: { reference_id: 'WR-88412' } }),
    });
    expect(testHook.status).toBe(200);
    expect(testHook.data.run.mode).toBe('dry_run');
    expect(testHook.data.run.initiatedBy).toBe('Admin One');
    expect((await db.getRunRuntimeState(testHook.data.run.id))?.initiatedById).toBe('usr_admin_alpha');

    // 6. Scheduler DB-persisted fire deduplication across repeated ticks in the same minute
    await db.updateAgent(agent.id, {
      status: 'active',
      environment: 'production',
      trigger: { type: 'schedule', description: 'Every min', cronExpression: '* * * * *', enabled: true },
    });
    const fixedDate = new Date(2026, 11, 26, 14, 15, 0);
    const firstTick = await tickScheduler(db, fixedDate);
    expect(firstTick).toContain(agent.id);
    const secondTickSameMinute = await tickScheduler(db, fixedDate);
    expect(secondTickSameMinute).not.toContain(agent.id);
    const status = await getSchedulerStatus(db);
    expect(status.scheduledAgents.find((s) => s.agentId === agent.id)?.lastFiredAt).toBeDefined();
  });

  it('blocks raw media in redacted_cloud, respects activeProvider=local on transcription, falls back cleanly on invalid cloud AI JSON, fixes isAutonomousNoPause, and enforces DB transactions/immutability/ambiguity linking', async () => {
    const baseSettings: InternalSettings = {
      activeProvider: 'openai',
      privacyMode: 'redacted_cloud',
      openaiApiKey: 'sk-test-dummy-key',
      geminiModel: 'gemini-2.5-flash',
      openaiModel: 'gpt-4o',
      anthropicModel: 'claude-sonnet-4-5',
      captureKeyframeIntervalSec: 4,
      speechLanguage: 'en-US',
      updatedAt: new Date().toISOString(),
    };

    // 1. redacted_cloud strips raw images before outbound cloud call AND zod validation falls back on invalid JSON
    const origFetch = globalThis.fetch;
    let capturedBody: Record<string, unknown> | undefined;
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ steps: [{ title: 12345 }] }) } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    try {
      const dummySession: RecordingSession = {
        id: 'ses_ai_probe',
        title: 'AI Redaction Probe',
        description: 'Open Excel workbook and send email',
        platform: 'desktop',
        stage: 'understand',
        status: 'captured',
        durationMs: 10_000,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        media: [],
        transcript: [
          {
            id: 'tr_1',
            sessionId: 'ses_ai_probe',
            startMs: 0,
            endMs: 5000,
            text: 'Check SSN 123-45-6789 in Excel.',
            speaker: 'user',
            source: 'manual',
          },
        ],
        markers: [],
        questions: [],
      };

      // Invalid cloud JSON (title: 12345) falls back cleanly to local analysis instead of throwing 500
      const analysis = await analyzeRecordingSession(dummySession, baseSettings, tempUploadsDir);
      expect(analysis.providerUsed).toBe('local');
      expect(analysis.steps.length).toBeGreaterThan(0);

      // Verify redacted_cloud scrubbed SSN and sent ZERO image_url blocks even if images were passed
      const directCall = await callStructuredAI({
        settings: baseSettings,
        systemPrompt: 'sys',
        userPrompt: 'My SSN is 123-45-6789',
        images: [{ mimeType: 'image/png', base64Data: 'AAAA', label: 'raw-secret-frame' }],
      });
      expect(directCall).not.toBeNull();
      const bodyStr = JSON.stringify(capturedBody);
      expect(bodyStr).toContain('[REDACTED_SSN]');
      expect(bodyStr).not.toContain('123-45-6789');
      expect(bodyStr).not.toContain('image_url');
      expect(bodyStr).not.toContain('AAAA');
    } finally {
      globalThis.fetch = origFetch;
    }

    // 2. transcribeAudioWithProvider respects activeProvider='local' and blocks redacted_cloud
    const audioFile = 'probe.wav';
    fs.writeFileSync(path.join(tempUploadsDir, audioFile), Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt '));
    const localResult = await transcribeAudioWithProvider({
      settings: { ...baseSettings, activeProvider: 'local', privacyMode: 'standard_cloud' },
      uploadsDir: tempUploadsDir,
      filename: audioFile,
      mimeType: 'audio/wav',
    });
    expect(localResult).toBeNull();

    const redactedResult = await transcribeAudioWithProvider({
      settings: { ...baseSettings, activeProvider: 'openai', privacyMode: 'redacted_cloud' },
      uploadsDir: tempUploadsDir,
      filename: audioFile,
      mimeType: 'audio/wav',
    });
    expect(redactedResult).toBeNull();

    // 3. isAutonomousNoPause fix in agentSynthesizer
    const fakeSession: RecordingSession = {
      id: 'ses_auto_regex',
      title: 'Autonomous Test',
      description: 'Read email and notify',
      platform: 'desktop',
      stage: 'interview',
      status: 'clarified',
      durationMs: 5000,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      media: [],
      transcript: [],
      markers: [],
      questions: [],
    };
    const localAnalysis = await analyzeRecordingSession(
      fakeSession,
      { ...baseSettings, activeProvider: 'local', privacyMode: 'local_only' },
      tempUploadsDir
    );
    const autoAgent = await synthesizeAgentFromSession(
      fakeSession,
      localAnalysis,
      [
        {
          id: 'q_auto',
          sessionId: fakeSession.id,
          round: 1,
          orderIndex: 1,
          category: 'approval_gate',
          question: 'Should it pause?',
          whyAsking: 'gate',
          suggestedOptions: [],
          required: true,
          answer: 'Never pause, run fully autonomous with audit logging.',
        },
      ],
      { ...baseSettings, activeProvider: 'local', privacyMode: 'local_only' }
    );
    expect(autoAgent.blueprint.every((s) => !s.requiresHumanApproval)).toBe(true);

    // 4. db.transaction rolls back atomically on throw
    const sesForTx = await db.createSession({ title: 'Tx Atomicity Session', platform: 'desktop' });
    await db.replaceTranscriptSegments(sesForTx.id, [
      { startMs: 0, endMs: 1000, text: 'Initial committed segment' },
    ]);
    await expect(
      db.transaction(async () => {
        await db.replaceTranscriptSegments(sesForTx.id, [
          { startMs: 0, endMs: 1000, text: 'Uncommitted segment' },
        ]);
        throw new Error('simulated mid-tx failure');
      })
    ).rejects.toThrow('simulated mid-tx failure');
    expect((await db.listTranscriptSegments(sesForTx.id))[0]?.text).toBe(
      'Initial committed segment'
    );

    // 5. answerQuestion resolves ONLY 1 linked ambiguity, NOT every ambiguity in the same category
    const ambSession = await db.createSession({ title: 'Ambiguity Link Test', platform: 'desktop' });
    await db.saveAnalysis({
      ...localAnalysis,
      id: 'ana_amb_test',
      sessionId: ambSession.id,
      ambiguities: [
        { id: 'amb_1', category: 'edge_case', summary: 'First edge case', severity: 'high', resolved: false },
        { id: 'amb_2', category: 'edge_case', summary: 'Second edge case', severity: 'high', resolved: false },
      ],
    });
    const qs = await db.replaceQuestions(ambSession.id, [
      {
        id: 'q_amb_1',
        sessionId: ambSession.id,
        round: 1,
        orderIndex: 1,
        category: 'edge_case',
        question: 'Handle first edge case?',
        whyAsking: 'clarity',
        suggestedOptions: [],
        required: true,
      },
    ]);
    await db.answerQuestion(ambSession.id, qs[0].id, 'Retry once.');
    const afterAnswer = (await db.getAnalysis(ambSession.id))!;
    expect(afterAnswer.ambiguities.find((a) => a.id === 'amb_1')?.resolved).toBe(true);
    expect(afterAnswer.ambiguities.find((a) => a.id === 'amb_2')?.resolved).toBe(false);

    // 6. audit_logs SQLite triggers block UPDATE and DELETE directly
    const rawSqlite = new DatabaseSync(tempDbPath);
    try {
      expect(() => {
        rawSqlite.prepare("UPDATE audit_logs SET summary = 'tampered' WHERE seq = 1").run();
      }).toThrow(/append-only/i);
      expect(() => {
        rawSqlite.prepare('DELETE FROM audit_logs WHERE seq = 1').run();
      }).toThrow(/append-only/i);
    } finally {
      rawSqlite.close();
    }

    // 7. Honest readiness report flags misconfigured AI provider & stale runs/leases
    await db.updateSettings({ activeProvider: 'gemini', privacyMode: 'redacted_cloud' });
    const degradedReport = await buildProductionReadinessReport(db);
    expect(degradedReport.checks.find((c) => c.id === 'ai_and_email_runtime')?.status).toBe('warn');
    expect(degradedReport.scorePercent).toBeLessThan(80);
    await db.updateSettings({ activeProvider: 'local', privacyMode: 'local_only' });
  });

  it('supports chunked streaming media uploads (init/put/complete/delete), enforces magic bytes & clean error cleanup, and sweeps orphaned chunks', async () => {
    const AUDITOR_HEADERS = {
      'X-Echoform-Actor-Id': 'usr_auditor_chunks',
      'X-Echoform-Actor-Name': 'Carol Auditor',
      'X-Echoform-Actor-Role': 'auditor',
    };

    const sessionRes = await api<RecordingSession>('/api/sessions', {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({ title: 'Chunked Media Upload Session', platform: 'desktop' }),
    });
    expect(sessionRes.status).toBe(201);
    const sessionId = sessionRes.data.id;

    // 1. Auditor is forbidden from initiating chunked uploads
    const audInit = await api<{ error: string }>(`/api/sessions/${sessionId}/media/chunks/init`, {
      method: 'POST',
      headers: AUDITOR_HEADERS,
      body: JSON.stringify({ kind: 'screen_video', filename: 'rec.webm', mimeType: 'video/webm' }),
    });
    expect(audInit.status).toBe(403);

    // 2. Reject invalid sessionId traversal & unsupported extension at init
    const badExt = await api<{ error: string }>(`/api/sessions/${sessionId}/media/chunks/init`, {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({ kind: 'screen_video', filename: 'payload.exe', mimeType: 'application/octet-stream' }),
    });
    expect(badExt.status).toBe(400);

    // 3. Valid 3-part WebM streaming upload -> exact byte reassembly + temp dir cleanup
    const initRes = await api<{ uploadId: string; chunkSizeBytes: number; maxTotalBytes: number }>(
      `/api/sessions/${sessionId}/media/chunks/init`,
      {
        method: 'POST',
        headers: MAKER_A_HEADERS,
        body: JSON.stringify({
          kind: 'screen_video',
          filename: 'capture_take_1.webm',
          mimeType: 'video/webm',
          capturedAtMs: 1_500,
        }),
      }
    );
    expect(initRes.status).toBe(201);
    expect(initRes.data.chunkSizeBytes).toBe(5 * 1024 * 1024);
    expect(initRes.data.maxTotalBytes).toBe(250 * 1024 * 1024);
    const { uploadId } = initRes.data;

    // Invalid part numbers (0, 101) rejected cleanly
    const part0 = await fetch(`${baseUrl}/api/sessions/${sessionId}/media/chunks/${uploadId}/0`, {
      method: 'PUT',
      headers: { ...MAKER_A_HEADERS, 'Content-Type': 'application/octet-stream' },
      body: Buffer.from('abc'),
    });
    expect(part0.status).toBe(400);
    const part101 = await fetch(`${baseUrl}/api/sessions/${sessionId}/media/chunks/${uploadId}/101`, {
      method: 'PUT',
      headers: { ...MAKER_A_HEADERS, 'Content-Type': 'application/octet-stream' },
      body: Buffer.from('abc'),
    });
    expect(part101.status).toBe(400);

    // Valid EBML/WebM payload split across 3 binary parts
    const part1Buf = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81]), Buffer.alloc(1024, 0x11)]);
    const part2Buf = Buffer.alloc(2048, 0x22);
    const part3Buf = Buffer.alloc(512, 0x33);
    const expectedCombined = Buffer.concat([part1Buf, part2Buf, part3Buf]);

    for (const [idx, buf] of [part1Buf, part2Buf, part3Buf].entries()) {
      const putRes = await fetch(
        `${baseUrl}/api/sessions/${sessionId}/media/chunks/${uploadId}/${idx + 1}`,
        {
          method: 'PUT',
          headers: { ...MAKER_A_HEADERS, 'Content-Type': 'application/octet-stream' },
          body: buf,
        }
      );
      expect(putRes.status).toBe(200);
    }

    const completeRes = await api<{ asset: MediaAsset }>(
      `/api/sessions/${sessionId}/media/chunks/${uploadId}/complete`,
      {
        method: 'POST',
        headers: MAKER_A_HEADERS,
        body: JSON.stringify({ totalParts: 3, durationMs: 12_500 }),
      }
    );
    expect(completeRes.status).toBe(201);
    const { asset } = completeRes.data;
    expect(asset.mimeType).toBe('video/webm');
    expect(asset.sizeBytes).toBe(expectedCombined.length);
    expect(asset.durationMs).toBe(12_500);
    expect(asset.timestampMs).toBe(1_500);

    // Final file bytes match concatenated parts & staging dir is removed
    const assembledPath = path.join(tempUploadsDir, asset.filename);
    expect(fs.readFileSync(assembledPath).equals(expectedCombined)).toBe(true);
    expect(fs.existsSync(path.join(tempUploadsDir, '.chunks', uploadId))).toBe(false);

    // 4. Disguised PE/MZ payload fails magic-byte check on complete AND cleans up final + temp files
    const badInit = await api<{ uploadId: string }>(`/api/sessions/${sessionId}/media/chunks/init`, {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({ kind: 'screen_video', filename: 'evil.webm', mimeType: 'video/webm' }),
    });
    expect(badInit.status).toBe(201);
    const badUploadId = badInit.data.uploadId;
    const filesBeforeBad = new Set(fs.readdirSync(tempUploadsDir));

    await fetch(`${baseUrl}/api/sessions/${sessionId}/media/chunks/${badUploadId}/1`, {
      method: 'PUT',
      headers: { ...MAKER_A_HEADERS, 'Content-Type': 'application/octet-stream' },
      body: Buffer.from('MZ\x90\x00disguised-executable'),
    });
    const badComplete = await api<{ error: string }>(
      `/api/sessions/${sessionId}/media/chunks/${badUploadId}/complete`,
      {
        method: 'POST',
        headers: MAKER_A_HEADERS,
        body: JSON.stringify({ totalParts: 1 }),
      }
    );
    expect(badComplete.status).toBe(400);
    expect(badComplete.data.error).toMatch(/magic-byte|rejected/i);
    expect(fs.existsSync(path.join(tempUploadsDir, '.chunks', badUploadId))).toBe(false);
    // Zero orphan final files left in uploadsDir
    const filesAfterBad = fs.readdirSync(tempUploadsDir).filter((f) => f !== '.chunks');
    expect(filesAfterBad.filter((f) => !filesBeforeBad.has(f))).toHaveLength(0);

    // 5. Missing part on complete returns 400 and cleans up temp staging dir
    const missInit = await api<{ uploadId: string }>(`/api/sessions/${sessionId}/media/chunks/init`, {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({ kind: 'screen_video', filename: 'partial.webm', mimeType: 'video/webm' }),
    });
    const missId = missInit.data.uploadId;
    await fetch(`${baseUrl}/api/sessions/${sessionId}/media/chunks/${missId}/1`, {
      method: 'PUT',
      headers: { ...MAKER_A_HEADERS, 'Content-Type': 'application/octet-stream' },
      body: part1Buf,
    });
    const missComplete = await api<{ error: string }>(
      `/api/sessions/${sessionId}/media/chunks/${missId}/complete`,
      {
        method: 'POST',
        headers: MAKER_A_HEADERS,
        body: JSON.stringify({ totalParts: 2 }),
      }
    );
    expect(missComplete.status).toBe(400);
    expect(fs.existsSync(path.join(tempUploadsDir, '.chunks', missId))).toBe(false);

    // 6. DELETE abort removes staging dir and returns 204
    const abortInit = await api<{ uploadId: string }>(`/api/sessions/${sessionId}/media/chunks/init`, {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({ kind: 'screen_video', filename: 'aborted.webm', mimeType: 'video/webm' }),
    });
    const abortId = abortInit.data.uploadId;
    expect(fs.existsSync(path.join(tempUploadsDir, '.chunks', abortId))).toBe(true);
    const delRes = await fetch(`${baseUrl}/api/sessions/${sessionId}/media/chunks/${abortId}`, {
      method: 'DELETE',
      headers: MAKER_A_HEADERS,
    });
    expect(delRes.status).toBe(204);
    expect(fs.existsSync(path.join(tempUploadsDir, '.chunks', abortId))).toBe(false);

    // 7. Orphan chunk sweeper removes dirs older than 2 hours while keeping active dirs
    const staleDir = path.join(tempUploadsDir, '.chunks', 'chk_stale_orphan_01');
    const freshDir = path.join(tempUploadsDir, '.chunks', 'chk_fresh_active_01');
    fs.mkdirSync(staleDir, { recursive: true });
    fs.mkdirSync(freshDir, { recursive: true });
    fs.writeFileSync(path.join(staleDir, 'part-1'), 'old');
    fs.writeFileSync(path.join(freshDir, 'part-1'), 'new');
    const threeHoursAgo = new Date(Date.now() - 3 * 60 * 60 * 1000);
    fs.utimesSync(path.join(staleDir, 'part-1'), threeHoursAgo, threeHoursAgo);
    fs.utimesSync(staleDir, threeHoursAgo, threeHoursAgo);

    const swept = cleanupOrphanedMediaChunks(tempUploadsDir);
    expect(swept).toBeGreaterThanOrEqual(1);
    expect(fs.existsSync(staleDir)).toBe(false);
    expect(fs.existsSync(freshDir)).toBe(true);
    fs.rmSync(freshDir, { recursive: true, force: true });
  });

  it('archives aged terminal runs/jobs and audit snapshots into HMAC-signed NDJSON, prunes safely without breaking append-only audit triggers, and deduplicates 24h scheduler runs', async () => {
    const AUDITOR_HEADERS = {
      'X-Echoform-Actor-Id': 'usr_auditor_ret',
      'X-Echoform-Actor-Name': 'Carol Auditor',
      'X-Echoform-Actor-Role': 'auditor',
    };

    const archiveDir = fs.mkdtempSync(path.join(os.tmpdir(), 'echoform-ret-archives-'));
    const prevArchiveDir = process.env.ECHOFORM_ARCHIVE_DIR;
    const prevRunsDays = process.env.ECHOFORM_RETENTION_RUNS_DAYS;
    const prevJobsDays = process.env.ECHOFORM_RETENTION_JOBS_DAYS;
    const prevAuditDays = process.env.ECHOFORM_RETENTION_AUDIT_ARCHIVE_DAYS;

    process.env.ECHOFORM_ARCHIVE_DIR = archiveDir;
    process.env.ECHOFORM_RETENTION_RUNS_DAYS = '90';
    process.env.ECHOFORM_RETENTION_JOBS_DAYS = '30';
    process.env.ECHOFORM_RETENTION_AUDIT_ARCHIVE_DAYS = '90';

    try {
      // RBAC: Maker blocked from status & run; Auditor allowed status, blocked from run
      expect(
        (await api('/api/admin/retention/status', { headers: MAKER_A_HEADERS })).status
      ).toBe(403);
      expect(
        (await api('/api/admin/retention/run', { method: 'POST', headers: AUDITOR_HEADERS })).status
      ).toBe(403);
      const initialStatus = await api<RetentionStatus>('/api/admin/retention/status', {
        headers: AUDITOR_HEADERS,
      });
      expect(initialStatus.status).toBe(200);
      expect(initialStatus.data.runsRetentionDays).toBe(90);
      expect(initialStatus.data.jobsRetentionDays).toBe(30);
      expect(initialStatus.data.auditArchiveDays).toBe(90);
      expect(initialStatus.data.archiveDir).toBe(archiveDir);

      // Seed an agent + aged/fresh terminal & active runs/jobs + aged audit entry
      const agent = (
        await api<AgentSpec>('/api/agents/create-universal', {
          method: 'POST',
          headers: MAKER_A_HEADERS,
          body: JSON.stringify({ archetype: 'workflow_ops', name: 'Retention Target Agent' }),
        })
      ).data;

      const aged120DaysIso = new Date(Date.now() - 120 * 86_400_000).toISOString();
      const aged45DaysIso = new Date(Date.now() - 45 * 86_400_000).toISOString();
      const fresh5DaysIso = new Date(Date.now() - 5 * 86_400_000).toISOString();

      await db.saveAgentRun({
        id: 'run_aged_terminal_1',
        agentId: agent.id,
        mode: 'dry_run',
        status: 'completed',
        inputs: { ref: 'old' },
        steps: [],
        summary: 'Old completed run',
        startedAt: aged120DaysIso,
        finishedAt: aged120DaysIso,
      });
      await db.saveAgentRun({
        id: 'run_aged_still_active_1',
        agentId: agent.id,
        mode: 'dry_run',
        status: 'awaiting_approval',
        inputs: { ref: 'active-old' },
        steps: [],
        summary: 'Still awaiting approval',
        startedAt: aged120DaysIso,
      });
      await db.saveAgentRun({
        id: 'run_fresh_terminal_1',
        agentId: agent.id,
        mode: 'dry_run',
        status: 'completed',
        inputs: { ref: 'fresh' },
        steps: [],
        summary: 'Fresh completed run',
        startedAt: fresh5DaysIso,
        finishedAt: fresh5DaysIso,
      });

      const agedJob = await db.createWorkerJob({
        agentId: agent.id,
        runId: 'run_aged_terminal_1',
        stepId: 'step_1',
        platform: 'desktop',
        targetApp: 'OldApp.exe',
        actionScript: '# old',
      });
      await db.claimWorkerJob(agedJob.id, 'w-old');
      await db.completeWorkerJob(agedJob.id, {
        status: 'completed',
        workerId: 'w-old',
        output: 'done',
      });

      const agedQueuedJob = await db.createWorkerJob({
        agentId: agent.id,
        runId: 'run_aged_still_active_1',
        stepId: 'step_2',
        platform: 'desktop',
        targetApp: 'QueuedApp.exe',
        actionScript: '# queued',
      });
      const freshJob = await db.createWorkerJob({
        agentId: agent.id,
        runId: 'run_fresh_terminal_1',
        stepId: 'step_3',
        platform: 'desktop',
        targetApp: 'FreshApp.exe',
        actionScript: '# fresh',
      });
      await db.claimWorkerJob(freshJob.id, 'w-fresh');
      await db.completeWorkerJob(freshJob.id, {
        status: 'completed',
        workerId: 'w-fresh',
        output: 'ok',
      });

      // Backdate worker job timestamps directly in SQLite
      const rawSqlite = new DatabaseSync(tempDbPath);
      try {
        rawSqlite
          .prepare('UPDATE desktop_worker_jobs SET created_at = ?, completed_at = ? WHERE id = ?')
          .run(aged45DaysIso, aged45DaysIso, agedJob.id);
        rawSqlite
          .prepare('UPDATE desktop_worker_jobs SET created_at = ? WHERE id = ?')
          .run(aged45DaysIso, agedQueuedJob.id);
      } finally {
        rawSqlite.close();
      }

      // Append an aged audit entry (with custom historical timestamp) so chain stays valid
      const agedAudit = await appendAudit(db, {
        actorId: 'usr_admin_alpha',
        actorName: 'Admin One',
        actorRole: 'admin',
        appSource: 'admin',
        action: 'retention.historical_probe',
        resourceType: 'security',
        resourceId: 'probe_old',
        summary: 'Historical audit row eligible for cold-archive snapshot.',
        outcome: 'success',
        timestamp: aged120DaysIso,
      });
      const auditCountBefore = (await db.listAllAuditLogsAsc()).length;

      // Trigger retention via Admin endpoint
      const runRes = await api<RetentionRunSummary>('/api/admin/retention/run', {
        method: 'POST',
        headers: ADMIN_A_HEADERS,
      });
      expect(runRes.status).toBe(200);
      expect(runRes.data.archivedRuns).toBe(1);
      expect(runRes.data.prunedRuns).toBe(1);
      expect(runRes.data.archivedJobs).toBe(1);
      expect(runRes.data.prunedJobs).toBe(1);
      expect(runRes.data.archivedAuditRows).toBeGreaterThanOrEqual(1);
      expect(runRes.data.archivePath).toBeTruthy();
      expect(fs.existsSync(runRes.data.archivePath!)).toBe(true);

      // Verify HMAC-SHA256 archive integrity and tamper detection
      const verification = verifyRetentionArchiveFile(runRes.data.archivePath!);
      expect(verification.valid).toBe(true);
      expect(verification.recordCount).toBe(
        runRes.data.archivedRuns + runRes.data.archivedJobs + runRes.data.archivedAuditRows
      );

      const tamperedPath = path.join(archiveDir, 'tampered.ndjson');
      const origContent = fs.readFileSync(runRes.data.archivePath!, 'utf8');
      fs.writeFileSync(tamperedPath, origContent.replace('Old completed run', 'Tampered run'));
      expect(verifyRetentionArchiveFile(tamperedPath).valid).toBe(false);

      // Verify exact pruning semantics: ONLY aged terminal records pruned; active/fresh untouched
      expect(await db.getAgentRun('run_aged_terminal_1')).toBeNull();
      expect(await db.getAgentRun('run_aged_still_active_1')).not.toBeNull();
      expect(await db.getAgentRun('run_fresh_terminal_1')).not.toBeNull();

      expect(await db.getWorkerJob(agedJob.id)).toBeNull();
      expect(await db.getWorkerJob(agedQueuedJob.id)).not.toBeNull();
      expect(await db.getWorkerJob(freshJob.id)).not.toBeNull();

      // Audit logs remain strictly append-only (never deleted!) and chain verifies 100%
      const allAuditsAfter = await db.listAllAuditLogsAsc();
      expect(allAuditsAfter.length).toBe(auditCountBefore + 1); // +1 for retention.cycle_completed
      expect(allAuditsAfter.some((a) => a.id === agedAudit.id)).toBe(true);
      expect((await verifyAuditChain(db)).valid).toBe(true);

      // Status endpoint reflects lastRun cleanly
      const afterStatus = await api<RetentionStatus>('/api/admin/retention/status', {
        headers: AUDITOR_HEADERS,
      });
      expect(afterStatus.status).toBe(200);
      expect(afterStatus.data.lastRun?.archivePath).toBe(runRes.data.archivePath);

      // Second immediate run does NOT re-archive already-snapshotted audit rows
      const secondRun = await api<RetentionRunSummary>('/api/admin/retention/run', {
        method: 'POST',
        headers: ADMIN_A_HEADERS,
      });
      expect(secondRun.status).toBe(200);
      expect(secondRun.data.archivedRuns).toBe(0);
      expect(secondRun.data.archivedJobs).toBe(0);
      expect(secondRun.data.archivedAuditRows).toBe(0);
      expect(secondRun.data.archivePath).toBeNull();

      // 24h scheduler deduplication via scheduler_fires
      const countRetentionAudits = async () =>
        (await db.listAllAuditLogsAsc()).filter((a) => a.action === 'retention.cycle_completed')
          .length;
      const retentionAuditsPreTick = await countRetentionAudits();
      const futureDay = new Date(Date.now() + 48 * 60 * 60 * 1000);
      await tickScheduler(db, futureDay);
      const countAfterFirstTick = await countRetentionAudits();
      await tickScheduler(db, new Date(futureDay.getTime() + 60_000));
      const countAfterSecondTickSameDay = await countRetentionAudits();
      expect(countAfterFirstTick).toBe(retentionAuditsPreTick + 1);
      expect(countAfterSecondTickSameDay).toBe(countAfterFirstTick);

      // Readiness report surfaces worker_api_tokens, data_retention_archive, database_ha, and distributed_redis_store
      const readiness = await buildProductionReadinessReport(db);
      expect(readiness.checks.some((c) => c.id === 'worker_api_tokens')).toBe(true);
      expect(readiness.checks.some((c) => c.id === 'database_ha')).toBe(true);
      expect(readiness.checks.find((c) => c.id === 'data_retention_archive')?.status).toBe('pass');
      expect(readiness.checks.find((c) => c.id === 'distributed_redis_store')?.status).toBe('pass');
    } finally {
      if (prevArchiveDir === undefined) delete process.env.ECHOFORM_ARCHIVE_DIR;
      else process.env.ECHOFORM_ARCHIVE_DIR = prevArchiveDir;
      if (prevRunsDays === undefined) delete process.env.ECHOFORM_RETENTION_RUNS_DAYS;
      else process.env.ECHOFORM_RETENTION_RUNS_DAYS = prevRunsDays;
      if (prevJobsDays === undefined) delete process.env.ECHOFORM_RETENTION_JOBS_DAYS;
      else process.env.ECHOFORM_RETENTION_JOBS_DAYS = prevJobsDays;
      if (prevAuditDays === undefined) delete process.env.ECHOFORM_RETENTION_AUDIT_ARCHIVE_DAYS;
      else process.env.ECHOFORM_RETENTION_AUDIT_ARCHIVE_DAYS = prevAuditDays;
      fs.rmSync(archiveDir, { recursive: true, force: true });
    }
  });

  it('normalizes Arabic dialects and auto-detect cleanly for OpenAI Whisper and persists speechLanguage', async () => {
    expect(normalizeWhisperLanguage('auto')).toBeUndefined();
    expect(normalizeWhisperLanguage('AUTO')).toBeUndefined();
    expect(normalizeWhisperLanguage('')).toBeUndefined();
    expect(normalizeWhisperLanguage(undefined)).toBeUndefined();
    expect(normalizeWhisperLanguage('ar-PS')).toBe('ar');
    expect(normalizeWhisperLanguage('ar-JO')).toBe('ar');
    expect(normalizeWhisperLanguage('ar-EG')).toBe('ar');
    expect(normalizeWhisperLanguage('ar-SA')).toBe('ar');
    expect(normalizeWhisperLanguage('en-US')).toBe('en');

    const prevSettings = await db.getPublicSettings();
    try {
      const updated = await db.updateSettings({ speechLanguage: 'ar-PS' });
      expect(updated.speechLanguage).toBe('ar-PS');
      const autoUpdated = await db.updateSettings({ speechLanguage: 'auto' });
      expect(autoUpdated.speechLanguage).toBe('auto');
    } finally {
      await db.updateSettings({ speechLanguage: prevSettings.speechLanguage });
    }
  });

  it('executes connector-backed http.request with encrypted auth headers, JSON contextPatch, and allowedDomains check, plus timestamped Whisper segments', async () => {
    const createdConn = await api<{ id: string; endpointUrl: string }>('/api/admin/connectors', {
      method: 'POST',
      headers: ADMIN_A_HEADERS,
      body: JSON.stringify({
        name: 'Payments Graph REST API',
        vendor: 'Custom API',
        category: 'core_banking',
        description: 'Live REST API connector for moving emails and posting payments',
        capabilities: ['http.request'],
        riskTier: 'REVERSIBLE_WRITE',
        authType: 'vault_api_key',
        endpointUrl: 'https://93.184.216.34/v1',
        vaultSecretPath: 'secret/data/echoform/apis/payments-graph',
        allowedDomains: ['93.184.216.34'],
        secretValue: 'top-secret-api-key-999',
        config: { apiKeyHeader: 'X-Payments-Key' },
      }),
    });
    expect(createdConn.status).toBe(201);
    const connId = createdConn.data.id;

    const agentRes = await api<AgentSpec>('/api/agents/create-universal', {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({
        name: 'Majdi Mail Router Agent',
        archetype: 'desktop_rpa',
        description: 'Routes Majdi emails to Payments via REST API',
      }),
    });
    expect(agentRes.status).toBe(201);
    const agentId = agentRes.data.id;

    await api(`/api/agents/${agentId}`, {
      method: 'PATCH',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({
        blueprint: [
          {
            id: 'bps_move_mail_api',
            order: 1,
            title: 'Move Majdi Email to Payments Folder via API',
            description: 'Calls REST API with encrypted connector credentials',
            capability: 'http.request',
            connectorId: connId,
            actionParams: {
              method: 'POST',
              path: '/messages/move',
              body: { sender: 'Majdi', targetFolder: 'Payments' },
            },
            requiresHumanApproval: false,
            onError: 'abort',
            maxRetries: 0,
          },
        ],
      }),
    });

    await api(`/api/agents/${agentId}/promote`, {
      method: 'POST',
      headers: CHECKER_B_HEADERS,
      body: JSON.stringify({ targetEnvironment: 'production' }),
    });

    const origFetch = globalThis.fetch;
    let capturedHeader = '';
    let capturedUrl = '';
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const target =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (target === 'https://93.184.216.34/v1/messages/move') {
        capturedUrl = target;
        const headersObj = (init?.headers ?? {}) as Record<string, string>;
        capturedHeader = headersObj['X-Payments-Key'] ?? '';
        return new Response(
          JSON.stringify({ moved: true, folderId: 'fld_payments_01', count: 1 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (target === 'https://api.openai.com/v1/audio/transcriptions') {
        return new Response(
          JSON.stringify({
            text: 'افتح ايميل مجدي وببعته على فولدر payments',
            segments: [
              { start: 0.5, end: 3.8, text: 'افتح ايميل مجدي' },
              { start: 4.1, end: 8.4, text: 'وببعته على فولدر payments' },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return origFetch(input, init);
    }) as typeof fetch;

    const tmpVoice = path.join(db.uploadsDir, 'whisper_ar_test.wav');
    fs.writeFileSync(tmpVoice, Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'binary'));

    try {
      const liveRun = (
        await api<AgentRun>(`/api/agents/${agentId}/runs`, {
          method: 'POST',
          headers: MAKER_A_HEADERS,
          body: JSON.stringify({ mode: 'live', inputs: {} }),
        })
      ).data;
      expect(liveRun.status).toBe('completed');
      expect(capturedUrl).toBe('https://93.184.216.34/v1/messages/move');
      expect(capturedHeader).toBe('top-secret-api-key-999');
      expect(liveRun.steps[0].outputSummary).toContain('Payments Graph REST API');
      // Secret MUST never leak into persisted artifact content
      expect(JSON.stringify(liveRun.steps[0].artifacts)).not.toContain('top-secret-api-key-999');
      expect(JSON.stringify(liveRun.steps[0].artifacts)).toContain('X-Payments-Key (redacted)');

      // Verify Arabic timestamped Whisper verbose_json transcription
      const whisperRes = await transcribeAudioWithProvider({
        uploadsDir: db.uploadsDir,
        filename: 'whisper_ar_test.wav',
        mimeType: 'audio/wav',
        language: 'ar-PS',
        settings: {
          ...(await db.getInternalSettings()),
          activeProvider: 'openai',
          privacyMode: 'standard_cloud',
          openaiApiKey: 'sk-test-whisper',
        } as InternalSettings,
      });
      expect(whisperRes?.source).toBe('whisper');
      expect(whisperRes?.text).toContain('مجدي');
      expect(whisperRes?.segments).toHaveLength(2);
      expect(whisperRes?.segments?.[0]).toEqual({
        startMs: 500,
        endMs: 3800,
        text: 'افتح ايميل مجدي',
      });
      expect(whisperRes?.segments?.[1]).toEqual({
        startMs: 4100,
        endMs: 8400,
        text: 'وببعته على فولدر payments',
      });
    } finally {
      globalThis.fetch = origFetch;
      fs.rmSync(tmpVoice, { force: true });
    }
  });

  it('parses Arabic and English Outlook intents and creates a clean non-Meridian agent via POST /api/sessions/quick-describe', async () => {
    // 1. Direct Arabic + English + mixed intent extraction checks
    const arMixed = extractOutlookIntent('افتح ايميل مجدي في Outlook وانقله على فولدر Payments');
    expect(arMixed.isOutlookOrEmail).toBe(true);
    expect(arMixed.mentionsOutlookExplicitly).toBe(true);
    expect(arMixed.action).toBe('move_email');
    expect(arMixed.wantsOpen).toBe(true);
    expect(arMixed.wantsMove).toBe(true);
    expect(arMixed.senderQuery).toBe('مجدي');
    expect(arMixed.targetFolder).toBe('Payments');

    const arLevantine = extractOutlookIntent('افتح ايميل مجدي وببعته على فولدر payments');
    expect(arLevantine.action).toBe('move_email');
    expect(arLevantine.wantsSend).toBe(false);
    expect(arLevantine.senderQuery).toBe('مجدي');
    expect(arLevantine.targetFolder).toBe('Payments');

    const arPure = extractOutlookIntent('افتح إيميل من مجدي في أوتلوك وانقله إلى مجلد المدفوعات');
    expect(arPure.action).toBe('move_email');
    expect(arPure.senderQuery).toBe('مجدي');
    expect(arPure.targetFolder).toBe('المدفوعات');

    const enPossessive = extractOutlookIntent(
      "Open Majdi's email in Outlook and move it to the Payments folder"
    );
    expect(enPossessive.action).toBe('move_email');
    expect(enPossessive.senderQuery).toBe('Majdi');
    expect(enPossessive.targetFolder).toBe('Payments');

    const enOpen = extractOutlookIntent('open majdi email in outlook');
    expect(enOpen.action).toBe('open_email');
    expect(enOpen.senderQuery).toBe('Majdi');
    expect(enOpen.targetFolder).toBeUndefined();

    const enRead = extractOutlookIntent('read email from Sarah in Outlook');
    expect(enRead.action).toBe('read_email');
    expect(enRead.senderQuery).toBe('Sarah');

    // 2. Validation & Auditor RBAC on POST /api/sessions/quick-describe
    const tooShort = await api<{ error: string }>('/api/sessions/quick-describe', {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({ description: 'hi' }),
    });
    expect(tooShort.status).toBe(400);

    const auditorBlocked = await api<{ error: string }>('/api/sessions/quick-describe', {
      method: 'POST',
      headers: {
        'X-Echoform-Actor-Id': 'usr_auditor_ro',
        'X-Echoform-Actor-Name': 'Eve Auditor',
        'X-Echoform-Actor-Role': 'auditor',
      },
      body: JSON.stringify({
        description: 'Open Majdi email in Outlook and move it to Payments folder',
      }),
    });
    expect(auditorBlocked.status).toBe(403);

    // 3. Quick Describe without autoBuildAgent -> lands in 'understand' / 'analyzed'
    const analyzeOnly = await api<{
      session: RecordingSession;
      analysis: WorkflowAnalysis;
      agent?: AgentSpec;
    }>('/api/sessions/quick-describe', {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({
        description: "Open Majdi's email in Outlook and move it to the Payments folder",
        autoBuildAgent: false,
      }),
    });
    expect(analyzeOnly.status).toBe(201);
    expect(analyzeOnly.data.agent).toBeUndefined();
    expect(analyzeOnly.data.session.stage).toBe('understand');
    expect(analyzeOnly.data.session.status).toBe('analyzed');
    expect(analyzeOnly.data.session.transcript).toHaveLength(1);
    expect(analyzeOnly.data.session.transcript[0].source).toBe('manual');
    expect(analyzeOnly.data.analysis.detectedApps[0]?.name).toBe('Outlook Desktop');
    expect(analyzeOnly.data.analysis.detectedApps[0]?.automationStrategy).toBe('outlook_com');
    expect(analyzeOnly.data.analysis.steps.length).toBe(2);

    // 4. Quick Describe with Arabic+English input & autoBuildAgent: true
    const quickBuild = await api<{
      session: RecordingSession;
      analysis: WorkflowAnalysis;
      agent?: AgentSpec;
    }>('/api/sessions/quick-describe', {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({
        description: 'افتح ايميل مجدي في Outlook وانقله على فولدر Payments',
        autoBuildAgent: true,
      }),
    });
    expect(quickBuild.status).toBe(201);
    expect(quickBuild.data.agent).toBeDefined();
    const agent = quickBuild.data.agent!;
    expect(quickBuild.data.session.agentId).toBe(agent.id);
    expect(quickBuild.data.session.transcript[0]?.text).toBe(
      'افتح ايميل مجدي في Outlook وانقله على فولدر Payments'
    );

    const moveStep = agent.blueprint.find((s) => s.actionParams?.outlookAction === 'move_email');
    expect(moveStep).toBeDefined();
    expect(moveStep?.capability).toBe('desktop.action');
    expect(moveStep?.actionParams.appName).toBe('Outlook Desktop');
    expect(moveStep?.actionParams.automationStrategy).toBe('outlook_com');
    expect(moveStep?.actionParams.senderQuery).toBe('مجدي');
    expect(moveStep?.actionParams.sourceFolder).toBe('Inbox');
    expect(moveStep?.actionParams.targetFolder).toBe('Payments');
    expect(moveStep?.actionParams.createFolderIfMissing).toBe(true);
    expect(moveStep?.requiresHumanApproval).toBe(false);
    expect(moveStep?.connectorId).toBeUndefined();

    // ZERO Meridian Bank / fake demo wire leaks anywhere in the synthesized agent or analysis
    const serialized = JSON.stringify({ agent, analysis: quickBuild.data.analysis });
    expect(serialized).not.toMatch(/meridian/i);
    expect(serialized).not.toContain('WR-88412');
    expect(serialized).not.toContain('Apex Industrial');
    expect(serialized).not.toContain('wire-compliance');
    expect(serialized).not.toContain('REF-2026-001');
    expect(serialized).not.toContain('conn_ms_graph');
    expect(serialized).not.toContain('conn_corebank_ledger');
  });

  it('executes a Quick-Described Arabic+English Outlook agent in LIVE mode via real desktop_worker_jobs with outlook_com RPA spec', async () => {
    const quickBuild = await api<{
      session: RecordingSession;
      analysis: WorkflowAnalysis;
      agent: AgentSpec;
    }>('/api/sessions/quick-describe', {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({
        description: 'افتح ايميل مجدي في Outlook وانقله على فولدر Payments',
        autoBuildAgent: true,
      }),
    });
    expect(quickBuild.status).toBe(201);
    const agent = quickBuild.data.agent;

    // Promote via Checker B (also proves quick-describe persisted createdById for Four-Eyes)
    const makerBlocked = await api<{ error: string }>(`/api/agents/${agent.id}/promote`, {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({ targetEnvironment: 'production' }),
    });
    expect(makerBlocked.status).toBe(403);

    const promoted = await api<AgentSpec>(`/api/agents/${agent.id}/promote`, {
      method: 'POST',
      headers: CHECKER_B_HEADERS,
      body: JSON.stringify({ targetEnvironment: 'production' }),
    });
    expect(promoted.status).toBe(200);
    expect(promoted.data.environment).toBe('production');

    // Start LIVE run — must dispatch straight to desktop_worker_jobs (NO bank Four-Eyes pause!)
    const started = await api<AgentRun>(`/api/agents/${agent.id}/runs`, {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({ mode: 'live', inputs: {} }),
    });
    expect(started.status).toBe(201);
    let activeRun = started.data;
    expect(activeRun.status).toBe('running');

    const observedSpecs: Array<Record<string, unknown>> = [];
    let guard = 0;
    while (activeRun.status === 'running' && guard < 10) {
      const queuedRes = await api<DesktopWorkerJob[]>(
        `/api/worker/jobs?status=queued&runId=${encodeURIComponent(activeRun.id)}`,
        { headers: MAKER_A_HEADERS }
      );
      expect(queuedRes.status).toBe(200);
      expect(queuedRes.data.length).toBeGreaterThan(0);
      const job = queuedRes.data[0];
      const specMatch = job.actionScript.match(/^#\s*ECHOFORM_RPA_SPEC:\s*(\{.*\})\s*$/m);
      expect(specMatch?.[1]).toBeTruthy();
      const spec = JSON.parse(specMatch![1]) as Record<string, unknown>;
      observedSpecs.push(spec);

      const claimed = await api<DesktopWorkerJob>(`/api/worker/jobs/${job.id}/claim`, {
        method: 'POST',
        headers: MAKER_A_HEADERS,
        body: JSON.stringify({ workerId: 'win-outlook-com-01' }),
      });
      expect(claimed.status).toBe(200);

      const workerPayload =
        spec.outlookAction === 'move_email'
          ? {
              ok: true,
              method: 'outlook_com',
              movedCount: 1,
              targetFolder: 'Payments',
            }
          : {
              ok: true,
              method: 'outlook_com',
              action: 'open_email',
              matchedSender: 'Majdi',
              matchedSubject: 'Payment Confirmation',
            };

      const reported = await api<DesktopWorkerJob>(`/api/worker/jobs/${job.id}/result`, {
        method: 'POST',
        headers: MAKER_A_HEADERS,
        body: JSON.stringify({
          workerId: 'win-outlook-com-01',
          status: 'completed',
          output: JSON.stringify(workerPayload),
        }),
      });
      expect(reported.status).toBe(200);

      activeRun = (await db.getAgentRun(activeRun.id))!;
      guard += 1;
    }

    expect(activeRun.status).toBe('completed');
    const moveSpec = observedSpecs.find((s) => s.outlookAction === 'move_email');
    expect(moveSpec).toBeDefined();
    expect(moveSpec?.executionMode).toBe('live');
    expect(moveSpec?.automationStrategy).toBe('outlook_com');
    expect(moveSpec?.senderQuery).toBe('مجدي');
    expect(moveSpec?.sourceFolder).toBe('Inbox');
    expect(moveSpec?.targetFolder).toBe('Payments');
    expect(moveSpec?.createFolderIfMissing).toBe(true);
    expect(moveSpec?.shouldType).toBe(false);

    // Completed run & step summaries reflect real Outlook COM result and ZERO Meridian sandbox data
    expect(activeRun.summary).toContain('Outlook Desktop COM');
    expect(activeRun.summary).toContain('Payments');
    const moveStepLog = activeRun.steps.find((s) => s.outputSummary?.includes('Moved 1 email'));
    expect(moveStepLog).toBeDefined();
    const runJson = JSON.stringify(activeRun);
    expect(runJson).not.toContain('WR-88412');
    expect(runJson).not.toContain('Apex Industrial');
    expect(runJson).not.toContain('Meridian Exchange');
  });

  it('dispatches non-Meridian email.read to real Outlook COM desktop worker instead of returning fake WR-88412 / Apex Industrial sandbox data', async () => {
    const created = await api<AgentSpec>('/api/agents/create-universal', {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({
        archetype: 'desktop_rpa',
        name: 'Personal Outlook Inbox Reader',
        description: 'Reads and moves personal emails in Classic Outlook Desktop',
      }),
    });
    expect(created.status).toBe(201);
    const agentId = created.data.id;

    // Configure an explicit email.read step with NO Meridian/wire refs and NO sandbox connector
    const patched = await api<AgentSpec>(`/api/agents/${agentId}`, {
      method: 'PATCH',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({
        blueprint: [
          {
            id: 'bps_outlook_read_real',
            order: 1,
            title: "Read Majdi's email in Outlook and move to Payments folder",
            description: 'Locate latest email from Majdi in Inbox and move to Payments',
            capability: 'email.read',
            actionParams: {
              mailbox: 'Outlook Desktop',
              folder: 'Inbox',
              senderQuery: 'Majdi',
              targetFolder: 'Payments',
            },
            requiresHumanApproval: false,
            onError: 'abort',
            maxRetries: 0,
          },
        ],
      }),
    });
    expect(patched.status).toBe(200);

    const promoted = await api<AgentSpec>(`/api/agents/${agentId}/promote`, {
      method: 'POST',
      headers: CHECKER_B_HEADERS,
      body: JSON.stringify({ targetEnvironment: 'production' }),
    });
    expect(promoted.status).toBe(200);

    const liveRun = (
      await api<AgentRun>(`/api/agents/${agentId}/runs`, {
        method: 'POST',
        headers: MAKER_A_HEADERS,
        body: JSON.stringify({ mode: 'live', inputs: {} }),
      })
    ).data;

    // Must pause waiting for the real Outlook desktop worker — NOT return Meridian sandbox mail!
    expect(liveRun.status).toBe('running');
    expect(liveRun.steps[0].status).toBe('running');
    const preWorkerJson = JSON.stringify(liveRun);
    expect(preWorkerJson).not.toContain('WR-88412');
    expect(preWorkerJson).not.toContain('Apex Industrial');
    expect(preWorkerJson).not.toContain('Meridian Exchange');

    const queuedJobs = (
      await api<DesktopWorkerJob[]>(
        `/api/worker/jobs?status=queued&runId=${encodeURIComponent(liveRun.id)}`,
        { headers: MAKER_A_HEADERS }
      )
    ).data;
    expect(queuedJobs).toHaveLength(1);
    const specMatch = queuedJobs[0].actionScript.match(/^#\s*ECHOFORM_RPA_SPEC:\s*(\{.*\})\s*$/m);
    expect(specMatch?.[1]).toBeTruthy();
    const spec = JSON.parse(specMatch![1]) as Record<string, unknown>;
    expect(spec.automationStrategy).toBe('outlook_com');
    expect(spec.outlookAction).toBe('move_email');
    expect(spec.senderQuery).toBe('Majdi');
    expect(spec.sourceFolder).toBe('Inbox');
    expect(spec.targetFolder).toBe('Payments');

    // Complete job via worker and confirm final run summary
    await api(`/api/worker/jobs/${queuedJobs[0].id}/claim`, {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({ workerId: 'win-outlook-com-02' }),
    });
    await api(`/api/worker/jobs/${queuedJobs[0].id}/result`, {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({
        workerId: 'win-outlook-com-02',
        status: 'completed',
        output: JSON.stringify({
          ok: true,
          method: 'outlook_com',
          action: 'move_email',
          movedCount: 1,
          matchedSender: 'Majdi',
          targetFolder: 'Payments',
        }),
      }),
    });

    const completedRun = (await db.getAgentRun(liveRun.id))!;
    expect(completedRun.status).toBe('completed');
    expect(completedRun.steps[0].outputSummary).toContain('Outlook Desktop COM');
    expect(completedRun.steps[0].outputSummary).toContain('Moved 1 email');
    expect(completedRun.steps[0].outputSummary).toContain('Payments');
    expect(JSON.stringify(completedRun)).not.toContain('WR-88412');
    expect(JSON.stringify(completedRun)).not.toContain('Apex Industrial');
  });

  it('supports POST /api/agents/:id/copilot-edit for REST API steps, Arabic approval gates, Outlook folder/sender updates, auditor 403, Four-Eyes draft demotion, and invalid cloud AI fallback', async () => {
    const AUDITOR_HEADERS = {
      'X-Echoform-Actor-Id': 'usr_auditor_copilot',
      'X-Echoform-Actor-Name': 'Eve Auditor',
      'X-Echoform-Actor-Role': 'auditor',
    };

    // Create a custom REST API connector so we can also test tool/connector syncing
    const customConn = await api<{ id: string; name: string }>('/api/admin/connectors', {
      method: 'POST',
      headers: ADMIN_A_HEADERS,
      body: JSON.stringify({
        name: 'Acme Billing REST API',
        vendor: 'Acme',
        category: 'mcp_custom',
        description: 'Custom billing sync REST endpoint',
        capabilities: ['http.request'],
        riskTier: 'REVERSIBLE_WRITE',
        authType: 'vault_api_key',
        endpointUrl: 'https://billing.acme.example/v1',
        vaultSecretPath: 'secret/data/echoform/apis/acme-billing',
        allowedDomains: ['billing.acme.example'],
        secretValue: 'acme-secret-12345',
      }),
    });
    expect(customConn.status).toBe(201);

    // Quick-describe an Arabic/English Outlook agent
    const quickBuild = await api<{
      session: RecordingSession;
      analysis: WorkflowAnalysis;
      agent: AgentSpec;
    }>('/api/sessions/quick-describe', {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({
        description: 'افتح ايميل مجدي في Outlook وانقله على فولدر Payments',
        autoBuildAgent: true,
      }),
    });
    expect(quickBuild.status).toBe(201);
    const agentId = quickBuild.data.agent.id;

    // 1. Validation & RBAC checks (404, 400, 403)
    const missingAgent = await api<{ error: string }>('/api/agents/agt_missing_copilot/copilot-edit', {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({ instruction: 'Add a REST API step' }),
    });
    expect(missingAgent.status).toBe(404);

    const tooShort = await api<{ error: string }>(`/api/agents/${agentId}/copilot-edit`, {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({ instruction: 'a' }),
    });
    expect(tooShort.status).toBe(400);

    const auditorBlocked = await api<{ error: string }>(`/api/agents/${agentId}/copilot-edit`, {
      method: 'POST',
      headers: AUDITOR_HEADERS,
      body: JSON.stringify({ instruction: 'Add a REST API step' }),
    });
    expect(auditorBlocked.status).toBe(403);

    // 2. Update Outlook target folder (English, then Arabic) & sender
    const enFolderRes = await api<{
      agent: AgentSpec;
      summary: string;
      changedStepId?: string;
      demotedToDraft?: boolean;
    }>(`/api/agents/${agentId}/copilot-edit`, {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({ instruction: 'Change folder to Invoices' }),
    });
    expect(enFolderRes.status).toBe(200);
    expect(enFolderRes.data.demotedToDraft).toBe(false);
    expect(enFolderRes.data.changedStepId).toBeTruthy();
    const enMoveStep = enFolderRes.data.agent.blueprint.find(
      (s) => s.id === enFolderRes.data.changedStepId
    );
    expect(enMoveStep?.actionParams.targetFolder).toBe('Invoices');
    expect(enFolderRes.data.agent.blueprint.map((s) => s.order)).toEqual(
      enFolderRes.data.agent.blueprint.map((_, i) => i + 1)
    );

    const arFolderRes = await api<{
      agent: AgentSpec;
      summary: string;
      changedStepId?: string;
    }>(`/api/agents/${agentId}/copilot-edit`, {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({ instruction: 'غير الفولدر الى فواتير والمرسل أحمد' }),
    });
    expect(arFolderRes.status).toBe(200);
    const arMoveStep = arFolderRes.data.agent.blueprint.find(
      (s) => s.id === arFolderRes.data.changedStepId
    );
    expect(arMoveStep?.actionParams.targetFolder).toBe('فواتير');
    expect(arMoveStep?.actionParams.senderQuery).toBe('أحمد');

    // 3. Add a REST API step referencing custom connector (syncs agent.tools too!)
    const preApiCount = arFolderRes.data.agent.blueprint.length;
    const addApiRes = await api<{
      agent: AgentSpec;
      summary: string;
      changedStepId?: string;
    }>(`/api/agents/${agentId}/copilot-edit`, {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({
        instruction:
          'Add a REST API step to POST invoice to https://billing.acme.example/v1/invoices using Acme Billing REST API',
      }),
    });
    expect(addApiRes.status).toBe(200);
    expect(addApiRes.data.agent.blueprint).toHaveLength(preApiCount + 1);
    const apiStep = addApiRes.data.agent.blueprint.find(
      (s) => s.id === addApiRes.data.changedStepId
    );
    expect(apiStep).toBeDefined();
    expect(apiStep?.capability).toBe('http.request');
    expect(apiStep?.actionParams.method).toBe('POST');
    expect(apiStep?.actionParams.url).toBe('https://billing.acme.example/v1/invoices');
    expect(apiStep?.connectorId).toBe(customConn.data.id);
    expect(
      addApiRes.data.agent.tools.some((t) => t.connectorId === customConn.data.id)
    ).toBe(true);

    // 4. Add an Arabic Four-Eyes human approval gate before moving email
    const preApprovalCount = addApiRes.data.agent.blueprint.length;
    const approvalRes = await api<{
      agent: AgentSpec;
      summary: string;
      changedStepId?: string;
    }>(`/api/agents/${agentId}/copilot-edit`, {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({
        instruction: 'أضف بوابة موافقة المدير قبل نقل الإيميل',
      }),
    });
    expect(approvalRes.status).toBe(200);
    expect(approvalRes.data.agent.blueprint).toHaveLength(preApprovalCount + 1);
    const approvalStep = approvalRes.data.agent.blueprint.find(
      (s) => s.id === approvalRes.data.changedStepId
    );
    expect(approvalStep?.requiresHumanApproval).toBe(true);
    expect(approvalStep?.approvalPrompt).toBeTruthy();
    const moveIdx = approvalRes.data.agent.blueprint.findIndex(
      (s) => s.actionParams.outlookAction === 'move_email'
    );
    const approvalIdx = approvalRes.data.agent.blueprint.findIndex(
      (s) => s.id === approvalRes.data.changedStepId
    );
    expect(approvalIdx).toBeGreaterThanOrEqual(0);
    expect(approvalIdx).toBeLessThan(moveIdx);
    expect(approvalRes.data.agent.blueprint.map((s) => s.order)).toEqual(
      approvalRes.data.agent.blueprint.map((_, i) => i + 1)
    );

    // 5. Add Slack notification, add condition branch, then remove last step
    const notifyRes = await api<{
      agent: AgentSpec;
      changedStepId?: string;
    }>(`/api/agents/${agentId}/copilot-edit`, {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({ instruction: 'Add a Slack notification to #finance' }),
    });
    expect(notifyRes.status).toBe(200);
    const notifyStep = notifyRes.data.agent.blueprint.find(
      (s) => s.id === notifyRes.data.changedStepId
    );
    expect(notifyStep?.capability).toBe('notify.user');
    expect(notifyStep?.actionParams.channel).toBe('#finance');

    const condRes = await api<{
      agent: AgentSpec;
      changedStepId?: string;
    }>(`/api/agents/${agentId}/copilot-edit`, {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({ instruction: 'Only if amount > 5000' }),
    });
    expect(condRes.status).toBe(200);
    const condStep = condRes.data.agent.blueprint.find(
      (s) => s.id === condRes.data.changedStepId
    );
    expect(condStep?.condition).toBe('{{amount}} > 5000');

    const countBeforeDelete = condRes.data.agent.blueprint.length;
    const delRes = await api<{ agent: AgentSpec }>(`/api/agents/${agentId}/copilot-edit`, {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({ instruction: 'Remove last step' }),
    });
    expect(delRes.status).toBe(200);
    expect(delRes.data.agent.blueprint).toHaveLength(countBeforeDelete - 1);
    expect(delRes.data.agent.blueprint.map((s) => s.order)).toEqual(
      delRes.data.agent.blueprint.map((_, i) => i + 1)
    );

    // 6. Promote agent to production via Checker B, then edit via Copilot -> MUST demote to draft & clear approvedBy!
    const promoted = await api<AgentSpec>(`/api/agents/${agentId}/promote`, {
      method: 'POST',
      headers: CHECKER_B_HEADERS,
      body: JSON.stringify({ targetEnvironment: 'production' }),
    });
    expect(promoted.status).toBe(200);
    expect(promoted.data.environment).toBe('production');
    expect(promoted.data.approvedBy).toBe('Bob Checker');

    // Also test Cloud AI invalid-JSON fallback cleanly during this production edit
    const prevSettings = await db.getInternalSettings();
    const origFetch = globalThis.fetch;
    await db.updateSettings({
      activeProvider: 'openai',
      privacyMode: 'standard_cloud',
      openaiApiKey: 'sk-test-invalid-copilot',
    });
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const target =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (target === 'https://api.openai.com/v1/chat/completions') {
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify({ summary: 123, blueprint: 'bad' }) } }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return origFetch(input, init);
    }) as typeof fetch;

    try {
      const prodEdit = await api<{
        agent: AgentSpec;
        summary: string;
        changedStepId?: string;
        demotedToDraft?: boolean;
      }>(`/api/agents/${agentId}/copilot-edit`, {
        method: 'POST',
        headers: MAKER_A_HEADERS,
        body: JSON.stringify({ instruction: 'أضف خطوة ربط واجهة برمجية API' }),
      });
      expect(prodEdit.status).toBe(200);
      expect(prodEdit.data.demotedToDraft).toBe(true);
      expect(prodEdit.data.agent.environment).toBe('draft');
      expect(prodEdit.data.agent.approvedBy).toBeUndefined();
      const fallbackApiStep = prodEdit.data.agent.blueprint.find(
        (s) => s.id === prodEdit.data.changedStepId
      );
      expect(fallbackApiStep?.capability).toBe('http.request');
    } finally {
      globalThis.fetch = origFetch;
      await db.updateSettings({
        activeProvider: prevSettings.activeProvider,
        privacyMode: prevSettings.privacyMode,
        openaiApiKey: prevSettings.openaiApiKey ?? '',
      });
    }

    // Maker A CANNOT self-promote their Copilot-edited agent back to production (Four-Eyes preserved!)
    const selfPromoteAfterEdit = await api<{ error: string }>(`/api/agents/${agentId}/promote`, {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({ targetEnvironment: 'production' }),
    });
    expect(selfPromoteAfterEdit.status).toBe(403);

    // Audit trail contains agent.copilot_edited and remains cryptographically intact
    const audits = await db.listAllAuditLogsAsc();
    expect(
      audits.some((a) => a.action === 'agent.copilot_edited' && a.resourceId === agentId)
    ).toBe(true);
    const chainCheck = await verifyAuditChain(db);
    expect(chainCheck.valid).toBe(true);
  });

  it('supports POST /api/sessions/:id/copilot-edit to add an API step, switch an existing step to api_call, edit Outlook folders/approvals, and enforce RBAC & analysis precondition', async () => {
    const AUDITOR_HEADERS = {
      'X-Echoform-Actor-Id': 'usr_auditor_sess_copilot',
      'X-Echoform-Actor-Name': 'Eve Auditor',
      'X-Echoform-Actor-Role': 'auditor',
    };

    // 1. Missing session -> 404
    const missingSession = await api<{ error: string }>(
      '/api/sessions/ses_missing_copilot/copilot-edit',
      {
        method: 'POST',
        headers: MAKER_A_HEADERS,
        body: JSON.stringify({ instruction: 'Add a REST API step' }),
      }
    );
    expect(missingSession.status).toBe(404);

    // 2. Unanalyzed session -> 400
    const rawSession = await api<RecordingSession>('/api/sessions', {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({
        title: 'Unanalyzed Capture Session',
        platform: 'desktop',
      }),
    });
    expect(rawSession.status).toBe(201);

    const unanalyzedEdit = await api<{ error: string }>(
      `/api/sessions/${rawSession.data.id}/copilot-edit`,
      {
        method: 'POST',
        headers: MAKER_A_HEADERS,
        body: JSON.stringify({ instruction: 'Add a REST API step' }),
      }
    );
    expect(unanalyzedEdit.status).toBe(400);

    // 3. Create analyzed session via quick-describe
    const described = await api<{
      session: RecordingSession;
      analysis: WorkflowAnalysis;
    }>('/api/sessions/quick-describe', {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({
        description: "Open Majdi's email in Outlook and move it to the Payments folder",
        autoBuildAgent: false,
      }),
    });
    expect(described.status).toBe(201);
    const sessionId = described.data.session.id;
    const initialCount = described.data.analysis.steps.length;
    expect(initialCount).toBe(2);

    // Auditor RBAC block -> 403
    const auditorBlocked = await api<{ error: string }>(`/api/sessions/${sessionId}/copilot-edit`, {
      method: 'POST',
      headers: AUDITOR_HEADERS,
      body: JSON.stringify({ instruction: 'Add a REST API step' }),
    });
    expect(auditorBlocked.status).toBe(403);

    // Validation block -> 400
    const badInstr = await api<{ error: string }>(`/api/sessions/${sessionId}/copilot-edit`, {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({ instruction: 'x' }),
    });
    expect(badInstr.status).toBe(400);

    // 4. Add a REST API step onto the analyzed session
    const addApiRes = await api<{
      session: RecordingSession;
      analysis: WorkflowAnalysis;
      summary: string;
      changedStepId?: string;
    }>(`/api/sessions/${sessionId}/copilot-edit`, {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({
        instruction: 'Add a REST API step to POST status to https://hooks.acme.example/v1/events',
      }),
    });
    expect(addApiRes.status).toBe(200);
    expect(addApiRes.data.analysis.steps).toHaveLength(initialCount + 1);
    expect(addApiRes.data.session.analysis?.steps).toHaveLength(initialCount + 1);
    const addedStep = addApiRes.data.analysis.steps.find(
      (s) => s.id === addApiRes.data.changedStepId
    );
    expect(addedStep?.actionType).toBe('api_call');
    expect(addedStep?.targetElement).toBe('https://hooks.acme.example/v1/events');
    expect(addApiRes.data.analysis.steps.map((s) => s.index)).toEqual([1, 2, 3]);

    // 5. Switch step 1 to api_call
    const step1Id = addApiRes.data.analysis.steps[0].id;
    const switchRes = await api<{
      session: RecordingSession;
      analysis: WorkflowAnalysis;
      summary: string;
      changedStepId?: string;
    }>(`/api/sessions/${sessionId}/copilot-edit`, {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({
        instruction: 'Switch step 1 to REST API GET https://graph.acme.example/v1/messages',
      }),
    });
    expect(switchRes.status).toBe(200);
    expect(switchRes.data.changedStepId).toBe(step1Id);
    expect(switchRes.data.analysis.steps[0].id).toBe(step1Id);
    expect(switchRes.data.analysis.steps[0].actionType).toBe('api_call');
    expect(switchRes.data.analysis.steps[0].targetElement).toBe(
      'https://graph.acme.example/v1/messages'
    );
    expect(switchRes.data.analysis.steps.map((s) => s.index)).toEqual([1, 2, 3]);

    // 6. Arabic Outlook folder update + Arabic approval step + remove last step
    const folderRes = await api<{
      analysis: WorkflowAnalysis;
      changedStepId?: string;
    }>(`/api/sessions/${sessionId}/copilot-edit`, {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({ instruction: 'غير الفولدر الى الفواتير' }),
    });
    expect(folderRes.status).toBe(200);
    const updatedMove = folderRes.data.analysis.steps.find(
      (s) => s.id === folderRes.data.changedStepId
    );
    expect(updatedMove?.targetElement).toContain('الفواتير');

    const arApprovalRes = await api<{
      analysis: WorkflowAnalysis;
      changedStepId?: string;
    }>(`/api/sessions/${sessionId}/copilot-edit`, {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({ instruction: 'أضف بوابة موافقة المدير' }),
    });
    expect(arApprovalRes.status).toBe(200);
    const decisionStep = arApprovalRes.data.analysis.steps.find(
      (s) => s.id === arApprovalRes.data.changedStepId
    );
    expect(decisionStep?.actionType).toBe('decision');
    expect(arApprovalRes.data.analysis.steps.map((s) => s.index)).toEqual([1, 2, 3, 4]);

    const removeLastRes = await api<{
      analysis: WorkflowAnalysis;
    }>(`/api/sessions/${sessionId}/copilot-edit`, {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({ instruction: 'احذف الخطوة الأخيرة' }),
    });
    expect(removeLastRes.status).toBe(200);
    expect(removeLastRes.data.analysis.steps).toHaveLength(3);
    expect(removeLastRes.data.analysis.steps.map((s) => s.index)).toEqual([1, 2, 3]);

    // Audit trail contains session.copilot_edited
    const audits = await db.listAllAuditLogsAsc();
    expect(
      audits.some((a) => a.action === 'session.copilot_edited' && a.resourceId === sessionId)
    ).toBe(true);
  });

  it('keeps Step 2 folder:/sender: metadata tags synchronized and executes compound Arabic/English Copilot edits with attached و conjunctions', async () => {
    // 1. Step 2 inspector-edited metadata tag sync (Defect B) + compound session edit (Defect C)
    const described = await api<{
      session: RecordingSession;
      analysis: WorkflowAnalysis;
    }>('/api/sessions/quick-describe', {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({
        description: 'افتح ايميل مجدي في Outlook وانقله على فولدر Payments',
        autoBuildAgent: false,
      }),
    });
    expect(described.status).toBe(201);
    const sessionId = described.data.session.id;

    // Simulate UnderstandingView inspector saving prefixed metadata tags on Step 2 ObservedStep
    const taggedSteps = described.data.analysis.steps.map((step, idx) => ({
      ...step,
      inputValues:
        idx === 1
          ? ['strategy:outlook_com', 'sender:Majdi', 'folder:Payments', 'scope:latest']
          : ['strategy:outlook_com', 'sender:Majdi'],
    }));
    const patchRes = await api<WorkflowAnalysis>(`/api/sessions/${sessionId}/analysis`, {
      method: 'PATCH',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({ steps: taggedSteps }),
    });
    expect(patchRes.status).toBe(200);

    // Edit folder + sender via Copilot -> MUST replace folder:/sender: prefixed tags cleanly while preserving other tags
    const tagSyncRes = await api<{
      analysis: WorkflowAnalysis;
      changedStepId?: string;
    }>(`/api/sessions/${sessionId}/copilot-edit`, {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({ instruction: 'غير الفولدر إلى الفواتير والمرسل أحمد' }),
    });
    expect(tagSyncRes.status).toBe(200);
    const moveStep2 = tagSyncRes.data.analysis.steps[1];
    expect(moveStep2.inputValues).toContain('strategy:outlook_com');
    expect(moveStep2.inputValues).toContain('scope:latest');
    expect(moveStep2.inputValues).toContain('folder:الفواتير');
    expect(moveStep2.inputValues).toContain('sender:أحمد');
    expect(moveStep2.inputValues).not.toContain('folder:Payments');
    expect(moveStep2.inputValues).not.toContain('sender:Majdi');
    expect(moveStep2.inputValues?.filter((v) => v.startsWith('folder:'))).toHaveLength(1);
    expect(moveStep2.inputValues?.filter((v) => v.startsWith('sender:'))).toHaveLength(1);

    // Compound Arabic session edit: update folder AND insert approval gate before move
    const compoundSessRes = await api<{
      analysis: WorkflowAnalysis;
      summary: string;
      changedStepId?: string;
    }>(`/api/sessions/${sessionId}/copilot-edit`, {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({ instruction: 'غير الفولدر إلى Archive وأضف موافقة قبل النقل' }),
    });
    expect(compoundSessRes.status).toBe(200);
    expect(compoundSessRes.data.analysis.steps).toHaveLength(3);
    const sessApprovalIdx = compoundSessRes.data.analysis.steps.findIndex(
      (s) => s.actionType === 'decision'
    );
    const sessMoveIdx = compoundSessRes.data.analysis.steps.findIndex((s) =>
      s.inputValues?.includes('folder:Archive')
    );
    expect(sessApprovalIdx).toBeGreaterThanOrEqual(0);
    expect(sessMoveIdx).toBeGreaterThan(sessApprovalIdx);
    expect(compoundSessRes.data.analysis.steps[sessApprovalIdx].inputValues).toContain(
      'approval:required'
    );

    // 2. Compound Arabic agent edit with attached و conjunction: "غير الفولدر إلى Invoices وأضف موافقة قبل النقل"
    const quickBuild = await api<{
      session: RecordingSession;
      analysis: WorkflowAnalysis;
      agent: AgentSpec;
    }>('/api/sessions/quick-describe', {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({
        description: 'افتح ايميل مجدي في Outlook وانقله على فولدر Payments',
        autoBuildAgent: true,
      }),
    });
    expect(quickBuild.status).toBe(201);
    const agentId = quickBuild.data.agent.id;
    const preCount = quickBuild.data.agent.blueprint.length;

    const compoundAgentRes = await api<{
      agent: AgentSpec;
      summary: string;
      changedStepId?: string;
    }>(`/api/agents/${agentId}/copilot-edit`, {
      method: 'POST',
      headers: MAKER_A_HEADERS,
      body: JSON.stringify({ instruction: 'غير الفولدر إلى Invoices وأضف موافقة قبل النقل' }),
    });
    expect(compoundAgentRes.status).toBe(200);
    expect(compoundAgentRes.data.agent.blueprint).toHaveLength(preCount + 1);
    expect(compoundAgentRes.data.agent.blueprint.map((s) => s.order)).toEqual(
      compoundAgentRes.data.agent.blueprint.map((_, i) => i + 1)
    );

    const agentMoveIdx = compoundAgentRes.data.agent.blueprint.findIndex(
      (s) => s.actionParams.outlookAction === 'move_email'
    );
    const agentApprovalIdx = compoundAgentRes.data.agent.blueprint.findIndex(
      (s) => s.requiresHumanApproval === true
    );
    expect(agentApprovalIdx).toBeGreaterThanOrEqual(0);
    expect(agentMoveIdx).toBeGreaterThan(agentApprovalIdx);
    expect(compoundAgentRes.data.agent.blueprint[agentMoveIdx].actionParams.targetFolder).toBe(
      'Invoices'
    );
    expect(compoundAgentRes.data.summary).toContain('Invoices');
  });
});


