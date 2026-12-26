import crypto from 'node:crypto';
import nodemailer from 'nodemailer';
import { z } from 'zod';
import type {
  AgentBlueprintStep,
  AgentMemoryItem,
  AgentRun,
  AgentSpec,
  DesktopWorkerJob,
  EnterpriseConnector,
  RunArtifact,
  RunStepLog,
  SandboxWireRecord,
  UserRole,
} from '@cloner/shared';
import { ClonerDatabase, createId, type InternalSettings } from '../db/database.js';
import { dispatchDemoMcpJsonRpc } from '../routes/mcpDemo.js';
import { DEFAULT_ACTOR, HttpError, type ActorContext } from './actorContext.js';
import { findBestConnectorForCapability } from './agentSynthesizer.js';
import { callStructuredAI, getEffectiveProvider } from './aiProviders.js';
import { appendAudit } from './auditService.js';
import { runRealBrowserStep } from './browserRunner.js';
import { searchKnowledge } from './knowledgeService.js';
import { callMcpTool } from './mcpClient.js';
import { runIsolatedTransform } from './sandboxWorker.js';
import {
  assertSafeOutboundUrl,
  assertSafeOutboundUrlAsync,
} from './securityMiddleware.js';
import { resolveConnectorSecret } from './vaultResolver.js';
import { extractOutlookIntent } from './workflowAnalyzer.js';

export { HttpError };

export const DEFAULT_RUN_TIMEOUT_MS = (() => {
  const raw = Number(process.env.ECHOFORM_RUN_TIMEOUT_MS);
  return Number.isFinite(raw) && raw >= 5_000 ? Math.round(raw) : 5 * 60_000;
})();

const llmReasonDecisionSchema = z.object({
  decision: z.string().trim().min(1).max(200),
  rationale: z.string().max(2000).optional(),
  confidence: z.number().min(0).max(1).optional(),
});

export interface RunExecutionOptions {
  delegationDepth?: number;
  parentRunId?: string;
  timeoutMs?: number;
}

interface ExecutionContext {
  inputs: Record<string, unknown>;
  stepOutputs: Record<string, unknown>;
}

function hydrateContextFromCompletedSteps(
  priorSteps: RunStepLog[],
  stepOutputs: Record<string, unknown>,
  inputs: Record<string, unknown>
): void {
  for (const s of priorSteps) {
    if (s.status !== 'completed') continue;
    if (s.outputSummary) {
      stepOutputs[`step_${s.order}_summary`] = s.outputSummary;
      stepOutputs[s.stepId] = s.outputSummary;
    }
    for (const art of s.artifacts ?? []) {
      if (art.type !== 'json') continue;
      try {
        const parsed = JSON.parse(art.content) as Record<string, unknown>;
        const extracted =
          (parsed.extractedMessage as Record<string, unknown> | undefined) ?? parsed;
        const wireRef =
          extracted.wireRef ?? parsed.wireRef ?? extracted.referenceId ?? parsed.referenceId;
        if (typeof wireRef === 'string' && wireRef.trim()) {
          stepOutputs.wire_ref = wireRef.trim();
          stepOutputs.reference_id = wireRef.trim();
          if (!inputs.reference_id) inputs.reference_id = wireRef.trim();
        }
        const counterparty = extracted.counterparty ?? parsed.counterparty;
        if (typeof counterparty === 'string' && counterparty.trim()) {
          stepOutputs.counterparty_name = counterparty.trim();
          if (!inputs.counterparty_name) inputs.counterparty_name = counterparty.trim();
        }
        const instructed = extracted.instructedAmount ?? parsed.instructedAmount;
        if (typeof instructed === 'number') {
          stepOutputs.instructed_amount = instructed;
        }
        const settled = extracted.settledAmount ?? parsed.settledAmount;
        if (typeof settled === 'number') {
          stepOutputs.settled_amount = settled;
        }
        const variance = extracted.varianceAmount ?? parsed.varianceAmount;
        if (typeof variance === 'number') {
          stepOutputs.variance_amount = variance;
        }
        const holdRef = parsed.holdReference ?? extracted.holdReference;
        if (typeof holdRef === 'string' && holdRef.trim()) {
          stepOutputs.hold_reference = holdRef.trim();
        }
        const caseId = parsed.caseId ?? extracted.caseId;
        if (typeof caseId === 'string' && caseId.trim()) {
          stepOutputs.case_id = caseId.trim();
        }
      } catch {
        // Ignore non-JSON artifacts
      }
    }
  }
}

function buildEffectiveContext(
  agent: AgentSpec,
  rawInputs: Record<string, unknown>,
  priorSteps: RunStepLog[],
  persistedStepOutputs?: Record<string, unknown>
): ExecutionContext {
  const inputs: Record<string, unknown> = {};
  for (const specInput of agent.inputs) {
    if (rawInputs[specInput.name] !== undefined && rawInputs[specInput.name] !== '') {
      inputs[specInput.name] = rawInputs[specInput.name];
    } else if (specInput.exampleValue !== undefined) {
      inputs[specInput.name] =
        specInput.type === 'number' && !Number.isNaN(Number(specInput.exampleValue))
          ? Number(specInput.exampleValue)
          : specInput.exampleValue;
    }
  }
  for (const [k, v] of Object.entries(rawInputs)) {
    if (v !== undefined && v !== '') {
      inputs[k] = v;
    }
  }

  // Restore full persisted stepOutputs first, then layer any legacy artifact hydration
  const stepOutputs: Record<string, unknown> = {};
  hydrateContextFromCompletedSteps(priorSteps, stepOutputs, inputs);
  if (persistedStepOutputs && typeof persistedStepOutputs === 'object') {
    Object.assign(stepOutputs, persistedStepOutputs);
    if (typeof persistedStepOutputs.wire_ref === 'string' && !inputs.reference_id) {
      inputs.reference_id = persistedStepOutputs.wire_ref;
    }
    if (typeof persistedStepOutputs.counterparty_name === 'string' && !inputs.counterparty_name) {
      inputs.counterparty_name = persistedStepOutputs.counterparty_name;
    }
  }

  return { inputs, stepOutputs };
}

function resolveContextKey(key: string, ctx: ExecutionContext): unknown {
  if (ctx.stepOutputs[key] !== undefined && ctx.stepOutputs[key] !== null) {
    return ctx.stepOutputs[key];
  }
  if (ctx.inputs[key] !== undefined && ctx.inputs[key] !== null) {
    return ctx.inputs[key];
  }
  return undefined;
}

function resolveOperand(raw: string, ctx: ExecutionContext): unknown {
  const trimmed = raw.trim();
  const absMatch = trimmed.match(/^abs\((.+)\)$/i);
  if (absMatch) {
    const inner = resolveOperand(absMatch[1], ctx);
    const num = Number(inner);
    return Number.isFinite(num) ? Math.abs(num) : Number.NaN;
  }
  const tplMatch = trimmed.match(/^\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}$/);
  if (tplMatch) {
    return resolveContextKey(tplMatch[1], ctx);
  }
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (trimmed === 'null') return null;
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return Number(trimmed);
  const direct = resolveContextKey(trimmed, ctx);
  if (direct !== undefined) return direct;
  return trimmed;
}

/**
 * Evaluates a structured blueprint step `condition`.
 * Supports: `true`, `false`, `never`, `skip`, `!{{var}}`, `{{var}}`, `exists(var)`,
 * and binary comparisons (`==`, `===`, `!=`, `!==`, `>=`, `<=`, `>`, `<`) with `abs(...)`.
 * Free-form advisory prose (e.g. `"Apply policy: ..."`) passes through as true.
 */
export function evaluateStepCondition(
  condition: string | undefined,
  ctx: ExecutionContext
): { shouldRun: boolean; reason?: string } {
  if (!condition || !condition.trim()) return { shouldRun: true };
  const expr = condition.trim();
  const lower = expr.toLowerCase();

  if (lower === 'false' || lower === 'never' || lower === 'skip') {
    return { shouldRun: false, reason: `literal "${expr}"` };
  }
  if (lower === 'true' || lower === 'always') {
    return { shouldRun: true };
  }

  const existsMatch = expr.match(/^(!?)\s*exists\(\s*([a-zA-Z0-9_.-]+)\s*\)$/i);
  if (existsMatch) {
    const negate = existsMatch[1] === '!';
    const val = resolveContextKey(existsMatch[2], ctx);
    const present = val !== undefined && val !== null && String(val).trim() !== '';
    const result = negate ? !present : present;
    return {
      shouldRun: result,
      reason: result ? undefined : `exists(${existsMatch[2]}) is ${present}`,
    };
  }

  const cmpMatch = expr.match(/^(.+?)\s*(===|!==|==|!=|>=|<=|>|<)\s*(.+)$/);
  if (cmpMatch) {
    const lhs = resolveOperand(cmpMatch[1], ctx);
    const op = cmpMatch[2];
    const rhs = resolveOperand(cmpMatch[3], ctx);

    const lhsNum = typeof lhs === 'number' ? lhs : Number(lhs);
    const rhsNum = typeof rhs === 'number' ? rhs : Number(rhs);
    const bothNumeric =
      lhs !== '' &&
      rhs !== '' &&
      lhs !== null &&
      rhs !== null &&
      lhs !== undefined &&
      rhs !== undefined &&
      typeof lhs !== 'boolean' &&
      typeof rhs !== 'boolean' &&
      Number.isFinite(lhsNum) &&
      Number.isFinite(rhsNum);

    let ok = false;
    switch (op) {
      case '==':
      case '===':
        ok = bothNumeric ? lhsNum === rhsNum : String(lhs ?? '') === String(rhs ?? '');
        break;
      case '!=':
      case '!==':
        ok = bothNumeric ? lhsNum !== rhsNum : String(lhs ?? '') !== String(rhs ?? '');
        break;
      case '>=':
        ok = bothNumeric && lhsNum >= rhsNum;
        break;
      case '<=':
        ok = bothNumeric && lhsNum <= rhsNum;
        break;
      case '>':
        ok = bothNumeric && lhsNum > rhsNum;
        break;
      case '<':
        ok = bothNumeric && lhsNum < rhsNum;
        break;
    }
    return {
      shouldRun: ok,
      reason: ok ? undefined : `${String(lhs)} ${op} ${String(rhs)} is false`,
    };
  }

  const singleVarMatch = expr.match(/^(!?)\s*\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}$/);
  if (singleVarMatch) {
    const negate = singleVarMatch[1] === '!';
    const val = resolveContextKey(singleVarMatch[2], ctx);
    const truthy =
      val !== undefined &&
      val !== null &&
      val !== false &&
      val !== 0 &&
      String(val).trim() !== '' &&
      String(val).trim().toLowerCase() !== 'false';
    const result = negate ? !truthy : truthy;
    return {
      shouldRun: result,
      reason: result ? undefined : `${singleVarMatch[2]}=${String(val)}`,
    };
  }

  // Advisory prose (e.g. "Apply policy: ...") — do not block execution
  return { shouldRun: true };
}

function isNonRetryableError(err: unknown): boolean {
  if (err instanceof HttpError) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /SSRF Guard|Cycle protection|depth limit|Policy Blocked|Egress Policy|Four-Eyes|not configured|missing a target URL/i.test(
    msg
  );
}

async function runWithDeadline<T>(promise: Promise<T>, deadlineMs: number): Promise<T> {
  const remaining = deadlineMs - Date.now();
  if (remaining <= 0) {
    throw new Error('Run execution deadline exceeded.');
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error('Run execution deadline exceeded.'));
        }, remaining);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref();
  });
}

function interpolateString(template: string, ctx: ExecutionContext): string {
  return template.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_match, key: string) => {
    if (ctx.inputs[key] !== undefined && ctx.inputs[key] !== null) {
      return String(ctx.inputs[key]);
    }
    if (ctx.stepOutputs[key] !== undefined && ctx.stepOutputs[key] !== null) {
      return String(ctx.stepOutputs[key]);
    }
    return `{{${key}}}`;
  });
}

function interpolateValue(value: unknown, ctx: ExecutionContext): unknown {
  if (typeof value === 'string') {
    return interpolateString(value, ctx);
  }
  if (Array.isArray(value)) {
    return value.map((item) => interpolateValue(item, ctx));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = interpolateValue(v, ctx);
    }
    return out;
  }
  return value;
}

function parseNumeric(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && !Number.isNaN(value)) return value;
  if (typeof value === 'string') {
    const cleaned = value.replace(/[^0-9.-]/g, '');
    const parsed = Number(cleaned);
    if (!Number.isNaN(parsed) && cleaned.length > 0) return parsed;
  }
  return fallback;
}

function extractWireRefCandidate(
  resolvedParams: Record<string, unknown>,
  ctx: ExecutionContext
): string | undefined {
  const rawCandidates: unknown[] = [
    ctx.stepOutputs.wire_ref,
    ctx.inputs.wire_ref,
    resolvedParams.wireRef,
    resolvedParams.referenceId,
    resolvedParams.lookupValue,
    resolvedParams.searchFilter,
    ctx.inputs.reference_id,
    ctx.inputs.item_identifier,
  ];
  if (resolvedParams.fields && typeof resolvedParams.fields === 'object') {
    const f = resolvedParams.fields as Record<string, unknown>;
    rawCandidates.push(f.wireRef, f.referenceId);
  }
  for (const candidate of rawCandidates) {
    if (typeof candidate !== 'string') continue;
    const match = candidate.match(/\b(WR-\d+)\b/i);
    if (match?.[1]) return match[1].toUpperCase();
  }
  for (const candidate of rawCandidates) {
    if (typeof candidate === 'string' && candidate.trim() && !candidate.includes('{{')) {
      return candidate.trim();
    }
  }
  return undefined;
}

function extractEmailsFromField(raw: unknown): string[] {
  if (typeof raw !== 'string') return [];
  const matches = raw.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g);
  return matches ? matches.map((m) => m.trim().toLowerCase()) : [];
}

function enrichEmailBody(
  baseBody: string,
  ctx: ExecutionContext,
  wire: SandboxWireRecord | null
): string {
  const extras: string[] = [];
  if (wire) {
    extras.push(
      `Live CoreBank Record: ${wire.wireRef} | Counterparty: ${wire.counterparty} | Instructed: $${wire.instructedAmount.toLocaleString(
        'en-US'
      )} | Settled: $${wire.settledAmount.toLocaleString(
        'en-US'
      )} | Variance: $${wire.varianceAmount.toLocaleString('en-US')} | Status: ${wire.status}`
    );
  }
  if (ctx.stepOutputs.hold_reference) {
    extras.push(`CoreBank Hold Reference: ${String(ctx.stepOutputs.hold_reference)}`);
  }
  if (ctx.stepOutputs.case_id) {
    extras.push(`Compliance Exception Case: ${String(ctx.stepOutputs.case_id)}`);
  }
  if (extras.length === 0) return baseBody;
  return `${baseBody}\n\n--- Echoform Live Bank-Ops Evidence ---\n${extras.join('\n')}`;
}

function formatEmailPreview(
  params: Record<string, unknown>,
  smtpFrom?: string,
  enrichedBody?: string
): string {
  const from = smtpFrom || 'echoform-ops@meridianbank.internal';
  const to = String(params.to ?? 'wire-compliance@meridianbank.internal');
  const cc = params.cc ? String(params.cc) : '';
  const subject = String(params.subject ?? 'Operational Escalation Notice');
  const body = enrichedBody ?? String(params.body ?? 'Automated workflow notification.');
  return [
    `From: ${from}`,
    `To: ${to}`,
    cc ? `CC: ${cc}` : '',
    `Subject: ${subject}`,
    `Date: ${new Date().toUTCString()}`,
    `------------------------------------------------------------`,
    body,
  ]
    .filter(Boolean)
    .join('\n');
}

