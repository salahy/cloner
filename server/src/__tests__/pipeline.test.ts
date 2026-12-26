import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import dns from 'node:dns';
import { createApp } from '../app.js';
import { ClonerDatabase } from '../db/database.js';
import { decryptSecret, signWebhookPayload } from '../services/cryptoService.js';
import { assertSafeOutboundUrlAsync } from '../services/securityMiddleware.js';
import {
  buildSignedWebhookPayload,
  matchesCronExpression,
  startScheduler,
  stopScheduler,
  tickScheduler,
} from '../services/triggerEngine.js';
import type {
  AgentArchetypeTemplate,
  AgentChatMessage,
  AgentKnowledgeDoc,
  AgentMemoryItem,
  AgentRun,
  AgentSpec,
  AuditLogEntry,
  AuditVerificationResult,
  AuthSessionState,
  AuthUser,
  ClarificationQuestion,
  DemoPresetInfo,
  DesktopWorkerJob,
  EnterpriseConnector,
  ExportBundle,
  GovernancePolicy,
  LiveSandboxState,
  McpDiscoveryResult,
  McpToolCallResult,
  PendingApprovalItem,
  ProductionReadinessReport,
  ProviderSettings,
  RecordingSession,
  RecordingSessionSummary,
  SchedulerStatus,
  SecurityGovernanceConfig,
  WebhookConfigInfo,
  WorkflowAnalysis,
} from '@cloner/shared';

const MAKER_HEADERS = {
  'X-Echoform-Actor-Id': 'usr_maya_chen',
  'X-Echoform-Actor-Name': 'Maya Chen',
  'X-Echoform-Actor-Role': 'maker',
};

const CHECKER_HEADERS = {
  'X-Echoform-Actor-Id': 'usr_david_alvarez',
  'X-Echoform-Actor-Name': 'David Alvarez',
  'X-Echoform-Actor-Role': 'checker',
};

const ADMIN_HEADERS = {
  'X-Echoform-Actor-Id': 'usr_nadia_khoury',
  'X-Echoform-Actor-Name': 'Nadia Khoury',
  'X-Echoform-Actor-Role': 'admin',
};

const AUDITOR_HEADERS = {
  'X-Echoform-Actor-Id': 'usr_auditor_test',
  'X-Echoform-Actor-Name': 'Samira Auditor',
  'X-Echoform-Actor-Role': 'auditor',
};

