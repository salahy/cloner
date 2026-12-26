import { useMemo, useState } from 'react';
import {
  ArrowRight,
  Bot,
  Film,
  Globe,
  Layers,
  Monitor,
  Plus,
  Search,
  ShieldCheck,
  Smartphone,
  Trash2,
} from 'lucide-react';
import type {
  PlatformType,
  RecordingSessionSummary,
  SessionStage,
} from '@cloner/shared';
import '../styles/forge.css';

export interface SessionsLibraryProps {
  sessions: RecordingSessionSummary[];
  loading: boolean;
  onOpenSession: (sessionId: string) => void;
  onOpenAgent: (agentId: string) => void;
  onDeleteSession: (sessionId: string) => Promise<void>;
  onNewCapture: () => void;
}

const PLATFORM_FILTERS: Array<{ id: 'all' | PlatformType; label: string }> = [
  { id: 'all', label: 'All Platforms' },
  { id: 'desktop', label: 'Desktop' },
  { id: 'cross-platform', label: 'Cross-Platform' },
  { id: 'web', label: 'Web' },
  { id: 'mobile', label: 'Mobile' },
];

const STAGE_LABELS: Record<SessionStage, { label: string; tagClass: string }> = {
  capture: { label: 'Record', tagClass: 'tag-signal' },
  understand: { label: 'Understand', tagClass: 'tag-slate' },
  interview: { label: 'Interview', tagClass: 'tag-amber' },
  agent: { label: 'Agent Ready', tagClass: 'tag-ready' },
};

function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

function PlatformIcon({ platform }: { platform: PlatformType }) {
  switch (platform) {
    case 'desktop':
      return <Monitor size={13} />;
    case 'mobile':
      return <Smartphone size={13} />;
    case 'web':
      return <Globe size={13} />;
    case 'cross-platform':
      return <Layers size={13} />;
  }
}

