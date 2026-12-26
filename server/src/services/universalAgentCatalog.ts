import type {
  AgentArchetype,
  AgentArchetypeTemplate,
  AgentBlueprintStep,
  AgentCapability,
  AgentSpec,
  AgentToolBinding,
  DetectedVariable,
  EnterpriseConnector,
  PlatformType,
} from '@cloner/shared';
import { ClonerDatabase, createId } from '../db/database.js';
import type { ActorContext } from './actorContext.js';
import { findBestConnectorForCapability } from './agentSynthesizer.js';
import { appendAudit } from './auditService.js';
import { chunkDocument } from './knowledgeService.js';

export const AGENT_ARCHETYPE_CATALOG: AgentArchetypeTemplate[] = [
  {
    id: 'tpl_workflow_ops',
    archetype: 'workflow_ops',
    name: 'Multi-App Bank & Ops Workflow Agent',
    tagline: 'End-to-end Treasury, CoreBank, Excel Recon & Compliance Portal workflow with Four-Eyes approvals',
    description:
      'Executes multi-system operational procedures spanning Exchange alerts, CoreBank Nostro holds, deterministic spreadsheet variance checks, Compliance case filing, and policy-checked escalation emails.',
    platform: 'cross-platform',
    capabilities: ['email.read', 'desktop.action', 'spreadsheet.ops', 'browser.automate', 'email.send'],
    sampleTrigger: 'Every weekday at 09:00 or on urgent SWIFT alert',
    highlights: [
      'Wired directly to live stateful Meridian Bank Sandbox systems',
      'Four-Eyes Maker-Checker dual-control approval checkpoints',
      'Outbound email egress domain policy enforcement',
    ],
  },
  {
    id: 'tpl_autonomous_react',
    archetype: 'autonomous_react',
    name: 'Autonomous Goal & ReAct Reasoning Agent',
    tagline: 'Goal-driven Reason + Act loop combining RAG policy search, memory, HTTP APIs, and decisioning',
    description:
      'Decomposes open-ended operational goals by consulting long-term memory rules, retrieving grounded SOPs via BM25 RAG, evaluating risk thresholds, probing REST endpoints, and dispatching executive reports.',
    platform: 'cross-platform',
    capabilities: ['llm.reason', 'knowledge.search', 'http.request', 'memory.ops', 'notify.user'],
    sampleTrigger: 'Manual goal dispatch or signed inbound HMAC webhook',
    highlights: [
      'Combines long-term memory rules with live Knowledge Base retrieval',
      'SSRF-guarded outbound HTTP requests with deterministic fallback',
      'Audit-logged reasoning traces with explicit confidence scores',
    ],
  },
  {
    id: 'tpl_conversational_rag',
    archetype: 'conversational_rag',
    name: 'Enterprise Policy & Knowledge Copilot (RAG)',
    tagline: 'Conversational Q&A and policy advisor grounded in chunked BM25 SOPs & persistent memory',
    description:
      'Answers institutional policy, SWIFT settlement, and compliance questions with exact source citations, remembers user rules across sessions, and triggers audited workflows directly from chat.',
    platform: 'web',
    capabilities: ['knowledge.search', 'memory.ops', 'llm.reason', 'notify.user'],
    sampleTrigger: 'Interactive Agent Chat or on-demand policy query',
    highlights: [
      'Pre-seeded with Meridian Treasury Dual-Control & SWIFT MT103 SOPs',
      'Automatic BM25 chunked retrieval with relevance-scored citations',
      'Learns persistent rules automatically from "remember that..." chat directives',
    ],
  },
  {
    id: 'tpl_browser_web',
    archetype: 'browser_web',
    name: 'Live Headless Browser Automation Agent (Playwright)',
    tagline: 'SSRF-guarded web scraping, DOM extraction, data transformation, and automated portal monitoring',
    description:
      'Navigates approved external HTTPS sites or internal web portals via Playwright / HTTP DOM extractor, structures extracted page data inside a sandboxed VM, and alerts teams on anomalies.',
    platform: 'web',
    capabilities: ['browser.automate', 'llm.reason', 'code.transform', 'notify.user'],
    sampleTrigger: 'Cron schedule (every 30 minutes) or on-demand URL audit',
    highlights: [
      'Strict SSRF URL Guard blocking metadata IPs & unapproved domains',
      'Real Playwright Chromium + resilient HTTP DOM extractor fallback',
      'Post-processes extracted links & text inside isolated node:vm sandbox',
    ],
  },
  {
    id: 'tpl_data_analyst',
    archetype: 'data_analyst',
    name: 'Sandboxed CSV / Reconciliation & Data Analyst Agent',
    tagline: 'Deterministic CSV/ledger reconciliation + isolated node:vm JavaScript analytics & reporting',
    description:
      'Ingests multi-row CSV statements, reconciles exact 2-decimal variances, executes custom JavaScript statistical transforms in a 500ms zero-privilege VM sandbox, archives evidence, and emails briefings.',
    platform: 'desktop',
    capabilities: ['spreadsheet.ops', 'code.transform', 'fs.read_write', 'email.send'],
    sampleTrigger: 'End-of-day cron (17:00 weekdays) or CSV drop',
    highlights: [
      'Zero-privilege node:vm sandbox (no process/fs/require, 500ms timeout)',
      'Exact CSV row-level variance detection & threshold flagging',
      'Generates structured tables, audit manifests, and executive email drafts',
    ],
  },
  {
    id: 'tpl_mcp_specialist',
    archetype: 'mcp_specialist',
    name: 'Universal MCP Tool-Calling Specialist',
    tagline: 'Speaks native Model Context Protocol (JSON-RPC 2.0) for SWIFT MT103, live FX, and OFAC screening',
    description:
      'Connects directly to any Streamable HTTP MCP server (including Echoform built-in /api/mcp/demo) to discover tools dynamically and execute structured JSON-RPC 2.0 tool chains.',
    platform: 'cross-platform',
    capabilities: ['mcp.call', 'llm.reason', 'memory.ops', 'notify.user'],
    sampleTrigger: 'Inbound signed webhook or real-time SWIFT wire trigger',
    highlights: [
      'Pre-wired to live /api/mcp/demo JSON-RPC 2.0 server out of the box',
      'Executes swift_parse_mt103, fx_convert_currency, and sanctions_screen_entity',
      'Compatible with any external MCP-compliant enterprise tool server',
    ],
  },
  {
    id: 'tpl_multi_agent_supervisor',
    archetype: 'multi_agent_supervisor',
    name: 'Multi-Agent Orchestrator & Supervisor',
    tagline: 'Coordinates and delegates bounded sub-tasks to specialist worker agents with cycle protection',
    description:
      'Consults orchestration playbooks, breaks down complex operational incidents, delegates live sub-runs to specialist Echoform agents (with depth <= 2 cycle guard), and synthesizes unified reports.',
    platform: 'cross-platform',
    capabilities: ['llm.reason', 'agent.delegate', 'knowledge.search', 'notify.user'],
    sampleTrigger: 'High-priority incident webhook or supervisor command',
    highlights: [
      'Executes real nested child AgentRuns with full audit-chain linkage',
      'Built-in recursion & cycle protection (max delegation depth = 2)',
      'Aggregates child agent outputs and artifacts into executive summary',
    ],
  },
  {
    id: 'tpl_desktop_rpa',
    archetype: 'desktop_rpa',
    name: 'Desktop UIA / VDI & Mobile Worker Agent',
    tagline: 'Dispatches native desktop RPA scripts to VDI worker pools and coordinates mobile biometric sign-off',
    description:
      'Automates legacy thick-client ERP/banking terminals by queueing signed UIA jobs for Electron/VDI desktop workers, coordinating mobile officer approvals, and archiving immutable execution logs.',
    platform: 'desktop',
    capabilities: ['desktop.action', 'mobile.action', 'fs.read_write', 'notify.user'],
    sampleTrigger: 'Weekday schedule or VDI batch queue dispatch',
    highlights: [
      'Enqueues real SQLite DesktopWorkerJobs polled by desktop/VDI agents',
      'Supports Windows UIA (FlaUI), macOS AppleScript, and mobile bridge flows',
      'Full dual-control approval gating on high-risk terminal writes',
    ],
  },
];