export function isMeridianSandboxContext(
  agent: AgentSpec,
  step: AgentBlueprintStep,
  resolvedParams: Record<string, unknown>,
  ctx: ExecutionContext,
  connector?: EnterpriseConnector
): boolean {
  if (connector?.endpointUrl?.startsWith('sandbox://')) {
    return true;
  }
  const wireCandidate = extractWireRefCandidate(resolvedParams, ctx);
  if (wireCandidate && /^WR-\d+$/i.test(wireCandidate)) {
    return true;
  }
  const contextText = `${agent.name} ${agent.description} ${step.title} ${step.description}`;
  return /\b(meridian|core\s?bank(?:ing)?|wire|nostro|swift\s*mt103)\b/i.test(contextText);
}

function isOutlookComParams(params: Record<string, unknown>): boolean {
  return (
    params.automationStrategy === 'outlook_com' ||
    (typeof params.outlookAction === 'string' && params.outlookAction.trim().length > 0)
  );
}

function buildDesktopAutomationScript(
  step: AgentBlueprintStep,
  params: Record<string, unknown>,
  wire?: SandboxWireRecord | null,
  executionMode: 'dry_run' | 'live' = 'dry_run'
): string {
  const isOutlookCom = isOutlookComParams(params);
  const appName = String(params.appName ?? (isOutlookCom ? 'Outlook Desktop' : 'CoreBank Desktop'));
  const target = String(
    params.targetElement ?? (isOutlookCom ? 'Outlook Desktop Mailbox' : 'Nostro Settlement Ledger')
  );
  const lookup = wire?.wireRef ?? String(params.lookupValue ?? '');
  const actionStr = String(params.outlookAction ?? params.action ?? step.title);
  const shouldType = isOutlookCom
    ? false
    : typeof params.shouldType === 'boolean'
      ? params.shouldType
      : actionStr === 'type' ||
        actionStr === 'copy_paste' ||
        (typeof params.inputValue === 'string' && params.inputValue.trim().length > 0);
  const inputValue = shouldType
    ? typeof params.inputValue === 'string' && params.inputValue.trim()
      ? params.inputValue.trim()
      : lookup || undefined
    : undefined;

  const strOpt = (val: unknown): string | undefined =>
    typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined;
  const boolOpt = (val: unknown): boolean | undefined =>
    typeof val === 'boolean' ? val : undefined;

  const automationStrategy = strOpt(params.automationStrategy) ?? (isOutlookCom ? 'outlook_com' : undefined);
  const outlookAction = strOpt(params.outlookAction);
  const senderQuery = strOpt(params.senderQuery);
  const subjectQuery = strOpt(params.subjectQuery);
  const sourceFolder = strOpt(params.sourceFolder) ?? (isOutlookCom ? 'Inbox' : undefined);
  const targetFolder = strOpt(params.targetFolder);
  const createFolderIfMissing = boolOpt(params.createFolderIfMissing);
  const openAfterMove = boolOpt(params.openAfterMove);
  const moveAll = boolOpt(params.moveAll);
  const autoSend = boolOpt(params.autoSend);
  const replyBody = strOpt(params.replyBody);
  const recipient = strOpt(params.recipient);

  const rpaSpec = {
    executionMode,
    appName,
    automationStrategy,
    outlookAction,
    senderQuery,
    subjectQuery,
    sourceFolder,
    targetFolder,
    createFolderIfMissing,
    openAfterMove,
    moveAll,
    autoSend,
    replyBody,
    recipient,
    processName: strOpt(params.processName),
    windowTitle: strOpt(params.windowTitle),
    targetElement: target,
    action: actionStr,
    shouldType,
    inputValue,
    hotkey: strOpt(params.keyboardShortcut ?? params.hotkey),
    lookupValue: isOutlookCom ? undefined : lookup || undefined,
  };

  if (isOutlookCom) {
    return `# ECHOFORM_RPA_SPEC: ${JSON.stringify(rpaSpec)}
# Classic Outlook Desktop COM Automation Plan (Echoform Runtime)
# Target App: ${appName}
# Outlook Action: ${outlookAction ?? 'read_email'}
# Source Folder: ${sourceFolder ?? 'Inbox'}${targetFolder ? `\n# Target Folder: ${targetFolder}` : ''}${senderQuery ? `\n# Sender Query: ${senderQuery}` : ''}${subjectQuery ? `\n# Subject Query: ${subjectQuery}` : ''}

# --- Windows Classic Outlook Desktop (MAPI COM) ---
# Attaches to Outlook.Application via GetActiveObject/ComObject and executes "${outlookAction ?? 'read_email'}" directly against the active Outlook profile.
`;
  }

  return `# ECHOFORM_RPA_SPEC: ${JSON.stringify(rpaSpec)}
# Cross-Platform Desktop UI Automation Plan (Echoform Runtime)
# Target App: ${appName}
# Element: ${target}
# Action: ${String(params.action ?? step.title)}
${wire ? `# CoreBank Live Wire: ${wire.wireRef} | ${wire.counterparty} | Variance: $${wire.varianceAmount.toLocaleString('en-US')} | Status: ${wire.status}` : ''}

# --- Windows (PowerShell UI Automation / FlaUI) ---
$app = Get-Process | Where-Object { $_.MainWindowTitle -like "*${appName.split(' ')[0]}*" } | Select-Object -First 1
if (-not $app) { Start-Process "${appName}" }
# Focus "${target}", query "${lookup}", and place dual-control HOLD if variance exceeds policy cap.

# --- macOS (AppleScript / System Events) ---
# tell application "${appName}" to activate
# tell application "System Events" to keystroke "${lookup}"
`;
}

function buildMobileAutomationScript(
  step: AgentBlueprintStep,
  params: Record<string, unknown>
): string {
  const appName = String(params.appName ?? 'Mobile Approval App');
  const refId = String(params.referenceId ?? 'REF-001');
  const amount = String(params.amount ?? '0');
  return `# Mobile Bridge Automation Plan (ADB / iOS WebDriverAgent)
# Target App: ${appName}
# Reference: ${refId} | Amount: $${amount}
# Step: ${step.title}

# Android ADB Sequence:
adb shell monkey -p com.enterprise.approval -c android.intent.category.LAUNCHER 1
adb shell input text "${refId}"
# Verify displayed approval card matches amount $${amount} before officer tap confirmation.
`;
}

function buildBrowserAutomationScript(
  step: AgentBlueprintStep,
  params: Record<string, unknown>,
  wire?: SandboxWireRecord | null
): string {
  const url = String(params.url ?? 'https://compliance.meridianbank.internal/portal/exceptions');
  const fields = JSON.stringify(
    wire
      ? {
          wireRef: wire.wireRef,
          counterparty: wire.counterparty,
          varianceAmount: wire.varianceAmount,
          holdReference: wire.holdReference ?? 'PENDING',
        }
      : (params.fields ?? {}),
    null,
    2
  );
  return `// Playwright Browser Automation Step — ${step.title}
await page.goto(${JSON.stringify(url)}, { waitUntil: 'networkidle' });
const payload = ${fields};
// Populate portal fields in "${String(params.appName ?? 'Compliance & Sanctions Portal')}" (${String(
    params.targetElement ?? 'Exception Case Form'
  )})