describe('Echoform Full Enterprise & Multi-Platform Pipeline Integration Tests', () => {
  let server: Server | undefined;
  let db!: ClonerDatabase;
  let baseUrl: string;
  let tempUploadsDir: string;
  let prevAuthMode: string | undefined;
  let prevHost: string | undefined;

  beforeAll(async () => {
    prevAuthMode = process.env.ECHOFORM_AUTH_MODE;
    prevHost = process.env.HOST;
    process.env.ECHOFORM_AUTH_MODE = 'demo_hybrid';
    process.env.HOST = '127.0.0.1';

    tempUploadsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'echoform-test-uploads-'));
    const created = await createApp({
      dbPath: ':memory:',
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

  async function api<T>(pathname: string, init?: RequestInit): Promise<{ status: number; data: T }> {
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

  it('reports Echoform health, seeded enterprise connectors, and local_only privacy with secret masking', async () => {
    const health = await api<{
      ok: boolean;
      brand: string;
      activeProvider: string;
      connectorCount: number;
      pendingApprovalCount: number;
    }>('/api/health');
    expect(health.status).toBe(200);
    expect(health.data.ok).toBe(true);
    expect(health.data.brand).toBe('Echoform');
    expect(health.data.activeProvider).toBe('local');
    expect(health.data.connectorCount).toBe(7);
    expect(health.data.pendingApprovalCount).toBe(0);

    const updated = await api<ProviderSettings>('/api/settings', {
      method: 'PATCH',
      headers: ADMIN_HEADERS,
      body: JSON.stringify({
        geminiApiKey: 'test-secret-gemini-key-999',
        privacyMode: 'redacted_cloud',
      }),
    });
    expect(updated.status).toBe(200);
    expect(updated.data.hasGeminiKey).toBe(true);
    expect(updated.data.privacyMode).toBe('redacted_cloud');
    expect(JSON.stringify(updated.data)).not.toContain('test-secret-gemini-key-999');

    // Reset back to local_only for deterministic local pipeline tests
    await api('/api/settings', {
      method: 'PATCH',
      headers: ADMIN_HEADERS,
      body: JSON.stringify({ activeProvider: 'local', privacyMode: 'local_only' }),
    });
  });

  it('runs the full Bank Wire Ops enterprise lifecycle: Demo -> Analyze -> Interview -> Handoff -> Synthesize -> Four-Eyes Dry-Run & LIVE Bank Sandbox Mutations -> Promotion -> Egress Block -> Audit Chain Verify', async () => {
    // 1. List presets & create Bank Wire Ops demo session
    const presets = await api<DemoPresetInfo[]>('/api/sessions/demos/presets');
    expect(presets.status).toBe(200);
    expect(presets.data.map((p) => p.id)).toContain('bank_wire_ops');

    const seeded = await api<RecordingSession>('/api/sessions/demos', {
      method: 'POST',
      headers: MAKER_HEADERS,
      body: JSON.stringify({ presetId: 'bank_wire_ops' }),
    });
    expect(seeded.status).toBe(201);
    const sessionId = seeded.data.id;
    expect(seeded.data.recordedBy).toBe('Maya Chen');
    expect(seeded.data.media.length).toBeGreaterThanOrEqual(4);
    expect(seeded.data.transcript.length).toBeGreaterThanOrEqual(3);
    expect(seeded.data.markers.length).toBeGreaterThanOrEqual(3);

    // Verify uploaded SVG keyframes and WAV audio actually serve via /uploads
    const firstKeyframe = seeded.data.media.find((m) => m.kind === 'keyframe');
    const voiceAsset = seeded.data.media.find((m) => m.kind === 'voice_audio');
    expect(firstKeyframe).toBeDefined();
    expect(voiceAsset).toBeDefined();

    const kfRes = await fetch(`${baseUrl}${firstKeyframe!.url}`);
    expect(kfRes.status).toBe(200);
    const wavRes = await fetch(`${baseUrl}${voiceAsset!.url}`);
    expect(wavRes.status).toBe(200);
    const wavBuf = Buffer.from(await wavRes.arrayBuffer());
    expect(wavBuf.subarray(0, 4).toString('ascii')).toBe('RIFF');

    // 2. Stage 2: Analyze multimodal recording + voice
    const analyzed = await api<{ session: RecordingSession; analysis: WorkflowAnalysis }>(
      `/api/sessions/${sessionId}/analyze`,
      { method: 'POST', headers: MAKER_HEADERS }
    );
    expect(analyzed.status).toBe(200);
    expect(analyzed.data.analysis.steps.length).toBeGreaterThanOrEqual(3);
    expect(analyzed.data.analysis.detectedApps.length).toBeGreaterThanOrEqual(2);
    expect(analyzed.data.analysis.ambiguities.length).toBeGreaterThanOrEqual(2);

    // Edit step title and verify persistence
    const editedSteps = [...analyzed.data.analysis.steps];
    editedSteps[0] = { ...editedSteps[0], title: 'Open Outlook Desktop Wire Alert Inbox' };
    const patchedAnalysis = await api<WorkflowAnalysis>(`/api/sessions/${sessionId}/analysis`, {
      method: 'PATCH',
      body: JSON.stringify({ steps: editedSteps }),
    });
    expect(patchedAnalysis.status).toBe(200);
    expect(patchedAnalysis.data.steps[0].title).toBe('Open Outlook Desktop Wire Alert Inbox');

    // 3. Stage 3: Generate Clarifying Questions & submit text + voice answers
    const genQ = await api<{ questions: ClarificationQuestion[]; readinessPercent: number }>(
      `/api/sessions/${sessionId}/interview/generate`,
      { method: 'POST', body: JSON.stringify({}) }
    );
    expect(genQ.status).toBe(200);
    expect(genQ.data.questions.length).toBeGreaterThanOrEqual(4);

    for (let i = 0; i < genQ.data.questions.length; i++) {
      const q = genQ.data.questions[i];
      if (i === 0) {
        const fd = new FormData();
        fd.append(
          'audio',
          new Blob([Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ')], { type: 'audio/wav' }),
          'voice.wav'
        );
        fd.append(
          'transcriptFallback',
          'Run every weekday at 9:00 AM and whenever a wire exception email arrives.'
        );
        const voiceAns = await api<{
          question: ClarificationQuestion;
          transcribedText: string;
          readinessPercent: number;
        }>(`/api/sessions/${sessionId}/interview/${q.id}/voice`, {
          method: 'POST',
          body: fd,
        });
        expect(voiceAns.status).toBe(200);
        expect(voiceAns.data.question.answer).toContain('weekday');
        expect(voiceAns.data.question.answerAudioUrl).toContain('/uploads/');
      } else {
        const answerText =
          q.category === 'identity'
            ? 'WireGuard Ops Sentinel'
            : q.category === 'approval_gate'
              ? 'Always require maker-checker human approval before sending escalation emails or releasing holds over $25,000.'
              : q.suggestedOptions[0] ?? 'Follow bank SOP and notify ops manager on exceptions.';
        const ans = await api<{
          question: ClarificationQuestion;
          readinessPercent: number;
        }>(`/api/sessions/${sessionId}/interview/${q.id}/answer`, {
          method: 'POST',
          body: JSON.stringify({ answer: answerText }),
        });
        expect(ans.status).toBe(200);
        expect(ans.data.question.answer).toBe(answerText);
      }
    }

    // Request Round 2 follow-up questions
    const followUp = await api<{ questions: ClarificationQuestion[]; readinessPercent: number }>(
      `/api/sessions/${sessionId}/interview/generate`,
      { method: 'POST', body: JSON.stringify({ followUp: true }) }
    );
    expect(followUp.status).toBe(200);
    expect(followUp.data.questions.length).toBeGreaterThanOrEqual(genQ.data.questions.length);

    // 3b. Handoff Capture -> Workforce with SHA-256 package digest & PII redaction count
    const handoffRes = await api<RecordingSession>(`/api/sessions/${sessionId}/handoff`, {
      method: 'POST',
      headers: MAKER_HEADERS,
      body: JSON.stringify({ redactionApplied: true, notes: 'Ready for Treasury Workforce build' }),
    });
    expect(handoffRes.status).toBe(200);
    expect(handoffRes.data.status).toBe('handed_off');
    expect(handoffRes.data.handoff?.handedOffBy).toBe('Maya Chen');
    expect(handoffRes.data.handoff?.packageDigestSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(handoffRes.data.handoff?.redactedFieldCount).toBeGreaterThan(0);

    // 4. Stage 4: Synthesize Named AI Agent bound to live enterprise connectors
    const synth = await api<{ agent: AgentSpec; session: RecordingSession }>(
      `/api/agents/synthesize/${sessionId}`,
      {
        method: 'POST',
        headers: MAKER_HEADERS,
        body: JSON.stringify({
          customName: 'WireGuard Ops Sentinel',
          customNotes: 'Strictly verify SWIFT reference numbers before escalating.',
        }),
      }
    );
    expect(synth.status).toBe(201);
    const agent = synth.data.agent;
    expect(agent.name).toBe('WireGuard Ops Sentinel');
    expect(agent.environment).toBe('draft');
    expect(agent.createdBy).toBe('Maya Chen');
    expect(agent.blueprint.length).toBeGreaterThanOrEqual(5);
    expect(agent.blueprint[0].capability).toBe('email.read');
    expect(agent.blueprint.every((s) => Boolean(s.connectorId))).toBe(true);
    expect(agent.tools.every((t) => Boolean(t.connectorId))).toBe(true);
    expect(agent.blueprint.some((s) => s.capability === 'desktop.action')).toBe(true);
    expect(agent.blueprint.some((s) => s.capability === 'spreadsheet.ops')).toBe(true);
    expect(agent.blueprint.some((s) => s.capability === 'browser.automate')).toBe(true);
    expect(agent.blueprint.some((s) => s.capability === 'email.send')).toBe(true);

    // 4b. Lifecycle Promotion Gate (Four-Eyes): Maker blocked from production, Checker succeeds!
    const promoteToStaging = await api<AgentSpec>(`/api/agents/${agent.id}/promote`, {
      method: 'POST',
      headers: MAKER_HEADERS,
      body: JSON.stringify({ targetEnvironment: 'staging' }),
    });
    expect(promoteToStaging.status).toBe(200);
    expect(promoteToStaging.data.environment).toBe('staging');

    const makerProdBlocked = await api<{ error: string }>(`/api/agents/${agent.id}/promote`, {
      method: 'POST',
      headers: MAKER_HEADERS,
      body: JSON.stringify({ targetEnvironment: 'production' }),
    });
    expect(makerProdBlocked.status).toBe(403);
    expect(makerProdBlocked.data.error).toContain('Four-Eyes');

    const checkerProdApproved = await api<AgentSpec>(`/api/agents/${agent.id}/promote`, {
      method: 'POST',
      headers: CHECKER_HEADERS,
      body: JSON.stringify({ targetEnvironment: 'production' }),
    });
    expect(checkerProdApproved.status).toBe(200);
    expect(checkerProdApproved.data.environment).toBe('production');
    expect(checkerProdApproved.data.approvedBy).toBe('David Alvarez');

    // 5. Run Agent in Dry-Run mode -> Test Four-Eyes Self-Approval Block -> Checker Approve -> Complete!
    const runInputs: Record<string, unknown> = {};
    for (const input of agent.inputs) {
      runInputs[input.name] = input.exampleValue ?? 'TEST-VALUE';
    }
    const runStart = await api<AgentRun>(`/api/agents/${agent.id}/runs`, {
      method: 'POST',
      headers: MAKER_HEADERS,
      body: JSON.stringify({ mode: 'dry_run', inputs: runInputs }),
    });
    expect(runStart.status).toBe(201);
    expect(runStart.data.status).toBe('awaiting_approval');
    expect(runStart.data.initiatedBy).toBe('Maya Chen');

    // Verify pending approvals inbox lists this paused step
    const pendingList = await api<PendingApprovalItem[]>('/api/agents/approvals/pending');
    expect(pendingList.status).toBe(200);
    expect(pendingList.data.some((p) => p.runId === runStart.data.id)).toBe(true);

    // Maker self-approval MUST be blocked with 403!
    const selfApprove = await api<{ error: string }>(
      `/api/agents/${agent.id}/runs/${runStart.data.id}/approve`,
      {
        method: 'POST',
        headers: MAKER_HEADERS,
        body: JSON.stringify({ approved: true, note: 'Attempting self-approval' }),
      }
    );
    expect(selfApprove.status).toBe(403);
    expect(selfApprove.data.error).toContain('Four-Eyes Separation of Duties');

    // Independent Checker countersigns all dual-control gates!
    let currentRun = runStart.data;
    let safetyCounter = 0;
    while (currentRun.status === 'awaiting_approval' && safetyCounter < 10) {
      const approved = await api<AgentRun>(
        `/api/agents/${agent.id}/runs/${currentRun.id}/approve`,
        {
          method: 'POST',
          headers: CHECKER_HEADERS,
          body: JSON.stringify({
            approved: true,
            note: 'Verified against CoreBank ledger by VP Treasury Control.',
          }),
        }
      );
      expect(approved.status).toBe(200);
      currentRun = approved.data;
      safetyCounter++;
    }
    expect(currentRun.status).toBe('completed');
    expect(currentRun.steps.every((s) => s.status === 'completed' || s.status === 'skipped')).toBe(true);
    expect(
      currentRun.steps.some(
        (s) =>
          s.approvalDecision?.decidedBy === 'David Alvarez' &&
          Boolean(s.approvalDecision?.signatureHash)
      )
    ).toBe(true);

    // Verify dry_run did NOT mutate the live Meridian Bank sandbox!
    const sandboxAfterDry = await api<LiveSandboxState>('/api/sandbox-systems/state');
    expect(sandboxAfterDry.status).toBe(200);
    expect(sandboxAfterDry.data.wires.find((w) => w.wireRef === 'WR-88412')?.status).toBe('UNRECONCILED');
    expect(sandboxAfterDry.data.complianceCases.length).toBe(0);

    // 5b. RUN IN LIVE MODE -> Verify REAL SQLite Mutations across ALL 4 Meridian Bank Sandbox Systems!
    const liveStart = await api<AgentRun>(`/api/agents/${agent.id}/runs`, {
      method: 'POST',
      headers: MAKER_HEADERS,
      body: JSON.stringify({
        mode: 'live',
        inputs: { ...runInputs, reference_id: 'WR-88412' },
      }),
    });
    expect(liveStart.status).toBe(201);
    let liveRun = liveStart.data;
    let liveLoop = 0;
    while (liveRun.status === 'awaiting_approval' && liveLoop < 10) {
      const approved = await api<AgentRun>(
        `/api/agents/${agent.id}/runs/${liveRun.id}/approve`,
        {
          method: 'POST',
          headers: CHECKER_HEADERS,
          body: JSON.stringify({ approved: true, note: 'Live dual-control sign-off' }),
        }
      );
      expect(approved.status).toBe(200);
      liveRun = approved.data;
      liveLoop++;
    }
    expect(liveRun.status).toBe('completed');

    const sandboxAfterLive = await api<LiveSandboxState>('/api/sandbox-systems/state');
    expect(sandboxAfterLive.status).toBe(200);
    // 1. Exchange Mail: WR-88412 inbox alert marked read + escalation email persisted in Sent folder
    expect(sandboxAfterLive.data.mails.find((m) => m.id === 'mail_wr88412')?.read).toBe(true);
    expect(sandboxAfterLive.data.mails.some((m) => m.folder === 'sent')).toBe(true);
    // 2. CoreBank Nostro Ledger: WR-88412 mutated from UNRECONCILED -> HOLD_PLACED with HLD-2026-...
    const mutatedWire = sandboxAfterLive.data.wires.find((w) => w.wireRef === 'WR-88412');
    expect(mutatedWire?.status).toBe('HOLD_PLACED');
    expect(mutatedWire?.holdReference).toMatch(/^HLD-2026-/);
    // 3. Reconciliation Workbook: WR-88412 row appended with ESCALATED & thresholdExceeded=true
    const newRecon = sandboxAfterLive.data.reconEntries.find((r) => r.wireRef === 'WR-88412');
    expect(newRecon?.status).toBe('ESCALATED');
    expect(newRecon?.thresholdExceeded).toBe(true);
    // 4. Compliance Portal: EXC-2026-... case filed!
    expect(sandboxAfterLive.data.complianceCases.length).toBeGreaterThanOrEqual(1);
    expect(sandboxAfterLive.data.complianceCases[0].caseId).toMatch(/^EXC-2026-/);
    expect(sandboxAfterLive.data.complianceCases[0].wireRef).toBe('WR-88412');

    // Reset live sandbox & verify clean UNRECONCILED baseline
    const resetRes = await api<LiveSandboxState>('/api/sandbox-systems/reset', {
      method: 'POST',
      headers: ADMIN_HEADERS,
    });
    expect(resetRes.status).toBe(200);
    expect(resetRes.data.wires.find((w) => w.wireRef === 'WR-88412')?.status).toBe('UNRECONCILED');
    expect(resetRes.data.complianceCases.length).toBe(0);

    // 5c. Policy-as-Code Egress Domain Block test
    const badEgressStart = await api<AgentRun>(`/api/agents/${agent.id}/runs`, {
      method: 'POST',
      headers: MAKER_HEADERS,
      body: JSON.stringify({
        mode: 'dry_run',
        inputs: { ...runInputs, recipient_email: 'leak@untrusted-external.org' },
      }),
    });
    let egressRun = badEgressStart.data;
    let egressLoop = 0;
    while (egressRun.status === 'awaiting_approval' && egressLoop < 10) {
      const nextStep = await api<AgentRun>(
        `/api/agents/${agent.id}/runs/${egressRun.id}/approve`,
        {
          method: 'POST',
          headers: CHECKER_HEADERS,
          body: JSON.stringify({ approved: true }),
        }
      );
      egressRun = nextStep.data;
      egressLoop++;
    }
    expect(egressRun.status).toBe('failed');
    expect(egressRun.summary).toContain('Egress Policy');

    // 5d. Rejection path on a second run
    const runRejectStart = await api<AgentRun>(`/api/agents/${agent.id}/runs`, {
      method: 'POST',
      headers: MAKER_HEADERS,
      body: JSON.stringify({ mode: 'dry_run', inputs: runInputs }),
    });
    expect(runRejectStart.data.status).toBe('awaiting_approval');
    const rejected = await api<AgentRun>(
      `/api/agents/${agent.id}/runs/${runRejectStart.data.id}/approve`,
      {
        method: 'POST',
        headers: CHECKER_HEADERS,
        body: JSON.stringify({ approved: false, note: 'Amount mismatch still pending audit.' }),
      }
    );
    expect(rejected.status).toBe(200);
    expect(rejected.data.status).toBe('cancelled');

    // 6. Verify all 5 Export formats
    const formats: ExportBundle['format'][] = [
      'json',
      'node_script',
      'mcp_tool',
      'prompt_spec',
      'sop_markdown',
    ];
    for (const format of formats) {
      const exp = await api<ExportBundle>(`/api/agents/${agent.id}/export?format=${format}`);
      expect(exp.status).toBe(200);
      expect(exp.data.content.length).toBeGreaterThan(100);
      expect(exp.data.filename.length).toBeGreaterThan(3);
    }

    // 7. Admin Portal: Connectors CRUD + Secret Masking + Test + Policies + Security + Hash-Chained Audit Verify
    const connectors = await api<EnterpriseConnector[]>('/api/admin/connectors');
    expect(connectors.status).toBe(200);
    expect(connectors.data.length).toBe(7);

    const createdConn = await api<EnterpriseConnector>('/api/admin/connectors', {
      method: 'POST',
      headers: ADMIN_HEADERS,
      body: JSON.stringify({
        name: 'Custom SWIFT Alliance Gateway',
        vendor: 'SWIFT',
        category: 'mcp_custom',
        description: 'Custom test connector for secret masking verification',
        capabilities: ['http.request'],
        riskTier: 'HIGH_RISK_APPROVAL',
        authType: 'vault_api_key',
        endpointUrl: 'https://swift-gw.meridianbank.internal/api',
        vaultSecretPath: 'vault://secret/meridian/swift-gw',
        secretValue: 'ultra-secret-swift-token-xyz',
      }),
    });
    expect(createdConn.status).toBe(201);
    expect(createdConn.data.hasSecretConfigured).toBe(true);
    expect(JSON.stringify(createdConn.data)).not.toContain('ultra-secret-swift-token-xyz');

    const testSandboxConn = await api<{
      ok: boolean;
      latencyMs: number;
      status: string;
      message: string;
      connector: EnterpriseConnector;
    }>('/api/admin/connectors/conn_corebank_ledger/test', {
      method: 'POST',
      headers: ADMIN_HEADERS,
    });
    expect(testSandboxConn.status).toBe(200);
    expect(testSandboxConn.data.ok).toBe(true);
    expect(testSandboxConn.data.status).toBe('sandbox_live');

    const delConn = await api(`/api/admin/connectors/${createdConn.data.id}`, {
      method: 'DELETE',
      headers: ADMIN_HEADERS,
    });
    expect(delConn.status).toBe(204);

    const policies = await api<GovernancePolicy[]>('/api/admin/policies');
    expect(policies.status).toBe(200);
    expect(policies.data.length).toBe(5);

    const updatedPolicy = await api<GovernancePolicy>('/api/admin/policies/pol_maker_checker_wire', {
      method: 'PATCH',
      headers: ADMIN_HEADERS,
      body: JSON.stringify({ thresholdAmount: 25000 }),
    });
    expect(updatedPolicy.status).toBe(200);

    const secCfg = await api<SecurityGovernanceConfig>('/api/admin/security');
    expect(secCfg.status).toBe(200);
    expect(secCfg.data.fourEyesEnforced).toBe(true);

    const auditEntries = await api<AuditLogEntry[]>('/api/admin/audit?limit=100', {
      headers: ADMIN_HEADERS,
    });
    expect(auditEntries.status).toBe(200);
    expect(auditEntries.data.length).toBeGreaterThanOrEqual(8);

    const verify = await api<AuditVerificationResult>('/api/admin/audit/verify', {
      headers: ADMIN_HEADERS,
    });
    expect(verify.status).toBe(200);
    expect(verify.data.valid).toBe(true);
    expect(verify.data.checkedEntries).toBe(verify.data.totalEntries);
    expect(verify.data.headHash).toMatch(/^[a-f0-9]{64}$/);
  });

  it('handles custom uploaded screen/voice recordings, custom step markers, and cascade deletion cleanly', async () => {
    const created = await api<RecordingSession>('/api/sessions', {
      method: 'POST',
      body: JSON.stringify({
        title: 'Custom Desktop Invoice Email Flow',
        description: 'Open local PDF invoice, copy amount to Excel, send Outlook email to AP.',
        platform: 'desktop',
      }),
    });
    expect(created.status).toBe(201);
    const sid = created.data.id;

    // Upload fake keyframe + audio blob
    const kfForm = new FormData();
    kfForm.append('file', new Blob(['<svg xmlns="http://www.w3.org/2000/svg"/>'], { type: 'image/svg+xml' }), 'frame-1.svg');
    kfForm.append('kind', 'keyframe');
    kfForm.append('timestampMs', '2500');
    kfForm.append('label', 'Outlook Compose');
    const kfUpload = await api<{ id: string; url: string }>(`/api/sessions/${sid}/media`, {
      method: 'POST',
      body: kfForm,
    });
    expect(kfUpload.status).toBe(201);

    // Add transcript & marker
    await api(`/api/sessions/${sid}/transcript`, {
      method: 'POST',
      body: JSON.stringify({
        segments: [
          {
            startMs: 0,
            endMs: 5000,
            text: 'First I open Outlook desktop and download the vendor PDF invoice from accounts@vendor.com.',
            source: 'manual',
          },
          {
            startMs: 5000,
            endMs: 11000,
            text: 'Then I open Excel to verify the PO total and send an approval email to finance@bank.local if over $5000.',
            source: 'manual',
          },
        ],
      }),
    });

    await api(`/api/sessions/${sid}/markers`, {
      method: 'POST',
      body: JSON.stringify({
        timestampMs: 2500,
        label: 'Opened Outlook Desktop',
        appContext: 'Outlook Desktop',
        keyframeUrl: kfUpload.data.url,
      }),
    });

    const analysisRes = await api<{ session: RecordingSession; analysis: WorkflowAnalysis }>(
      `/api/sessions/${sid}/analyze`,
      { method: 'POST' }
    );
    expect(analysisRes.status).toBe(200);
    expect(analysisRes.data.analysis.detectedApps.some((a) => a.category === 'email')).toBe(true);
    expect(analysisRes.data.analysis.detectedApps.some((a) => a.category === 'spreadsheet')).toBe(true);

    // Confirm session appears in list
    const listBefore = await api<RecordingSessionSummary[]>('/api/sessions');
    expect(listBefore.data.some((s) => s.id === sid)).toBe(true);

    // Delete session and confirm uploaded file is cleaned up
    const del = await api(`/api/sessions/${sid}`, { method: 'DELETE' });
    expect(del.status).toBe(204);

    const listAfter = await api<RecordingSessionSummary[]>('/api/sessions');
    expect(listAfter.data.some((s) => s.id === sid)).toBe(false);
  });

  // =========================================================================
  // Echoform v3: Production Security, Auth, Universal Agents, MCP, RAG,
  // Sandboxed code.transform, Multi-Agent Delegation, HMAC Webhooks & Probes
  // =========================================================================

  it('encrypts API keys, connector secrets, and webhook secrets at rest with AES-256-GCM (zero plaintext in raw SQLite)', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'echoform-enc-test-'));
    const sqliteFile = path.join(tempDir, 'encrypted.sqlite');
    const uploadsDir = path.join(tempDir, 'uploads');

    const fileDb = await ClonerDatabase.open({ dbPath: sqliteFile, uploadsDir });
    const plainGemini = 'AIzaSyTestPlaintextSecretKey1234567890';
    const plainConnSecret = 'sk-connector-super-secret-value-987654';
    const plainWebhookSecret = 'whsec_plain_secret_should_never_appear_raw_abc123';

    try {
      await fileDb.updateSettings({
        geminiApiKey: plainGemini,
        smtpPass: 'smtp-secret-pass-555',
      });

      const conn = await fileDb.createConnector({
        name: 'Encrypted Vault Test Connector',
        vendor: 'TestCorp',
        category: 'mcp_custom',
        description: 'Verifies AES-256-GCM encryption at rest',
        capabilities: ['mcp.call'],
        riskTier: 'READ_ONLY',
        authType: 'mcp_bearer',
        endpointUrl: '/api/mcp/demo',
        vaultSecretPath: 'vault://secret/test/enc',
        secretValue: plainConnSecret,
      });

      const agent = await fileDb.saveAgent({
        id: 'agt_enc_test',
        sessionId: 'universal',
        name: 'Encryption Audit Agent',
        codename: 'encryption-audit-agent',
        tagline: 'Test agent',
        description: 'Test agent',
        archetype: 'mcp_specialist',
        avatarColor: '#1D6F52',
        avatarInitials: 'EA',
        version: 1,
        status: 'active',
        environment: 'draft',
        targetPlatform: 'cross-platform',
        persona: { role: 'Tester', tone: 'Concise', communicationStyle: 'Direct' },
        systemPrompt: 'Test prompt',
        trigger: { type: 'webhook', description: 'Webhook', enabled: true },
        inputs: [],
        tools: [],
        blueprint: [],
        guardrails: [],
        edgeCaseRules: [],
        successCriteria: [],
        providerUsed: 'local',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      await fileDb.upsertWebhookConfig(agent.id, {
        enabled: true,
        plainSecret: plainWebhookSecret,
      });

      // Verify transparent decryption through ClonerDatabase APIs
      const loadedSettings = await fileDb.getInternalSettings();
      expect(loadedSettings.geminiApiKey).toBe(plainGemini);
      expect(loadedSettings.smtpPass).toBe('smtp-secret-pass-555');
      expect(await fileDb.getConnectorDecryptedSecret(conn.id)).toBe(plainConnSecret);
      expect(await fileDb.getWebhookSecretDecrypted(agent.id)).toBe(plainWebhookSecret);
      // Verify legacy plaintext decryption compatibility
      expect(decryptSecret('legacy-unencrypted-token')).toBe('legacy-unencrypted-token');

      await fileDb.close();

      // Open raw SQLite directly and verify enc:v1: ciphertext and ZERO plaintext leaks!
      const rawDb = new DatabaseSync(sqliteFile);
      const settingsRow = rawDb
        .prepare('SELECT gemini_api_key, smtp_pass FROM settings WHERE id = 1')
        .get() as Record<string, string>;
      const connRow = rawDb
        .prepare('SELECT secret_value FROM connectors WHERE id = ?')
        .get(conn.id) as Record<string, string>;
      const hookRow = rawDb
        .prepare('SELECT secret_encrypted FROM agent_webhooks WHERE agent_id = ?')
        .get(agent.id) as Record<string, string>;
      rawDb.close();

      expect(settingsRow.gemini_api_key).toMatch(/^enc:v1:[0-9a-f]{24}:[0-9a-f]{32}:[0-9a-f]+$/);
      expect(settingsRow.smtp_pass).toMatch(/^enc:v1:/);
      expect(connRow.secret_value).toMatch(/^enc:v1:/);
      expect(hookRow.secret_encrypted).toMatch(/^enc:v1:/);

      expect(settingsRow.gemini_api_key).not.toContain(plainGemini);
      expect(connRow.secret_value).not.toContain(plainConnSecret);
      expect(hookRow.secret_encrypted).not.toContain(plainWebhookSecret);

      const rawFileString = fs.readFileSync(sqliteFile).toString('utf8');
      expect(rawFileString).not.toContain(plainGemini);
      expect(rawFileString).not.toContain(plainConnSecret);
      expect(rawFileString).not.toContain(plainWebhookSecret);
    } finally {
      try {
        fileDb.close();
      } catch {
        // already closed
      }
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('enforces scrypt login, signed HttpOnly cookies (taking precedence over spoofed headers), Admin RBAC user creation, and enforced auth mode', async () => {
    // 1. Verify strict HTTP security headers are returned on responses
    const healthRaw = await fetch(`${baseUrl}/api/health`);
    expect(healthRaw.headers.get('x-content-type-options')).toBe('nosniff');
    expect(healthRaw.headers.get('x-frame-options')).toBe('DENY');
    expect(healthRaw.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
    expect(healthRaw.headers.get('x-powered-by')).toBeNull();

    // 2. Reject invalid password with 401
    const badLogin = await api<{ error: string }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({
        email: 'nadia.khoury@meridianbank.internal',
        password: 'WrongPassword!',
      }),
    });
    expect(badLogin.status).toBe(401);

    // 3. Valid scrypt login as Admin Nadia Khoury sets signed HttpOnly cookie
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'nadia.khoury@meridianbank.internal',
        password: 'EchoformDemo2026!',
      }),
    });
    expect(loginRes.status).toBe(200);
    const setCookie = loginRes.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain('echoform_session=');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');

    const adminCookiePair = setCookie.split(';')[0];
    const loginBody = (await loginRes.json()) as AuthSessionState;
    expect(loginBody.authenticated).toBe(true);
    expect(loginBody.encryptionAtRest).toBe(true);
    expect(loginBody.user.role).toBe('admin');

    // 4. Signed cookie ALWAYS takes precedence over spoofed X-Echoform-Actor-* headers!
    const meWithSpoofedHeaders = await api<AuthSessionState>('/api/auth/me', {
      headers: {
        Cookie: adminCookiePair,
        ...MAKER_HEADERS,
      },
    });
    expect(meWithSpoofedHeaders.status).toBe(200);
    expect(meWithSpoofedHeaders.data.authenticated).toBe(true);
    expect(meWithSpoofedHeaders.data.user.email).toBe('nadia.khoury@meridianbank.internal');
    expect(meWithSpoofedHeaders.data.user.role).toBe('admin');

    // 5. Admin RBAC on POST /api/admin/users: Maker blocked (403), Admin cookie succeeds (201)
    const makerCreateUserBlocked = await api<{ error: string }>('/api/admin/users', {
      method: 'POST',
      headers: MAKER_HEADERS,
      body: JSON.stringify({
        email: 'unauthorized.user@meridianbank.internal',
        name: 'Unauthorized User',
        password: 'Password1234!',
        role: 'checker',
      }),
    });
    expect(makerCreateUserBlocked.status).toBe(403);

    const adminCreatedUser = await api<AuthUser>('/api/admin/users', {
      method: 'POST',
      headers: { Cookie: adminCookiePair },
      body: JSON.stringify({
        email: 'elena.rostova@meridianbank.internal',
        name: 'Elena Rostova',
        password: 'NewUserSecure2026!',
        role: 'checker',
        title: 'Senior Operations Checker',
        department: 'Treasury Control',
      }),
    });
    expect(adminCreatedUser.status).toBe(201);
    expect(adminCreatedUser.data.email).toBe('elena.rostova@meridianbank.internal');
    expect(JSON.stringify(adminCreatedUser.data)).not.toContain('NewUserSecure2026!');

    // Login with the newly provisioned user's scrypt password
    const newUserLogin = await api<AuthSessionState>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({
        email: 'elena.rostova@meridianbank.internal',
        password: 'NewUserSecure2026!',
      }),
    });
    expect(newUserLogin.status).toBe(200);
    expect(newUserLogin.data.authenticated).toBe(true);
    expect(newUserLogin.data.user.role).toBe('checker');

    // 6. Demo switch works in demo_hybrid mode and sets signed cookie
    const switched = await fetch(`${baseUrl}/api/auth/demo-switch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'checker' }),
    });
    expect(switched.status).toBe(200);
    expect(switched.headers.get('set-cookie')).toContain('echoform_session=');

    // 7. Enforced auth mode ignores untrusted headers (401) and blocks demo-switch (403), while valid cookie passes
    const prevAuthMode = process.env.ECHOFORM_AUTH_MODE;
    process.env.ECHOFORM_AUTH_MODE = 'enforced';
    try {
      const blockedNoCookie = await api<{ error: string }>('/api/admin/users', {
        headers: ADMIN_HEADERS,
      });
      expect(blockedNoCookie.status).toBe(401);

      const demoSwitchBlocked = await api<{ error: string }>('/api/auth/demo-switch', {
        method: 'POST',
        body: JSON.stringify({ role: 'admin' }),
      });
      expect(demoSwitchBlocked.status).toBe(403);

      const allowedWithCookie = await api<AuthUser[]>('/api/admin/users', {
        headers: { Cookie: adminCookiePair },
      });
      expect(allowedWithCookie.status).toBe(200);
      expect(allowedWithCookie.data.length).toBeGreaterThanOrEqual(5);
    } finally {
      if (prevAuthMode === undefined) {
        delete process.env.ECHOFORM_AUTH_MODE;
      } else {
        process.env.ECHOFORM_AUTH_MODE = prevAuthMode;
      }
    }

    // 8. Logout clears session cookie
    const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { Cookie: adminCookiePair },
    });
    expect(logoutRes.status).toBe(200);
    expect(logoutRes.headers.get('set-cookie')).toContain('Max-Age=0');
  });

  it('speaks real JSON-RPC 2.0 MCP discovery (tools/list) and live tool invocation (swift_parse_mt103, fx_convert_currency, sanctions_screen_entity)', async () => {
    // 1. Direct JSON-RPC 2.0 HTTP endpoint at POST /api/mcp/demo
    const rawList = await api<{
      jsonrpc: string;
      result: { tools: Array<{ name: string }> };
    }>('/api/mcp/demo', {
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(rawList.status).toBe(200);
    expect(rawList.data.jsonrpc).toBe('2.0');
    expect(rawList.data.result.tools.map((t) => t.name)).toEqual([
      'swift_parse_mt103',
      'fx_convert_currency',
      'sanctions_screen_entity',
    ]);

    // 2. Admin Connector MCP Discovery via real MCP client
    const discovered = await api<McpDiscoveryResult>(
      '/api/admin/connectors/conn_mcp_swift/mcp-discover',
      { method: 'POST', headers: ADMIN_HEADERS }
    );
    expect(discovered.status).toBe(200);
    expect(discovered.data.protocolVersion).toBe('2024-11-05');
    expect(discovered.data.tools.length).toBe(3);

    // 3. Real MCP tool call: swift_parse_mt103
    const swiftRes = await api<McpToolCallResult>(
      '/api/admin/connectors/conn_mcp_swift/mcp-call',
      {
        method: 'POST',
        headers: ADMIN_HEADERS,
        body: JSON.stringify({
          toolName: 'swift_parse_mt103',
          args: { wireRef: 'WR-88412' },
        }),
      }
    );
    expect(swiftRes.status).toBe(200);
    expect(swiftRes.data.ok).toBe(true);
    const swiftOut = swiftRes.data.output as Record<string, unknown>;
    expect(swiftOut.wireRef).toBe('WR-88412');
    expect(swiftOut.counterparty).toBe('Apex Industrial GmbH');
    expect(swiftOut.cutoffRisk).toBe('HIGH');

    // 4. Real MCP tool call: fx_convert_currency
    const fxRes = await api<McpToolCallResult>(
      '/api/admin/connectors/conn_mcp_swift/mcp-call',
      {
        method: 'POST',
        headers: ADMIN_HEADERS,
        body: JSON.stringify({
          toolName: 'fx_convert_currency',
          args: { amount: 100000, fromCurrency: 'USD', toCurrency: 'EUR' },
        }),
      }
    );
    expect(fxRes.status).toBe(200);
    expect(fxRes.data.ok).toBe(true);
    const fxOut = fxRes.data.output as Record<string, unknown>;
    expect(fxOut.fromCurrency).toBe('USD');
    expect(fxOut.toCurrency).toBe('EUR');
    expect(Number(fxOut.netConvertedAmount)).toBeGreaterThan(80000);

    // 5. Real MCP tool call: sanctions_screen_entity (CLEAR vs REVIEW_REQUIRED)
    const clearScreen = await api<McpToolCallResult>(
      '/api/admin/connectors/conn_mcp_swift/mcp-call',
      {
        method: 'POST',
        headers: ADMIN_HEADERS,
        body: JSON.stringify({
          toolName: 'sanctions_screen_entity',
          args: { entityName: 'Apex Industrial GmbH' },
        }),
      }
    );
    expect((clearScreen.data.output as Record<string, unknown>).status).toBe('CLEAR');

    const flaggedScreen = await api<McpToolCallResult>(
      '/api/admin/connectors/conn_mcp_swift/mcp-call',
      {
        method: 'POST',
        headers: ADMIN_HEADERS,
        body: JSON.stringify({
          toolName: 'sanctions_screen_entity',
          args: { entityName: 'Sanctioned Shell-Offshore Holding Ltd' },
        }),
      }
    );
    expect((flaggedScreen.data.output as Record<string, unknown>).status).toBe('REVIEW_REQUIRED');
  });

  it('supports all 8 Universal Agent archetypes, BM25 RAG Knowledge Base, Long-Term Memory, Conversational Chat, Desktop Worker Queue, and SSRF Guard', async () => {
    // 1. All 8 Universal Archetypes exposed in catalog
    const catalog = await api<AgentArchetypeTemplate[]>('/api/agents/templates/catalog');
    expect(catalog.status).toBe(200);
    expect(catalog.data.length).toBe(8);
    expect(catalog.data.map((t) => t.archetype)).toEqual(
      expect.arrayContaining([
        'workflow_ops',
        'autonomous_react',
        'conversational_rag',
        'browser_web',
        'desktop_rpa',
        'data_analyst',
        'mcp_specialist',
        'multi_agent_supervisor',
      ])
    );

    // 2. Create Conversational RAG Policy Copilot directly (no recording needed!)
    const ragAgent = await api<AgentSpec>('/api/agents/create-universal', {
      method: 'POST',
      headers: MAKER_HEADERS,
      body: JSON.stringify({
        archetype: 'conversational_rag',
        name: 'Treasury Policy RAG Copilot',
      }),
    });
    expect(ragAgent.status).toBe(201);
    expect(ragAgent.data.archetype).toBe('conversational_rag');

    // Starter knowledge docs & memories seeded automatically
    const docs = await api<AgentKnowledgeDoc[]>(`/api/agents/${ragAgent.data.id}/knowledge`);
    expect(docs.status).toBe(200);
    expect(docs.data.length).toBeGreaterThanOrEqual(2);

    // Index a custom knowledge document
    const addedDoc = await api<AgentKnowledgeDoc>(`/api/agents/${ragAgent.data.id}/knowledge`, {
      method: 'POST',
      headers: MAKER_HEADERS,
      body: JSON.stringify({
        title: 'Frankfurt EUR Nostro Escalation Addendum',
        sourceType: 'policy',
        content:
          'All EUR Nostro settlement breaks exceeding EUR 15,000 must be copied to frankfurt-nostro@meridianbank.internal before 15:00 CET.',
      }),
    });
    expect(addedDoc.status).toBe(201);

    // Chat query retrieves real BM25 citations
    const chat1 = await api<{
      userMessage: AgentChatMessage;
      assistantMessage: AgentChatMessage;
    }>(`/api/agents/${ragAgent.data.id}/chat`, {
      method: 'POST',
      headers: MAKER_HEADERS,
      body: JSON.stringify({
        message: 'What is the Fedwire cutoff window and dual-control threshold for wire variances?',
        allowRunTrigger: false,
      }),
    });
    expect(chat1.status).toBe(200);
    expect(chat1.data.assistantMessage.citations?.length).toBeGreaterThanOrEqual(1);
    expect(chat1.data.assistantMessage.content).toContain('16:30 EST');

    // Chat "remember that..." auto-saves persistent Long-Term Memory
    const chat2 = await api<{
      userMessage: AgentChatMessage;
      assistantMessage: AgentChatMessage;
    }>(`/api/agents/${ragAgent.data.id}/chat`, {
      method: 'POST',
      headers: MAKER_HEADERS,
      body: JSON.stringify({
        message: 'Remember that Frankfurt EUR wires over $15,000 always require desk head CC.',
        allowRunTrigger: false,
      }),
    });
    expect(chat2.status).toBe(200);
    expect(chat2.data.assistantMessage.memoryUpdates?.length).toBeGreaterThanOrEqual(1);

    const memories = await api<AgentMemoryItem[]>(`/api/agents/${ragAgent.data.id}/memory`);
    expect(memories.data.some((m) => m.value.includes('Frankfurt EUR wires'))).toBe(true);

    // Chat with allowRunTrigger=true executes a real AgentRun
    const chat3 = await api<{
      assistantMessage: AgentChatMessage;
      triggeredRun?: AgentRun;
    }>(`/api/agents/${ragAgent.data.id}/chat`, {
      method: 'POST',
      headers: MAKER_HEADERS,
      body: JSON.stringify({
        message: 'Please run a policy check on wire WR-88412 right now',
        allowRunTrigger: true,
      }),
    });
    expect(chat3.status).toBe(200);
    expect(chat3.data.triggeredRun?.id).toBeDefined();
    expect(chat3.data.assistantMessage.triggeredRunId).toBe(chat3.data.triggeredRun?.id);

    // 3. Desktop RPA agent queues a real DesktopWorkerJob -> claim -> complete!
    const rpaAgent = await api<AgentSpec>('/api/agents/create-universal', {
      method: 'POST',
      headers: MAKER_HEADERS,
      body: JSON.stringify({
        archetype: 'desktop_rpa',
        name: 'SAP Terminal VDI Worker',
      }),
    });
    expect(rpaAgent.status).toBe(201);
    let rpaRun = (
      await api<AgentRun>(`/api/agents/${rpaAgent.data.id}/runs`, {
        method: 'POST',
        headers: MAKER_HEADERS,
        body: JSON.stringify({
          mode: 'dry_run',
          inputs: { target_app: 'SAP GUI Terminal', reference_id: 'DOC-2026-9910' },
        }),
      })
    ).data;
    while (rpaRun.status === 'awaiting_approval') {
      rpaRun = (
        await api<AgentRun>(`/api/agents/${rpaAgent.data.id}/runs/${rpaRun.id}/approve`, {
          method: 'POST',
          headers: CHECKER_HEADERS,
          body: JSON.stringify({ approved: true }),
        })
      ).data;
    }
    // Desktop RPA step dispatches a worker job and keeps run in `running` until the worker finishes
    expect(rpaRun.status).toBe('running');

    const jobs = await api<DesktopWorkerJob[]>(`/api/worker/jobs?runId=${encodeURIComponent(rpaRun.id)}`);
    expect(jobs.status).toBe(200);
    const queuedJob = jobs.data.find((j) => j.runId === rpaRun.id);
    expect(queuedJob).toBeDefined();
    expect(queuedJob?.status).toBe('queued');
    expect(queuedJob?.actionScript).toContain('# ECHOFORM_RPA_SPEC:');
    expect(queuedJob?.actionScript).toContain('"executionMode":"dry_run"');
    expect(queuedJob?.actionScript).toContain('"appName":"SAP GUI Terminal"');

    const claimed = await api<DesktopWorkerJob>(`/api/worker/jobs/${queuedJob!.id}/claim`, {
      method: 'POST',
      body: JSON.stringify({ workerId: 'vdi-electron-worker-01' }),
    });
    expect(claimed.status).toBe(200);
    expect(claimed.data.status).toBe('claimed');

    const finishedJob = await api<DesktopWorkerJob>(`/api/worker/jobs/${queuedJob!.id}/result`, {
      method: 'POST',
      body: JSON.stringify({
        workerId: 'vdi-electron-worker-01',
        status: 'completed',
        output: 'SAP batch posted cleanly.',
      }),
    });
    expect(finishedJob.status).toBe(200);
    expect(finishedJob.data.status).toBe('completed');

    // Finish any subsequent desktop/approval steps on this run and confirm run reaches `completed`
    let rpaRuns = (await api<AgentRun[]>(`/api/agents/${rpaAgent.data.id}/runs`)).data;
    rpaRun = rpaRuns.find((r) => r.id === rpaRun.id)!;
    for (let guard = 0; guard < 10 && rpaRun.status !== 'completed'; guard++) {
      if (rpaRun.status === 'awaiting_approval') {
        rpaRun = (
          await api<AgentRun>(`/api/agents/${rpaAgent.data.id}/runs/${rpaRun.id}/approve`, {
            method: 'POST',
            headers: CHECKER_HEADERS,
            body: JSON.stringify({ approved: true }),
          })
        ).data;
      } else if (rpaRun.status === 'running') {
        const nextJobs = (
          await api<DesktopWorkerJob[]>(
            `/api/worker/jobs?status=queued&runId=${encodeURIComponent(rpaRun.id)}`
          )
        ).data;
        if (nextJobs.length === 0) break;
        const j = nextJobs[0];
        await api(`/api/worker/jobs/${j.id}/claim`, {
          method: 'POST',
          body: JSON.stringify({ workerId: 'vdi-electron-worker-01' }),
        });
        await api(`/api/worker/jobs/${j.id}/result`, {
          method: 'POST',
          body: JSON.stringify({
            workerId: 'vdi-electron-worker-01',
            status: 'completed',
            output: 'SAP follow-up step posted cleanly.',
          }),
        });
        rpaRuns = (await api<AgentRun[]>(`/api/agents/${rpaAgent.data.id}/runs`)).data;
        rpaRun = rpaRuns.find((r) => r.id === rpaRun.id)!;
      }
    }
    expect(rpaRun.status).toBe('completed');

    // 4. SSRF Guard blocks AWS metadata IP (169.254.169.254) and file:// in browser_web agent
    const browserAgent = await api<AgentSpec>('/api/agents/create-universal', {
      method: 'POST',
      headers: MAKER_HEADERS,
      body: JSON.stringify({ archetype: 'browser_web', name: 'SSRF Guarded Browser Agent' }),
    });
    const ssrfMetadataRun = await api<AgentRun>(`/api/agents/${browserAgent.data.id}/runs`, {
      method: 'POST',
      headers: MAKER_HEADERS,
      body: JSON.stringify({
        mode: 'dry_run',
        inputs: { target_url: 'http://169.254.169.254/latest/meta-data/' },
      }),
    });
    expect(ssrfMetadataRun.data.status).toBe('failed');
    expect(ssrfMetadataRun.data.summary).toContain('SSRF Guard');

    const ssrfFileRun = await api<AgentRun>(`/api/agents/${browserAgent.data.id}/runs`, {
      method: 'POST',
      headers: MAKER_HEADERS,
      body: JSON.stringify({
        mode: 'dry_run',
        inputs: { target_url: 'file:///etc/passwd' },
      }),
    });
    expect(ssrfFileRun.data.status).toBe('failed');
    expect(ssrfFileRun.data.summary).toContain('SSRF Guard');
  });

  it('executes sandboxed node:vm code.transform (blocking host process access) and multi-agent agent.delegate with real nested MCP child run', async () => {
    // 1. Data Analyst agent runs spreadsheet.ops + sandboxed node:vm code.transform
    const analyst = await api<AgentSpec>('/api/agents/create-universal', {
      method: 'POST',
      headers: MAKER_HEADERS,
      body: JSON.stringify({ archetype: 'data_analyst', name: 'Treasury CSV VM Analyst' }),
    });
    expect(analyst.status).toBe(201);

    const analystRunStart = await api<AgentRun>(`/api/agents/${analyst.data.id}/runs`, {
      method: 'POST',
      headers: MAKER_HEADERS,
      body: JSON.stringify({
        mode: 'dry_run',
        inputs: {
          csv_data:
            'ReferenceID,LedgerAmount,StatementAmount\nWR-88412,482500,440000\nWR-88415,18200,18050\nWR-88409,125000,125000',
          recipient_email: 'treasury-ops@meridianbank.internal',
        },
      }),
    });
    expect(analystRunStart.status).toBe(201);
    const vmStep = analystRunStart.data.steps.find((s) => s.capability === 'code.transform');
    expect(vmStep?.status).toBe('completed');
    const vmArtifact = vmStep?.artifacts?.[0];
    expect(vmArtifact?.type).toBe('json');
    const vmParsed = JSON.parse(vmArtifact!.content) as Record<string, unknown>;
    expect(vmParsed.rowsAnalyzed).toBe(3);
    expect(vmParsed.flaggedCount).toBe(1);
    expect(vmParsed.totalAbsoluteVarianceUSD).toBe(42650);
    expect(vmParsed.computedInSandbox).toBe(true);

    // Verify node:vm sandbox blocks access to Node's process global
    const patchedUnsafeCode = await api<AgentSpec>(`/api/agents/${analyst.data.id}`, {
      method: 'PATCH',
      body: JSON.stringify({
        blueprint: [
          {
            ...analyst.data.blueprint[1],
            order: 1,
            actionParams: { code: 'return process.env;' },
          },
        ],
      }),
    });
    expect(patchedUnsafeCode.status).toBe(200);
    const escapeAttemptRun = await api<AgentRun>(`/api/agents/${analyst.data.id}/runs`, {
      method: 'POST',
      headers: MAKER_HEADERS,
      body: JSON.stringify({ mode: 'dry_run', inputs: {} }),
    });
    expect(escapeAttemptRun.data.status).toBe('failed');
    expect(escapeAttemptRun.data.summary).toContain('process is not defined');

    // 2. MCP Specialist runs live MCP tools end-to-end
    const mcpAgent = await api<AgentSpec>('/api/agents/create-universal', {
      method: 'POST',
      headers: MAKER_HEADERS,
      body: JSON.stringify({ archetype: 'mcp_specialist', name: 'Live SWIFT MCP Worker' }),
    });
    expect(mcpAgent.status).toBe(201);

    // 3. Multi-Agent Supervisor delegates to Live SWIFT MCP Worker!
    const supervisor = await api<AgentSpec>('/api/agents/create-universal', {
      method: 'POST',
      headers: MAKER_HEADERS,
      body: JSON.stringify({
        archetype: 'multi_agent_supervisor',
        name: 'Treasury Multi-Agent Supervisor',
        delegateAgentId: mcpAgent.data.id,
      }),
    });
    expect(supervisor.status).toBe(201);

    const supRun = await api<AgentRun>(`/api/agents/${supervisor.data.id}/runs`, {
      method: 'POST',
      headers: MAKER_HEADERS,
      body: JSON.stringify({
        mode: 'dry_run',
        inputs: {
          objective: 'Parse WR-88412 SWIFT wire, convert FX to EUR, and screen counterparty',
          reference_id: 'WR-88412',
        },
      }),
    });
    expect(supRun.status).toBe(201);
    expect(supRun.data.status).toBe('completed');

    const delegateStep = supRun.data.steps.find((s) => s.capability === 'agent.delegate');
    expect(delegateStep?.status).toBe('completed');
    const delegationPayload = JSON.parse(delegateStep!.artifacts![0].content) as Record<
      string,
      unknown
    >;
    expect(delegationPayload.childAgentId).toBe(mcpAgent.data.id);
    expect(delegationPayload.childStatus).toBe('completed');
    expect(delegationPayload.delegationDepth).toBe(1);
    expect(Array.isArray(delegationPayload.childSteps)).toBe(true);
  });

  it('verifies HMAC-SHA256 signed webhooks (rejecting tampered signatures with 401), cron matcher, readiness report, and /api/ready probe', async () => {
    // 1. Create a lightweight agent and configure signed webhook
    const hookAgent = await api<AgentSpec>('/api/agents/create-universal', {
      method: 'POST',
      headers: MAKER_HEADERS,
      body: JSON.stringify({ archetype: 'mcp_specialist', name: 'Webhook Driven MCP Agent' }),
    });
    expect(hookAgent.status).toBe(201);

    const configured = await api<WebhookConfigInfo & { plainSecret?: string }>(
      `/api/agents/${hookAgent.data.id}/webhook`,
      {
        method: 'POST',
        headers: ADMIN_HEADERS,
        body: JSON.stringify({ enabled: true, rotateSecret: true }),
      }
    );
    expect(configured.status).toBe(200);
    expect(configured.data.enabled).toBe(true);
    expect(configured.data.hasSecret).toBe(true);
    expect(configured.data.plainSecret).toMatch(/^whsec_[0-9a-f]{48}$/);

    // 2. Tampered signature or missing timestamp MUST be rejected with 401!
    const rawPayload = JSON.stringify({
      mode: 'dry_run',
      inputs: { reference_id: 'WR-88412', target_currency: 'GBP' },
    });
    const tsSec = String(Math.floor(Date.now() / 1000));
    const tamperedRes = await api<{ error: string }>(`/api/webhooks/${hookAgent.data.id}`, {
      method: 'POST',
      headers: {
        'X-Echoform-Timestamp': tsSec,
        'X-Echoform-Signature': 'sha256=0000000000000000000000000000000000000000000000000000000000000000',
      },
      body: rawPayload,
    });
    expect(tamperedRes.status).toBe(401);

    // 3. Valid timestamp-bound HMAC-SHA256 signature fires real AgentRun and increments triggerCount!
    const validSig = signWebhookPayload(
      configured.data.plainSecret!,
      buildSignedWebhookPayload(tsSec, rawPayload)
    );
    const validRes = await api<{ ok: boolean; run: AgentRun; verifiedSignature: string }>(
      `/api/webhooks/${hookAgent.data.id}`,
      {
        method: 'POST',
        headers: {
          'X-Echoform-Timestamp': tsSec,
          'X-Echoform-Signature': validSig,
        },
        body: rawPayload,
      }
    );
    expect(validRes.status).toBe(201);
    expect(validRes.data.ok).toBe(true);
    expect(validRes.data.run.status).toBe('completed');
    expect(validRes.data.verifiedSignature).toBe(validSig);

    // 4. Built-in verified test endpoint computes real HMAC and increments triggerCount to 2
    const testFire = await api<{ run: AgentRun; verifiedSignature: string }>(
      `/api/agents/${hookAgent.data.id}/webhook/test`,
      {
        method: 'POST',
        headers: ADMIN_HEADERS,
        body: JSON.stringify({ mode: 'dry_run', body: { reference_id: 'WR-88412' } }),
      }
    );
    expect(testFire.status).toBe(200);
    expect(testFire.data.run.status).toBe('completed');
    expect(testFire.data.verifiedSignature).toMatch(/^sha256=[0-9a-f]{64}$/);

    const hookInfo = await api<WebhookConfigInfo>(`/api/agents/${hookAgent.data.id}/webhook`);
    expect(hookInfo.data.triggerCount).toBe(2);
    expect(hookInfo.data.lastTriggeredAt).toBeDefined();

    // 5. Cron matcher & scheduler endpoints
    const weekdayNineAm = new Date(2026, 11, 25, 9, 0, 0); // Friday Dec 25, 2026 09:00 local
    expect(matchesCronExpression('0 9 * * 1-5', weekdayNineAm)).toBe(true);
    expect(matchesCronExpression('*/15 * * * *', weekdayNineAm)).toBe(true);
    expect(matchesCronExpression('30 10 * * 1-5', weekdayNineAm)).toBe(false);

    const triggerNow = await api<AgentRun>(`/api/agents/${hookAgent.data.id}/trigger-now`, {
      method: 'POST',
      headers: MAKER_HEADERS,
    });
    expect(triggerNow.status).toBe(201);

    const schedStatus = await api<SchedulerStatus>('/api/admin/scheduler');
    expect(schedStatus.status).toBe(200);
    expect(Array.isArray(schedStatus.data.scheduledAgents)).toBe(true);

    // 6. Kubernetes / Docker health probes (/api/live & /api/ready) + Production Readiness Report
    const liveProbe = await api<{ ok: boolean; status: string }>('/api/live');
    expect(liveProbe.status).toBe(200);
    expect(liveProbe.data.ok).toBe(true);

    const readyProbe = await api<{
      ok: boolean;
      status: string;
      db: string;
      encryptionAtRest: boolean;
      encryptionAlgorithm: string;
    }>('/api/ready');
    expect(readyProbe.status).toBe(200);
    expect(readyProbe.data.ok).toBe(true);
    expect(readyProbe.data.db).toBe('connected');
    expect(readyProbe.data.encryptionAtRest).toBe(true);
    expect(readyProbe.data.encryptionAlgorithm).toBe('AES-256-GCM');

    const readiness = await api<ProductionReadinessReport>('/api/admin/readiness');
    expect(readiness.status).toBe(200);
    expect(readiness.data.encryptionAlgorithm).toBe('AES-256-GCM');
    // Without ECHOFORM_MASTER_KEY env, enforced auth, or active scheduler, score honestly reflects warnings
    expect(readiness.data.scorePercent).toBeLessThan(90);
    expect(readiness.data.checks.find((c) => c.id === 'aes_encryption')?.status).toBe('warn');
    expect(readiness.data.checks.find((c) => c.id === 'audit_chain')?.status).toBe('pass');
    expect(readiness.data.checks.find((c) => c.id === 'docker_kit')?.status).toBe('pass');
    expect(readiness.data.checks.find((c) => c.id === 'worker_and_run_health')?.status).toBe('pass');

    // Final cryptographic audit chain integrity verification across all v3 tests
    const finalAudit = await api<AuditVerificationResult>('/api/admin/audit/verify', {
      headers: ADMIN_HEADERS,
    });
    expect(finalAudit.status).toBe(200);
    expect(finalAudit.data.valid).toBe(true);
    expect(finalAudit.data.totalEntries).toBeGreaterThanOrEqual(20);
  });

  // =========================================================================
  // Step 2: Open-World Full-Desktop & Custom App Capture / Understanding
  // =========================================================================

  it('discovers custom desktop apps (.exe & WinForms), Excel formulas/workbooks, hotkeys, targeted interview questions, and Echoform standalone .mjs exports', async () => {
    // 1. Verify custom_desktop_excel_ops preset is exposed
    const presets = await api<DemoPresetInfo[]>('/api/sessions/demos/presets');
    expect(presets.status).toBe(200);
    expect(presets.data.map((p) => p.id)).toContain('custom_desktop_excel_ops');

    // 2. Load custom_desktop_excel_ops demo session
    const seeded = await api<RecordingSession>('/api/sessions/demos', {
      method: 'POST',
      headers: MAKER_HEADERS,
      body: JSON.stringify({ presetId: 'custom_desktop_excel_ops' }),
    });
    expect(seeded.status).toBe(201);
    const sid = seeded.data.id;
    expect(seeded.data.platform).toBe('desktop');
    expect(seeded.data.media.filter((m) => m.kind === 'keyframe').length).toBe(5);
    expect(seeded.data.markers.length).toBe(5);
    expect(seeded.data.markers[0].windowTitle).toContain('Pricing_Model_Q4.xlsm');
    expect(seeded.data.markers[0].processName).toBe('EXCEL.EXE');
    expect(seeded.data.markers[0].hotkey).toBe('Ctrl+C');
    expect(seeded.data.markers[1].processName).toBe('LoanDeskPro.exe');
    expect(seeded.data.markers[1].uiControl).toContain('Calculate Covenant');

    // Verify SVG keyframe has OS taskbar + formula bar + Echoform branding and /uploads serves CSP sandbox
    const excelKf = seeded.data.media.find((m) => m.kind === 'keyframe')!;
    const kfResp = await fetch(`${baseUrl}${excelKf.url}`);
    expect(kfResp.status).toBe(200);
    expect(kfResp.headers.get('content-security-policy')).toContain('sandbox');
    expect(kfResp.headers.get('x-content-type-options')).toBe('nosniff');
    const svgText = await kfResp.text();
    expect(svgText).toContain('XLOOKUP');
    expect(svgText).toContain('Echoform Full-Desktop');
    expect(svgText).toContain('LoanDeskPro.exe');

    // 3. Analyze session -> verify custom apps, strategies, source_workbook, hotkeys, and excelContext
    const analyzed = await api<{ session: RecordingSession; analysis: WorkflowAnalysis }>(
      `/api/sessions/${sid}/analyze`,
      { method: 'POST', headers: MAKER_HEADERS }
    );
    expect(analyzed.status).toBe(200);
    const { analysis } = analyzed.data;

    const excelApp = analysis.detectedApps.find((a) => a.name === 'Microsoft Excel');
    expect(excelApp?.automationStrategy).toBe('excel_com_graph');

    const loanDeskApp = analysis.detectedApps.find((a) =>
      a.name.toLowerCase().includes('loandeskpro')
    );
    expect(loanDeskApp).toBeDefined();
    expect(loanDeskApp?.isCustomApp).toBe(true);
    expect(loanDeskApp?.executableHint).toBe('LoanDeskPro.exe');
    expect(loanDeskApp?.automationStrategy).toBe('windows_uia');

    const riskGridApp = analysis.detectedApps.find((a) =>
      a.name.toLowerCase().includes('riskgrid')
    );
    expect(riskGridApp).toBeDefined();
    expect(riskGridApp?.isCustomApp).toBe(true);

    expect(
      analysis.detectedApps.some((a) => a.name === 'Windows File Explorer / Finder')
    ).toBe(true);

    const workbookVar = analysis.detectedVariables.find((v) => v.name === 'source_workbook');
    expect(workbookVar?.exampleValue).toBe('Pricing_Model_Q4.xlsm');

    const excelStep = analysis.steps.find((s) => s.appName === 'Microsoft Excel');
    expect(excelStep?.windowTitle).toContain('Pricing_Model_Q4.xlsm');
    expect(excelStep?.keyboardShortcut).toContain('Ctrl+C');
    expect(excelStep?.excelContext).toContain('XLOOKUP');
    expect(excelStep?.excelContext).toContain('Pricing_Model_Q4.xlsm');

    const customExeStep = analysis.steps.find((s) => s.appName === 'LoanDeskPro.exe');
    expect(customExeStep?.processName).toBe('LoanDeskPro.exe');
    expect(customExeStep?.keyboardShortcut).toContain('Ctrl+V');
    expect(customExeStep?.targetElement).toContain('Calculate Covenant');

    // 4. Generate Round 1 interview questions -> verify custom desktop & Excel questions
    const interview = await api<{ questions: ClarificationQuestion[]; readinessPercent: number }>(
      `/api/sessions/${sid}/interview/generate`,
      { method: 'POST', headers: MAKER_HEADERS, body: JSON.stringify({}) }
    );
    expect(interview.status).toBe(200);
    expect(
      interview.data.questions.some((q) =>
        q.question.toLowerCase().includes('custom desktop software')
      )
    ).toBe(true);
    expect(
      interview.data.questions.some((q) =>
        q.question.toLowerCase().includes('excel workbook path')
      )
    ).toBe(true);

    // 5. Synthesize agent -> verify desktop.action and spreadsheet.ops carry rich metadata
    const synth = await api<{ agent: AgentSpec }>(
      `/api/agents/synthesize/${sid}`,
      {
        method: 'POST',
        headers: MAKER_HEADERS,
        body: JSON.stringify({ customName: 'Credit Pricing Desktop Agent' }),
      }
    );
    expect(synth.status).toBe(201);
    const desktopStep = synth.data.agent.blueprint.find((b) => b.capability === 'desktop.action');
    expect(desktopStep?.actionParams.processName).toBe('LoanDeskPro.exe');
    expect(desktopStep?.actionParams.windowTitle).toContain('LoanDeskPro.exe');
    expect(desktopStep?.actionParams.keyboardShortcut).toContain('Ctrl+V');
    expect(desktopStep?.actionParams.automationStrategy).toBe('windows_uia');

    const sheetStep = synth.data.agent.blueprint.find((b) => b.capability === 'spreadsheet.ops');
    expect(sheetStep?.actionParams.excelContext).toContain('XLOOKUP');
    expect(sheetStep?.actionParams.automationStrategy).toBe('excel_com_graph');

    // 6. Export node_script -> verify Echoform branding + explicit capability handlers
    const nodeExport = await api<ExportBundle>(
      `/api/agents/${synth.data.agent.id}/export?format=node_script`
    );
    expect(nodeExport.status).toBe(200);
    expect(nodeExport.data.content).toContain('Echoform Standalone Executable AI Agent');
    expect(nodeExport.data.content).not.toContain('Cloner Standalone');
    expect(nodeExport.data.content).toContain("case 'desktop.action':");
    expect(nodeExport.data.content).toContain('pywinautoPayload');
    expect(nodeExport.data.content).toContain("case 'spreadsheet.ops':");
    expect(nodeExport.data.content).toContain("case 'mcp.call':");
    expect(nodeExport.data.content).toContain("case 'knowledge.search':");
    expect(nodeExport.data.content).toContain("case 'memory.ops':");
    expect(nodeExport.data.content).toContain("case 'code.transform':");
    expect(nodeExport.data.content).toContain("case 'agent.delegate':");

    // 7. Verify natural-language custom app discovery & custom marker persistence API
    const customSes = await api<RecordingSession>('/api/sessions', {
      method: 'POST',
      headers: MAKER_HEADERS,
      body: JSON.stringify({
        title: 'Treasury Legacy Tool Flow',
        description: 'Open our custom TreasuryCalc Pro desktop app and export Q4_Budget.xlsm.',
        platform: 'desktop',
      }),
    });
    expect(customSes.status).toBe(201);
    const markerRes = await api<{
      windowTitle?: string;
      processName?: string;
      uiControl?: string;
      hotkey?: string;
    }>(`/api/sessions/${customSes.data.id}/markers`, {
      method: 'POST',
      headers: MAKER_HEADERS,
      body: JSON.stringify({
        timestampMs: 1200,
        label: 'Opened custom window',
        appContext: 'TreasuryCalc Pro',
        windowTitle: 'TreasuryCalc Pro — Risk Sheet',
        processName: 'TreasuryCalc.exe',
        uiControl: 'btnRunModel',
        hotkey: 'F5',
      }),
    });
    expect(markerRes.status).toBe(201);
    expect(markerRes.data.windowTitle).toBe('TreasuryCalc Pro — Risk Sheet');
    expect(markerRes.data.processName).toBe('TreasuryCalc.exe');
    expect(markerRes.data.uiControl).toBe('btnRunModel');
    expect(markerRes.data.hotkey).toBe('F5');

    const nlAnalysis = await api<{ analysis: WorkflowAnalysis }>(
      `/api/sessions/${customSes.data.id}/analyze`,
      { method: 'POST', headers: MAKER_HEADERS }
    );
    expect(nlAnalysis.status).toBe(200);
    expect(
      nlAnalysis.data.analysis.detectedApps.some(
        (a) => a.isCustomApp && a.name.includes('TreasuryCalc')
      )
    ).toBe(true);
    expect(
      nlAnalysis.data.analysis.detectedApps.some((a) => a.name === 'Microsoft Excel')
    ).toBe(true);
  });

  // =========================================================================
  // Step 3: Critical Security, RBAC, SSRF, Uploads, Replay & Prod Cron Tests
  // =========================================================================

  it('enforces RBAC, strict PATCH validation, cookie identity locking, revoked cookie blocking, upload filters, webhook replay guard, SSRF DNS checks, CORS allowlist, and prod cron live mode', async () => {
    // 1. Admin RBAC: Maker blocked (403) on settings & admin mutation endpoints
    expect(
      (
        await api('/api/settings', {
          method: 'PATCH',
          headers: MAKER_HEADERS,
          body: JSON.stringify({ privacyMode: 'standard_cloud' }),
        })
      ).status
    ).toBe(403);
    expect(
      (
        await api('/api/admin/connectors', {
          method: 'POST',
          headers: MAKER_HEADERS,
          body: JSON.stringify({
            name: 'Unauthorized Conn',
            vendor: 'Test',
            category: 'mcp_custom',
            description: 'Should be blocked',
            capabilities: ['mcp.call'],
            riskTier: 'READ_ONLY',
            authType: 'mcp_bearer',
            endpointUrl: '/api/mcp/demo',
            vaultSecretPath: 'vault://test',
          }),
        })
      ).status
    ).toBe(403);
    expect(
      (
        await api('/api/admin/policies/pol_maker_checker_wire', {
          method: 'PATCH',
          headers: MAKER_HEADERS,
          body: JSON.stringify({ enabled: false }),
        })
      ).status
    ).toBe(403);
    expect(
      (
        await api('/api/admin/security', {
          method: 'PATCH',
          headers: MAKER_HEADERS,
          body: JSON.stringify({ fourEyesEnforced: false }),
        })
      ).status
    ).toBe(403);

    // 2. Auditor read-only enforcement across mutating routes (403)
    expect(
      (
        await api('/api/sessions', {
          method: 'POST',
          headers: AUDITOR_HEADERS,
          body: JSON.stringify({ title: 'Blocked', platform: 'desktop' }),
        })
      ).status
    ).toBe(403);
    expect(
      (
        await api('/api/agents/create-universal', {
          method: 'POST',
          headers: AUDITOR_HEADERS,
          body: JSON.stringify({ archetype: 'mcp_specialist', name: 'Blocked' }),
        })
      ).status
    ).toBe(403);
    expect(
      (
        await api('/api/admin/connectors/conn_mcp_swift/mcp-call', {
          method: 'POST',
          headers: AUDITOR_HEADERS,
          body: JSON.stringify({ toolName: 'swift_parse_mt103', args: { wireRef: 'WR-88412' } }),
        })
      ).status
    ).toBe(403);
    expect(
      (
        await api('/api/sandbox-systems/reset', {
          method: 'POST',
          headers: AUDITOR_HEADERS,
        })
      ).status
    ).toBe(403);
    expect(
      (
        await api('/api/settings/test-provider', {
          method: 'POST',
          headers: AUDITOR_HEADERS,
        })
      ).status
    ).toBe(403);

    // 3. PATCH /api/agents/:id strictly rejects protected lifecycle fields (environment, approvedBy)
    const testAgent = (
      await api<AgentSpec>('/api/agents/create-universal', {
        method: 'POST',
        headers: MAKER_HEADERS,
        body: JSON.stringify({ archetype: 'workflow_ops', name: 'Promotion Bypass Test Agent' }),
      })
    ).data;
    const bypassPatch = await api<{ error: string }>(`/api/agents/${testAgent.id}`, {
      method: 'PATCH',
      headers: MAKER_HEADERS,
      body: JSON.stringify({ environment: 'production' }),
    });
    expect(bypassPatch.status).toBe(400);
    const unchanged = await api<AgentSpec>(`/api/agents/${testAgent.id}`);
    expect(unchanged.data.environment).toBe('draft');

    // 4. Cookie-authenticated Maker CANNOT spoof approverRole/approverName in approval body
    const makerLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'maya.chen@meridianbank.internal',
        password: 'EchoformDemo2026!',
      }),
    });
    expect(makerLogin.status).toBe(200);
    const makerCookie = (makerLogin.headers.get('set-cookie') ?? '').split(';')[0];

    const pausedRun = (
      await api<AgentRun>(`/api/agents/${testAgent.id}/runs`, {
        method: 'POST',
        headers: { Cookie: makerCookie },
        body: JSON.stringify({ mode: 'dry_run', inputs: {} }),
      })
    ).data;
    expect(pausedRun.status).toBe('awaiting_approval');

    const spoofApprove = await api<{ error: string }>(
      `/api/agents/${testAgent.id}/runs/${pausedRun.id}/approve`,
      {
        method: 'POST',
        headers: { Cookie: makerCookie },
        body: JSON.stringify({
          approved: true,
          approverRole: 'checker',
          approverName: 'David Alvarez',
        }),
      }
    );
    expect(spoofApprove.status).toBe(403);
    expect(spoofApprove.data.error).toContain('Four-Eyes');

    // 5. Enforced auth mode blocks /api/mcp/demo without cookie AND blocks deactivated user cookie
    const mayaRecord = (await db.getUserByEmail('maya.chen@meridianbank.internal'))!;
    const tempUser = await db.createUser({
      email: 'revoked.user@meridianbank.internal',
      name: 'Revoked User',
      passwordHash: mayaRecord.passwordHash,
      role: 'checker',
      title: 'Former Checker',
      department: 'Ops',
      active: true,
    });
    const tempLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'revoked.user@meridianbank.internal',
        password: 'EchoformDemo2026!',
      }),
    });
    const tempCookie = (tempLogin.headers.get('set-cookie') ?? '').split(';')[0];
    // Deactivate user directly in DB after cookie issuance
    await db.sql.execute('UPDATE users SET active = 0 WHERE id = ?', [tempUser.id]);

    const prevMode = process.env.ECHOFORM_AUTH_MODE;
    process.env.ECHOFORM_AUTH_MODE = 'enforced';
    try {
      const mcpNoAuth = await api('/api/mcp/demo', {
        method: 'POST',
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      });
      expect(mcpNoAuth.status).toBe(401);

      const revokedCookieRes = await api('/api/agents', {
        headers: { Cookie: tempCookie },
      });
      expect(revokedCookieRes.status).toBe(401);
    } finally {
      if (prevMode === undefined) delete process.env.ECHOFORM_AUTH_MODE;
      else process.env.ECHOFORM_AUTH_MODE = prevMode;
    }

    // 6. Upload extension allowlist blocks dangerous .html/.exe files
    const mediaSes = (
      await api<RecordingSession>('/api/sessions', {
        method: 'POST',
        headers: MAKER_HEADERS,
        body: JSON.stringify({ title: 'Upload Filter Test', platform: 'desktop' }),
      })
    ).data;
    const badMediaForm = new FormData();
    badMediaForm.append('file', new Blob(['<script>alert(1)</script>'], { type: 'text/html' }), 'evil.html');
    const badMediaRes = await api(`/api/sessions/${mediaSes.id}/media`, {
      method: 'POST',
      headers: MAKER_HEADERS,
      body: badMediaForm,
    });
    expect(badMediaRes.status).toBe(400);
    expect(JSON.stringify(badMediaRes.data)).toContain('Unsupported media file extension');

    // Generate 1 question to test interview audio upload filter
    const qs = (
      await api<{ questions: ClarificationQuestion[] }>(
        `/api/sessions/${mediaSes.id}/interview/generate`,
        { method: 'POST', headers: MAKER_HEADERS, body: JSON.stringify({}) }
      )
    ).data.questions;
    const badAudioForm = new FormData();
    badAudioForm.append('audio', new Blob(['MZ'], { type: 'application/octet-stream' }), 'payload.exe');
    const badAudioRes = await api(`/api/sessions/${mediaSes.id}/interview/${qs[0].id}/voice`, {
      method: 'POST',
      headers: MAKER_HEADERS,
      body: badAudioForm,
    });
    expect(badAudioRes.status).toBe(400);
    expect(JSON.stringify(badAudioRes.data)).toContain('Unsupported audio file extension');

    // 7. Webhook replay protection & stale timestamp window rejection
    const hookAgent = (
      await api<AgentSpec>('/api/agents/create-universal', {
        method: 'POST',
        headers: MAKER_HEADERS,
        body: JSON.stringify({ archetype: 'mcp_specialist', name: 'Replay Protected Hook Agent' }),
      })
    ).data;
    const hookCfg = (
      await api<WebhookConfigInfo & { plainSecret: string }>(
        `/api/agents/${hookAgent.id}/webhook`,
        {
          method: 'POST',
          headers: ADMIN_HEADERS,
          body: JSON.stringify({ enabled: true, rotateSecret: true }),
        }
      )
    ).data;

    const replayBody = JSON.stringify({ mode: 'dry_run', inputs: { reference_id: 'WR-88412' } });
    const staleTs = String(Math.floor(Date.now() / 1000) - 600);
    const staleSig = signWebhookPayload(
      hookCfg.plainSecret,
      buildSignedWebhookPayload(staleTs, replayBody)
    );
    const staleRes = await api<{ error: string }>(`/api/webhooks/${hookAgent.id}`, {
      method: 'POST',
      headers: { 'X-Echoform-Signature': staleSig, 'X-Echoform-Timestamp': staleTs },
      body: replayBody,
    });
    expect(staleRes.status).toBe(401);
    expect(staleRes.data.error).toContain('timestamp');

    const freshTs = String(Math.floor(Date.now() / 1000));
    const replaySig = signWebhookPayload(
      hookCfg.plainSecret,
      buildSignedWebhookPayload(freshTs, replayBody)
    );
    const firstHook = await api(`/api/webhooks/${hookAgent.id}`, {
      method: 'POST',
      headers: { 'X-Echoform-Signature': replaySig, 'X-Echoform-Timestamp': freshTs },
      body: replayBody,
    });
    expect(firstHook.status).toBe(201);

    const replayAttempt = await api<{ error: string }>(`/api/webhooks/${hookAgent.id}`, {
      method: 'POST',
      headers: { 'X-Echoform-Signature': replaySig, 'X-Echoform-Timestamp': freshTs },
      body: replayBody,
    });
    expect(replayAttempt.status).toBe(401);
    expect(replayAttempt.data.error).toContain('replay');

    // 8. Async SSRF Guard blocks IPv4-mapped IPv6 and DNS rebinding to RFC1918/metadata IPs
    await expect(assertSafeOutboundUrlAsync('http://[::ffff:127.0.0.1]/secret')).rejects.toThrow(
      'SSRF Guard'
    );
    await expect(
      assertSafeOutboundUrlAsync('http://[::ffff:169.254.169.254]/latest/meta-data/')
    ).rejects.toThrow('SSRF Guard');

    const originalLookup = dns.promises.lookup;
    (dns.promises as { lookup: unknown }).lookup = async () => [
      { address: '10.0.0.5', family: 4 },
    ];
    try {
      await expect(assertSafeOutboundUrlAsync('https://rebind.attacker.example/api')).rejects.toThrow(
        'SSRF Guard'
      );
    } finally {
      (dns.promises as { lookup: unknown }).lookup = originalLookup;
    }

    // 9. CORS allows localhost in dev and omits Allow-Origin for untrusted origins
    const okCors = await fetch(`${baseUrl}/api/health`, {
      headers: { Origin: 'http://localhost:5173' },
    });
    expect(okCors.headers.get('access-control-allow-origin')).toBe('http://localhost:5173');

    const badCors = await fetch(`${baseUrl}/api/health`, {
      headers: { Origin: 'https://evil.attacker.example' },
    });
    expect(badCors.headers.get('access-control-allow-origin')).toBeNull();

    // 10. tickScheduler runs production-promoted agents in 'live' mode
    const cronAgent = (
      await api<AgentSpec>('/api/agents/create-universal', {
        method: 'POST',
        headers: MAKER_HEADERS,
        body: JSON.stringify({ archetype: 'mcp_specialist', name: 'Prod Cron Live Agent' }),
      })
    ).data;
    await db.updateAgent(cronAgent.id, {
      status: 'active',
      environment: 'production',
      trigger: { type: 'schedule', description: 'Every minute', cronExpression: '* * * * *', enabled: true },
    });
    const firedIds = await tickScheduler(db, new Date(2026, 11, 25, 11, 30, 0));
    expect(firedIds).toContain(cronAgent.id);
    const cronRuns = await db.listAgentRuns(cronAgent.id);
    expect(cronRuns[0]?.mode).toBe('live');

    // Final audit chain check
    const auditAfterSec = await api<AuditVerificationResult>('/api/admin/audit/verify', {
      headers: ADMIN_HEADERS,
    });
    expect(auditAfterSec.status).toBe(200);
    expect(auditAfterSec.data.valid).toBe(true);
  });

  it('isolates code.transform in a 64MB worker_threads heap sandbox and exposes OIDC SSO status', async () => {
    // 1. OIDC status endpoint reports unconfigured cleanly when env vars are absent
    const oidcStatus = await api<{ configured: boolean }>('/api/auth/oidc/status');
    expect(oidcStatus.status).toBe(200);
    expect(oidcStatus.data.configured).toBe(false);

    // 2. Normal transform succeeds cleanly in isolated worker thread
    const sandboxAgent = (
      await api<AgentSpec>('/api/agents/create-universal', {
        method: 'POST',
        headers: MAKER_HEADERS,
        body: JSON.stringify({
          archetype: 'data_analyst',
          name: 'Worker Sandbox Verifier',
        }),
      })
    ).data;

    const okBlueprint = [
      {
        id: 'step_ok_transform',
        order: 1,
        title: 'Compute KPI ratio',
        capability: 'code.transform' as const,
        description: 'Pure transform inside worker_threads',
        actionParams: {
          code: 'return { sum: Number(input.a || 0) + Number(input.b || 0) };',
        },
        requiresHumanApproval: false,
        onError: 'abort' as const,
        maxRetries: 0,
      },
    ];
    db.updateAgent(sandboxAgent.id, { blueprint: okBlueprint });

    const okRun = await api<AgentRun>(`/api/agents/${sandboxAgent.id}/runs`, {
      method: 'POST',
      headers: MAKER_HEADERS,
      body: JSON.stringify({ mode: 'dry_run', inputs: { a: 19, b: 23 } }),
    });
    expect(okRun.status).toBe(201);
    expect(okRun.data.status).toBe('completed');
    expect(okRun.data.steps[0]?.artifacts?.[0]?.content).toContain('"sum": 42');
    expect(okRun.data.steps[0]?.outputSummary).toContain('--permission');

    // 3. Memory-bomb allocation fails safely inside the 64MB worker without crashing control plane
    const oomBlueprint = [
      {
        id: 'step_oom_bomb',
        order: 1,
        title: 'Attempt 120MB heap bomb',
        capability: 'code.transform' as const,
        description: 'Verifies V8 worker heap termination',
        actionParams: {
          code: "const chunks = []; for (let i = 0; i < 40; i++) { chunks.push(new Array(500000).fill('x'.repeat(16))); } return { len: chunks.length };",
        },
        requiresHumanApproval: false,
        onError: 'abort' as const,
        maxRetries: 0,
      },
    ];
    db.updateAgent(sandboxAgent.id, { blueprint: oomBlueprint });

    const oomRun = await api<AgentRun>(`/api/agents/${sandboxAgent.id}/runs`, {
      method: 'POST',
      headers: MAKER_HEADERS,
      body: JSON.stringify({ mode: 'dry_run', inputs: {} }),
    });
    expect(oomRun.status).toBe(201);
    expect(oomRun.data.status).toBe('failed');
    expect(oomRun.data.steps[0]?.outputSummary ?? oomRun.data.summary).toMatch(
      /heap|memory|timed out|terminated|exited/i
    );

    // 4. Control plane remains fully responsive right after worker termination
    const readyRes = await api<{ ok: boolean; status: string }>('/api/ready');
    expect(readyRes.status).toBe(200);
    expect(readyRes.data.ok).toBe(true);
    expect(readyRes.data.status).toBe('ready');
  });

  it('synthesizes a custom Windows .exe recording end-to-end into live UIA worker jobs without unintended typing and reaches 100% readiness in enforced mode', async () => {
    // 1. Create a fresh custom desktop session simulating tomorrow's real Windows app test
    const created = await api<RecordingSession>('/api/sessions', {
      method: 'POST',
      headers: MAKER_HEADERS,
      body: JSON.stringify({
        title: 'Branch Loan Ledger Posting',
        description: 'Open MyBankLedger.exe, search account ACC-9921, and click Post Batch with Alt+S.',
        platform: 'desktop',
      }),
    });
    expect(created.status).toBe(201);
    const sessionId = created.data.id;

    // 2. Add real Windows-style step markers (1 typing step + 1 button click/hotkey step)
    const m1 = await api(`/api/sessions/${sessionId}/markers`, {
      method: 'POST',
      headers: MAKER_HEADERS,
      body: JSON.stringify({
        timestampMs: 2500,
        appContext: 'MyBankLedger.exe',
        processName: 'MyBankLedger.exe',
        windowTitle: 'Branch Loan Ledger v4.2',
        uiControl: 'txtAccountSearch',
        label: 'Type account ACC-9921 into search box',
      }),
    });
    expect(m1.status).toBe(201);

    const m2 = await api(`/api/sessions/${sessionId}/markers`, {
      method: 'POST',
      headers: MAKER_HEADERS,
      body: JSON.stringify({
        timestampMs: 6500,
        appContext: 'MyBankLedger.exe',
        processName: 'MyBankLedger.exe',
        windowTitle: 'Branch Loan Ledger v4.2',
        uiControl: 'btnPostBatch',
        hotkey: 'Alt+S',
        label: 'Click Post Batch button',
      }),
    });
    expect(m2.status).toBe(201);

    // 3. Analyze -> confirm custom .exe discovery
    const analyzed = await api<{ session: RecordingSession; analysis: WorkflowAnalysis }>(
      `/api/sessions/${sessionId}/analyze`,
      { method: 'POST', headers: MAKER_HEADERS }
    );
    expect(analyzed.status).toBe(200);
    const customApp = analyzed.data.analysis.detectedApps.find(
      (a) => a.name.toLowerCase().includes('mybankledger') || a.executableHint === 'MyBankLedger.exe'
    );
    expect(customApp).toBeDefined();
    expect(customApp?.isCustomApp).toBe(true);

    // 4. Generate interview, answer all required questions, sign handoff, synthesize agent
    const genQ = await api<{ questions: ClarificationQuestion[] }>(
      `/api/sessions/${sessionId}/interview/generate`,
      { method: 'POST', headers: MAKER_HEADERS, body: JSON.stringify({}) }
    );
    expect(genQ.status).toBe(200);
    for (const q of genQ.data.questions) {
      const answer =
        q.category === 'identity'
          ? 'Branch Loan Ledger Operator'
          : q.suggestedOptions[0] ?? 'Execute directly against MyBankLedger.exe with audit logging.';
      const ans = await api(`/api/sessions/${sessionId}/interview/${q.id}/answer`, {
        method: 'POST',
        headers: MAKER_HEADERS,
        body: JSON.stringify({ answer }),
      });
      expect(ans.status).toBe(200);
    }

    const handoff = await api<RecordingSession>(`/api/sessions/${sessionId}/handoff`, {
      method: 'POST',
      headers: MAKER_HEADERS,
      body: JSON.stringify({ redactionApplied: true, notes: 'Custom Windows .exe live test' }),
    });
    expect(handoff.status).toBe(200);

    const synth = await api<{ agent: AgentSpec }>(`/api/agents/synthesize/${sessionId}`, {
      method: 'POST',
      headers: MAKER_HEADERS,
      body: JSON.stringify({ customName: 'Branch Loan Ledger Operator' }),
    });
    expect(synth.status).toBe(201);
    const agent = synth.data.agent;

    // 5. Promote via Four-Eyes Checker before live execution (draft agents cannot run live)
    const promoted = await api<AgentSpec>(`/api/agents/${agent.id}/promote`, {
      method: 'POST',
      headers: CHECKER_HEADERS,
      body: JSON.stringify({ targetEnvironment: 'production' }),
    });
    expect(promoted.status).toBe(200);
    expect(promoted.data.environment).toBe('production');

    // Run live (approve as independent Checker if Four-Eyes pauses, and execute dispatched worker jobs sequentially)
    const runInputs: Record<string, unknown> = {};
    for (const inp of agent.inputs) {
      runInputs[inp.name] = inp.exampleValue ?? 'TEST-VALUE';
    }
    const runStart = await api<AgentRun>(`/api/agents/${agent.id}/runs`, {
      method: 'POST',
      headers: MAKER_HEADERS,
      body: JSON.stringify({ mode: 'live', inputs: runInputs }),
    });
    expect(runStart.status).toBe(201);

    let activeRun = runStart.data;
    let guard = 0;
    while (activeRun.status !== 'completed' && guard < 15) {
      if (activeRun.status === 'awaiting_approval') {
        const approved = await api<AgentRun>(
          `/api/agents/${agent.id}/runs/${activeRun.id}/approve`,
          {
            method: 'POST',
            headers: CHECKER_HEADERS,
            body: JSON.stringify({
              approved: true,
              note: 'Approved live custom Windows desktop execution.',
            }),
          }
        );
        expect(approved.status).toBe(200);
        activeRun = approved.data;
      } else if (activeRun.status === 'running') {
        const queuedRes = await api<DesktopWorkerJob[]>(
          `/api/worker/jobs?status=queued&runId=${encodeURIComponent(activeRun.id)}`,
          { headers: MAKER_HEADERS }
        );
        expect(queuedRes.status).toBe(200);
        if (queuedRes.data.length === 0) break;
        const job = queuedRes.data[0];
        const claimedRes = await api<DesktopWorkerJob>(`/api/worker/jobs/${job.id}/claim`, {
          method: 'POST',
          headers: MAKER_HEADERS,
          body: JSON.stringify({ workerId: 'win-uia-worker-01' }),
        });
        expect(claimedRes.status).toBe(200);
        const doneRes = await api<DesktopWorkerJob>(`/api/worker/jobs/${job.id}/result`, {
          method: 'POST',
          headers: MAKER_HEADERS,
          body: JSON.stringify({
            workerId: 'win-uia-worker-01',
            status: 'completed',
            output: `Executed ${job.targetApp} step cleanly.`,
          }),
        });
        expect(doneRes.status).toBe(200);
        const refreshed = await api<AgentRun[]>(`/api/agents/${agent.id}/runs`, {
          headers: MAKER_HEADERS,
        });
        activeRun = refreshed.data.find((r) => r.id === activeRun.id)!;
      } else {
        break;
      }
      guard += 1;
    }
    expect(activeRun.status).toBe('completed');

    // 6. Inspect DesktopWorkerJobs for this run & parse ECHOFORM_RPA_SPEC
    const jobsRes = await api<DesktopWorkerJob[]>(
      `/api/worker/jobs?runId=${encodeURIComponent(activeRun.id)}`,
      {
        headers: MAKER_HEADERS,
      }
    );
    expect(jobsRes.status).toBe(200);
    const runJobs = jobsRes.data.filter((j) => j.runId === activeRun.id);
    expect(runJobs.length).toBeGreaterThanOrEqual(2);

    const parsedSpecs = runJobs.map((job) => {
      const match = job.actionScript.match(/^#\s*ECHOFORM_RPA_SPEC:\s*(\{.*\})\s*$/m);
      expect(match?.[1]).toBeTruthy();
      return JSON.parse(match![1]) as {
        executionMode: string;
        processName?: string;
        windowTitle?: string;
        targetElement?: string;
        hotkey?: string;
        shouldType?: boolean;
        inputValue?: string;
      };
    });

    for (const spec of parsedSpecs) {
      expect(spec.executionMode).toBe('live');
      expect(spec.processName).toBe('MyBankLedger.exe');
      expect(spec.windowTitle).toBe('Branch Loan Ledger v4.2');
    }

    const typeSpec = parsedSpecs.find((s) => s.targetElement === 'txtAccountSearch');
    expect(typeSpec).toBeDefined();
    expect(typeSpec?.shouldType).toBe(true);

    const clickSpec = parsedSpecs.find((s) => s.targetElement === 'btnPostBatch');
    expect(clickSpec).toBeDefined();
    expect(clickSpec?.hotkey).toBe('Alt+S');
    expect(clickSpec?.shouldType).toBe(false);
    expect(clickSpec?.inputValue).toBeUndefined();

    // 7. Verify Production Readiness Scorecard reaches 100% (11/11 PASS) on a clean enforced instance with ECHOFORM_MASTER_KEY + active scheduler
    const prevAuthMode = process.env.ECHOFORM_AUTH_MODE;
    const prevMasterKey = process.env.ECHOFORM_MASTER_KEY;
    const prevBootEmail = process.env.ECHOFORM_BOOTSTRAP_ADMIN_EMAIL;
    const prevBootPass = process.env.ECHOFORM_BOOTSTRAP_ADMIN_PASSWORD;
    process.env.ECHOFORM_AUTH_MODE = 'enforced';
    process.env.ECHOFORM_MASTER_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    process.env.ECHOFORM_BOOTSTRAP_ADMIN_EMAIL = 'prod.admin@meridianbank.internal';
    process.env.ECHOFORM_BOOTSTRAP_ADMIN_PASSWORD = 'BootstrapAdmin!2026';

    const enfUploads = fs.mkdtempSync(path.join(os.tmpdir(), 'echoform-enforced-uploads-'));
    const enfCreated = await createApp({ dbPath: ':memory:', uploadsDir: enfUploads });
    let enfServer: Server | undefined;
    startScheduler(enfCreated.db, 60_000);
    try {
      await new Promise<void>((resolve) => {
        enfServer = enfCreated.app.listen(0, '127.0.0.1', () => resolve());
      });
      const enfUrl = `http://127.0.0.1:${(enfServer!.address() as AddressInfo).port}`;

      const loginRes = await fetch(`${enfUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'prod.admin@meridianbank.internal',
          password: 'BootstrapAdmin!2026',
        }),
      });
      expect(loginRes.status).toBe(200);
      let adminCookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0];

      // Rotate initial bootstrap password to satisfy mustChangePassword gate
      const rotateRes = await fetch(`${enfUrl}/api/auth/change-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          currentPassword: 'BootstrapAdmin!2026',
          newPassword: 'RotatedProdAdmin!2026',
        }),
      });
      expect(rotateRes.status).toBe(200);
      const rotatedSetCookie = rotateRes.headers.get('set-cookie');
      if (rotatedSetCookie) {
        adminCookie = rotatedSetCookie.split(';')[0];
      }

      const readinessHttp = await fetch(`${enfUrl}/api/admin/readiness`, {
        headers: { Cookie: adminCookie },
      });
      expect(readinessHttp.status).toBe(200);
      const readinessData = (await readinessHttp.json()) as ProductionReadinessReport;
      expect(readinessData.authMode).toBe('enforced');
      expect(readinessData.scorePercent).toBe(100);
      expect(readinessData.checks.every((c) => c.status === 'pass')).toBe(true);
    } finally {
      stopScheduler();
      if (enfServer) {
        await new Promise<void>((resolve) => enfServer!.close(() => resolve()));
      }
      await enfCreated.db.close();
      fs.rmSync(enfUploads, { recursive: true, force: true });
      if (prevAuthMode === undefined) delete process.env.ECHOFORM_AUTH_MODE;
      else process.env.ECHOFORM_AUTH_MODE = prevAuthMode;
      if (prevMasterKey === undefined) delete process.env.ECHOFORM_MASTER_KEY;
      else process.env.ECHOFORM_MASTER_KEY = prevMasterKey;
      if (prevBootEmail === undefined) delete process.env.ECHOFORM_BOOTSTRAP_ADMIN_EMAIL;
      else process.env.ECHOFORM_BOOTSTRAP_ADMIN_EMAIL = prevBootEmail;
      if (prevBootPass === undefined) delete process.env.ECHOFORM_BOOTSTRAP_ADMIN_PASSWORD;
      else process.env.ECHOFORM_BOOTSTRAP_ADMIN_PASSWORD = prevBootPass;
    }
  });
});

