import { useMemo } from 'react';
import type {
  AgentBlueprintStep,
  AgentCapability,
  AgentSpec,
  AgentTrigger,
  EnterpriseConnector,
} from '@cloner/shared';
import {
  Bell,
  BookOpen,
  Clock,
  Code2,
  Cpu,
  Database,
  FileCode,
  GitBranch,
  Globe,
  Mail,
  Network,
  PlayCircle,
  Plug,
  Send,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Table2,
  Terminal,
  UserCheck,
  Webhook,
  Zap,
} from 'lucide-react';

export interface VisualBlueprintGraphProps {
  agent: AgentSpec;
  connectors: EnterpriseConnector[];
  selectedStepId?: string;
  onSelectStep?: (step: AgentBlueprintStep) => void;
  onConfigureStep?: (step: AgentBlueprintStep) => void;
}

function getTriggerMeta(trigger: AgentTrigger): {
  label: string;
  ruleBadge: string;
  Icon: typeof Mail;
} {
  switch (trigger.type) {
    case 'email_received':
      return {
        label: 'Email Received Trigger',
        ruleBadge: 'Inbox Rule Monitor',
        Icon: Mail,
      };
    case 'schedule':
      return {
        label: 'Scheduled Cron Trigger',
        ruleBadge: trigger.cronExpression || 'Scheduled Interval',
        Icon: Clock,
      };
    case 'webhook':
      return {
        label: 'Webhook Event Trigger',
        ruleBadge: 'Signed Inbound Hook',
        Icon: Webhook,
      };
    case 'app_event':
      return {
        label: 'Application Event Trigger',
        ruleBadge: 'Enterprise Event Bus',
        Icon: Zap,
      };
    case 'file_watch':
      return {
        label: 'File Watch Trigger',
        ruleBadge: 'Watched Directory',
        Icon: FileCode,
      };
    case 'manual':
    default:
      return {
        label: 'Manual Operator Trigger',
        ruleBadge: 'On-Demand Dispatch',
        Icon: PlayCircle,
      };
  }
}

function getCapabilityIcon(capability: AgentCapability) {
  switch (capability) {
    case 'email.read':
      return Mail;
    case 'email.send':
      return Send;
    case 'desktop.action':
      return Terminal;
    case 'spreadsheet.ops':
      return Table2;
    case 'browser.automate':
      return Globe;
    case 'mobile.action':
      return Smartphone;
    case 'http.request':
      return Webhook;
    case 'fs.read_write':
      return FileCode;
    case 'llm.reason':
      return Cpu;
    case 'notify.user':
      return Bell;
    case 'schedule.cron':
      return Clock;
    case 'mcp.call':
      return Plug;
    case 'agent.delegate':
      return Network;
    case 'knowledge.search':
      return BookOpen;
    case 'memory.ops':
      return Database;
    case 'code.transform':
      return Code2;
  }
}

function formatCapabilityLabel(capability: AgentCapability): string {
  switch (capability) {
    case 'mcp.call':
      return 'MCP Tool';
    case 'agent.delegate':
      return 'Sub-Agent';
    case 'knowledge.search':
      return 'RAG Search';
    case 'memory.ops':
      return 'Memory';
    case 'code.transform':
      return 'Code / Data';
    default:
      return capability;
  }
}

function resolveConnector(
  step: AgentBlueprintStep,
  agent: AgentSpec,
  connectors: EnterpriseConnector[]
): EnterpriseConnector | undefined {
  if (step.connectorId) {
    const direct = connectors.find(
      (c) => c.id === step.connectorId || c.slug === step.connectorId
    );
    if (direct) return direct;
  }

  const boundTool = agent.tools.find(
    (t) => t.capability === step.capability && t.connectorId
  );
  if (boundTool?.connectorId) {
    const viaTool = connectors.find(
      (c) => c.id === boundTool.connectorId || c.slug === boundTool.connectorId
    );
    if (viaTool) return viaTool;
  }

  return connectors.find((c) => c.capabilities.includes(step.capability));
}