const ARCHETYPE_COLORS: Record<AgentArchetype, string> = {
  workflow_ops: '#1D6F52',
  autonomous_react: '#2C4A6E',
  conversational_rag: '#4A3F5C',
  browser_web: '#0F6B7A',
  data_analyst: '#B4690E',
  mcp_specialist: '#3B5998',
  multi_agent_supervisor: '#8A3B58',
  desktop_rpa: '#3D4F44',
};

function slugify(input: string): string {
  return (
    input
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'echoform-agent'
  );
}

function makeInitials(name: string): string {
  const words = name
    .trim()
    .split(/\s+/)
    .filter((w) => /[A-Za-z0-9]/.test(w));
  if (words.length === 0) return 'EA';
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return `${words[0][0]}${words[1][0]}`.toUpperCase();
}

function buildToolsForBlueprint(
  blueprint: AgentBlueprintStep[],
  connectors: EnterpriseConnector[]
): AgentToolBinding[] {
  const seen = new Set<AgentCapability>();
  const bindings: AgentToolBinding[] = [];

  for (const step of blueprint) {
    if (seen.has(step.capability)) continue;
    seen.add(step.capability);
    const conn =
      (step.connectorId ? connectors.find((c) => c.id === step.connectorId) : undefined) ??
      findBestConnectorForCapability(step.capability, connectors);
    bindings.push({
      id: createId('tool'),
      name: conn ? conn.name : `Echoform ${step.capability} Runtime`,
      capability: step.capability,
      description: conn ? conn.description : step.description,
      configSchema: { capability: step.capability },
      requiresApproval: step.requiresHumanApproval || conn?.riskTier === 'HIGH_RISK_APPROVAL',
      status: conn ? (conn.enabled ? 'ready' : 'needs_config') : 'ready',
      connectorId: conn?.id,
    });
  }
  return bindings;
}

export interface CreateUniversalAgentPayload {
  archetype: AgentArchetype;
  name?: string;
  description?: string;
  targetPlatform?: PlatformType;
  delegateAgentId?: string;
}

