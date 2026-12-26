import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  Bot,
  CheckCircle2,
  Inbox,
  KeyRound,
  Lock,
  LogIn,
  LogOut,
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
  ApiError,
  DEMO_OPERATORS,
  getActiveOperator,
  onPasswordChangeRequired,
  onUnauthorized,
  setActiveOperator,
  setClientAuthMode,
  type ClientAuthMode,
} from './api/client';
import {
  StudioRail,
  type CaptureNavSection,
  type NavSection,
  type WorkforceNavSection,
} from './components/StudioRail';
import { PipelineHeader } from './components/PipelineHeader';
import type { DossierTab } from './components/AgentForgeView';
import { ErrorBoundary } from './components/ErrorBoundary';

// Lazy-load both Capture and Workforce surfaces so /workforce never pulls in
// CaptureStudio/PracticeWorkspace and /capture never pulls in Workforce views.
const CaptureStudio = lazy(() =>
  import('./components/CaptureStudio').then((m) => ({ default: m.CaptureStudio }))
);
const UnderstandingView = lazy(() =>
  import('./components/UnderstandingView').then((m) => ({
    default: m.UnderstandingView,
  }))
);
const InterviewView = lazy(() =>
  import('./components/InterviewView').then((m) => ({ default: m.InterviewView }))
);
const SessionsLibrary = lazy(() =>
  import('./components/SessionsLibrary').then((m) => ({
    default: m.SessionsLibrary,
  }))
);
const AgentsRoster = lazy(() =>
  import('./components/AgentsRoster').then((m) => ({ default: m.AgentsRoster }))
);
const SettingsView = lazy(() =>
  import('./components/SettingsView').then((m) => ({ default: m.SettingsView }))
);
const UniversalAgentCreatorModal = lazy(() =>
  import('./components/UniversalAgentCreatorModal').then((m) => ({
    default: m.UniversalAgentCreatorModal,
  }))
);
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