await page.waitForSelector('form, [role="main"]');
// Submit Tier-2 Compliance Exception Case after dual-control sign-off
`;
}

function runSpreadsheetReconciliation(
  params: Record<string, unknown>,
  ctx: ExecutionContext,
  policyThreshold: number
): { summary: string; artifact: RunArtifact; computed: Record<string, unknown> } {
  const threshold = parseNumeric(
    params.thresholdAmount ?? ctx.inputs.escalation_threshold,
    policyThreshold
  );
  const rawCsv = typeof ctx.inputs.csv_data === 'string' ? ctx.inputs.csv_data.trim() : '';

  if (rawCsv && rawCsv.includes('\n')) {
    const lines = rawCsv
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const headers = lines[0].split(',').map((h) => h.trim());
    const rows = lines.slice(1).map((line, idx) => {
      const cols = line.split(',').map((c) => c.trim());
      const rowObj: Record<string, string> = {};
      headers.forEach((h, i) => {
        rowObj[h] = cols[i] ?? '';
      });
      const expected = parseNumeric(rowObj.LedgerAmount ?? rowObj.Expected ?? cols[1], 0);
      const actual = parseNumeric(rowObj.StatementAmount ?? rowObj.Actual ?? cols[2], 0);
      const variance = Number((actual - expected).toFixed(2));
      const flagged = Math.abs(variance) >= threshold;
      return { row: idx + 1, ...rowObj, variance, flagged };
    });
    const flaggedRows = rows.filter((r) => r.flagged);
    const totalVariance = Number(
      rows.reduce((acc, r) => acc + Math.abs(r.variance), 0).toFixed(2)
    );
    const report = {
      workbook: String(params.workbook ?? 'reconciliation.csv'),
      totalRows: rows.length,
      flaggedCount: flaggedRows.length,
      totalAbsoluteVariance: totalVariance,
      policyThreshold: threshold,
      escalationRequired: totalVariance >= threshold || flaggedRows.length > 0,
      rows,
    };
    return {
      summary: `Reconciled ${rows.length} CSV rows in ${report.workbook}: ${flaggedRows.length} exception(s) detected (total variance $${totalVariance.toLocaleString('en-US')}).`,
      artifact: {
        label: `Reconciliation Ledger (${report.workbook})`,
        type: 'json',
        content: JSON.stringify(report, null, 2),
      },
      computed: report,
    };
  }

  const observedAmount = parseNumeric(
    params.observedAmount ?? ctx.inputs.transaction_amount,
    42_500
  );
  const ledgerAmount = parseNumeric(ctx.inputs.ledger_amount, observedAmount);
  const bankAmount = parseNumeric(ctx.inputs.bank_amount, 0);
  const variance =
    ctx.inputs.ledger_amount !== undefined && ctx.inputs.bank_amount !== undefined
      ? Number((ledgerAmount - bankAmount).toFixed(2))
      : observedAmount;
  const exceedsThreshold = Math.abs(variance) >= threshold;
  const referenceId = String(params.referenceId ?? ctx.inputs.reference_id ?? 'WR-88412');
  const workbook = String(params.workbook ?? 'Daily_Wire_Recon_Dec25.xlsx');

  const report = {
    workbook,
    referenceId,
    evaluatedVarianceUSD: variance,
    policyThresholdUSD: threshold,
    exceedsThreshold,
    status: exceedsThreshold ? 'EXCEPTION_ESCALATION_REQUIRED' : 'WITHIN_TOLERANCE',
    reconciledAt: new Date().toISOString(),
  };

  return {
    summary: `Reconciled ${workbook} for ${referenceId}: variance $${Math.abs(
      variance
    ).toLocaleString('en-US')} vs threshold $${threshold.toLocaleString('en-US')} → ${
      exceedsThreshold ? 'FLAGGED FOR ESCALATION' : 'WITHIN POLICY TOLERANCE'
    }.`,
    artifact: {
      label: `Spreadsheet Reconciliation Result (${workbook})`,
      type: 'json',
      content: JSON.stringify(report, null, 2),
    },
    computed: report,
  };
}

async function buildApprovalPreview(
  db: ClonerDatabase,
  step: AgentBlueprintStep,
  resolvedParams: Record<string, unknown>,
  settings: InternalSettings,
  ctx: ExecutionContext
): Promise<RunArtifact[]> {
  const isOutlookCom = isOutlookComParams(resolvedParams);
  const wireRef = isOutlookCom ? undefined : extractWireRefCandidate(resolvedParams, ctx);
  const liveWire = wireRef && /^WR-\d+$/i.test(wireRef) ? await db.getWire(wireRef) : null;

  switch (step.capability) {
    case 'email.send': {
      const enriched = enrichEmailBody(
        String(resolvedParams.body ?? 'Automated workflow escalation.'),
        ctx,
        liveWire
      );
      return [
        {
          label: 'Pending Email Draft (Awaiting Dual-Control Approval)',
          type: 'email_preview',
          content: formatEmailPreview(resolvedParams, settings.smtpFrom, enriched),
        },
      ];
    }
    case 'desktop.action':
      return [
        ...(liveWire
          ? [
              {
                label: `CoreBank Live Wire Snapshot (${liveWire.wireRef} — Proposed HOLD)`,
                type: 'json' as const,
                content: JSON.stringify(
                  {
                    proposedAction: 'PLACE_WIRE_HOLD (UNRECONCILED → HOLD_PLACED)',
                    wireRef: liveWire.wireRef,
                    counterparty: liveWire.counterparty,
                    accountNumber: liveWire.accountNumber,
                    instructedAmount: liveWire.instructedAmount,
                    settledAmount: liveWire.settledAmount,
                    varianceAmount: liveWire.varianceAmount,
                    currentStatus: liveWire.status,
                    cutoffWindow: liveWire.cutoffWindow,
                  },
                  null,
                  2
                ),
              },
            ]
          : []),
        {
          label: `Pending Desktop Action Plan (${String(resolvedParams.appName ?? (isOutlookCom ? 'Outlook Desktop' : 'CoreBank Desktop'))})`,
          type: 'script',
          content: buildDesktopAutomationScript(step, resolvedParams, liveWire),
        },
      ];
    case 'mobile.action':
      return [
        {
          label: `Pending Mobile Approval Action (${String(resolvedParams.appName ?? 'Mobile')})`,
          type: 'script',
          content: buildMobileAutomationScript(step, resolvedParams),
        },
      ];
    case 'browser.automate':
      return [
        {
          label: `Pending Compliance Portal Filing (${String(resolvedParams.appName ?? 'Compliance Portal')})`,
          type: 'json',
          content: JSON.stringify(
            liveWire
              ? {
                  portal: 'Meridian Compliance & Sanctions Portal',
                  wireRef: liveWire.wireRef,
                  counterparty: liveWire.counterparty,
                  varianceAmount: liveWire.varianceAmount,
                  holdReference: ctx.stepOutputs.hold_reference ?? liveWire.holdReference ?? 'PENDING',
                  proposedSeverity: Math.abs(liveWire.varianceAmount) >= 25_000 ? 'HIGH' : 'MEDIUM',
                  sanctionsScreen: 'OFAC / EU / UN Auto-Screen',
                }
              : resolvedParams,
            null,
            2
          ),
        },
      ];
    default:
      return [
        {
          label: `Pending Payload for "${step.title}"`,
          type: 'json',
          content: JSON.stringify(resolvedParams, null, 2),
        },
      ];
  }
}

function resolveStepConnector(
  bpStep: AgentBlueprintStep,
  resolvedParams: Record<string, unknown>,
  connectors: EnterpriseConnector[],
  agent?: AgentSpec,
  ctx?: ExecutionContext
): EnterpriseConnector | undefined {
  if (bpStep.connectorId) {
    const exact = connectors.find((c) => c.id === bpStep.connectorId);
    if (exact) return exact;
  }
  // Never auto-bind enterprise bank/VDI connectors to local Classic Outlook Desktop COM steps
  if (isOutlookComParams(resolvedParams)) {
    return undefined;
  }
  const appHint = String(resolvedParams.appName ?? resolvedParams.mailbox ?? resolvedParams.provider ?? '');
  if (bpStep.capability === 'email.read' && agent && ctx) {
    if (!isMeridianSandboxContext(agent, bpStep, resolvedParams, ctx, undefined)) {
      return findBestConnectorForCapability(bpStep.capability, connectors, appHint, {
        excludeSandbox: true,
      });
    }
  }
  return findBestConnectorForCapability(bpStep.capability, connectors, appHint);
}

async function evaluateObservedVariance(
  db: ClonerDatabase,
  resolvedParams: Record<string, unknown>,
  ctx: ExecutionContext
): Promise<number> {
  if (typeof ctx.stepOutputs.variance_amount === 'number') {
    return Math.abs(ctx.stepOutputs.variance_amount);
  }
  if (isOutlookComParams(resolvedParams)) {
    return 0;
  }
  const wireRef = extractWireRefCandidate(resolvedParams, ctx);
  if (wireRef && /^WR-\d+$/i.test(wireRef)) {
    const wire = await db.getWire(wireRef);
    if (wire) return Math.abs(wire.varianceAmount);
  }
  return Math.abs(
    parseNumeric(
      resolvedParams.observedAmount ??
        resolvedParams.evaluatedAmount ??
        ctx.inputs.transaction_amount,
      0
    )
  );
}

interface StepExecutionOutcome {
  outputSummary: string;
  artifacts: RunArtifact[];
  contextPatch?: Record<string, unknown>;
  awaitingWorkerJob?: DesktopWorkerJob;
}

async function executeStepCapability(
  db: ClonerDatabase,
  agent: AgentSpec,
  runId: string,
  step: AgentBlueprintStep,
  resolvedParams: Record<string, unknown>,
  mode: 'dry_run' | 'live',
  ctx: ExecutionContext,
  settings: InternalSettings,
  actor: ActorContext,
  connector?: EnterpriseConnector,
  options: RunExecutionOptions = {}
): Promise<StepExecutionOutcome> {
  const mcPolicy = await db.getPolicy('pol_maker_checker_wire');
  const policyThreshold = mcPolicy?.thresholdAmount ?? 25_000;

  switch (step.capability) {
    case 'email.read': {
      // Only use the Meridian Bank Exchange sandbox when this run is genuinely a Meridian/wire context.
      // Real user Outlook tasks dispatch directly to the Windows desktop worker via Outlook COM!
      if (!isMeridianSandboxContext(agent, step, resolvedParams, ctx, connector)) {
        const inferred = extractOutlookIntent(
          [
            step.title,
            step.description,
            String(resolvedParams.searchFilter ?? ''),
            String(resolvedParams.targetElement ?? ''),
            String(resolvedParams.mailbox ?? ''),
          ]
            .filter(Boolean)
            .join('\n')
        );
        const pickStr = (...vals: unknown[]): string | undefined => {
          for (const v of vals) {
            if (typeof v === 'string' && v.trim() && !v.includes('{{')) {
              return v.trim();
            }
          }
          return undefined;
        };

        const targetFolder = pickStr(
          resolvedParams.targetFolder,
          ctx.inputs.target_folder,
          ctx.inputs.targetFolder,
          inferred.targetFolder
        );
        const senderQuery = pickStr(
          resolvedParams.senderQuery,
          ctx.inputs.email_sender,
          ctx.inputs.senderQuery,
          inferred.senderQuery,
          resolvedParams.searchFilter
        );
        const subjectQuery = pickStr(
          resolvedParams.subjectQuery,
          ctx.inputs.email_subject,
          ctx.inputs.subjectQuery,
          inferred.subjectQuery
        );
        const sourceFolder =
          pickStr(resolvedParams.sourceFolder, resolvedParams.folder, inferred.sourceFolder) ??
          'Inbox';
        const explicitAction = pickStr(resolvedParams.outlookAction);
        const outlookAction =
          explicitAction ??
          (targetFolder || inferred.wantsMove
            ? 'move_email'
            : inferred.wantsOpen && !inferred.wantsRead
              ? 'open_email'
              : 'read_email');

        const appName =
          pickStr(resolvedParams.appName, resolvedParams.mailbox) ?? 'Outlook Desktop';
        const outlookParams: Record<string, unknown> = {
          ...resolvedParams,
          appName,
          automationStrategy: 'outlook_com',
          outlookAction,
          ...(senderQuery ? { senderQuery } : {}),
          ...(subjectQuery ? { subjectQuery } : {}),
          sourceFolder,
          ...(targetFolder
            ? {
                targetFolder,
                createFolderIfMissing:
                  typeof resolvedParams.createFolderIfMissing === 'boolean'
                    ? resolvedParams.createFolderIfMissing
                    : true,
              }
            : {}),
          ...(typeof resolvedParams.openAfterMove === 'boolean'
            ? { openAfterMove: resolvedParams.openAfterMove }
            : {}),
          ...(typeof resolvedParams.moveAll === 'boolean'
            ? { moveAll: resolvedParams.moveAll }
            : inferred.moveAll
              ? { moveAll: true }
              : {}),
        };

        const script = buildDesktopAutomationScript(step, outlookParams, null, mode);
        const workerJob = await db.createWorkerJob({
          agentId: agent.id,
          runId,
          stepId: step.id,
          platform: agent.targetPlatform,
          targetApp: appName,
          actionScript: script,
        });

        const detailStr = `Outlook COM (${outlookAction}${
          senderQuery ? `, sender="${senderQuery}"` : ''
        }${targetFolder ? ` → folder="${targetFolder}"` : ''})`;

        return {
          outputSummary: `Dispatched to Desktop Worker (job ${workerJob.id}) for ${appName} — ${detailStr} — awaiting Outlook Desktop execution result.`,
          artifacts: [
            {
              label: `Outlook Desktop Worker Job (${workerJob.id})`,
              type: 'json',
              content: JSON.stringify({ mode, workerJob, params: outlookParams }, null, 2),
            },
            {
              label: `Outlook COM RPA Payload — ${appName}`,
              type: 'script',
              content: script,
            },
          ],
          contextPatch: {
            worker_job_id: workerJob.id,
          },
          awaitingWorkerJob: workerJob,
        };
      }

      const inboxMails = await db.listSandboxMails('inbox');
      const requestedRef = extractWireRefCandidate(resolvedParams, ctx);
      const matchedMail =
        (requestedRef
          ? inboxMails.find(
              (m) =>
                m.wireRef?.toUpperCase() === requestedRef.toUpperCase() ||
                m.subject.toUpperCase().includes(requestedRef.toUpperCase())
            )
          : undefined) ??
        inboxMails.find((m) => !m.read && m.severity === 'urgent') ??
        inboxMails.find((m) => m.severity === 'urgent') ??
        inboxMails[0];

      if (matchedMail) {
        if (mode === 'live' && !matchedMail.read) {
          await db.markMailRead(matchedMail.id);
        }
        const linkedWire = matchedMail.wireRef ? await db.getWire(matchedMail.wireRef) : null;
        const wireRef = matchedMail.wireRef ?? requestedRef ?? 'WR-88412';
        const counterparty =
          linkedWire?.counterparty ?? String(ctx.inputs.counterparty_name ?? 'Apex Industrial GmbH');
        const instructedAmount = linkedWire?.instructedAmount ?? 482_500;
        const settledAmount = linkedWire?.settledAmount ?? 440_000;
        const varianceAmount = linkedWire?.varianceAmount ?? -42_500;

        const snapshot = {
          source: 'Meridian Exchange Enterprise Mail Sandbox',
          mailId: matchedMail.id,
          folder: matchedMail.folder,
          from: matchedMail.from,
          to: matchedMail.to,
          subject: matchedMail.subject,
          receivedAt: matchedMail.receivedAt,
          markedReadInLiveSandbox: mode === 'live',
          extractedMessage: {
            wireRef,
            referenceId: wireRef,
            counterparty,
            instructedAmount,
            settledAmount,
            varianceAmount,
            cutoffWindow: linkedWire?.cutoffWindow ?? '16:30 EST',
          },
          mode,
        };

        return {
          outputSummary:
            mode === 'live'
              ? `Live Exchange Read (${matchedMail.id}, marked READ): Extracted wire ${wireRef} for ${counterparty} — instructed $${instructedAmount.toLocaleString('en-US')}, settled $${settledAmount.toLocaleString('en-US')}, variance $${varianceAmount.toLocaleString('en-US')}.`
              : `Dry-Run Inbox Read (${matchedMail.id}): Previewed alert for wire ${wireRef} (${counterparty}, variance $${varianceAmount.toLocaleString('en-US')}) without marking read.`,
          artifacts: [
            {
              label: `Enterprise Mail Snapshot (${wireRef})`,
              type: 'json',
              content: JSON.stringify(snapshot, null, 2),
            },
          ],
          contextPatch: {
            wire_ref: wireRef,
            reference_id: wireRef,
            counterparty_name: counterparty,
            instructed_amount: instructedAmount,
            settled_amount: settledAmount,
            variance_amount: varianceAmount,
            transaction_amount: Math.abs(varianceAmount),
            mail_id: matchedMail.id,
          },
        };
      }

      const fallbackSnapshot = {
        mailbox: String(resolvedParams.mailbox ?? 'Inbox'),
        folder: String(resolvedParams.folder ?? 'Inbox'),
        matchedFilter: String(resolvedParams.searchFilter ?? ''),
        extractedMessage: {
          referenceId: ctx.inputs.reference_id ?? ctx.inputs.item_identifier ?? 'WR-88412',
          counterparty: ctx.inputs.counterparty_name ?? 'Counterparty Entity',
          amount: ctx.inputs.transaction_amount ?? 42500,
          receivedAt: new Date().toISOString(),
        },
        mode,
      };
      return {
        outputSummary: `Read matching alert from ${fallbackSnapshot.mailbox} for reference ${fallbackSnapshot.extractedMessage.referenceId}.`,
        artifacts: [
          {
            label: `Inbox Snapshot (${fallbackSnapshot.mailbox})`,
            type: 'json',
            content: JSON.stringify(fallbackSnapshot, null, 2),
          },
        ],
      };
    }

    case 'desktop.action': {
      const isOutlookCom = isOutlookComParams(resolvedParams);
      const wireRef = isOutlookCom ? undefined : extractWireRefCandidate(resolvedParams, ctx);
      const wire = wireRef && /^WR-\d+$/i.test(wireRef) ? await db.getWire(wireRef) : null;
      const appName = String(
        resolvedParams.appName ?? (isOutlookCom ? 'Outlook Desktop' : 'CoreBank Desktop')
      );

      if (wire) {
        if (mode === 'live') {
          const updatedWire =
            (await db.placeWireHold(
              wire.wireRef,
              agent.codename,
              `Dual-control hold placed by ${agent.name} (${agent.codename}) in live execution.`
            )) ?? wire;
          const script = buildDesktopAutomationScript(step, resolvedParams, updatedWire, 'live');
          return {
            outputSummary: `CoreBank Live Ledger Mutated: Verified wire ${updatedWire.wireRef} (${updatedWire.counterparty}, variance $${updatedWire.varianceAmount.toLocaleString('en-US')}) and placed HOLD ${updatedWire.holdReference ?? ''} (${wire.status} → ${updatedWire.status}).`,
            artifacts: [
              {
                label: `CoreBank Live Wire Mutation (${updatedWire.wireRef})`,
                type: 'json',
                content: JSON.stringify(
                  {
                    mode: 'live',
                    previousStatus: wire.status,
                    newStatus: updatedWire.status,
                    wireRef: updatedWire.wireRef,
                    accountNumber: updatedWire.accountNumber,
                    counterparty: updatedWire.counterparty,
                    instructedAmount: updatedWire.instructedAmount,
                    settledAmount: updatedWire.settledAmount,
                    varianceAmount: updatedWire.varianceAmount,
                    holdReference: updatedWire.holdReference,
                    holdPlacedBy: updatedWire.holdPlacedBy,
                    holdPlacedAt: updatedWire.holdPlacedAt,
                  },
                  null,
                  2
                ),
              },
              {
                label: `Desktop UIA Execution Trace — ${appName}`,
                type: 'script',
                content: script,
              },
            ],
            contextPatch: {
              wire_ref: updatedWire.wireRef,
              reference_id: updatedWire.wireRef,
              counterparty_name: updatedWire.counterparty,
              instructed_amount: updatedWire.instructedAmount,
              settled_amount: updatedWire.settledAmount,
              variance_amount: updatedWire.varianceAmount,
              hold_reference: updatedWire.holdReference,
            },
          };
        }

        // Dry-run against real CoreBank record (non-mutating)
        const script = buildDesktopAutomationScript(step, resolvedParams, wire, 'dry_run');
        return {
          outputSummary: `Dry-Run CoreBank Inspection: Wire ${wire.wireRef} (${wire.counterparty}) shows variance $${wire.varianceAmount.toLocaleString('en-US')} (status: ${wire.status}). Would transition to HOLD_PLACED in Live Mode.`,
          artifacts: [
            {
              label: `CoreBank Dry-Run Ledger Read (${wire.wireRef})`,
              type: 'json',
              content: JSON.stringify({ mode: 'dry_run', simulatedMutation: 'HOLD_PLACED', ...wire }, null, 2),
            },
            {
              label: `Desktop RPA Payload — ${appName}`,
              type: 'script',
              content: script,
            },
          ],
          contextPatch: {
            wire_ref: wire.wireRef,
            counterparty_name: wire.counterparty,
            instructed_amount: wire.instructedAmount,
            settled_amount: wire.settledAmount,
            variance_amount: wire.varianceAmount,
          },
        };
      }

      // Non-CoreBank thick-client desktop app (including Classic Outlook Desktop COM) ->
      // enqueue a real DesktopWorkerJob and pause this run waiting for the worker's /result callback!
      const script = buildDesktopAutomationScript(step, resolvedParams, null, mode);
      const workerJob = await db.createWorkerJob({
        agentId: agent.id,
        runId,
        stepId: step.id,
        platform: agent.targetPlatform,
        targetApp: appName,
        actionScript: script,
      });

      const targetSummary = isOutlookCom
        ? `Outlook COM: ${String(resolvedParams.outlookAction ?? 'read_email')}${
            resolvedParams.senderQuery ? `, sender="${String(resolvedParams.senderQuery)}"` : ''
          }${resolvedParams.targetFolder ? ` → folder="${String(resolvedParams.targetFolder)}"` : ''}`
        : String(resolvedParams.targetElement ?? step.title);

      return {
        outputSummary: `Dispatched to Desktop/VDI Worker (job ${workerJob.id}) for ${appName} (${targetSummary}) — awaiting worker execution result.`,
        artifacts: [
          {
            label: isOutlookCom
              ? `Outlook Desktop Worker Job (${workerJob.id})`
              : `Desktop Worker Job (${workerJob.id})`,
            type: 'json',
            content: JSON.stringify({ mode, workerJob, params: resolvedParams }, null, 2),
          },
          {
            label: isOutlookCom
              ? `Outlook COM RPA Payload — ${appName}`
              : `Desktop RPA Payload — ${appName}`,
            type: 'script',
            content: script,
          },
        ],
        contextPatch: {
          worker_job_id: workerJob.id,
        },
        awaitingWorkerJob: workerJob,
      };
    }

    case 'spreadsheet.ops': {
      const rawCsv = typeof ctx.inputs.csv_data === 'string' ? ctx.inputs.csv_data.trim() : '';
      const wireRef = extractWireRefCandidate(resolvedParams, ctx);
      const wire = !rawCsv && wireRef ? await db.getWire(wireRef) : null;

      if (wire) {
        const variance = Number((wire.settledAmount - wire.instructedAmount).toFixed(2));
        const thresholdExceeded = Math.abs(variance) >= policyThreshold;
        const reconStatus: 'OPEN_VARIANCE' | 'MATCHED' | 'ESCALATED' = thresholdExceeded
          ? 'ESCALATED'
          : Math.abs(variance) > 0.01
            ? 'OPEN_VARIANCE'
            : 'MATCHED';

        if (mode === 'live') {
          const entry = await db.insertReconEntry({
            batchId: 'BATCH-2026-1225',
            wireRef: wire.wireRef,
            instructedAmount: wire.instructedAmount,
            settledAmount: wire.settledAmount,
            varianceAmount: variance,
            thresholdExceeded,
            reconciledBy: `${agent.name} (${agent.codename})`,
            status: reconStatus,
          });
          return {
            outputSummary: `Live Reconciliation Workbook Updated (${entry.id}): ${wire.wireRef} variance $${variance.toLocaleString('en-US')} vs policy threshold $${policyThreshold.toLocaleString('en-US')} → ${entry.status}.`,
            artifacts: [
              {
                label: `Live Reconciliation Entry (${wire.wireRef})`,
                type: 'json',
                content: JSON.stringify(
                  {
                    mode: 'live',
                    persistedToWorkbook: 'Daily_Wire_Recon_Dec25.xlsx (sandbox_recon)',
                    policyThresholdUSD: policyThreshold,
                    ...entry,
                  },
                  null,
                  2
                ),
              },
            ],
            contextPatch: {
              variance_amount: variance,
              threshold_exceeded: thresholdExceeded,
              recon_entry_id: entry.id,
            },
          };
        }

        const dryReport = {
          mode: 'dry_run',
          workbook: 'Daily_Wire_Recon_Dec25.xlsx',
          batchId: 'BATCH-2026-1225',
          wireRef: wire.wireRef,
          instructedAmount: wire.instructedAmount,
          settledAmount: wire.settledAmount,
          varianceAmount: variance,
          policyThresholdUSD: policyThreshold,
          thresholdExceeded,
          projectedStatus: reconStatus,
        };
        return {
          outputSummary: `Dry-Run Reconciliation for ${wire.wireRef}: variance $${variance.toLocaleString('en-US')} vs threshold $${policyThreshold.toLocaleString('en-US')} → ${reconStatus} (no workbook row written).`,
          artifacts: [
            {
              label: `Dry-Run Reconciliation Preview (${wire.wireRef})`,
              type: 'json',
              content: JSON.stringify(dryReport, null, 2),
            },
          ],
          contextPatch: { variance_amount: variance, threshold_exceeded: thresholdExceeded },
        };
      }

      const recon = runSpreadsheetReconciliation(resolvedParams, ctx, policyThreshold);
      return {
        outputSummary: recon.summary,
        artifacts: [recon.artifact],
        contextPatch: { last_reconciliation: recon.computed },
      };
    }

    case 'browser.automate': {
      const appName = String(resolvedParams.appName ?? 'Compliance & Sanctions Portal');
      const rawUrl = typeof resolvedParams.url === 'string' ? resolvedParams.url.trim() : '';
      const isComplianceSandbox =
        !rawUrl ||
        rawUrl.startsWith('sandbox://') ||
        rawUrl.includes('.internal') ||
        rawUrl.includes('.local') ||
        appName.toLowerCase().includes('compliance') ||
        appName.toLowerCase().includes('sanctions');

      if (!isComplianceSandbox) {
        const externalAllowlist =
          connector &&
          connector.category !== 'compliance_portal' &&
          connector.authType !== 'local_sandbox' &&
          connector.allowedDomains.length > 0
            ? connector.allowedDomains
            : undefined;

        // Always enforce SSRF Guard even in dry_run!
        const validatedUrl = assertSafeOutboundUrl(rawUrl, {
          allowLocalhostForDemo: false,
          allowedDomains: externalAllowlist,
        });
        const script = buildBrowserAutomationScript(step, resolvedParams, null);

        if (mode === 'live') {
          const extracted = await runRealBrowserStep({
            url: validatedUrl.toString(),
            action: String(resolvedParams.action ?? 'extract_dom'),
            allowedDomains: externalAllowlist,
            uploadsDir: db.uploadsDir,
          });
          const artifacts: RunArtifact[] = [
            {
              label: `Headless Browser Extraction (${extracted.engine})`,
              type: 'json',
              content: JSON.stringify(extracted, null, 2),
            },
            {
              label: `Playwright Execution Script — ${appName}`,
              type: 'script',
              content: script,
            },
          ];
          if (extracted.screenshotUrl) {
            artifacts.push({
              label: `Captured Page Screenshot (${validatedUrl.hostname})`,
              type: 'screenshot',
              content: extracted.screenshotUrl,
            });
          }

          return {
            outputSummary: `Headless Browser (${extracted.engine}) visited ${extracted.finalUrl}: "${extracted.title}" (${extracted.links.length} link(s), ${extracted.textSummary.length} chars, ${extracted.latencyMs}ms).`,
            artifacts,
            contextPatch: {
              browser_extract: extracted,
              browser_title: extracted.title,
            },
          };
        }

        const dryPayload = {
          mode: 'dry_run',
          engine: 'ssrf-validated-dry-run',
          url: validatedUrl.toString(),
          hostname: validatedUrl.hostname,
          title: `Validated Target (${validatedUrl.hostname})`,
          links: [],
          textSummary: `Dry-run validated external browser target ${validatedUrl.toString()} via SSRF Guard.`,
        };

        return {
          outputSummary: `Dry-Run Browser Automation verified external target ${validatedUrl.toString()} via SSRF Guard.`,
          artifacts: [
            {
              label: `Dry-Run Browser Plan (${validatedUrl.hostname})`,
              type: 'json',
              content: JSON.stringify(dryPayload, null, 2),
            },
            {
              label: `Playwright Script — ${appName}`,
              type: 'script',
              content: script,
            },
          ],
          contextPatch: {
            browser_extract: dryPayload,
          },
        };
      }

      const wireRef = extractWireRefCandidate(resolvedParams, ctx) ?? 'WR-88412';
      const wire = await db.getWire(wireRef);
      const script = buildBrowserAutomationScript(step, resolvedParams, wire);

      const counterparty =
        wire?.counterparty ??
        String(
          (resolvedParams.fields as Record<string, unknown> | undefined)?.counterparty ??
            ctx.stepOutputs.counterparty_name ??
            ctx.inputs.counterparty_name ??
            'Apex Industrial GmbH'
        );
      const varianceAmount =
        wire?.varianceAmount ??
        parseNumeric(ctx.stepOutputs.variance_amount ?? ctx.inputs.transaction_amount, -42_500);
      const severity: 'HIGH' | 'MEDIUM' | 'LOW' =
        Math.abs(varianceAmount) >= policyThreshold
          ? 'HIGH'
          : Math.abs(varianceAmount) >= 5_000
            ? 'MEDIUM'
            : 'LOW';

      const priorSanctions = ctx.stepOutputs.mcp_sanctions_screen_entity as
        | { status?: unknown }
        | undefined;
      const sanctionsStatus: 'CLEAR' | 'REVIEW_REQUIRED' | 'PENDING_SCREENING' =
        priorSanctions?.status === 'CLEAR'
          ? 'CLEAR'
          : priorSanctions?.status === 'REVIEW_REQUIRED'
            ? 'REVIEW_REQUIRED'
            : 'PENDING_SCREENING';

      if (mode === 'live') {
        const filedCase = await db.insertComplianceCase({
          wireRef,
          counterparty,
          varianceAmount,
          severity,
          status: 'OPEN_PENDING_REVIEW',
          sanctionsScreenResult: sanctionsStatus,
          filedBy: `${agent.name} (${agent.codename})`,
          summary: `Tier-2 Compliance Exception filed for wire ${wireRef} (${counterparty}): settlement variance $${varianceAmount.toLocaleString('en-US')}${
            ctx.stepOutputs.hold_reference
              ? `; CoreBank hold ${String(ctx.stepOutputs.hold_reference)} active`
              : ''
          }. Sanctions screening status: ${sanctionsStatus}${
            sanctionsStatus === 'PENDING_SCREENING'
              ? ' (awaiting external OFAC/EU/UN screening connector)'
              : ''
          }.`,
        });

        return {
          outputSummary: `Live Compliance Portal Filing: Created case ${filedCase.caseId} for ${filedCase.wireRef} (${filedCase.counterparty}, severity ${filedCase.severity}, sanctions: ${filedCase.sanctionsScreenResult}).`,
          artifacts: [
            {
              label: `Live Compliance Exception Case (${filedCase.caseId})`,
              type: 'json',
              content: JSON.stringify({ mode: 'live', ...filedCase }, null, 2),
            },
            {
              label: `Playwright Execution Script — ${appName}`,
              type: 'script',
              content: script,
            },
          ],
          contextPatch: { case_id: filedCase.caseId, sanctions_status: sanctionsStatus },
        };
      }

      return {
        outputSummary: `Dry-Run Compliance Portal Sequence for ${appName}: validated exception case payload for ${wireRef} (${counterparty}, severity ${severity}, sanctions: ${sanctionsStatus}).`,
        artifacts: [
          {
            label: `Dry-Run Compliance Case Payload (${wireRef})`,
            type: 'json',
            content: JSON.stringify(
              {
                mode: 'dry_run',
                wireRef,
                counterparty,
                varianceAmount,
                severity,
                sanctionsScreenResult: sanctionsStatus,
              },
              null,
              2
            ),
          },
          {
            label: `Playwright Script — ${appName}`,
            type: 'script',
            content: script,
          },
        ],
      };
    }

    case 'email.send': {
      const wireRef = extractWireRefCandidate(resolvedParams, ctx);
      const liveWire = wireRef ? await db.getWire(wireRef) : null;
      const to = String(resolvedParams.to ?? 'wire-compliance@meridianbank.internal');
      const cc = resolvedParams.cc ? String(resolvedParams.cc) : undefined;
      const baseSubject = String(resolvedParams.subject ?? agent.name);
      const subject =
        ctx.stepOutputs.case_id && !baseSubject.includes(String(ctx.stepOutputs.case_id))
          ? `${baseSubject} [Case ${String(ctx.stepOutputs.case_id)}]`
          : baseSubject;
      const body = enrichEmailBody(String(resolvedParams.body ?? ''), ctx, liveWire);
      const fromAddr = settings.smtpFrom || 'echoform-ops@meridianbank.internal';
      const preview = formatEmailPreview({ ...resolvedParams, subject }, fromAddr, body);

      if (mode === 'live') {
        const hasSmtp = Boolean(settings.smtpHost && settings.smtpUser && settings.smtpPass);
        let smtpNote = '';
        if (hasSmtp) {
          const transporter = nodemailer.createTransport({
            host: settings.smtpHost,
            port: settings.smtpPort ?? 587,
            secure: (settings.smtpPort ?? 587) === 465,
            auth: { user: settings.smtpUser, pass: settings.smtpPass },
            connectionTimeout: 10_000,
            greetingTimeout: 10_000,
            socketTimeout: 15_000,
          });
          try {
            const info = await transporter.sendMail({
              from: fromAddr,
              to,
              cc,
              subject,
              text: body,
            });
            smtpNote = ` + SMTP relayed (${info.messageId})`;
          } finally {
            transporter.close();
          }
        }

        const sentMail = await db.insertSentMail({
          from: fromAddr,
          to,
          cc,
          subject,
          body,
          wireRef,
          severity: 'urgent',
        });

        const deliveryLabel = hasSmtp
          ? `Live Enterprise Mail Dispatched (${sentMail.id}): Delivered escalation email to ${to} in Meridian Mail Sent folder${smtpNote}.`
          : `[SANDBOX MAIL] Persisted escalation email (${sentMail.id}) to ${to} in Meridian Mail Sent folder (no external SMTP relay configured).`;

        return {
          outputSummary: deliveryLabel,
          artifacts: [
            {
              label: hasSmtp
                ? `Dispatched Enterprise Email (${sentMail.id})`
                : `Sandbox Email Record (${sentMail.id})`,
              type: 'email_preview',
              content: `${preview}\n\n[Persisted in Meridian Enterprise Mail Sent Folder — ID: ${sentMail.id}${
                smtpNote || ' (local sandbox only — no SMTP configured)'
              }]`,
            },
          ],
          contextPatch: { sent_mail_id: sentMail.id },
        };
      }

      return {
        outputSummary: `[DRY-RUN] Email preview rendered for ${to} ("${subject}") — egress domain policy verified.`,
        artifacts: [
          {
            label: 'Email Preview (Dry-Run)',
            type: 'email_preview',
            content: preview,
          },
        ],
      };
    }

    case 'mobile.action': {
      const script = buildMobileAutomationScript(step, resolvedParams);
      const appName = String(resolvedParams.appName ?? 'Mobile App');
      return {
        outputSummary: `[SIMULATED] Generated mobile bridge automation plan for ${appName} (${String(
          resolvedParams.verificationMode ?? 'Assisted'
        )}) — no live mobile device bridge connected.`,
        artifacts: [
          {
            label: `Simulated Mobile Bridge Script — ${appName}`,
            type: 'script',
            content: script,
          },
        ],
      };
    }

    case 'http.request': {
      const requestedConnId =
        typeof resolvedParams.connectorId === 'string' && resolvedParams.connectorId.trim()
          ? resolvedParams.connectorId.trim()
          : step.connectorId;
      let boundConnector: EnterpriseConnector | undefined;
      if (requestedConnId) {
        boundConnector =
          (await db.getConnector(requestedConnId)) ??
          (await db.listConnectors()).find(
            (c) => c.id === requestedConnId || c.slug === requestedConnId
          );
      } else if (connector && connector.capabilities.includes('http.request')) {
        boundConnector = connector;
      }

      const rawUrlParam = String(resolvedParams.url ?? '').trim();
      const rawPathParam = String(resolvedParams.path ?? '').trim();
      let url = rawUrlParam;
      if (
        boundConnector &&
        boundConnector.endpointUrl &&
        !url.startsWith('http://') &&
        !url.startsWith('https://') &&
        !url.startsWith('sandbox://')
      ) {
        const base = boundConnector.endpointUrl.trim().replace(/\/+$/, '');
        const suffix = (rawPathParam || url).replace(/^\/+/, '');
        url = suffix ? `${base}/${suffix}` : base;
      } else if (!url && boundConnector?.endpointUrl) {
        url = boundConnector.endpointUrl.trim();
      }
      const method = String(resolvedParams.method ?? 'POST').toUpperCase();

      if (url.startsWith('sandbox://')) {
        return {
          outputSummary: `[SIMULATED SANDBOX] HTTP ${method} request to ${url} (local sandbox target; no external network call made).`,
          artifacts: [
            {
              label: 'Simulated Sandbox HTTP Specification',
              type: 'json',
              content: JSON.stringify(
                {
                  simulated: true,
                  mode,
                  method,
                  url,
                  connector: boundConnector?.name ?? null,
                  payload: resolvedParams.body,
                },
                null,
                2
              ),
            },
          ],
        };
      }

      if (!url) {
        if (mode === 'live') {
          throw new Error(`Live HTTP ${method} step is missing a target URL.`);
        }
        return {
          outputSummary: `[DRY-RUN / SIMULATED] HTTP ${method} request has no URL configured.`,
          artifacts: [
            {
              label: 'Dry-Run HTTP Request Specification',
              type: 'json',
              content: JSON.stringify(
                {
                  simulated: true,
                  mode,
                  method,
                  url: '',
                  connector: boundConnector?.name ?? null,
                  payload: resolvedParams.body,
                },
                null,
                2
              ),
            },
          ],
        };
      }

      // Always enforce SSRF Guard synchronously for both dry_run and live!
      const validatedUrl = assertSafeOutboundUrl(url, { allowLocalhostForDemo: false });

      if (boundConnector && boundConnector.allowedDomains.length > 0) {
        const hostLower = validatedUrl.hostname.toLowerCase();
        const domainAllowed = boundConnector.allowedDomains.some((d) => {
          const clean = d.trim().toLowerCase();
          return clean.length > 0 && (hostLower === clean || hostLower.endsWith(`.${clean}`));
        });
        if (!domainAllowed) {
          throw new Error(
            `Connector "${boundConnector.name}" domain allowlist blocked outbound host "${validatedUrl.hostname}".`
          );
        }
      }

      const baseHeaders: Record<string, string> = {};
      if (resolvedParams.headers && typeof resolvedParams.headers === 'object') {
        for (const [hk, hv] of Object.entries(resolvedParams.headers as Record<string, unknown>)) {
          if (typeof hv === 'string' && hk.trim()) {
            baseHeaders[hk.trim()] = hv;
          }
        }
      }
      if (!Object.keys(baseHeaders).some((k) => k.toLowerCase() === 'content-type')) {
        baseHeaders['Content-Type'] = 'application/json';
      }

      let authInjectedMode: string = 'none';
      if (boundConnector) {
        const decryptedSecret = await resolveConnectorSecret(
          boundConnector,
          await db.getConnectorDecryptedSecret(boundConnector.id)
        );
        if (decryptedSecret && decryptedSecret.trim().length > 0) {
          const cleanSecret = decryptedSecret.trim();
          const hasAuthHeader = Object.keys(baseHeaders).some(
            (k) => k.toLowerCase() === 'authorization'
          );
          if (boundConnector.authType === 'vault_oauth2' || boundConnector.authType === 'mcp_bearer') {
            if (!hasAuthHeader) {
              baseHeaders.Authorization = cleanSecret.startsWith('Bearer ')
                ? cleanSecret
                : `Bearer ${cleanSecret}`;
            }
            authInjectedMode = 'bearer_token (redacted)';
          } else if (boundConnector.authType === 'vault_api_key') {
            const headerName = boundConnector.config?.apiKeyHeader?.trim() || 'X-API-Key';
            const alreadySet = Object.keys(baseHeaders).some(
              (k) => k.toLowerCase() === headerName.toLowerCase()
            );
            if (!alreadySet) {
              baseHeaders[headerName] =
                headerName.toLowerCase() === 'authorization' &&
                !/^(Bearer|Basic)\s+/i.test(cleanSecret)
                  ? `Bearer ${cleanSecret}`
                  : cleanSecret;
            }
            authInjectedMode = `${headerName} (redacted)`;
          } else if (boundConnector.authType === 'smtp_basic') {
            if (!hasAuthHeader) {
              const encoded = cleanSecret.includes(':')
                ? Buffer.from(cleanSecret, 'utf8').toString('base64')
                : cleanSecret;
              baseHeaders.Authorization = `Basic ${encoded}`;
            }
            authInjectedMode = 'basic_auth (redacted)';
          }
        }
      }

      if (mode === 'live') {
        const safeUrl = await assertSafeOutboundUrlAsync(validatedUrl.toString(), {
          allowLocalhostForDemo: false,
        });
        const bodyPayload =
          method === 'GET' || method === 'HEAD'
            ? undefined
            : typeof resolvedParams.body === 'string'
              ? resolvedParams.body
              : JSON.stringify(resolvedParams.body ?? {});

        const res = await fetch(safeUrl.toString(), {
          method,
          redirect: 'error',
          headers: baseHeaders,
          body: bodyPayload,
          signal: AbortSignal.timeout(10_000),
        });
        const responseText = await res.text().catch(() => '');
        if (!res.ok) {
          throw new Error(
            `Live HTTP ${method} ${safeUrl.toString()} failed with HTTP ${res.status} ${res.statusText}: ${responseText.slice(
              0,
              300
            )}`
          );
        }

        const patch: Record<string, unknown> = {
          http_status: res.status,
          http_response_preview: responseText.slice(0, 500),
        };
        try {
          const parsedJson = JSON.parse(responseText) as unknown;
          if (parsedJson && typeof parsedJson === 'object' && !Array.isArray(parsedJson)) {
            let exported = 0;
            for (const [jk, jv] of Object.entries(parsedJson as Record<string, unknown>)) {
              if (exported >= 20) break;
              if (
                (typeof jv === 'string' || typeof jv === 'number' || typeof jv === 'boolean') &&
                /^[A-Za-z0-9_]{1,48}$/.test(jk)
              ) {
                patch[`api_${jk}`] = jv;
                exported += 1;
              }
            }
          }
        } catch {
          // Non-JSON response body is fine
        }

        return {
          outputSummary: `Live HTTP ${method} ${safeUrl.toString()}${
            boundConnector ? ` via ${boundConnector.name}` : ''
          } succeeded with status ${res.status}.`,
          artifacts: [
            {
              label: `HTTP ${res.status} Response${boundConnector ? ` — ${boundConnector.name}` : ''}`,
              type: 'http_response',
              content: `HTTP ${res.status} ${res.statusText}\nURL: ${safeUrl.toString()}\nConnector: ${
                boundConnector?.name ?? 'Direct HTTP'
              }\nAuth: ${authInjectedMode}\n\n${responseText.slice(0, 2000)}`,
            },
          ],
          contextPatch: patch,
        };
      }

      return {
        outputSummary: `[DRY-RUN / SIMULATED] Verified SSRF-safe HTTP ${method} target ${validatedUrl.toString()}${
          boundConnector ? ` via ${boundConnector.name} (${authInjectedMode})` : ''
        } (no outbound request sent).`,
        artifacts: [
          {
            label: 'Dry-Run HTTP Request Specification',
            type: 'json',
            content: JSON.stringify(
              {
                simulated: true,
                mode,
                method,
                url: validatedUrl.toString(),
                connector: boundConnector?.name ?? null,
                auth: authInjectedMode,
                payload: resolvedParams.body,
              },
              null,
              2
            ),
          },
        ],
      };
    }

    case 'fs.read_write': {
      const filePath = String(resolvedParams.filePath ?? 'document.pdf');
      const op = String(resolvedParams.operation ?? 'archive_evidence');
      const manifest = {
        simulated: true,
        operation: op,
        filePath,
        referenceId: resolvedParams.referenceId ?? ctx.inputs.reference_id ?? 'REF-001',
        checksumVerified: false,
        note: 'Simulated manifest only — no local filesystem I/O was executed.',
        timestamp: new Date().toISOString(),
        mode,
      };
      return {
        outputSummary: `[SIMULATED] Prepared document operation "${op}" manifest for ${filePath} (no local filesystem I/O performed).`,
        artifacts: [
          {
            label: `Simulated File Operation Manifest (${filePath})`,
            type: 'json',
            content: JSON.stringify(manifest, null, 2),
          },
        ],
      };
    }

    case 'llm.reason': {
      const evaluatedAmount = await evaluateObservedVariance(db, resolvedParams, ctx);
      const thresholdAmount = parseNumeric(
        resolvedParams.thresholdAmount ?? ctx.inputs.escalation_threshold,
        policyThreshold
      );
      const breached = evaluatedAmount > 0 && evaluatedAmount >= thresholdAmount;

      let decisionPayload: Record<string, unknown> = {
        objective: String(resolvedParams.objective ?? step.title),
        referenceId: resolvedParams.referenceId ?? ctx.inputs.reference_id ?? 'WR-88412',
        evaluatedAmount,
        thresholdAmount,
        decision: breached ? 'ESCALATE_DUAL_CONTROL' : 'PASS_STANDARD_POLICY',
        confidence: 0.96,
        rationale: breached
          ? `Amount ($${evaluatedAmount.toLocaleString('en-US')}) meets or exceeds escalation threshold ($${thresholdAmount.toLocaleString('en-US')}); routing through maker-checker approval and compliance logging.`
          : `Evaluated parameters fall within standard operating tolerance ($${thresholdAmount.toLocaleString('en-US')}); proceeding with standard audit trail.`,
        criteriaApplied: String(resolvedParams.criteria ?? step.description),
        engine: 'local-deterministic',
      };

      if (mode === 'live' && getEffectiveProvider(settings).provider !== 'local') {
        const aiDecision = await callStructuredAI({
          settings,
          systemPrompt: agent.systemPrompt,
          userPrompt: `Evaluate workflow decision step "${step.title}" with inputs: ${JSON.stringify(
            resolvedParams
          )}. Respond ONLY with JSON: { "decision": "string", "rationale": "string", "confidence": number }.`,
          maxTokens: 512,
          schema: llmReasonDecisionSchema,
        });
        if (aiDecision?.data?.decision) {
          decisionPayload = {
            ...decisionPayload,
            decision: aiDecision.data.decision,
            rationale: aiDecision.data.rationale ?? decisionPayload.rationale,
            confidence: aiDecision.data.confidence ?? 0.92,
            engine: aiDecision.providerUsed,
          };
        }
      }

      return {
        outputSummary: `Decision "${String(decisionPayload.decision)}": ${String(
          decisionPayload.rationale
        )}`,
        artifacts: [
          {
            label: 'Policy Reasoning Decision',
            type: 'json',
            content: JSON.stringify(decisionPayload, null, 2),
          },
        ],
        contextPatch: { decision: decisionPayload.decision },
      };
    }

    case 'mcp.call': {
      const connectors = await db.listConnectors();
      const requestedConnId =
        typeof resolvedParams.connectorId === 'string' && resolvedParams.connectorId.trim()
          ? resolvedParams.connectorId.trim()
          : undefined;
      const mcpConnector =
        (requestedConnId ? connectors.find((c) => c.id === requestedConnId) : undefined) ??
        (connector && (connector.category === 'mcp_custom' || connector.capabilities.includes('mcp.call'))
          ? connector
          : undefined) ??
        connectors.find((c) => c.id === 'conn_mcp_swift') ??
        connectors.find((c) => c.capabilities.includes('mcp.call') || c.category === 'mcp_custom');

      if (!mcpConnector) {
        throw new Error('No MCP Server connector is configured in Admin Portal.');
      }

      const toolName = String(resolvedParams.toolName ?? 'swift_parse_mt103').trim();
      const rawArgs =
        resolvedParams.args && typeof resolvedParams.args === 'object'
          ? (resolvedParams.args as Record<string, unknown>)
          : {};

      const decryptedSecret = await resolveConnectorSecret(
        mcpConnector,
        await db.getConnectorDecryptedSecret(mcpConnector.id)
      );
      const mcpResult = await callMcpTool(
        mcpConnector,
        toolName,
        rawArgs,
        (rpcReq) => dispatchDemoMcpJsonRpc(db, rpcReq),
        decryptedSecret
      );

      if (!mcpResult.ok) {
        throw new Error(mcpResult.error ?? `MCP tool "${toolName}" execution failed.`);
      }

      const patch: Record<string, unknown> = {
        mcp_last_output: mcpResult.output,
        [`mcp_${toolName}`]: mcpResult.output,
      };
      if (mcpResult.output && typeof mcpResult.output === 'object') {
        const outObj = mcpResult.output as Record<string, unknown>;
        if (typeof outObj.wireRef === 'string') {
          patch.wire_ref = outObj.wireRef;
          patch.reference_id = outObj.wireRef;
        }
        if (typeof outObj.counterparty === 'string') {
          patch.counterparty_name = outObj.counterparty;
        }
        if (typeof outObj.varianceAmount === 'number') {
          patch.variance_amount = outObj.varianceAmount;
        }
      }

      return {
        outputSummary: `MCP Tool "${toolName}" succeeded on ${mcpConnector.name} in ${mcpResult.latencyMs}ms.`,
        artifacts: [
          {
            label: `MCP Tool Output (${toolName})`,
            type: 'json',
            content: JSON.stringify(
              {
                connectorId: mcpConnector.id,
                connectorName: mcpConnector.name,
                endpointUrl: mcpConnector.endpointUrl,
                toolName,
                args: rawArgs,
                latencyMs: mcpResult.latencyMs,
                output: mcpResult.output,
              },
              null,
              2
            ),
          },
        ],
        contextPatch: patch,
      };
    }

    case 'knowledge.search': {
      const query = String(
        resolvedParams.query ??
          ctx.inputs.query ??
          ctx.inputs.goal ??
          ctx.inputs.objective ??
          ctx.inputs.reference_id ??
          step.title
      ).trim();
      const topK = Math.max(1, Math.min(10, Math.round(parseNumeric(resolvedParams.topK, 3))));
      const citations = await searchKnowledge(db, agent.id, query, topK);

      return {
        outputSummary:
          citations.length > 0
            ? `RAG Knowledge Search returned ${citations.length} cited match(es) for "${query.slice(
                0,
                80
              )}" (top source: "${citations[0].docTitle}", score ${citations[0].score}).`
            : `RAG Knowledge Search found 0 indexed matches for "${query.slice(0, 80)}".`,
        artifacts: [
          {
            label: `Knowledge Base RAG Citations (${citations.length})`,
            type: 'json',
            content: JSON.stringify(
              {
                query,
                topK,
                matchCount: citations.length,
                citations,
              },
              null,
              2
            ),
          },
        ],
        contextPatch: {
          knowledge_citations: citations,
          knowledge_top_excerpt: citations[0]?.excerpt ?? '',
        },
      };
    }

    case 'memory.ops': {
      const op = String(resolvedParams.operation ?? 'read_all').trim().toLowerCase();
      const memKey = typeof resolvedParams.key === 'string' ? resolvedParams.key.trim() : '';
      const memVal = typeof resolvedParams.value === 'string' ? resolvedParams.value.trim() : '';
      const rawKind = String(resolvedParams.kind ?? 'episodic');
      const memKind: AgentMemoryItem['kind'] =
        rawKind === 'fact' || rawKind === 'preference' || rawKind === 'rule' || rawKind === 'episodic'
          ? rawKind
          : 'episodic';

      let writtenItem: AgentMemoryItem | undefined;
      if (op === 'write' && memKey && memVal) {
        if (mode === 'live' || resolvedParams.persistInDryRun === true) {
          writtenItem = await db.upsertAgentMemory({
            agentId: agent.id,
            key: memKey,
            value: memVal,
            kind: memKind,
            updatedBy: `${agent.name} (${actor.name})`,
          });
        }
      }

      const memories = await db.listAgentMemories(agent.id);
      const summary = writtenItem
        ? `Persisted Long-Term Memory "${writtenItem.key}" (${writtenItem.kind}); ${memories.length} total memory item(s) active.`
        : op === 'write' && memKey
          ? `Dry-run validated Long-Term Memory write "${memKey}" (${memKind}); ${memories.length} existing memory item(s) loaded.`
          : `Loaded ${memories.length} persistent Long-Term Memory item(s) for ${agent.name}.`;

      return {
        outputSummary: summary,
        artifacts: [
          {
            label: `Agent Long-Term Memory (${memories.length} item${memories.length === 1 ? '' : 's'})`,
            type: 'json',
            content: JSON.stringify(
              {
                mode,
                operation: op,
                writtenItem: writtenItem ?? null,
                memories,
              },
              null,
              2
            ),
          },
        ],
        contextPatch: {
          memories,
          memory_count: memories.length,
        },
      };
    }

    case 'code.transform': {
      const userCode =
        typeof resolvedParams.code === 'string' && resolvedParams.code.trim().length > 0
          ? resolvedParams.code
          : `return { inputs: input, contextKeys: Object.keys(context), computedAt: new Date().toISOString() };`;

      const parsedOutput: unknown = await runIsolatedTransform({
        userCode,
        inputs: ctx.inputs ?? {},
        stepOutputs: ctx.stepOutputs ?? {},
        paramsData: resolvedParams.data ?? {},
        stepId: step.id,
        timeoutMs: 500,
      });

      const artifacts: RunArtifact[] = [
        {
          label: 'Sandboxed Transform Output (isolated child_process --permission 64MB + node:vm)',
          type: 'json',
          content: JSON.stringify(parsedOutput, null, 2),
        },
      ];

      if (
        Array.isArray(parsedOutput) &&
        parsedOutput.length > 0 &&
        parsedOutput.every((item) => item && typeof item === 'object' && !Array.isArray(item))
      ) {
        const cols = Object.keys(parsedOutput[0] as Record<string, unknown>);
        const header = `| ${cols.join(' | ')} |`;
        const sep = `| ${cols.map(() => '---').join(' | ')} |`;
        const rows = (parsedOutput as Array<Record<string, unknown>>).map(
          (r) => `| ${cols.map((c) => String(r[c] ?? '')).join(' | ')} |`
        );
        artifacts.push({
          label: 'Computed Table Artifact',
          type: 'table',
          content: [header, sep, ...rows].join('\n'),
        });
      }

      return {
        outputSummary: `Executed sandboxed JavaScript transform (isolated Node --permission child process, 64MB heap limit + frozen zero-global node:vm, 500ms cap) cleanly.`,
        artifacts,
        contextPatch: {
          transform_output: parsedOutput,
        },
      };
    }

    case 'agent.delegate': {
      const currentDepth = options.delegationDepth ?? 0;
      if (currentDepth >= 2) {
        throw new Error(
          `Multi-agent delegation depth limit exceeded (depth=${currentDepth}, max=2) — cycle protection blocked recursive delegation.`
        );
      }

      const requestedTargetId =
        typeof resolvedParams.targetAgentId === 'string'
          ? resolvedParams.targetAgentId.trim()
          : '';
      if (requestedTargetId && requestedTargetId === agent.id) {
        throw new Error(
          `Cycle protection blocked self-delegation on agent "${agent.name}" (${agent.id}).`
        );
      }

      let targetAgent: AgentSpec | null = requestedTargetId
        ? await db.getAgent(requestedTargetId)
        : null;

      if (!targetAgent) {
        const candidates = (await db.listAgents()).filter(
          (a) => a.id !== agent.id && a.status === 'active'
        );
        const preferredOrder = [
          'mcp_specialist',
          'workflow_ops',
          'data_analyst',
          'conversational_rag',
          'autonomous_react',
        ];
        targetAgent =
          preferredOrder
            .map((arch) => candidates.find((c) => c.archetype === arch))
            .find(Boolean) ??
          candidates[0] ??
          null;
      }

      if (!targetAgent) {
        throw new Error(
          'No eligible specialist child agent found for delegation. Create a worker agent (e.g., MCP Specialist or Workflow Ops) first.'
        );
      }

      const explicitChildInputs =
        resolvedParams.childInputs && typeof resolvedParams.childInputs === 'object'
          ? (resolvedParams.childInputs as Record<string, unknown>)
          : {};
      const childInputs: Record<string, unknown> = {
        ...explicitChildInputs,
        ...(ctx.inputs.reference_id && !explicitChildInputs.reference_id
          ? { reference_id: ctx.inputs.reference_id }
          : {}),
        ...(ctx.inputs.counterparty_name && !explicitChildInputs.counterparty_name
          ? { counterparty_name: ctx.inputs.counterparty_name }
          : {}),
        ...(resolvedParams.taskPrompt
          ? { delegated_task: String(resolvedParams.taskPrompt) }
          : {}),
      };

      const childRun = await startAgentRun(
        db,
        targetAgent,
        { mode, inputs: childInputs },
        settings,
        actor,
        {
          delegationDepth: currentDepth + 1,
          parentRunId: runId,
        }
      );

      await appendAudit(db, {
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        appSource: 'runtime',
        action: 'agent.delegated',
        resourceType: 'run',
        resourceId: childRun.id,
        summary: `Supervisor "${agent.name}" delegated sub-task to "${targetAgent.name}" (child run ${childRun.id}, depth ${currentDepth + 1}, status=${childRun.status}).`,
        outcome: childRun.status === 'failed' ? 'warning' : 'success',
        metadata: {
          parentAgentId: agent.id,
          parentRunId: runId,
          childAgentId: targetAgent.id,
          childAgentName: targetAgent.name,
          childRunId: childRun.id,
          delegationDepth: currentDepth + 1,
          childStatus: childRun.status,
        },
      });

      const delegationReport = {
        parentAgentId: agent.id,
        parentRunId: runId,
        delegationDepth: currentDepth + 1,
        childAgentId: targetAgent.id,
        childAgentName: targetAgent.name,
        childArchetype: targetAgent.archetype ?? 'workflow_ops',
        childRunId: childRun.id,
        childStatus: childRun.status,
        childSummary: childRun.summary,
        childSteps: childRun.steps.map((s) => ({
          order: s.order,
          title: s.title,
          capability: s.capability,
          status: s.status,
          outputSummary: s.outputSummary,
        })),
      };

      return {
        outputSummary: `Delegated to "${targetAgent.name}" (run ${childRun.id}, depth ${
          currentDepth + 1
        }) → ${childRun.status.toUpperCase()}: ${childRun.summary ?? 'Executed child steps.'}`,
        artifacts: [
          {
            label: `Delegated Child Run (${targetAgent.name})`,
            type: 'json',
            content: JSON.stringify(delegationReport, null, 2),
          },
        ],
        contextPatch: {
          delegated_run_id: childRun.id,
          delegated_agent_id: targetAgent.id,
          delegated_agent_name: targetAgent.name,
          delegated_status: childRun.status,
        },
      };
    }

    case 'notify.user':
    case 'schedule.cron':
    default: {
      const payload = {
        simulated: true,
        channel: String(resolvedParams.channel ?? '#treasury-dual-control'),
        message: String(resolvedParams.message ?? `Completed ${step.title}`),
        severity: String(resolvedParams.severity ?? 'info'),
        dispatchedAt: new Date().toISOString(),
        mode,
      };
      return {
        outputSummary: `[SIMULATED] Notification payload prepared for ${payload.channel}: ${payload.message}`,
        artifacts: [
          {
            label: `Simulated Notification Artifact (${payload.channel})`,
            type: 'json',
            content: JSON.stringify(payload, null, 2),
          },
        ],
      };
    }
  }
}

