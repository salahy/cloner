import { useEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent } from 'react';
import {
  CheckCircle2,
  Compass,
  Keyboard,
  Monitor,
  MousePointerClick,
  Pause,
  Play,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  Users,
  X,
  Zap,
} from 'lucide-react';
import type {
  AgentCapability,
  AgentRun,
  AgentSpec,
  DesktopWorkerJob,
  RecordingSession,
  RunStepLog,
} from '@cloner/shared';
import { api } from '../api/client';

export interface VisualRunReplayStageProps {
  agent: AgentSpec;
  run: AgentRun;
  session?: RecordingSession | null;
  /** True only when server confirmed demo_hybrid mode. */
  isDemoMode?: boolean;
  onToast?: (message: string, isError?: boolean) => void;
}

type OverlayMode = 'act' | 'guide';
type ActionSpeed = 'deliberate' | 'balanced' | 'fast';

interface WorkerBridgeConfig {
  workerMode: boolean;
  workerId: string;
  liveDesktopExecution: boolean;
  overlayMode?: OverlayMode;
  overlayActionSpeed?: ActionSpeed;
  platform: string;
  emergencyStopHotkey: string;
}

interface EchoformWorkerBridge {
  getWorkerConfig?: () => Promise<WorkerBridgeConfig>;
  setLiveExecution?: (enable: boolean) => Promise<{ ok: boolean; liveDesktopExecution: boolean }>;
  setOverlayConfig?: (cfg: {
    overlayMode?: OverlayMode;
    overlayActionSpeed?: ActionSpeed;
  }) => Promise<{ ok: boolean; overlayMode: OverlayMode; overlayActionSpeed: ActionSpeed }>;
  runTwinCursorDemo?: () => Promise<{ ok: boolean }>;
  onShortcut?: (cb: (event: { action: string }) => void) => () => void;
}

interface TwinCursorAgent {
  id: string;
  shortTag: string;
  name: string;
  color: string;
  paneTitle: string;
  waypoints: Array<{ xPct: number; yPct: number; label: string; boxPct: { l: number; t: number; w: number; h: number } }>;
}

const UI_DESKTOP_CAPABILITIES = new Set<AgentCapability>([
  'desktop.action',
  'browser.automate',
  'spreadsheet.ops',
  'fs.read_write',
  'mobile.action',
]);

// Percentage coordinates inside the dedicated 248px-tall virtual desktop canvas
const SINGLE_CURSOR_TARGETS: Array<{ xPct: number; yPct: number; box: { l: number; t: number; w: number; h: number } }> = [
  { xPct: 24, yPct: 48, box: { l: 8, t: 30, w: 30, h: 36 } },
  { xPct: 72, yPct: 38, box: { l: 52, t: 24, w: 36, h: 28 } },
  { xPct: 68, yPct: 72, box: { l: 50, t: 58, w: 38, h: 26 } },
  { xPct: 28, yPct: 68, box: { l: 10, t: 54, w: 34, h: 26 } },
  { xPct: 62, yPct: 46, box: { l: 48, t: 30, w: 36, h: 30 } },
];

const TWIN_DEMO_AGENTS: TwinCursorAgent[] = [
  {
    id: 'demo-fc',
    shortTag: '[FC]',
    name: 'Credit Sentinel',
    color: '#D9381E',
    paneTitle: 'LoanDeskPro.exe',
    waypoints: [
      { xPct: 16, yPct: 38, label: 'Load #FAC-7741', boxPct: { l: 5, t: 24, w: 26, h: 24 } },
      { xPct: 20, yPct: 62, label: 'Paste DSCR (Ctrl+V)', boxPct: { l: 5, t: 52, w: 26, h: 22 } },
      { xPct: 18, yPct: 80, label: 'UIA Invoke: Calc', boxPct: { l: 5, t: 72, w: 26, h: 18 } },
    ],
  },
  {
    id: 'demo-wr',
    shortTag: '[WR]',
    name: 'Wire Sentinel',
    color: '#1D6F52',
    paneTitle: 'Pricing_Model_Q4.xlsm',
    waypoints: [
      { xPct: 50, yPct: 40, label: 'Read XLOOKUP D8', boxPct: { l: 36, t: 24, w: 27, h: 24 } },
      { xPct: 48, yPct: 60, label: 'Check Variance', boxPct: { l: 36, t: 52, w: 27, h: 22 } },
      { xPct: 52, yPct: 78, label: 'Mark Verified', boxPct: { l: 36, t: 72, w: 27, h: 18 } },
    ],
  },
  {
    id: 'demo-sw',
    shortTag: '[SW]',
    name: 'SWIFT MCP',
    color: '#2C4A6E',
    paneTitle: 'CoreBank Terminal',
    waypoints: [
      { xPct: 82, yPct: 38, label: 'Query MT103', boxPct: { l: 67, t: 24, w: 28, h: 24 } },
      { xPct: 80, yPct: 62, label: 'Verify Cutoff', boxPct: { l: 67, t: 52, w: 28, h: 22 } },
      { xPct: 84, yPct: 78, label: 'Sync Hold Ref', boxPct: { l: 67, t: 72, w: 28, h: 18 } },
    ],
  },
];

function getWorkerBridge(): EchoformWorkerBridge | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as { echoformDesktop?: EchoformWorkerBridge };
  return win.echoformDesktop?.getWorkerConfig ? win.echoformDesktop : null;
}