function collectLoadFailures(
  results: PromiseSettledResult<unknown>[],
  labels: Array<string | null>
): string[] {
  const failed: string[] = [];
  results.forEach((res, idx) => {
    const label = labels[idx];
    if (!label || res.status === 'fulfilled') return;
    // 401 triggers login_required; 403 is an expected RBAC boundary for non-admin roles.
    if (res.reason instanceof ApiError && (res.reason.status === 401 || res.reason.status === 403)) {
      return;
    }
    failed.push(label);
  });
  return failed;
}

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
  // Names of workspace lists that failed to load (shown as an error banner with Retry
  // instead of silently rendering misleading empty states).
  const [workspaceLoadErrors, setWorkspaceLoadErrors] = useState<string[]>([]);

  // Enterprise auth gate. Fails CLOSED: if the auth probe errors we show an error/retry
  // screen instead of falling through to the workspace.
  const [authGate, setAuthGate] = useState<
    'checking' | 'login_required' | 'password_change_required' | 'error' | 'ready'
  >('checking');
  const [authProbeError, setAuthProbeError] = useState<string | null>(null);
  const [authProbeAttempt, setAuthProbeAttempt] = useState(0);
  // Auth mode as confirmed by the server; demo-only UI is shown only for 'demo_hybrid'.
  const [authMode, setAuthModeState] = useState<ClientAuthMode>('unknown');
  const isDemoMode = authMode === 'demo_hybrid';
  const [loginEmail, setLoginEmail] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [loginError, setLoginError] = useState<string | null>(null);
  const [loginBusy, setLoginBusy] = useState(false);

  // Forced password rotation state (bootstrapped / rotated accounts with mustChangePassword=true)
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [passwordChangeError, setPasswordChangeError] = useState<string | null>(null);
  const [passwordChangeBusy, setPasswordChangeBusy] = useState(false);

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
    const results = await Promise.allSettled([
      api.listSessions(),
      api.listAgents(),
      api.listConnectors(),
      api.listPolicies(),
      api.getSecurityConfig(),
      api.listPendingApprovals(),
    ]);
    const [
      sessionsRes,
      agentsRes,
      connectorsRes,
      policiesRes,
      securityRes,
      approvalsRes,
    ] = results;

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
    setWorkspaceLoadErrors(
      collectLoadFailures(results, [
        'sessions',
        'agents',
        'connectors',
        'policies',
        'security config',
        'approvals',
      ])
    );
  }, []);

  const loadWorkspaceState = useCallback(async (isCancelled?: () => boolean) => {
    setLoadingLists(true);
    const results = await Promise.allSettled([
      api.listSessions(),
      api.listAgents(),
      api.listConnectors(),
      api.listPolicies(),
      api.getSecurityConfig(),
      api.listPendingApprovals(),
      api.listDemoPresets(),
      api.getSettings(),
    ]);
    const [
      sessionsRes,
      agentsRes,
      connectorsRes,
      policiesRes,
      securityRes,
      approvalsRes,
      presetsRes,
      settingsRes,
    ] = results;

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

    setWorkspaceLoadErrors(
      collectLoadFailures(results, [
        'sessions',
        'agents',
        'connectors',
        'policies',
        'security config',
        'approvals',
        // Demo presets are optional (not served in enforced mode): never an error.
        null,
        'settings',
      ])
    );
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
    if (user.mustChangePassword) {
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setPasswordChangeError(null);
      setAuthGate('password_change_required');
    }
  }, []);

  const applyAuthMode = useCallback((mode: ClientAuthMode) => {
    setClientAuthMode(mode);
    setAuthModeState(mode);
  }, []);

  // Load initial Echoform auth state FIRST; gate workspace API calls when authMode === 'enforced'.
  // Fails closed: a failed probe shows an error/retry screen, never the workspace.
  useEffect(() => {
    let cancelled = false;
    async function bootstrap() {
      setLoadingLists(true);
      setAuthGate('checking');
      setAuthProbeError(null);
      try {
        const authRes = await api.getAuthMe();
        if (cancelled) return;

        applyAuthMode(authRes.authMode === 'demo_hybrid' ? 'demo_hybrid' : 'enforced');

        if (authRes.authMode !== 'demo_hybrid' && !authRes.authenticated) {
          setAuthGate('login_required');
          setLoadingLists(false);
          return;
        }

        if (authRes.user) {
          handleAuthenticatedOperator(authRes.user);
        }

        if (authRes.authenticated && authRes.user?.mustChangePassword) {
          setAuthGate('password_change_required');
          setLoadingLists(false);
          return;
        }
      } catch (err) {
        if (cancelled) return;
        applyAuthMode('unknown');
        setAuthProbeError(
          err instanceof Error
            ? err.message
            : 'Could not verify your Echoform session.'
        );
        setAuthGate('error');
        setLoadingLists(false);
        return;
      }

      setAuthGate('ready');
      await loadWorkspaceState(() => cancelled);
    }

    void bootstrap();
    return () => {
      cancelled = true;
    };
  }, [applyAuthMode, authProbeAttempt, handleAuthenticatedOperator, loadWorkspaceState]);

  // Session expired / revoked mid-session: drop back to the sign-in screen.
  useEffect(() => {
    return onUnauthorized(() => {
      setAuthGate((prev) =>
        prev === 'ready' || prev === 'password_change_required'
          ? 'login_required'
          : prev
      );
      setLoginError('Your session has expired. Please sign in again.');
    });
  }, []);

  // Backend enforces password rotation with 403 PASSWORD_CHANGE_REQUIRED.
  useEffect(() => {
    return onPasswordChangeRequired(() => {
      setAuthGate('password_change_required');
      setPasswordChangeError(
        'A password change is required before accessing Echoform.'
      );
    });
  }, []);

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
        applyAuthMode(res.authMode === 'demo_hybrid' ? 'demo_hybrid' : 'enforced');
        if (res.user) {
          handleAuthenticatedOperator(res.user);
        }
        setLoginPassword('');
        if (res.user?.mustChangePassword) {
          setCurrentPassword('');
          setNewPassword('');
          setConfirmPassword('');
          setPasswordChangeError(null);
          setAuthGate('password_change_required');
          return;
        }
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
      applyAuthMode,
      handleAuthenticatedOperator,
      loadWorkspaceState,
      loginBusy,
      loginEmail,
      loginPassword,
      showToast,
    ]
  );

  const handlePasswordChange = useCallback(
    async (e: FormEvent<HTMLFormElement>) => {
      e.preventDefault();
      if (passwordChangeBusy) return;
      if (!currentPassword || !newPassword || !confirmPassword) {
        setPasswordChangeError('Please fill in your current password and confirm your new password.');
        return;
      }
      if (newPassword !== confirmPassword) {
        setPasswordChangeError('New password and confirmation do not match.');
        return;
      }
      if (newPassword === currentPassword) {
        setPasswordChangeError('New password must be different from your current password.');
        return;
      }

      setPasswordChangeBusy(true);
      setPasswordChangeError(null);
      try {
        await api.changePassword(currentPassword, newPassword);
        // Re-probe /api/auth/me to confirm session and cleared mustChangePassword flag.
        const verified = await api.getAuthMe();
        applyAuthMode(
          verified.authMode === 'demo_hybrid' ? 'demo_hybrid' : 'enforced'
        );
        if (verified.user) {
          handleAuthenticatedOperator(verified.user);
        }
        setCurrentPassword('');
        setNewPassword('');
        setConfirmPassword('');
        if (verified.authenticated && !verified.user?.mustChangePassword) {
          setAuthGate('ready');
          await loadWorkspaceState();
          showToast('Password updated and prior sessions revoked.');
        } else {
          setAuthGate('login_required');
          setLoginError('Password updated. Please sign in with your new password.');
        }
      } catch (err) {
        setPasswordChangeError(
          err instanceof Error
            ? err.message
            : 'Failed to update password. Please check the requirements and try again.'
        );
      } finally {
        setPasswordChangeBusy(false);
      }
    },
    [
      applyAuthMode,
      confirmPassword,
      currentPassword,
      handleAuthenticatedOperator,
      loadWorkspaceState,
      newPassword,
      passwordChangeBusy,
      showToast,
    ]
  );

  const handleSignedOut = useCallback(() => {
    setLoginPassword('');
    setLoginError(null);
    setCurrentPassword('');
    setNewPassword('');
    setConfirmPassword('');
    setPasswordChangeError(null);
    if (!isDemoMode) {
      setAuthGate('login_required');
    } else {
      setAuthProbeAttempt((n) => n + 1);
    }
  }, [isDemoMode]);

  const handleSignOut = useCallback(async () => {
    try {
      await api.logout();
      handleSignedOut();
      showToast('Signed out of Echoform.');
    } catch (err) {
      showToast(
        err instanceof Error ? err.message : 'Failed to sign out.',
        true
      );
    }
  }, [handleSignedOut, showToast]);

  // Listen for native Electron Desktop global OS shortcuts
  useEffect(() => {
    const bridge = getDesktopBridge();
    if (!bridge?.onShortcut) return;

    const unsubscribe = bridge.onShortcut((event) => {
      if (event.action === 'mark-step' && event.activeWindow?.isSensitiveWindow) {
        showToast(
          `Privacy Guard blocked capture on sensitive window "${event.activeWindow.appName}" (matched rule: ${event.activeWindow.matchedBlocklistRule ?? 'blocklist'}).`,
          true
        );
        return;
      }

      const shortcutEvent = new CustomEvent('echoform:desktop-shortcut', {
        detail: event,
        cancelable: true,
      });
      // CaptureStudio listens for this event and calls preventDefault() when mounted.
      const handledByStudio = !window.dispatchEvent(shortcutEvent);

      if (event.action === 'toggle-recording') {
        if (!handledByStudio) {
          setAppMode('capture');
          setActiveNav('capture');
          setActiveStage('capture');
          showToast('Switched to Capture Studio — press shortcut again or click Record.');
        }
        return;
      }

      if (event.action === 'mark-step' && !handledByStudio) {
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
      if (!isDemoMode) {
        showToast(
          'Operator switching is disabled in enforced authentication mode. Sign out and sign in as another user.',
          true
        );
        return;
      }
      void api
        .demoSwitchUser(operator.role)
        .then((res) => {
          if (res.user) {
            handleAuthenticatedOperator(res.user);
          } else {
            setActiveOperator(operator);
            setActiveOperatorState(operator);
          }
          showToast(
            `Active operator switched to ${operator.name} (${operator.role.toUpperCase()}).`
          );
        })
        .catch((err: unknown) => {
          showToast(
            err instanceof Error ? err.message : 'Failed to switch demo operator.',
            true
          );
        });
    },
    [handleAuthenticatedOperator, isDemoMode, showToast]
  );

  const handleSwitchToChecker = useCallback(() => {
    if (!isDemoMode) return;
    const checker =
      DEMO_OPERATORS.find((op) => op.role === 'checker') ?? DEMO_OPERATORS[1];
    if (checker) {
      handleSelectOperator(checker);
    }
  }, [handleSelectOperator, isDemoMode]);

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

  if (authGate === 'error') {
    return (
      <div className="auth-gate-screen" role="alert" aria-label="Session verification failed">
        <div className="auth-gate-card">
          <div className="auth-gate-brand">
            <div className="rail-emblem" aria-hidden="true">
              <AlertCircle size={20} color="#F6F5F1" />
            </div>
            <div>
              <div className="auth-gate-wordmark">Echoform</div>
              <div className="auth-gate-kicker mono">
                SESSION VERIFICATION FAILED
              </div>
            </div>
          </div>

          <h1 className="auth-gate-title">Unable to reach authentication service</h1>
          <p className="auth-gate-subtitle">
            {authProbeError ||
              'The Echoform backend did not respond to session verification. Access stays locked until authentication succeeds.'}
          </p>

          <button
            id="btn-auth-gate-retry"
            type="button"
            className="btn btn-primary btn-lg auth-gate-submit"
            onClick={() => setAuthProbeAttempt((n) => n + 1)}
          >
            Retry Connection
          </button>

          <div className="auth-gate-footer mono">
            <Lock size={12} />
            <span>Fail-closed protection active</span>
          </div>
        </div>
      </div>
    );
  }

  if (authGate === 'password_change_required') {
    return (
      <div
        className="auth-gate-screen"
        aria-label="Echoform Required Password Rotation"
      >
        <div className="auth-gate-card">
          <div className="auth-gate-brand">
            <div className="rail-emblem" aria-hidden="true">
              <KeyRound size={20} color="#F6F5F1" />
            </div>
            <div>
              <div className="auth-gate-wordmark">Echoform</div>
              <div className="auth-gate-kicker mono">
                PASSWORD ROTATION REQUIRED
              </div>
            </div>
          </div>

          <h1 className="auth-gate-title">Update your password</h1>
          <p className="auth-gate-subtitle">
            Signed in as <strong>{activeOperator.name}</strong>
            {activeOperator.email ? ` (${activeOperator.email})` : ''}. Your
            account requires a new password (at least 12 characters with mixed
            case, a digit, and a symbol) before accessing Echoform.
          </p>

          <form
            className="auth-gate-form"
            onSubmit={(e) => void handlePasswordChange(e)}
          >
            <div className="field">
              <label className="field-label" htmlFor="auth-current-password">
                Current Password
              </label>
              <input
                id="auth-current-password"
                type="password"
                autoComplete="current-password"
                className="input"
                placeholder="Enter your current password"
                value={currentPassword}
                onChange={(e) => setCurrentPassword(e.target.value)}
                disabled={passwordChangeBusy}
                required
                autoFocus
              />
            </div>

            <div className="field">
              <label className="field-label" htmlFor="auth-new-password">
                New Password
              </label>
              <input
                id="auth-new-password"
                type="password"
                autoComplete="new-password"
                className="input"
                placeholder="Minimum 12 characters"
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                disabled={passwordChangeBusy}
                required
              />
            </div>

            <div className="field">
              <label className="field-label" htmlFor="auth-confirm-password">
                Confirm New Password
              </label>
              <input
                id="auth-confirm-password"
                type="password"
                autoComplete="new-password"
                className="input"
                placeholder="Re-enter your new password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                disabled={passwordChangeBusy}
                required
              />
            </div>

            {passwordChangeError && (
              <div className="auth-gate-error" role="alert">
                <AlertCircle size={15} />
                <span>{passwordChangeError}</span>
              </div>
            )}

            <button
              id="btn-auth-gate-change-password"
              type="submit"
              className="btn btn-primary btn-lg auth-gate-submit"
              disabled={passwordChangeBusy}
            >
              {passwordChangeBusy ? (
                <>
                  <span className="spinner" />
                  <span>Updating Password…</span>
                </>
              ) : (
                <>
                  <KeyRound size={16} />
                  <span>Update Password &amp; Continue</span>
                </>
              )}
            </button>

            <button
              id="btn-auth-gate-signout"
              type="button"
              className="btn btn-ghost"
              style={{ width: '100%', justifyContent: 'center' }}
              disabled={passwordChangeBusy}
              onClick={() => void handleSignOut()}
            >
              <LogOut size={14} />
              <span>Sign Out</span>
            </button>
          </form>

          <div className="auth-gate-footer mono">
            <Lock size={12} />
            <span>Prior sessions are revoked immediately on rotation</span>
          </div>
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
                placeholder="operator@company.internal"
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
        operators={isDemoMode ? DEMO_OPERATORS : []}
        showOperatorSwitcher={isDemoMode}
        onSelectOperator={handleSelectOperator}
        onSignOut={!isDemoMode ? () => void handleSignOut() : undefined}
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
          {workspaceLoadErrors.length > 0 && (
            <div className="ent-banner is-signal" role="alert" style={{ marginBottom: 16 }}>
              <div className="ent-banner-copy">
                <AlertCircle size={16} style={{ marginTop: 2, flexShrink: 0 }} />
                <div>
                  <div className="ent-banner-title">
                    Some workspace data failed to load
                  </div>
                  <p className="ent-banner-desc">
                    Could not load {workspaceLoadErrors.join(', ')}. Displayed counts or lists may be incomplete.
                  </p>
                </div>
              </div>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void loadWorkspaceState()}
              >
                Retry
              </button>
            </div>
          )}

          <ErrorBoundary
            scope="workspace"
            resetKey={`${appMode}:${activeNav}:${activeStage}:${inspectingAgent}`}
          >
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
                  demoPresets={isDemoMode ? demoPresets : []}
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

              {/* Quick-Launch Meridian Bank Real Scenario Hero Banner (demo_hybrid only) */}
              {isDemoMode && (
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
              )}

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
                        {isDemoMode
                          ? 'Record or load a preset in Echoform Capture and hand off the redacted package here, or click Quick-Launch Meridian Bank Scenario above.'
                          : 'Record a workflow in Echoform Capture and hand off the redacted package here to forge an AI agent.'}
                      </p>
                      <div className="stage-actions">
                        {isDemoMode && (
                          <button
                            type="button"
                            className="btn btn-primary"
                            onClick={() => void handleQuickLaunchMeridianScenario()}
                          >
                            <Play size={14} />
                            Quick-Launch Meridian Bank Scenario
                          </button>
                        )}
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
                  isDemoMode={isDemoMode}
                  initialTab={agentInitialTab}
                  onAgentUpdated={handleAgentUpdated}
                  onAgentPromoted={handleAgentUpdated}
                  onSwitchToChecker={isDemoMode ? handleSwitchToChecker : undefined}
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
              onSwitchToChecker={isDemoMode ? handleSwitchToChecker : undefined}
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
              isDemoMode={isDemoMode}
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
              isDemoMode={isDemoMode}
              onSecurityConfigUpdated={setSecurityConfig}
              onPoliciesChanged={refreshEnterpriseState}
              onAuthenticatedOperator={handleAuthenticatedOperator}
              onSignedOut={handleSignedOut}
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
          </ErrorBoundary>
        </main>
      </div>

      {showIntakeCreatorModal && (
        <ErrorBoundary scope="agent creator">
          <Suspense fallback={null}>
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
          </Suspense>
        </ErrorBoundary>
      )}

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
