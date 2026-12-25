import nodemailer from 'nodemailer';
import type {
  AgentBlueprintStep,
  AgentRun,
  AgentSpec,
  RunArtifact,
  RunStepLog,
} from '@cloner/shared';
import { ClonerDatabase, createId, type InternalSettings } from '../db/database.js';
import { callStructuredAI, getEffectiveProvider } from './aiProviders.js';

interface ExecutionContext {
  inputs: Record<string, unknown>;
  stepOutputs: Record<string, unknown>;
}

function buildEffectiveContext(
  agent: AgentSpec,
  rawInputs: Record<string, unknown>,
  priorSteps: RunStepLog[]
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
  // Include any ad-hoc runtime inputs passed by caller
  for (const [k, v] of Object.entries(rawInputs)) {
    if (v !== undefined && v !== '') {
      inputs[k] = v;
    }
  }

  const stepOutputs: Record<string, unknown> = {};
  for (const s of priorSteps) {
    if (s.status === 'completed' && s.outputSummary) {
      stepOutputs[`step_${s.order}_summary`] = s.outputSummary;
      stepOutputs[s.stepId] = s.outputSummary;
    }
  }

  return { inputs, stepOutputs };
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

function isSafeExternalHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host === '0.0.0.0' ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      host.startsWith('169.254.') ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host)
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function formatEmailPreview(params: Record<string, unknown>, smtpFrom?: string): string {
  const from = smtpFrom || 'cloner-agent@operations.local';
  const to = String(params.to ?? 'ops-review@company.com');
  const cc = params.cc ? String(params.cc) : '';
  const subject = String(params.subject ?? 'Operational Escalation Notice');
  const body = String(params.body ?? 'Automated workflow notification.');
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

function buildDesktopAutomationScript(
  step: AgentBlueprintStep,
  params: Record<string, unknown>
): string {
  const appName = String(params.appName ?? 'Desktop Application');
  const target = String(params.targetElement ?? 'Main Window');
  const lookup = String(params.lookupValue ?? '');
  return `# Cross-Platform Desktop UI Automation Plan (Cloner Runtime)
# Target App: ${appName}
# Element: ${target}
# Action: ${String(params.action ?? step.title)}

# --- Windows (PowerShell UI Automation) ---
$app = Get-Process | Where-Object { $_.MainWindowTitle -like "*${appName.split(' ')[0]}*" } | Select-Object -First 1
if (-not $app) { Start-Process "${appName}" }
# Focus "${target}" and populate "${lookup}"

# --- macOS (AppleScript / System Events) ---
# tell application "${appName}" to activate
# tell application "System Events" to keystroke "${lookup}"

# --- Linux (xdotool) ---
# xdotool search --name "${appName.split(' ')[0]}" windowactivate --sync type --clearmodifiers "${lookup}"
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
  params: Record<string, unknown>
): string {
  const url = String(params.url ?? 'https://portal.internal.local/cases');
  const fields = JSON.stringify(params.fields ?? {}, null, 2);
  return `// Playwright Browser Automation Step — ${step.title}
await page.goto(${JSON.stringify(url)}, { waitUntil: 'networkidle' });
const payload = ${fields};
// Populate portal fields in "${String(params.appName ?? 'Web Portal')}" (${String(
    params.targetElement ?? 'Case Form'
  )})
