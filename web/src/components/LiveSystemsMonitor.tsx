import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Building2,
  CheckCircle2,
  ExternalLink,
  FileSpreadsheet,
  Inbox,
  Mail,
  Play,
  RefreshCw,
  RotateCcw,
  Send,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import type { AgentRun, AgentSpec, LiveSandboxState } from '@cloner/shared';
import { api } from '../api/client';
import '../styles/forge.css';
import '../styles/enterprise.css';

export interface LiveSystemsMonitorProps {
  agents: AgentSpec[];
  pendingApprovalCount: number;
  onOpenAgentConsole: (agent: AgentSpec) => void;
  onOpenApprovals: () => void;
  onOpenIntake: () => void;
  onLaunchRealScenario: () => Promise<AgentSpec | null>;
  onStateMutated?: () => Promise<void> | void;
  onToast: (message: string, isError?: boolean) => void;
}

function formatUsd(amount: number): string {
  const abs = Math.abs(amount).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return amount < 0 ? `-$${abs}` : `$${abs}`;
}

function buildWireScenarioInputs(agent: AgentSpec): Record<string, unknown> {
  const inputs: Record<string, unknown> = {};
  for (const field of agent.inputs) {
    const keyLower = field.name.toLowerCase();
    if (keyLower.includes('wire') && keyLower.includes('ref')) {
      inputs[field.name] = 'WR-88412';
    } else if (field.type === 'boolean') {
      inputs[field.name] =
        field.exampleValue?.toLowerCase() === 'true' ||
        field.exampleValue === '1';
    } else if (field.type === 'number') {
      const parsed = Number(field.exampleValue);
      inputs[field.name] = Number.isFinite(parsed) ? parsed : 42500;
    } else {
      inputs[field.name] = field.exampleValue || 'WR-88412';
    }
  }
  if (!('wireRef' in inputs) && !('wire_ref' in inputs)) {
    inputs.wireRef = 'WR-88412';
  }
  return inputs;
}

