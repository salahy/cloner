import {
  Activity,
  ArrowRight,
  Bot,
  Inbox,
  Play,
  Plug,
  Radio,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import type {
  AgentSpec,
  EnterpriseConnector,
  PendingApprovalItem,
  RecordingSessionSummary,
} from '@cloner/shared';
import type { DossierTab } from './AgentForgeView';
import '../styles/forge.css';
import '../styles/enterprise.css';

export interface WorkforceIntakeViewProps {
  isDemoMode: boolean;
  loadingLists: boolean;
  launchingScenario: boolean;
  forgingSessionId: string | null;
  sessions: RecordingSessionSummary[];
  intakeQueueSessions: RecordingSessionSummary[];
  handedOffCount: number;
  agents: AgentSpec[];
  pendingApprovals: PendingApprovalItem[];
  connectors: EnterpriseConnector[];
  onOpenCreatorModal: () => void;
  onOpenCapture: () => void;
  onOpenLiveSystems: () => void;
  onQuickLaunchMeridianScenario: () => void;
  onOpenSession: (sessionId: string) => void;
  onOpenAgentById: (agentId: string, tab: DossierTab) => void;
  onForgeFromIntake: (sessionId: string) => void;
  onHandoffAndForge: (sessionId: string) => void;
}

export function WorkforceIntakeView({
  isDemoMode,
  loadingLists,
  launchingScenario,
  forgingSessionId,
  sessions,
  intakeQueueSessions,
  handedOffCount,
  agents,
  pendingApprovals,
  connectors,
  onOpenCreatorModal,
  onOpenCapture,
  onOpenLiveSystems,
  onQuickLaunchMeridianScenario,
  onOpenSession,
  onOpenAgentById,
  onForgeFromIntake,
  onHandoffAndForge,
}: WorkforceIntakeViewProps) {
  return (
    <div className="forge-stage">
      <div className="stage-intro">
        <div className="stage-intro-copy">
          <span className="stage-eyebrow">
            Echoform Workforce · App 2 Enterprise Portal
          </span>
          <h1 className="stage-heading">Handoff Intake &amp; Agent Forge</h1>
          <p className="stage-description">
            Receive privacy-redacted workflow packages from Echoform Capture,
            forge governed AI agents bound to Vault-backed enterprise
            connectors, and run real multi-system operations.
          </p>
        </div>
        <div className="stage-actions">
          <button
            id="btn-intake-create-universal-agent"
            type="button"
            className="btn btn-sm btn-ready"
            onClick={onOpenCreatorModal}
          >
            <Sparkles size={14} />
            Create Any AI Agent Archetype (8 Types)
          </button>
          <button
            id="btn-intake-open-capture"
            type="button"
            className="btn btn-sm"
            onClick={onOpenCapture}
          >
            <Radio size={14} />
            Open Echoform Capture
          </button>
          <button
            id="btn-intake-open-live-systems"
            type="button"
            className="btn btn-sm btn-primary"
            onClick={onOpenLiveSystems}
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
            <span
              className="stage-eyebrow"
              style={{ color: 'var(--accent-signal)' }}
            >
              End-to-End Real Scenario · Meridian Bank Wire Operations
            </span>
            <h2 className="intake-hero-title">
              Cross-Border Wire Discrepancy (WR-88412) Live Demo
            </h2>
            <p className="intake-hero-desc">
              Launch the complete banking workflow across{' '}
              <strong>Enterprise Mail (SWIFT MT103)</strong>,{' '}
              <strong>CoreBank Nostro Ledger</strong> (-$42,500.00 variance),{' '}
              <strong>Treasury Excel Recon Workbook</strong>, and{' '}
              <strong>Compliance Case Portal</strong> with enforced Four-Eyes
              Maker-Checker dual control and SHA-256 audit trail.
            </p>
          </div>

          <div className="stage-actions">
            <button
              id="btn-quick-launch-meridian"
              type="button"
              className="btn btn-signal btn-lg"
              disabled={launchingScenario}
              onClick={onQuickLaunchMeridianScenario}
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
            {agents.filter((a) => a.environment === 'production').length} in
            Production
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
          <div className="ent-kpi-sub">Four-Eyes dual-control queue</div>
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
              Workflows captured and redacted by operations analysts, ready to
              synthesize into governed executable AI agents.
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
                    onClick={onQuickLaunchMeridianScenario}
                  >
                    <Play size={14} />
                    Quick-Launch Meridian Bank Scenario
                  </button>
                )}
                <button
                  type="button"
                  className="btn"
                  onClick={onOpenCapture}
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
                  Boolean(item.handedOffAt) || item.status === 'handed_off';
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
                        <span className="tag tag-slate">{item.platform}</span>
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
                            ✓ PII-Redacted Package Received · SHA-256 Verified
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
                        onClick={() => onOpenSession(item.id)}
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
                              onOpenAgentById(item.agentId!, 'overview')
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
                            onClick={() => onForgeFromIntake(item.id)}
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
                            onClick={() => onHandoffAndForge(item.id)}
                          >
                            {isForging ? (
                              <span className="spinner" />
                            ) : (
                              <Sparkles size={13} />
                            )}
                            Handoff &amp; Forge Agent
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
  );
}
