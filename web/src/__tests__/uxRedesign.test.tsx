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
import { api, DEMO_OPERATORS, setActiveOperator, setClientAuthMode } from '../api/client';
import { StudioRail } from '../components/StudioRail';
import { PipelineHeader } from '../components/PipelineHeader';
import { CaptureStudio } from '../components/CaptureStudio';
import { UnderstandingView } from '../components/UnderstandingView';
import { AgentForgeView } from '../components/AgentForgeView';

const MAKER_OP: ActiveOperator = {
  id: 'usr_maya_chen',
  name: 'Maya Chen',
  email: 'maya.chen@meridianbank.internal',
  role: 'maker',
  title: 'Senior Wire Operations Analyst',
  department: 'Global Treasury & Settlements',
};

const SAMPLE_ANALYSIS: WorkflowAnalysis = {
  id: 'an_outlook_1',
  sessionId: 'sess_outlook_1',
  summary: "Find Majdi's email in Outlook and move it to the Payments folder.",
  goalStatement: "Move Majdi's email to Payments in Outlook",
  detectedPlatform: 'desktop',
  providerUsed: 'local',
  steps: [
    {
      id: 'st_1',
      index: 1,
      timestampMs: 0,
      title: 'Open Microsoft Outlook',
      appName: 'Microsoft Outlook',
      actionType: 'open_app',
      visualObservation: 'Focus Outlook Inbox',
      voiceIntent: "Locate Majdi's email",
      confidence: 0.96,
    },
    {
      id: 'st_2',
      index: 2,
      timestampMs: 2000,
      title: 'Move email to Payments folder',
      appName: 'Microsoft Outlook',
      actionType: 'click',
      visualObservation: 'Move MailItem to Payments',
      voiceIntent: 'Archive under Payments',
      confidence: 0.95,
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
  estimatedTimeSavedMinutes: 5,
  automationFeasibility: 'high',
  createdAt: '2026-12-26T00:00:00.000Z',
  updatedAt: '2026-12-26T00:00:00.000Z',
};

const SAMPLE_SESSION: RecordingSession = {
  id: 'sess_outlook_1',
  title: "Move Majdi's Email to Payments",
  description: "Open Majdi's email in Outlook and move it to the Payments folder",
  platform: 'desktop',
  stage: 'understand',
  status: 'analyzed',
  durationMs: 0,
  createdAt: '2026-12-26T00:00:00.000Z',
  updatedAt: '2026-12-26T00:00:00.000Z',
  media: [],
  transcript: [],
  markers: [],
  questions: [],
  analysis: SAMPLE_ANALYSIS,
};

function makeDraftAgent(overrides?: Partial<AgentSpec>): AgentSpec {
  return {
    id: 'agt_outlook_1',
    sessionId: 'sess_outlook_1',
    name: 'Outlook Payments Mover',
    codename: 'MAIL-PAY-01',
    tagline: "Moves Majdi's emails to Payments in Classic Outlook",
    description: 'Uses Classic Outlook COM automation on Windows.',
    archetype: 'workflow_ops',
    avatarColor: '#1D6F52',
    avatarInitials: 'OP',
    version: 1,
    status: 'draft',
    environment: 'draft',
    createdBy: 'Maya Chen',
    targetPlatform: 'desktop',
    persona: {
      role: 'Desktop Mail Assistant',
      tone: 'Direct',
      communicationStyle: 'Concise',
    },
    systemPrompt: 'Move matching emails in Classic Outlook.',
    trigger: {
      type: 'manual',
      description: 'Run on demand',
      enabled: true,
    },
    inputs: [
      {
        name: 'senderQuery',
        label: 'Sender Name',
        type: 'string',
        description: 'Sender to search for',
        exampleValue: 'Majdi',
        required: true,
        source: 'voice',
      },
    ],
    tools: [],
    blueprint: [
      {
        id: 'step_outlook_1',
        order: 1,
        title: "Move Majdi's email to Payments",
        description: 'Finds email from Majdi and moves it to Payments folder.',
        capability: 'desktop.action',
        actionParams: {
          automationStrategy: 'outlook_com',
          outlookAction: 'move_email',
          senderQuery: 'Majdi',
          targetFolder: 'Payments',
        },
        requiresHumanApproval: false,
        onError: 'ask_human',
        maxRetries: 1,
      },
    ],
    guardrails: ['Never delete emails'],
    edgeCaseRules: [],
    successCriteria: ['Email moved to Payments'],
    providerUsed: 'local',
    createdAt: '2026-12-26T00:00:00.000Z',
    updatedAt: '2026-12-26T00:00:00.000Z',
    ...overrides,
  };
}

function makeCompletedRun(mode: 'dry_run' | 'live'): AgentRun {
  return {
    id: `run_${mode}_1`,
    agentId: 'agt_outlook_1',
    agentName: 'Outlook Payments Mover',
    mode,
    status: 'completed',
    inputs: { senderQuery: 'Majdi' },
    steps: [
      {
        stepId: 'step_outlook_1',
        order: 1,
        title: "Move Majdi's email to Payments",
        capability: 'desktop.action',
        status: 'completed',
        durationMs: 420,
        outputSummary: 'Moved 1 email from Majdi to Payments',
        artifacts: [],
      },
    ],
    startedAt: '2026-12-26T10:00:00.000Z',
    finishedAt: '2026-12-26T10:00:01.000Z',
  };
}

describe('Clean 3-step UX redesign', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    setClientAuthMode('unknown');
    delete (window as unknown as { echoformDesktop?: unknown }).echoformDesktop;
  });

  it('renders unified StudioRail with always-visible primary items and collapsed Enterprise & Governance accordion with approval pip', async () => {
    const user = userEvent.setup();
    const onSwitchAppMode = vi.fn();
    const onSelectNav = vi.fn();
    const onNewCapture = vi.fn();

    render(
      <StudioRail
        appMode="capture"
        onSwitchAppMode={onSwitchAppMode}
        activeNav="capture"
        onSelectNav={onSelectNav}
        onNewCapture={onNewCapture}
        activeOperator={MAKER_OP}
        operators={[]}
        showOperatorSwitcher={false}
        onSelectOperator={vi.fn()}
        onSignOut={vi.fn()}
        sessionCount={4}
        handedOffCount={2}
        agentCount={3}
        pendingApprovalCount={2}
        connectorCount={5}
        activeProvider="openai"
        isDesktopApp={true}
      />
    );

    // No dual-app switcher tabs anymore
    expect(document.getElementById('switch-app-capture')).not.toBeInTheDocument();
    expect(document.getElementById('switch-app-workforce')).not.toBeInTheDocument();

    // Primary CTA + all 5 primary workspace items visible immediately
    expect(screen.getByRole('button', { name: /New Automation/i })).toBeInTheDocument();
    expect(document.getElementById('nav-capture')).toBeInTheDocument();
    expect(document.getElementById('nav-agents')).toBeInTheDocument();
    expect(document.getElementById('nav-sessions')).toBeInTheDocument();
    expect(document.getElementById('nav-connectors')).toBeInTheDocument();
    expect(document.getElementById('nav-settings')).toBeInTheDocument();

    // Enterprise & Governance accordion is collapsed by default with amber approval pip
    const advToggle = document.getElementById('rail-advanced-toggle')!;
    expect(advToggle).toHaveAttribute('aria-expanded', 'false');
    expect(advToggle).toHaveTextContent('2');
    expect(document.getElementById('nav-approvals')).not.toBeInTheDocument();
    expect(document.getElementById('nav-governance')).not.toBeInTheDocument();

    // Expanding accordion reveals all 5 enterprise governance items
    await user.click(advToggle);
    expect(advToggle).toHaveAttribute('aria-expanded', 'true');
    expect(document.getElementById('nav-approvals')).toBeInTheDocument();
    expect(document.getElementById('nav-governance')).toBeInTheDocument();
    expect(document.getElementById('nav-audit')).toBeInTheDocument();
    expect(document.getElementById('nav-intake')).toBeInTheDocument();
    expect(document.getElementById('nav-live-systems')).toBeInTheDocument();

    // Clicking a workforce item while in capture mode switches mode + selects nav seamlessly
    await user.click(document.getElementById('nav-agents')!);
    expect(onSwitchAppMode).toHaveBeenCalledWith('workforce');
    expect(onSelectNav).toHaveBeenCalledWith('agents');

    // Clicking + New Automation invokes onNewCapture
    await user.click(document.getElementById('rail-new-recording-btn')!);
    expect(onNewCapture).toHaveBeenCalledTimes(1);
  });

  it('renders clean 3-step PipelineHeader and highlights optional Step 2b AI Q&A pill when in interview stage', () => {
    const { rerender } = render(
      <PipelineHeader
        session={SAMPLE_SESSION}
        activeStageOverride="understand"
        onSelectStage={vi.fn()}
        onRenameSession={vi.fn()}
      />
    );

    expect(document.getElementById('pipeline-step-capture')).toHaveTextContent(/Record or Describe/i);
    expect(document.getElementById('pipeline-step-understand')).toHaveTextContent(/Review Workflow & APIs/i);
    expect(document.getElementById('pipeline-step-agent')).toHaveTextContent(/Run Live/i);
    expect(document.getElementById('pipeline-step-interview-pill')).not.toBeInTheDocument();

    rerender(
      <PipelineHeader
        session={SAMPLE_SESSION}
        activeStageOverride="interview"
        onSelectStage={vi.fn()}
        onRenameSession={vi.fn()}
      />
    );
    expect(document.getElementById('pipeline-step-interview-pill')).toHaveTextContent(/2b/i);
  });

  it('supports Quick Describe in Arabic or English for both Create Workflow (Step 2) and Build & Run Now (Step 3)', async () => {
    const user = userEvent.setup();
    const builtAgent = makeDraftAgent();
    const onSessionCreated = vi.fn();
    const onProceedToUnderstand = vi.fn();
    const onQuickAgentBuilt = vi.fn();

    const quickSpy = vi
      .spyOn(api, 'quickDescribeSession')
      .mockImplementation(async (payload) => ({
        session: SAMPLE_SESSION,
        analysis: SAMPLE_ANALYSIS,
        ...(payload.autoBuildAgent ? { agent: builtAgent } : {}),
      }));

    render(
      <CaptureStudio
        session={null}
        settings={null}
        securityConfig={null}
        demoPresets={[]}
        onSessionCreated={onSessionCreated}
        onSessionUpdated={vi.fn()}
        onProceedToUnderstand={onProceedToUnderstand}
        onQuickAgentBuilt={onQuickAgentBuilt}
        onToast={vi.fn()}
      />
    );

    const input = document.getElementById('quick-describe-input') as HTMLTextAreaElement;
    expect(input).toHaveAttribute('dir', 'auto');
    expect(input.placeholder).toContain("Open Majdi's email in Outlook");

    // 1. Create Workflow -> autoBuildAgent: false -> jumps to Step 2
    await user.type(input, 'افتح إيميل مجدي في أوتلوك وانقله إلى مجلد الدفعات');
    await user.click(document.getElementById('btn-quick-describe-workflow')!);

    await waitFor(() => {
      expect(quickSpy).toHaveBeenCalledWith({
        description: 'افتح إيميل مجدي في أوتلوك وانقله إلى مجلد الدفعات',
        autoBuildAgent: false,
      });
    });
    expect(onProceedToUnderstand).toHaveBeenCalledWith(SAMPLE_SESSION);

    // 2. Build & Run Now -> autoBuildAgent: true -> jumps straight to Step 3
    await user.click(document.getElementById('btn-quick-describe-build-run')!);
    await waitFor(() => {
      expect(quickSpy).toHaveBeenCalledWith({
        description: 'افتح إيميل مجدي في أوتلوك وانقله إلى مجلد الدفعات',
        autoBuildAgent: true,
      });
    });
    expect(onQuickAgentBuilt).toHaveBeenCalledWith(builtAgent, SAMPLE_SESSION);
  });

  it('places Visual Workflow Map at the top of UnderstandingView with 1-click Build & Open Runner and secondary AI Questions', async () => {
    const user = userEvent.setup();
    const onBuildAgentDirect = vi.fn().mockResolvedValue(undefined);
    const onProceedToInterview = vi.fn();

    render(
      <UnderstandingView
        session={SAMPLE_SESSION}
        connectors={[]}
        onSessionUpdated={vi.fn()}
        onProceedToInterview={onProceedToInterview}
        onBuildAgentDirect={onBuildAgentDirect}
        onBackToCapture={vi.fn()}
        onToast={vi.fn()}
      />
    );

    expect(document.getElementById('visual-workflow-map-section')).toBeInTheDocument();
    expect(screen.getByText('Outlook COM')).toBeInTheDocument();

    // Primary 1-click Build & Open Runner skips interview
    await user.click(document.getElementById('btn-build-agent-direct')!);
    await waitFor(() => {
      expect(onBuildAgentDirect).toHaveBeenCalledTimes(1);
    });
    expect(onProceedToInterview).not.toHaveBeenCalled();

    // Secondary Refine with AI Questions remains accessible
    await user.click(document.getElementById('btn-refine-with-questions')!);
    expect(onProceedToInterview).toHaveBeenCalledTimes(1);
  });

  it('shows Electron Desktop Runner strip, Overview Run Workflow card, and auto-promotes + auto-arms on Live Run ONLY in demo_hybrid mode', async () => {
    const user = userEvent.setup();
    setClientAuthMode('demo_hybrid');
    setActiveOperator(DEMO_OPERATORS[0]);

    let workerArmed = false;
    const getWorkerStatus = vi.fn(async () => ({
      liveExecutionEnabled: workerArmed,
      workerPollingActive: workerArmed,
      platform: 'win32',
      outlookComSupported: true,
      emergencyStopActive: false,
    }));
    const setLiveExecution = vi.fn(async (enabled: boolean) => {
      workerArmed = enabled;
      return { ok: true, liveDesktopExecution: enabled };
    });

    (window as unknown as { echoformDesktop?: unknown }).echoformDesktop = {
      isDesktop: true,
      platform: 'win32',
      getWorkerStatus,
      setLiveExecution,
    };

    const draftAgent = makeDraftAgent();
    const promotedAgent = makeDraftAgent({
      status: 'active',
      environment: 'production',
      approvedBy: 'David Alvarez',
    });

    vi.spyOn(api, 'listAgentRuns').mockResolvedValue([]);
    const updateAgentSpy = vi
      .spyOn(api, 'updateAgent')
      .mockResolvedValue({ ...draftAgent, status: 'active' });
    const demoSwitchSpy = vi
      .spyOn(api, 'demoSwitchUser')
      .mockResolvedValue({
        authenticated: true,
        authMode: 'demo_hybrid',
        encryptionAtRest: true,
        user: {
          ...DEMO_OPERATORS[1],
          active: true,
          mustChangePassword: false,
          createdAt: '2026-12-26T00:00:00.000Z',
        },
      });
    const promoteSpy = vi
      .spyOn(api, 'promoteAgent')
      .mockResolvedValue(promotedAgent);
    const runSpy = vi
      .spyOn(api, 'runAgent')
      .mockResolvedValue(makeCompletedRun('live'));

    const onAgentUpdated = vi.fn();

    render(
      <AgentForgeView
        agent={draftAgent}
        session={SAMPLE_SESSION}
        connectors={[]}
        activeOperator={DEMO_OPERATORS[0]}
        isDemoMode={true}
        initialTab="overview"
        onAgentUpdated={onAgentUpdated}
        onToast={vi.fn()}
      />
    );

    // Desktop Runner status strip appears on Overview tab showing Paused initially
    const strip = document.getElementById('desktop-runner-status-strip')!;
    expect(strip).toBeInTheDocument();
    await waitFor(() => {
      expect(strip).toHaveTextContent(/Paused/i);
    });
    expect(document.getElementById('overview-quick-run-card')).toBeInTheDocument();
    expect(document.getElementById('btn-bp-connect-api-step_outlook_1')).toBeInTheDocument();

    // 1-click Enable Live PC Runner calls setLiveExecution(true) and refreshes status -> Ready on This PC
    await user.click(document.getElementById('btn-enable-desktop-runner')!);
    await waitFor(() => {
      expect(setLiveExecution).toHaveBeenCalledWith(true);
      expect(strip).toHaveTextContent(/Ready on This PC/i);
    });

    // Pause again to verify Run Live confirmation auto-arms Electron + auto-promotes draft in demo_hybrid
    await user.click(document.getElementById('btn-pause-desktop-runner')!);
    await waitFor(() => {
      expect(strip).toHaveTextContent(/Paused/i);
    });

    await user.click(document.getElementById('btn-overview-run-live')!);
    expect(document.getElementById('confirm-live-run-modal')).toBeInTheDocument();
    await user.click(document.getElementById('btn-confirm-live-run')!);

    await waitFor(() => {
      expect(updateAgentSpy).toHaveBeenCalledWith(draftAgent.id, { status: 'active' });
      expect(promoteSpy).toHaveBeenCalledWith(draftAgent.id, 'production');
      expect(setLiveExecution).toHaveBeenLastCalledWith(true);
      expect(runSpy).toHaveBeenCalledWith(draftAgent.id, {
        mode: 'live',
        inputs: { senderQuery: 'Majdi' },
      });
    });
    expect(demoSwitchSpy).toHaveBeenCalled();
  });

  it('NEVER auto-promotes draft agents when confirming Live Run in enforced mode', async () => {
    const user = userEvent.setup();
    setClientAuthMode('enforced');
    const draftAgent = makeDraftAgent();

    vi.spyOn(api, 'listAgentRuns').mockResolvedValue([]);
    const updateAgentSpy = vi.spyOn(api, 'updateAgent');
    const promoteSpy = vi.spyOn(api, 'promoteAgent');
    const demoSwitchSpy = vi.spyOn(api, 'demoSwitchUser');
    const runSpy = vi
      .spyOn(api, 'runAgent')
      .mockRejectedValue(new Error('Live execution requires agent to be active in PRODUCTION'));

    render(
      <AgentForgeView
        agent={draftAgent}
        connectors={[]}
        activeOperator={MAKER_OP}
        isDemoMode={false}
        initialTab="overview"
        onAgentUpdated={vi.fn()}
        onToast={vi.fn()}
      />
    );

    await user.click(document.getElementById('btn-overview-run-live')!);
    await user.click(document.getElementById('btn-confirm-live-run')!);

    await waitFor(() => {
      expect(runSpy).toHaveBeenCalledTimes(1);
    });
    expect(updateAgentSpy).not.toHaveBeenCalled();
    expect(promoteSpy).not.toHaveBeenCalled();
    expect(demoSwitchSpy).not.toHaveBeenCalled();
  });
});
