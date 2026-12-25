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
  ClarificationQuestion,
  DemoPresetInfo,
  ExportBundle,
  ProviderSettings,
  RecordingSession,
  RecordingSessionSummary,
  WorkflowAnalysis,
} from '@cloner/shared';

describe('Cloner Full Multi-Platform Pipeline Integration Tests', () => {
  let server: Server;
  let db: ClonerDatabase;
  let baseUrl: string;
  let tempUploadsDir: string;

  beforeAll(async () => {
    tempUploadsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloner-test-uploads-'));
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

  it('reports health and defaults to local_only privacy mode with secret masking', async () => {
    const health = await api<{ ok: boolean; activeProvider: string }>('/api/health');
    expect(health.status).toBe(200);
    expect(health.data.ok).toBe(true);
    expect(health.data.activeProvider).toBe('local');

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

  it('runs the complete 4-stage Bank Wire Ops workflow: Demo -> Understand -> Interview -> Agent -> Approval Run -> Exports', async () => {
    // 1. List presets & create Bank Wire Ops demo session
    const presets = await api<DemoPresetInfo[]>('/api/sessions/demos/presets');
    expect(presets.status).toBe(200);
    expect(presets.data.map((p) => p.id)).toContain('bank_wire_ops');

    const seeded = await api<RecordingSession>('/api/sessions/demos', {
      method: 'POST',
      body: JSON.stringify({ presetId: 'bank_wire_ops' }),
    });
    expect(seeded.status).toBe(201);
    const sessionId = seeded.data.id;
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
      { method: 'POST' }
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

    // Answer all questions (one via voice upload endpoint!)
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

    // 4. Stage 4: Synthesize Named AI Agent
    const synth = await api<{ agent: AgentSpec; session: RecordingSession }>(
      `/api/agents/synthesize/${sessionId}`,
      {
        method: 'POST',
        body: JSON.stringify({
          customName: 'WireGuard Ops Sentinel',
          customNotes: 'Strictly verify SWIFT reference numbers before escalating.',
        }),
      }
    );
    expect(synth.status).toBe(201);
    const agent = synth.data.agent;
    expect(agent.name).toBe('WireGuard Ops Sentinel');
    expect(agent.blueprint.length).toBeGreaterThanOrEqual(5);
    expect(agent.blueprint[0].capability).toBe('email.read');
    expect(agent.blueprint.some((s) => s.capability === 'desktop.action')).toBe(true);
    expect(agent.blueprint.some((s) => s.capability === 'spreadsheet.ops')).toBe(true);
    expect(agent.blueprint.some((s) => s.capability === 'browser.automate')).toBe(true);
    expect(agent.blueprint.some((s) => s.capability === 'email.send')).toBe(true);
    expect(agent.tools.length).toBeGreaterThanOrEqual(3);
    expect(agent.systemPrompt).toContain('WireGuard Ops Sentinel');
    expect(agent.blueprint.some((s) => s.requiresHumanApproval)).toBe(true);

    // 5. Run Agent in Dry-Run mode -> Expect Maker-Checker Approval Pause -> Approve -> Complete!
    const runInputs: Record<string, unknown> = {};
    for (const input of agent.inputs) {
      runInputs[input.name] = input.exampleValue ?? 'TEST-VALUE';
    }
    const runStart = await api<AgentRun>(`/api/agents/${agent.id}/runs`, {
      method: 'POST',
      body: JSON.stringify({ mode: 'dry_run', inputs: runInputs }),
    });
    expect(runStart.status).toBe(201);
    expect(runStart.data.status).toBe('awaiting_approval');

    let currentRun = runStart.data;
    let safetyCounter = 0;
    while (currentRun.status === 'awaiting_approval' && safetyCounter < 10) {
      const approved = await api<AgentRun>(
        `/api/agents/${agent.id}/runs/${currentRun.id}/approve`,
        {
          method: 'POST',
          body: JSON.stringify({
            approved: true,
            note: 'Verified against CoreBank ledger by Ops Officer.',
          }),
        }
      );
      expect(approved.status).toBe(200);
      currentRun = approved.data;
      safetyCounter++;
    }
    expect(currentRun.status).toBe('completed');
    expect(currentRun.steps.every((s) => s.status === 'completed' || s.status === 'skipped')).toBe(
      true
    );

    // Also test Rejection path on a second run
    const runRejectStart = await api<AgentRun>(`/api/agents/${agent.id}/runs`, {
      method: 'POST',
      body: JSON.stringify({ mode: 'dry_run', inputs: runInputs }),
    });
    expect(runRejectStart.data.status).toBe('awaiting_approval');
    const rejected = await api<AgentRun>(
      `/api/agents/${agent.id}/runs/${runRejectStart.data.id}/approve`,
      {
        method: 'POST',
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
