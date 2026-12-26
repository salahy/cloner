import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ActiveOperator, PendingApprovalItem } from '@cloner/shared';
import {
  api,
  DEMO_OPERATORS,
  setActiveOperator,
  setClientAuthMode,
} from '../api/client';
import { StudioRail } from '../components/StudioRail';
import { ApprovalQueueView } from '../components/ApprovalQueueView';
import { ConnectorsAdminView } from '../components/ConnectorsAdminView';
import { WorkforceIntakeView } from '../components/WorkforceIntakeView';

const MAKER_OP: ActiveOperator = {
  id: 'usr_maya_chen',
  name: 'Maya Chen',
  email: 'maya.chen@corp.internal',
  role: 'maker',
  title: 'Senior Wire Analyst',
  department: 'Treasury',
};

const SAMPLE_APPROVAL: PendingApprovalItem = {
  runId: 'run_101',
  agentId: 'agt_101',
  agentName: 'Wire Reconciliation Agent',
  agentCodename: 'WIRE-01',
  mode: 'live',
  initiatedBy: 'Maya Chen',
  initiatedRole: 'maker',
  stepId: 'step_3',
  stepOrder: 3,
  stepTitle: 'Place Nostro Hold',
  capability: 'http.request',
  connectorName: 'CoreBank Ledger',
  approvalPrompt: 'Approve $42,500 Nostro hold release?',
  policyTriggered: 'Four-Eyes High-Value Gate',
  artifacts: [],
  startedAt: '2026-01-01T10:00:00.000Z',
};

