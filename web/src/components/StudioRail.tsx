import { useState } from 'react';
import type { ActiveOperator, AppMode, UserRole } from '@cloner/shared';
import {
  Activity,
  Bot,
  ChevronDown,
  ChevronRight,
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

const ADVANCED_NAV_SECTIONS = new Set<NavSection>([
  'approvals',
  'governance',
  'audit',
  'intake',
  'live_systems',
]);

function isCaptureNavSection(nav: NavSection): nav is CaptureNavSection {
  return nav === 'capture' || nav === 'sessions' || nav === 'capture_settings';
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
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const isSettingsActive =
    activeNav === 'capture_settings' || activeNav === 'workforce_settings';
  const isAdvancedActive = ADVANCED_NAV_SECTIONS.has(activeNav);

  const handleNavClick = (nav: NavSection) => {
    const targetMode: AppMode = isCaptureNavSection(nav) ? 'capture' : 'workforce';
    if (targetMode !== appMode) {
      onSwitchAppMode(targetMode);
    }
    onSelectNav(nav);
  };

  return (
    <>
      <aside className="studio-rail" aria-label="Echoform studio navigation">
        {/* Unified Brand Header */}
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
            <span className="rail-kicker">AUTOMATION STUDIO</span>
          </div>
        </div>

        {/* Primary CTA */}
        <div className="rail-cta-wrap">
          <button
            id="rail-new-recording-btn"
            type="button"
            className="btn btn-signal rail-record-btn"
            onClick={onNewCapture}
          >
            <Plus size={15} strokeWidth={2.4} />
            <span>New Automation</span>
          </button>
        </div>

        {/* Unified Scrollable Navigation */}
        <div className="rail-nav-scroll">
          <div className="rail-group-label">Workspace</div>
          <nav className="rail-nav" aria-label="Echoform primary navigation">
            <button
              id="nav-capture"
              type="button"
              className={`rail-nav-btn ${
                activeNav === 'capture' ? 'is-active' : ''
              }`}
              onClick={() => handleNavClick('capture')}
            >
              <span className="rail-nav-left">
                <Radio size={15} strokeWidth={1.9} />
                <span>Create / Record</span>
              </span>
            </button>

            <button
              id="nav-agents"
              type="button"
              className={`rail-nav-btn ${
                activeNav === 'agents' ? 'is-active' : ''
              }`}
              onClick={() => handleNavClick('agents')}
            >
              <span className="rail-nav-left">
                <Bot size={15} strokeWidth={1.9} />
                <span>My Automations</span>
              </span>
              <span className="rail-count">{agentCount}</span>
            </button>

            <button
              id="nav-sessions"
              type="button"
              className={`rail-nav-btn ${
                activeNav === 'sessions' ? 'is-active' : ''
              }`}
              onClick={() => handleNavClick('sessions')}
            >
              <span className="rail-nav-left">
                <FolderKanban size={15} strokeWidth={1.9} />
                <span>Recordings</span>
              </span>
              <span className="rail-count">{sessionCount}</span>
            </button>

            <button
              id="nav-connectors"
              type="button"
              className={`rail-nav-btn ${
                activeNav === 'connectors' ? 'is-active' : ''
              }`}
              onClick={() => handleNavClick('connectors')}
            >
              <span className="rail-nav-left">
                <Plug size={15} strokeWidth={1.9} />
                <span>API Connectors</span>
              </span>
              <span className="rail-count">{connectorCount}</span>
            </button>

            <button
              id="nav-settings"
              type="button"
              className={`rail-nav-btn ${isSettingsActive ? 'is-active' : ''}`}
              onClick={() =>
                handleNavClick(
                  appMode === 'capture' ? 'capture_settings' : 'workforce_settings'
                )
              }
            >
              <span className="rail-nav-left">
                <SlidersHorizontal size={15} strokeWidth={1.9} />
                <span>Settings</span>
              </span>
            </button>
          </nav>

          {/* Collapsible Enterprise & Governance Accordion (collapsed by default) */}
          <div className="rail-advanced-section">
            <button
              id="rail-advanced-toggle"
              type="button"
              className={`rail-advanced-toggle ${
                isAdvancedActive && !advancedOpen ? 'has-active-child' : ''
              }`}
              aria-expanded={advancedOpen}
              aria-controls="rail-advanced-menu"
              onClick={() => setAdvancedOpen((prev) => !prev)}
            >
              <span className="rail-advanced-toggle-left">
                {advancedOpen ? (
                  <ChevronDown size={13} strokeWidth={2.2} />
                ) : (
                  <ChevronRight size={13} strokeWidth={2.2} />
                )}
                <span>Enterprise &amp; Governance</span>
              </span>
              <span className="rail-advanced-toggle-right">
                {pendingApprovalCount > 0 && (
                  <span
                    className="rail-advanced-pip"
                    title={`${pendingApprovalCount} pending approval${pendingApprovalCount === 1 ? '' : 's'}`}
                    aria-label={`${pendingApprovalCount} pending approvals`}
                  >
                    {pendingApprovalCount}
                  </span>
                )}
              </span>
            </button>

            {advancedOpen && (
              <nav
                id="rail-advanced-menu"
                className="rail-nav rail-advanced-list"
                aria-label="Enterprise and governance sections"
              >
                <button
                  id="nav-approvals"
                  type="button"
                  className={`rail-nav-btn is-compact ${
                    activeNav === 'approvals' ? 'is-active' : ''
                  }`}
                  onClick={() => handleNavClick('approvals')}
                >
                  <span className="rail-nav-left">
                    <UserCheck size={14} strokeWidth={1.9} />
                    <span>Approvals</span>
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
                  id="nav-governance"
                  type="button"
                  className={`rail-nav-btn is-compact ${
                    activeNav === 'governance' ? 'is-active' : ''
                  }`}
                  onClick={() => handleNavClick('governance')}
                >
                  <span className="rail-nav-left">
                    <ShieldCheck size={14} strokeWidth={1.9} />
                    <span>Security &amp; Governance</span>
                  </span>
                </button>

                <button
                  id="nav-audit"
                  type="button"
                  className={`rail-nav-btn is-compact ${
                    activeNav === 'audit' ? 'is-active' : ''
                  }`}
                  onClick={() => handleNavClick('audit')}
                >
                  <span className="rail-nav-left">
                    <FileText size={14} strokeWidth={1.9} />
                    <span>Audit Trail</span>
                  </span>
                </button>

                <button
                  id="nav-intake"
                  type="button"
                  className={`rail-nav-btn is-compact ${
                    activeNav === 'intake' ? 'is-active' : ''
                  }`}
                  onClick={() => handleNavClick('intake')}
                >
                  <span className="rail-nav-left">
                    <Inbox size={14} strokeWidth={1.9} />
                    <span>Workforce Intake</span>
                  </span>
                  <span className="rail-count">{handedOffCount}</span>
                </button>

                <button
                  id="nav-live-systems"
                  type="button"
                  className={`rail-nav-btn is-compact ${
                    activeNav === 'live_systems' ? 'is-active' : ''
                  }`}
                  onClick={() => handleNavClick('live_systems')}
                >
                  <span className="rail-nav-left">
                    <Activity size={14} strokeWidth={1.9} />
                    <span>Bank Sandbox Demo</span>
                  </span>
                </button>
              </nav>
            )}
          </div>
        </div>

        {/* Footer: Active Operator / Demo Role Switcher + Runtime Status */}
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
              <label
                className="rail-operator-select-wrap"
                htmlFor="operator-role-select"
              >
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

      {/* Unified Responsive Mobile Bottom Bar */}
      <nav
        className="mobile-bottom-nav is-unified"
        aria-label="Mobile Echoform navigation"
      >
        <button
          id="mobile-nav-capture"
          type="button"
          className={`mobile-nav-btn ${
            activeNav === 'capture' ? 'is-active' : ''
          }`}
          onClick={() => handleNavClick('capture')}
        >
          <Radio size={17} strokeWidth={1.9} />
          <span>Create</span>
        </button>

        <button
          id="mobile-nav-agents"
          type="button"
          className={`mobile-nav-btn ${
            activeNav === 'agents' ? 'is-active' : ''
          }`}
          onClick={() => handleNavClick('agents')}
        >
          <Bot size={17} strokeWidth={1.9} />
          <span>Automations</span>
        </button>

        <button
          id="mobile-nav-sessions"
          type="button"
          className={`mobile-nav-btn ${
            activeNav === 'sessions' ? 'is-active' : ''
          }`}
          onClick={() => handleNavClick('sessions')}
        >
          <FolderKanban size={17} strokeWidth={1.9} />
          <span>Recordings</span>
        </button>

        <button
          id="mobile-nav-connectors"
          type="button"
          className={`mobile-nav-btn ${
            activeNav === 'connectors' ? 'is-active' : ''
          }`}
          onClick={() => handleNavClick('connectors')}
        >
          <Plug size={17} strokeWidth={1.9} />
          <span>APIs</span>
        </button>

        <button
          id="mobile-nav-settings"
          type="button"
          className={`mobile-nav-btn ${isSettingsActive ? 'is-active' : ''}`}
          onClick={() =>
            handleNavClick(
              appMode === 'capture' ? 'capture_settings' : 'workforce_settings'
            )
          }
        >
          <SlidersHorizontal size={17} strokeWidth={1.9} />
          <span>Settings</span>
        </button>
      </nav>
    </>
  );
}
