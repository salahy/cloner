import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Minimize2,
  Maximize2,
  Monitor,
  Sparkles,
} from 'lucide-react';
import type {
  AgentSpec,
  DemoPresetInfo,
  ProviderSettings,
  RecordingSession,
  RecordingSessionSummary,
  SessionStage,
} from '@cloner/shared';
import { api } from './api/client';
import { StudioRail, type NavSection } from './components/StudioRail';
import { PipelineHeader } from './components/PipelineHeader';
import { CaptureStudio } from './components/CaptureStudio';
import { UnderstandingView } from './components/UnderstandingView';
import { InterviewView } from './components/InterviewView';
import { AgentForgeView } from './components/AgentForgeView';
import { SessionsLibrary } from './components/SessionsLibrary';
import { AgentsRoster } from './components/AgentsRoster';
import { SettingsView } from './components/SettingsView';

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
  platform: string;
  timestamp: number;
}

export interface ClonerDesktopShortcutEvent {
  action: 'toggle-recording' | 'mark-step';
  activeWindow?: ClonerActiveWindowInfo | null;
}

export interface ClonerDesktopBridge {
  isDesktop: true;
  platform: string;
  versions: {
    electron: string;
    node: string;
    chrome: string;
  };
  getDesktopSources: () => Promise<ClonerDesktopSource[]>;
  getActiveWindow: () => Promise<ClonerActiveWindowInfo | null>;
  toggleMiniMode: (enable?: boolean) => Promise<{ miniMode: boolean }>;
  onShortcut: (
    callback: (event: ClonerDesktopShortcutEvent) => void
  ) => () => void;
}

declare global {
  interface Window {
    clonerDesktop?: ClonerDesktopBridge;
  }
}

interface ToastState {
  id: number;
  message: string;
  isError: boolean;
}

