import { useState } from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ActiveOperator,
  AgentRun,
  AgentSpec,
  RecordingSession,
  WorkflowAnalysis,
} from '@cloner/shared';
import { api } from '../api/client';
import { AgentForgeView } from '../components/AgentForgeView';
import { UnderstandingView } from '../components/UnderstandingView';
import { VisualBlueprintGraph } from '../components/VisualBlueprintGraph';

const ADMIN_OP: ActiveOperator = {
  id: 'usr_admin_canvas',
  name: 'Nadia Khoury',
  email: 'nadia.khoury@corp.internal',
  role: 'admin',
  title: 'Automation Lead',
  department: 'Operations',
};

function makeOutlookAndApiAgent(overrides?: Partial<AgentSpec>): AgentSpec {
  return {
    id: 'agt_canvas_1',
    sessionId: 'sess_canvas_1',
    name: 'Outlook Invoice Triage',
    codename: 'MAIL-TRIAGE-01',
    tagline: 'Organizes Majdi emails and logs invoices via API',
    description: 'Reads Outlook inbox, checks threshold, and syncs to ERP.',
    archetype: 'workflow_ops',
    avatarColor: '#1D6F52',
    avatarInitials: 'OI',
    version: 1,
    status: 'active',
    environment: 'staging',
    targetPlatform: 'desktop',
    persona: {
      role: 'Operations Coordinator',
      tone: 'Direct',
      communicationStyle: 'Concise',
    },
    systemPrompt: 'Organize Majdi emails and post invoice metadata.',
    trigger: {
      type: 'manual',
      description: 'Run on demand',
      enabled: true,
    },
    inputs: [],
    tools: [],
    blueprint: [
      {
        id: 'step_outlook_raw',
        order: 1,
        title: "Move Majdi's email to Payments",
        description: 'Locate latest email from Majdi in Outlook and move it.',
        capability: 'email.read',
        actionParams: {
          appName: 'Microsoft Outlook',
          senderQuery: 'Majdi',
          targetFolder: 'Payments',
        },
        requiresHumanApproval: false,
        onError: 'ask_human',
        maxRetries: 1,
      },
      {
        id: 'step_erp_sync',
        order: 2,
        title: 'Sync Invoice to ERP',
        description: 'Post extracted invoice number to internal ERP.',
        capability: 'desktop.action',
        actionParams: {
          appName: 'Meridian ERP',
          targetElement: 'Save Invoice',
        },
        condition: "amount > 5000",
        requiresHumanApproval: false,
        onError: 'retry',
        maxRetries: 1,
      },
    ],
    guardrails: ['Never delete emails'],
    edgeCaseRules: [],
    successCriteria: ['Email filed and invoice synced'],
    providerUsed: 'local',
    createdAt: '2026-12-26T00:00:00.000Z',
    updatedAt: '2026-12-26T00:00:00.000Z',
    ...overrides,
  };
}

function makeStep2Session(): RecordingSession {
  const analysis: WorkflowAnalysis = {
    id: 'an_canvas_1',
    sessionId: 'sess_canvas_1',
    summary: "Find Majdi's email in Outlook and move it to Payments.",
    goalStatement: "Organize Majdi's payment emails in Outlook",
    detectedPlatform: 'desktop',
    providerUsed: 'local',
    steps: [
      {
        id: 'obs_1',
        index: 1,
        timestampMs: 0,
        title: "Open Majdi's email in Outlook",
        appName: 'Microsoft Outlook',
        actionType: 'open_app',
        visualObservation: 'Open Outlook inbox and locate message from Majdi',
        voiceIntent: 'Find the email from Majdi',
        confidence: 0.95,
      },
      {
        id: 'obs_2',
        index: 2,
        timestampMs: 4000,
        title: 'Move email to Payments folder',
        appName: 'Microsoft Outlook',
        actionType: 'click',
        visualObservation: 'Drag message into Payments folder',
        voiceIntent: 'File under Payments',
        confidence: 0.94,
      },
    ],
    detectedApps: [
      {
        name: 'Microsoft Outlook',
        category: 'email',
        platform: 'desktop',
        suggestedCapability: 'desktop.action',
        automationStrategy: 'outlook_com',
      },
    ],
    detectedVariables: [],
    ambiguities: [],
    estimatedTimeSavedMinutes: 4,
    automationFeasibility: 'high',
    createdAt: '2026-12-26T00:00:00.000Z',
    updatedAt: '2026-12-26T00:00:00.000Z',
  };

  return {
    id: 'sess_canvas_1',
    title: 'Outlook Payments Workflow',
    description: "Move Majdi's email to Payments",
    platform: 'desktop',
    stage: 'understand',
    status: 'analyzed',
    durationMs: 12000,
    createdAt: '2026-12-26T00:00:00.000Z',
    updatedAt: '2026-12-26T00:00:00.000Z',
    media: [],
    transcript: [
      {
        id: 'tr_1',
        sessionId: 'sess_canvas_1',
        startMs: 0,
        endMs: 4000,
        text: 'افتح إيميل مجدي وانقله على مجلد المدفوعات',
        speaker: 'user',
        source: 'manual',
      },
    ],
    markers: [],
    questions: [],
    analysis,
  };
}