describe('Demo-only security boundaries (enforced vs demo_hybrid)', () => {
  afterEach(() => {
    setClientAuthMode('unknown');
    vi.restoreAllMocks();
  });

  it('suppresses X-Echoform-Actor-* headers and approver overrides in enforced mode, and sends them in demo_hybrid mode', async () => {
    const capturedHeaders: Array<Record<string, string>> = [];
    const capturedBodies: Array<Record<string, unknown>> = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      capturedHeaders.push((init?.headers as Record<string, string>) ?? {});
      if (typeof init?.body === 'string') {
        capturedBodies.push(JSON.parse(init.body) as Record<string, unknown>);
      }
      return new Response(JSON.stringify({ id: 'run_101', status: 'completed', steps: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    setActiveOperator(MAKER_OP);

    // 1. Enforced mode: actor headers and approverRole/approverName must be stripped
    setClientAuthMode('enforced');
    await api.listSessions();
    await api.decideApproval('agt_101', 'run_101', {
      approved: true,
      note: 'Verified in enforced mode',
      approverRole: 'checker',
      approverName: 'Spoofed Checker',
    });

    expect(capturedHeaders[0]['X-Echoform-Actor-Id']).toBeUndefined();
    expect(capturedHeaders[0]['X-Echoform-Actor-Name']).toBeUndefined();
    expect(capturedHeaders[0]['X-Echoform-Actor-Role']).toBeUndefined();
    expect(capturedBodies[0]).toEqual({
      approved: true,
      note: 'Verified in enforced mode',
    });
    expect(capturedBodies[0]).not.toHaveProperty('approverRole');
    expect(capturedBodies[0]).not.toHaveProperty('approverName');

    // 2. Demo Hybrid mode: actor headers and approver fields are forwarded cleanly
    setClientAuthMode('demo_hybrid');
    await api.listSessions();
    await api.decideApproval('agt_101', 'run_101', {
      approved: true,
      note: 'Demo countersign',
      approverRole: 'checker',
      approverName: 'David Alvarez',
    });

    expect(capturedHeaders[2]['X-Echoform-Actor-Id']).toBe(MAKER_OP.id);
    expect(capturedHeaders[2]['X-Echoform-Actor-Name']).toBe(MAKER_OP.name);
    expect(capturedHeaders[2]['X-Echoform-Actor-Role']).toBe('maker');
    expect(capturedBodies[1]).toEqual({
      approved: true,
      note: 'Demo countersign',
      approverRole: 'checker',
      approverName: 'David Alvarez',
    });
  });

  it('hides operator switcher in StudioRail during enforced mode and renders it in demo_hybrid mode', () => {
    const { rerender } = render(
      <StudioRail
        appMode="workforce"
        onSwitchAppMode={vi.fn()}
        activeNav="intake"
        onSelectNav={vi.fn()}
        onNewCapture={vi.fn()}
        activeOperator={MAKER_OP}
        operators={[]}
        showOperatorSwitcher={false}
        onSelectOperator={vi.fn()}
        onSignOut={vi.fn()}
        sessionCount={0}
        handedOffCount={0}
        agentCount={0}
        pendingApprovalCount={0}
        connectorCount={0}
        activeProvider="local"
        isDesktopApp={false}
      />
    );

    expect(document.getElementById('operator-role-select')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Sign Out/i })).toBeInTheDocument();

    rerender(
      <StudioRail
        appMode="workforce"
        onSwitchAppMode={vi.fn()}
        activeNav="intake"
        onSelectNav={vi.fn()}
        onNewCapture={vi.fn()}
        activeOperator={DEMO_OPERATORS[0]}
        operators={DEMO_OPERATORS}
        showOperatorSwitcher={true}
        onSelectOperator={vi.fn()}
        sessionCount={0}
        handedOffCount={0}
        agentCount={0}
        pendingApprovalCount={0}
        connectorCount={0}
        activeProvider="local"
        isDesktopApp={false}
      />
    );

    const select = document.getElementById('operator-role-select') as HTMLSelectElement | null;
    expect(select).toBeInTheDocument();
    expect(select?.options.length).toBe(DEMO_OPERATORS.length);
    expect(screen.queryByRole('button', { name: /Sign Out/i })).not.toBeInTheDocument();
  });

  it('suppresses Checker escalation buttons in enforced mode and shows them in demo_hybrid mode', () => {
    const { rerender } = render(
      <ApprovalQueueView
        pendingApprovals={[SAMPLE_APPROVAL]}
        loading={false}
        activeOperator={MAKER_OP}
        fourEyesEnforced={true}
        onSwitchToChecker={undefined}
        onDecisionCompleted={vi.fn()}
        onRefresh={vi.fn()}
        onOpenAgent={vi.fn()}
        onOpenLiveSystems={vi.fn()}
        onToast={vi.fn()}
      />
    );

    // Enforced mode: no Switch to VP Checker buttons anywhere
    expect(
      screen.queryByRole('button', { name: /Switch to VP Checker/i })
    ).not.toBeInTheDocument();

    // Demo mode: Checker escalation buttons appear
    rerender(
      <ApprovalQueueView
        pendingApprovals={[SAMPLE_APPROVAL]}
        loading={false}
        activeOperator={MAKER_OP}
        fourEyesEnforced={true}
        onSwitchToChecker={vi.fn()}
        onDecisionCompleted={vi.fn()}
        onRefresh={vi.fn()}
        onOpenAgent={vi.fn()}
        onOpenLiveSystems={vi.fn()}
        onToast={vi.fn()}
      />
    );

    expect(
      screen.getAllByRole('button', { name: /Switch to VP Checker/i }).length
    ).toBeGreaterThanOrEqual(1);
  });

  it('suppresses Meridian Quick-Launch banner in enforced mode and shows it in demo_hybrid mode', () => {
    const commonProps = {
      loadingLists: false,
      launchingScenario: false,
      forgingSessionId: null,
      sessions: [],
      intakeQueueSessions: [],
      handedOffCount: 0,
      agents: [],
      pendingApprovals: [],
      connectors: [],
      onOpenCreatorModal: vi.fn(),
      onOpenCapture: vi.fn(),
      onOpenLiveSystems: vi.fn(),
      onQuickLaunchMeridianScenario: vi.fn(),
      onOpenSession: vi.fn(),
      onOpenAgentById: vi.fn(),
      onForgeFromIntake: vi.fn(),
      onHandoffAndForge: vi.fn(),
    };

    const { rerender } = render(
      <WorkforceIntakeView {...commonProps} isDemoMode={false} />
    );

    expect(
      screen.queryByRole('button', { name: /Quick-Launch Meridian Bank Scenario/i })
    ).not.toBeInTheDocument();
    expect(screen.queryByText(/WR-88412/i)).not.toBeInTheDocument();

    rerender(<WorkforceIntakeView {...commonProps} isDemoMode={true} />);

    expect(
      screen.getAllByRole('button', { name: /Quick-Launch Meridian Bank Scenario/i }).length
    ).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/WR-88412/i)).toBeInTheDocument();
  });

  it('uses blank connector form defaults in enforced mode and prefills demo MCP template in demo_hybrid mode', async () => {
    const user = userEvent.setup();

    const { unmount } = render(
      <ConnectorsAdminView
        connectors={[]}
        loading={false}
        isDemoMode={false}
        onConnectorsChanged={vi.fn()}
        onToast={vi.fn()}
      />
    );

    await user.click(
      screen.getAllByRole('button', { name: /Register Connector \/ MCP Server/i })[0]
    );
    const enforcedNameInput = document.getElementById('new-connector-name') as HTMLInputElement;
    const enforcedEndpointInput = document.getElementById(
      'new-connector-endpoint'
    ) as HTMLInputElement;
    expect(enforcedNameInput.value).toBe('');
    expect(enforcedEndpointInput.value).toBe('');

    unmount();

    render(
      <ConnectorsAdminView
        connectors={[]}
        loading={false}
        isDemoMode={true}
        onConnectorsChanged={vi.fn()}
        onToast={vi.fn()}
      />
    );

    await user.click(
      screen.getAllByRole('button', { name: /Register Connector \/ MCP Server/i })[0]
    );
    const demoNameInput = document.getElementById('new-connector-name') as HTMLInputElement;
    const demoEndpointInput = document.getElementById(
      'new-connector-endpoint'
    ) as HTMLInputElement;
    expect(demoNameInput.value).toBe('Custom MCP Tool Server');
    expect(demoEndpointInput.value).toBe(
      'https://mcp-server.example.internal/v1/mcp'
    );
  });
});