interface AdvanceRunParams {
  db: ClonerDatabase;
  agent: AgentSpec;
  blueprint: AgentBlueprintStep[];
  run: AgentRun;
  startIndex: number;
  skipApprovalAtStartIndex: boolean;
  settings: InternalSettings;
  actor: ActorContext;
  persistedContext?: Record<string, unknown>;
  deadlineAt: string;
  options?: RunExecutionOptions;
}

async function advanceRunExecution(params: AdvanceRunParams): Promise<AgentRun> {
  const {
    db,
    agent,
    blueprint,
    run,
    startIndex,
    skipApprovalAtStartIndex,
    settings,
    actor,
    persistedContext,
    deadlineAt,
    options = {},
  } = params;

  const ctx = buildEffectiveContext(agent, run.inputs, run.steps, persistedContext);
  const [connectors, mcPolicy, egressPolicy] = await Promise.all([
    db.listConnectors(),
    db.getPolicy('pol_maker_checker_wire'),
    db.getPolicy('pol_email_domains'),
  ]);
  const deadlineMs = Date.parse(deadlineAt) || Date.now() + DEFAULT_RUN_TIMEOUT_MS;

  for (let i = startIndex; i < blueprint.length; i++) {
    const bpStep = blueprint[i];
    // Match step log by immutable stepId (never rely solely on mutable array index)
    const stepLog = run.steps.find((s) => s.stepId === bpStep.id) ?? run.steps[i];
    if (!stepLog) continue;

    // 0a. Enforce per-run deadline before starting next step
    if (Date.now() >= deadlineMs) {
      const finishedAt = new Date().toISOString();
      const timeoutMsg = `Run timed out after exceeding execution deadline (${deadlineAt}).`;
      stepLog.status = 'failed';
      stepLog.finishedAt = finishedAt;
      stepLog.outputSummary = timeoutMsg;
      run.status = 'failed';
      run.finishedAt = finishedAt;
      run.summary = `Timed out at Step ${bpStep.order} ("${bpStep.title}"): ${timeoutMsg}`;
      await appendAudit(db, {
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        appSource: 'runtime',
        action: 'agent_run.timeout',
        resourceType: 'run',
        resourceId: run.id,
        summary: `${agent.name}: ${timeoutMsg}`,
        outcome: 'blocked',
        metadata: { agentId: agent.id, stepId: bpStep.id, stepOrder: bpStep.order, deadlineAt },
      });
      return db.saveAgentRun(run, { executionContext: ctx.stepOutputs, waitingJobId: null });
    }

    // 0b. Evaluate structured step condition (if any) before running
    const condEval = evaluateStepCondition(bpStep.condition, ctx);
    if (!condEval.shouldRun) {
      const skippedAt = new Date().toISOString();
      stepLog.status = 'skipped';
      stepLog.startedAt = stepLog.startedAt ?? skippedAt;
      stepLog.finishedAt = skippedAt;
      stepLog.durationMs = 0;
      stepLog.outputSummary = `Skipped: condition "${bpStep.condition}" evaluated to false${
        condEval.reason ? ` (${condEval.reason})` : ''
      }.`;
      await db.saveAgentRun(run, { executionContext: ctx.stepOutputs });
      continue;
    }

    const rawActionParams =
      bpStep.actionParams && typeof bpStep.actionParams === 'object' ? bpStep.actionParams : {};
    const resolvedParams = interpolateValue(rawActionParams, ctx) as Record<string, unknown>;
    const stepStartMs = Date.now();
    stepLog.startedAt = stepLog.startedAt ?? new Date(stepStartMs).toISOString();
    stepLog.inputSnapshot = resolvedParams;

    // 1. Resolve live Enterprise Connector & verify it is enabled
    const connector = resolveStepConnector(bpStep, resolvedParams, connectors, agent, ctx);
    if (connector) {
      stepLog.connectorName = connector.name;
    }

    if (connector && !connector.enabled) {
      const finishedAt = new Date().toISOString();
      const blockMsg = `Policy Blocked: Enterprise Connector "${connector.name}" is currently disabled in Admin Portal.`;
      stepLog.status = 'failed';
      stepLog.finishedAt = finishedAt;
      stepLog.durationMs = Math.max(8, Date.now() - stepStartMs);
      stepLog.policyTriggered = `Connector Disabled: ${connector.name}`;
      stepLog.outputSummary = blockMsg;
      stepLog.artifacts = [
        {
          label: 'Connector Governance Block',
          type: 'json',
          content: JSON.stringify(
            {
              blocked: true,
              reason: blockMsg,
              connectorId: connector.id,
              connectorName: connector.name,
              stepOrder: bpStep.order,
            },
            null,
            2
          ),
        },
      ];
      run.status = 'failed';
      run.finishedAt = finishedAt;
      run.summary = `Blocked at Step ${bpStep.order} ("${bpStep.title}"): ${blockMsg}`;

      await appendAudit(db, {
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        appSource: 'runtime',
        action: 'policy.connector_disabled',
        resourceType: 'run',
        resourceId: run.id,
        summary: `${agent.name}: ${blockMsg}`,
        outcome: 'blocked',
        metadata: {
          agentId: agent.id,
          connectorId: connector.id,
          stepId: bpStep.id,
          stepOrder: bpStep.order,
        },
      });

      return db.saveAgentRun(run, { executionContext: ctx.stepOutputs, waitingJobId: null });
    }

    // 2. Evaluate Email Egress Domain Policy (pol_email_domains) BEFORE sending or approving
    if (bpStep.capability === 'email.send' && egressPolicy?.enabled) {
      const allowedDomains = (
        egressPolicy.allowedDomains && egressPolicy.allowedDomains.length > 0
          ? egressPolicy.allowedDomains
          : connector?.allowedDomains ?? []
      ).map((d) => d.toLowerCase().trim());

      const recipients = [
        ...extractEmailsFromField(resolvedParams.to),
        ...extractEmailsFromField(resolvedParams.cc),
      ];

      const violation = recipients.find((email) => {
        const domain = email.split('@')[1]?.toLowerCase().trim() ?? '';
        return domain.length > 0 && allowedDomains.length > 0 && !allowedDomains.includes(domain);
      });

      if (violation && egressPolicy.enforcement === 'block') {
        const badDomain = violation.split('@')[1] ?? violation;
        const finishedAt = new Date().toISOString();
        const blockMsg = `Egress Policy Violation (${egressPolicy.name}): Recipient "${violation}" (domain "${badDomain}") is not in approved domains [${allowedDomains.join(', ')}].`;
        stepLog.status = 'failed';
        stepLog.finishedAt = finishedAt;
        stepLog.durationMs = Math.max(8, Date.now() - stepStartMs);
        stepLog.policyTriggered = `Policy: ${egressPolicy.name}`;
        stepLog.outputSummary = blockMsg;
        stepLog.artifacts = [
          {
            label: 'Email Egress Policy Violation',
            type: 'json',
            content: JSON.stringify(
              {
                blocked: true,
                policyId: egressPolicy.id,
                policyName: egressPolicy.name,
                blockedRecipient: violation,
                blockedDomain: badDomain,
                allowedDomains,
              },
              null,
              2
            ),
          },
        ];
        run.status = 'failed';
        run.finishedAt = finishedAt;
        run.summary = `Blocked at Step ${bpStep.order} ("${bpStep.title}") by Egress Policy: domain "${badDomain}" not allowlisted.`;

        await appendAudit(db, {
          actorId: actor.id,
          actorName: actor.name,
          actorRole: actor.role,
          appSource: 'runtime',
          action: 'policy.egress_blocked',
          resourceType: 'run',
          resourceId: run.id,
          summary: `${agent.name}: ${blockMsg}`,
          outcome: 'blocked',
          metadata: {
            agentId: agent.id,
            policyId: egressPolicy.id,
            blockedRecipient: violation,
            blockedDomain: badDomain,
            allowedDomains,
          },
        });

        return db.saveAgentRun(run, { executionContext: ctx.stepOutputs, waitingJobId: null });
      }
    }

    // 3. Evaluate Maker-Checker Dual Control Policy (pol_maker_checker_wire)
    const thresholdAmount = mcPolicy?.thresholdAmount ?? 25_000;
    const observedVariance = await evaluateObservedVariance(db, resolvedParams, ctx);
    const isMutatingCapability =
      bpStep.capability === 'email.send' ||
      bpStep.capability === 'desktop.action' ||
      bpStep.capability === 'mobile.action' ||
      bpStep.capability === 'browser.automate' ||
      (bpStep.capability === 'http.request' &&
        String(resolvedParams.method ?? 'POST').toUpperCase() !== 'GET');
    const isHighRiskConnector =
      connector?.riskTier === 'HIGH_RISK_APPROVAL' && bpStep.capability !== 'email.read';
    const varianceBreached = Boolean(
      mcPolicy?.enabled && isMutatingCapability && observedVariance >= thresholdAmount
    );
    const policyTriggeredGate = Boolean(
      mcPolicy?.enabled &&
        mcPolicy.enforcement === 'require_approval' &&
        (isHighRiskConnector || varianceBreached)
    );

    const shouldPause =
      (bpStep.requiresHumanApproval || policyTriggeredGate) &&
      !(i === startIndex && skipApprovalAtStartIndex);

    if (shouldPause) {
      stepLog.status = 'awaiting_approval';
      stepLog.policyTriggered =
        mcPolicy?.enabled && (varianceBreached || isHighRiskConnector || bpStep.requiresHumanApproval)
          ? `Policy: ${mcPolicy.name}`
          : 'Policy: Blueprint Dual-Control Approval Gate';
      stepLog.approvalPrompt =
        bpStep.approvalPrompt ??
        `Approve Step ${bpStep.order} ("${bpStep.title}"${
          connector ? ` via ${connector.name}` : ''
        }) before continuing execution.`;
      stepLog.artifacts = await buildApprovalPreview(db, bpStep, resolvedParams, settings, ctx);
      stepLog.outputSummary = `Paused at maker-checker approval gate for "${bpStep.title}" (${stepLog.policyTriggered}).`;

      run.status = 'awaiting_approval';
      run.summary = `Paused at Step ${bpStep.order}/${blueprint.length} ("${bpStep.title}") awaiting independent Checker countersignature.`;

      await appendAudit(db, {
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        appSource: 'runtime',
        action: 'approval.requested',
        resourceType: 'approval',
        resourceId: run.id,
        summary: `${agent.name} paused at Step ${bpStep.order} ("${bpStep.title}") — ${stepLog.policyTriggered}.`,
        outcome: 'warning',
        metadata: {
          agentId: agent.id,
          stepId: bpStep.id,
          stepOrder: bpStep.order,
          policyTriggered: stepLog.policyTriggered,
          observedVariance,
          mode: run.mode,
        },
      });

      // Persist full ctx.stepOutputs so {{vars}} survive the approval pause!
      return db.saveAgentRun(run, {
        executionContext: ctx.stepOutputs,
        waitingJobId: null,
      });
    }

    // 4. Execute step capability with deadline enforcement and onError/maxRetries handling
    stepLog.status = 'running';
    await db.saveAgentRun(run, { executionContext: ctx.stepOutputs });

    const onError = bpStep.onError ?? 'abort';
    const maxRetries =
      onError === 'retry' ? Math.max(0, Math.min(5, Math.round(bpStep.maxRetries ?? 2))) : 0;
    const baseBackoffMs = process.env.VITEST || process.env.NODE_ENV === 'test' ? 10 : 250;

    let outcome: StepExecutionOutcome | undefined;
    let lastError: unknown;
    let attemptsMade = 0;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      attemptsMade = attempt + 1;
      try {
        const remainingTimeout = Math.max(1_000, deadlineMs - Date.now());
        outcome = await runWithDeadline(
          executeStepCapability(
            db,
            agent,
            run.id,
            bpStep,
            resolvedParams,
            run.mode,
            ctx,
            settings,
            actor,
            connector,
            { ...options, timeoutMs: remainingTimeout }
          ),
          deadlineMs
        );
        lastError = undefined;
        break;
      } catch (err) {
        lastError = err;
        if (attempt < maxRetries && !isNonRetryableError(err) && Date.now() < deadlineMs) {
          const delay = Math.min(baseBackoffMs * 2 ** attempt, Math.max(0, deadlineMs - Date.now()));
          if (delay > 0) {
            await sleepMs(delay);
          }
          continue;
        }
        break;
      }
    }

    if (outcome) {
      // Desktop thick-client dispatch: pause run in `running` state awaiting worker /result!
      if (outcome.awaitingWorkerJob) {
        const job = outcome.awaitingWorkerJob;
        stepLog.status = 'running';
        stepLog.outputSummary = outcome.outputSummary;
        stepLog.artifacts = outcome.artifacts;
        if (outcome.contextPatch) {
          Object.assign(ctx.stepOutputs, outcome.contextPatch);
        }
        run.status = 'running';
        run.summary = `Dispatched Step ${bpStep.order}/${blueprint.length} ("${bpStep.title}") to Desktop/VDI Worker (job ${job.id}) — awaiting worker result.`;
        return db.saveAgentRun(run, {
          executionContext: ctx.stepOutputs,
          waitingJobId: job.id,
        });
      }

      const finishedMs = Date.now();
      stepLog.status = 'completed';
      stepLog.finishedAt = new Date(finishedMs).toISOString();
      stepLog.durationMs = Math.max(12, finishedMs - stepStartMs);
      stepLog.outputSummary =
        attemptsMade > 1
          ? `${outcome.outputSummary} (succeeded on attempt ${attemptsMade})`
          : outcome.outputSummary;
      stepLog.artifacts = outcome.artifacts;

      ctx.stepOutputs[`step_${bpStep.order}_summary`] = stepLog.outputSummary;
      ctx.stepOutputs[bpStep.id] = stepLog.outputSummary;
      if (outcome.contextPatch) {
        Object.assign(ctx.stepOutputs, outcome.contextPatch);
        if (typeof outcome.contextPatch.wire_ref === 'string') {
          ctx.inputs.reference_id = outcome.contextPatch.wire_ref;
        }
        if (typeof outcome.contextPatch.counterparty_name === 'string') {
          ctx.inputs.counterparty_name = outcome.contextPatch.counterparty_name;
        }
        if (typeof outcome.contextPatch.transaction_amount === 'number') {
          ctx.inputs.transaction_amount = outcome.contextPatch.transaction_amount;
        }
      }

      await db.saveAgentRun(run, { executionContext: ctx.stepOutputs, waitingJobId: null });
      continue;
    }

    // Step failed after exhausting retries — apply onError policy
    const finishedMs = Date.now();
    const finishedAt = new Date(finishedMs).toISOString();
    const errMsg = lastError instanceof Error ? lastError.message : String(lastError);

    if (onError === 'skip' && !isNonRetryableError(lastError)) {
      stepLog.status = 'skipped';
      stepLog.finishedAt = finishedAt;
      stepLog.durationMs = Math.max(12, finishedMs - stepStartMs);
      stepLog.outputSummary = `Skipped after error (onError=skip): ${errMsg}`;
      await appendAudit(db, {
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        appSource: 'runtime',
        action: 'agent_run.step_skipped',
        resourceType: 'run',
        resourceId: run.id,
        summary: `${agent.name} skipped Step ${bpStep.order} ("${bpStep.title}") after error: ${errMsg}`,
        outcome: 'warning',
        metadata: { agentId: agent.id, stepId: bpStep.id, stepOrder: bpStep.order, error: errMsg },
      });
      await db.saveAgentRun(run, { executionContext: ctx.stepOutputs, waitingJobId: null });
      continue;
    }

    if (onError === 'ask_human' && !isNonRetryableError(lastError)) {
      stepLog.status = 'awaiting_approval';
      stepLog.policyTriggered = 'onError: ask_human';
      stepLog.approvalPrompt = `Step ${bpStep.order} ("${bpStep.title}") failed with error: ${errMsg}. Approve to retry/continue or reject to cancel the run.`;
      stepLog.outputSummary = `Paused for human intervention after error: ${errMsg}`;
      run.status = 'awaiting_approval';
      run.summary = `Paused at Step ${bpStep.order}/${blueprint.length} ("${bpStep.title}") for human intervention after error: ${errMsg}`;
      await appendAudit(db, {
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        appSource: 'runtime',
        action: 'approval.error_escalation',
        resourceType: 'approval',
        resourceId: run.id,
        summary: `${agent.name} escalated Step ${bpStep.order} error to human review: ${errMsg}`,
        outcome: 'warning',
        metadata: { agentId: agent.id, stepId: bpStep.id, stepOrder: bpStep.order, error: errMsg },
      });
      return db.saveAgentRun(run, { executionContext: ctx.stepOutputs, waitingJobId: null });
    }

    stepLog.status = 'failed';
    stepLog.finishedAt = finishedAt;
    stepLog.durationMs = Math.max(12, finishedMs - stepStartMs);
    stepLog.outputSummary =
      attemptsMade > 1
        ? `Step failed after ${attemptsMade} attempt(s): ${errMsg}`
        : `Step failed: ${errMsg}`;
    run.status = 'failed';
    run.finishedAt = finishedAt;
    run.summary = `Run failed at Step ${bpStep.order} ("${bpStep.title}"): ${errMsg}`;

    await appendAudit(db, {
      actorId: actor.id,
      actorName: actor.name,
      actorRole: actor.role,
      appSource: 'runtime',
      action: 'agent_run.failed',
      resourceType: 'run',
      resourceId: run.id,
      summary: `${agent.name} failed at Step ${bpStep.order} ("${bpStep.title}"): ${errMsg}`,
      outcome: 'blocked',
      metadata: {
        agentId: agent.id,
        stepId: bpStep.id,
        stepOrder: bpStep.order,
        attempts: attemptsMade,
        error: errMsg,
      },
    });

    return db.saveAgentRun(run, { executionContext: ctx.stepOutputs, waitingJobId: null });
  }

  run.status = 'completed';
  run.finishedAt = new Date().toISOString();
  const approvedCount = run.steps.filter((s) => s.approvalDecision?.approved).length;
  const skippedCount = run.steps.filter((s) => s.status === 'skipped').length;
  const lastOutlookSummary = [...run.steps]
    .reverse()
    .find((s) => s.status === 'completed' && s.outputSummary?.startsWith('Outlook Desktop COM'))
    ?.outputSummary;
  run.summary = `Completed all ${run.steps.length} steps in ${
    run.mode === 'live' ? 'LIVE' : 'DRY-RUN'
  } mode${
    approvedCount > 0 ? ` with ${approvedCount} dual-control approval sign-off(s)` : ''
  }${skippedCount > 0 ? ` (${skippedCount} skipped)` : ''}.${
    lastOutlookSummary ? ` ${lastOutlookSummary}` : ''
  }`;

  await appendAudit(db, {
    actorId: actor.id,
    actorName: actor.name,
    actorRole: actor.role,
    appSource: 'runtime',
    action: 'agent_run.completed',
    resourceType: 'run',
    resourceId: run.id,
    summary: `${agent.name} completed run ${run.id} (${run.mode.toUpperCase()}) with ${approvedCount} dual-control approval(s).`,
    outcome: 'success',
    metadata: {
      agentId: agent.id,
      mode: run.mode,
      stepsCompleted: run.steps.length,
      approvedCount,
      skippedCount,
      holdReference: ctx.stepOutputs.hold_reference,
      caseId: ctx.stepOutputs.case_id,
    },
  });

  return db.saveAgentRun(run, { executionContext: ctx.stepOutputs, waitingJobId: null });
}