export async function createUniversalAgent(
  db: ClonerDatabase,
  payload: CreateUniversalAgentPayload,
  actor: ActorContext
): Promise<AgentSpec> {
  const template = AGENT_ARCHETYPE_CATALOG.find((t) => t.archetype === payload.archetype);
  if (!template) {
    throw new Error(`Unsupported agent archetype: ${payload.archetype}`);
  }

  const connectors = await db.listConnectors();
  const findConnId = (cap: AgentCapability, hint?: string) =>
    findBestConnectorForCapability(cap, connectors, hint)?.id;

  const name = payload.name?.trim() || template.name;
  const description = payload.description?.trim() || template.description;
  const targetPlatform = payload.targetPlatform ?? template.platform;
  const ts = new Date().toISOString();

  let inputs: DetectedVariable[] = [];
  let blueprint: AgentBlueprintStep[] = [];
  let trigger: AgentSpec['trigger'] = {
    type: 'manual',
    description: template.sampleTrigger,
    enabled: true,
  };
  let persona = {
    role: template.name,
    tone: 'Formal, Audit-Ready & Precise',
    communicationStyle: 'Structured JSON evidence, policy citations, and concise operational briefs.',
  };

  switch (payload.archetype) {
    case 'workflow_ops': {
      trigger = {
        type: 'schedule',
        description: 'Every weekday at 09:00 or on SWIFT alert email arrival',
        cronExpression: '0 9 * * 1-5',
        enabled: true,
      };
      inputs = [
        {
          name: 'reference_id',
          label: 'Wire Reference ID',
          type: 'string',
          description: 'SWIFT MT103 wire reference to reconcile.',
          exampleValue: 'WR-88412',
          required: true,
          source: 'inferred',
        },
        {
          name: 'recipient_email',
          label: 'Escalation Recipient Email',
          type: 'email',
          description: 'Allowlisted institutional escalation email address.',
          exampleValue: 'wire-compliance@meridianbank.internal',
          required: true,
          source: 'inferred',
        },
        {
          name: 'escalation_threshold',
          label: 'Dual-Control Variance Threshold (USD)',
          type: 'number',
          description: 'Threshold triggering Maker-Checker hold and compliance escalation.',
          exampleValue: '25000',
          required: false,
          source: 'inferred',
        },
      ];
      blueprint = [
        {
          id: createId('bps'),
          order: 1,
          title: 'Read Incoming SWIFT Settlement Alert',
          description: 'Reads unread SWIFT MT103 settlement discrepancy alerts from Meridian Exchange.',
          capability: 'email.read',
          actionParams: { mailbox: 'Treasury Alerts', folder: 'Inbox', searchFilter: '{{reference_id}}' },
          requiresHumanApproval: false,
          onError: 'retry',
          maxRetries: 2,
          connectorId: findConnId('email.read'),
        },
        {
          id: createId('bps'),
          order: 2,
          title: 'Inspect CoreBank Nostro Ledger & Place Hold',
          description: 'Verifies Nostro settlement variance and places dual-control HOLD if above policy cap.',
          capability: 'desktop.action',
          actionParams: {
            appName: 'CoreBank Desktop',
            targetElement: 'Nostro Settlement Ledger',
            lookupValue: '{{reference_id}}',
          },
          requiresHumanApproval: true,
          approvalPrompt: 'Verify CoreBank Nostro variance and countersign dual-control HOLD placement.',
          onError: 'ask_human',
          maxRetries: 1,
          connectorId: findConnId('desktop.action', 'CoreBank'),
        },
        {
          id: createId('bps'),
          order: 3,
          title: 'Reconcile Variance in Treasury Workbook',
          description: 'Computes exact 2-decimal USD variance and records reconciliation status.',
          capability: 'spreadsheet.ops',
          actionParams: {
            workbook: 'Daily_Wire_Recon_Dec25.xlsx',
            referenceId: '{{reference_id}}',
            thresholdAmount: '{{escalation_threshold}}',
          },
          requiresHumanApproval: false,
          onError: 'retry',
          maxRetries: 2,
          connectorId: findConnId('spreadsheet.ops'),
        },
        {
          id: createId('bps'),
          order: 4,
          title: 'File Tier-2 Compliance Exception Case',
          description: 'Logs exception case and OFAC/EU/UN screening result in Compliance Portal.',
          capability: 'browser.automate',
          actionParams: {
            appName: 'Compliance & Sanctions Portal',
            url: 'sandbox://compliance.meridianbank.internal/portal/exceptions',
            targetElement: 'Exception Case Form',
            fields: { wireRef: '{{reference_id}}' },
          },
          requiresHumanApproval: false,
          onError: 'ask_human',
          maxRetries: 1,
          connectorId: findConnId('browser.automate'),
        },
        {
          id: createId('bps'),
          order: 5,
          title: 'Dispatch Escalation Email to Wire Compliance',
          description: 'Sends policy-checked escalation notice with hold and case references.',
          capability: 'email.send',
          actionParams: {
            to: '{{recipient_email}}',
            cc: 'treasury-head@meridianbank.internal',
            subject: '[URGENT] Wire Discrepancy Escalation — {{reference_id}}',
            body: 'Automated dual-control escalation for wire {{reference_id}}.',
          },
          requiresHumanApproval: true,
          approvalPrompt: 'Approve outbound compliance escalation email.',
          onError: 'ask_human',
          maxRetries: 1,
          connectorId: findConnId('email.send'),
        },
      ];
      break;
    }

    case 'autonomous_react': {
      trigger = {
        type: 'webhook',
        description: 'Triggered via signed HMAC webhook or manual goal invocation',
        enabled: true,
      };
      inputs = [
        {
          name: 'goal',
          label: 'Operational Goal',
          type: 'string',
          description: 'High-level goal for the ReAct reasoning loop.',
          exampleValue: 'Investigate wire variance cutoff escalation requirements for WR-88412',
          required: true,
          source: 'inferred',
        },
        {
          name: 'reference_id',
          label: 'Reference ID',
          type: 'string',
          description: 'Optional case or wire identifier.',
          exampleValue: 'WR-88412',
          required: false,
          source: 'inferred',
        },
        {
          name: 'transaction_amount',
          label: 'Evaluated Exposure (USD)',
          type: 'number',
          description: 'Exposure evaluated against policy thresholds.',
          exampleValue: '42500',
          required: false,
          source: 'inferred',
        },
      ];
      blueprint = [
        {
          id: createId('bps'),
          order: 1,
          title: 'Recall Long-Term Operational Memory',
          description: 'Loads persistent institutional rules and preferences before planning.',
          capability: 'memory.ops',
          actionParams: { operation: 'read_all' },
          requiresHumanApproval: false,
          onError: 'skip',
          maxRetries: 1,
        },
        {
          id: createId('bps'),
          order: 2,
          title: 'Retrieve Grounded Policy Context (RAG)',
          description: 'Searches indexed SOPs and risk guidelines using BM25 chunk retrieval.',
          capability: 'knowledge.search',
          actionParams: { query: '{{goal}}', topK: 3 },
          requiresHumanApproval: false,
          onError: 'skip',
          maxRetries: 1,
        },
        {
          id: createId('bps'),
          order: 3,
          title: 'ReAct Policy Evaluation & Plan Synthesis',
          description: 'Evaluates exposure, retrieved SOP citations, and memory rules into an explicit decision.',
          capability: 'llm.reason',
          actionParams: {
            objective: '{{goal}}',
            referenceId: '{{reference_id}}',
            evaluatedAmount: '{{transaction_amount}}',
            thresholdAmount: 25000,
          },
          requiresHumanApproval: false,
          onError: 'retry',
          maxRetries: 1,
        },
        {
          id: createId('bps'),
          order: 4,
          title: 'Query Operational Telemetry Endpoint',
          description: 'Performs read-only SSRF-guarded HTTP check for supporting status.',
          capability: 'http.request',
          actionParams: {
            method: 'GET',
            url: 'sandbox://corebank-nostro.meridianbank.internal/api/v8/status',
          },
          requiresHumanApproval: false,
          onError: 'skip',
          maxRetries: 1,
        },
        {
          id: createId('bps'),
          order: 5,
          title: 'Publish Autonomous Goal Brief',
          description: 'Posts final ReAct decision and citations to operations channel.',
          capability: 'notify.user',
          actionParams: {
            channel: '#treasury-autonomous-ops',
            severity: 'info',
            message: 'Autonomous ReAct analysis completed for {{reference_id}}: {{goal}}',
          },
          requiresHumanApproval: false,
          onError: 'skip',
          maxRetries: 1,
          connectorId: findConnId('notify.user'),
        },
      ];
      break;
    }

    case 'conversational_rag': {
      persona = {
        role: 'Enterprise Policy & Knowledge Copilot',
        tone: 'Authoritative, Clear & Citation-Backed',
        communicationStyle: 'Always grounds recommendations in cited SOP documents and stored institutional rules.',
      };
      inputs = [
        {
          name: 'query',
          label: 'Policy Question / Topic',
          type: 'string',
          description: 'Question to search against the indexed Knowledge Base.',
          exampleValue: 'What is the Fedwire cutoff and dual-control threshold for SWIFT MT103 variances?',
          required: true,
          source: 'inferred',
        },
      ];
      blueprint = [
        {
          id: createId('bps'),
          order: 1,
          title: 'Search Knowledge Base (BM25 RAG)',
          description: 'Retrieves top-3 relevant policy chunks with relevance scores.',
          capability: 'knowledge.search',
          actionParams: { query: '{{query}}', topK: 3 },
          requiresHumanApproval: false,
          onError: 'retry',
          maxRetries: 1,
        },
        {
          id: createId('bps'),
          order: 2,
          title: 'Consult Persistent Institutional Memory',
          description: 'Applies user-taught rules and team preferences.',
          capability: 'memory.ops',
          actionParams: { operation: 'read_all' },
          requiresHumanApproval: false,
          onError: 'skip',
          maxRetries: 1,
        },
        {
          id: createId('bps'),
          order: 3,
          title: 'Synthesize Cited Policy Determination',
          description: 'Combines retrieved SOP excerpts and memory rules into an auditable response.',
          capability: 'llm.reason',
          actionParams: {
            objective: 'Answer policy query with citations: {{query}}',
            thresholdAmount: 25000,
          },
          requiresHumanApproval: false,
          onError: 'retry',
          maxRetries: 1,
        },
        {
          id: createId('bps'),
          order: 4,
          title: 'Log Advisory Summary',
          description: 'Emits structured policy determination notice.',
          capability: 'notify.user',
          actionParams: {
            channel: '#policy-copilot-audit',
            severity: 'info',
            message: 'Policy RAG determination issued for query: {{query}}',
          },
          requiresHumanApproval: false,
          onError: 'skip',
          maxRetries: 1,
          connectorId: findConnId('notify.user'),
        },
      ];
      break;
    }

    case 'browser_web': {
      trigger = {
        type: 'schedule',
        description: 'Runs every 30 minutes to inspect target portal / public notice page',
        cronExpression: '*/30 * * * *',
        enabled: false,
      };
      inputs = [
        {
          name: 'target_url',
          label: 'Target External HTTPS URL',
          type: 'url',
          description: 'Public HTTPS URL to inspect via Playwright / HTTP DOM extractor (SSRF-guarded).',
          exampleValue: 'https://example.com',
          required: true,
          source: 'inferred',
        },
      ];
      blueprint = [
        {
          id: createId('bps'),
          order: 1,
          title: 'Headless Browser Navigate & DOM Extract',
          description: 'Validates URL with SSRF Guard and extracts page title, text summary, and links.',
          capability: 'browser.automate',
          actionParams: {
            appName: 'Headless Web Inspector',
            url: '{{target_url}}',
            action: 'extract_dom',
          },
          requiresHumanApproval: false,
          onError: 'retry',
          maxRetries: 1,
        },
        {
          id: createId('bps'),
          order: 2,
          title: 'Transform Extracted Web Metadata (node:vm)',
          description: 'Normalizes extracted title, link count, and text metrics inside isolated VM sandbox.',
          capability: 'code.transform',
          actionParams: {
            code: `
const extracted = context.browser_extract || {};
const links = Array.isArray(extracted.links) ? extracted.links : [];
return {
  url: input.target_url || extracted.url || 'unknown',
  pageTitle: extracted.title || 'N/A',
  engine: extracted.engine || 'dry_run',
  linkCount: links.length,
  sampleLinks: links.slice(0, 5).map(l => l.href),
  textLength: typeof extracted.textSummary === 'string' ? extracted.textSummary.length : 0
};`,
          },
          requiresHumanApproval: false,
          onError: 'skip',
          maxRetries: 1,
        },
        {
          id: createId('bps'),
          order: 3,
          title: 'Assess Extracted Content for Risk Signals',
          description: 'Evaluates extracted web content against monitoring rules.',
          capability: 'llm.reason',
          actionParams: {
            objective: 'Review extracted web page metadata for operational alerts',
          },
          requiresHumanApproval: false,
          onError: 'skip',
          maxRetries: 1,
        },
        {
          id: createId('bps'),
          order: 4,
          title: 'Notify Monitoring Channel',
          description: 'Delivers structured web extraction summary.',
          capability: 'notify.user',
          actionParams: {
            channel: '#web-monitoring',
            severity: 'info',
            message: 'Browser extraction completed for {{target_url}}.',
          },
          requiresHumanApproval: false,
          onError: 'skip',
          maxRetries: 1,
          connectorId: findConnId('notify.user'),
        },
      ];
      break;
    }

    case 'data_analyst': {
      trigger = {
        type: 'schedule',
        description: 'End-of-day reconciliation run at 17:00 weekdays',
        cronExpression: '0 17 * * 1-5',
        enabled: true,
      };
      inputs = [
        {
          name: 'csv_data',
          label: 'CSV Ledger Dataset',
          type: 'string',
          description: 'CSV rows with ReferenceID,LedgerAmount,StatementAmount columns.',
          exampleValue:
            'ReferenceID,LedgerAmount,StatementAmount\nWR-88412,482500,440000\nWR-88415,18200,18050\nWR-88409,125000,125000',
          required: true,
          source: 'inferred',
        },
        {
          name: 'escalation_threshold',
          label: 'Variance Threshold (USD)',
          type: 'number',
          description: 'Absolute variance threshold flagging high-priority anomalies.',
          exampleValue: '25000',
          required: false,
          source: 'inferred',
        },
        {
          name: 'recipient_email',
          label: 'Report Recipient',
          type: 'email',
          description: 'Allowlisted email for executive summary delivery.',
          exampleValue: 'treasury-ops@meridianbank.internal',
          required: true,
          source: 'inferred',
        },
      ];
      blueprint = [
        {
          id: createId('bps'),
          order: 1,
          title: 'Reconcile CSV Ledger vs Bank Statement',
          description: 'Parses CSV rows and computes exact 2-decimal variances.',
          capability: 'spreadsheet.ops',
          actionParams: {
            workbook: 'Treasury_Daily_Batch.csv',
            thresholdAmount: '{{escalation_threshold}}',
          },
          requiresHumanApproval: false,
          onError: 'retry',
          maxRetries: 1,
          connectorId: findConnId('spreadsheet.ops'),
        },
        {
          id: createId('bps'),
          order: 2,
          title: 'Execute Sandboxed Variance Analytics (node:vm)',
          description: 'Computes totals, max absolute variance, and severity breakdown in isolated VM.',
          capability: 'code.transform',
          actionParams: {
            code: `
const recon = context.last_reconciliation || {};
const rows = Array.isArray(recon.rows) ? recon.rows : [];
const totalAbsVariance = rows.reduce((sum, r) => sum + Math.abs(Number(r.variance || 0)), 0);
const maxVarianceRow = rows.reduce((best, r) => Math.abs(Number(r.variance || 0)) > Math.abs(Number(best?.variance || 0)) ? r : best, rows[0] || null);
return {
  rowsAnalyzed: rows.length,
  flaggedCount: rows.filter(r => r.flagged).length,
  totalAbsoluteVarianceUSD: Number(totalAbsVariance.toFixed(2)),
  largestVarianceRef: maxVarianceRow ? (maxVarianceRow.ReferenceID || maxVarianceRow.wireRef || 'N/A') : 'NONE',
  largestVarianceAmount: maxVarianceRow ? Number(maxVarianceRow.variance || 0) : 0,
  computedInSandbox: true
};`,
          },
          requiresHumanApproval: false,
          onError: 'abort',
          maxRetries: 1,
        },
        {
          id: createId('bps'),
          order: 3,
          title: 'Archive Analytical Evidence Manifest',
          description: 'Writes checksummed evidence record for internal audit retention.',
          capability: 'fs.read_write',
          actionParams: {
            operation: 'archive_evidence',
            filePath: 'analytics/Daily_Variance_Analysis.json',
          },
          requiresHumanApproval: false,
          onError: 'skip',
          maxRetries: 1,
          connectorId: findConnId('fs.read_write'),
        },
        {
          id: createId('bps'),
          order: 4,
          title: 'Send Executive Variance Report Email',
          description: 'Dispatches analyst briefing to approved treasury distribution list.',
          capability: 'email.send',
          actionParams: {
            to: '{{recipient_email}}',
            subject: 'Daily Sandboxed Data Analyst Variance Briefing',
            body: 'Attached reconciliation and node:vm variance analytics completed.',
          },
          requiresHumanApproval: true,
          approvalPrompt: 'Review computed variance briefing before emailing Treasury Ops.',
          onError: 'ask_human',
          maxRetries: 1,
          connectorId: findConnId('email.send'),
        },
      ];
      break;
    }

    case 'mcp_specialist': {
      const mcpConnId = connectors.find((c) => c.id === 'conn_mcp_swift')?.id ?? findConnId('mcp.call');
      trigger = {
        type: 'webhook',
        description: 'Triggered by SWIFT gateway webhook or live MCP diagnostic run',
        enabled: true,
      };
      inputs = [
        {
          name: 'reference_id',
          label: 'SWIFT Wire Reference',
          type: 'string',
          description: 'Wire reference parsed via swift_parse_mt103 MCP tool.',
          exampleValue: 'WR-88412',
          required: true,
          source: 'inferred',
        },
        {
          name: 'target_currency',
          label: 'Target FX Currency',
          type: 'string',
          description: 'ISO currency code for live FX conversion via fx_convert_currency.',
          exampleValue: 'EUR',
          required: false,
          source: 'inferred',
        },
        {
          name: 'counterparty_name',
          label: 'Counterparty Name',
          type: 'string',
          description: 'Entity screened via sanctions_screen_entity MCP tool.',
          exampleValue: 'Apex Industrial GmbH',
          required: false,
          source: 'inferred',
        },
      ];
      blueprint = [
        {
          id: createId('bps'),
          order: 1,
          title: 'MCP Call: Parse SWIFT MT103 Wire',
          description: 'Invokes swift_parse_mt103 over MCP JSON-RPC 2.0 to parse wire fields and cutoff risk.',
          capability: 'mcp.call',
          actionParams: {
            toolName: 'swift_parse_mt103',
            args: { wireRef: '{{reference_id}}' },
          },
          requiresHumanApproval: false,
          onError: 'retry',
          maxRetries: 2,
          connectorId: mcpConnId,
        },
        {
          id: createId('bps'),
          order: 2,
          title: 'MCP Call: Live Mid-Market FX Conversion',
          description: 'Invokes fx_convert_currency over MCP JSON-RPC 2.0 for settlement FX exposure.',
          capability: 'mcp.call',
          actionParams: {
            toolName: 'fx_convert_currency',
            args: {
              amount: 42500,
              fromCurrency: 'USD',
              toCurrency: '{{target_currency}}',
            },
          },
          requiresHumanApproval: false,
          onError: 'retry',
          maxRetries: 2,
          connectorId: mcpConnId,
        },
        {
          id: createId('bps'),
          order: 3,
          title: 'MCP Call: OFAC / EU / UN Sanctions Screening',
          description: 'Invokes sanctions_screen_entity over MCP JSON-RPC 2.0 against consolidated watchlists.',
          capability: 'mcp.call',
          actionParams: {
            toolName: 'sanctions_screen_entity',
            args: { entityName: '{{counterparty_name}}' },
          },
          requiresHumanApproval: false,
          onError: 'retry',
          maxRetries: 2,
          connectorId: mcpConnId,
        },
        {
          id: createId('bps'),
          order: 4,
          title: 'Evaluate Combined MCP Tool Intelligence',
          description: 'Synthesizes MT103 parse, FX exposure, and sanctions score into an action decision.',
          capability: 'llm.reason',
          actionParams: {
            objective: 'Synthesize MCP SWIFT parse, FX conversion, and sanctions screening results',
            referenceId: '{{reference_id}}',
            thresholdAmount: 25000,
          },
          requiresHumanApproval: false,
          onError: 'skip',
          maxRetries: 1,
        },
        {
          id: createId('bps'),
          order: 5,
          title: 'Record Episodic Screening Memory',
          description: 'Reads/persists MCP tool screening summary into agent long-term memory.',
          capability: 'memory.ops',
          actionParams: {
            operation: 'write',
            key: 'last_mcp_wire_screened',
            value: 'Wire {{reference_id}} ({{counterparty_name}}) processed via live MCP tool suite',
            kind: 'episodic',
          },
          requiresHumanApproval: false,
          onError: 'skip',
          maxRetries: 1,
        },
        {
          id: createId('bps'),
          order: 6,
          title: 'Dispatch MCP Intelligence Summary',
          description: 'Notifies Treasury Ops with structured MCP results.',
          capability: 'notify.user',
          actionParams: {
            channel: '#mcp-swift-ops',
            severity: 'info',
            message: 'MCP Specialist completed MT103/FX/Sanctions chain for {{reference_id}}.',
          },
          requiresHumanApproval: false,
          onError: 'skip',
          maxRetries: 1,
          connectorId: findConnId('notify.user'),
        },
      ];
      break;
    }

    case 'multi_agent_supervisor': {
      persona = {
        role: 'Multi-Agent Operations Supervisor',
        tone: 'Executive, Decisive & Governance-First',
        communicationStyle: 'Orchestrates specialist worker agents with strict delegation depth limits and unified audit trails.',
      };
      inputs = [
        {
          name: 'objective',
          label: 'Supervisor Mission Objective',
          type: 'string',
          description: 'End-to-end operational objective to decompose and delegate.',
          exampleValue: 'Investigate wire WR-88412 variance and verify sanctions & FX exposure via specialist worker',
          required: true,
          source: 'inferred',
        },
        {
          name: 'reference_id',
          label: 'Reference ID',
          type: 'string',
          description: 'Reference passed through to delegated specialist agent.',
          exampleValue: 'WR-88412',
          required: false,
          source: 'inferred',
        },
      ];
      blueprint = [
        {
          id: createId('bps'),
          order: 1,
          title: 'Consult Multi-Agent Delegation Playbook',
          description: 'Retrieves delegation routing and governance boundaries from Knowledge Base.',
          capability: 'knowledge.search',
          actionParams: { query: '{{objective}}', topK: 3 },
          requiresHumanApproval: false,
          onError: 'skip',
          maxRetries: 1,
        },
        {
          id: createId('bps'),
          order: 2,
          title: 'Decompose Objective & Select Specialist Agent',
          description: 'Evaluates task scope and prepares bounded inputs for child agent execution.',
          capability: 'llm.reason',
          actionParams: {
            objective: '{{objective}}',
            referenceId: '{{reference_id}}',
          },
          requiresHumanApproval: false,
          onError: 'retry',
          maxRetries: 1,
        },
        {
          id: createId('bps'),
          order: 3,
          title: 'Delegate Sub-Task to Specialist Worker Agent',
          description: 'Launches real nested child AgentRun with recursion guard (depth <= 2).',
          capability: 'agent.delegate',
          actionParams: {
            targetAgentId: payload.delegateAgentId ?? '',
            taskPrompt: '{{objective}}',
            childInputs: {
              reference_id: '{{reference_id}}',
              query: '{{objective}}',
            },
          },
          requiresHumanApproval: false,
          onError: 'abort',
          maxRetries: 1,
        },
        {
          id: createId('bps'),
          order: 4,
          title: 'Synthesize Multi-Agent Executive Report',
          description: 'Publishes unified supervisor report combining parent planning and child execution results.',
          capability: 'notify.user',
          actionParams: {
            channel: '#supervisor-command',
            severity: 'info',
            message: 'Supervisor completed delegated workflow for {{reference_id}}.',
          },
          requiresHumanApproval: false,
          onError: 'skip',
          maxRetries: 1,
          connectorId: findConnId('notify.user'),
        },
      ];
      break;
    }

    case 'desktop_rpa': {
      trigger = {
        type: 'schedule',
        description: 'Dispatches VDI robot batch weekdays at 08:30',
        cronExpression: '30 8 * * 1-5',
        enabled: true,
      };
      inputs = [
        {
          name: 'target_app',
          label: 'Legacy Desktop Application',
          type: 'string',
          description: 'Thick-client ERP or VDI terminal window title.',
          exampleValue: 'SAP GUI Treasury Terminal',
          required: true,
          source: 'inferred',
        },
        {
          name: 'reference_id',
          label: 'Batch / Document Reference',
          type: 'string',
          description: 'Identifier entered into the desktop terminal.',
          exampleValue: 'DOC-2026-9910',
          required: true,
          source: 'inferred',
        },
        {
          name: 'transaction_amount',
          label: 'Transaction Amount (USD)',
          type: 'number',
          description: 'Amount verified on mobile biometric approval card.',
          exampleValue: '12400',
          required: false,
          source: 'inferred',
        },
      ];
      blueprint = [
        {
          id: createId('bps'),
          order: 1,
          title: 'Enqueue Desktop UIA / VDI Worker Job',
          description: 'Queues a real DesktopWorkerJob in SQLite for Windows UIA / Electron desktop workers.',
          capability: 'desktop.action',
          actionParams: {
            appName: '{{target_app}}',
            targetElement: 'Treasury Batch Entry Window',
            lookupValue: '{{reference_id}}',
            action: 'enter_and_verify_batch',
          },
          requiresHumanApproval: false,
          onError: 'ask_human',
          maxRetries: 1,
          connectorId: findConnId('desktop.action', 'VDI'),
        },
        {
          id: createId('bps'),
          order: 2,
          title: 'Coordinate Mobile Biometric Officer Confirmation',
          description: 'Issues mobile bridge verification payload for officer tap confirmation.',
          capability: 'mobile.action',
          actionParams: {
            appName: 'Meridian Biometric Approver',
            referenceId: '{{reference_id}}',
            amount: '{{transaction_amount}}',
            verificationMode: 'FIDO2 Biometric Push',
          },
          requiresHumanApproval: false,
          onError: 'ask_human',
          maxRetries: 1,
          connectorId: findConnId('mobile.action'),
        },
        {
          id: createId('bps'),
          order: 3,
          title: 'Archive RPA Execution Evidence',
          description: 'Persists execution manifest for VDI audit records.',
          capability: 'fs.read_write',
          actionParams: {
            operation: 'archive_evidence',
            filePath: 'vdi-runs/{{reference_id}}-trace.json',
            referenceId: '{{reference_id}}',
          },
          requiresHumanApproval: false,
          onError: 'skip',
          maxRetries: 1,
          connectorId: findConnId('fs.read_write'),
        },
        {
          id: createId('bps'),
          order: 4,
          title: 'Notify Desktop Ops Channel',
          description: 'Posts queued VDI job and mobile verification status.',
          capability: 'notify.user',
          actionParams: {
            channel: '#desktop-rpa-pool',
            severity: 'info',
            message: 'Desktop RPA job dispatched for {{target_app}} (Ref {{reference_id}}).',
          },
          requiresHumanApproval: false,
          onError: 'skip',
          maxRetries: 1,
          connectorId: findConnId('notify.user'),
        },
      ];
      break;
    }
  }

  const tools = buildToolsForBlueprint(blueprint, connectors);
  const spec: AgentSpec = {
    id: createId('agt'),
    sessionId: 'universal',
    name,
    codename: slugify(name),
    tagline: template.tagline,
    description,
    archetype: payload.archetype,
    avatarColor: ARCHETYPE_COLORS[payload.archetype],
    avatarInitials: makeInitials(name),
    version: 1,
    status: 'active',
    environment: 'draft',
    createdBy: actor.name,
    targetPlatform,
    persona,
    systemPrompt: `You are ${name} (${persona.role}), an enterprise AI Agent built on Echoform Universal Runtime (archetype: ${payload.archetype}).\n\nMISSION:\n${description}\n\nOPERATING PRINCIPLES:\n- Honor Four-Eyes Maker-Checker dual-control policies and egress allowlists.\n- Ground answers in indexed Knowledge Base citations and Long-Term Memory rules.\n- Produce structured, audit-ready JSON evidence for every action.`,
    trigger,
    inputs,
    tools,
    blueprint,
    guardrails: [
      'Enforce Four-Eyes Maker-Checker separation of duties on high-risk actions and variances >= $25,000.',
      'Validate all external outbound URLs through Echoform SSRF Guard and connector domain allowlists.',
      'Never log raw decrypted credentials, API keys, or webhook secrets.',
      'Record every tool call, delegation, and approval into the SHA-256 hash-chained audit ledger.',
    ],
    edgeCaseRules: [
      {
        condition: 'External MCP server or HTTP target times out or returns 5xx',
        action: 'Retry with bounded timeout and surface structured diagnostic artifact without leaking secrets.',
      },
      {
        condition: 'Variance exceeds $25,000 policy cap or sanctions screening returns REVIEW_REQUIRED',
        action: 'Pause immediately at Maker-Checker approval checkpoint and alert Compliance.',
      },
    ],
    successCriteria: [
      `All ${blueprint.length} blueprint step(s) complete cleanly with structured audit artifacts.`,
      'Zero security, SSRF, or egress policy violations.',
    ],
    providerUsed: 'local',
    createdAt: ts,
    updatedAt: ts,
  };

  const saved = await db.saveAgent(spec);

  // Seed starter Knowledge Base docs & Long-Term Memories for knowledge-centric archetypes
  await seedStarterKnowledgeAndMemory(db, saved, actor);

  await appendAudit(db, {
    actorId: actor.id,
    actorName: actor.name,
    actorRole: actor.role,
    appSource: 'workforce',
    action: 'agent.created_universal',
    resourceType: 'agent',
    resourceId: saved.id,
    summary: `Created Universal AI Agent "${saved.name}" (archetype=${payload.archetype}, ${saved.blueprint.length} steps).`,
    outcome: 'success',
    metadata: {
      archetype: payload.archetype,
      codename: saved.codename,
      capabilities: template.capabilities,
      delegateAgentId: payload.delegateAgentId,
    },
  });

  return saved;
}

