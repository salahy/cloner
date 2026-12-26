import { useState } from 'react';
import {
  Activity,
  CheckCircle2,
  Copy,
  ExternalLink,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  UserCheck,
  Users,
  XCircle,
} from 'lucide-react';
import type { ActiveOperator, PendingApprovalItem } from '@cloner/shared';
import { api, isDemoAuthMode } from '../api/client';
import '../styles/forge.css';
import '../styles/enterprise.css';

export interface ApprovalQueueViewProps {
  pendingApprovals: PendingApprovalItem[];
  loading: boolean;
  activeOperator: ActiveOperator;
  fourEyesEnforced: boolean;
  onSwitchToChecker?: () => void;
  onDecisionCompleted: () => Promise<void> | void;
  onRefresh: () => Promise<void> | void;
  onOpenAgent: (agentId: string) => void;
  onOpenLiveSystems: () => void;
  onToast: (message: string, isError?: boolean) => void;
}

export function ApprovalQueueView({
  pendingApprovals,
  loading,
  activeOperator,
  fourEyesEnforced,
  onSwitchToChecker,
  onDecisionCompleted,
  onRefresh,
  onOpenAgent,
  onOpenLiveSystems,
  onToast,
}: ApprovalQueueViewProps) {
  const [notesByRunId, setNotesByRunId] = useState<Record<string, string>>({});
  const [decidingRunId, setDecidingRunId] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const isMakerOrAuditor =
    activeOperator.role === 'maker' || activeOperator.role === 'auditor';
  const showFourEyesBanner = fourEyesEnforced && isMakerOrAuditor;

  async function handleRefreshClick() {
    setRefreshing(true);
    try {
      await onRefresh();
    } finally {
      setRefreshing(false);
    }
  }

  async function handleCopyArtifact(content: string, label: string) {
    try {
      await navigator.clipboard.writeText(content);
      onToast(`Copied ${label} to clipboard.`);
    } catch {
      onToast('Clipboard access failed.', true);
    }
  }

  async function handleDecide(item: PendingApprovalItem, approved: boolean) {
    setDecidingRunId(item.runId);
    try {
      const note = notesByRunId[item.runId]?.trim() || undefined;
      const updatedRun = await api.decideApproval(
        item.agentId,
        item.runId,
        isDemoAuthMode()
          ? {
              approved,
              note,
              approverRole: activeOperator.role,
              approverName: activeOperator.name,
            }
          : { approved, note }
      );

      setNotesByRunId((prev) => {
        const next = { ...prev };
        delete next[item.runId];
        return next;
      });

      await onDecisionCompleted();

      if (approved) {
        if (updatedRun.status === 'awaiting_approval') {
          onToast(
            `Countersigned by ${activeOperator.name}! Advanced to the next Maker-Checker gate.`
          );
        } else if (item.mode === 'live') {
          onToast(
            `Approved & Released by ${activeOperator.name}! Live connected bank systems have been updated.`
          );
        } else {
          onToast(
            `Approved by ${activeOperator.name}! Dry-run execution completed.`
          );
        }
      } else {
        onToast(
          `Rejected by ${activeOperator.name} — agent execution halted safely.`
        );
      }
    } catch (err) {
      onToast(
        err instanceof Error
          ? err.message
          : 'Failed to submit Maker-Checker decision',
        true
      );
    } finally {
      setDecidingRunId(null);
    }
  }

  return (
    <div className="forge-stage">
      <div className="stage-intro">
        <div className="stage-intro-copy">
          <span className="stage-eyebrow">
            Echoform Workforce · Dual Control
          </span>
          <h1 className="stage-heading">Central Maker-Checker Approval Queue</h1>
          <p className="stage-description">
            Review paused high-risk agent actions — CoreBank Nostro holds, wire
            escalations, and regulated disbursements — before live dispatch to
            enterprise systems.
          </p>
        </div>

        <div className="stage-actions">
          <span className="tag tag-slate">
            <Users size={12} />
            {activeOperator.name} · {activeOperator.role.toUpperCase()}
          </span>
          <button
            id="btn-approvals-open-live-systems"
            type="button"
            className="btn btn-sm"
            onClick={onOpenLiveSystems}
          >
            <Activity size={14} />
            Live Bank Systems
          </button>
          <button
            id="btn-refresh-approvals"
            type="button"
            className="btn btn-sm"
            disabled={refreshing}
            onClick={() => void handleRefreshClick()}
          >
            <RefreshCw size={14} className={refreshing ? 'spinner' : ''} />
            Refresh Queue
          </button>
        </div>
      </div>

      {/* Four-Eyes Separation of Duties Banner */}
      {showFourEyesBanner && (
        <div
          className="ent-banner is-amber"
          role="alert"
          aria-label="Four-Eyes Separation of Duties active"
        >
          <div className="ent-banner-copy">
            <ShieldAlert
              size={20}
              color="var(--accent-amber)"
              style={{ flexShrink: 0, marginTop: 1 }}
            />
            <div>
              <div className="ent-banner-title">
                Four-Eyes Separation of Duties Enforced — Current Role:{' '}
                {activeOperator.name} ({activeOperator.role.toUpperCase()})
              </div>
              <div className="ent-banner-desc">
                {activeOperator.role === 'maker'
                  ? 'Makers who initiate workflows cannot self-approve high-risk CoreBank holds or escalation dispatches. Switch to an authorized Checker (or Admin) to countersign pending releases.'
                  : 'Auditors hold read-only oversight privileges and cannot release operational checkpoints. Switch to a VP Checker to approve or reject pending runs.'}
              </div>
            </div>
          </div>

          {onSwitchToChecker && (
            <button
              id="btn-switch-to-checker-queue"
              type="button"
              className="btn btn-primary"
              onClick={onSwitchToChecker}
            >
              <UserCheck size={15} />
              Switch to VP Checker (Demo)
            </button>
          )}
        </div>
      )}

      {!showFourEyesBanner && pendingApprovals.length > 0 && (
        <div className="ent-banner is-ready">
          <div className="ent-banner-copy">
            <ShieldCheck
              size={18}
              color="var(--accent-ready)"
              style={{ flexShrink: 0, marginTop: 1 }}
            />
            <div>
              <div className="ent-banner-title">
                Authorized Dual-Control Approver Active: {activeOperator.name} (
                {activeOperator.title})
              </div>
              <div className="ent-banner-desc">
                Approvals recorded under your identity are cryptographically
                signed into the SHA-256 immutable audit ledger and immediately
                release live downstream actions.
              </div>
            </div>
          </div>
          <span className="tag tag-ready">
            {pendingApprovals.length} pending sign-off
            {pendingApprovals.length === 1 ? '' : 's'}
          </span>
        </div>
      )}

      {/* Queue Cards */}
      {loading ? (
        <div className="panel">
          <div className="empty-state">
            <span className="spinner" />
            <h3>Loading Maker-Checker approval queue…</h3>
          </div>
        </div>
      ) : pendingApprovals.length === 0 ? (
        <div className="panel">
          <div className="empty-state">
            <ShieldCheck size={30} color="var(--accent-ready)" />
            <h3>No pending approvals in queue</h3>
            <p>
              All high-risk agent checkpoints have been decided. Run an agent in
              Live Mode from the Live Bank Systems Monitor or Agent Console to
              test Four-Eyes Maker-Checker sign-off.
            </p>
            <div className="stage-actions">
              <button
                type="button"
                className="btn btn-primary"
                onClick={onOpenLiveSystems}
              >
                <Activity size={14} />
                Open Live Bank Systems Monitor
              </button>
            </div>
          </div>
        </div>
      ) : (
        <div className="approval-queue-list">
          {pendingApprovals.map((item) => {
            const isDeciding = decidingRunId === item.runId;
            const sameOperatorViolation =
              fourEyesEnforced &&
              (isMakerOrAuditor || item.initiatedBy === activeOperator.name);

            return (
              <article
                key={`${item.runId}-${item.stepId}`}
                className="approval-card"
              >
                <div className="approval-card-header">
                  <div>
                    <div className="approval-card-title">
                      <ShieldAlert size={18} color="var(--accent-amber)" />
                      <span>
                        Step {item.stepOrder}: {item.stepTitle}
                      </span>
                      <span
                        className={`tag ${
                          item.mode === 'live' ? 'tag-signal' : 'tag-slate'
                        }`}
                      >
                        {item.mode === 'live' ? 'LIVE EXECUTION' : 'DRY-RUN'}
                      </span>
                    </div>
                    <div
                      className="approval-meta-bar"
                      style={{ marginTop: 6 }}
                    >
                      <strong>{item.agentName}</strong>
                      <span className="dossier-codename">
                        {item.agentCodename}
                      </span>
                      <span>·</span>
                      <span>
                        Initiated by <strong>{item.initiatedBy}</strong> (
                        {item.initiatedRole})
                      </span>
                      <span>·</span>
                      <span className="mono">
                        {new Date(item.startedAt).toLocaleTimeString()}
                      </span>
                    </div>
                  </div>

                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => onOpenAgent(item.agentId)}
                  >
                    <ExternalLink size={13} />
                    Inspect Agent
                  </button>
                </div>

                <div className="approval-card-body">
                  <div className="approval-meta-bar">
                    <span className="tag mono">
                      Capability: {item.capability}
                    </span>
                    {item.connectorName && (
                      <span className="tag tag-slate">
                        Connector: {item.connectorName}
                      </span>
                    )}
                    <span className="tag mono">Run #{item.runId.slice(0, 8)}</span>
                  </div>

                  {item.policyTriggered && (
                    <div className="approval-policy-strip">
                      <ShieldAlert size={14} />
                      <span>Policy Triggered: {item.policyTriggered}</span>
                    </div>
                  )}

                  <div className="approval-prompt-box">
                    {item.approvalPrompt}
                  </div>

                  {/* Expandable Preview Artifacts */}
                  {item.artifacts.length > 0 && (
                    <div
                      style={{
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 10,
                      }}
                    >
                      {item.artifacts.map((art, idx) => (
                        <details key={idx} open={idx === 0}>
                          <summary
                            style={{
                              cursor: 'pointer',
                              fontSize: 'var(--text-xs)',
                              fontWeight: 700,
                              color: 'var(--ink-primary)',
                              marginBottom: 6,
                            }}
                          >
                            Preview Artifact: {art.label} ({art.type})
                          </summary>
                          <div className="artifact-card">
                            <div className="artifact-card-head">
                              <span>
                                {art.label}{' '}
                                <span
                                  className="mono"
                                  style={{ fontWeight: 400, opacity: 0.75 }}
                                >
                                  ({art.type})
                                </span>
                              </span>
                              <button
                                type="button"
                                className="btn btn-sm btn-ghost"
                                onClick={() =>
                                  void handleCopyArtifact(art.content, art.label)
                                }
                              >
                                <Copy size={12} />
                                Copy
                              </button>
                            </div>
                            <pre className="artifact-card-body">
                              {art.content}
                            </pre>
                          </div>
                        </details>
                      ))}
                    </div>
                  )}

                  <label className="field">
                    <span className="field-label">
                      Officer Audit Note (recorded in SHA-256 audit trail)
                    </span>
                    <textarea
                      id={`approval-note-${item.runId}`}
                      className="textarea"
                      rows={2}
                      placeholder="e.g., Verified Nostro variance -$42,500 against SWIFT MT103 and sanctions clearance — authorized for CoreBank hold & escalation dispatch."
                      value={notesByRunId[item.runId] ?? ''}
                      onChange={(e) =>
                        setNotesByRunId((prev) => ({
                          ...prev,
                          [item.runId]: e.target.value,
                        }))
                      }
                      disabled={isDeciding}
                    />
                  </label>
                </div>

                <div className="approval-card-footer">
                  <div
                    style={{
                      fontSize: 'var(--text-xs)',
                      color: sameOperatorViolation
                        ? 'var(--accent-amber)'
                        : 'var(--ink-secondary)',
                      fontWeight: sameOperatorViolation ? 600 : 400,
                    }}
                  >
                    {sameOperatorViolation
                      ? `Four-Eyes policy blocks ${activeOperator.name} (${activeOperator.role}) from self-approving.`
                      : `Signing as ${activeOperator.name} (${activeOperator.role.toUpperCase()}).`}
                  </div>

                  <div className="stage-actions">
                    {sameOperatorViolation && onSwitchToChecker && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={onSwitchToChecker}
                      >
                        <UserCheck size={13} />
                        Switch to VP Checker
                      </button>
                    )}
                    <button
                      id={`btn-reject-run-${item.runId}`}
                      type="button"
                      className="btn btn-signal"
                      disabled={isDeciding}
                      onClick={() => void handleDecide(item, false)}
                    >
                      <XCircle size={15} />
                      Reject & Halt
                    </button>
                    <button
                      id={`btn-approve-run-${item.runId}`}
                      type="button"
                      className="btn btn-ready"
                      disabled={isDeciding}
                      onClick={() => void handleDecide(item, true)}
                    >
                      {isDeciding ? (
                        <span className="spinner" />
                      ) : (
                        <CheckCircle2 size={15} />
                      )}
                      Approve & Release
                    </button>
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