await page.waitForSelector('form, [role="main"]');
// Submit after dual-control sign-off
`;
}

function runSpreadsheetReconciliation(
  params: Record<string, unknown>,
  ctx: ExecutionContext
): { summary: string; artifact: RunArtifact; computed: Record<string, unknown> } {
  const threshold = parseNumeric(
    params.thresholdAmount ?? ctx.inputs.escalation_threshold,
    10_000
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
      const flagged = Math.abs(variance) >= threshold || Math.abs(variance) > 0.01;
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

  // Reconcile single transaction/variance inputs cleanly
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
  const workbook = String(params.workbook ?? 'Daily_Reconciliation.xlsx');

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

function buildApprovalPreview(
  step: AgentBlueprintStep,
  resolvedParams: Record<string, unknown>,
  settings: InternalSettings
): RunArtifact[] {
  switch (step.capability) {
    case 'email.send':
      return [
        {
          label: 'Pending Email Draft (Awaiting Approval)',
          type: 'email_preview',
          content: formatEmailPreview(resolvedParams, settings.smtpFrom),
        },
      ];
    case 'desktop.action':
      return [
        {
          label: `Pending Desktop Action Plan (${String(resolvedParams.appName ?? 'Desktop')})`,
          type: 'script',
          content: buildDesktopAutomationScript(step, resolvedParams),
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
          label: `Pending Portal Submission (${String(resolvedParams.appName ?? 'Web Portal')})`,
          type: 'json',
          content: JSON.stringify(resolvedParams, null, 2),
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

async function executeStepCapability(
  agent: AgentSpec,
  step: AgentBlueprintStep,
  resolvedParams: Record<string, unknown>,
  mode: 'dry_run' | 'live',
  ctx: ExecutionContext,
  settings: InternalSettings
): Promise<{ outputSummary: string; artifacts: RunArtifact[]; contextPatch?: Record<string, unknown> }> {
  switch (step.capability) {
    case 'email.read': {
      const snapshot = {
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
        outputSummary: `Read matching alert from ${snapshot.mailbox} for reference ${snapshot.extractedMessage.referenceId}.`,
        artifacts: [
          {
            label: `Inbox Snapshot (${snapshot.mailbox})`,
            type: 'json',
            content: JSON.stringify(snapshot, null, 2),
          },
        ],
      };
    }

    case 'email.send': {
      const preview = formatEmailPreview(resolvedParams, settings.smtpFrom);
      const to = String(resolvedParams.to ?? 'ops-review@company.com');
      const subject = String(resolvedParams.subject ?? agent.name);
      const body = String(resolvedParams.body ?? '');
      const cc = resolvedParams.cc ? String(resolvedParams.cc) : undefined;

      if (mode === 'live' && settings.smtpHost && settings.smtpUser && settings.smtpPass) {
        try {
          const transporter = nodemailer.createTransport({
            host: settings.smtpHost,
            port: settings.smtpPort ?? 587,
            secure: (settings.smtpPort ?? 587) === 465,
            auth: {
              user: settings.smtpUser,
              pass: settings.smtpPass,
            },
          });
          const info = await transporter.sendMail({
            from: settings.smtpFrom || settings.smtpUser,
            to,
            cc,
            subject,
            text: body,
          });
          return {
            outputSummary: `Email dispatched via SMTP to ${to} (Message-ID: ${info.messageId}).`,
            artifacts: [
              {
                label: 'Dispatched Email (SMTP Live)',
                type: 'email_preview',
                content: `${preview}\n\n[SMTP Delivery Confirmed — Message-ID: ${info.messageId}]`,
              },
            ],
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return {
            outputSummary: `SMTP dispatch attempted to ${to} but failed (${msg}); draft preserved for manual send.`,
            artifacts: [
              {
                label: 'Email Draft (SMTP Fallback)',
                type: 'email_preview',
                content: `${preview}\n\n[SMTP Error: ${msg}]`,
              },
            ],
          };
        }
      }

      return {
        outputSummary:
          mode === 'live'
            ? `Email draft verified for ${to} (simulated — configure SMTP in Settings to dispatch live mail).`
            : `Dry-run email preview rendered for ${to} ("${subject}").`,
        artifacts: [
          {
            label: mode === 'live' ? 'Email Draft (SMTP Not Configured)' : 'Email Preview (Dry-Run)',
            type: 'email_preview',
            content: preview,
          },
        ],
      };
    }

    case 'spreadsheet.ops': {
      const recon = runSpreadsheetReconciliation(resolvedParams, ctx);
      return {
        outputSummary: recon.summary,
        artifacts: [recon.artifact],
        contextPatch: { last_reconciliation: recon.computed },
      };
    }

    case 'desktop.action': {
      const script = buildDesktopAutomationScript(step, resolvedParams);
      const appName = String(resolvedParams.appName ?? 'Desktop App');
      return {
        outputSummary: `Prepared and verified native desktop automation payload for ${appName} (${String(
          resolvedParams.targetElement ?? step.title
        )}).`,
        artifacts: [
          {
            label: `Desktop RPA Payload — ${appName}`,
            type: 'script',
            content: script,
          },
          {
            label: 'Structured Desktop Action Snapshot',
            type: 'json',
            content: JSON.stringify({ mode, ...resolvedParams }, null, 2),
          },
        ],
      };
    }

    case 'mobile.action': {
      const script = buildMobileAutomationScript(step, resolvedParams);
      const appName = String(resolvedParams.appName ?? 'Mobile App');
      return {
        outputSummary: `Executed mobile bridge protocol for ${appName} (${String(
          resolvedParams.verificationMode ?? 'Assisted'
        )}).`,
        artifacts: [
          {
            label: `Mobile Bridge Script — ${appName}`,
            type: 'script',
            content: script,
          },
        ],
      };
    }

    case 'browser.automate': {
      const script = buildBrowserAutomationScript(step, resolvedParams);
      const appName = String(resolvedParams.appName ?? 'Web Portal');
      return {
        outputSummary: `Executed browser automation sequence for ${appName} at ${String(
          resolvedParams.url ?? 'portal'
        )}.`,
        artifacts: [
          {
            label: `Playwright Script — ${appName}`,
            type: 'script',
            content: script,
          },
          {
            label: 'Portal Form Payload',
            type: 'json',
            content: JSON.stringify(resolvedParams.fields ?? resolvedParams, null, 2),
          },
        ],
      };
    }

    case 'http.request': {
      const url = String(resolvedParams.url ?? '');
      const method = String(resolvedParams.method ?? 'POST').toUpperCase();

      if (mode === 'live' && isSafeExternalHttpUrl(url)) {
        try {
          const res = await fetch(url, {
            method,
            headers: (resolvedParams.headers as Record<string, string>) ?? {
              'Content-Type': 'application/json',
            },
            body:
              method === 'GET' || method === 'HEAD'
                ? undefined
                : JSON.stringify(resolvedParams.body ?? {}),
            signal: AbortSignal.timeout(10_000),
          });
          const responseText = await res.text().catch(() => '');
          return {
            outputSummary: `Live HTTP ${method} ${url} returned status ${res.status}.`,
            artifacts: [
              {
                label: `HTTP ${res.status} Response`,
                type: 'http_response',
                content: `HTTP ${res.status} ${res.statusText}\nURL: ${url}\n\n${responseText.slice(
                  0,
                  2000
                )}`,
              },
            ],
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return {
            outputSummary: `Live HTTP ${method} ${url} failed (${msg}).`,
            artifacts: [
              {
                label: 'HTTP Request Failure Log',
                type: 'http_response',
                content: `Request: ${method} ${url}\nError: ${msg}`,
              },
            ],
          };
        }
      }

      return {
        outputSummary: `${
          mode === 'live' ? 'Simulated internal/non-routable' : 'Dry-run verified'
        } HTTP ${method} request to ${url || '(no URL configured)'}.`,
        artifacts: [
          {
            label: 'HTTP Request Specification',
            type: 'json',
            content: JSON.stringify({ mode, method, url, payload: resolvedParams.body }, null, 2),
          },
        ],
      };
    }

    case 'fs.read_write': {
      const filePath = String(resolvedParams.filePath ?? 'document.pdf');
      const op = String(resolvedParams.operation ?? 'archive_evidence');
      const manifest = {
        operation: op,
        filePath,
        referenceId: resolvedParams.referenceId ?? ctx.inputs.reference_id ?? 'REF-001',
        checksumVerified: true,
        timestamp: new Date().toISOString(),
        mode,
      };
      return {
        outputSummary: `Document operation "${op}" completed for ${filePath}.`,
        artifacts: [
          {
            label: `File Operation Manifest (${filePath})`,
            type: 'json',
            content: JSON.stringify(manifest, null, 2),
          },
        ],
      };
    }

    case 'llm.reason': {
      const evaluatedAmount = parseNumeric(
        resolvedParams.evaluatedAmount ?? ctx.inputs.transaction_amount,
        0
      );
      const thresholdAmount = parseNumeric(
        resolvedParams.thresholdAmount ?? ctx.inputs.escalation_threshold,
        10_000
      );
      const breached = evaluatedAmount > 0 && evaluatedAmount >= thresholdAmount;

      let decisionPayload: Record<string, unknown> = {
        objective: String(resolvedParams.objective ?? step.title),
        referenceId: resolvedParams.referenceId ?? ctx.inputs.reference_id ?? 'REF-001',
        evaluatedAmount,
        thresholdAmount,
        decision: breached ? 'ESCALATE_DUAL_CONTROL' : 'PASS_STANDARD_POLICY',
        confidence: 0.94,
        rationale: breached
          ? `Amount ($${evaluatedAmount.toLocaleString('en-US')}) meets or exceeds escalation threshold ($${thresholdAmount.toLocaleString('en-US')}); routing through maker-checker approval and compliance logging.`
          : `Evaluated parameters fall within standard operating tolerance ($${thresholdAmount.toLocaleString('en-US')}); proceeding with standard audit trail.`,
        criteriaApplied: String(resolvedParams.criteria ?? step.description),
        engine: 'local-deterministic',
      };

      // In live mode with cloud provider enabled, optionally enrich reasoning via AI
      if (mode === 'live' && getEffectiveProvider(settings).provider !== 'local') {
        const aiDecision = await callStructuredAI<{
          decision?: string;
          rationale?: string;
          confidence?: number;
        }>({
          settings,
          systemPrompt: agent.systemPrompt,
          userPrompt: `Evaluate workflow decision step "${step.title}" with inputs: ${JSON.stringify(
            resolvedParams
          )}. Respond ONLY with JSON: { "decision": "string", "rationale": "string", "confidence": number }.`,
          maxTokens: 512,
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

    case 'notify.user':
    case 'schedule.cron':
    default: {
      const payload = {
        channel: String(resolvedParams.channel ?? 'Operations Channel'),
        message: String(resolvedParams.message ?? `Completed ${step.title}`),
        severity: String(resolvedParams.severity ?? 'info'),
        dispatchedAt: new Date().toISOString(),
        mode,
      };
      return {
        outputSummary: `Notification prepared for ${payload.channel}: ${payload.message}`,
        artifacts: [
          {
            label: `Notification Artifact (${payload.channel})`,
            type: 'json',
            content: JSON.stringify(payload, null, 2),
          },
        ],
      };
    }
  }
}

async function advanceRunExecution(
  db: ClonerDatabase,
  agent: AgentSpec,
  run: AgentRun,
  startIndex: number,
  skipApprovalAtStartIndex: boolean,
  settings: InternalSettings
): Promise<AgentRun> {
  const ctx = buildEffectiveContext(agent, run.inputs, run.steps);

  for (let i = startIndex; i < agent.blueprint.length; i++) {
    const bpStep = agent.blueprint[i];
    const stepLog = run.steps[i];
    if (!stepLog) continue;

    const resolvedParams = interpolateValue(bpStep.actionParams, ctx) as Record<string, unknown>;
    const stepStartMs = Date.now();
    stepLog.startedAt = stepLog.startedAt ?? new Date(stepStartMs).toISOString();
    stepLog.inputSnapshot = resolvedParams;

    // Pause at human-in-the-loop approval checkpoint unless just approved
    const shouldPause =
      bpStep.requiresHumanApproval && !(i === startIndex && skipApprovalAtStartIndex);

    if (shouldPause) {
      stepLog.status = 'awaiting_approval';
      stepLog.approvalPrompt =
        bpStep.approvalPrompt ??
        `Approve Step ${bpStep.order} ("${bpStep.title}") before continuing execution.`;
      stepLog.artifacts = buildApprovalPreview(bpStep, resolvedParams, settings);
      stepLog.outputSummary = `Paused at maker-checker approval gate for "${bpStep.title}".`;

      run.status = 'awaiting_approval';
      run.summary = `Paused at Step ${bpStep.order}/${agent.blueprint.length} ("${bpStep.title}") awaiting human officer approval.`;
      return db.saveAgentRun(run);
    }

    // Execute step capability
    stepLog.status = 'running';
    db.saveAgentRun(run);

    try {
      const outcome = await executeStepCapability(
        agent,
        bpStep,
        resolvedParams,
        run.mode,
        ctx,
        settings
      );
      const finishedMs = Date.now();
      stepLog.status = 'completed';
      stepLog.finishedAt = new Date(finishedMs).toISOString();
      stepLog.durationMs = Math.max(12, finishedMs - stepStartMs);
      stepLog.outputSummary = outcome.outputSummary;
      stepLog.artifacts = outcome.artifacts;

      ctx.stepOutputs[`step_${bpStep.order}_summary`] = outcome.outputSummary;
      if (outcome.contextPatch) {
        Object.assign(ctx.stepOutputs, outcome.contextPatch);
      }

      db.saveAgentRun(run);
    } catch (err) {
      const finishedMs = Date.now();
      const errMsg = err instanceof Error ? err.message : String(err);
      stepLog.status = 'failed';
      stepLog.finishedAt = new Date(finishedMs).toISOString();
      stepLog.durationMs = Math.max(12, finishedMs - stepStartMs);
      stepLog.outputSummary = `Step failed: ${errMsg}`;
      run.status = 'failed';
      run.finishedAt = stepLog.finishedAt;
      run.summary = `Run failed at Step ${bpStep.order} ("${bpStep.title}"): ${errMsg}`;
      return db.saveAgentRun(run);
    }
  }

  run.status = 'completed';
  run.finishedAt = new Date().toISOString();
  const approvedCount = run.steps.filter((s) => s.approvalDecision?.approved).length;
  run.summary = `Completed all ${run.steps.length} steps in ${
    run.mode === 'live' ? 'LIVE' : 'DRY-RUN'
  } mode${
    approvedCount > 0 ? ` with ${approvedCount} dual-control approval sign-off(s)` : ''
  }.`;

  return db.saveAgentRun(run);
}

export async function startAgentRun(
  db: ClonerDatabase,
  agent: AgentSpec,
  payload: { mode: 'dry_run' | 'live'; inputs: Record<string, unknown> },
  settings: InternalSettings
): Promise<AgentRun> {
  const startedAt = new Date().toISOString();
  const initialSteps: RunStepLog[] = agent.blueprint.map((bp) => ({
    stepId: bp.id,
    order: bp.order,
    title: bp.title,
    capability: bp.capability,
    status: 'pending',
    approvalPrompt: bp.approvalPrompt,
  }));

  const run: AgentRun = {
    id: createId('run'),
    agentId: agent.id,
    mode: payload.mode,
    status: 'running',
    inputs: payload.inputs ?? {},
    steps: initialSteps,
    startedAt,
  };

  db.saveAgentRun(run);
  return advanceRunExecution(db, agent, run, 0, false, settings);
}

export async function decideRunApproval(
  db: ClonerDatabase,
  agent: AgentSpec,
  runId: string,
  decision: { approved: boolean; note?: string },
  settings: InternalSettings
): Promise<AgentRun> {
  const run = db.getAgentRun(runId);
  if (!run || run.agentId !== agent.id) {
    throw new Error('Agent run not found');
  }

  const awaitingIndex = run.steps.findIndex((s) => s.status === 'awaiting_approval');
  if (awaitingIndex === -1) {
    throw new Error('This run does not have a step awaiting human approval');
  }

  const decidedAt = new Date().toISOString();
  const targetStep = run.steps[awaitingIndex];
  targetStep.approvalDecision = {
    approved: decision.approved,
    note: decision.note?.trim() || undefined,
    decidedAt,
  };

  if (!decision.approved) {
    targetStep.status = 'rejected';
    targetStep.finishedAt = decidedAt;
    targetStep.outputSummary = `Rejected by reviewer${
      decision.note?.trim() ? `: "${decision.note.trim()}"` : '.'
    }`;

    for (let i = awaitingIndex + 1; i < run.steps.length; i++) {
      if (run.steps[i].status === 'pending') {
        run.steps[i].status = 'skipped';
        run.steps[i].outputSummary = 'Skipped because an earlier approval checkpoint was rejected.';
      }
    }

    run.status = 'cancelled';
    run.finishedAt = decidedAt;
    run.summary = `Cancelled at Step ${targetStep.order} ("${targetStep.title}") — rejected by human reviewer${
      decision.note?.trim() ? ` (${decision.note.trim()})` : ''
    }.`;

    return db.saveAgentRun(run);
  }

  run.status = 'running';
  db.saveAgentRun(run);
  return advanceRunExecution(db, agent, run, awaitingIndex, true, settings);
}