function formatConnectorStatus(
  status: EnterpriseConnector['status'] | undefined
): { label: string; dotClass: string } {
  switch (status) {
    case 'connected':
      return { label: 'Connected', dotClass: 'is-connected' };
    case 'sandbox_live':
      return { label: 'Sandbox Live', dotClass: 'is-connected' };
    case 'degraded':
      return { label: 'Degraded', dotClass: 'is-degraded' };
    case 'disconnected':
      return { label: 'Disconnected', dotClass: 'is-disconnected' };
    default:
      return { label: 'Simulated', dotClass: 'is-unbound' };
  }
}

function formatRiskTier(riskTier: EnterpriseConnector['riskTier']): string {
  switch (riskTier) {
    case 'READ_ONLY':
      return 'Read-Only';
    case 'REVERSIBLE_WRITE':
      return 'Reversible Write';
    case 'HIGH_RISK_APPROVAL':
      return 'High-Risk';
  }
}

function DownArrowConnector({ label }: { label?: string }) {
  return (
    <div className="bp-edge-connector" aria-hidden="true">
      <svg width="24" height="30" viewBox="0 0 24 30" fill="none">
        <line
          x1="12"
          y1="0"
          x2="12"
          y2="23"
          stroke="#A19E94"
          strokeWidth="1.6"
        />
        <path
          d="M7.5 19.5L12 25.5L16.5 19.5"
          stroke="#78766E"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
      {label && <span className="bp-edge-label">{label}</span>}
    </div>
  );
}