async function seedStarterKnowledgeAndMemory(
  db: ClonerDatabase,
  agent: AgentSpec,
  actor: ActorContext
): Promise<void> {
  const seedDocs: Array<{ title: string; sourceType: 'sop' | 'policy'; content: string }> = [];
  const seedMemories: Array<{ key: string; value: string; kind: 'rule' | 'fact' | 'preference' }> =
    [];

  if (
    agent.archetype === 'conversational_rag' ||
    agent.archetype === 'autonomous_react' ||
    agent.archetype === 'workflow_ops'
  ) {
    seedDocs.push(
      {
        title: 'Meridian Treasury Dual-Control & Wire Variance SOP (v4.2)',
        sourceType: 'sop',
        content: [
          'Section 1 — Dual-Control Threshold: Any SWIFT MT103 Nostro settlement variance equal to or greater than $25,000 USD requires an immediate HOLD in CoreBank Nostro Ledger and independent Four-Eyes Checker countersignature before external escalation or release.',
          'Section 2 — Fedwire Cutoff Window: Same-day USD Fedwire settlements must be reconciled and escalated before 16:30 EST. Unreconciled breaks after 15:30 EST are classified as HIGH cutoff risk.',
          'Section 3 — Minor FX Lifting Fees: Intermediary correspondent lifting fees below $500 USD (such as $150 FX fees) may be logged as OPEN_VARIANCE without halting same-day clearing unless sanctions flags appear.',
          'Section 4 — Approved Escalation Egress: Outbound emails are strictly restricted to meridianbank.internal, meridianbank.example, apex-industrial.de, and treasury-ops.example.',
        ].join('\n\n'),
      },
      {
        title: 'OFAC / EU / UN Sanctions & Tier-2 Compliance Filing Policy',
        sourceType: 'policy',
        content: [
          'Every high-variance wire exception (>= $25,000) must include a timestamped sanctions screening audit reference covering OFAC-SDN, EU-CFSP, and UN-SC-1267 watchlists.',
          'If sanctions screening returns REVIEW_REQUIRED, the operations analyst must immediately freeze the wire, notify AML Tier-2 Compliance, and prohibit automated release.',
          'All case filings must attach the CoreBank Hold Reference (HLD-2026-XXXX) and reconciled variance figure.',
        ].join('\n\n'),
      }
    );
    seedMemories.push(
      {
        key: 'rule_dual_control_cap',
        value: 'Always require independent Checker or Admin approval when wire variance is >= $25,000 USD.',
        kind: 'rule',
      },
      {
        key: 'fact_fedwire_cutoff',
        value: 'Same-day USD Fedwire settlement cutoff is 16:30 EST.',
        kind: 'fact',
      }
    );
  }

  if (agent.archetype === 'mcp_specialist') {
    seedDocs.push({
      title: 'Echoform MCP Tool Suite Reference (SWIFT / FX / Sanctions)',
      sourceType: 'sop',
      content: [
        'Tool 1 — swift_parse_mt103: Parses raw MT103 blocks or wireRef IDs (e.g., WR-88412) into senderBic, instructedAmount, settledAmount, varianceAmount, and cutoffRisk.',
        'Tool 2 — fx_convert_currency: Computes mid-market USD/EUR/GBP/AED/SAR/CHF/JPY conversions including the 12 bps institutional treasury fee breakdown.',
        'Tool 3 — sanctions_screen_entity: Screens legal entity names against simulated OFAC/EU/UN lists returning CLEAR or REVIEW_REQUIRED with an audit reference.',
      ].join('\n\n'),
    });
    seedMemories.push({
      key: 'rule_mcp_screen_before_release',
      value: 'Always invoke sanctions_screen_entity before recommending wire settlement release.',
      kind: 'rule',
    });
  }

  if (agent.archetype === 'multi_agent_supervisor') {
    seedDocs.push({
      title: 'Multi-Agent Delegation & Recursion Governance Playbook',
      sourceType: 'policy',
      content: [
        'Supervisors may delegate bounded operational sub-tasks to active specialist worker agents (such as MCP Specialist, Data Analyst, or Wire Workflow Ops agents).',
        'Cycle Protection Policy: Nested delegation depth must never exceed 2 levels, and self-delegation is strictly prohibited.',
        'Every delegated child run inherits the initiating operator identity and is linked in the SHA-256 hash-chained audit ledger.',
      ].join('\n\n'),
    });
    seedMemories.push({
      key: 'rule_max_delegation_depth',
      value: 'Enforce maximum delegation depth of 2 hops and never self-delegate.',
      kind: 'rule',
    });
  }

  for (const doc of seedDocs) {
    await db.addKnowledgeDoc({
      agentId: agent.id,
      title: doc.title,
      sourceType: doc.sourceType,
      content: doc.content,
      chunkCount: Math.max(1, chunkDocument(doc.content).length),
      createdBy: actor.name,
    });
  }

  for (const mem of seedMemories) {
    await db.upsertAgentMemory({
      agentId: agent.id,
      key: mem.key,
      value: mem.value,
      kind: mem.kind,
      updatedBy: actor.name,
    });
  }
}
