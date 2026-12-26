import type { ActiveOperator, AppMode, UserRole } from '@cloner/shared';
import {
  Activity,
  Bot,
  FileText,
  FolderKanban,
  Globe,
  Inbox,
  Lock,
  LogOut,
  Monitor,
  Plug,
  Plus,
  Radio,
  ShieldCheck,
  SlidersHorizontal,
  UserCheck,
} from 'lucide-react';
import '../styles/studio.css';

export type CaptureNavSection = 'capture' | 'sessions' | 'capture_settings';
export type WorkforceNavSection =
  | 'intake'
  | 'agents'
  | 'approvals'
  | 'live_systems'
  | 'connectors'
  | 'governance'
  | 'audit'
  | 'workforce_settings';
export type NavSection = CaptureNavSection | WorkforceNavSection;

export interface StudioRailProps {
  appMode: AppMode;
  onSwitchAppMode: (mode: AppMode) => void;
  activeNav: NavSection;
  onSelectNav: (nav: NavSection) => void;
  onNewCapture: () => void;
  activeOperator: ActiveOperator;
  operators: ActiveOperator[];
  /** Only true when the server explicitly confirms demo_hybrid mode. */
  showOperatorSwitcher?: boolean;
  onSelectOperator: (operator: ActiveOperator) => void;
  onSignOut?: () => void;
  sessionCount: number;
  handedOffCount: number;
  agentCount: number;
  pendingApprovalCount: number;
  connectorCount: number;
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

function formatRoleLabel(role: UserRole): string {
  switch (role) {
    case 'maker':
      return 'Maker';
    case 'checker':
      return 'Checker';
    case 'admin':
      return 'Admin';
    case 'auditor':
      return 'Auditor';
  }
}

function getInitials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? '')
    .join('');
}

