import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { createApp } from '../app.js';
import { ClonerDatabase, type InternalSettings } from '../db/database.js';
import {
  evaluateStepCondition,
  startAgentRun,
} from '../services/agentRunner.js';
import { synthesizeAgentFromSession } from '../services/agentSynthesizer.js';
import { callStructuredAI, transcribeAudioWithProvider } from '../services/aiProviders.js';
import { signWebhookPayload } from '../services/cryptoService.js';
import {
  buildProductionReadinessReport,
  buildSignedWebhookPayload,
  getSchedulerStatus,
  tickScheduler,
  WEBHOOK_REPLAY_TTL_MS,
  WEBHOOK_TIMESTAMP_WINDOW_MS,
} from '../services/triggerEngine.js';
import { analyzeRecordingSession } from '../services/workflowAnalyzer.js';
import type {
  AgentRun,
  AgentSpec,
  DesktopWorkerJob,
  LiveSandboxState,
  RecordingSession,
  WebhookConfigInfo,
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
    const created = createApp({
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
    db?.close();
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
    const j1 = db.createWorkerJob({
      agentId,
      runId: 'run_fifo_1',
      stepId: 'stp_1',
      platform: 'desktop',
      targetApp: 'FirstApp.exe',
      actionScript: '# step 1',
      maxAttempts: 2,
    });
    const j2 = db.createWorkerJob({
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
    const j2Claim1 = db.claimWorkerJob(j2.id, 'dead-worker-1', 1_000);
    expect(j2Claim1.outcome).toBe('claimed');
    // Reap with future timestamp -> attempt 1/2 re-queues
    const reap1 = db.reapExpiredWorkerJobs(Date.now() + 5_000);
    expect(reap1.requeuedIds).toContain(j2.id);
    expect(db.getWorkerJob(j2.id)?.status).toBe('queued');

    // Second attempt expires -> hits maxAttempts=2 -> permanently failed
    const j2Claim2 = db.claimWorkerJob(j2.id, 'dead-worker-2', 1_000);
    expect(j2Claim2.outcome).toBe('claimed');
    const reap2 = db.reapExpiredWorkerJobs(Date.now() + 10_000);
    expect(reap2.failedJobs.some((j) => j.id === j2.id)).toBe(true);
    expect(db.getWorkerJob(j2.id)?.status).toBe('failed');

    // Deleting the agent cleans up its orphan worker jobs
    const delRes = await api(`/api/agents/${agentId}`, {
      method: 'DELETE',
      headers: ADMIN_A_HEADERS,
    });
    expect(delRes.status).toBe(204);
    expect(db.getWorkerJob(j1.id)).toBeNull();
    expect(db.getWorkerJob(j2.id)).toBeNull();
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

    const refreshedRun1 = db.getAgentRun(run1.id)!;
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

    const refreshedRun2 = db.getAgentRun(run2.id)!;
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
    db.saveAgentRun(staleRun, {
      deadlineAt: new Date(Date.now() - 10_000).toISOString(),
      waitingJobId: null,
    });
    expect(db.reconcileStaleRuns('Crash recovery')).toBeGreaterThanOrEqual(1);
    const recovered = db.getAgentRun('run_crashed_orphan')!;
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
    const timeoutAgent = db.updateAgent(agentId, {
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
    })!;
    const timedOutRun = await startAgentRun(
      db,
      timeoutAgent,
      { mode: 'dry_run', inputs: {} },
      db.getInternalSettings(),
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
    expect(db.getRunRuntimeState(testHook.data.run.id)?.initiatedById).toBe('usr_admin_alpha');

    // 6. Scheduler DB-persisted fire deduplication across repeated ticks in the same minute
    db.updateAgent(agent.id, {
      status: 'active',
      environment: 'production',
      trigger: { type: 'schedule', description: 'Every min', cronExpression: '* * * * *', enabled: true },
    });
    const fixedDate = new Date(2026, 11, 26, 14, 15, 0);
    const firstTick = await tickScheduler(db, fixedDate);
    expect(firstTick).toContain(agent.id);
    const secondTickSameMinute = await tickScheduler(db, fixedDate);
    expect(secondTickSameMinute).not.toContain(agent.id);
    const status = getSchedulerStatus(db);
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
    const sesForTx = db.createSession({ title: 'Tx Atomicity Session', platform: 'desktop' });
    db.replaceTranscriptSegments(sesForTx.id, [
      { startMs: 0, endMs: 1000, text: 'Initial committed segment' },
    ]);
    expect(() => {
      db.transaction(() => {
        db.replaceTranscriptSegments(sesForTx.id, [
          { startMs: 0, endMs: 1000, text: 'Uncommitted segment' },
        ]);
        throw new Error('simulated mid-tx failure');
      });
    }).toThrow('simulated mid-tx failure');
    expect(db.listTranscriptSegments(sesForTx.id)[0]?.text).toBe('Initial committed segment');

    // 5. answerQuestion resolves ONLY 1 linked ambiguity, NOT every ambiguity in the same category
    const ambSession = db.createSession({ title: 'Ambiguity Link Test', platform: 'desktop' });
    db.saveAnalysis({
      ...localAnalysis,
      id: 'ana_amb_test',
      sessionId: ambSession.id,
      ambiguities: [
        { id: 'amb_1', category: 'edge_case', summary: 'First edge case', severity: 'high', resolved: false },
        { id: 'amb_2', category: 'edge_case', summary: 'Second edge case', severity: 'high', resolved: false },
      ],
    });
    const qs = db.replaceQuestions(ambSession.id, [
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
    db.answerQuestion(ambSession.id, qs[0].id, 'Retry once.');
    const afterAnswer = db.getAnalysis(ambSession.id)!;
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
    db.updateSettings({ activeProvider: 'gemini', privacyMode: 'redacted_cloud' });
    const degradedReport = buildProductionReadinessReport(db);
    expect(degradedReport.checks.find((c) => c.id === 'ai_and_email_runtime')?.status).toBe('warn');
    expect(degradedReport.scorePercent).toBeLessThan(80);
    db.updateSettings({ activeProvider: 'local', privacyMode: 'local_only' });
  });
});