export function VisualBlueprintGraph({
  agent,
  connectors,
  selectedStepId,
  onSelectStep,
  onConfigureStep,
}: VisualBlueprintGraphProps) {
  const sortedSteps = useMemo(
    () => [...agent.blueprint].sort((a, b) => a.order - b.order),
    [agent.blueprint]
  );

  const triggerMeta = getTriggerMeta(agent.trigger);
  const TriggerIcon = triggerMeta.Icon;

  const approvalCount = useMemo(
    () => sortedSteps.filter((s) => s.requiresHumanApproval).length,
    [sortedSteps]
  );

  const branchCount = useMemo(
    () => sortedSteps.filter((s) => Boolean(s.condition?.trim())).length,
    [sortedSteps]
  );

  return (
    <div
      id={`visual-blueprint-graph-${agent.id}`}
      className="blueprint-graph"
      aria-label={`Visual execution blueprint for ${agent.name}`}
    >
      {/* Blueprint Topology Header & Legend */}
      <div className="bp-graph-header">
        <div className="bp-graph-title-group">
          <span className="bp-graph-eyebrow">
            EXECUTION TOPOLOGY · BRANCHING BLUEPRINT
          </span>
          <span className="bp-graph-summary">
            {sortedSteps.length} orchestrated steps · {branchCount}{' '}
            {branchCount === 1 ? 'policy branch' : 'policy branches'} ·{' '}
            {approvalCount} four-eyes{' '}
            {approvalCount === 1 ? 'gate' : 'gates'}
          </span>
        </div>

        <div className="bp-graph-legend" aria-label="Diagram legend">
          <span className="bp-legend-item">
            <span className="bp-status-dot is-connected" />
            Connector Live
          </span>
          <span className="bp-legend-item">
            <GitBranch size={11} />
            Policy Branch
          </span>
          <span className="bp-legend-item is-amber">
            <UserCheck size={11} />
            Checker Gate
          </span>
        </div>
      </div>

      {/* Tactile Vertical-Spine Flow Diagram */}
      <div className="bp-graph-canvas">
        {/* 1. Start Trigger Node */}
        <div className="bp-spine-row">
          <div className="bp-node bp-node-trigger">
            <div className="bp-node-head">
              <div className="bp-node-title-wrap">
                <span className="bp-trigger-icon" aria-hidden="true">
                  <TriggerIcon size={15} strokeWidth={2} />
                </span>
                <div>
                  <div className="bp-node-kicker">START TRIGGER</div>
                  <div className="bp-node-title">{triggerMeta.label}</div>
                </div>
              </div>
              <div className="bp-node-badges">
                <span className="tag tag-slate mono">{triggerMeta.ruleBadge}</span>
                <span
                  className={`tag ${agent.trigger.enabled ? 'tag-ready' : ''}`}
                >
                  {agent.trigger.enabled ? 'Active' : 'Paused'}
                </span>
              </div>
            </div>
            <p className="bp-node-desc">{agent.trigger.description}</p>
          </div>
        </div>

        <DownArrowConnector />

        {/* 2. Ordered Platform Step Nodes + Conditional Branch Splits */}
        {sortedSteps.length === 0 ? (
          <div className="bp-spine-row">
            <div className="bp-node bp-node-empty">
              No execution steps defined in this blueprint yet.
            </div>
          </div>
        ) : (
          sortedSteps.map((step, idx) => {
            const connector = resolveConnector(step, agent, connectors);
            const connStatus = formatConnectorStatus(connector?.status);
            const CapIcon = getCapabilityIcon(step.capability);
            const isSelected = selectedStepId === step.id;
            const hasCondition = Boolean(step.condition?.trim());
            const isLast = idx === sortedSteps.length - 1;
            const isApiStep =
              step.capability === 'http.request' || step.capability === 'mcp.call';

            return (
              <div key={step.id} className="bp-step-segment">
                <div className="bp-spine-row">
                  <div
                    id={`bp-step-node-${step.id}`}
                    role="button"
                    tabIndex={0}
                    aria-pressed={isSelected}
                    className={[
                      'bp-node',
                      'bp-step-node',
                      isSelected ? 'is-selected' : '',
                      step.requiresHumanApproval ? 'has-approval' : '',
                    ]
                      .filter(Boolean)
                      .join(' ')}
                    onClick={() => onSelectStep?.(step)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onSelectStep?.(step);
                      }
                    }}
                  >
                    <div className="bp-node-head">
                      <div className="bp-node-title-wrap">
                        <span className="bp-step-num">
                          {String(step.order || idx + 1).padStart(2, '0')}
                        </span>
                        <div className="bp-step-title-col">
                          <div className="bp-node-title">{step.title}</div>
                        </div>
                      </div>

                      <div className="bp-node-badges">
                        <span className="bp-cap-pill" title={step.capability}>
                          <CapIcon size={11} strokeWidth={2} />
                          <span>{formatCapabilityLabel(step.capability)}</span>
                        </span>
                        {onConfigureStep && (
                          <button
                            id={`btn-bp-connect-api-${step.id}`}
                            type="button"
                            className={`bp-configure-btn ${isApiStep && connector ? 'is-bound' : ''}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              onConfigureStep(step);
                            }}
                          >
                            <Plug size={11} />
                            <span>{isApiStep && connector ? 'Edit API' : 'Connect API'}</span>
                          </button>
                        )}
                      </div>
                    </div>

                    <p className="bp-node-desc">{step.description}</p>

                    {/* Bound Enterprise Connector & Error Policy Row */}
                    <div className="bp-connector-row">
                      <div className="bp-connector-pill">
                        <span
                          className={`bp-status-dot ${connStatus.dotClass}`}
                          title={connStatus.label}
                        />
                        <span className="bp-connector-name">
                          {connector
                            ? connector.name
                            : 'Simulated Runtime Connector'}
                        </span>
                        {connector && (
                          <span className="bp-connector-risk">
                            · {formatRiskTier(connector.riskTier)}
                          </span>
                        )}
                      </div>

                      <div className="bp-step-meta-pills">
                        <span className="bp-meta-chip">
                          onError: {step.onError}
                        </span>
                        {step.maxRetries > 0 && (
                          <span className="bp-meta-chip">
                            retries: {step.maxRetries}
                          </span>
                        )}
                      </div>
                    </div>

                    {/* Explicit Amber Four-Eyes Approval Gate */}
                    {step.requiresHumanApproval && (
                      <div className="bp-approval-gate">
                        <div className="bp-approval-gate-top">
                          <span className="bp-approval-gate-badge">
                            <UserCheck size={13} strokeWidth={2.2} />
                            <span>Checker Sign-Off Required</span>
                          </span>
                          <span className="bp-approval-gate-kicker">
                            FOUR-EYES APPROVAL GATE
                          </span>
                        </div>
                        {step.approvalPrompt && (
                          <p className="bp-approval-gate-prompt">
                            {step.approvalPrompt}
                          </p>
                        )}
                      </div>
                    )}
                  </div>
                </div>

                {/* Policy Branch Split (when step has a condition) */}
                {hasCondition ? (
                  <div
                    className="bp-branch-split"
                    aria-label={`Policy branch for step ${step.order}`}
                  >
                    <div className="bp-branch-primary-col">
                      <div className="bp-branch-stem-up" aria-hidden="true" />
                      <div className="bp-condition-pill">
                        <span className="bp-condition-kicker">
                          <GitBranch size={12} strokeWidth={2.1} />
                          POLICY BRANCH
                        </span>
                        <code className="bp-condition-expr">
                          {step.condition}
                        </code>
                      </div>
                      <DownArrowConnector label="Condition Met → Continue" />
                    </div>

                    <div className="bp-branch-connector-h" aria-hidden="true">
                      <svg
                        width="38"
                        height="24"
                        viewBox="0 0 38 24"
                        fill="none"
                        preserveAspectRatio="none"
                      >
                        <line
                          x1="0"
                          y1="12"
                          x2="31"
                          y2="12"
                          stroke="#B6B3A8"
                          strokeWidth="1.5"
                          strokeDasharray="4 3"
                        />
                        <path
                          d="M27.5 8L33 12L27.5 16"
                          stroke="#78766E"
                          strokeWidth="1.5"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      </svg>
                    </div>

                    <div className="bp-branch-alt-card">
                      <div className="bp-branch-alt-badge">
                        <ShieldAlert size={12} strokeWidth={2} />
                        <span>Below Threshold → Auto-Close / Skip</span>
                      </div>
                      <p className="bp-branch-alt-copy">
                        Bypass remaining escalation steps and record policy
                        disposition directly to audit log.
                      </p>
                    </div>
                  </div>
                ) : (
                  <DownArrowConnector
                    label={isLast ? 'Finalize & Sign' : undefined}
                  />
                )}
              </div>
            );
          })
        )}

        {/* 3. End Immutable Audit & Completion Node */}
        <div className="bp-spine-row">
          <div className="bp-node bp-node-audit">
            <div className="bp-node-head">
              <div className="bp-node-title-wrap">
                <span className="bp-audit-icon" aria-hidden="true">
                  <ShieldCheck size={16} strokeWidth={2} />
                </span>
                <div>
                  <div className="bp-audit-kicker">IMMUTABLE COMPLETION</div>
                  <div className="bp-audit-title">
                    SHA-256 WORM Log + SIEM Export
                  </div>
                </div>
              </div>

              <div className="bp-node-badges">
                <span className="bp-audit-pill is-sage">
                  Hash-Chained Evidence
                </span>
                <span className="bp-audit-pill">
                  Env: {agent.environment.toUpperCase()}
                </span>
              </div>
            </div>
            <p className="bp-audit-desc">
              Every tool payload, policy evaluation, and Checker signature is
              cryptographically sealed and streamed to enterprise SIEM ·{' '}
              {agent.guardrails.length} guardrails enforced.
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
