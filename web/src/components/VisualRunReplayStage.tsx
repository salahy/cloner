import { useEffect, useMemo, useState } from 'react';
import {
  CheckCircle2,
  Keyboard,
  Monitor,
  MousePointerClick,
  Pause,
  Play,
  ShieldAlert,
  ShieldCheck,
  Terminal,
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
  onToast?: (message: string, isError?: boolean) => void;
}

interface WorkerBridgeConfig {
  workerMode: boolean;
  workerId: string;
  liveDesktopExecution: boolean;
  platform: string;
  emergencyStopHotkey: string;
}

interface EchoformWorkerBridge {
  getWorkerConfig?: () => Promise<WorkerBridgeConfig>;
  setLiveExecution?: (enable: boolean) => Promise<{ ok: boolean; liveDesktopExecution: boolean }>;
  onShortcut?: (cb: (event: { action: string }) => void) => () => void;
}

const UI_DESKTOP_CAPABILITIES = new Set<AgentCapability>([
  'desktop.action',
  'browser.automate',
  'spreadsheet.ops',
  'fs.read_write',
  'mobile.action',
]);

// Deterministic target coordinates inside the 1000x360 virtual workstation viewport
const CURSOR_TARGETS: Array<{ x: number; y: number }> = [
  { x: 245, y: 122 },
  { x: 640, y: 148 },
  { x: 385, y: 222 },
  { x: 745, y: 205 },
  { x: 520, y: 158 },
  { x: 310, y: 196 },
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

export function VisualRunReplayStage({
  agent,
  run,
  session,
  onToast,
}: VisualRunReplayStageProps) {
  const [speed, setSpeed] = useState<'normal' | 'fast'>('fast');
  const [activeIndex, setActiveIndex] = useState(0);
  const [isPlaying, setIsPlaying] = useState(true);
  const [clickPulseKey, setClickPulseKey] = useState(0);
  const [prevRunId, setPrevRunId] = useState(run.id);

  const [workerJobs, setWorkerJobs] = useState<DesktopWorkerJob[]>([]);
  const [workerConfig, setWorkerConfig] = useState<WorkerBridgeConfig | null>(null);
  const [togglingWorker, setTogglingWorker] = useState(false);

  // Reset replay automatically whenever a new run is selected/launched
  if (run.id !== prevRunId) {
    setPrevRunId(run.id);
    setActiveIndex(0);
    setIsPlaying(true);
    setClickPulseKey((k) => k + 1);
  }

  const totalSteps = run.steps.length;
  const stepDelayMs = speed === 'fast' ? 550 : 1500;
  const cursorTransitionMs = speed === 'fast' ? 280 : 620;

  // Replay timer loop
  useEffect(() => {
    if (!isPlaying || totalSteps === 0) return;
    const timer = window.setTimeout(() => {
      if (activeIndex + 1 < totalSteps) {
        setActiveIndex((prev) => prev + 1);
        setClickPulseKey((k) => k + 1);
      } else {
        setIsPlaying(false);
      }
    }, stepDelayMs);
    return () => window.clearTimeout(timer);
  }, [activeIndex, isPlaying, stepDelayMs, totalSteps]);

  // Poll Desktop/VDI worker queue jobs linked to this run
  useEffect(() => {
    let cancelled = false;
    async function loadJobs() {
      try {
        const all = await api.listWorkerJobs();
        if (!cancelled) {
          setWorkerJobs(all.filter((j) => j.runId === run.id));
        }
      } catch {
        // Non-blocking
      }
    }
    void loadJobs();
    const interval = window.setInterval(() => {
      void loadJobs();
    }, 3000);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, [run.id]);

  // Read native Electron Desktop worker config if running inside Echoform Desktop
  useEffect(() => {
    const bridge = getWorkerBridge();
    if (!bridge?.getWorkerConfig) return;
    let cancelled = false;
    void bridge
      .getWorkerConfig()
      .then((cfg) => {
        if (!cancelled) setWorkerConfig(cfg);
      })
      .catch(() => {});

    const unsub = bridge.onShortcut?.((ev) => {
      if (ev.action === 'emergency-stop-worker') {
        setWorkerConfig((prev) => (prev ? { ...prev, liveDesktopExecution: false } : prev));
        onToast?.('Emergency Stop (Ctrl+Shift+X): Live Windows cursor execution disabled.', true);
      }
    });
    return () => {
      cancelled = true;
      unsub?.();
    };
  }, [onToast]);

  const handleToggleLiveDesktop = async () => {
    const bridge = getWorkerBridge();
    if (!bridge?.setLiveExecution || !workerConfig || togglingWorker) return;
    setTogglingWorker(true);
    try {
      const next = !workerConfig.liveDesktopExecution;
      const res = await bridge.setLiveExecution(next);
      setWorkerConfig({ ...workerConfig, liveDesktopExecution: res.liveDesktopExecution });
      onToast?.(
        res.liveDesktopExecution
          ? `Live Windows Mouse/UIA execution ENABLED. Press ${workerConfig.emergencyStopHotkey} anytime to emergency-stop.`
          : 'Live Windows Mouse/UIA execution paused (safe acknowledgement mode).'
      );
    } catch {
      onToast?.('Could not update desktop worker mode.', true);
    } finally {
      setTogglingWorker(false);
    }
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
  const prevStepIdx = Math.max(0, safeIdx - 1);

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

  const targetCoord = CURSOR_TARGETS[safeIdx % CURSOR_TARGETS.length] ?? { x: 480, y: 170 };
  const prevCoord = CURSOR_TARGETS[prevStepIdx % CURSOR_TARGETS.length] ?? { x: 245, y: 122 };

  const statusTone =
    activeStep.status === 'completed'
      ? { label: 'COMPLETED', bg: 'rgba(29, 111, 82, 0.14)', color: '#1D6F52', border: 'rgba(29, 111, 82, 0.35)' }
      : activeStep.status === 'awaiting_approval'
        ? { label: 'AWAITING FOUR-EYES', bg: 'rgba(180, 105, 14, 0.16)', color: '#B4690E', border: 'rgba(180, 105, 14, 0.4)' }
        : activeStep.status === 'failed' || activeStep.status === 'rejected'
          ? { label: activeStep.status.toUpperCase(), bg: 'rgba(217, 56, 30, 0.14)', color: '#D9381E', border: 'rgba(217, 56, 30, 0.35)' }
          : { label: activeStep.status.toUpperCase(), bg: 'rgba(44, 74, 110, 0.14)', color: '#2C4A6E', border: 'rgba(44, 74, 110, 0.3)' };

  const handleSelectStep = (idx: number) => {
    setIsPlaying(false);
    setActiveIndex(idx);
    setClickPulseKey((k) => k + 1);
  };

  const handleReplayClick = () => {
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
      aria-label="Visual Execution and Fast-Cursor Replay Stage"
    >
      <div className="panel-header" style={{ flexWrap: 'wrap', gap: 10 }}>
        <div>
          <h2 className="panel-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <MousePointerClick size={16} color="var(--accent-signal)" />
            Visual Execution &amp; Fast-Cursor Replay Stage
          </h2>
          <p className="panel-subtitle">
            API/MCP steps run headlessly in milliseconds without moving your mouse; thick-client
            desktop steps dispatch to the Windows UIA worker with visible smooth cursor glides.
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
            HEADLESS API / MCP (0 Mouse Hijack)
          </span>
          <span
            className="tag"
            style={{
              background: 'rgba(44, 74, 110, 0.1)',
              color: '#2C4A6E',
              borderColor: 'rgba(44, 74, 110, 0.28)',
              fontSize: '0.68rem',
            }}
          >
            <Monitor size={11} />
            DESKTOP UIA · CURSOR &amp; KEYBOARD
          </span>
        </div>
      </div>

      <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        {/* Controls Toolbar */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: 10,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <button
              id="btn-replay-execution"
              type="button"
              className="btn btn-sm btn-primary"
              onClick={handleReplayClick}
            >
              {isPlaying ? <Pause size={13} /> : <Play size={13} />}
              {isPlaying ? 'Pause Replay' : 'Replay Execution'}
            </button>

            <div
              role="group"
              aria-label="Replay cursor speed"
              style={{
                display: 'inline-flex',
                border: '1px solid var(--border-default)',
                borderRadius: 'var(--radius-sm)',
                overflow: 'hidden',
                background: 'var(--bg-muted)',
              }}
            >
              <button
                id="btn-replay-speed-normal"
                type="button"
                onClick={() => setSpeed('normal')}
                style={{
                  border: 'none',
                  padding: '5px 10px',
                  fontSize: '0.72rem',
                  fontWeight: 600,
                  cursor: 'pointer',
                  background: speed === 'normal' ? '#171715' : 'transparent',
                  color: speed === 'normal' ? '#F6F5F1' : 'var(--ink-secondary)',
                }}
              >
                1× Normal
              </button>
              <button
                id="btn-replay-speed-fast"
                type="button"
                onClick={() => setSpeed('fast')}
                style={{
                  border: 'none',
                  padding: '5px 10px',
                  fontSize: '0.72rem',
                  fontWeight: 600,
                  cursor: 'pointer',
                  background: speed === 'fast' ? '#D9381E' : 'transparent',
                  color: speed === 'fast' ? '#FFFFFF' : 'var(--ink-secondary)',
                }}
              >
                3× Fast Cursor
              </button>
            </div>

            {workerConfig && (
              <button
                id="btn-toggle-live-win32"
                type="button"
                className={`btn btn-sm ${workerConfig.liveDesktopExecution ? 'btn-signal' : ''}`}
                disabled={togglingWorker}
                onClick={() => void handleToggleLiveDesktop()}
                title={`Emergency Stop Hotkey: ${workerConfig.emergencyStopHotkey}`}
              >
                <ShieldCheck size={13} />
                Live Windows Mouse/UIA Execution:{' '}
                {workerConfig.liveDesktopExecution ? 'ON' : 'OFF'} (Emergency Stop:{' '}
                {workerConfig.emergencyStopHotkey})
              </button>
            )}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
            {run.steps.map((step, idx) => (
              <button
                key={step.stepId}
                type="button"
                className="mono"
                onClick={() => handleSelectStep(idx)}
                style={{
                  minWidth: 28,
                  height: 26,
                  padding: '0 7px',
                  borderRadius: 6,
                  fontSize: '0.72rem',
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
        </div>

        {/* Dark-Framed Virtual Workstation Execution Viewport */}
        <div
          style={{
            position: 'relative',
            minHeight: 270,
            borderRadius: 12,
            background: '#171715',
            border: '1px solid #2D2C28',
            padding: 16,
            overflow: 'hidden',
            display: 'flex',
            flexDirection: 'column',
            gap: 12,
          }}
        >
          {/* Workstation Window Chrome */}
          <div
            style={{
              background: '#F6F5F1',
              borderRadius: 8,
              border: '1px solid #D8D4C9',
              overflow: 'hidden',
              display: 'flex',
              flexDirection: 'column',
              minHeight: 236,
              position: 'relative',
            }}
          >
            {/* Title Bar */}
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 10,
                padding: '8px 12px',
                background: '#ECEAE3',
                borderBottom: '1px solid #D8D4C9',
                flexWrap: 'wrap',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <div style={{ display: 'inline-flex', gap: 5 }} aria-hidden="true">
                  <span style={{ width: 9, height: 9, borderRadius: '50%', background: '#D9381E' }} />
                  <span style={{ width: 9, height: 9, borderRadius: '50%', background: '#B4690E' }} />
                  <span style={{ width: 9, height: 9, borderRadius: '50%', background: '#1D6F52' }} />
                </div>
                <span
                  className="mono"
                  style={{ fontSize: '0.76rem', fontWeight: 700, color: '#171715' }}
                >
                  {appName}
                </span>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <span
                  className="mono"
                  style={{
                    fontSize: '0.66rem',
                    fontWeight: 700,
                    padding: '2px 7px',
                    borderRadius: 999,
                    background: isUiDesktopStep ? 'rgba(44, 74, 110, 0.14)' : 'rgba(29, 111, 82, 0.14)',
                    color: isUiDesktopStep ? '#2C4A6E' : '#1D6F52',
                    border: `1px solid ${isUiDesktopStep ? 'rgba(44, 74, 110, 0.3)' : 'rgba(29, 111, 82, 0.3)'}`,
                  }}
                >
                  {isUiDesktopStep ? 'DESKTOP UIA / CURSOR' : 'DIRECT API / MCP'}
                </span>
                <span
                  className="mono"
                  style={{
                    fontSize: '0.66rem',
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

            {/* Inner Stage Content */}
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: matchedKeyframe ? 'minmax(0, 1.15fr) minmax(0, 1fr)' : '1fr',
                gap: 14,
                padding: 14,
                flex: 1,
                alignItems: 'center',
              }}
            >
              {matchedKeyframe && (
                <div
                  style={{
                    background: '#FFFFFF',
                    border: '1px solid #DCD8CD',
                    borderRadius: 8,
                    padding: 6,
                    overflow: 'hidden',
                  }}
                >
                  <img
                    src={matchedKeyframe.url}
                    alt={matchedKeyframe.label || `Step ${activeStep.order} captured frame`}
                    style={{
                      width: '100%',
                      maxHeight: 162,
                      objectFit: 'cover',
                      display: 'block',
                      borderRadius: 5,
                      opacity: 0.92,
                    }}
                  />
                  <div
                    className="mono"
                    style={{
                      fontSize: '0.66rem',
                      color: '#5C5A54',
                      marginTop: 4,
                      whiteSpace: 'nowrap',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                    }}
                  >
                    Captured Frame · {matchedKeyframe.label || appName}
                  </div>
                </div>
              )}

              <div
                style={{
                  background: '#FFFFFF',
                  border: '1px solid #DCD8CD',
                  borderRadius: 8,
                  padding: 14,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <span
                    className="mono"
                    style={{ fontSize: '0.68rem', fontWeight: 700, color: '#D9381E', textTransform: 'uppercase' }}
                  >
                    Step {String(activeStep.order).padStart(2, '0')} / {String(totalSteps).padStart(2, '0')} · {activeStep.capability}
                  </span>
                  {activeStep.durationMs !== undefined && (
                    <span className="mono" style={{ fontSize: '0.68rem', color: '#5C5A54' }}>
                      {activeStep.durationMs}ms
                    </span>
                  )}
                </div>

                <div style={{ fontSize: '0.96rem', fontWeight: 700, color: '#171715' }}>
                  {activeStep.title}
                </div>

                <div
                  style={{
                    fontSize: '0.76rem',
                    color: '#4C4A44',
                    lineHeight: 1.45,
                  }}
                >
                  {activeStep.outputSummary ||
                    (activeStep.status === 'awaiting_approval'
                      ? 'Paused at Four-Eyes Maker-Checker checkpoint awaiting independent officer approval.'
                      : 'Executing target step action against bound enterprise connector.')}
                </div>

                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 2 }}>
                  <span
                    className="mono"
                    style={{
                      fontSize: '0.68rem',
                      padding: '3px 8px',
                      borderRadius: 5,
                      background: '#ECEAE3',
                      color: '#171715',
                      border: '1px solid #D8D4C9',
                    }}
                  >
                    Target: {targetElement.slice(0, 48)}
                  </span>
                  {hotkey && (
                    <span
                      className="mono"
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 4,
                        fontSize: '0.68rem',
                        fontWeight: 700,
                        padding: '3px 8px',
                        borderRadius: 5,
                        background: '#171715',
                        color: '#F6F5F1',
                      }}
                    >
                      <Keyboard size={11} />
                      {hotkey}
                    </span>
                  )}
                  {activeStep.status === 'awaiting_approval' && (
                    <span
                      className="mono"
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 4,
                        fontSize: '0.68rem',
                        fontWeight: 700,
                        padding: '3px 8px',
                        borderRadius: 5,
                        background: 'rgba(180, 105, 14, 0.16)',
                        color: '#B4690E',
                      }}
                    >
                      <ShieldAlert size={11} />
                      Four-Eyes Gate
                    </span>
                  )}
                  {activeStep.status === 'completed' && (
                    <span
                      className="mono"
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 4,
                        fontSize: '0.68rem',
                        fontWeight: 700,
                        padding: '3px 8px',
                        borderRadius: 5,
                        background: 'rgba(29, 111, 82, 0.14)',
                        color: '#1D6F52',
                      }}
                    >
                      <CheckCircle2 size={11} />
                      Verified
                    </span>
                  )}
                </div>
              </div>
            </div>

            {/* Trajectory & Animated Pointer Overlay */}
            <svg
              viewBox="0 0 1000 360"
              preserveAspectRatio="none"
              style={{
                position: 'absolute',
                inset: 0,
                width: '100%',
                height: '100%',
                pointerEvents: 'none',
              }}
              aria-hidden="true"
            >
              {safeIdx > 0 && (
                <line
                  x1={prevCoord.x}
                  y1={prevCoord.y}
                  x2={targetCoord.x}
                  y2={targetCoord.y}
                  stroke={isUiDesktopStep ? '#D9381E' : '#1D6F52'}
                  strokeWidth="2"
                  strokeDasharray="6 6"
                  strokeOpacity="0.65"
                />
              )}
              <circle
                key={`pulse-${clickPulseKey}-${safeIdx}`}
                cx={targetCoord.x}
                cy={targetCoord.y}
                r="18"
                fill={isUiDesktopStep ? 'rgba(217, 56, 30, 0.18)' : 'rgba(29, 111, 82, 0.18)'}
                stroke={isUiDesktopStep ? '#D9381E' : '#1D6F52'}
                strokeWidth="2.5"
              />
            </svg>

            <div
              style={{
                position: 'absolute',
                left: 0,
                top: 0,
                pointerEvents: 'none',
                transform: `translate(${(targetCoord.x / 1000) * 100}%, ${(targetCoord.y / 360) * 100}%)`,
                transition: `transform ${cursorTransitionMs}ms cubic-bezier(0.22, 1, 0.36, 1)`,
                width: '100%',
                height: '100%',
              }}
              aria-hidden="true"
            >
              <div style={{ display: 'inline-flex', alignItems: 'flex-start', gap: 4, transform: 'translate(-2px, -2px)' }}>
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none">
                  <path
                    d="M4 3L19 11L12.5 13L10 20L4 3Z"
                    fill="#171715"
                    stroke="#FFFFFF"
                    strokeWidth="1.8"
                    strokeLinejoin="round"
                  />
                </svg>
                <span
                  className="mono"
                  style={{
                    fontSize: '0.62rem',
                    fontWeight: 700,
                    letterSpacing: '0.02em',
                    padding: '2px 6px',
                    borderRadius: 4,
                    background: isUiDesktopStep ? '#D9381E' : '#1D6F52',
                    color: '#FFFFFF',
                    boxShadow: '0 2px 6px rgba(23,23,21,0.28)',
                    whiteSpace: 'nowrap',
                    marginTop: 10,
                  }}
                >
                  {isUiDesktopStep ? 'CLICK · UIA Invoke' : 'API DISPATCH'}
                </span>
              </div>
            </div>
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
      </div>
    </section>
  );
}