export function SessionsLibrary({
  sessions,
  loading,
  onOpenSession,
  onOpenAgent,
  onDeleteSession,
  onNewCapture,
}: SessionsLibraryProps) {
  const [query, setQuery] = useState('');
  const [platformFilter, setPlatformFilter] = useState<'all' | PlatformType>(
    'all'
  );
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const filteredSessions = useMemo(() => {
    const q = query.trim().toLowerCase();
    return sessions.filter((s) => {
      if (platformFilter !== 'all' && s.platform !== platformFilter) {
        return false;
      }
      if (!q) return true;
      return (
        s.title.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q) ||
        (s.agentName && s.agentName.toLowerCase().includes(q))
      );
    });
  }, [sessions, query, platformFilter]);

  async function handleConfirmDelete(id: string) {
    setDeletingId(id);
    try {
      await onDeleteSession(id);
      setConfirmDeleteId(null);
    } finally {
      setDeletingId(null);
    }
  }

  return (
    <div className="forge-stage">
      <div className="stage-intro">
        <div className="stage-intro-copy">
          <span className="stage-eyebrow">Echoform Capture · Archive</span>
          <h1 className="stage-heading">Recorded Sessions</h1>
          <p className="stage-description">
            Resume any screen & voice workflow capture, verify privacy-redacted
            handoffs to Echoform Workforce, or jump straight into a forged AI
            agent.
          </p>
        </div>
        <div className="stage-actions">
          <button
            id="btn-sessions-new-recording"
            type="button"
            className="btn btn-primary"
            onClick={onNewCapture}
          >
            <Plus size={15} />
            New Recording
          </button>
        </div>
      </div>

      <div className="library-toolbar">
        <div className="search-box">
          <Search size={15} className="search-box-icon" />
          <input
            id="sessions-search-input"
            type="search"
            className="input"
            placeholder="Search workflows, descriptions, or agents…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>

        <div className="filter-pills" role="group" aria-label="Filter by platform">
          {PLATFORM_FILTERS.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`filter-pill ${
                platformFilter === item.id ? 'is-active' : ''
              }`}
              onClick={() => setPlatformFilter(item.id)}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>

      {loading ? (
        <div className="panel">
          <div className="empty-state">
            <span className="spinner" />
            <h3>Loading workflow sessions…</h3>
          </div>
        </div>
      ) : filteredSessions.length === 0 ? (
        <div className="panel">
          <div className="empty-state">
            <Film size={28} />
            <h3>
              {sessions.length === 0
                ? 'No workflow recordings yet'
                : 'No matching sessions'}
            </h3>
            <p>
              {sessions.length === 0
                ? 'Start a new screen + voice recording or load a realistic banking ops demo preset in Echoform Capture.'
                : 'Try adjusting your search keywords or platform filter.'}
            </p>
            <button
              type="button"
              className="btn btn-primary"
              onClick={onNewCapture}
            >
              <Plus size={15} />
              Start Echoform Capture
            </button>
          </div>
        </div>
      ) : (
        <div className="cards-grid">
          {filteredSessions.map((session) => {
            const stageInfo = STAGE_LABELS[session.stage];
            const isConfirming = confirmDeleteId === session.id;
            const isDeleting = deletingId === session.id;

            return (
              <article key={session.id} className="session-card">
                <div className="session-thumb">
                  {session.thumbnailUrl ? (
                    <img
                      src={session.thumbnailUrl}
                      alt={`Keyframe preview for ${session.title}`}
                    />
                  ) : (
                    <div className="session-thumb-placeholder">
                      <PlatformIcon platform={session.platform} />
                      <span>{session.mediaCount} media assets</span>
                    </div>
                  )}
                  <span className="session-thumb-duration">
                    {formatDuration(session.durationMs)}
                  </span>
                </div>

                <div className="card-body">
                  <div className="card-badges">
                    <span className="tag">
                      <PlatformIcon platform={session.platform} />
                      {session.platform}
                    </span>
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      {session.handedOffAt && (
                        <span
                          className="tag tag-ready"
                          title={`Handed off ${new Date(session.handedOffAt).toLocaleString()}`}
                        >
                          <ShieldCheck size={11} />
                          Handed Off
                        </span>
                      )}
                      <span className={`tag ${stageInfo.tagClass}`}>
                        {stageInfo.label}
                      </span>
                    </div>
                  </div>

                  <h3 className="card-title">{session.title}</h3>
                  {session.description && (
                    <p className="card-desc">{session.description}</p>
                  )}

                  {session.agentId && session.agentName && (
                    <div>
                      <button
                        type="button"
                        className="tag tag-ready"
                        style={{ cursor: 'pointer' }}
                        onClick={() => onOpenAgent(session.agentId!)}
                      >
                        <Bot size={12} />
                        Agent: {session.agentName}
                      </button>
                    </div>
                  )}

                  <div className="card-stats">
                    <span>{session.stepCount} steps</span>
                    <span>·</span>
                    <span>
                      {session.answeredQuestions}/{session.totalQuestions} Q&A
                    </span>
                    <span>·</span>
                    <span>
                      {new Date(session.updatedAt).toLocaleDateString()}
                    </span>
                  </div>
                </div>

                <div className="card-footer">
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    onClick={() => onOpenSession(session.id)}
                  >
                    Resume
                    <ArrowRight size={13} />
                  </button>

                  <div className="card-footer-actions">
                    {isConfirming ? (
                      <>
                        <button
                          type="button"
                          className="btn btn-sm btn-signal"
                          disabled={isDeleting}
                          onClick={() => void handleConfirmDelete(session.id)}
                        >
                          {isDeleting ? <span className="spinner" /> : 'Delete'}
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm btn-ghost"
                          disabled={isDeleting}
                          onClick={() => setConfirmDeleteId(null)}
                        >
                          Cancel
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost"
                        aria-label={`Delete ${session.title}`}
                        onClick={() => setConfirmDeleteId(session.id)}
                      >
                        <Trash2 size={14} />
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
  );
}
