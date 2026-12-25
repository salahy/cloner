import {
  Bot,
  FolderKanban,
  Globe,
  Monitor,
  Radio,
  SlidersHorizontal,
} from 'lucide-react';
import '../styles/studio.css';

export type NavSection = 'studio' | 'sessions' | 'agents' | 'settings';

export interface StudioRailProps {
  activeNav: NavSection;
  onSelectNav: (nav: NavSection) => void;
  onNewCapture: () => void;
  sessionCount: number;
  agentCount: number;
  activeProvider: string;
  isDesktopApp: boolean;
}

function formatProviderLabel(provider: string): string {
  switch (provider) {
    case 'gemini':
      return 'Gemini';
    case 'openai':
      return 'OpenAI';
    case 'anthropic':
      return 'Anthropic';
    case 'local':
      return 'Local Studio';
    default:
      return provider || 'Local Studio';
  }
}

export function StudioRail({
  activeNav,
  onSelectNav,
  onNewCapture,
  sessionCount,
  agentCount,
  activeProvider,
  isDesktopApp,
}: StudioRailProps) {
  return (
    <>
      <aside className="studio-rail" aria-label="Cloner studio navigation">
        <div className="rail-brand">
          <div className="rail-emblem" aria-hidden="true">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none">
              <circle
                cx="12"
                cy="12"
                r="8.5"
                stroke="#F6F5F1"
                strokeWidth="1.6"
              />
              <circle
                cx="12"
                cy="12"
                r="4.2"
                stroke="#B6B3A8"
                strokeWidth="1.2"
              />
              <circle cx="12" cy="12" r="2.2" fill="#D9381E" />
            </svg>
          </div>
          <div className="rail-brand-text">
            <span className="rail-wordmark">Cloner</span>
            <span className="rail-kicker">Workflow Studio</span>
          </div>
        </div>

        <div className="rail-cta-wrap">
          <button
            id="rail-new-recording-btn"
            type="button"
            className="btn btn-signal rail-record-btn"
            onClick={onNewCapture}
          >
            <span className="rail-rec-dot" aria-hidden="true" />
            New Recording
          </button>
        </div>

        <div className="rail-nav-label">Workspace</div>
        <nav className="rail-nav">
          <button
            id="nav-studio"
            type="button"
            className={`rail-nav-btn ${activeNav === 'studio' ? 'is-active' : ''}`}
            onClick={() => onSelectNav('studio')}
          >
            <span className="rail-nav-left">
              <Radio size={16} strokeWidth={1.9} />
              <span>Capture Studio</span>
            </span>
          </button>

          <button
            id="nav-sessions"
            type="button"
            className={`rail-nav-btn ${activeNav === 'sessions' ? 'is-active' : ''}`}
            onClick={() => onSelectNav('sessions')}
          >
            <span className="rail-nav-left">
              <FolderKanban size={16} strokeWidth={1.9} />
              <span>Sessions</span>
            </span>
            <span className="rail-count">{sessionCount}</span>
          </button>

          <button
            id="nav-agents"
            type="button"
            className={`rail-nav-btn ${activeNav === 'agents' ? 'is-active' : ''}`}
            onClick={() => onSelectNav('agents')}
          >
            <span className="rail-nav-left">
              <Bot size={16} strokeWidth={1.9} />
              <span>AI Agents</span>
            </span>
            <span className="rail-count">{agentCount}</span>
          </button>

          <button
            id="nav-settings"
            type="button"
            className={`rail-nav-btn ${activeNav === 'settings' ? 'is-active' : ''}`}
            onClick={() => onSelectNav('settings')}
          >
            <span className="rail-nav-left">
              <SlidersHorizontal size={16} strokeWidth={1.9} />
              <span>Settings</span>
            </span>
          </button>
        </nav>

        <div className="rail-footer">
          <div className="rail-status-card">
            <div className="rail-status-row">
              <span className="rail-status-key">
                {isDesktopApp ? (
                  <Monitor size={13} strokeWidth={1.9} />
                ) : (
                  <Globe size={13} strokeWidth={1.9} />
                )}
                Runtime
              </span>
              <span className="rail-status-val">
                {isDesktopApp ? 'Desktop App' : 'Web Studio'}
              </span>
            </div>
            <div className="rail-status-row">
              <span className="rail-status-key">Engine</span>
              <span className="rail-status-val">
                <span className="rail-status-led" aria-hidden="true" />
                {formatProviderLabel(activeProvider)}
              </span>
            </div>
          </div>
        </div>
      </aside>

      <nav
        className="mobile-bottom-nav"
        aria-label="Mobile studio navigation"
      >
        <button
          id="mobile-nav-studio"
          type="button"
          className={`mobile-nav-btn ${activeNav === 'studio' ? 'is-active' : ''}`}
          onClick={() => onSelectNav('studio')}
        >
          <Radio size={18} strokeWidth={1.9} />
          <span>Studio</span>
        </button>

        <button
          id="mobile-nav-sessions"
          type="button"
          className={`mobile-nav-btn ${activeNav === 'sessions' ? 'is-active' : ''}`}
          onClick={() => onSelectNav('sessions')}
        >
          <FolderKanban size={18} strokeWidth={1.9} />
          <span>Sessions ({sessionCount})</span>
        </button>

        <button
          id="mobile-nav-agents"
          type="button"
          className={`mobile-nav-btn ${activeNav === 'agents' ? 'is-active' : ''}`}
          onClick={() => onSelectNav('agents')}
        >
          <Bot size={18} strokeWidth={1.9} />
          <span>Agents ({agentCount})</span>
        </button>

        <button
          id="mobile-nav-settings"
          type="button"
          className={`mobile-nav-btn ${activeNav === 'settings' ? 'is-active' : ''}`}
          onClick={() => onSelectNav('settings')}
        >
          <SlidersHorizontal size={18} strokeWidth={1.9} />
          <span>Settings</span>
        </button>
      </nav>
    </>
  );
}