export async function startAgentRun(
  db: ClonerDatabase,
  agent: AgentSpec,
  payload: { mode: 'dry_run' | 'live'; inputs: Record<string, unknown> },
  settings: InternalSettings,
  actor: ActorContext = DEFAULT_ACTOR,
  options: RunExecutionOptions = {}
): Promise<AgentRun> {
  // Enforce lifecycle & status gates before executing
  if (agent.status === 'paused') {
    throw new HttpError(
      409,
      `Agent "${agent.name}" is currently paused and cannot be executed until reactivated.`
    );
  }
  if (payload.mode === 'live' && (agent.environment !== 'production' || agent.status !== 'active')) {
    throw new HttpError(
      403,
      `Live execution requires agent "${agent.name}" to be active in PRODUCTION (current environment="${agent.environment}", status="${agent.status}"). Promote via Four-Eyes approval or run in dry_run mode.`
    );
  }

  const blueprintSnapshot: AgentBlueprintStep[] = Array.isArray(agent.blueprint)
    ? structuredClone(agent.blueprint)
    : [];
  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();
  const timeoutMs = Math.max(500, options.timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS);
  const deadlineAt = new Date(startedMs + timeoutMs).toISOString();
  const connectors = await db.listConnectors();
  const initialCtx: ExecutionContext = { inputs: payload.inputs ?? {}, stepOutputs: {} };

  const initialSteps: RunStepLog[] = blueprintSnapshot.map((bp, idx) => {
    const safeParams = bp.actionParams && typeof bp.actionParams === 'object' ? bp.actionParams : {};
    const conn = resolveStepConnector(bp, safeParams, connectors, agent, initialCtx);
    return {
      stepId: bp.id || createId('bps'),
      order: typeof bp.order === 'number' ? bp.order : idx + 1,
      title: bp.title || `Step ${idx + 1}`,
      capability: bp.capability,
      connectorName: conn?.name,
      status: 'pending',
      approvalPrompt: bp.approvalPrompt,
    };
  });

  const run: AgentRun = {
    id: createId('run'),
    agentId: agent.id,
    agentName: agent.name,
    initiatedBy: actor.name,
    initiatedRole: actor.role,
    mode: payload.mode,
    status: 'running',
    inputs: payload.inputs ?? {},
    steps: initialSteps,
    startedAt,
  };

  await db.saveAgentRun(run, {
    initiatedById: actor.id,
    blueprintSnapshot,
    executionContext: {},
    deadlineAt,
    waitingJobId: null,
  });

  await appendAudit(db, {
    actorId: actor.id,
    actorName: actor.name,
    actorRole: actor.role,
    appSource: 'workforce',
    action: 'agent_run.started',
    resourceType: 'run',
    resourceId: run.id,
    summary: `${actor.name} (${actor.role}) launched ${agent.name} in ${payload.mode.toUpperCase()} mode.`,
    outcome: 'success',
    metadata: {
      agentId: agent.id,
      agentEnvironment: agent.environment,
      mode: payload.mode,
      delegationDepth: options.delegationDepth ?? 0,
      parentRunId: options.parentRunId,
      deadlineAt,
    },
  });

  return advanceRunExecution({
    db,
    agent,
    blueprint: blueprintSnapshot,
    run,
    startIndex: 0,
    skipApprovalAtStartIndex: false,
    settings,
    actor,
    persistedContext: {},
    deadlineAt,
    options,
  });
}

