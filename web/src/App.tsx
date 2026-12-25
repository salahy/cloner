import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  Bot,
  CheckCircle2,
  Inbox,
  Lock,
  LogIn,
  Maximize2,
  Minimize2,
  Monitor,
  Play,
  Plug,
  Radio,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import type { FormEvent } from 'react';
import type {
  ActiveOperator,
  AgentSpec,
  AppMode,
  AuthUser,
  DemoPresetInfo,
  EnterpriseConnector,
  GovernancePolicy,
  PendingApprovalItem,
  ProviderSettings,
  RecordingSession,
  RecordingSessionSummary,
  SecurityGovernanceConfig,
  SessionStage,
} from '@cloner/shared';
import {
  api,
  DEMO_OPERATORS,
  getActiveOperator,
  setActiveOperator,
} from './api/client';
import {
  StudioRail,
  type CaptureNavSection,
  type NavSection,
  type WorkforceNavSection,
} from './components/StudioRail';
import { PipelineHeader } from './components/PipelineHeader';
import { CaptureStudio } from './components/CaptureStudio';
import { UnderstandingView } from './components/UnderstandingView';
import { InterviewView } from './components/InterviewView';
import type { DossierTab } from './components/AgentForgeView';
import { SessionsLibrary } from './components/SessionsLibrary';
import { AgentsRoster } from './components/AgentsRoster';
import { SettingsView } from './components/SettingsView';
import { UniversalAgentCreatorModal } from './components/UniversalAgentCreatorModal';

const AgentForgeView = lazy(() =>
  import('./components/AgentForgeView').then((m) => ({ default: m.AgentForgeView }))
);
const ConnectorsAdminView = lazy(() =>
  import('./components/ConnectorsAdminView').then((m) => ({
    default: m.ConnectorsAdminView,
  }))
);
const GovernanceSecurityView = lazy(() =>
  import('./components/GovernanceSecurityView').then((m) => ({
    default: m.GovernanceSecurityView,
  }))
);
const ApprovalQueueView = lazy(() =>
  import('./components/ApprovalQueueView').then((m) => ({
    default: m.ApprovalQueueView,
  }))
);
const LiveSystemsMonitor = lazy(() =>
  import('./components/LiveSystemsMonitor').then((m) => ({
    default: m.LiveSystemsMonitor,
  }))
);
const AuditTrailView = lazy(() =>
  import('./components/AuditTrailView').then((m) => ({
    default: m.AuditTrailView,
  }))
);

export interface ClonerDesktopSource {
  id: string;
  name: string;
  thumbnailDataUrl: string;
  displayId?: string;
  appIconDataUrl?: string | null;
}

export interface ClonerActiveWindowInfo {
  appName: string;
  windowTitle: string;
  processName?: string;
  uiControl?: string;
  platform: string;
  timestamp: number;
  isSensitiveWindow?: boolean;
  matchedBlocklistRule?: string | null;
}

export interface ClonerDesktopShortcutEvent {
  action: 'toggle-recording' | 'mark-step';
  activeWindow?: ClonerActiveWindowInfo | null;
}

export interface ClonerDesktopBridge {
  isDesktop: true;
  appMode?: AppMode;
  platform: string;
  versions: {
    electron: string;
    node: string;
    chrome: string;
  };
  getDesktopSources: () => Promise<ClonerDesktopSource[]>;
  getActiveWindow: () => Promise<ClonerActiveWindowInfo | null>;
  toggleMiniMode: (enable?: boolean) => Promise<{ miniMode: boolean }>;
  setSensitiveBlocklist?: (patterns: string[]) => Promise<{ ok: boolean }>;
  onShortcut: (
    callback: (event: ClonerDesktopShortcutEvent) => void
  ) => () => void;
}

declare global {
  interface Window {
    clonerDesktop?: ClonerDesktopBridge;
    echoformDesktop?: ClonerDesktopBridge;
  }
}

interface ToastState {
  id: number;
  message: string;
  isError: boolean;
}

function getDesktopBridge(): ClonerDesktopBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  return window.echoformDesktop ?? window.clonerDesktop;
}

function resolveInitialAppMode(): AppMode {
  if (typeof window !== 'undefined') {
    const pathname = window.location.pathname.toLowerCase();
    if (pathname.startsWith('/capture')) return 'capture';
    if (pathname.startsWith('/workforce')) return 'workforce';
    const desktopMode = getDesktopBridge()?.appMode;
    if (desktopMode === 'capture' || desktopMode === 'workforce') {
      return desktopMode;
    }
  }
  return 'workforce';
}

function defaultNavForMode(mode: AppMode): NavSection {
  return mode === 'capture' ? 'capture' : 'intake';
}

function isCaptureNav(nav: NavSection): nav is CaptureNavSection {
  return (
    nav === 'capture' || nav === 'sessions' || nav === 'capture_settings'
  );
}