export function LiveSystemsMonitor({
  agents,
  pendingApprovalCount,
  onOpenAgentConsole,
  onOpenApprovals,
  onOpenIntake,
  onLaunchRealScenario,
  onStateMutated,
  onToast,
}: LiveSystemsMonitorProps) {
  const [sandboxState, setSandboxState] = useState<LiveSandboxState | null>(
    null
  );
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [runningScenario, setRunningScenario] = useState(false);
  const [lastLiveRun, setLastLiveRun] = useState<AgentRun | null>(null);

  const [mailTab, setMailTab] = useState<'inbox' | 'sent'>('inbox');
  const [expandedMailId, setExpandedMailId] = useState<string | null>(null);

  const wireAgent = useMemo(() => {
    return (
      agents.find((a) =>
        /wire|nostro|settlement|meridian|swift|treasury/i.test(
          `${a.name} ${a.codename} ${a.tagline} ${a.description}`
        )
      ) ??
      agents[0] ??
      null
    );
  }, [agents]);

  const loadSandboxState = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      else setRefreshing(true);
      try {
        const state = await api.getLiveSandboxState();
        setSandboxState(state);
        if (state.mails.some((m) => m.folder === 'sent')) {
          setExpandedMailId((prev) => prev ?? state.mails[0]?.id ?? null);
        }
      } catch (err) {
        onToast(
          err instanceof Error
            ? err.message
            : 'Failed to load live bank systems state',
          true
        );
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [onToast]
  );

  useEffect(() => {
    let cancelled = false;
    async function init() {
      try {
        const state = await api.getLiveSandboxState();
        if (cancelled) return;
        setSandboxState(state);
        if (state.mails.some((m) => m.folder === 'sent')) {
          setExpandedMailId((prev) => prev ?? state.mails[0]?.id ?? null);
        }
      } catch (err) {
        if (!cancelled) {
          onToast(
            err instanceof Error
              ? err.message
              : 'Failed to load live bank systems state',
            true
          );
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    void init();
    return () => {
      cancelled = true;
    };
  }, [onToast]);

  async function handleRunLiveWireScenario() {
    setRunningScenario(true);
    try {
      let targetAgent: AgentSpec | null = wireAgent;
      if (!targetAgent) {
        targetAgent = await onLaunchRealScenario();
      }
      if (!targetAgent) {
        onToast(
          'No Wire Ops agent available yet. Forge one from Handoff Intake first.',
          true
        );
        return;
      }

      const run = await api.runAgent(targetAgent.id, {
        mode: 'live',
        inputs: buildWireScenarioInputs(targetAgent),
      });
      setLastLiveRun(run);
      await loadSandboxState(true);
      await onStateMutated?.();

      if (run.status === 'awaiting_approval') {
        onToast(
          `Live Wire Ops run started (${targetAgent.name}) — Recon & Compliance Case written! Paused at Maker-Checker Gate for CoreBank Hold & Email Dispatch.`
        );
      } else if (run.status === 'completed') {
        onToast(
          `Live Wire Ops scenario completed! Inspect CoreBank Hold, Recon Workbook, Compliance Case, and Sent Outbox below.`
        );
        setMailTab('sent');
      } else {
        onToast(`Live run finished with status: ${run.status}.`);
      }
    } catch (err) {
      onToast(
        err instanceof Error ? err.message : 'Failed to run live wire scenario',
        true
      );
    } finally {
      setRunningScenario(false);
    }
  }

  async function handleResetScenario() {
    setResetting(true);
    try {
      const resetState = await api.resetLiveSandbox();
      setSandboxState(resetState);
      setLastLiveRun(null);
      setMailTab('inbox');
      await onStateMutated?.();
      onToast('Meridian Bank scenario reset to initial unreconciled state.');
    } catch (err) {
      onToast(
        err instanceof Error ? err.message : 'Failed to reset bank scenario',
        true
      );
    } finally {
      setResetting(false);
    }
  }

  const inboxMails = useMemo(
    () => (sandboxState?.mails ?? []).filter((m) => m.folder === 'inbox'),
    [sandboxState]
  );

  const sentMails = useMemo(
    () => (sandboxState?.mails ?? []).filter((m) => m.folder === 'sent'),
    [sandboxState]
  );

  const visibleMails = mailTab === 'inbox' ? inboxMails : sentMails;

  const wireMetrics = useMemo(() => {
    const wires = sandboxState?.wires ?? [];
    const holdsPlaced = wires.filter((w) => w.status === 'HOLD_PLACED').length;
    const unreconciled = wires.filter(
      (w) => w.status === 'UNRECONCILED'
    ).length;
    return { holdsPlaced, unreconciled };
  }, [sandboxState]);

  return (
    <div className="forge-stage">
      {/* Dark Graphite Executive Scenario Banner */}
      <section
        className="live-scenario-bar"
        aria-label="Meridian Bank Real Scenario Control Bar"
      >
        <div className="live-scenario-copy">
          <span className="live-scenario-eyebrow">
            <span className="ent-led is-sandbox_live" />
            REAL SCENARIO · LIVE CONNECTED BANK SYSTEMS
          </span>
          <h1 className="live-scenario-title">
            Meridian Bank Cross-Border Wire Ops Monitor
          </h1>
          <p className="live-scenario-desc">
            Inspect real backend state across Enterprise Mail, CoreBank Nostro
            Ledger, Treasury Excel Reconciliation Workbook, and Compliance Case
            Portal. Watch <code>WR-88412</code> (-$42,500.00 variance) mutate
            live from <code>UNRECONCILED</code> → <code>HOLD_PLACED</code> as
            Echoform agents execute and VP Checkers countersign.
          </p>
        </div>

        <div className="live-scenario-actions">
          <button
            id="btn-run-live-wire-scenario"
            type="button"
            className="btn btn-signal"
            disabled={runningScenario}
            onClick={() => void handleRunLiveWireScenario()}
          >
            {runningScenario ? (
              <>
                <span className="spinner" />
                Executing Live…
              </>
            ) : (
              <>
                <Play size={14} />
                Run Live Wire Ops Scenario
              </>
            )}
          </button>

          <button
            id="btn-refresh-live-systems"
            type="button"
            className="btn-dark-ghost"
            disabled={refreshing}
            onClick={() => void loadSandboxState(true)}
          >
            <RefreshCw size={13} />
            Refresh Live State
          </button>

          <button
            id="btn-reset-live-systems"
            type="button"
            className="btn-dark-ghost"
            disabled={resetting}
            onClick={() => void handleResetScenario()}
          >
            <RotateCcw size={13} />
            Reset Bank Scenario
          </button>
        </div>
      </section>

      {/* Pending Approval Callout if Maker-Checker Gate is Waiting */}
      {(pendingApprovalCount > 0 ||
        lastLiveRun?.status === 'awaiting_approval') && (
        <div className="ent-banner is-amber" role="status">
          <div className="ent-banner-copy">
            <ShieldAlert
              size={20}
              color="var(--accent-amber)"
              style={{ flexShrink: 0, marginTop: 1 }}
            />
            <div>
              <div className="ent-banner-title">
                Live Execution Paused at Four-Eyes Maker-Checker Gate (
                {Math.max(pendingApprovalCount, 1)} Pending)
              </div>
              <div className="ent-banner-desc">
                The agent already wrote live records into the Treasury Recon
                Workbook and Compliance Portal. Authorize the CoreBank Nostro
                Hold & Escalation Email in the Approval Queue (as VP Checker
                David Alvarez) to complete the remaining live mutations.
              </div>
            </div>
          </div>
          <div className="stage-actions">
            {wireAgent && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => onOpenAgentConsole(wireAgent)}
              >
                <ExternalLink size={13} />
                Agent Trace
              </button>
            )}
            <button
              id="btn-live-open-approval-queue"
              type="button"
              className="btn btn-primary"
              onClick={onOpenApprovals}
            >
              <ShieldCheck size={14} />
              Review in Approval Queue
            </button>
          </div>
        </div>
      )}

      {!wireAgent && (
        <div className="ent-banner is-slate">
          <div className="ent-banner-copy">
            <Sparkles
              size={18}
              color="var(--accent-slate)"
              style={{ flexShrink: 0, marginTop: 1 }}
            />
            <div>
              <div className="ent-banner-title">
                No Wire Ops AI Agent Forged Yet
              </div>
              <div className="ent-banner-desc">
                Click <strong>Run Live Wire Ops Scenario</strong> above to
                automatically seed the Meridian Bank capture, hand it off,
                synthesize the Wire Ops agent, and execute it live — or inspect
                Handoff Intake.
              </div>
            </div>
          </div>
          <button
            type="button"
            className="btn btn-sm"
            onClick={onOpenIntake}
          >
            Open Handoff Intake
          </button>
        </div>
      )}

      {/* KPI Strip */}
      <section className="ent-kpi-strip" aria-label="Live bank systems KPIs">
        <div className="ent-kpi-card">
          <div className="ent-kpi-label">
            <span>Enterprise Mail</span>
            <Mail size={13} />
          </div>
          <div className="ent-kpi-value">
            {inboxMails.length} / {sentMails.length}
          </div>
          <div className="ent-kpi-sub">
            {inboxMails.length} Inbox · {sentMails.length} Agent Sent
          </div>
        </div>

        <div className="ent-kpi-card">
          <div className="ent-kpi-label">
            <span>CoreBank Nostro Holds</span>
            <Building2 size={13} />
          </div>
          <div
            className={`ent-kpi-value ${
              wireMetrics.holdsPlaced > 0 ? 'is-ready' : 'is-amber'
            }`}
          >
            {wireMetrics.holdsPlaced}
          </div>
          <div className="ent-kpi-sub">
            {wireMetrics.unreconciled} Unreconciled wire
            {wireMetrics.unreconciled === 1 ? '' : 's'}
          </div>
        </div>

        <div className="ent-kpi-card">
          <div className="ent-kpi-label">
            <span>Recon Workbook Rows</span>
            <FileSpreadsheet size={13} />
          </div>
          <div className="ent-kpi-value is-slate">
            {sandboxState?.reconEntries.length ?? 0}
          </div>
          <div className="ent-kpi-sub">Daily Nostro reconciliation entries</div>
        </div>

        <div className="ent-kpi-card">
          <div className="ent-kpi-label">
            <span>Compliance Cases</span>
            <ShieldAlert size={13} />
          </div>
          <div className="ent-kpi-value is-signal">
            {sandboxState?.complianceCases.length ?? 0}
          </div>
          <div className="ent-kpi-sub">
            Last sync:{' '}
            {sandboxState
              ? new Date(sandboxState.lastUpdatedAt).toLocaleTimeString()
              : '—'}
          </div>
        </div>
      </section>

      {/* 2x2 Enterprise Live Systems Grid */}
      {loading && !sandboxState ? (
        <div className="panel">
          <div className="empty-state">
            <span className="spinner" />
            <h3>Connecting to Meridian Bank live systems…</h3>
          </div>
        </div>
      ) : sandboxState ? (
        <div className="live-systems-grid">
          {/* SYSTEM 1: Enterprise Mail Server (Outlook / Graph) */}
          <section
            className="live-system-card"
            aria-label="Enterprise Mail Server"
          >
            <div className="live-system-head">
              <div className="live-system-title-wrap">
                <div className="live-system-icon">
                  <Mail size={16} />
                </div>
                <div>
                  <h2 className="panel-title">
                    Enterprise Mail Server (Outlook / Graph)
                  </h2>
                  <p className="panel-subtitle">
                    SWIFT MT103 alerts & agent-dispatched escalation emails
                  </p>
                </div>
              </div>
              <span className="ent-status-pill is-sandbox_live">
                <span className="ent-led is-sandbox_live" />
                LIVE
              </span>
            </div>

            <div className="live-system-body">
              <div className="mail-tabs" role="tablist">
                <button
                  id="mail-tab-inbox"
                  type="button"
                  role="tab"
                  aria-selected={mailTab === 'inbox'}
                  className={`mail-tab-btn ${
                    mailTab === 'inbox' ? 'is-active' : ''
                  }`}
                  onClick={() => setMailTab('inbox')}
                >
                  <Inbox size={13} />
                  Inbox ({inboxMails.length})
                </button>
                <button
                  id="mail-tab-sent"
                  type="button"
                  role="tab"
                  aria-selected={mailTab === 'sent'}
                  className={`mail-tab-btn ${
                    mailTab === 'sent' ? 'is-active' : ''
                  }`}
                  onClick={() => setMailTab('sent')}
                >
                  <Send size={13} />
                  Sent Outbox ({sentMails.length})
                </button>
              </div>

              {visibleMails.length === 0 ? (
                <div className="empty-state" style={{ padding: '28px 16px' }}>
                  <Mail size={22} />
                  <p style={{ fontSize: 'var(--text-xs)' }}>
                    {mailTab === 'sent'
                      ? 'No escalation emails dispatched yet. Approve a live Wire Ops run to see the real outbound email here.'
                      : 'Inbox is empty.'}
                  </p>
                </div>
              ) : (
                <div className="mail-list">
                  {visibleMails.map((mail) => {
                    const isOpen = expandedMailId === mail.id;
                    const isAgentSent = mail.folder === 'sent';
                    return (
                      <div
                        key={mail.id}
                        className={`mail-item ${
                          isAgentSent
                            ? 'is-sent-agent'
                            : mail.severity === 'urgent'
                              ? 'is-urgent'
                              : ''
                        }`}
                      >
                        <button
                          type="button"
                          className="mail-item-summary"
                          onClick={() =>
                            setExpandedMailId(isOpen ? null : mail.id)
                          }
                        >
                          <div className="mail-item-head">
                            <span className="mail-item-subject">
                              {mail.subject}
                            </span>
                            <div style={{ display: 'flex', gap: 5 }}>
                              {mail.wireRef && (
                                <span className="tag mono">{mail.wireRef}</span>
                              )}
                              {isAgentSent ? (
                                <span className="tag tag-ready">
                                  AGENT SENT
                                </span>
                              ) : mail.severity === 'urgent' ? (
                                <span className="tag tag-signal">URGENT</span>
                              ) : null}
                            </div>
                          </div>
                          <div className="mail-item-meta">
                            <span>
                              {isAgentSent
                                ? `To: ${mail.to}`
                                : `From: ${mail.from}`}
                            </span>
                            <span>·</span>
                            <span>
                              {new Date(mail.receivedAt).toLocaleTimeString()}
                            </span>
                          </div>
                        </button>

                        {isOpen && (
                          <div className="mail-item-body">
                            {`From: ${mail.from}\nTo: ${mail.to}${
                              mail.cc ? `\nCC: ${mail.cc}` : ''
                            }\n\n${mail.body}`}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </section>

          {/* SYSTEM 2: CoreBank Nostro Ledger API */}
          <section
            className="live-system-card"
            aria-label="CoreBank Nostro Ledger API"
          >
            <div className="live-system-head">
              <div className="live-system-title-wrap">
                <div className="live-system-icon">
                  <Building2 size={16} />
                </div>
                <div>
                  <h2 className="panel-title">CoreBank Nostro Ledger API</h2>
                  <p className="panel-subtitle">
                    Real-time wire settlement records & dual-control holds
                  </p>
                </div>
              </div>
              <span className="ent-status-pill is-sandbox_live">
                <span className="ent-led is-sandbox_live" />
                {sandboxState.wires.length} WIRES
              </span>
            </div>

            <div className="live-system-body">
              <div className="live-table-wrap">
                <table className="live-table">
                  <thead>
                    <tr>
                      <th>Wire Ref</th>
                      <th>Counterparty</th>
                      <th style={{ textAlign: 'right' }}>Inst / Settled</th>
                      <th style={{ textAlign: 'right' }}>Variance</th>
                      <th>Status & Hold Ref</th>
                    </tr>
                  </thead>
                  <tbody>
                    {sandboxState.wires.map((wire) => {
                      const isHold = wire.status === 'HOLD_PLACED';
                      const isUnreconciled = wire.status === 'UNRECONCILED';
                      return (
                        <tr
                          key={wire.wireRef}
                          className={
                            isHold
                              ? 'is-hold-placed'
                              : isUnreconciled
                                ? 'is-unreconciled'
                                : ''
                          }
                        >
                          <td>
                            <div className="mono" style={{ fontWeight: 700 }}>
                              {wire.wireRef}
                            </div>
                            <div
                              className="mono"
                              style={{
                                fontSize: '0.66rem',
                                color: 'var(--ink-muted)',
                              }}
                            >
                              {wire.accountNumber}
                            </div>
                          </td>
                          <td>
                            <div style={{ fontWeight: 600 }}>
                              {wire.counterparty}
                            </div>
                            <div
                              style={{
                                fontSize: '0.68rem',
                                color: 'var(--ink-muted)',
                              }}
                            >
                              Cutoff: {wire.cutoffWindow}
                            </div>
                          </td>
                          <td className="num">
                            <div>{formatUsd(wire.instructedAmount)}</div>
                            <div
                              style={{
                                fontSize: '0.68rem',
                                color: 'var(--ink-muted)',
                              }}
                            >
                              Set: {formatUsd(wire.settledAmount)}
                            </div>
                          </td>
                          <td
                            className={`num ${
                              wire.varianceAmount !== 0
                                ? 'variance-neg'
                                : 'variance-zero'
                            }`}
                          >
                            {formatUsd(wire.varianceAmount)}
                          </td>
                          <td>
                            <span
                              className={`tag ${
                                isHold
                                  ? 'tag-ready'
                                  : isUnreconciled
                                    ? 'tag-amber'
                                    : 'tag-slate'
                              }`}
                            >
                              {isHold && <CheckCircle2 size={11} />}
                              {wire.status}
                            </span>
                            {wire.holdReference && (
                              <div
                                className="mono"
                                style={{
                                  fontSize: '0.67rem',
                                  color: 'var(--accent-ready)',
                                  marginTop: 4,
                                  fontWeight: 600,
                                }}
                              >
                                {wire.holdReference}
                              </div>
                            )}
                            {wire.holdPlacedBy && (
                              <div
                                style={{
                                  fontSize: '0.66rem',
                                  color: 'var(--ink-muted)',
                                }}
                              >
                                By: {wire.holdPlacedBy}
                              </div>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          </section>

          {/* SYSTEM 3: Treasury Excel Reconciliation Workbook */}
          <section
            className="live-system-card"
            aria-label="Treasury Excel Reconciliation Workbook"
          >
            <div className="live-system-head">
              <div className="live-system-title-wrap">
                <div className="live-system-icon">
                  <FileSpreadsheet size={16} />
                </div>
                <div>
                  <h2 className="panel-title">
                    Treasury Excel Reconciliation Workbook
                  </h2>
                  <p className="panel-subtitle">
                    Automated variance calculations & $25,000 threshold flags
                  </p>
                </div>
              </div>
              <span className="tag tag-slate mono">
                {sandboxState.reconEntries.length} rows
              </span>
            </div>

            <div className="live-system-body">
              {sandboxState.reconEntries.length === 0 ? (
                <div className="empty-state" style={{ padding: '32px 16px' }}>
                  <FileSpreadsheet size={24} />
                  <p style={{ fontSize: 'var(--text-xs)' }}>
                    No reconciled batch rows yet. Click{' '}
                    <strong>Run Live Wire Ops Scenario</strong> above to
                    populate the Treasury Excel Recon Workbook.
                  </p>
                </div>
              ) : (
                <div className="live-table-wrap">
                  <table className="live-table">
                    <thead>
                      <tr>
                        <th>Batch / Wire</th>
                        <th style={{ textAlign: 'right' }}>Variance</th>
                        <th>Threshold</th>
                        <th>Status</th>
                        <th>Attributed To</th>
                      </tr>
                    </thead>
                    <tbody>
                      {sandboxState.reconEntries.map((row) => (
                        <tr key={row.id}>
                          <td>
                            <div className="mono" style={{ fontWeight: 700 }}>
                              {row.wireRef}
                            </div>
                            <div
                              className="mono"
                              style={{
                                fontSize: '0.66rem',
                                color: 'var(--ink-muted)',
                              }}
                            >
                              {row.batchId}
                            </div>
                          </td>
                          <td
                            className={`num ${
                              row.varianceAmount !== 0
                                ? 'variance-neg'
                                : 'variance-zero'
                            }`}
                          >
                            {formatUsd(row.varianceAmount)}
                          </td>
                          <td>
                            <span
                              className={`tag ${
                                row.thresholdExceeded
                                  ? 'tag-signal'
                                  : 'tag-ready'
                              }`}
                            >
                              {row.thresholdExceeded
                                ? '>= $25,000'
                                : 'Within Limit'}
                            </span>
                          </td>
                          <td>
                            <span
                              className={`tag ${
                                row.status === 'MATCHED'
                                  ? 'tag-ready'
                                  : row.status === 'ESCALATED'
                                    ? 'tag-amber'
                                    : ''
                              }`}
                            >
                              {row.status}
                            </span>
                          </td>
                          <td>
                            <div style={{ fontSize: '0.72rem', fontWeight: 600 }}>
                              {row.reconciledBy}
                            </div>
                            <div
                              className="mono"
                              style={{
                                fontSize: '0.65rem',
                                color: 'var(--ink-muted)',
                              }}
                            >
                              {new Date(row.reconciledAt).toLocaleTimeString()}
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </section>

          {/* SYSTEM 4: Compliance & Sanctions Case Portal */}
          <section
            className="live-system-card"
            aria-label="Compliance and Sanctions Case Portal"
          >
            <div className="live-system-head">
              <div className="live-system-title-wrap">
                <div className="live-system-icon">
                  <ShieldAlert size={16} />
                </div>
                <div>
                  <h2 className="panel-title">
                    Compliance & Sanctions Case Portal
                  </h2>
                  <p className="panel-subtitle">
                    Persisted exception dossiers filed by Echoform agents
                  </p>
                </div>
              </div>
              <span className="tag tag-amber mono">
                {sandboxState.complianceCases.length} cases
              </span>
            </div>

            <div className="live-system-body">
              {sandboxState.complianceCases.length === 0 ? (
                <div className="empty-state" style={{ padding: '32px 16px' }}>
                  <ShieldCheck size={24} />
                  <p style={{ fontSize: 'var(--text-xs)' }}>
                    No compliance exception cases filed yet. Live wire variance
                    executions automatically file structured{' '}
                    <code>EXC-2026-*</code> dossiers here.
                  </p>
                </div>
              ) : (
                <div className="compliance-cases-list">
                  {sandboxState.complianceCases.map((item) => (
                    <article
                      key={item.caseId}
                      className={`compliance-case-card ${
                        item.severity === 'HIGH' ? 'is-high' : ''
                      }`}
                    >
                      <div className="compliance-case-head">
                        <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                          <span className="mono" style={{ fontWeight: 700, fontSize: '0.8rem' }}>
                            {item.caseId}
                          </span>
                          <span className="tag mono">{item.wireRef}</span>
                          <span
                            className={`tag ${
                              item.severity === 'HIGH'
                                ? 'tag-signal'
                                : item.severity === 'MEDIUM'
                                  ? 'tag-amber'
                                  : ''
                            }`}
                          >
                            {item.severity}
                          </span>
                        </div>

                        <div style={{ display: 'flex', gap: 6 }}>
                          <span
                            className={`tag ${
                              item.sanctionsScreenResult === 'CLEAR'
                                ? 'tag-ready'
                                : 'tag-amber'
                            }`}
                          >
                            Sanctions: {item.sanctionsScreenResult}
                          </span>
                          <span className="tag tag-slate">{item.status}</span>
                        </div>
                      </div>

                      <div style={{ fontSize: 'var(--text-xs)', fontWeight: 600 }}>
                        {item.counterparty} · Variance:{' '}
                        <span className="mono" style={{ color: 'var(--accent-signal)' }}>
                          {formatUsd(item.varianceAmount)}
                        </span>
                      </div>

                      <p className="compliance-case-summary">{item.summary}</p>

                      <div className="compliance-case-foot">
                        <span>Filed by: {item.filedBy}</span>
                        <span>·</span>
                        <span>{new Date(item.filedAt).toLocaleString()}</span>
                      </div>
                    </article>
                  ))}
                </div>
              )}
            </div>
          </section>
        </div>
      ) : null}
    </div>
  );
}