export async function decideRunApproval(
  db: ClonerDatabase,
  agent: AgentSpec,
  runId: string,
  decision: {
    approved: boolean;
    note?: string;
    approverRole?: UserRole;
    approverName?: string;
  },
  settings: InternalSettings,
  actor: ActorContext = DEFAULT_ACTOR
): Promise<AgentRun> {
  const run = await db.getAgentRun(runId);
  if (!run || run.agentId !== agent.id) {
    throw new HttpError(404, 'Agent run not found');
  }

  const awaitingStepIndex = run.steps.findIndex((s) => s.status === 'awaiting_approval');
  if (awaitingStepIndex === -1) {
    throw new HttpError(400, 'This run does not have a step awaiting human approval');
  }

  // Always derive approver identity strictly from verified actor context (never from untrusted body fields).
  const approverId = actor.id;
  const approverName = actor.name;
  const approverRole: UserRole = actor.role;
  const effectiveActor: ActorContext = {
    id: approverId,
    name: approverName,
    role: approverRole,
    email: actor.email,
    authenticated: actor.authenticated,
    authSource: actor.authSource,
  };

  const targetStep = run.steps[awaitingStepIndex];
  const [runtime, securityConfig, mcPolicy] = await Promise.all([
    db.getRunRuntimeState(run.id),
    db.getSecurityConfig(),
    db.getPolicy('pol_maker_checker_wire'),
  ]);
  const blueprint = runtime?.blueprintSnapshot ?? agent.blueprint;
  const bpIndex = blueprint.findIndex((b) => b.id === targetStep.stepId);
  const resumeIndex = bpIndex !== -1 ? bpIndex : awaitingStepIndex;

  const requireFourEyes =
    securityConfig.fourEyesEnforced || Boolean(mcPolicy?.enabled && mcPolicy.requireFourEyes);

  // Four-Eyes Separation of Duties Enforcement (ID-based, NO admin self-approval exemption)
  if (decision.approved && requireFourEyes) {
    const isForbiddenRole = approverRole === 'maker' || approverRole === 'auditor';
    const initiatedById = runtime?.initiatedById;
    const isSelfApproval = initiatedById
      ? approverId === initiatedById
      : Boolean(run.initiatedBy) && approverName === run.initiatedBy;

    if (isForbiddenRole || isSelfApproval) {
      const initiator = run.initiatedBy ?? approverName;
      const violationMsg = `Four-Eyes Separation of Duties violation: '${initiator}' cannot self-approve a dual-control checkpoint (and Makers/Auditors cannot approve). Switch to an independent Checker or Admin to countersign.`;

      await appendAudit(db, {
        actorId: effectiveActor.id,
        actorName: effectiveActor.name,
        actorRole: effectiveActor.role,
        appSource: 'workforce',
        action: 'approval.four_eyes_blocked',
        resourceType: 'approval',
        resourceId: run.id,
        summary: `Blocked approval attempt by ${approverName} (${approverRole}) on ${agent.name} Step ${targetStep.order} ("${targetStep.title}").`,
        outcome: 'blocked',
        metadata: {
          agentId: agent.id,
          runId: run.id,
          stepId: targetStep.stepId,
          initiatedBy: run.initiatedBy,
          initiatedById,
          attemptedBy: approverName,
          attemptedById: approverId,
          attemptedRole: approverRole,
        },
      });

      throw new HttpError(403, violationMsg);
    }
  }

  const decidedAt = new Date().toISOString();
  const signatureHash = crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        runId: run.id,
        agentId: agent.id,
        stepId: targetStep.stepId,
        approved: decision.approved,
        decidedById: approverId,
        decidedBy: approverName,
        decidedRole: approverRole,
        decidedAt,
        note: decision.note?.trim() ?? '',
      })
    )
    .digest('hex');

  targetStep.approvalDecision = {
    approved: decision.approved,
    note: decision.note?.trim() || undefined,
    decidedBy: approverName,
    decidedRole: approverRole,
    signatureHash,
    decidedAt,
  };

  if (!decision.approved) {
    targetStep.status = 'rejected';
    targetStep.finishedAt = decidedAt;
    targetStep.outputSummary = `Rejected by ${approverName} (${approverRole})${
      decision.note?.trim() ? `: "${decision.note.trim()}"` : '.'
    }`;

    for (let i = awaitingStepIndex + 1; i < run.steps.length; i++) {
      if (run.steps[i].status === 'pending') {
        run.steps[i].status = 'skipped';
        run.steps[i].outputSummary = 'Skipped because an earlier approval checkpoint was rejected.';
      }
    }

    run.status = 'cancelled';
    run.finishedAt = decidedAt;
    run.summary = `Cancelled at Step ${targetStep.order} ("${targetStep.title}") — rejected by ${approverName} (${approverRole})${
      decision.note?.trim() ? ` (${decision.note.trim()})` : ''
    }.`;

    await appendAudit(db, {
      actorId: effectiveActor.id,
      actorName: effectiveActor.name,
      actorRole: effectiveActor.role,
      appSource: 'workforce',
      action: 'approval.rejected',
      resourceType: 'approval',
      resourceId: run.id,
      summary: `${approverName} (${approverRole}) REJECTED Step ${targetStep.order} ("${targetStep.title}") on ${agent.name}.`,
      outcome: 'rejected',
      metadata: {
        agentId: agent.id,
        stepId: targetStep.stepId,
        stepOrder: targetStep.order,
        signatureHash,
        note: decision.note?.trim(),
      },
    });

    return db.saveAgentRun(run, { waitingJobId: null });
  }

  await appendAudit(db, {
    actorId: effectiveActor.id,
    actorName: effectiveActor.name,
    actorRole: effectiveActor.role,
    appSource: 'workforce',
    action: 'approval.approved',
    resourceType: 'approval',
    resourceId: run.id,
    summary: `${approverName} (${approverRole}) COUNTERSIGNED Step ${targetStep.order} ("${targetStep.title}") on ${agent.name} [sig ${signatureHash.slice(0, 12)}].`,
    outcome: 'success',
    metadata: {
      agentId: agent.id,
      stepId: targetStep.stepId,
      stepOrder: targetStep.order,
      signatureHash,
      note: decision.note?.trim(),
    },
  });

  // Grant a fresh execution budget window from the moment of approval so slow human reviews don't falsely time out execution
  const resumedDeadlineAt = new Date(Date.now() + DEFAULT_RUN_TIMEOUT_MS).toISOString();
  run.status = 'running';
  await db.saveAgentRun(run, { deadlineAt: resumedDeadlineAt, waitingJobId: null });
  return advanceRunExecution({
    db,
    agent,
    blueprint,
    run,
    startIndex: resumeIndex,
    skipApprovalAtStartIndex: true,
    settings,
    actor: effectiveActor,
    persistedContext: runtime?.executionContext,
    deadlineAt: resumedDeadlineAt,
  });
}

