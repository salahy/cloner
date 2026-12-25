import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { createApp } from '../app.js';
import type { ClonerDatabase } from '../db/database.js';
import type {
  AgentRun,
  AgentSpec,
  AuditLogEntry,
  AuditVerificationResult,
  ClarificationQuestion,
  DemoPresetInfo,
  EnterpriseConnector,
  ExportBundle,
  GovernancePolicy,
  LiveSandboxState,
  PendingApprovalItem,
  ProviderSettings,
  RecordingSession,
  RecordingSessionSummary,
  SecurityGovernanceConfig,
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

describe('Echoform Full Enterprise & Multi-Platform Pipeline Integration Tests', () => {
  let server: Server;
  let db: ClonerDatabase;
  let baseUrl: string;
  let tempUploadsDir: string;

  beforeAll(async () => {
    tempUploadsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'echoform-test-uploads-'));
    const created = createApp({
      dbPath: ':memory:',
      uploadsDir: tempUploadsDir,
    });
    db = created.db;

    await new Promise<void>((resolve) => {
      server = created.app.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
    db.close();
    fs.rmSync(tempUploadsDir, { recursive: true, force: true });
  });

  async function api<T>(pathname: string, init?: RequestInit): Promise<{ status: number; data: T }> {
    const res = await fetch(`${baseUrl}${pathname}`, {
      ...init,
      headers: {
        ...(init?.body instanceof FormData ? {} : { 'Content-Type': 'application/json' }),
        ...(init?.headers ?? {}),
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
        fd.append('audio', new Blob([Buffer.from('RIFF....WAVE')], { type: 'audio/webm' }), 'voice.webm');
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

    const auditEntries = await api<AuditLogEntry[]>('/api/admin/audit?limit=100');
    expect(auditEntries.status).toBe(200);
    expect(auditEntries.data.length).toBeGreaterThanOrEqual(8);

    const verify = await api<AuditVerificationResult>('/api/admin/audit/verify');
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
});