export function StudioRail({
  appMode,
  onSwitchAppMode,
  activeNav,
  onSelectNav,
  onNewCapture,
  activeOperator,
  operators,
  showOperatorSwitcher = false,
  onSelectOperator,
  onSignOut,
  sessionCount,
  handedOffCount,
  agentCount,
  pendingApprovalCount,
  connectorCount,
  activeProvider,
  isDesktopApp,
}: StudioRailProps) {
  const isCaptureMode = appMode === 'capture';

  return (
    <>
      <aside className="studio-rail" aria-label="Echoform studio navigation">
        {/* Brand Header */}
        <div className="rail-brand">
          <div className="rail-emblem" aria-hidden="true">
            <svg width="22" height="22" viewBox="0 0 64 64" fill="none">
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
          <div className="rail-brand-text">
            <span className="rail-wordmark">Echoform</span>
            <span
              className={`rail-kicker ${
                isCaptureMode ? 'is-capture' : 'is-workforce'
              }`}
            >
              {isCaptureMode ? 'CAPTURE APP' : 'WORKFORCE APP'}
            </span>
          </div>
        </div>

        {/* Dual-App Mode Switcher */}
        <div
          className="app-mode-switcher"
          role="tablist"
          aria-label="Echoform application switcher"
        >
          <button
            id="switch-app-capture"
            type="button"
            role="tab"
            aria-selected={isCaptureMode}
            className={`app-mode-segment ${isCaptureMode ? 'is-active' : ''}`}
            onClick={() => onSwitchAppMode('capture')}
            title="Echoform Capture — Read-only workflow recorder with zero execution rights"
          >
            <span className="app-mode-dot is-signal" aria-hidden="true" />
            <span>Capture</span>
          </button>
          <button
            id="switch-app-workforce"
            type="button"
            role="tab"
            aria-selected={!isCaptureMode}
            className={`app-mode-segment ${!isCaptureMode ? 'is-active' : ''}`}
            onClick={() => onSwitchAppMode('workforce')}
            title="Echoform Workforce — Enterprise AI agent forge, approvals, live systems & admin"
          >
            <span>Workforce</span>
            {pendingApprovalCount > 0 && isCaptureMode && (
              <span
                className="app-mode-alert-pip"
                aria-label={`${pendingApprovalCount} pending approvals`}
              >
                {pendingApprovalCount}
              </span>
            )}
          </button>
        </div>

        {/* Scrollable Navigation Region */}
        <div className="rail-nav-scroll">
          {isCaptureMode ? (
            <>
              <div className="rail-cta-wrap">
                <button
                  id="rail-new-recording-btn"
                  type="button"
                  className="btn btn-signal rail-record-btn"
                  onClick={onNewCapture}
                >
                  <Plus size={15} strokeWidth={2.4} />
                  <span>New Recording</span>
                </button>
              </div>

              <div className="rail-group-label">Capture Workspace</div>
              <nav className="rail-nav" aria-label="Echoform Capture sections">
                <button
                  id="nav-capture"
                  type="button"
                  className={`rail-nav-btn ${
                    activeNav === 'capture' ? 'is-active' : ''
                  }`}
                  onClick={() => onSelectNav('capture')}
                >
                  <span className="rail-nav-left">
                    <Radio size={15} strokeWidth={1.9} />
                    <span>Capture Studio</span>
                  </span>
                </button>

                <button
                  id="nav-sessions"
                  type="button"
                  className={`rail-nav-btn ${
                    activeNav === 'sessions' ? 'is-active' : ''
                  }`}
                  onClick={() => onSelectNav('sessions')}
                >
                  <span className="rail-nav-left">
                    <FolderKanban size={15} strokeWidth={1.9} />
                    <span>My Recordings</span>
                  </span>
                  <span className="rail-count">{sessionCount}</span>
                </button>

                <button
                  id="nav-capture-settings"
                  type="button"
                  className={`rail-nav-btn ${
                    activeNav === 'capture_settings' ? 'is-active' : ''
                  }`}
                  onClick={() => onSelectNav('capture_settings')}
                >
                  <span className="rail-nav-left">
                    <SlidersHorizontal size={15} strokeWidth={1.9} />
                    <span>Capture Settings</span>
                  </span>
                </button>
              </nav>

              <div
                className="rail-security-note"
                title="Echoform Capture operates strictly in read-only workstation recording mode with zero production execution secrets."
              >
                <Lock size={13} strokeWidth={2} />
                <span>Capture Only · Zero Production Credentials</span>
              </div>
            </>
          ) : (
            <>
              <div className="rail-group-label">Operations</div>
              <nav className="rail-nav" aria-label="Echoform Workforce operations">
                <button
                  id="nav-intake"
                  type="button"
                  className={`rail-nav-btn ${
                    activeNav === 'intake' ? 'is-active' : ''
                  }`}
                  onClick={() => onSelectNav('intake')}
                >
                  <span className="rail-nav-left">
                    <Inbox size={15} strokeWidth={1.9} />
                    <span>Handoff Intake</span>
                  </span>
                  <span className="rail-count">{handedOffCount}</span>
                </button>

                <button
                  id="nav-agents"
                  type="button"
                  className={`rail-nav-btn ${
                    activeNav === 'agents' ? 'is-active' : ''
                  }`}
                  onClick={() => onSelectNav('agents')}
                >
                  <span className="rail-nav-left">
                    <Bot size={15} strokeWidth={1.9} />
                    <span>AI Agents</span>
                  </span>
                  <span className="rail-count">{agentCount}</span>
                </button>

                <button
                  id="nav-approvals"
                  type="button"
                  className={`rail-nav-btn ${
                    activeNav === 'approvals' ? 'is-active' : ''
                  }`}
                  onClick={() => onSelectNav('approvals')}
                >
                  <span className="rail-nav-left">
                    <UserCheck size={15} strokeWidth={1.9} />
                    <span>Approval Queue</span>
                  </span>
                  <span
                    className={
                      pendingApprovalCount > 0
                        ? 'rail-badge-amber'
                        : 'rail-count'
                    }
                  >
                    {pendingApprovalCount}
                  </span>
                </button>

                <button
                  id="nav-live-systems"
                  type="button"
                  className={`rail-nav-btn ${
                    activeNav === 'live_systems' ? 'is-active' : ''
                  }`}
                  onClick={() => onSelectNav('live_systems')}
                >
                  <span className="rail-nav-left">
                    <Activity size={15} strokeWidth={1.9} />
                    <span>Live Bank Systems</span>
                  </span>
                </button>
              </nav>

              <div className="rail-group-label">Admin Portal</div>
              <nav className="rail-nav" aria-label="Echoform Workforce administration">
                <button
                  id="nav-connectors"
                  type="button"
                  className={`rail-nav-btn ${
                    activeNav === 'connectors' ? 'is-active' : ''
                  }`}
                  onClick={() => onSelectNav('connectors')}
                >
                  <span className="rail-nav-left">
                    <Plug size={15} strokeWidth={1.9} />
                    <span>Connectors Hub</span>
                  </span>
                  <span className="rail-count">{connectorCount}</span>
                </button>

                <button
                  id="nav-governance"
                  type="button"
                  className={`rail-nav-btn ${
                    activeNav === 'governance' ? 'is-active' : ''
                  }`}
                  onClick={() => onSelectNav('governance')}
                >
                  <span className="rail-nav-left">
                    <ShieldCheck size={15} strokeWidth={1.9} />
                    <span>Security &amp; Policy</span>
                  </span>
                </button>

                <button
                  id="nav-audit"
                  type="button"
                  className={`rail-nav-btn ${
                    activeNav === 'audit' ? 'is-active' : ''
                  }`}
                  onClick={() => onSelectNav('audit')}
                >
                  <span className="rail-nav-left">
                    <FileText size={15} strokeWidth={1.9} />
                    <span>Audit Trail</span>
                  </span>
                </button>

                <button
                  id="nav-workforce-settings"
                  type="button"
                  className={`rail-nav-btn ${
                    activeNav === 'workforce_settings' ? 'is-active' : ''
                  }`}
                  onClick={() => onSelectNav('workforce_settings')}
                >
                  <span className="rail-nav-left">
                    <SlidersHorizontal size={15} strokeWidth={1.9} />
                    <span>AI Engine Settings</span>
                  </span>
                </button>
              </nav>
            </>
          )}
        </div>

        {/* Footer: Active Operator / Four-Eyes Role Switcher + Runtime Status */}
        <div className="rail-footer">
          <div className="rail-operator-card">
            <div className="rail-operator-top">
              <span
                className={`rail-operator-avatar role-${activeOperator.role}`}
                aria-hidden="true"
              >
                {getInitials(activeOperator.name)}
              </span>
              <div className="rail-operator-meta">
                <div className="rail-operator-name-row">
                  <span className="rail-operator-name">
                    {activeOperator.name}
                  </span>
                  <span
                    className={`rail-role-pill role-${activeOperator.role}`}
                  >
                    {formatRoleLabel(activeOperator.role)}
                  </span>
                </div>
                <span className="rail-operator-title" title={activeOperator.title}>
                  {activeOperator.title}
                </span>
              </div>
            </div>

            {showOperatorSwitcher && operators.length > 0 ? (
              <label className="rail-operator-select-wrap" htmlFor="operator-role-select">
                <span className="sr-only">Switch active operator role</span>
                <select
                  id="operator-role-select"
                  className="rail-operator-select"
                  value={activeOperator.id}
                  onChange={(e) => {
                    const next = operators.find((op) => op.id === e.target.value);
                    if (next) {
                      onSelectOperator(next);
                    }
                  }}
                >
                  {operators.map((op) => (
                    <option key={op.id} value={op.id}>
                      {op.name} · {formatRoleLabel(op.role)}
                    </option>
                  ))}
                </select>
              </label>
            ) : (
              onSignOut && (
                <button
                  id="btn-rail-sign-out"
                  type="button"
                  className="btn btn-sm btn-ghost"
                  style={{ width: '100%', justifyContent: 'center', marginTop: 6 }}
                  onClick={onSignOut}
                >
                  <LogOut size={12} />
                  Sign Out
                </button>
              )
            )}
          </div>

          <div className="rail-status-card">
            <div className="rail-status-row">
              <span className="rail-status-key">
                {isDesktopApp ? (
                  <Monitor size={12} strokeWidth={1.9} />
                ) : (
                  <Globe size={12} strokeWidth={1.9} />
                )}
                {isDesktopApp ? 'Desktop' : 'Web Studio'}
              </span>
              <span className="rail-status-val">
                <span className="rail-status-led" aria-hidden="true" />
                {formatProviderLabel(activeProvider)}
              </span>
            </div>
            <div
              className="rail-status-row rail-status-security"
              title="Secrets encrypted at rest with AES-256-GCM and authenticated via cryptographically signed HttpOnly sessions."
            >
              <span className="rail-status-key">
                <Lock size={11} strokeWidth={2} />
                AES-256-GCM · Signed Session
              </span>
            </div>
          </div>
        </div>
      </aside>

      {/* Responsive Mobile Bottom Bar */}
      <nav
        className={`mobile-bottom-nav ${
          isCaptureMode ? 'is-capture' : 'is-workforce'
        }`}
        aria-label="Mobile Echoform navigation"
      >
        {isCaptureMode ? (
          <>
            <button
              id="mobile-nav-capture"
              type="button"
              className={`mobile-nav-btn ${
                activeNav === 'capture' ? 'is-active' : ''
              }`}
              onClick={() => onSelectNav('capture')}
            >
              <Radio size={17} strokeWidth={1.9} />
              <span>Capture</span>
            </button>

            <button
              id="mobile-nav-sessions"
              type="button"
              className={`mobile-nav-btn ${
                activeNav === 'sessions' ? 'is-active' : ''
              }`}
              onClick={() => onSelectNav('sessions')}
            >
              <FolderKanban size={17} strokeWidth={1.9} />
              <span>Recordings ({sessionCount})</span>
            </button>

            <button
              id="mobile-nav-capture-settings"
              type="button"
              className={`mobile-nav-btn ${
                activeNav === 'capture_settings' ? 'is-active' : ''
              }`}
              onClick={() => onSelectNav('capture_settings')}
            >
              <SlidersHorizontal size={17} strokeWidth={1.9} />
              <span>Settings</span>
            </button>

            <button
              id="mobile-switch-workforce"
              type="button"
              className="mobile-nav-btn is-app-switch"
              onClick={() => onSwitchAppMode('workforce')}
            >
              <Bot size={17} strokeWidth={1.9} />
              <span>
                Workforce{pendingApprovalCount > 0 ? ` (${pendingApprovalCount})` : ''}
              </span>
            </button>
          </>
        ) : (
          <>
            <button
              id="mobile-nav-intake"
              type="button"
              className={`mobile-nav-btn ${
                activeNav === 'intake' ? 'is-active' : ''
              }`}
              onClick={() => onSelectNav('intake')}
            >
              <Inbox size={17} strokeWidth={1.9} />
              <span>Intake</span>
            </button>

            <button
              id="mobile-nav-agents"
              type="button"
              className={`mobile-nav-btn ${
                activeNav === 'agents' ? 'is-active' : ''
              }`}
              onClick={() => onSelectNav('agents')}
            >
              <Bot size={17} strokeWidth={1.9} />
              <span>Agents</span>
            </button>

            <button
              id="mobile-nav-approvals"
              type="button"
              className={`mobile-nav-btn ${
                activeNav === 'approvals' ? 'is-active' : ''
              }`}
              onClick={() => onSelectNav('approvals')}
            >
              <UserCheck size={17} strokeWidth={1.9} />
              <span>
                Approvals{pendingApprovalCount > 0 ? ` (${pendingApprovalCount})` : ''}
              </span>
            </button>

            <button
              id="mobile-nav-live-systems"
              type="button"
              className={`mobile-nav-btn ${
                activeNav === 'live_systems' ? 'is-active' : ''
              }`}
              onClick={() => onSelectNav('live_systems')}
            >
              <Activity size={17} strokeWidth={1.9} />
              <span>Systems</span>
            </button>

            <button
              id="mobile-nav-connectors"
              type="button"
              className={`mobile-nav-btn ${
                activeNav === 'connectors' ||
                activeNav === 'governance' ||
                activeNav === 'audit' ||
                activeNav === 'workforce_settings'
                  ? 'is-active'
                  : ''
              }`}
              onClick={() => onSelectNav('connectors')}
            >
              <Plug size={17} strokeWidth={1.9} />
              <span>Admin</span>
            </button>

            <button
              id="mobile-switch-capture"
              type="button"
              className="mobile-nav-btn is-app-switch"
              onClick={() => onSwitchAppMode('capture')}
            >
              <Radio size={17} strokeWidth={1.9} />
              <span>Capture</span>
            </button>
          </>
        )}
      </nav>
    </>
  );
}