export function App() {
  const desktopBridge = getDesktopBridge();
  const isDesktopApp = Boolean(desktopBridge?.isDesktop);

  const [appMode, setAppMode] = useState<AppMode>(() => resolveInitialAppMode());
  const [activeNav, setActiveNav] = useState<NavSection>(() =>
    defaultNavForMode(resolveInitialAppMode())
  );
  const [activeStage, setActiveStage] = useState<SessionStage>('capture');
  const [activeSession, setActiveSession] = useState<RecordingSession | null>(
    null
  );
  const [activeAgent, setActiveAgent] = useState<AgentSpec | null>(null);
  const [inspectingAgent, setInspectingAgent] = useState(false);
  const [agentInitialTab, setAgentInitialTab] = useState<DossierTab>('overview');

  // Enterprise & Workspace State
  const [activeOperator, setActiveOperatorState] = useState<ActiveOperator>(() =>
    getActiveOperator()
  );
  const [sessions, setSessions] = useState<RecordingSessionSummary[]>([]);
  const [agents, setAgents] = useState<AgentSpec[]>([]);
  const [connectors, setConnectors] = useState<EnterpriseConnector[]>([]);
  const [policies, setPolicies] = useState<GovernancePolicy[]>([]);
  const [securityConfig, setSecurityConfig] =
    useState<SecurityGovernanceConfig | null>(null);
  const [pendingApprovals, setPendingApprovals] = useState<
    PendingApprovalItem[]
  >([]);
  const [demoPresets, setDemoPresets] = useState<DemoPresetInfo[]>([]);
  const [settings, setSettings] = useState<ProviderSettings | null>(null);
  const [loadingLists, setLoadingLists] = useState(true);

  // Enterprise auth gate (only enforced when backend authMode === 'enforced')
  const [authGate, setAuthGate] = useState<
    'checking' | 'login_required' | 'ready'
  >('checking');
  const [loginEmail, setLoginEmail] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [loginError, setLoginError] = useState<string | null>(null);
  const [loginBusy, setLoginBusy] = useState(false);

  // Workforce Handoff Intake interactive states
  const [forgingSessionId, setForgingSessionId] = useState<string | null>(null);
  const [launchingScenario, setLaunchingScenario] = useState(false);
  const [showIntakeCreatorModal, setShowIntakeCreatorModal] = useState(false);

  const [desktopMiniMode, setDesktopMiniMode] = useState(false);
  const [toast, setToast] = useState<ToastState | null>(null);

  const toastTimerRef = useRef<number | null>(null);
  const activeSessionRef = useRef<RecordingSession | null>(null);

  useEffect(() => {
    activeSessionRef.current = activeSession;
  }, [activeSession]);

  // Sync URL path & browser title cleanly with active App Mode (/capture vs /workforce)
  useEffect(() => {
    const desiredPath = appMode === 'capture' ? '/capture' : '/workforce';
    if (window.location.pathname !== desiredPath) {
      window.history.replaceState(null, '', desiredPath);
    }
    document.title =
      appMode === 'capture'
        ? 'Echoform Capture — Workstation Workflow Recorder'
        : 'Echoform Workforce — Enterprise AI Agents & Operations Portal';
  }, [appMode]);

  // Sync sensitive-window blocklist to Electron Desktop bridge when loaded/updated
  useEffect(() => {
    if (
      desktopBridge?.setSensitiveBlocklist &&
      securityConfig?.sensitiveWindowBlocklist
    ) {
      void desktopBridge
        .setSensitiveBlocklist(securityConfig.sensitiveWindowBlocklist)
        .catch(() => {
          // Non-blocking
        });
    }
  }, [desktopBridge, securityConfig?.sensitiveWindowBlocklist]);

  useEffect(() => {
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }, [appMode, activeNav, activeStage, inspectingAgent]);

  const showToast = useCallback((message: string, isError = false) => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    setToast({ id: Date.now(), message, isError });
    toastTimerRef.current = window.setTimeout(() => {
      setToast(null);
      toastTimerRef.current = null;
    }, 4500);
  }, []);

  const refreshEnterpriseState = useCallback(async () => {
    const [
      sessionsRes,
      agentsRes,
      connectorsRes,
      policiesRes,
      securityRes,
      approvalsRes,
    ] = await Promise.allSettled([
      api.listSessions(),
      api.listAgents(),
      api.listConnectors(),
      api.listPolicies(),
      api.getSecurityConfig(),
      api.listPendingApprovals(),
    ]);

    if (sessionsRes.status === 'fulfilled') setSessions(sessionsRes.value);
    if (agentsRes.status === 'fulfilled') setAgents(agentsRes.value);
    if (connectorsRes.status === 'fulfilled') {
      setConnectors(connectorsRes.value);
    }
    if (policiesRes.status === 'fulfilled') setPolicies(policiesRes.value);
    if (securityRes.status === 'fulfilled') {
      setSecurityConfig(securityRes.value);
    }
    if (approvalsRes.status === 'fulfilled') {
      setPendingApprovals(approvalsRes.value);
    }
  }, []);

  const loadWorkspaceState = useCallback(async (isCancelled?: () => boolean) => {
    setLoadingLists(true);
    const [
      sessionsRes,
      agentsRes,
      connectorsRes,
      policiesRes,
      securityRes,
      approvalsRes,
      presetsRes,
      settingsRes,
    ] = await Promise.allSettled([
      api.listSessions(),
      api.listAgents(),
      api.listConnectors(),
      api.listPolicies(),
      api.getSecurityConfig(),
      api.listPendingApprovals(),
      api.listDemoPresets(),
      api.getSettings(),
    ]);

    if (isCancelled?.()) return;

    if (sessionsRes.status === 'fulfilled') setSessions(sessionsRes.value);
    if (agentsRes.status === 'fulfilled') setAgents(agentsRes.value);
    if (connectorsRes.status === 'fulfilled') {
      setConnectors(connectorsRes.value);
    }
    if (policiesRes.status === 'fulfilled') setPolicies(policiesRes.value);
    if (securityRes.status === 'fulfilled') {
      setSecurityConfig(securityRes.value);
    }
    if (approvalsRes.status === 'fulfilled') {
      setPendingApprovals(approvalsRes.value);
    }
    if (presetsRes.status === 'fulfilled') setDemoPresets(presetsRes.value);
    if (settingsRes.status === 'fulfilled') setSettings(settingsRes.value);

    setLoadingLists(false);
  }, []);

  const handleAuthenticatedOperator = useCallback((user: AuthUser) => {
    const nextOp: ActiveOperator = {
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
      title: user.title,
      department: user.department,
    };
    setActiveOperator(nextOp);
    setActiveOperatorState(nextOp);
  }, []);

  // Load initial Echoform auth state FIRST; gate workspace API calls when authMode === 'enforced'
  useEffect(() => {
    let cancelled = false;
    async function bootstrap() {
      setLoadingLists(true);
      try {
        const authRes = await api.getAuthMe();
        if (cancelled) return;

        if (authRes.user) {
          handleAuthenticatedOperator(authRes.user);
        }

        if (authRes.authMode === 'enforced' && !authRes.authenticated) {
          setAuthGate('login_required');
          setLoadingLists(false);
          return;
        }
      } catch {
        if (cancelled) return;
        // Seamless fallback when auth probe is unavailable (demo_hybrid/dev preview)
      }

      setAuthGate('ready');
      await loadWorkspaceState(() => cancelled);
    }

    void bootstrap();
    return () => {
      cancelled = true;
    };
  }, [handleAuthenticatedOperator, loadWorkspaceState]);

  const handleEnterpriseSignIn = useCallback(
    async (e: FormEvent<HTMLFormElement>) => {
      e.preventDefault();
      if (loginBusy) return;
      const email = loginEmail.trim();
      if (!email || !loginPassword) {
        setLoginError('Please enter your enterprise email and password.');
        return;
      }

      setLoginBusy(true);
      setLoginError(null);
      try {
        const res = await api.login({ email, password: loginPassword });
        if (res.user) {
          handleAuthenticatedOperator(res.user);
        }
        setLoginPassword('');
        setAuthGate('ready');
        await loadWorkspaceState();
        showToast(
          res.user
            ? `Signed in as ${res.user.name} (${res.user.role.toUpperCase()}).`
            : 'Signed in to Echoform.'
        );
      } catch (err) {
        setLoginError(
          err instanceof Error
            ? err.message
            : 'Sign-in failed. Verify your credentials and try again.'
        );
      } finally {
        setLoginBusy(false);
      }
    },
    [
      handleAuthenticatedOperator,
      loadWorkspaceState,
      loginBusy,
      loginEmail,
      loginPassword,
      showToast,
    ]
  );

  // Listen for native Electron Desktop global OS shortcuts
  useEffect(() => {
    const bridge = getDesktopBridge();
    if (!bridge?.onShortcut) return;

    const unsubscribe = bridge.onShortcut((event) => {
      window.dispatchEvent(
        new CustomEvent('cloner:desktop-shortcut', { detail: event })
      );
      window.dispatchEvent(
        new CustomEvent('echoform:desktop-shortcut', { detail: event })
      );

      if (event.action === 'toggle-recording') {
        setAppMode('capture');
        setActiveNav('capture');
        setActiveStage('capture');
        showToast('Desktop hotkey triggered: Toggle Recording.');
        return;
      }

      if (event.action === 'mark-step') {
        if (event.activeWindow?.isSensitiveWindow) {
          showToast(
            `Privacy Guard blocked capture on sensitive window "${event.activeWindow.appName}" (matched rule: ${event.activeWindow.matchedBlocklistRule ?? 'blocklist'}).`,
            true
          );
          return;
        }

        const current = activeSessionRef.current;
        const appName = event.activeWindow?.appName;
        const windowTitle = event.activeWindow?.windowTitle;
        const processName = event.activeWindow?.processName;
        const uiControl = event.activeWindow?.uiControl;

        if (!current) {
          showToast(
            appName
              ? `Active app detected: ${appName}. Start a recording to log step markers.`
              : 'Start a recording session before marking steps.'
          );
          return;
        }

        const label = appName
          ? `Action in ${appName}`
          : 'Desktop Hotkey Step Mark';

        void api
          .addStepMarker(current.id, {
            timestampMs: current.durationMs || 0,
            label,
            note: windowTitle || undefined,
            appContext: appName || undefined,
            windowTitle: windowTitle || undefined,
            processName: processName || undefined,
            uiControl: uiControl || undefined,
          })
          .then(async () => {
            const refreshed = await api.getSession(current.id);
            setActiveSession(refreshed);
            showToast(
              appName
                ? `Marked step in ${appName}${windowTitle ? ` — ${windowTitle}` : ''}`
                : 'Step marker added.'
            );
          })
          .catch((err: unknown) => {
            showToast(
              err instanceof Error ? err.message : 'Failed to mark step',
              true
            );
          });
      }
    });

    return unsubscribe;
  }, [showToast]);

  const handleSelectOperator = useCallback(
    (operator: ActiveOperator) => {
      setActiveOperator(operator);
      setActiveOperatorState(operator);
      void api.demoSwitchUser(operator.role).catch(() => {
        // Silent fallback when authMode === 'enforced'
      });
      showToast(
        `Active operator switched to ${operator.name} (${operator.role.toUpperCase()}).`
      );
    },
    [showToast]
  );

  const handleSwitchToChecker = useCallback(() => {
    const checker =
      DEMO_OPERATORS.find((op) => op.role === 'checker') ?? DEMO_OPERATORS[1];
    if (checker) {
      handleSelectOperator(checker);
    }
  }, [handleSelectOperator]);

  const handleSwitchAppMode = useCallback(
    (mode: AppMode, targetNav?: NavSection) => {
      setAppMode(mode);
      setInspectingAgent(false);
      if (targetNav) {
        setActiveNav(targetNav);
      } else {
        setActiveNav(defaultNavForMode(mode));
      }
      if (mode === 'workforce') {
        void refreshEnterpriseState();
      }
    },
    [refreshEnterpriseState]
  );

  const handleSelectNav = useCallback(
    (nav: NavSection) => {
      if (isCaptureNav(nav)) {
        setAppMode('capture');
      } else {
        setAppMode('workforce');
      }
      setActiveNav(nav);
      if (nav === 'agents') {
        setInspectingAgent(false);
      }
      if (
        nav === 'intake' ||
        nav === 'approvals' ||
        nav === 'connectors' ||
        nav === 'governance' ||
        nav === 'live_systems'
      ) {
        void refreshEnterpriseState();
      }
    },
    [refreshEnterpriseState]
  );

  const handleToggleMiniMode = useCallback(async () => {
    const bridge = getDesktopBridge();
    if (!bridge) return;
    try {
      const res = await bridge.toggleMiniMode(!desktopMiniMode);
      setDesktopMiniMode(res.miniMode);
    } catch {
      showToast('Could not toggle Floating Mini-HUD.', true);
    }
  }, [desktopMiniMode, showToast]);

  const handleNewCapture = useCallback(() => {
    setActiveSession(null);
    setActiveAgent(null);
    setInspectingAgent(false);
    setAppMode('capture');
    setActiveNav('capture');
    setActiveStage('capture');
  }, []);

  const handleSessionCreated = useCallback(
    (session: RecordingSession) => {
      setActiveSession(session);
      setActiveAgent(null);
      setAppMode('capture');
      setActiveNav('capture');
      setActiveStage(session.stage);
      void refreshEnterpriseState();
    },
    [refreshEnterpriseState]
  );

  const handleSessionUpdated = useCallback(
    (session: RecordingSession) => {
      setActiveSession(session);
      void refreshEnterpriseState();
    },
    [refreshEnterpriseState]
  );

  const handleProceedToUnderstand = useCallback(
    (session: RecordingSession) => {
      setActiveSession(session);
      setAppMode('capture');
      setActiveNav('capture');
      setActiveStage('understand');
      void refreshEnterpriseState();
    },
    [refreshEnterpriseState]
  );

  const handleProceedToInterview = useCallback(() => {
    setActiveStage('interview');
    const current = activeSessionRef.current;
    if (current && current.stage !== 'interview' && current.stage !== 'agent') {
      void api
        .updateSession(current.id, { stage: 'interview' })
        .then((updated) => {
          setActiveSession(updated);
          void refreshEnterpriseState();
        })
        .catch(() => {
          // Keep optimistic stage transition
        });
    }
  }, [refreshEnterpriseState]);

  const handleHandoffToWorkforce = useCallback(
    (session: RecordingSession) => {
      setActiveSession(session);
      setAppMode('workforce');
      setActiveNav('intake');
      setInspectingAgent(false);
      showToast(
        `Redacted package for "${session.title}" handed off to Echoform Workforce — ready to forge AI Agent.`
      );
      void refreshEnterpriseState();
    },
    [refreshEnterpriseState, showToast]
  );

  const handleAgentSynthesized = useCallback(
    (agent: AgentSpec, session: RecordingSession) => {
      setActiveAgent(agent);
      setActiveSession(session);
      setAgentInitialTab('overview');
      setAppMode('workforce');
      setActiveNav('agents');
      setInspectingAgent(true);
      showToast(
        `AI Agent "${agent.name}" forged in Echoform Workforce and ready for testing.`
      );
      void refreshEnterpriseState();
    },
    [refreshEnterpriseState, showToast]
  );

  const handleAgentUpdated = useCallback((updated: AgentSpec) => {
    setActiveAgent(updated);
    setAgents((prev) => prev.map((a) => (a.id === updated.id ? updated : a)));
  }, []);

  const handleUniversalAgentCreated = useCallback(
    (agent: AgentSpec) => {
      setAgents((prev) => [agent, ...prev.filter((a) => a.id !== agent.id)]);
      setActiveAgent(agent);
      setActiveSession(null);
      setAgentInitialTab('overview');
      setAppMode('workforce');
      setActiveNav('agents');
      setInspectingAgent(true);
      void refreshEnterpriseState();
    },
    [refreshEnterpriseState]
  );

  const handleOpenSession = useCallback(
    async (sessionId: string) => {
      try {
        const session = await api.getSession(sessionId);
        setActiveSession(session);
        setAppMode('capture');
        setActiveNav('capture');
        setInspectingAgent(false);

        if (session.agentId) {
          try {
            const agent = await api.getAgent(session.agentId);
            setActiveAgent(agent);
          } catch {
            setActiveAgent(null);
          }
        } else {
          setActiveAgent(null);
        }

        setActiveStage(
          session.stage === 'agent' ? 'interview' : session.stage
        );
      } catch (err) {
        showToast(
          err instanceof Error ? err.message : 'Failed to open session',
          true
        );
      }
    },
    [showToast]
  );

  const handleOpenAgentById = useCallback(
    async (agentId: string, tab: DossierTab = 'overview') => {
      try {
        const agent = await api.getAgent(agentId);
        setActiveAgent(agent);
        setAgentInitialTab(tab);
        setAppMode('workforce');
        setActiveNav('agents');
        setInspectingAgent(true);
        if (agent.sessionId) {
          try {
            const session = await api.getSession(agent.sessionId);
            setActiveSession(session);
          } catch {
            setActiveSession(null);
          }
        }
      } catch (err) {
        showToast(
          err instanceof Error ? err.message : 'Failed to open agent',
          true
        );
      }
    },
    [showToast]
  );

  const handleInspectAgent = useCallback(
    (agent: AgentSpec, tab: DossierTab = 'overview') => {
      setActiveAgent(agent);
      setAgentInitialTab(tab);
      setAppMode('workforce');
      setActiveNav('agents');
      setInspectingAgent(true);
      if (agent.sessionId) {
        void api
          .getSession(agent.sessionId)
          .then((session) => setActiveSession(session))
          .catch(() => {
            setActiveSession(null);
          });
      } else {
        setActiveSession(null);
      }
    },
    []
  );

  const handleSelectStage = useCallback(
    (stage: SessionStage) => {
      if (stage === 'agent') {
        if (activeAgent) {
          handleInspectAgent(activeAgent, 'overview');
          return;
        }
        if (activeSession?.agentId) {
          void handleOpenAgentById(activeSession.agentId);
          return;
        }
        showToast(
          'Complete the clarifying interview and hand off to Echoform Workforce to forge your AI agent.'
        );
        if (activeSession) {
          setActiveStage('interview');
        }
        return;
      }

      if ((stage === 'understand' || stage === 'interview') && !activeSession) {
        showToast('Record a workflow or load a demo preset first.');
        setActiveStage('capture');
        return;
      }

      setActiveStage(stage);
    },
    [activeAgent, activeSession, handleInspectAgent, handleOpenAgentById, showToast]
  );

  const handleRenameSession = useCallback(
    async (title: string) => {
      const current = activeSessionRef.current;
      const trimmed = title.trim();
      if (!current || !trimmed || trimmed === current.title) return;
      try {
        const updated = await api.updateSession(current.id, { title: trimmed });
        setActiveSession(updated);
        void refreshEnterpriseState();
      } catch (err) {
        showToast(
          err instanceof Error ? err.message : 'Failed to rename session',
          true
        );
      }
    },
    [refreshEnterpriseState, showToast]
  );

  const handleDeleteSession = useCallback(
    async (sessionId: string) => {
      try {
        await api.deleteSession(sessionId);
        if (activeSessionRef.current?.id === sessionId) {
          setActiveSession(null);
          setActiveStage('capture');
        }
        setSessions((prev) => prev.filter((s) => s.id !== sessionId));
        showToast('Session deleted.');
      } catch (err) {
        showToast(
          err instanceof Error ? err.message : 'Failed to delete session',
          true
        );
      }
    },
    [showToast]
  );

  const handleDeleteAgent = useCallback(
    async (agentId: string) => {
      try {
        await api.deleteAgent(agentId);
        if (activeAgent?.id === agentId) {
          setActiveAgent(null);
          setInspectingAgent(false);
        }
        setAgents((prev) => prev.filter((a) => a.id !== agentId));
        void refreshEnterpriseState();
        showToast('AI agent deleted.');
      } catch (err) {
        showToast(
          err instanceof Error ? err.message : 'Failed to delete agent',
          true
        );
      }
    },
    [activeAgent, refreshEnterpriseState, showToast]
  );

  const handleForgeFromIntake = useCallback(
    async (sessionId: string) => {
      setForgingSessionId(sessionId);
      try {
        const result = await api.synthesizeAgent(sessionId);
        handleAgentSynthesized(result.agent, result.session);
      } catch (err) {
        showToast(
          err instanceof Error ? err.message : 'Failed to forge AI agent',
          true
        );
      } finally {
        setForgingSessionId(null);
      }
    },
    [handleAgentSynthesized, showToast]
  );

  const handleHandoffAndForge = useCallback(
    async (sessionId: string) => {
      setForgingSessionId(sessionId);
      try {
        await api.handoffSession(sessionId, {
          redactionApplied: true,
          notes: 'Redacted enterprise handoff triggered from Workforce Intake.',
        });
        const result = await api.synthesizeAgent(sessionId);
        handleAgentSynthesized(result.agent, result.session);
      } catch (err) {
        showToast(
          err instanceof Error ? err.message : 'Failed to hand off & forge agent',
          true
        );
      } finally {
        setForgingSessionId(null);
      }
    },
    [handleAgentSynthesized, showToast]
  );

  // 1-Click Launch Meridian Bank Real Scenario (creates demo -> hands off -> forges Wire Ops Agent if needed)
  const ensureWireOpsScenarioAgent = useCallback(async (): Promise<AgentSpec | null> => {
    const existing = agents.find((a) =>
      /wire|nostro|settlement|meridian|swift|treasury/i.test(
        `${a.name} ${a.codename} ${a.tagline}`
      )
    );
    if (existing) {
      return existing;
    }

    setLaunchingScenario(true);
    try {
      const demoSession = await api.createDemoSession('bank_wire_ops');
      await api.handoffSession(demoSession.id, {
        redactionApplied: true,
        notes: 'Meridian Bank Cross-Border Wire Ops live scenario handoff.',
      });
      const forged = await api.synthesizeAgent(demoSession.id);
      setActiveSession(forged.session);
      setActiveAgent(forged.agent);
      await refreshEnterpriseState();
      showToast(
        `Forged "${forged.agent.name}" for Meridian Bank Cross-Border Wire Ops!`
      );
      return forged.agent;
    } catch (err) {
      showToast(
        err instanceof Error
          ? err.message
          : 'Failed to launch Meridian Bank scenario',
        true
      );
      return null;
    } finally {
      setLaunchingScenario(false);
    }
  }, [agents, refreshEnterpriseState, showToast]);

  const handleQuickLaunchMeridianScenario = useCallback(async () => {
    const agent = await ensureWireOpsScenarioAgent();
    if (agent) {
      handleInspectAgent(agent, 'console');
    }
  }, [ensureWireOpsScenarioAgent, handleInspectAgent]);

  const handleOpenLiveSystems = useCallback(() => {
    setAppMode('workforce');
    setActiveNav('live_systems' as WorkforceNavSection);
    setInspectingAgent(false);
  }, []);

  const handedOffCount = useMemo(
    () =>
      sessions.filter(
        (s) =>
          Boolean(s.handedOffAt) ||
          s.status === 'handed_off' ||
          s.status === 'ready_to_build'
      ).length,
    [sessions]
  );

  const intakeQueueSessions = useMemo(() => {
    return [...sessions].sort((a, b) => {
      const aScore = a.handedOffAt || a.status === 'handed_off' ? 2 : a.status === 'ready_to_build' ? 1 : 0;
      const bScore = b.handedOffAt || b.status === 'handed_off' ? 2 : b.status === 'ready_to_build' ? 1 : 0;
      if (aScore !== bScore) return bScore - aScore;
      return b.updatedAt.localeCompare(a.updatedAt);
    });
  }, [sessions]);

  const sessionForHeader: RecordingSession | null = activeSession
    ? { ...activeSession, stage: activeStage }
    : null;

  if (authGate === 'checking') {
    return (
      <div className="auth-gate-screen" aria-busy="true">
        <div className="auth-gate-card auth-gate-loading">
          <span className="spinner" />
          <span className="mono" style={{ fontSize: '0.78rem', color: 'var(--ink-secondary)' }}>
            Verifying Echoform workspace session…
          </span>
        </div>
      </div>
    );
  }

  if (authGate === 'login_required') {
    return (
      <div className="auth-gate-screen" aria-label="Echoform Enterprise Sign-In">
        <div className="auth-gate-card">
          <div className="auth-gate-brand">
            <div className="rail-emblem" aria-hidden="true">
              <svg width="24" height="24" viewBox="0 0 64 64" fill="none">
                <circle
                  cx="32"
                  cy="32"
                  r="22.5"
                  stroke="#F6F5F1"
                  strokeOpacity="0.24"
                  strokeWidth="2"
                />
                <path
                  d="M17.5 18.5A20 20 0 0 0 17.5 45.5"
                  stroke="#F6F5F1"
                  strokeWidth="3.4"
                  strokeLinecap="round"
                />
                <path
                  d="M46.5 18.5A20 20 0 0 1 46.5 45.5"
                  stroke="#F6F5F1"
                  strokeWidth="3.4"
                  strokeLinecap="round"
                />
                <circle
                  cx="32"
                  cy="32"
                  r="12.5"
                  stroke="#F6F5F1"
                  strokeWidth="3"
                />
                <circle cx="32" cy="32" r="5.2" fill="#D9381E" />
              </svg>
            </div>
            <div>
              <div className="auth-gate-wordmark">Echoform</div>
              <div className="auth-gate-kicker mono">
                ENTERPRISE ACCESS GATE
              </div>
            </div>
          </div>

          <h1 className="auth-gate-title">Sign in to Echoform</h1>
          <p className="auth-gate-subtitle">
            Authentication is enforced on this workspace. Sign in with your
            enterprise operator credentials to access Echoform Capture and
            Workforce.
          </p>

          <form
            className="auth-gate-form"
            onSubmit={(e) => void handleEnterpriseSignIn(e)}
          >
            <div className="field">
              <label className="field-label" htmlFor="auth-gate-email">
                Work Email
              </label>
              <input
                id="auth-gate-email"
                type="email"
                autoComplete="username"
                className="input"
                placeholder="operator@meridianbank.internal"
                value={loginEmail}
                onChange={(e) => setLoginEmail(e.target.value)}
                required
                autoFocus
              />
            </div>

            <div className="field">
              <label className="field-label" htmlFor="auth-gate-password">
                Password
              </label>
              <input
                id="auth-gate-password"
                type="password"
                autoComplete="current-password"
                className="input"
                placeholder="Enter your password"
                value={loginPassword}
                onChange={(e) => setLoginPassword(e.target.value)}
                required
              />
            </div>

            {loginError && (
              <div className="auth-gate-error" role="alert">
                <AlertCircle size={15} />
                <span>{loginError}</span>
              </div>
            )}

            <button
              id="btn-auth-gate-signin"
              type="submit"
              className="btn btn-primary btn-lg auth-gate-submit"
              disabled={loginBusy}
            >
              {loginBusy ? (
                <>
                  <span className="spinner" />
                  <span>Signing In…</span>
                </>
              ) : (
                <>
                  <LogIn size={16} />
                  <span>Sign In</span>
                </>
              )}
            </button>
          </form>

          <div className="auth-gate-footer mono">
            <Lock size={12} />
            <span>Protected session · Four-Eyes RBAC enforced</span>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="app-shell">
      <StudioRail
        appMode={appMode}
        onSwitchAppMode={handleSwitchAppMode}
        activeNav={activeNav}
        onSelectNav={handleSelectNav}
        onNewCapture={handleNewCapture}
        activeOperator={activeOperator}
        operators={DEMO_OPERATORS}
        onSelectOperator={handleSelectOperator}
        sessionCount={sessions.length}
        handedOffCount={handedOffCount}
        agentCount={agents.length}
        pendingApprovalCount={pendingApprovals.length}
        connectorCount={connectors.length}
        activeProvider={settings?.activeProvider ?? 'local'}
        isDesktopApp={isDesktopApp}
      />

      <div className="app-main">
        {isDesktopApp && (
          <div className="desktop-mini-strip">
            <div className="desktop-mini-shortcuts">
              <strong
                style={{
                  color: 'var(--ink-on-dark)',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                }}
              >
                <Monitor size={13} />
                {appMode === 'capture'
                  ? 'Echoform Capture Desktop'
                  : 'Echoform Workforce Desktop'}
              </strong>
              <span>Cmd/Ctrl+Shift+R: Record</span>
              <span>·</span>
              <span>Cmd/Ctrl+Shift+M: Mark Active Window</span>
            </div>
            <button
              id="btn-toggle-desktop-mini-hud"
              type="button"
              className="btn-dark-ghost"
              onClick={() => void handleToggleMiniMode()}
            >
              {desktopMiniMode ? (
                <>
                  <Maximize2 size={12} />
                  Expand Window
                </>
              ) : (
                <>
                  <Minimize2 size={12} />
                  Floating Mini-HUD
                </>
              )}
            </button>
          </div>
        )}

        {appMode === 'capture' && activeNav === 'capture' && (
          <PipelineHeader
            session={sessionForHeader}
            appMode={appMode}
            onSelectStage={handleSelectStage}
            onRenameSession={(title) => void handleRenameSession(title)}
          />
        )}

        <main className="app-workspace">
          <Suspense
            fallback={
              <div className="panel">
                <div className="empty-state">
                  <span className="spinner" />
                  <h3>Loading workspace module…</h3>
                </div>
              </div>
            }
          >
          {/* ============================================================== */}
          {/* APP 1: ECHOFORM CAPTURE                                        */}
          {/* ============================================================== */}
          {appMode === 'capture' && activeNav === 'capture' && (
            <>
              {activeStage === 'capture' && (
                <CaptureStudio
                  session={activeSession}
                  settings={settings}
                  demoPresets={demoPresets}
                  securityConfig={securityConfig}
                  onSessionCreated={handleSessionCreated}
                  onSessionUpdated={handleSessionUpdated}
                  onProceedToUnderstand={handleProceedToUnderstand}
                  onToast={showToast}
                />
              )}

              {activeStage === 'understand' && activeSession && (
                <UnderstandingView
                  session={activeSession}
                  onSessionUpdated={handleSessionUpdated}
                  onProceedToInterview={handleProceedToInterview}
                  onBackToCapture={() => setActiveStage('capture')}
                  onToast={showToast}
                />
              )}

              {activeStage === 'interview' && activeSession && (
                <InterviewView
                  key={activeSession.id}
                  session={activeSession}
                  settings={settings}
                  appMode={appMode}
                  onSessionUpdated={handleSessionUpdated}
                  onHandoffToWorkforce={handleHandoffToWorkforce}
                  onAgentBuilt={handleAgentSynthesized}
                  onBackToUnderstand={() => setActiveStage('understand')}
                  onToast={showToast}
                />
              )}
            </>
          )}

          {appMode === 'capture' && activeNav === 'sessions' && (
            <SessionsLibrary
              sessions={sessions}
              loading={loadingLists}
              onOpenSession={(id) => void handleOpenSession(id)}
              onOpenAgent={(id) => void handleOpenAgentById(id)}
              onDeleteSession={handleDeleteSession}
              onNewCapture={handleNewCapture}
            />
          )}

          {appMode === 'capture' && activeNav === 'capture_settings' && (
            <SettingsView
              settings={settings}
              isDesktopApp={isDesktopApp}
              activeOperator={activeOperator}
              onSettingsUpdated={setSettings}
              onToast={showToast}
            />
          )}

          {/* ============================================================== */}
          {/* APP 2: ECHOFORM WORKFORCE (ENTERPRISE WORKING SYSTEM)          */}
          {/* ============================================================== */}
          {appMode === 'workforce' && activeNav === 'intake' && (
            <div className="forge-stage">
              <div className="stage-intro">
                <div className="stage-intro-copy">
                  <span className="stage-eyebrow">
                    Echoform Workforce · App 2 Enterprise Portal
                  </span>
                  <h1 className="stage-heading">Handoff Intake & Agent Forge</h1>
                  <p className="stage-description">
                    Receive privacy-redacted workflow packages from Echoform
                    Capture, forge governed AI agents bound to Vault-backed
                    enterprise connectors, and run real multi-system operations.
                  </p>
                </div>
                <div className="stage-actions">
                  <button
                    id="btn-intake-create-universal-agent"
                    type="button"
                    className="btn btn-sm btn-ready"
                    onClick={() => setShowIntakeCreatorModal(true)}
                  >
                    <Sparkles size={14} />
                    Create Any AI Agent Archetype (8 Types)
                  </button>
                  <button
                    id="btn-intake-open-capture"
                    type="button"
                    className="btn btn-sm"
                    onClick={() => handleSwitchAppMode('capture', 'capture')}
                  >
                    <Radio size={14} />
                    Open Echoform Capture
                  </button>
                  <button
                    id="btn-intake-open-live-systems"
                    type="button"
                    className="btn btn-sm btn-primary"
                    onClick={handleOpenLiveSystems}
                  >
                    <Activity size={14} />
                    Live Bank Systems Monitor
                  </button>
                </div>
              </div>

              {/* Quick-Launch Meridian Bank Real Scenario Hero Banner */}
              <section
                className="intake-hero-banner"
                aria-label="Meridian Bank Real Scenario Quick Launch"
              >
                <div className="intake-hero-copy">
                  <span className="stage-eyebrow" style={{ color: 'var(--accent-signal)' }}>
                    End-to-End Real Scenario · Meridian Bank Wire Operations
                  </span>
                  <h2 className="intake-hero-title">
                    Cross-Border Wire Discrepancy (WR-88412) Live Demo
                  </h2>
                  <p className="intake-hero-desc">
                    Launch the complete banking workflow across{' '}
                    <strong>Enterprise Mail (SWIFT MT103)</strong>,{' '}
                    <strong>CoreBank Nostro Ledger</strong> (-$42,500.00
                    variance), <strong>Treasury Excel Recon Workbook</strong>,
                    and <strong>Compliance Case Portal</strong> with enforced
                    Four-Eyes Maker-Checker dual control and SHA-256 audit trail.
                  </p>
                </div>

                <div className="stage-actions">
                  <button
                    id="btn-quick-launch-meridian"
                    type="button"
                    className="btn btn-signal btn-lg"
                    disabled={launchingScenario}
                    onClick={() => void handleQuickLaunchMeridianScenario()}
                  >
                    {launchingScenario ? (
                      <>
                        <span className="spinner" />
                        Preparing Scenario…
                      </>
                    ) : (
                      <>
                        <Play size={16} />
                        Quick-Launch Meridian Bank Scenario
                      </>
                    )}
                  </button>
                </div>
              </section>

              {/* Enterprise Workforce KPI Strip */}
              <section className="ent-kpi-strip" aria-label="Workforce metrics">
                <div className="ent-kpi-card">
                  <div className="ent-kpi-label">
                    <span>Handoff Packages</span>
                    <Inbox size={13} />
                  </div>
                  <div className="ent-kpi-value is-ready">{handedOffCount}</div>
                  <div className="ent-kpi-sub">
                    {sessions.length} total captured workflows
                  </div>
                </div>

                <div className="ent-kpi-card">
                  <div className="ent-kpi-label">
                    <span>Forged AI Agents</span>
                    <Bot size={13} />
                  </div>
                  <div className="ent-kpi-value">{agents.length}</div>
                  <div className="ent-kpi-sub">
                    {agents.filter((a) => a.environment === 'production').length}{' '}
                    in Production
                  </div>
                </div>

                <div className="ent-kpi-card">
                  <div className="ent-kpi-label">
                    <span>Pending Approvals</span>
                    <ShieldAlert size={13} />
                  </div>
                  <div
                    className={`ent-kpi-value ${
                      pendingApprovals.length > 0 ? 'is-amber' : 'is-ready'
                    }`}
                  >
                    {pendingApprovals.length}
                  </div>
                  <div className="ent-kpi-sub">
                    Four-Eyes dual-control queue
                  </div>
                </div>

                <div className="ent-kpi-card">
                  <div className="ent-kpi-label">
                    <span>Live Connectors</span>
                    <Plug size={13} />
                  </div>
                  <div className="ent-kpi-value is-slate">
                    {connectors.filter((c) => c.enabled).length}/{connectors.length}
                  </div>
                  <div className="ent-kpi-sub">Vault-backed tool catalog</div>
                </div>
              </section>

              {/* Handoff Queue Cards */}
              <section className="panel">
                <div className="panel-header">
                  <div>
                    <h2 className="panel-title">
                      Echoform Capture → Echoform Workforce Handoff Queue
                    </h2>
                    <p className="panel-subtitle">
                      Workflows captured and redacted by operations analysts,
                      ready to synthesize into governed executable AI agents.
                    </p>
                  </div>
                  <span className="tag">{intakeQueueSessions.length} items</span>
                </div>

                <div className="panel-body">
                  {loadingLists ? (
                    <div className="empty-state">
                      <span className="spinner" />
                      <h3>Loading handoff queue…</h3>
                    </div>
                  ) : intakeQueueSessions.length === 0 ? (
                    <div className="empty-state">
                      <Sparkles size={28} />
                      <h3>No workflow handoffs received yet</h3>
                      <p>
                        Record or load a preset in Echoform Capture and hand off
                        the redacted package here, or click Quick-Launch
                        Meridian Bank Scenario above.
                      </p>
                      <div className="stage-actions">
                        <button
                          type="button"
                          className="btn btn-primary"
                          onClick={() => void handleQuickLaunchMeridianScenario()}
                        >
                          <Play size={14} />
                          Quick-Launch Meridian Bank Scenario
                        </button>
                        <button
                          type="button"
                          className="btn"
                          onClick={() => handleSwitchAppMode('capture', 'capture')}
                        >
                          <Radio size={14} />
                          Go to Echoform Capture
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="intake-grid">
                      {intakeQueueSessions.map((item) => {
                        const isHandedOff =
                          Boolean(item.handedOffAt) ||
                          item.status === 'handed_off';
                        const isForging = forgingSessionId === item.id;

                        return (
                          <article
                            key={item.id}
                            className={`intake-card ${
                              isHandedOff ? 'is-handed-off' : ''
                            }`}
                          >
                            <div className="intake-card-body">
                              <div className="card-badges">
                                <span className="tag tag-slate">
                                  {item.platform}
                                </span>
                                <div style={{ display: 'flex', gap: 6 }}>
                                  {isHandedOff && (
                                    <span className="tag tag-ready">
                                      <ShieldCheck size={11} />
                                      Redacted Handoff
                                    </span>
                                  )}
                                  <span className="tag mono">{item.status}</span>
                                </div>
                              </div>

                              <h3 className="card-title">{item.title}</h3>
                              {item.description && (
                                <p className="card-desc">{item.description}</p>
                              )}

                              {isHandedOff && (
                                <div className="intake-receipt-strip">
                                  <span>
                                    ✓ PII-Redacted Package Received · SHA-256
                                    Verified
                                  </span>
                                  <span style={{ opacity: 0.85 }}>
                                    Recorded by: {item.recordedBy ?? 'Analyst'}{' '}
                                    {item.handedOffAt
                                      ? `· ${new Date(
                                          item.handedOffAt
                                        ).toLocaleString()}`
                                      : ''}
                                  </span>
                                </div>
                              )}

                              <div className="card-stats">
                                <span>{item.stepCount} observed steps</span>
                                <span>·</span>
                                <span>
                                  {item.answeredQuestions}/{item.totalQuestions}{' '}
                                  interview answers
                                </span>
                              </div>
                            </div>

                            <div className="intake-card-footer">
                              <button
                                type="button"
                                className="btn btn-sm btn-ghost"
                                onClick={() => void handleOpenSession(item.id)}
                              >
                                Inspect in Capture
                              </button>

                              <div className="stage-actions">
                                {item.agentId ? (
                                  <button
                                    id={`btn-open-forged-agent-${item.id}`}
                                    type="button"
                                    className="btn btn-sm btn-ready"
                                    onClick={() =>
                                      void handleOpenAgentById(
                                        item.agentId!,
                                        'overview'
                                      )
                                    }
                                  >
                                    <Bot size={13} />
                                    Open {item.agentName || 'AI Agent'}
                                    <ArrowRight size={13} />
                                  </button>
                                ) : isHandedOff ? (
                                  <button
                                    id={`btn-forge-session-${item.id}`}
                                    type="button"
                                    className="btn btn-sm btn-primary"
                                    disabled={isForging}
                                    onClick={() =>
                                      void handleForgeFromIntake(item.id)
                                    }
                                  >
                                    {isForging ? (
                                      <span className="spinner" />
                                    ) : (
                                      <Sparkles size={13} />
                                    )}
                                    Forge AI Agent
                                  </button>
                                ) : (
                                  <button
                                    id={`btn-handoff-forge-${item.id}`}
                                    type="button"
                                    className="btn btn-sm btn-primary"
                                    disabled={isForging}
                                    onClick={() =>
                                      void handleHandoffAndForge(item.id)
                                    }
                                  >
                                    {isForging ? (
                                      <span className="spinner" />
                                    ) : (
                                      <Sparkles size={13} />
                                    )}
                                    Handoff & Forge Agent
                                  </button>
                                )}
                              </div>
                            </div>
                          </article>
                        );
                      })}
                    </div>
                  )}
                </div>
              </section>
            </div>
          )}

          {appMode === 'workforce' && activeNav === 'agents' && (
            inspectingAgent && activeAgent ? (
              <div className="forge-stage">
                <div>
                  <button
                    id="btn-back-to-agents-roster"
                    type="button"
                    className="btn btn-sm btn-ghost"
                    onClick={() => setInspectingAgent(false)}
                  >
                    <ArrowLeft size={14} />
                    Back to AI Agents Roster
                  </button>
                </div>
                <AgentForgeView
                  key={`${activeAgent.id}:${agentInitialTab}`}
                  agent={activeAgent}
                  session={activeSession}
                  connectors={connectors}
                  activeOperator={activeOperator}
                  initialTab={agentInitialTab}
                  onAgentUpdated={handleAgentUpdated}
                  onAgentPromoted={handleAgentUpdated}
                  onSwitchToChecker={handleSwitchToChecker}
                  onOpenLiveSystems={handleOpenLiveSystems}
                  onRunMutated={refreshEnterpriseState}
                  onBackToInterview={
                    activeSession
                      ? () => {
                          setAppMode('capture');
                          setActiveNav('capture');
                          setActiveStage('interview');
                        }
                      : undefined
                  }
                  onToast={showToast}
                />
              </div>
            ) : (
              <AgentsRoster
                agents={agents}
                loading={loadingLists}
                onInspectAgent={(agent) => handleInspectAgent(agent, 'overview')}
                onAgentCreated={handleUniversalAgentCreated}
                onDeleteAgent={handleDeleteAgent}
                onNewCapture={handleNewCapture}
                onToast={showToast}
              />
            )
          )}

          {appMode === 'workforce' && activeNav === 'approvals' && (
            <ApprovalQueueView
              pendingApprovals={pendingApprovals}
              loading={loadingLists}
              activeOperator={activeOperator}
              fourEyesEnforced={securityConfig?.fourEyesEnforced ?? true}
              onSwitchToChecker={handleSwitchToChecker}
              onDecisionCompleted={refreshEnterpriseState}
              onRefresh={refreshEnterpriseState}
              onOpenAgent={(agentId) => void handleOpenAgentById(agentId, 'console')}
              onOpenLiveSystems={handleOpenLiveSystems}
              onToast={showToast}
            />
          )}

          {appMode === 'workforce' && activeNav === 'live_systems' && (
            <LiveSystemsMonitor
              agents={agents}
              pendingApprovalCount={pendingApprovals.length}
              onOpenAgentConsole={(agent) => handleInspectAgent(agent, 'console')}
              onOpenApprovals={() => handleSelectNav('approvals')}
              onOpenIntake={() => handleSelectNav('intake')}
              onLaunchRealScenario={ensureWireOpsScenarioAgent}
              onStateMutated={refreshEnterpriseState}
              onToast={showToast}
            />
          )}

          {appMode === 'workforce' && activeNav === 'connectors' && (
            <ConnectorsAdminView
              connectors={connectors}
              loading={loadingLists}
              onConnectorsChanged={refreshEnterpriseState}
              onToast={showToast}
            />
          )}

          {appMode === 'workforce' && activeNav === 'governance' && (
            <GovernanceSecurityView
              securityConfig={securityConfig}
              policies={policies}
              loading={loadingLists}
              activeOperator={activeOperator}
              onSecurityConfigUpdated={setSecurityConfig}
              onPoliciesChanged={refreshEnterpriseState}
              onAuthenticatedOperator={handleAuthenticatedOperator}
              onToast={showToast}
            />
          )}

          {appMode === 'workforce' && activeNav === 'audit' && (
            <AuditTrailView onToast={showToast} />
          )}

          {appMode === 'workforce' && activeNav === 'workforce_settings' && (
            <SettingsView
              settings={settings}
              isDesktopApp={isDesktopApp}
              activeOperator={activeOperator}
              onSettingsUpdated={setSettings}
              onToast={showToast}
            />
          )}
          </Suspense>
        </main>
      </div>

      <UniversalAgentCreatorModal
        open={showIntakeCreatorModal}
        agents={agents}
        onClose={() => setShowIntakeCreatorModal(false)}
        onAgentCreated={(agent) => {
          setShowIntakeCreatorModal(false);
          handleUniversalAgentCreated(agent);
        }}
        onToast={showToast}
      />

      {toast && (
        <div
          key={toast.id}
          role="status"
          aria-live="polite"
          className={`toast-banner ${toast.isError ? 'toast-error' : ''}`}
        >
          {toast.isError ? (
            <AlertCircle size={16} />
          ) : (
            <CheckCircle2 size={16} />
          )}
          <span>{toast.message}</span>
        </div>
      )}
    </div>
  );
}

export default App;