export function App() {
  const isDesktopApp = Boolean(
    typeof window !== 'undefined' && window.clonerDesktop?.isDesktop
  );

  const [activeNav, setActiveNav] = useState<NavSection>('studio');
  const [activeStage, setActiveStage] = useState<SessionStage>('capture');
  const [activeSession, setActiveSession] = useState<RecordingSession | null>(
    null
  );
  const [activeAgent, setActiveAgent] = useState<AgentSpec | null>(null);

  const [sessions, setSessions] = useState<RecordingSessionSummary[]>([]);
  const [agents, setAgents] = useState<AgentSpec[]>([]);
  const [demoPresets, setDemoPresets] = useState<DemoPresetInfo[]>([]);
  const [settings, setSettings] = useState<ProviderSettings | null>(null);
  const [loadingLists, setLoadingLists] = useState(true);

  const [desktopMiniMode, setDesktopMiniMode] = useState(false);
  const [toast, setToast] = useState<ToastState | null>(null);

  const toastTimerRef = useRef<number | null>(null);
  const activeSessionRef = useRef<RecordingSession | null>(null);

  useEffect(() => {
    activeSessionRef.current = activeSession;
  }, [activeSession]);

  useEffect(() => {
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }, [activeNav, activeStage]);

  const showToast = useCallback((message: string, isError = false) => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    setToast({ id: Date.now(), message, isError });
    toastTimerRef.current = window.setTimeout(() => {
      setToast(null);
      toastTimerRef.current = null;
    }, 4200);
  }, []);

  const refreshLists = useCallback(async () => {
    try {
      const [sessionsRes, agentsRes] = await Promise.all([
        api.listSessions(),
        api.listAgents(),
      ]);
      setSessions(sessionsRes);
      setAgents(agentsRes);
    } catch {
      // Handled silently on background refresh
    }
  }, []);

  // Load initial workspace state on mount
  useEffect(() => {
    let cancelled = false;
    async function bootstrap() {
      setLoadingLists(true);
      const [sessionsRes, agentsRes, presetsRes, settingsRes] =
        await Promise.allSettled([
          api.listSessions(),
          api.listAgents(),
          api.listDemoPresets(),
          api.getSettings(),
        ]);

      if (cancelled) return;

      if (sessionsRes.status === 'fulfilled') {
        setSessions(sessionsRes.value);
      }
      if (agentsRes.status === 'fulfilled') {
        setAgents(agentsRes.value);
      }
      if (presetsRes.status === 'fulfilled') {
        setDemoPresets(presetsRes.value);
      }
      if (settingsRes.status === 'fulfilled') {
        setSettings(settingsRes.value);
      }
      setLoadingLists(false);
    }

    void bootstrap();
    return () => {
      cancelled = true;
    };
  }, []);

  // Listen for native Electron Desktop global OS shortcuts
  useEffect(() => {
    const bridge = window.clonerDesktop;
    if (!bridge?.onShortcut) return;

    const unsubscribe = bridge.onShortcut((event) => {
      // Broadcast custom DOM event so CaptureStudio can respond during active recording
      window.dispatchEvent(
        new CustomEvent('cloner:desktop-shortcut', { detail: event })
      );

      if (event.action === 'toggle-recording') {
        setActiveNav('studio');
        setActiveStage('capture');
        showToast('Desktop hotkey triggered: Toggle Recording.');
        return;
      }

      if (event.action === 'mark-step') {
        const current = activeSessionRef.current;
        const appName = event.activeWindow?.appName;
        const windowTitle = event.activeWindow?.windowTitle;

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

  const handleToggleMiniMode = useCallback(async () => {
    if (!window.clonerDesktop) return;
    try {
      const res = await window.clonerDesktop.toggleMiniMode(!desktopMiniMode);
      setDesktopMiniMode(res.miniMode);
    } catch {
      showToast('Could not toggle Floating Mini-Mode.', true);
    }
  }, [desktopMiniMode, showToast]);

  const handleNewCapture = useCallback(() => {
    setActiveSession(null);
    setActiveAgent(null);
    setActiveNav('studio');
    setActiveStage('capture');
  }, []);

  const handleSessionCreated = useCallback(
    (session: RecordingSession) => {
      setActiveSession(session);
      setActiveAgent(null);
      setActiveNav('studio');
      setActiveStage(session.stage);
      void refreshLists();
    },
    [refreshLists]
  );

  const handleSessionUpdated = useCallback(
    (session: RecordingSession) => {
      setActiveSession(session);
      void refreshLists();
    },
    [refreshLists]
  );

  const handleProceedToUnderstand = useCallback(
    (session: RecordingSession) => {
      setActiveSession(session);
      setActiveNav('studio');
      setActiveStage('understand');
      void refreshLists();
    },
    [refreshLists]
  );

  const handleProceedToInterview = useCallback(() => {
    setActiveStage('interview');
    const current = activeSessionRef.current;
    if (current && current.stage !== 'interview' && current.stage !== 'agent') {
      void api
        .updateSession(current.id, { stage: 'interview' })
        .then((updated) => {
          setActiveSession(updated);
          void refreshLists();
        })
        .catch(() => {
          // Keep optimistic stage transition
        });
    }
  }, [refreshLists]);

  const handleAgentSynthesized = useCallback(
    (agent: AgentSpec, session: RecordingSession) => {
      setActiveAgent(agent);
      setActiveSession(session);
      setActiveNav('studio');
      setActiveStage('agent');
      showToast(`AI Agent "${agent.name}" forged and ready for testing.`);
      void refreshLists();
    },
    [refreshLists, showToast]
  );

  const handleAgentUpdated = useCallback((updated: AgentSpec) => {
    setActiveAgent(updated);
    setAgents((prev) => prev.map((a) => (a.id === updated.id ? updated : a)));
  }, []);

  const handleOpenSession = useCallback(
    async (sessionId: string) => {
      try {
        const session = await api.getSession(sessionId);
        setActiveSession(session);
        setActiveNav('studio');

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

        setActiveStage(session.stage);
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
    async (agentId: string) => {
      try {
        const agent = await api.getAgent(agentId);
        setActiveAgent(agent);
        setActiveNav('studio');
        setActiveStage('agent');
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

  const handleInspectAgent = useCallback((agent: AgentSpec) => {
    setActiveAgent(agent);
    setActiveNav('studio');
    setActiveStage('agent');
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
  }, []);

  const handleSelectStage = useCallback(
    (stage: SessionStage) => {
      if (stage === 'agent') {
        if (activeAgent) {
          setActiveStage('agent');
          return;
        }
        if (activeSession?.agentId) {
          void handleOpenAgentById(activeSession.agentId);
          return;
        }
        showToast(
          'Answer the clarifying interview in Stage 3 and click "Build AI Agent" first.'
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
    [activeAgent, activeSession, handleOpenAgentById, showToast]
  );

  const handleRenameSession = useCallback(
    async (title: string) => {
      const current = activeSessionRef.current;
      const trimmed = title.trim();
      if (!current || !trimmed || trimmed === current.title) return;
      try {
        const updated = await api.updateSession(current.id, { title: trimmed });
        setActiveSession(updated);
        void refreshLists();
      } catch (err) {
        showToast(
          err instanceof Error ? err.message : 'Failed to rename session',
          true
        );
      }
    },
    [refreshLists, showToast]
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
          if (activeStage === 'agent') {
            setActiveStage(activeSession ? 'interview' : 'capture');
          }
        }
        setAgents((prev) => prev.filter((a) => a.id !== agentId));
        showToast('AI agent deleted.');
      } catch (err) {
        showToast(
          err instanceof Error ? err.message : 'Failed to delete agent',
          true
        );
      }
    },
    [activeAgent, activeSession, activeStage, showToast]
  );

  const sessionForHeader: RecordingSession | null = activeSession
    ? { ...activeSession, stage: activeStage }
    : null;

  return (
    <div className="app-shell">
      <StudioRail
        activeNav={activeNav}
        onSelectNav={(nav) => setActiveNav(nav)}
        onNewCapture={handleNewCapture}
        sessionCount={sessions.length}
        agentCount={agents.length}
        activeProvider={settings?.activeProvider ?? 'local'}
        isDesktopApp={isDesktopApp}
      />

      <div className="app-main">
        {isDesktopApp && (
          <div className="desktop-mini-strip">
            <div className="desktop-mini-shortcuts">
              <strong style={{ color: 'var(--ink-on-dark)', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <Monitor size={13} />
                Cloner Desktop
              </strong>
              <span>Cmd/Ctrl+Shift+R: Record</span>
              <span>·</span>
              <span>Cmd/Ctrl+Shift+M: Mark Active Window</span>
            </div>
            <button
              type="button"
              className="btn-dark-ghost"
              onClick={() => void handleToggleMiniMode()}
            >
              {desktopMiniMode ? (
                <>
                  <Maximize2 size={12} />
                  Expand Studio
                </>
              ) : (
                <>
                  <Minimize2 size={12} />
                  Floating Mini-Mode
                </>
              )}
            </button>
          </div>
        )}

        {activeNav === 'studio' && (
          <PipelineHeader
            session={sessionForHeader}
            onSelectStage={handleSelectStage}
            onRenameSession={(title) => void handleRenameSession(title)}
          />
        )}

        <main className="app-workspace">
          {activeNav === 'studio' && activeStage === 'capture' && (
            <CaptureStudio
              session={activeSession}
              settings={settings}
              demoPresets={demoPresets}
              onSessionCreated={handleSessionCreated}
              onSessionUpdated={handleSessionUpdated}
              onProceedToUnderstand={handleProceedToUnderstand}
              onToast={showToast}
            />
          )}

          {activeNav === 'studio' &&
            activeStage === 'understand' &&
            activeSession && (
              <UnderstandingView
                session={activeSession}
                onSessionUpdated={handleSessionUpdated}
                onProceedToInterview={handleProceedToInterview}
                onBackToCapture={() => setActiveStage('capture')}
                onToast={showToast}
              />
            )}

          {activeNav === 'studio' &&
            activeStage === 'interview' &&
            activeSession && (
              <InterviewView
                key={activeSession.id}
                session={activeSession}
                settings={settings}
                onSessionUpdated={handleSessionUpdated}
                onAgentSynthesized={handleAgentSynthesized}
                onBackToUnderstand={() => setActiveStage('understand')}
                onToast={showToast}
              />
            )}

          {activeNav === 'studio' && activeStage === 'agent' && (
            activeAgent ? (
              <AgentForgeView
                key={activeAgent.id}
                agent={activeAgent}
                session={activeSession}
                onAgentUpdated={handleAgentUpdated}
                onBackToInterview={
                  activeSession ? () => setActiveStage('interview') : undefined
                }
                onToast={showToast}
              />
            ) : (
              <div className="panel">
                <div className="empty-state">
                  <Sparkles size={28} />
                  <h3>No AI agent built for this workflow yet</h3>
                  <p>
                    Complete Stage 3 (Clarifying Interview) to synthesize your
                    named executable AI agent.
                  </p>
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() =>
                      setActiveStage(activeSession ? 'interview' : 'capture')
                    }
                  >
                    {activeSession
                      ? 'Go to Clarifying Interview'
                      : 'Start Capture Studio'}
                  </button>
                </div>
              </div>
            )
          )}

          {activeNav === 'sessions' && (
            <SessionsLibrary
              sessions={sessions}
              loading={loadingLists}
              onOpenSession={(id) => void handleOpenSession(id)}
              onOpenAgent={(id) => void handleOpenAgentById(id)}
              onDeleteSession={handleDeleteSession}
              onNewCapture={handleNewCapture}
            />
          )}

          {activeNav === 'agents' && (
            <AgentsRoster
              agents={agents}
              loading={loadingLists}
              onInspectAgent={handleInspectAgent}
              onDeleteAgent={handleDeleteAgent}
              onNewCapture={handleNewCapture}
              onToast={showToast}
            />
          )}

          {activeNav === 'settings' && (
            <SettingsView
              settings={settings}
              isDesktopApp={isDesktopApp}
              onSettingsUpdated={setSettings}
              onToast={showToast}
            />
          )}
        </main>
      </div>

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
