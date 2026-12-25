import { useEffect, useRef, useState } from 'react';
import type {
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
} from 'lucide-react';

export interface PipelineHeaderProps {
  session: RecordingSession | null;
  appMode?: AppMode;
  onSelectStage: (stage: SessionStage) => void;
  onRenameSession: (title: string) => void;
}

const ALL_STAGES: Array<{ id: SessionStage; num: string; label: string }> = [
  { id: 'capture', num: '01', label: 'Record' },
  { id: 'understand', num: '02', label: 'Understand' },
  { id: 'interview', num: '03', label: 'Interview' },
  { id: 'agent', num: '04', label: 'Agent' },
];

const CAPTURE_STAGES: Array<{ id: SessionStage; num: string; label: string }> = [
  { id: 'capture', num: '01', label: 'Record' },
  { id: 'understand', num: '02', label: 'Understand' },
  { id: 'interview', num: '03', label: 'Interview & Handoff' },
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
  appMode = 'capture',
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

  const stages = appMode === 'capture' ? CAPTURE_STAGES : ALL_STAGES;
  const activeStage: SessionStage = session?.stage ?? 'capture';
  const activeRank = STAGE_RANK[activeStage];

  const isStageUnlocked = (stage: SessionStage): boolean => {
    if (stage === 'capture') return true;
    if (!session) return false;

    if (stage === 'understand') {
      return (
        Boolean(session.analysis) ||
        STAGE_RANK[session.stage] >= STAGE_RANK.understand
      );
    }
    if (stage === 'interview') {
      return (
        Boolean(session.analysis) ||
        session.questions.length > 0 ||
        STAGE_RANK[session.stage] >= STAGE_RANK.interview
      );
    }
    if (stage === 'agent') {
      return (
        Boolean(session.agentId) ||
        session.status === 'ready_to_build' ||
        session.status === 'handed_off' ||
        session.status === 'agent_built' ||
        session.stage === 'agent'
      );
    }
    return false;
  };

  const isStageCompleted = (stage: SessionStage): boolean => {
    if (!session) return false;
    if (stage === 'capture') {
      return (
        session.media.length > 0 ||
        session.transcript.length > 0 ||
        Boolean(session.analysis)
      );
    }
    if (stage === 'understand') {
      return Boolean(session.analysis) && activeRank > STAGE_RANK.understand;
    }
    if (stage === 'interview') {
      const answered = session.questions.filter((q) => Boolean(q.answer)).length;
      return (
        (session.questions.length > 0 && answered === session.questions.length) ||
        Boolean(session.handoff) ||
        Boolean(session.agentId)
      );
    }
    if (stage === 'agent') {
      return Boolean(session.agentId);
    }
    return false;
  };

  const platformInfo = session ? getPlatformBadge(session.platform) : null;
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
                aria-label="Session title"
              />
            ) : (
              <button
                id="session-title-edit-btn"
                type="button"
                className="pipeline-title-btn"
                onClick={startEditingTitle}
                title="Click to rename recording session"
              >
                <span className="pipeline-title-text">{session.title}</span>
                <Pencil size={13} className="pipeline-title-edit-icon" />
              </button>
            )
          ) : (
            <div className="pipeline-title-btn" style={{ cursor: 'default' }}>
              <span className="pipeline-title-text">
                Echoform Capture · New Workflow
              </span>
            </div>
          )}

          <div className="pipeline-meta-row">
            {session && platformInfo ? (
              <>
                <span className="tag tag-slate">
                  <PlatformIcon size={11} strokeWidth={2} />
                  {platformInfo.label}
                </span>
                {session.durationMs > 0 && (
                  <span className="tag mono">
                    <Clock size={11} strokeWidth={2} />
                    {formatDurationShort(session.durationMs)}
                  </span>
                )}
                {session.handoff && (
                  <span
                    className="tag tag-ready mono"
                    title={`SHA-256: ${session.handoff.packageDigestSha256}`}
                  >
                    <ShieldCheck size={11} />
                    Handed Off · {session.handoff.packageDigestSha256.slice(0, 8)}
                  </span>
                )}
              </>
            ) : (
              <span className="pipeline-sub-hint">
                Record desktop, mobile, or multi-app operations with voice
                narration and on-device privacy redaction
              </span>
            )}
          </div>
        </div>
      </div>

      <nav className="pipeline-stepper" aria-label="Workflow pipeline stages">
        {stages.map((step, index) => {
          const unlocked = isStageUnlocked(step.id);
          const completed = isStageCompleted(step.id);
          const isActive = activeStage === step.id;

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
                    ? `Go to ${step.label}`
                    : `Complete previous stage to unlock ${step.label}`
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
              {index < stages.length - 1 && (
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