function isSimulatedWorkerOutput(output: string | undefined): boolean {
  if (!output) return false;
  if (/simulated\/acknowledged|live_telemetry/i.test(output)) return true;
  try {
    const parsed = JSON.parse(output) as Record<string, unknown>;
    return parsed.simulated === true || parsed.mode === 'simulated';
  } catch {
    return false;
  }
}

/**
 * Resumes an AgentRun that paused waiting for a DesktopWorkerJob when the worker posts `/result`.
 */
export async function resumeRunFromWorkerJob(
  db: ClonerDatabase,
  job: DesktopWorkerJob,
  settings: InternalSettings,
  actor: ActorContext = DEFAULT_ACTOR
): Promise<AgentRun | null> {
  const found = await db.findRunByWaitingJobId(job.id);
  if (!found) return null;

  const { run, runtime } = found;
  if (run.status !== 'running') return run;

  const agent = await db.getAgent(run.agentId);
  if (!agent) return null;

  const blueprint = runtime.blueprintSnapshot ?? agent.blueprint;
  const bpIndex = blueprint.findIndex((b) => b.id === job.stepId);
  const stepLog = run.steps.find((s) => s.stepId === job.stepId);
  if (bpIndex === -1 || !stepLog) return null;

  const bpStep = blueprint[bpIndex];
  const finishedAt = job.completedAt ?? new Date().toISOString();
  const startedMs = stepLog.startedAt ? Date.parse(stepLog.startedAt) : Date.now();
  const durationMs = Math.max(12, Date.parse(finishedAt) - startedMs);
  const nextContext: Record<string, unknown> = {
    ...runtime.executionContext,
    worker_job_id: job.id,
    worker_job_status: job.status,
    worker_job_output: job.output ?? '',
  };

  if (job.status === 'completed') {
    const simulated = isSimulatedWorkerOutput(job.output);
    let outlookSummary: string | undefined;
    if (!simulated && job.output) {
      try {
        const parsedOut = JSON.parse(job.output) as Record<string, unknown>;
        if (parsedOut.method === 'outlook_com') {
          const action = typeof parsedOut.action === 'string' ? parsedOut.action : '';
          const movedCount =
            typeof parsedOut.movedCount === 'number' ? parsedOut.movedCount : undefined;
          const matchedSubject =
            typeof parsedOut.matchedSubject === 'string' && parsedOut.matchedSubject.trim()
              ? parsedOut.matchedSubject.trim()
              : undefined;
          const matchedSender =
            typeof parsedOut.matchedSender === 'string' && parsedOut.matchedSender.trim()
              ? parsedOut.matchedSender.trim()
              : undefined;
          const targetFolder =
            typeof parsedOut.targetFolder === 'string' && parsedOut.targetFolder.trim()
              ? parsedOut.targetFolder.trim()
              : undefined;
          const bodyPreview =
            typeof parsedOut.bodyPreview === 'string' && parsedOut.bodyPreview.trim()
              ? parsedOut.bodyPreview.trim()
              : undefined;

          if (matchedSubject) nextContext.outlook_matched_subject = matchedSubject;
          if (matchedSender) nextContext.outlook_matched_sender = matchedSender;
          if (targetFolder) nextContext.outlook_target_folder = targetFolder;
          if (movedCount !== undefined) nextContext.outlook_moved_count = movedCount;
          if (bodyPreview) nextContext.outlook_body_preview = bodyPreview;

          const workerLabel = job.workerId ?? 'worker';
          if (action === 'move_email' || movedCount !== undefined) {
            const count = movedCount ?? 1;
            outlookSummary = `Outlook Desktop COM (${workerLabel}): Moved ${count} email${
              count === 1 ? '' : 's'
            }${matchedSubject ? ` ("${matchedSubject}")` : ''}${
              matchedSender ? ` from ${matchedSender}` : ''
            } to folder "${targetFolder ?? 'target'}".`;
          } else if (action === 'open_email') {
            outlookSummary = `Outlook Desktop COM (${workerLabel}): Opened email${
              matchedSubject ? ` "${matchedSubject}"` : ''
            }${matchedSender ? ` from ${matchedSender}` : ''}.`;
          } else if (action === 'read_email') {
            outlookSummary = `Outlook Desktop COM (${workerLabel}): Read email${
              matchedSubject ? ` "${matchedSubject}"` : ''
            }${matchedSender ? ` from ${matchedSender}` : ''}.`;
          } else {
            outlookSummary = `Outlook Desktop COM (${workerLabel}): Completed ${
              action || 'action'
            } on ${job.targetApp}.`;
          }
        }
      } catch {
        // Plain-text worker output; keep default summary
      }
    }

    stepLog.status = 'completed';
    stepLog.finishedAt = finishedAt;
    stepLog.durationMs = durationMs;
    stepLog.outputSummary = simulated
      ? `[SIMULATED] Desktop/VDI Worker (${job.workerId ?? 'worker'}) acknowledged job ${job.id} (${job.targetApp}) in simulated mode.`
      : outlookSummary ??
        `Desktop/VDI Worker (${job.workerId ?? 'worker'}) completed job ${job.id} (${job.targetApp}).`;
    stepLog.artifacts = [
      ...(stepLog.artifacts ?? []),
      {
        label: simulated
          ? `Simulated Desktop Worker Result (${job.id})`
          : outlookSummary
            ? `Outlook Desktop COM Result (${job.id})`
            : `Desktop Worker Execution Result (${job.id})`,
        type: 'json',
        content: JSON.stringify(
          {
            jobId: job.id,
            workerId: job.workerId,
            status: job.status,
            simulated,
            completedAt: finishedAt,
            output: job.output,
          },
          null,
          2
        ),
      },
    ];
    nextContext[`step_${bpStep.order}_summary`] = stepLog.outputSummary;
    nextContext[bpStep.id] = stepLog.outputSummary;

    const deadlineAt = runtime.deadlineAt ?? new Date(Date.now() + DEFAULT_RUN_TIMEOUT_MS).toISOString();
    await db.saveAgentRun(run, {
      executionContext: nextContext,
      waitingJobId: null,
    });

    return advanceRunExecution({
      db,
      agent,
      blueprint,
      run,
      startIndex: bpIndex + 1,
      skipApprovalAtStartIndex: false,
      settings,
      actor,
      persistedContext: nextContext,
      deadlineAt,
    });
  }

  // Worker job failed
  const errMsg = job.output?.trim() || `Desktop/VDI worker job ${job.id} failed.`;
  const onError = bpStep.onError ?? 'abort';

  if (onError === 'skip') {
    stepLog.status = 'skipped';
    stepLog.finishedAt = finishedAt;
    stepLog.durationMs = durationMs;
    stepLog.outputSummary = `Skipped after desktop worker failure (onError=skip): ${errMsg}`;
    const deadlineAt = runtime.deadlineAt ?? new Date(Date.now() + DEFAULT_RUN_TIMEOUT_MS).toISOString();
    await db.saveAgentRun(run, { executionContext: nextContext, waitingJobId: null });
    return advanceRunExecution({
      db,
      agent,
      blueprint,
      run,
      startIndex: bpIndex + 1,
      skipApprovalAtStartIndex: false,
      settings,
      actor,
      persistedContext: nextContext,
      deadlineAt,
    });
  }

  if (onError === 'ask_human') {
    stepLog.status = 'awaiting_approval';
    stepLog.policyTriggered = 'onError: ask_human';
    stepLog.approvalPrompt = `Desktop/VDI worker job ${job.id} failed (${errMsg}). Approve to re-dispatch or reject to cancel.`;
    stepLog.outputSummary = `Paused for human review after desktop worker failure: ${errMsg}`;
    run.status = 'awaiting_approval';
    run.summary = `Paused at Step ${bpStep.order}/${blueprint.length} ("${bpStep.title}") after desktop worker failure.`;
    return db.saveAgentRun(run, { executionContext: nextContext, waitingJobId: null });
  }

  stepLog.status = 'failed';
  stepLog.finishedAt = finishedAt;
  stepLog.durationMs = durationMs;
  stepLog.outputSummary = `Desktop worker job ${job.id} failed: ${errMsg}`;
  stepLog.artifacts = [
    ...(stepLog.artifacts ?? []),
    {
      label: `Desktop Worker Failure (${job.id})`,
      type: 'json',
      content: JSON.stringify(
        { jobId: job.id, workerId: job.workerId, status: job.status, output: job.output },
        null,
        2
      ),
    },
  ];
  run.status = 'failed';
  run.finishedAt = finishedAt;
  run.summary = `Run failed at Step ${bpStep.order} ("${bpStep.title}"): ${errMsg}`;

  await appendAudit(db, {
    actorId: actor.id,
    actorName: actor.name,
    actorRole: actor.role,
    appSource: 'runtime',
    action: 'agent_run.failed',
    resourceType: 'run',
    resourceId: run.id,
    summary: `${agent.name} failed at Step ${bpStep.order} ("${bpStep.title}") after worker job ${job.id} failed.`,
    outcome: 'blocked',
    metadata: { agentId: agent.id, stepId: bpStep.id, jobId: job.id, error: errMsg },
  });

  return db.saveAgentRun(run, { executionContext: nextContext, waitingJobId: null });
}

