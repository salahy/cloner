import { useEffect, useRef, useState } from 'react';
import type {
  AgentSpec,
  AppMode,
  PlatformType,
  RecordingSession,
  SessionStage,
} from '@cloner/shared';
import {
  Check,
  Clock,
  Globe,
  Layers,
  Monitor,
  Pencil,
  ShieldCheck,
  Smartphone,
  Sparkles,
} from 'lucide-react';

export interface PipelineHeaderProps {
  session: RecordingSession | null;
  agent?: AgentSpec | null;
  appMode?: AppMode;
  activeStageOverride?: SessionStage;
  onSelectStage: (stage: SessionStage) => void;
  onRenameSession: (title: string) => void;
}

const THREE_STEP_STAGES: Array<{ id: SessionStage; num: string; label: string }> = [
  { id: 'capture', num: '1', label: 'Record or Describe' },
  { id: 'understand', num: '2', label: 'Review Workflow & APIs' },
  { id: 'agent', num: '3', label: 'Run Live' },
];

const STAGE_RANK: Record<SessionStage, number> = {
  capture: 0,
  understand: 1,
  interview: 2,
  agent: 3,
};

function formatDurationShort(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function getPlatformBadge(platform: PlatformType): {
  label: string;
  icon: typeof Monitor;
} {
  switch (platform) {
    case 'desktop':
      return { label: 'Desktop', icon: Monitor };
    case 'mobile':
      return { label: 'Mobile', icon: Smartphone };
    case 'web':
      return { label: 'Web', icon: Globe };
    case 'cross-platform':
    default:
      return { label: 'Cross-Platform', icon: Layers };
  }
}

export function PipelineHeader({
  session,
  agent = null,
  activeStageOverride,
  onSelectStage,
  onRenameSession,
}: PipelineHeaderProps) {
  const [editingSessionId, setEditingSessionId] = useState<string | null>(null);
  const [draftTitle, setDraftTitle] = useState('');
  const inputRef = useRef<HTMLInputElement | null>(null);

  const isEditingTitle = Boolean(session && editingSessionId === session.id);

  useEffect(() => {
    if (isEditingTitle && inputRef.current) {
      inputRef.current.focus();
      inputRef.current.select();
    }
  }, [isEditingTitle]);

  const startEditingTitle = () => {
    if (!session) return;
    setDraftTitle(session.title);
    setEditingSessionId(session.id);
  };

  const commitTitle = () => {
    setEditingSessionId(null);
    const trimmed = draftTitle.trim();
    if (session && trimmed && trimmed !== session.title) {
      onRenameSession(trimmed);
    }
  };

  const activeStage: SessionStage =
    activeStageOverride ?? session?.stage ?? (agent ? 'agent' : 'capture');
  const activeRank = STAGE_RANK[activeStage];
  const isInterviewStep = activeStage === 'interview';

  const isStageUnlocked = (stage: SessionStage): boolean => {
    if (stage === 'capture') return true;
    if (stage === 'understand') {
      if (!session) return false;
      return (
        Boolean(session.analysis) ||
        STAGE_RANK[session.stage] >= STAGE_RANK.understand
      );
    }
    if (stage === 'agent') {
      return (
        Boolean(agent) ||
        Boolean(session?.agentId) ||
        Boolean(session?.analysis) ||
        session?.status === 'ready_to_build' ||
        session?.status === 'handed_off' ||
        session?.status === 'agent_built' ||
        session?.stage === 'agent'
      );
    }
    return false;
  };

  const isStageCompleted = (stage: SessionStage): boolean => {
    if (stage === 'capture') {
      return Boolean(
        agent ||
          (session &&
            (session.media.length > 0 ||
              session.transcript.length > 0 ||
              Boolean(session.analysis)))
      );
    }
    if (stage === 'understand') {
      return (
        Boolean(agent || session?.agentId) ||
        (Boolean(session?.analysis) && activeRank > STAGE_RANK.understand)
      );
    }
    if (stage === 'agent') {
      return Boolean(agent || session?.agentId) && activeStage !== 'agent';
    }
    return false;
  };

  const platformInfo = session
    ? getPlatformBadge(session.platform)
    : agent
      ? getPlatformBadge(agent.targetPlatform)
      : null;
  const PlatformIcon = platformInfo?.icon ?? Layers;

  return (
    <header className="pipeline-header">
      <div className="pipeline-session-meta">
        <div className="pipeline-title-group">
          {session ? (
            isEditingTitle ? (
              <input
                ref={inputRef}
                id="session-title-input"
                type="text"
                className="pipeline-title-input"
                value={draftTitle}
                onChange={(e) => setDraftTitle(e.target.value)}
                onBlur={commitTitle}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    commitTitle();
                  } else if (e.key === 'Escape') {
                    setEditingSessionId(null);
                  }
                }}
                aria-label="Workflow title"
              />
            ) : (
              <button
                id="session-title-edit-btn"
                type="button"
                className="pipeline-title-btn"
                onClick={startEditingTitle}
                title="Click to rename workflow"
              >
                <span className="pipeline-title-text">
                  {activeStage === 'agent' && agent ? agent.name : session.title}
                </span>
                <Pencil size={13} className="pipeline-title-edit-icon" />
              </button>
            )
          ) : agent ? (
            <div className="pipeline-title-btn" style={{ cursor: 'default' }}>
              <span className="pipeline-title-text">{agent.name}</span>
            </div>
          ) : (
            <div className="pipeline-title-btn" style={{ cursor: 'default' }}>
              <span className="pipeline-title-text">New Automation</span>
            </div>
          )}

          <div className="pipeline-meta-row">
            {platformInfo && (session || agent) ? (
              <>
                <span className="tag tag-slate">
                  <PlatformIcon size={11} strokeWidth={2} />
                  {platformInfo.label}
                </span>
                {session && session.durationMs > 0 && (
                  <span className="tag mono">
                    <Clock size={11} strokeWidth={2} />
                    {formatDurationShort(session.durationMs)}
                  </span>
                )}
                {session?.handoff && (
                  <span
                    className="tag tag-ready mono"
                    title={`SHA-256: ${session.handoff.packageDigestSha256}`}
                  >
                    <ShieldCheck size={11} />
                    Verified · {session.handoff.packageDigestSha256.slice(0, 8)}
                  </span>
                )}
              </>
            ) : (
              <span className="pipeline-sub-hint">
                Describe a task or record your screen — build &amp; run in 3 simple steps
              </span>
            )}
          </div>
        </div>
      </div>

      <nav className="pipeline-stepper" aria-label="Workflow pipeline stages">
        {THREE_STEP_STAGES.map((step, index) => {
          const unlocked = isStageUnlocked(step.id);
          const completed = isStageCompleted(step.id);
          const isActive =
            activeStage === step.id ||
            (isInterviewStep && step.id === 'understand');

          return (
            <span
              key={step.id}
              style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
            >
              <button
                id={`pipeline-step-${step.id}`}
                type="button"
                disabled={!unlocked}
                className={`pipeline-step-btn ${isActive ? 'is-active' : ''} ${
                  completed ? 'is-completed' : ''
                }`}
                onClick={() => unlocked && onSelectStage(step.id)}
                title={
                  unlocked
                    ? `Go to Step ${step.num}: ${step.label}`
                    : `Complete previous step to unlock ${step.label}`
                }
              >
                {completed && !isActive ? (
                  <span className="pipeline-step-check" aria-hidden="true">
                    <Check size={12} strokeWidth={2.5} />
                  </span>
                ) : (
                  <span className="pipeline-step-num">{step.num}</span>
                )}
                <span>{step.label}</span>
              </button>

              {isInterviewStep && step.id === 'understand' && (
                <span
                  id="pipeline-step-interview-pill"
                  className="pipeline-step-subpill"
                  title="Optional AI clarification questions (Step 2b)"
                >
                  <Sparkles size={10} />
                  2b · AI Q&amp;A
                </span>
              )}

              {index < THREE_STEP_STAGES.length - 1 && (
                <span className="pipeline-step-sep" aria-hidden="true">
                  →
                </span>
              )}
            </span>
          );
        })}
      </nav>
    </header>
  );
}