function getParamString(
  params: Record<string, unknown> | undefined,
  keys: string[]
): string | undefined {
  if (!params) return undefined;
  for (const key of keys) {
    const val = params[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

function speedStepMs(speed: ActionSpeed): number {
  if (speed === 'deliberate') return 1600;
  if (speed === 'balanced') return 950;
  return 480;
}

function speedGlideMs(speed: ActionSpeed): number {
  if (speed === 'deliberate') return 820;
  if (speed === 'balanced') return 420;
  return 210;
}

const TERMINAL_RUN_STATUSES = new Set<AgentRun['status']>([
  'completed',
  'failed',
  'cancelled',
]);

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || !window.matchMedia) return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export function VisualRunReplayStage({
  agent,
  run,
  session,
  isDemoMode = false,
  onToast,
}: VisualRunReplayStageProps) {
  const [overlayMode, setOverlayMode] = useState<OverlayMode>('act');
  const [actionSpeed, setActionSpeed] = useState<ActionSpeed>('fast');
  const [twinDemoActive, setTwinDemoActive] = useState(false);
  const [twinTick, setTwinTick] = useState(0);

  const [activeIndex, setActiveIndex] = useState(0);
  const [isPlaying, setIsPlaying] = useState(() => !prefersReducedMotion());
  const [clickPulseKey, setClickPulseKey] = useState(0);
  const [prevRunId, setPrevRunId] = useState(run.id);

  // Live human mouse tracker inside virtual desktop surface (proves human mouse stays free)
  const [humanPos, setHumanPos] = useState<{ x: number; y: number } | null>(null);
  const desktopCanvasRef = useRef<HTMLDivElement | null>(null);

  const [workerJobs, setWorkerJobs] = useState<DesktopWorkerJob[]>([]);
  const [workerJobsError, setWorkerJobsError] = useState<string | null>(null);
  const [workerConfig, setWorkerConfig] = useState<WorkerBridgeConfig | null>(null);
  const [togglingWorker, setTogglingWorker] = useState(false);
  const [confirmLiveExecOpen, setConfirmLiveExecOpen] = useState(false);
  const [confirmTwinDemoOpen, setConfirmTwinDemoOpen] = useState(false);

  if (run.id !== prevRunId) {
    setPrevRunId(run.id);
    setActiveIndex(0);
    setIsPlaying(!prefersReducedMotion());
    setTwinDemoActive(false);
    setClickPulseKey((k) => k + 1);
  }

  const totalSteps = run.steps.length;
  const stepDelayMs = speedStepMs(actionSpeed);
  const cursorGlideMs = speedGlideMs(actionSpeed);

  // Single-run replay timer
  useEffect(() => {
    if (twinDemoActive || !isPlaying || totalSteps === 0) return;
    const timer = window.setTimeout(() => {
      if (activeIndex + 1 < totalSteps) {
        setActiveIndex((prev) => prev + 1);
        setClickPulseKey((k) => k + 1);
      } else {
        setIsPlaying(false);
      }
    }, stepDelayMs);
    return () => window.clearTimeout(timer);
  }, [activeIndex, isPlaying, stepDelayMs, totalSteps, twinDemoActive]);

  // 3-Agent Twin-Cursor simultaneous demo timer (demo mode only)
  useEffect(() => {
    if (!twinDemoActive || !isDemoMode) return;
    const timer = window.setInterval(() => {
      setTwinTick((t) => t + 1);
      setClickPulseKey((k) => k + 1);
    }, Math.max(700, stepDelayMs + 250));
    return () => window.clearInterval(timer);
  }, [isDemoMode, stepDelayMs, twinDemoActive]);

  // Poll Desktop/VDI worker queue jobs scoped to this runId; pause when hidden and stop when terminal
  useEffect(() => {
    let cancelled = false;
    let intervalId: number | null = null;
    const runIsTerminal = TERMINAL_RUN_STATUSES.has(run.status);

    const stopPolling = () => {
      if (intervalId !== null) {
        window.clearInterval(intervalId);
        intervalId = null;
      }
    };

    async function loadJobs() {
      if (document.visibilityState === 'hidden') return;
      try {
        const jobs = await api.listWorkerJobs(run.id);
        if (cancelled) return;
        const scoped = jobs.filter((j) => j.runId === run.id);
        setWorkerJobs(scoped);
        setWorkerJobsError(null);

        const hasActiveJob = scoped.some(
          (j) => j.status === 'queued' || j.status === 'claimed'
        );
        if (runIsTerminal && !hasActiveJob) {
          stopPolling();
        }
      } catch (err) {
        if (!cancelled) {
          setWorkerJobsError(
            err instanceof Error
              ? err.message
              : 'Unable to fetch desktop worker jobs.'
          );
        }
      }
    }

    const startPolling = () => {
      if (intervalId !== null || document.visibilityState === 'hidden') return;
      intervalId = window.setInterval(() => {
        void loadJobs();
      }, 3000);
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        stopPolling();
      } else {
        void loadJobs();
        if (!runIsTerminal) {
          startPolling();
        }
      }
    };

    void loadJobs();
    if (!runIsTerminal) {
      startPolling();
    }
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      cancelled = true;
      stopPolling();
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [run.id, run.status]);

  // Load native Electron Desktop worker & overlay config if present
  useEffect(() => {
    const bridge = getWorkerBridge();
    if (!bridge?.getWorkerConfig) return;
    let cancelled = false;
    void bridge
      .getWorkerConfig()
      .then((cfg) => {
        if (cancelled) return;
        setWorkerConfig(cfg);
        if (cfg.overlayMode === 'act' || cfg.overlayMode === 'guide') {
          setOverlayMode(cfg.overlayMode);
        }
        if (
          cfg.overlayActionSpeed === 'deliberate' ||
          cfg.overlayActionSpeed === 'balanced' ||
          cfg.overlayActionSpeed === 'fast'
        ) {
          setActionSpeed(cfg.overlayActionSpeed);
        }
      })
      .catch(() => {});

    const unsub = bridge.onShortcut?.((ev) => {
      if (ev.action === 'emergency-stop-worker') {
        setWorkerConfig((prev) => (prev ? { ...prev, liveDesktopExecution: false } : prev));
        setTwinDemoActive(false);
        onToast?.('Emergency Stop (Ctrl+Shift+X): Live Windows cursor & overlay cleared.', true);
      }
    });
    return () => {
      cancelled = true;
      unsub?.();
    };
  }, [onToast]);

  const handleSetOverlayMode = (nextMode: OverlayMode) => {
    setOverlayMode(nextMode);
    const bridge = getWorkerBridge();
    if (bridge?.setOverlayConfig) {
      void bridge.setOverlayConfig({ overlayMode: nextMode });
    }
  };

  const handleSetActionSpeed = (nextSpeed: ActionSpeed) => {
    setActionSpeed(nextSpeed);
    const bridge = getWorkerBridge();
    if (bridge?.setOverlayConfig) {
      void bridge.setOverlayConfig({ overlayActionSpeed: nextSpeed });
    }
  };

  const startTwinDemoConfirmed = () => {
    if (!isDemoMode) return;
    setConfirmTwinDemoOpen(false);
    setTwinDemoActive(true);
    setIsPlaying(false);
    setTwinTick(0);
    setClickPulseKey((k) => k + 1);
    const bridge = getWorkerBridge();
    if (bridge?.runTwinCursorDemo) {
      void bridge.runTwinCursorDemo();
      onToast?.('Launched 3-agent full-screen Twin-Cursor desktop overlay demo (physical mouse untouched).');
    }
  };

  const handleToggleTwinDemo = () => {
    if (!isDemoMode) return;
    if (twinDemoActive) {
      setTwinDemoActive(false);
      return;
    }
    setConfirmTwinDemoOpen(true);
  };

  const applyLiveDesktopExecution = async (enable: boolean) => {
    const bridge = getWorkerBridge();
    if (!bridge?.setLiveExecution || !workerConfig || togglingWorker) return;
    setTogglingWorker(true);
    setConfirmLiveExecOpen(false);
    try {
      const res = await bridge.setLiveExecution(enable);
      setWorkerConfig({ ...workerConfig, liveDesktopExecution: res.liveDesktopExecution });
      onToast?.(
        res.liveDesktopExecution
          ? `Live Windows Twin-Cursor UIA execution ENABLED. Press ${workerConfig.emergencyStopHotkey} anytime to stop.`
          : 'Live Windows Twin-Cursor UIA execution paused (safe acknowledgement mode).'
      );
    } catch {
      onToast?.('Could not update desktop worker mode.', true);
    } finally {
      setTogglingWorker(false);
    }
  };

  const handleToggleLiveDesktop = () => {
    if (!workerConfig || togglingWorker) return;
    if (!workerConfig.liveDesktopExecution) {
      setConfirmLiveExecOpen(true);
      return;
    }
    void applyLiveDesktopExecution(false);
  };

  const handleCanvasMouseMove = (e: MouseEvent<HTMLDivElement>) => {
    const rect = desktopCanvasRef.current?.getBoundingClientRect();
    if (!rect || rect.width === 0 || rect.height === 0) return;
    setHumanPos({
      x: Math.max(0, Math.min(rect.width, e.clientX - rect.left)),
      y: Math.max(0, Math.min(rect.height, e.clientY - rect.top)),
    });
  };

  const blueprintByStepId = useMemo(() => {
    const map = new Map<string, (typeof agent.blueprint)[number]>();
    for (const bp of agent.blueprint) {
      map.set(bp.id, bp);
    }
    return map;
  }, [agent.blueprint]);

  const keyframes = useMemo(
    () =>
      (session?.media ?? [])
        .filter((m) => m.kind === 'keyframe')
        .sort((a, b) => (a.timestampMs ?? 0) - (b.timestampMs ?? 0)),
    [session?.media]
  );

  const safeIdx = totalSteps > 0 ? Math.min(activeIndex, totalSteps - 1) : 0;
  const activeStep: RunStepLog | undefined = run.steps[safeIdx];

  if (!activeStep) {
    return null;
  }

  const bp = blueprintByStepId.get(activeStep.stepId);
  const isUiDesktopStep = UI_DESKTOP_CAPABILITIES.has(activeStep.capability);
  const appName =
    getParamString(bp?.actionParams, ['appName', 'processName', 'workbookName']) ??
    activeStep.connectorName ??
    (isUiDesktopStep ? 'Desktop Application' : 'Echoform API / MCP Runtime');
  const targetElement =
    getParamString(bp?.actionParams, [
      'targetElement',
      'uiControl',
      'action',
      'toolName',
      'subject',
      'url',
    ]) ?? activeStep.title;
  const hotkey = getParamString(bp?.actionParams, ['keyboardShortcut', 'hotkey']);
  const matchedKeyframe = keyframes[safeIdx] ?? keyframes[0] ?? null;

  const targetCoord =
    SINGLE_CURSOR_TARGETS[safeIdx % SINGLE_CURSOR_TARGETS.length] ?? SINGLE_CURSOR_TARGETS[0];

  const statusTone =
    activeStep.status === 'completed'
      ? { label: 'COMPLETED', bg: 'rgba(29, 111, 82, 0.14)', color: '#1D6F52', border: 'rgba(29, 111, 82, 0.35)' }
      : activeStep.status === 'awaiting_approval'
        ? { label: 'AWAITING FOUR-EYES', bg: 'rgba(180, 105, 14, 0.16)', color: '#B4690E', border: 'rgba(180, 105, 14, 0.4)' }
        : activeStep.status === 'failed' || activeStep.status === 'rejected'
          ? { label: activeStep.status.toUpperCase(), bg: 'rgba(217, 56, 30, 0.14)', color: '#D9381E', border: 'rgba(217, 56, 30, 0.35)' }
          : { label: activeStep.status.toUpperCase(), bg: 'rgba(44, 74, 110, 0.14)', color: '#2C4A6E', border: 'rgba(44, 74, 110, 0.3)' };

  const singleAccentColor =
    overlayMode === 'guide' ? '#B4690E' : isUiDesktopStep ? '#D9381E' : '#1D6F52';
  const agentTag = `[${agent.avatarInitials || 'AI'}] ${agent.name}`;

  const handleSelectStep = (idx: number) => {
    setTwinDemoActive(false);
    setIsPlaying(false);
    setActiveIndex(idx);
    setClickPulseKey((k) => k + 1);
  };

  const handleReplayClick = () => {
    setTwinDemoActive(false);
    if (isPlaying) {
      setIsPlaying(false);
      return;
    }
    if (activeIndex >= totalSteps - 1) {
      setActiveIndex(0);
    }
    setClickPulseKey((k) => k + 1);
    setIsPlaying(true);
  };

  return (
    <section
      id="visual-run-replay-stage"
      className="panel"
      aria-label="Twin-Cursor and Skydive Co-Working Stage"
    >
      <div className="panel-header" style={{ flexWrap: 'wrap', gap: 10 }}>
        <div>
          <h2 className="panel-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <MousePointerClick size={16} color="var(--accent-signal)" />
            Twin-Cursor &amp; Skydive Co-Working Stage
          </h2>
          <p className="panel-subtitle">
            Each AI agent gets its own named second cursor on a click-through overlay — background
            UIA/API calls run without stealing your mouse. Move your mouse over the stage below to
            test co-working live.
          </p>
        </div>

        <div className="stage-actions" style={{ flexWrap: 'wrap', gap: 6 }}>
          <span
            className="tag"
            style={{
              background: 'rgba(29, 111, 82, 0.1)',
              color: '#1D6F52',
              borderColor: 'rgba(29, 111, 82, 0.28)',
              fontSize: '0.68rem',
            }}
          >
            <Zap size={11} />
            HEADLESS API / UIA (0 Mouse Hijack)
          </span>
          <span
            className="tag"
            style={{
              background: 'rgba(180, 105, 14, 0.1)',
              color: '#B4690E',
              borderColor: 'rgba(180, 105, 14, 0.28)',
              fontSize: '0.68rem',
            }}
          >
            <Compass size={11} />
            SKYDIVE GUIDE OVERLAY
          </span>
        </div>
      </div>

      <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        {/* Controls Row 1: Play + 3-Agent Twin Demo + Skydive Mode + Action Speed */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: 8,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <button
              id="btn-replay-execution"
              type="button"
              className="btn btn-sm btn-primary"
              onClick={handleReplayClick}
            >
              {isPlaying && !twinDemoActive ? <Pause size={13} /> : <Play size={13} />}
              {isPlaying && !twinDemoActive ? 'Pause' : 'Replay Run'}
            </button>

            {isDemoMode && (
              <button
                id="btn-twin-cursor-demo"
                type="button"
                className={`btn btn-sm ${twinDemoActive ? 'btn-signal' : ''}`}
                onClick={handleToggleTwinDemo}
              >
                <Users size={13} />
                {twinDemoActive ? 'Stop 3-Agent Demo' : '3-Agent Twin-Cursor Demo'}
              </button>
            )}

            {/* Skydive Act vs Guide/Point Toggle */}
            <div
              role="group"
              aria-label="Overlay interaction mode"
              style={{
                display: 'inline-flex',
                border: '1px solid var(--border-default)',
                borderRadius: 'var(--radius-sm)',
                overflow: 'hidden',
                background: 'var(--bg-muted)',
              }}
            >
              <button
                id="btn-overlay-mode-act"
                type="button"
                onClick={() => handleSetOverlayMode('act')}
                style={{
                  border: 'none',
                  padding: '5px 9px',
                  fontSize: '0.7rem',
                  fontWeight: 600,
                  cursor: 'pointer',
                  background: overlayMode === 'act' ? '#171715' : 'transparent',
                  color: overlayMode === 'act' ? '#F6F5F1' : 'var(--ink-secondary)',
                }}
              >
                Act (Zero-Steal UIA)
              </button>
              <button
                id="btn-overlay-mode-guide"
                type="button"
                onClick={() => handleSetOverlayMode('guide')}
                style={{
                  border: 'none',
                  padding: '5px 9px',
                  fontSize: '0.7rem',
                  fontWeight: 600,
                  cursor: 'pointer',
                  background: overlayMode === 'guide' ? '#B4690E' : 'transparent',
                  color: overlayMode === 'guide' ? '#FFFFFF' : 'var(--ink-secondary)',
                }}
              >
                Guide / Point
              </button>
            </div>

            {/* Skydive 3-tier Action Speed */}
            <div
              role="group"
              aria-label="AI cursor action speed"
              style={{
                display: 'inline-flex',
                border: '1px solid var(--border-default)',
                borderRadius: 'var(--radius-sm)',
                overflow: 'hidden',
                background: 'var(--bg-muted)',
              }}
            >
              {(['deliberate', 'balanced', 'fast'] as ActionSpeed[]).map((spd) => (
                <button
                  key={spd}
                  id={`btn-replay-speed-${spd}`}
                  type="button"
                  onClick={() => handleSetActionSpeed(spd)}
                  style={{
                    border: 'none',
                    padding: '5px 8px',
                    fontSize: '0.7rem',
                    fontWeight: 600,
                    cursor: 'pointer',
                    textTransform: 'capitalize',
                    background:
                      actionSpeed === spd
                        ? spd === 'fast'
                          ? '#D9381E'
                          : '#171715'
                        : 'transparent',
                    color: actionSpeed === spd ? '#FFFFFF' : 'var(--ink-secondary)',
                  }}
                >
                  {spd}
                </button>
              ))}
            </div>
          </div>

          {!twinDemoActive && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
              {run.steps.map((step, idx) => (
                <button
                  key={step.stepId}
                  type="button"
                  className="mono"
                  onClick={() => handleSelectStep(idx)}
                  style={{
                    minWidth: 28,
                    height: 25,
                    padding: '0 6px',
                    borderRadius: 6,
                    fontSize: '0.7rem',
                    fontWeight: 700,
                    cursor: 'pointer',
                    border:
                      idx === safeIdx
                        ? '1px solid #D9381E'
                        : '1px solid var(--border-default)',
                    background:
                      idx === safeIdx
                        ? '#171715'
                        : step.status === 'completed'
                          ? 'rgba(29, 111, 82, 0.12)'
                          : step.status === 'awaiting_approval'
                            ? 'rgba(180, 105, 14, 0.14)'
                            : 'var(--bg-surface)',
                    color:
                      idx === safeIdx
                        ? '#F6F5F1'
                        : step.status === 'completed'
                          ? '#1D6F52'
                          : step.status === 'awaiting_approval'
                            ? '#B4690E'
                            : 'var(--ink-secondary)',
                  }}
                >
                  {String(step.order).padStart(2, '0')}
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Native Electron Desktop Live-Exec Control Banner */}
        {workerConfig && (
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <button
              id="btn-toggle-live-win32"
              type="button"
              className={`btn btn-sm ${workerConfig.liveDesktopExecution ? 'btn-signal' : ''}`}
              disabled={togglingWorker}
              onClick={handleToggleLiveDesktop}
            >
              <ShieldCheck size={13} />
              Native Windows Twin-Cursor UIA:{' '}
              {workerConfig.liveDesktopExecution ? 'ARMED (Live)' : 'SAFE ACK'} (Stop:{' '}
              {workerConfig.emergencyStopHotkey})
            </button>
          </div>
        )}

        {/* Dedicated Dark-Framed Virtual Desktop Surface (separated from text footer!) */}
        <div
          style={{
            borderRadius: 12,
            background: '#171715',
            border: '1px solid #2D2C28',
            padding: 12,
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
          }}
        >
          {/* Floating Skydive-Style Top HUD Bar */}
          <div
            className="mono"
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              padding: '4px 10px',
              borderRadius: 999,
              background: '#23221E',
              color: '#F6F5F1',
              fontSize: '0.66rem',
              flexWrap: 'wrap',
            }}
          >
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <span
                style={{
                  width: 7,
                  height: 7,
                  borderRadius: '50%',
                  background: overlayMode === 'guide' ? '#B4690E' : '#1D6F52',
                }}
              />
              {twinDemoActive
                ? '3-AGENT TWIN-CURSOR DEMO ACTIVE · ZERO MOUSE STEAL'
                : `ECHOFORM OVERLAY · ${overlayMode === 'guide' ? 'GUIDE / POINT MODE' : 'BACKGROUND UIA ACT'}`}
            </span>
            <span style={{ opacity: 0.82 }}>
              Your Mouse Is Free · Speed: {actionSpeed.toUpperCase()} · Stop: Ctrl+Shift+X
            </span>
          </div>

          {/* Interactive 248px Desktop Canvas (NO paragraphs live here — zero cursor overlap!) */}
          <div
            ref={desktopCanvasRef}
            onMouseMove={handleCanvasMouseMove}
            onMouseLeave={() => setHumanPos(null)}
            style={{
              position: 'relative',
              height: 248,
              borderRadius: 8,
              background: '#ECEAE3',
              border: '1px solid #D8D4C9',
              overflow: 'hidden',
              cursor: 'crosshair',
            }}
          >
            {twinDemoActive ? (
              /* 3 Simultaneous Desktop Windows for Multi-Agent Twin-Cursor Demo */
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
                  gap: 10,
                  padding: 12,
                  height: '100%',
                  boxSizing: 'border-box',
                }}
              >
                {TWIN_DEMO_AGENTS.map((ag) => (
                  <div
                    key={ag.id}
                    style={{
                      background: '#FFFFFF',
                      border: '1px solid #D5D0C3',
                      borderRadius: 8,
                      overflow: 'hidden',
                      display: 'flex',
                      flexDirection: 'column',
                    }}
                  >
                    <div
                      style={{
                        background: '#F6F5F1',
                        borderBottom: '1px solid #DFDBD0',
                        padding: '6px 9px',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                      }}
                    >
                      <span
                        className="mono"
                        style={{
                          fontSize: '0.67rem',
                          fontWeight: 700,
                          color: '#171715',
                          whiteSpace: 'nowrap',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                        }}
                      >
                        {ag.paneTitle}
                      </span>
                      <span
                        style={{
                          width: 8,
                          height: 8,
                          borderRadius: '50%',
                          background: ag.color,
                          flexShrink: 0,
                        }}
                      />
                    </div>
                    <div
                      style={{
                        flex: 1,
                        padding: 10,
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 8,
                      }}
                    >
                      <div style={{ height: 34, borderRadius: 5, background: '#F3F1EA', border: '1px solid #E3DFD4' }} />
                      <div style={{ height: 34, borderRadius: 5, background: '#F3F1EA', border: '1px solid #E3DFD4' }} />
                      <div
                        className="mono"
                        style={{
                          marginTop: 'auto',
                          height: 28,
                          borderRadius: 5,
                          background: '#ECEAE3',
                          border: '1px solid #D5D0C3',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          fontSize: '0.62rem',
                          color: '#4C4A44',
                        }}
                      >
                        UIA Target Zone
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              /* Single-Run Clean Desktop Window Mockup */
              <div
                style={{
                  position: 'absolute',
                  inset: 12,
                  background: '#FFFFFF',
                  border: '1px solid #D5D0C3',
                  borderRadius: 8,
                  display: 'flex',
                  flexDirection: 'column',
                  overflow: 'hidden',
                }}
              >
                <div
                  style={{
                    background: '#F6F5F1',
                    borderBottom: '1px solid #DFDBD0',
                    padding: '6px 10px',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                    <span style={{ width: 8, height: 8, borderRadius: '50%', background: '#D9381E' }} />
                    <span style={{ width: 8, height: 8, borderRadius: '50%', background: '#B4690E' }} />
                    <span style={{ width: 8, height: 8, borderRadius: '50%', background: '#1D6F52' }} />
                    <span className="mono" style={{ fontSize: '0.72rem', fontWeight: 700, color: '#171715' }}>
                      {appName}
                    </span>
                  </div>
                  <div style={{ display: 'flex', gap: 5 }}>
                    <span
                      className="mono"
                      style={{
                        fontSize: '0.62rem',
                        fontWeight: 700,
                        padding: '2px 7px',
                        borderRadius: 999,
                        background: isUiDesktopStep ? 'rgba(44,74,110,0.12)' : 'rgba(29,111,82,0.12)',
                        color: isUiDesktopStep ? '#2C4A6E' : '#1D6F52',
                      }}
                    >
                      {isUiDesktopStep ? 'DESKTOP UIA' : 'HEADLESS API'}
                    </span>
                    <span
                      className="mono"
                      style={{
                        fontSize: '0.62rem',
                        fontWeight: 700,
                        padding: '2px 7px',
                        borderRadius: 999,
                        background: statusTone.bg,
                        color: statusTone.color,
                        border: `1px solid ${statusTone.border}`,
                      }}
                    >
                      {statusTone.label}
                    </span>
                  </div>
                </div>

                <div
                  style={{
                    flex: 1,
                    display: 'grid',
                    gridTemplateColumns: matchedKeyframe ? 'minmax(0, 1fr) minmax(0, 1fr)' : '1fr',
                    gap: 12,
                    padding: 12,
                    alignItems: 'center',
                  }}
                >
                  {matchedKeyframe && (
                    <div
                      style={{
                        borderRadius: 6,
                        border: '1px solid #DCD8CD',
                        overflow: 'hidden',
                        background: '#F6F5F1',
                        height: 158,
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                      }}
                    >
                      <img
                        src={matchedKeyframe.url}
                        alt={matchedKeyframe.label || appName}
                        style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}
                      />
                    </div>
                  )}

                  <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                    <div style={{ height: 34, borderRadius: 6, background: '#F6F5F1', border: '1px solid #DFDBD0', padding: '0 10px', display: 'flex', alignItems: 'center', fontSize: '0.7rem', color: '#4C4A44' }}>
                      <span className="mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        Control: {targetElement}
                      </span>
                    </div>
                    <div style={{ display: 'flex', gap: 8 }}>
                      <div style={{ flex: 1, height: 36, borderRadius: 6, background: '#ECEAE3', border: '1px solid #D5D0C3', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '0.7rem', fontWeight: 600, color: '#171715' }}>
                        <Monitor size={12} style={{ marginRight: 5 }} />
                        {overlayMode === 'guide' ? 'Highlight Region' : 'UIA Invoke Target'}
                      </div>
                      {hotkey && (
                        <div className="mono" style={{ padding: '0 10px', height: 36, borderRadius: 6, background: '#171715', color: '#F6F5F1', display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: '0.68rem', fontWeight: 700 }}>
                          <Keyboard size={11} />
                          {hotkey}
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* Animated AI Cursor Overlay Layer */}
            {twinDemoActive ? (
              TWIN_DEMO_AGENTS.map((ag) => {
                const wp = ag.waypoints[twinTick % ag.waypoints.length];
                return (
                  <div key={ag.id} style={{ pointerEvents: 'none' }} aria-hidden="true">
                    {/* Dashed UIA target bounding box */}
                    <div
                      style={{
                        position: 'absolute',
                        left: `${wp.boxPct.l}%`,
                        top: `${wp.boxPct.t}%`,
                        width: `${wp.boxPct.w}%`,
                        height: `${wp.boxPct.h}%`,
                        border: `2px dashed ${ag.color}`,
                        background: `${ag.color}14`,
                        borderRadius: 6,
                        transition: `all ${cursorGlideMs}ms cubic-bezier(0.22, 1, 0.36, 1)`,
                      }}
                    />

                    {/* Perfectly circular 36x36px click ripple (zero oval distortion!) */}
                    <div
                      key={`twin-ring-${ag.id}-${clickPulseKey}`}
                      style={{
                        position: 'absolute',
                        left: `${wp.xPct}%`,
                        top: `${wp.yPct}%`,
                        width: 36,
                        height: 36,
                        borderRadius: '50%',
                        transform: 'translate(-50%, -50%)',
                        border: `2.5px solid ${ag.color}`,
                        background: `${ag.color}20`,
                        transition: `left ${cursorGlideMs}ms cubic-bezier(0.22, 1, 0.36, 1), top ${cursorGlideMs}ms cubic-bezier(0.22, 1, 0.36, 1)`,
                      }}
                    />

                    {/* Named colored AI pointer */}
                    <div
                      style={{
                        position: 'absolute',
                        left: `${wp.xPct}%`,
                        top: `${wp.yPct}%`,
                        transition: `left ${cursorGlideMs}ms cubic-bezier(0.22, 1, 0.36, 1), top ${cursorGlideMs}ms cubic-bezier(0.22, 1, 0.36, 1)`,
                        transform: 'translate(-3px, -3px)',
                        zIndex: 4,
                      }}
                    >
                      <svg width="20" height="20" viewBox="0 0 24 24" fill="none">
                        <path
                          d="M4 3L19 11L12.5 13L10 20L4 3Z"
                          fill={ag.color}
                          stroke="#FFFFFF"
                          strokeWidth="1.8"
                          strokeLinejoin="round"
                        />
                      </svg>
                      <div
                        className="mono"
                        style={{
                          position: 'absolute',
                          left: 14,
                          top: 13,
                          background: ag.color,
                          color: '#FFFFFF',
                          fontSize: '0.6rem',
                          fontWeight: 700,
                          padding: '2px 6px',
                          borderRadius: 4,
                          whiteSpace: 'nowrap',
                          boxShadow: '0 2px 6px rgba(23,23,21,0.3)',
                        }}
                      >
                        {ag.shortTag} {ag.name}
                      </div>
                      <div
                        className="mono"
                        style={{
                          position: 'absolute',
                          left: 14,
                          top: 32,
                          background: '#171715',
                          color: '#F6F5F1',
                          fontSize: '0.57rem',
                          padding: '1px 5px',
                          borderRadius: 4,
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {overlayMode === 'guide' ? `Guide: ${wp.label}` : wp.label}
                      </div>
                    </div>
                  </div>
                );
              })
            ) : (
              <div style={{ pointerEvents: 'none' }} aria-hidden="true">
                {/* Single-run dashed bounding box */}
                <div
                  style={{
                    position: 'absolute',
                    left: `${targetCoord.box.l}%`,
                    top: `${targetCoord.box.t}%`,
                    width: `${targetCoord.box.w}%`,
                    height: `${targetCoord.box.h}%`,
                    border: `2px dashed ${singleAccentColor}`,
                    background: `${singleAccentColor}12`,
                    borderRadius: 8,
                    transition: `all ${cursorGlideMs}ms cubic-bezier(0.22, 1, 0.36, 1)`,
                  }}
                />

                {/* Perfectly circular 36x36px click ripple */}
                <div
                  key={`single-ring-${clickPulseKey}-${safeIdx}`}
                  style={{
                    position: 'absolute',
                    left: `${targetCoord.xPct}%`,
                    top: `${targetCoord.yPct}%`,
                    width: 36,
                    height: 36,
                    borderRadius: '50%',
                    transform: 'translate(-50%, -50%)',
                    border: `2.5px solid ${singleAccentColor}`,
                    background: `${singleAccentColor}20`,
                    transition: `left ${cursorGlideMs}ms cubic-bezier(0.22, 1, 0.36, 1), top ${cursorGlideMs}ms cubic-bezier(0.22, 1, 0.36, 1)`,
                  }}
                />

                {/* Single AI pointer badge */}
                <div
                  style={{
                    position: 'absolute',
                    left: `${targetCoord.xPct}%`,
                    top: `${targetCoord.yPct}%`,
                    transform: 'translate(-3px, -3px)',
                    transition: `left ${cursorGlideMs}ms cubic-bezier(0.22, 1, 0.36, 1), top ${cursorGlideMs}ms cubic-bezier(0.22, 1, 0.36, 1)`,
                    zIndex: 4,
                  }}
                >
                  <svg width="22" height="22" viewBox="0 0 24 24" fill="none">
                    <path
                      d="M4 3L19 11L12.5 13L10 20L4 3Z"
                      fill={singleAccentColor}
                      stroke="#FFFFFF"
                      strokeWidth="1.8"
                      strokeLinejoin="round"
                    />
                  </svg>
                  <div
                    className="mono"
                    style={{
                      position: 'absolute',
                      left: 16,
                      top: 14,
                      background: singleAccentColor,
                      color: '#FFFFFF',
                      fontSize: '0.62rem',
                      fontWeight: 700,
                      padding: '2px 7px',
                      borderRadius: 4,
                      whiteSpace: 'nowrap',
                      boxShadow: '0 2px 8px rgba(23,23,21,0.3)',
                    }}
                  >
                    {agentTag.slice(0, 26)}
                  </div>
                  <div
                    className="mono"
                    style={{
                      position: 'absolute',
                      left: 16,
                      top: 34,
                      background: '#171715',
                      color: '#F6F5F1',
                      fontSize: '0.58rem',
                      padding: '2px 6px',
                      borderRadius: 4,
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {overlayMode === 'guide'
                      ? `Guide: Click here${hotkey ? ` & press ${hotkey}` : ''}`
                      : isUiDesktopStep
                        ? 'UIA Background Invoke'
                        : 'API / MCP Dispatch'}
                  </div>
                </div>
              </div>
            )}

            {/* Human Pointer Co-Working Tracker (shows your mouse stays free!) */}
            {humanPos && (
              <div
                style={{
                  position: 'absolute',
                  left: humanPos.x,
                  top: humanPos.y,
                  pointerEvents: 'none',
                  transform: 'translate(10px, -22px)',
                  zIndex: 6,
                }}
              >
                <span
                  className="mono"
                  style={{
                    fontSize: '0.58rem',
                    fontWeight: 700,
                    background: '#171715',
                    color: '#F6F5F1',
                    border: '1px solid #FFFFFF',
                    padding: '2px 6px',
                    borderRadius: 999,
                    whiteSpace: 'nowrap',
                  }}
                >
                  Your Mouse (Free &amp; Unblocked)
                </span>
              </div>
            )}
          </div>

          {/* Dedicated Step Telemetry Footer Bar (zero cursor/text overlap!) */}
          <div
            style={{
              background: '#FFFFFF',
              borderRadius: 8,
              border: '1px solid #DCD8CD',
              padding: '10px 12px',
              display: 'flex',
              flexDirection: 'column',
              gap: 5,
            }}
          >
            {twinDemoActive ? (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  flexWrap: 'wrap',
                  fontSize: '0.76rem',
                  color: '#171715',
                }}
              >
                <span>
                  <strong>3 Independent AI Twin Cursors Active:</strong>{' '}
                  <span style={{ color: '#D9381E', fontWeight: 700 }}>[FC] Credit Sentinel</span> ·{' '}
                  <span style={{ color: '#1D6F52', fontWeight: 700 }}>[WR] Wire Sentinel</span> ·{' '}
                  <span style={{ color: '#2C4A6E', fontWeight: 700 }}>[SW] SWIFT MCP</span>
                </span>
                <span className="mono" style={{ fontSize: '0.67rem', color: '#5C5A54' }}>
                  Physical mouse untouched · Hover canvas to test co-working
                </span>
              </div>
            ) : (
              <>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                  <span className="mono" style={{ fontSize: '0.68rem', fontWeight: 700, color: '#D9381E', textTransform: 'uppercase' }}>
                    Step {String(activeStep.order).padStart(2, '0')} / {String(totalSteps).padStart(2, '0')} · {activeStep.capability}
                  </span>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    {activeStep.durationMs !== undefined && (
                      <span className="mono" style={{ fontSize: '0.68rem', color: '#5C5A54' }}>
                        {activeStep.durationMs}ms
                      </span>
                    )}
                    {activeStep.status === 'awaiting_approval' && (
                      <span className="mono" style={{ display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: '0.66rem', fontWeight: 700, color: '#B4690E' }}>
                        <ShieldAlert size={11} />
                        Four-Eyes Gate
                      </span>
                    )}
                    {activeStep.status === 'completed' && (
                      <span className="mono" style={{ display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: '0.66rem', fontWeight: 700, color: '#1D6F52' }}>
                        <CheckCircle2 size={11} />
                        Verified
                      </span>
                    )}
                  </div>
                </div>
                <div style={{ fontSize: '0.88rem', fontWeight: 700, color: '#171715' }}>
                  {activeStep.title}
                </div>
                <div style={{ fontSize: '0.75rem', color: '#4C4A44', lineHeight: 1.4 }}>
                  {activeStep.outputSummary ||
                    (activeStep.status === 'awaiting_approval'
                      ? 'Paused at Four-Eyes Maker-Checker checkpoint awaiting independent officer approval.'
                      : 'Executing target step action against bound enterprise connector.')}
                </div>
              </>
            )}
          </div>
        </div>

        {/* Desktop / VDI Worker Queue Strip */}
        {workerJobs.length > 0 && (
          <div
            style={{
              border: '1px solid var(--border-default)',
              borderRadius: 'var(--radius-sm)',
              background: 'var(--bg-muted)',
              padding: '10px 12px',
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
            }}
          >
            <div
              className="mono"
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                fontSize: '0.72rem',
                fontWeight: 700,
                color: '#171715',
              }}
            >
              <Terminal size={13} color="#2C4A6E" />
              DESKTOP / VDI WORKER QUEUE ({workerJobs.length} job{workerJobs.length === 1 ? '' : 's'})
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {workerJobs.map((job) => (
                <div
                  key={job.id}
                  style={{
                    background: 'var(--bg-surface)',
                    border: '1px solid var(--border-default)',
                    borderRadius: 6,
                    padding: '7px 10px',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 3,
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 8,
                      flexWrap: 'wrap',
                    }}
                  >
                    <span className="mono" style={{ fontSize: '0.72rem', fontWeight: 700 }}>
                      {job.id} · {job.targetApp}
                    </span>
                    <span
                      className={`tag ${
                        job.status === 'completed'
                          ? 'tag-ready'
                          : job.status === 'failed'
                            ? 'tag-signal'
                            : job.status === 'claimed'
                              ? 'tag-slate'
                              : 'tag-amber'
                      }`}
                    >
                      {job.status}
                    </span>
                  </div>
                  <div className="mono" style={{ fontSize: '0.67rem', color: 'var(--ink-secondary)' }}>
                    Worker: {job.workerId || 'waiting for Echoform Desktop Worker'}
                    {job.output ? ` · ${job.output.slice(0, 140)}` : ''}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
        {workerJobsError && (
          <div className="admin-role-notice" role="alert">
            <ShieldAlert size={14} />
            <span>Worker queue status unavailable: {workerJobsError}</span>
          </div>
        )}
      </div>

      {confirmLiveExecOpen && workerConfig && (
        <div
          id="confirm-live-desktop-modal"
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Confirm Live Windows Desktop Execution"
          onClick={() => {
            if (!togglingWorker) setConfirmLiveExecOpen(false);
          }}
        >
          <div
            className="modal-dialog"
            style={{ maxWidth: 480 }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-header">
              <div>
                <span className="stage-eyebrow" style={{ color: 'var(--accent-signal)' }}>
                  Desktop Automation Warning
                </span>
                <h2 className="panel-title" style={{ marginTop: 2 }}>
                  Arm Live Windows UIA Execution?
                </h2>
              </div>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                aria-label="Cancel live desktop execution"
                disabled={togglingWorker}
                onClick={() => setConfirmLiveExecOpen(false)}
              >
                <X size={16} />
              </button>
            </div>
            <div className="modal-body">
              <p className="panel-subtitle">
                Enabling live desktop execution allows the Echoform Desktop Worker
                to send real UI Automation clicks and keystrokes to applications on
                this workstation. Press{' '}
                <strong className="mono">{workerConfig.emergencyStopHotkey}</strong>{' '}
                at any time to trigger an emergency stop.
              </p>
              <div className="identity-editor-actions" style={{ marginTop: 12 }}>
                <button
                  type="button"
                  className="btn btn-ghost"
                  disabled={togglingWorker}
                  onClick={() => setConfirmLiveExecOpen(false)}
                >
                  Cancel
                </button>
                <button
                  id="btn-confirm-live-desktop-exec"
                  type="button"
                  className="btn btn-signal"
                  disabled={togglingWorker}
                  onClick={() => void applyLiveDesktopExecution(true)}
                >
                  {togglingWorker ? <span className="spinner" /> : <ShieldCheck size={14} />}
                  Arm Live Execution
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {confirmTwinDemoOpen && isDemoMode && (
        <div
          id="confirm-twin-demo-modal"
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Confirm 3-Agent Twin-Cursor Demo"
          onClick={() => setConfirmTwinDemoOpen(false)}
        >
          <div
            className="modal-dialog"
            style={{ maxWidth: 460 }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-header">
              <div>
                <span className="stage-eyebrow">Demo Mode Preview</span>
                <h2 className="panel-title" style={{ marginTop: 2 }}>
                  Launch 3-Agent Twin-Cursor Demo?
                </h2>
              </div>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                aria-label="Cancel twin cursor demo"
                onClick={() => setConfirmTwinDemoOpen(false)}
              >
                <X size={16} />
              </button>
            </div>
            <div className="modal-body">
              <p className="panel-subtitle">
                This runs a simulated 3-agent visual overlay demo. When running
                in the Echoform Desktop app, it renders a click-through full-screen
                demo overlay without touching your physical mouse.
              </p>
              <div className="identity-editor-actions" style={{ marginTop: 12 }}>
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() => setConfirmTwinDemoOpen(false)}
                >
                  Cancel
                </button>
                <button
                  id="btn-confirm-twin-demo"
                  type="button"
                  className="btn btn-primary"
                  onClick={startTwinDemoConfirmed}
                >
                  <Users size={14} />
                  Start Demo
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
