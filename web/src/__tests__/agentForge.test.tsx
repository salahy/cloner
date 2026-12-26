import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ActiveOperator, AgentRun, AgentSpec } from '@cloner/shared';
import { api } from '../api/client';
import { AgentForgeView } from '../components/AgentForgeView';
import { normalizeScreenshotSrc } from '../utils/screenshotSecurity';

const ADMIN_OP: ActiveOperator = {
  id: 'usr_admin_1',
  name: 'Nadia Khoury',
  email: 'nadia.khoury@corp.internal',
  role: 'admin',
  title: 'InfoSec Lead',
  department: 'Platform Security',
};

const SAMPLE_AGENT: AgentSpec = {
  id: 'agt_wire_1',
  sessionId: 'sess_1',
  name: 'Wire Reconciliation Agent',
  codename: 'WIRE-OPS-01',
  tagline: 'Investigates cross-border wire variances',
  description: 'Checks CoreBank Nostro ledger and reconciles discrepancies.',
  archetype: 'workflow_ops',
  avatarColor: '#2C4A6E',
  avatarInitials: 'WR',
  version: 1,
  status: 'active',
  environment: 'staging',
  targetPlatform: 'cross-platform',
  persona: {
    role: 'Treasury Operations Specialist',
    tone: 'Precise',
    communicationStyle: 'Concise',
  },
  systemPrompt: 'Verify every wire discrepancy before escalating.',
  trigger: {
    type: 'manual',
    description: 'Run on demand',
    enabled: true,
  },
  inputs: [
    {
      name: 'wireRef',
      label: 'Wire Reference',
      type: 'string',
      description: 'SWIFT wire reference ID',
      exampleValue: 'WR-88412',
      required: true,
      source: 'voice',
    },
  ],
  tools: [],
  blueprint: [
    {
      id: 'step_1',
      order: 1,
      title: 'Inspect CoreBank Ledger',
      description: 'Reads wire settlement details',
      capability: 'http.request',
      actionParams: {},
      requiresHumanApproval: false,
      onError: 'ask_human',
      maxRetries: 1,
    },
  ],
  guardrails: ['Never release wire holds without Checker signoff'],
  edgeCaseRules: [],
  successCriteria: ['Discrepancy reconciled'],
  providerUsed: 'local',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

function makeRun(overrides?: Partial<AgentRun>): AgentRun {
  return {
    id: 'run_1',
    agentId: SAMPLE_AGENT.id,
    agentName: SAMPLE_AGENT.name,
    mode: 'dry_run',
    status: 'completed',
    inputs: { wireRef: 'WR-88412' },
    steps: [
      {
        stepId: 'step_1',
        order: 1,
        title: 'Inspect CoreBank Ledger',
        capability: 'http.request',
        status: 'completed',
        durationMs: 120,
        outputSummary: 'Ledger checked',
        artifacts: [],
      },
    ],
    startedAt: '2026-01-01T10:00:00.000Z',
    finishedAt: '2026-01-01T10:00:01.000Z',
    ...overrides,
  };
}

describe('normalizeScreenshotSrc security boundary', () => {
  it('blocks external http(s) URLs, protocol-relative URLs, SVG data URIs, and traversal paths', () => {
    expect(normalizeScreenshotSrc('https://evil.example/beacon.png')).toBeNull();
    expect(normalizeScreenshotSrc('http://tracker.internal/pixel.jpg')).toBeNull();
    expect(normalizeScreenshotSrc('//evil.example/leak.png')).toBeNull();
    expect(
      normalizeScreenshotSrc('data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+')
    ).toBeNull();
    expect(normalizeScreenshotSrc('javascript:alert(1)')).toBeNull();
    expect(normalizeScreenshotSrc('/uploads/../secrets/key.png')).toBeNull();
    expect(normalizeScreenshotSrc('')).toBeNull();
  });

  it('allows safe raster data URIs, same-origin /uploads/ paths, and raw base64', () => {
    const pngDataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ';
    const jpgDataUrl = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/';
    const uploadsPath = '/uploads/session-1/keyframe-1.png';
    const rawBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ';

    expect(normalizeScreenshotSrc(pngDataUrl)).toBe(pngDataUrl);
    expect(normalizeScreenshotSrc(jpgDataUrl)).toBe(jpgDataUrl);
    expect(normalizeScreenshotSrc(uploadsPath)).toBe(uploadsPath);
    expect(normalizeScreenshotSrc(rawBase64)).toBe(`data:image/png;base64,${rawBase64}`);
  });
});

describe('AgentForgeView live execution safeguards & artifact rendering', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('defaults runMode to dry_run and requires confirmation modal before executing a Live Run', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'listAgentRuns').mockResolvedValue([]);
    const runAgentSpy = vi
      .spyOn(api, 'runAgent')
      .mockImplementation(async (_agentId, payload) =>
        makeRun({ id: `run_${payload.mode}`, mode: payload.mode })
      );

    render(
      <AgentForgeView
        agent={SAMPLE_AGENT}
        connectors={[]}
        activeOperator={ADMIN_OP}
        isDemoMode={false}
        initialTab="console"
        onAgentUpdated={vi.fn()}
        onToast={vi.fn()}
      />
    );

    // 1. Safe Dry-Run is active by default
    const dryRunBtn = document.getElementById('btn-mode-dry-run')!;
    const liveRunBtn = document.getElementById('btn-mode-live')!;
    expect(dryRunBtn.className).toContain('is-active');
    expect(liveRunBtn.className).not.toContain('is-active');

    // Executing in dry_run calls api.runAgent immediately with NO confirmation modal
    await user.click(document.getElementById('btn-execute-agent-run')!);
    await waitFor(() => {
      expect(runAgentSpy).toHaveBeenCalledWith(SAMPLE_AGENT.id, {
        mode: 'dry_run',
        inputs: { wireRef: 'WR-88412' },
      });
    });
    expect(document.getElementById('confirm-live-run-modal')).not.toBeInTheDocument();

    // 2. Switch to Live Run -> clicking Run opens confirmation modal without firing API
    await user.click(liveRunBtn);
    expect(liveRunBtn.className).toContain('is-active');
    await user.click(document.getElementById('btn-execute-agent-run')!);

    expect(document.getElementById('confirm-live-run-modal')).toBeInTheDocument();
    expect(runAgentSpy).toHaveBeenCalledTimes(1);

    // Cancelling closes modal without calling api.runAgent
    await user.click(screen.getByRole('button', { name: /^Cancel$/i }));
    expect(document.getElementById('confirm-live-run-modal')).not.toBeInTheDocument();
    expect(runAgentSpy).toHaveBeenCalledTimes(1);

    // Re-opening and confirming executes the live run
    await user.click(document.getElementById('btn-execute-agent-run')!);
    await user.click(document.getElementById('btn-confirm-live-run')!);

    await waitFor(() => {
      expect(runAgentSpy).toHaveBeenCalledWith(SAMPLE_AGENT.id, {
        mode: 'live',
        inputs: { wireRef: 'WR-88412' },
      });
    });
  });

  it('blocks untrusted screenshot beacons in Console artifacts while displaying safe raster and /uploads/ images', async () => {
    const safePng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ';
    const runWithScreenshots = makeRun({
      steps: [
        {
          stepId: 'step_1',
          order: 1,
          title: 'Inspect CoreBank Ledger',
          capability: 'browser.automate',
          status: 'completed',
          durationMs: 250,
          outputSummary: 'Captured screenshots',
          artifacts: [
            {
              label: 'External Beacon Attempt',
              type: 'screenshot',
              content: 'https://evil.example/exfil?token=secret',
            },
            {
              label: 'SVG Injection Attempt',
              type: 'screenshot',
              content: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
            },
            {
              label: 'Safe Inline PNG',
              type: 'screenshot',
              content: safePng,
            },
            {
              label: 'Safe Local Upload',
              type: 'screenshot',
              content: '/uploads/sess_1/screen-1.png',
            },
          ],
        },
      ],
    });

    vi.spyOn(api, 'listAgentRuns').mockResolvedValue([runWithScreenshots]);

    render(
      <AgentForgeView
        agent={SAMPLE_AGENT}
        connectors={[]}
        activeOperator={ADMIN_OP}
        isDemoMode={false}
        initialTab="console"
        onAgentUpdated={vi.fn()}
        onToast={vi.fn()}
      />
    );

    // Wait for run artifacts to render
    expect(await screen.findByText('External Beacon Attempt')).toBeInTheDocument();

    // Blocked external & SVG screenshots render security warnings, never <img> tags
    const blockedNotices = screen.getAllByText(
      /Blocked external or unsupported image source for security/i
    );
    expect(blockedNotices).toHaveLength(2);
    expect(screen.queryByAltText('External Beacon Attempt')).not.toBeInTheDocument();
    expect(screen.queryByAltText('SVG Injection Attempt')).not.toBeInTheDocument();

    // Safe raster data URI and local /uploads/ path render cleanly as <img>
    const safePngImg = screen.getByAltText('Safe Inline PNG') as HTMLImageElement;
    const safeUploadImg = screen.getByAltText('Safe Local Upload') as HTMLImageElement;
    expect(safePngImg.getAttribute('src')).toBe(safePng);
    expect(safeUploadImg.getAttribute('src')).toBe('/uploads/sess_1/screen-1.png');
  });

  it('connects a REST API directly onto a workflow step from the Visual Blueprint modal', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'listAgentRuns').mockResolvedValue([]);
    const createConnSpy = vi.spyOn(api, 'createConnector').mockResolvedValue({
      id: 'conn_graph_mail',
      slug: 'microsoft-graph-mail',
      name: 'Microsoft Graph Mail',
      vendor: 'Custom REST API',
      category: 'core_banking',
      description: 'Graph API for moving emails',
      capabilities: ['http.request'],
      riskTier: 'REVERSIBLE_WRITE',
      authType: 'vault_api_key',
      endpointUrl: 'https://graph.microsoft.com/v1.0',
      vaultSecretPath: 'secret/data/echoform/apis/microsoft-graph-mail',
      allowedDomains: ['graph.microsoft.com'],
      rateLimitPerHour: 1000,
      enabled: true,
      status: 'connected',
      hasSecretConfigured: true,
      config: { apiKeyHeader: 'X-API-Key' },
      createdAt: '2026-12-26T00:00:00Z',
      updatedAt: '2026-12-26T00:00:00Z',
    });
    const updateAgentSpy = vi.spyOn(api, 'updateAgent').mockImplementation(
      async (_id, payload) => ({
        ...SAMPLE_AGENT,
        blueprint: payload.blueprint ?? SAMPLE_AGENT.blueprint,
        tools: payload.tools ?? SAMPLE_AGENT.tools,
      })
    );
    const onAgentUpdated = vi.fn();

    render(
      <AgentForgeView
        agent={SAMPLE_AGENT}
        connectors={[]}
        activeOperator={ADMIN_OP}
        isDemoMode={false}
        initialTab="overview"
        onAgentUpdated={onAgentUpdated}
        onToast={vi.fn()}
      />
    );

    // Open Connect API modal directly from the workflow node
    await user.click(document.getElementById('btn-bp-connect-api-step_1')!);
    expect(document.getElementById('step-api-config-modal')).toBeInTheDocument();

    // Switch step mode to Direct REST API and quick-connect a new API
    await user.click(document.getElementById('tab-step-mode-http')!);
    await user.click(document.getElementById('btn-toggle-quick-api')!);
    await user.type(
      document.getElementById('input-quick-api-name')!,
      'Microsoft Graph Mail'
    );
    await user.type(
      document.getElementById('input-quick-api-url')!,
      'https://graph.microsoft.com/v1.0'
    );
    await user.type(
      document.getElementById('input-quick-api-secret')!,
      'graph-secret-token'
    );
    await user.click(document.getElementById('btn-save-quick-api')!);

    await waitFor(() => {
      expect(createConnSpy).toHaveBeenCalledTimes(1);
    });

    // Set endpoint path and save step back into the workflow blueprint
    await user.type(
      document.getElementById('input-http-url')!,
      '/me/messages/{{{{message_id}}/move'
    );
    await user.click(document.getElementById('btn-save-step-api-config')!);

    await waitFor(() => {
      expect(updateAgentSpy).toHaveBeenCalledTimes(1);
      expect(onAgentUpdated).toHaveBeenCalledTimes(1);
    });

    const savedPayload = updateAgentSpy.mock.calls[0][1];
    expect(savedPayload.blueprint?.[0].capability).toBe('http.request');
    expect(savedPayload.blueprint?.[0].connectorId).toBe('conn_graph_mail');
    expect(savedPayload.blueprint?.[0].actionParams?.path).toBe(
      '/me/messages/{{message_id}}/move'
    );
  });
});