function StatefulForgeHarness({
  initialAgent,
  session,
}: {
  initialAgent: AgentSpec;
  session?: RecordingSession | null;
}) {
  const [agent, setAgent] = useState<AgentSpec>(initialAgent);
  return (
    <AgentForgeView
      agent={agent}
      session={session}
      connectors={[]}
      activeOperator={ADMIN_OP}
      isDemoMode={false}
      initialTab="overview"
      onAgentUpdated={setAgent}
      onToast={vi.fn()}
    />
  );
}

function StatefulUnderstandingHarness({
  initialSession,
}: {
  initialSession: RecordingSession;
}) {
  const [session, setSession] = useState<RecordingSession>(initialSession);
  return (
    <UnderstandingView
      session={session}
      connectors={[]}
      onSessionUpdated={setSession}
      onProceedToInterview={vi.fn()}
      onBuildAgentDirect={vi.fn()}
      onBackToCapture={vi.fn()}
      onToast={vi.fn()}
    />
  );
}

describe('Interactive Horizontal Workflow Canvas & Setup Copilot', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders curved SVG Bezier wires, conditional branch fork, and zoom controls on the horizontal canvas', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'listAgentRuns').mockResolvedValue([]);

    const { container } = render(
      <StatefulForgeHarness
        initialAgent={makeOutlookAndApiAgent()}
        session={makeStep2Session()}
      />
    );

    const graphRoot = document.getElementById('visual-blueprint-graph-agt_canvas_1')!;
    expect(graphRoot).toBeInTheDocument();

    // 2 steps -> 3 main curved SVG Bezier wires + 1 curved branch fork wire
    const mainWires = container.querySelectorAll('path.hwf-wire[data-wire-index]');
    expect(mainWires).toHaveLength(3);
    mainWires.forEach((wire) => {
      expect(wire.getAttribute('d')).toContain('C ');
    });

    // Conditional step renders a curved branch fork wire + alternate branch card
    const branchWire = container.querySelector(
      'path.hwf-wire[data-branch-wire="step_erp_sync"]'
    );
    expect(branchWire).toBeInTheDocument();
    expect(branchWire?.getAttribute('d')).toContain('C ');
    expect(screen.getByText('amount > 5000')).toBeInTheDocument();

    // Zoom toolbar buttons work cleanly
    const zoom115 = screen.getByRole('button', { name: '115%' });
    await user.click(zoom115);
    expect(zoom115).toHaveAttribute('aria-pressed', 'true');

    // Watch Clip toggle opens the recording transcript drawer inside Setup Copilot
    const clipBtn = screen.getByRole('button', { name: /Watch Clip/i });
    await user.click(clipBtn);
    expect(
      screen.getByText('افتح إيميل مجدي وانقله على مجلد المدفوعات')
    ).toBeInTheDocument();
  });

  it('inserts a REST API step when clicking + on a wire and persists updated blueprint', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'listAgentRuns').mockResolvedValue([]);
    const updateSpy = vi
      .spyOn(api, 'updateAgent')
      .mockImplementation(async (_id, payload) => ({
        ...makeOutlookAndApiAgent(),
        blueprint: payload.blueprint ?? [],
      }));

    render(<StatefulForgeHarness initialAgent={makeOutlookAndApiAgent()} />);

    // Click midpoint + on the wire between Step 1 and Step 2 (position 2)
    await user.click(
      screen.getByRole('button', { name: 'Insert step at position 2' })
    );

    // Popover shows all 6 step insertion templates
    expect(screen.getByRole('menuitem', { name: /Call REST API/i })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: /Outlook Action/i })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: /Desktop UI Action/i })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: /Condition Branch/i })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: /Approval Gate/i })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: /Notify \/ Alert/i })).toBeInTheDocument();

    await user.click(screen.getByRole('menuitem', { name: /Call REST API/i }));

    await waitFor(() => {
      expect(updateSpy).toHaveBeenCalledTimes(1);
    });

    const savedBlueprint = updateSpy.mock.calls[0][1].blueprint!;
    expect(savedBlueprint).toHaveLength(3);
    expect(savedBlueprint[1].capability).toBe('http.request');
    expect(savedBlueprint[1].title).toBe('Call REST API');
    expect(savedBlueprint.map((s) => s.order)).toEqual([1, 2, 3]);

    // Newly inserted REST API step appears on canvas flagging Needs API URL
    expect(await screen.findByText(/⚠ Needs API URL/i)).toBeInTheDocument();
  });

  it('clicks an Outlook node Needs connection callout to bind Classic Outlook COM and turns the node sage green', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'listAgentRuns').mockResolvedValue([]);
    const initial = makeOutlookAndApiAgent();
    const updateSpy = vi
      .spyOn(api, 'updateAgent')
      .mockImplementation(async (_id, payload) => ({
        ...initial,
        blueprint: payload.blueprint ?? initial.blueprint,
      }));

    render(<StatefulForgeHarness initialAgent={initial} />);

    const outlookNode = document.getElementById('bp-step-node-step_outlook_raw')!;
    expect(outlookNode.className).toContain('is-needs-setup');

    // Click the amber floating callout pill right on the Outlook node
    const calloutBtn = screen.getByRole('button', {
      name: /^⚡ Needs Outlook \/ API$/i,
    });
    await user.click(calloutBtn);

    // 1-click "Use Classic Outlook Desktop (COM)" in the Setup Copilot inspector
    await user.click(
      screen.getByRole('button', { name: /Use Classic Outlook Desktop \(COM\)/i })
    );

    await waitFor(() => {
      expect(updateSpy).toHaveBeenCalledTimes(1);
    });

    const updatedStep = updateSpy.mock.calls[0][1].blueprint![0];
    expect(updatedStep.capability).toBe('desktop.action');
    expect(updatedStep.actionParams.automationStrategy).toBe('outlook_com');

    // Node immediately turns sage green (.is-ready) with Connected / Ready callout
    await waitFor(() => {
      const refreshedNode = document.getElementById('bp-step-node-step_outlook_raw')!;
      expect(refreshedNode.className).toContain('is-ready');
      expect(refreshedNode.className).not.toContain('is-needs-setup');
      expect(refreshedNode).toHaveTextContent(/Connected \/ Ready/i);
    });
  });

  it('reorders steps horizontally using the node arrow controls', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'listAgentRuns').mockResolvedValue([]);
    const initial = makeOutlookAndApiAgent();
    const updateSpy = vi
      .spyOn(api, 'updateAgent')
      .mockImplementation(async (_id, payload) => ({
        ...initial,
        blueprint: payload.blueprint ?? initial.blueprint,
      }));

    render(<StatefulForgeHarness initialAgent={initial} />);

    // Move step 2 ("Sync Invoice to ERP") left to position 1
    await user.click(screen.getByRole('button', { name: 'Move step 2 left' }));

    await waitFor(() => {
      expect(updateSpy).toHaveBeenCalledTimes(1);
    });

    const reordered = updateSpy.mock.calls[0][1].blueprint!;
    expect(reordered[0].id).toBe('step_erp_sync');
    expect(reordered[0].order).toBe(1);
    expect(reordered[1].id).toBe('step_outlook_raw');
    expect(reordered[1].order).toBe(2);
  });

  it('submits an Arabic Copilot edit via api.copilotEditAgent and renders the updated node & reply log', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'listAgentRuns').mockResolvedValue([]);
    const initial = makeOutlookAndApiAgent();

    const updatedAgent: AgentSpec = {
      ...initial,
      environment: 'draft',
      blueprint: [
        ...initial.blueprint,
        {
          id: 'step_ar_approval',
          order: 3,
          title: 'Manager Approval Gate',
          description: 'Wait for manager approval before release.',
          capability: 'notify.user',
          actionParams: { channel: 'approval_queue' },
          requiresHumanApproval: true,
          approvalPrompt: 'Approve payment filing?',
          onError: 'abort',
          maxRetries: 0,
        },
      ],
    };

    const copilotSpy = vi
      .spyOn(api, 'copilotEditAgent')
      .mockResolvedValue({
        agent: updatedAgent,
        summary: 'Added Manager Approval Gate as step 3.',
        changedStepId: 'step_ar_approval',
        demotedToDraft: true,
      });

    render(<StatefulForgeHarness initialAgent={initial} />);

    const copilotInput = screen.getByLabelText(
      /Ask Setup Copilot to edit workflow/i
    ) as HTMLInputElement;
    expect(copilotInput).toHaveAttribute('dir', 'auto');

    await user.type(copilotInput, 'أضف خطوة موافقة قبل النقل');
    await user.click(
      screen.getByRole('button', { name: /Send Copilot edit instruction/i })
    );

    await waitFor(() => {
      expect(copilotSpy).toHaveBeenCalledWith(
        initial.id,
        'أضف خطوة موافقة قبل النقل'
      );
    });

    expect(
      await screen.findByText(/Added Manager Approval Gate as step 3\./i)
    ).toBeInTheDocument();
    expect(
      document.getElementById('bp-step-node-step_ar_approval')
    ).toBeInTheDocument();
  });

  it('renders live run step status visualization, animated active wire, and Warm-Ink telemetry strip', async () => {
    const activeRun: AgentRun = {
      id: 'run_live_canvas_1',
      agentId: 'agt_canvas_1',
      agentName: 'Outlook Invoice Triage',
      mode: 'live',
      status: 'running',
      inputs: {},
      steps: [
        {
          stepId: 'step_outlook_raw',
          order: 1,
          title: "Move Majdi's email to Payments",
          capability: 'email.read',
          status: 'completed',
          durationMs: 145,
          outputSummary: 'Moved 1 email to Payments',
        },
        {
          stepId: 'step_erp_sync',
          order: 2,
          title: 'Sync Invoice to ERP',
          capability: 'desktop.action',
          status: 'running',
          durationMs: 320,
          outputSummary: 'Writing invoice row in ERP…',
        },
      ],
      startedAt: '2026-12-26T12:00:00.000Z',
    };

    vi.spyOn(api, 'listAgentRuns').mockResolvedValue([activeRun]);

    const { container } = render(
      <StatefulForgeHarness initialAgent={makeOutlookAndApiAgent()} />
    );

    // Wait for listAgentRuns to populate activeRun
    const telemetry = await screen.findByRole('region', {
      name: /Live execution telemetry/i,
    });
    expect(telemetry).toHaveTextContent('LIVE RUN');
    expect(telemetry).toHaveTextContent('145ms');
    expect(telemetry).toHaveTextContent('320ms');

    // Step 1 shows completed green state; Step 2 shows vermilion running pulse + animated wire
    const step1Node = document.getElementById('bp-step-node-step_outlook_raw')!;
    const step2Node = document.getElementById('bp-step-node-step_erp_sync')!;
    expect(step1Node.className).toContain('is-run-completed');
    expect(step1Node).toHaveTextContent('✓ Done');
    expect(step2Node.className).toContain('is-run-running');
    expect(step2Node).toHaveTextContent('Running…');

    const activeWire = container.querySelector('path.hwf-wire[data-wire-index="1"]');
    expect(activeWire?.getAttribute('class')).toContain('is-running');
  });

  it('supports Step 2 UnderstandingView horizontal studio Outlook COM binding and session Copilot edit', async () => {
    const user = userEvent.setup();
    const initialSession = makeStep2Session();

    const updateAnalysisSpy = vi
      .spyOn(api, 'updateAnalysisSteps')
      .mockImplementation(async (_sid, payload) => ({
        ...initialSession.analysis!,
        steps: payload.steps ?? initialSession.analysis!.steps,
        updatedAt: '2026-12-26T12:05:00.000Z',
      }));

    const copilotSessionSpy = vi
      .spyOn(api, 'copilotEditSession')
      .mockResolvedValue({
        session: {
          ...initialSession,
          analysis: {
            ...initialSession.analysis!,
            steps: [
              ...initialSession.analysis!.steps,
              {
                id: 'obs_api_3',
                index: 3,
                timestampMs: 8000,
                title: 'Notify Billing Webhook',
                appName: 'REST API',
                actionType: 'api_call',
                visualObservation: 'POST billing event',
                voiceIntent: 'Send webhook notification',
                confidence: 1,
              },
            ],
            updatedAt: '2026-12-26T12:06:00.000Z',
          },
        },
        analysis: initialSession.analysis!,
        summary: 'Added Notify Billing Webhook REST API step.',
        changedStepId: 'obs_api_3',
      });

    render(<StatefulUnderstandingHarness initialSession={initialSession} />);

    // Preserved Step 2 section & Outlook node starts needing connection
    expect(document.getElementById('visual-workflow-map-section')).toBeInTheDocument();
    const obsNode1 = document.getElementById('wf-step-node-obs_1')!;
    expect(obsNode1.className).toContain('is-needs-setup');

    // Bind Classic Outlook COM in 1 click -> persists via updateAnalysisSteps -> turns green
    await user.click(
      screen.getByRole('button', { name: /Use Classic Outlook Desktop \(COM\)/i })
    );
    await waitFor(() => {
      expect(updateAnalysisSpy).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(
        document.getElementById('wf-step-node-obs_1')!.className
      ).toContain('is-ready');
    });

    // Click quick suggestion chip "+ Add REST API" -> calls api.copilotEditSession
    await user.click(screen.getByRole('button', { name: '+ Add REST API' }));
    await waitFor(() => {
      expect(copilotSessionSpy).toHaveBeenCalledWith(
        initialSession.id,
        'Add a REST API step'
      );
    });
    expect(
      await screen.findByText(/Added Notify Billing Webhook REST API step\./i)
    ).toBeInTheDocument();
    expect(document.getElementById('wf-step-node-obs_api_3')).toBeInTheDocument();
  });

  it('disables Delete on a 1-step workflow and handles api.updateAgent / onBlueprintChange rejections without unhandled promise rejections', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'listAgentRuns').mockResolvedValue([]);

    const unhandledRejections: unknown[] = [];
    const onUnhandled = (event: PromiseRejectionEvent) => {
      unhandledRejections.push(event.reason);
    };
    window.addEventListener('unhandledrejection', onUnhandled);

    try {
      const oneStepAgent = makeOutlookAndApiAgent({
        blueprint: [makeOutlookAndApiAgent().blueprint[0]],
      });
      const updateSpy = vi
        .spyOn(api, 'updateAgent')
        .mockRejectedValue(new Error('Validation error: simulated 400 failure'));
      const onToast = vi.fn();

      const { unmount } = render(
        <AgentForgeView
          agent={oneStepAgent}
          connectors={[]}
          activeOperator={ADMIN_OP}
          isDemoMode={false}
          initialTab="overview"
          onAgentUpdated={vi.fn()}
          onToast={onToast}
        />
      );

      // Delete button is disabled on a 1-step workflow with explanatory tooltip
      const deleteBtn = screen.getByRole('button', {
        name: /Delete selected step/i,
      });
      expect(deleteBtn).toBeDisabled();
      expect(deleteBtn).toHaveAttribute(
        'title',
        expect.stringMatching(/at least 1 step is required/i)
      );

      // Triggering an insert whose api.updateAgent rejects surfaces an error toast cleanly
      await user.click(
        screen.getByRole('button', { name: 'Insert step at position 2' })
      );
      await user.click(screen.getByRole('menuitem', { name: /Call REST API/i }));

      await waitFor(() => {
        expect(updateSpy).toHaveBeenCalledTimes(1);
        expect(onToast).toHaveBeenCalledWith(
          'Validation error: simulated 400 failure',
          true
        );
      });

      unmount();

      // Standalone VisualBlueprintGraph also safely catches a rejecting onBlueprintChange
      const graphToast = vi.fn();
      const rejectingChange = vi
        .fn()
        .mockRejectedValue(new Error('Network offline during reorder'));

      render(
        <VisualBlueprintGraph
          agent={makeOutlookAndApiAgent()}
          connectors={[]}
          onBlueprintChange={rejectingChange}
          onToast={graphToast}
        />
      );

      await user.click(screen.getByRole('button', { name: 'Move step 2 left' }));

      await waitFor(() => {
        expect(rejectingChange).toHaveBeenCalledTimes(1);
        expect(graphToast).toHaveBeenCalledWith(
          'Network offline during reorder',
          true
        );
      });

      // Allow microtasks to flush and assert zero unhandled promise rejections
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandledRejections).toHaveLength(0);
    } finally {
      window.removeEventListener('unhandledrejection', onUnhandled);
    }
  });
});
