import { z } from 'zod';
import type {
  AIProviderId,
  AgentBlueprintStep,
  AgentCapability,
  AgentEdgeCaseRule,
  AgentSpec,
  AgentToolBinding,
  AgentTrigger,
  ClarificationQuestion,
  DetectedApp,
  DetectedVariable,
  EnterpriseConnector,
  ObservedStep,
  RecordingSession,
  WorkflowAnalysis,
} from '@cloner/shared';
import { createId, type InternalSettings } from '../db/database.js';
import type { ActorContext } from './actorContext.js';
import { callStructuredAI, getEffectiveProvider } from './aiProviders.js';
import {
  extractOutlookIntent,
  isMeridianText,
  type OutlookIntent,
} from './workflowAnalyzer.js';

export function isMeridianDemoSession(
  session: RecordingSession,
  analysis: WorkflowAnalysis
): boolean {
  const combined = [
    session.title,
    session.description,
    analysis.summary,
    analysis.goalStatement,
    ...session.transcript.map((t) => t.text),
    ...session.markers.map((m) => `${m.label} ${m.note ?? ''} ${m.appContext ?? ''}`),
    ...analysis.steps.map(
      (s) => `${s.title} ${s.appName} ${s.visualObservation} ${s.voiceIntent}`
    ),
    ...analysis.detectedApps.map((a) => a.name),
  ].join(' ');
  return isMeridianText(combined);
}

function isOutlookDesktopStep(step: ObservedStep, detectedApps: DetectedApp[]): boolean {
  const appLower = step.appName.toLowerCase();
  const matchedApp = detectedApps.find((a) => a.name.toLowerCase() === appLower);
  if (matchedApp?.automationStrategy === 'outlook_com') return true;
  return (
    /\boutlook\b/i.test(step.appName) ||
    /(?:اوتلوك|أوتلوك|اوت\s*لوك|أوت\s*لوك|الاوتلوك|الأوتلوك)/u.test(step.appName)
  );
}

function resolveOutlookComAction(
  step: ObservedStep,
  stepHeaderIntent: OutlookIntent,
  sessionIntent: OutlookIntent
): 'move_email' | 'open_email' | 'read_email' {
  if (stepHeaderIntent.wantsMove || Boolean(stepHeaderIntent.targetFolder)) {
    return 'move_email';
  }
  if (
    stepHeaderIntent.wantsOpen &&
    (!stepHeaderIntent.wantsRead || /\bopen\b|افتح/iu.test(step.title))
  ) {
    return 'open_email';
  }
  if (stepHeaderIntent.wantsRead) {
    return 'read_email';
  }
  if (sessionIntent.action === 'move_email') return 'move_email';
  if (sessionIntent.action === 'open_email') return 'open_email';
  return 'read_email';
}

const STUDIO_AVATAR_PALETTE = [
  '#1D6F52',
  '#2C4A6E',
  '#B4690E',
  '#9B3B2E',
  '#3D4F44',
  '#4A3F5C',
];

function slugify(input: string): string {
  return (
    input
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'echoform-agent'
  );
}

function pickAvatarColor(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return STUDIO_AVATAR_PALETTE[hash % STUDIO_AVATAR_PALETTE.length];
}

function makeInitials(name: string): string {
  const words = name
    .trim()
    .split(/\s+/)
    .filter((w) => /[A-Za-z0-9]/.test(w));
  if (words.length === 0) return 'AG';
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return `${words[0][0]}${words[1][0]}`.toUpperCase();
}

function findAnswerByCategory(
  questions: ClarificationQuestion[],
  category: ClarificationQuestion['category']
): string {
  return questions
    .filter((q) => q.category === category && q.answer && q.answer.trim().length > 0)
    .map((q) => q.answer!.trim())
    .join(' | ');
}

function deriveAgentName(
  session: RecordingSession,
  analysis: WorkflowAnalysis,
  questions: ClarificationQuestion[],
  customName?: string,
  isMeridian = true,
  outlookIntent?: OutlookIntent
): string {
  if (customName && customName.trim().length >= 2) {
    return customName.trim();
  }

  const identityAnswer = findAnswerByCategory(questions, 'identity');
  if (identityAnswer) {
    // Handle suggested option style: "Wire Reconciliation Sentinel — Formal, audit-ready..."
    const beforeDash = identityAnswer.split(/[—–|-]/)[0]?.trim();
    const cleaned = beforeDash
      ?.replace(/^(?:name\s+it|call\s+it|agent\s+name\s*[:=]?)\s*/i, '')
      .replace(/["']/g, '')
      .trim();
    if (cleaned && cleaned.length >= 3 && cleaned.length <= 48) {
      return cleaned;
    }
  }

  if (!isMeridian && outlookIntent?.isOutlookOrEmail) {
    const folder = outlookIntent.targetFolder;
    if (folder && /^[A-Za-z0-9 _-]{2,28}$/.test(folder)) {
      return `Outlook ${folder} Router`;
    }
    return 'Outlook Mail Organizer';
  }

  const lower = `${session.title} ${analysis.goalStatement}`.toLowerCase();
  if (lower.includes('wire') || lower.includes('nostro') || lower.includes('swift')) {
    return 'Wire Reconciliation Sentinel';
  }
  if (lower.includes('kyc') || lower.includes('sanction') || lower.includes('onboarding')) {
    return 'Client KYC Intake Specialist';
  }
  if (lower.includes('expense') || lower.includes('receipt') || lower.includes('card')) {
    return 'Corporate Expense Auditor';
  }

  const tokens = session.title
    .replace(/[^A-Za-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2 && !['the', 'and', 'for', 'with', 'from'].includes(w.toLowerCase()))
    .slice(0, 3)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase());

  return tokens.length > 0 ? `${tokens.join(' ')} Agent` : 'Operations Automation Agent';
}

function derivePersona(
  agentName: string,
  session: RecordingSession,
  questions: ClarificationQuestion[]
): AgentSpec['persona'] {
  const identityAnswer = findAnswerByCategory(questions, 'identity');
  const outputAnswer = findAnswerByCategory(questions, 'output_format');
  const combined = `${identityAnswer} ${outputAnswer}`.toLowerCase();

  let tone = 'Formal, Audit-Ready & Precise';
  let communicationStyle =
    'Structured executive summaries with reference IDs, explicit decision rationale, and dual-control checkpoints.';

  if (/\b(warm|friendly|client-?facing|helpful|polite)\b/.test(combined)) {
    tone = 'Warm, Clear & Policy-Aligned';
    communicationStyle =
      'Courteous external communication paired with concise, structured internal compliance notes.';
  } else if (/\b(concise|bullet|brief|minimal|direct)\b/.test(combined)) {
    tone = 'Direct & Concise Executive';
    communicationStyle =
      'Compact bulleted briefs highlighting variance figures, root cause, and actionable next steps.';
  }

  const role =
    session.platform === 'mobile'
      ? `Mobile & Cross-App ${agentName}`
      : `Autonomous Multi-Platform ${agentName}`;

  return { role, tone, communicationStyle };
}

function parseTrigger(
  triggerAnswer: string,
  detectedApps: DetectedApp[]
): AgentTrigger {
  const text = triggerAnswer.trim();
  const lower = text.toLowerCase();

  if (!text || /\b(manual|on-?demand|button|click\s+run)\b/.test(lower)) {
    return {
      type: 'manual',
      description: text || 'Triggered manually on demand by an operations analyst.',
      enabled: true,
    };
  }

  if (/\b(email|inbox|outlook|gmail|message\s+arrives|alert\s+email)\b/.test(lower)) {
    return {
      type: 'email_received',
      description: text,
      enabled: true,
    };
  }

  if (/\b(file|folder|drop|spreadsheet\s+arrives|pdf\s+drops|csv\s+upload|watch)\b/.test(lower)) {
    return {
      type: 'file_watch',
      description: text,
      enabled: true,
    };
  }

  if (/\b(webhook|api\s+event|callback|http\s+trigger)\b/.test(lower)) {
    return {
      type: 'webhook',
      description: text,
      enabled: true,
    };
  }

  if (
    /\b(schedule|weekday|monday|daily|morning|every|cron|hourly|minutes|0?\d:\d{2}|am|pm|end\s+of\s+day)\b/.test(
      lower
    )
  ) {
    let cronExpression = '0 9 * * 1-5'; // Default weekdays 09:00
    const everyMin = lower.match(/every\s+(\d+)\s*min/);
    const everyHour = lower.match(/every\s+(\d+)\s*hour/);
    const timeMatch = lower.match(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/);

    if (everyMin?.[1]) {
      const m = Math.max(5, Math.min(59, Number(everyMin[1])));
      cronExpression = `*/${m} 8-18 * * 1-5`;
    } else if (everyHour?.[1]) {
      const h = Math.max(1, Math.min(12, Number(everyHour[1])));
      cronExpression = `0 */${h} * * 1-5`;
    } else if (lower.includes('hourly')) {
      cronExpression = '0 * * * 1-5';
    } else if (lower.includes('end of day') || lower.includes('eod')) {
      cronExpression = '0 17 * * 1-5';
    } else if (timeMatch?.[1]) {
      let hour = Number(timeMatch[1]);
      const minute = timeMatch[2] ? Number(timeMatch[2]) : 0;
      const meridiem = timeMatch[3];
      if (meridiem === 'pm' && hour < 12) hour += 12;
      if (meridiem === 'am' && hour === 12) hour = 0;
      const days = lower.includes('7 days') || lower.includes('every day') ? '*' : '1-5';
      cronExpression = `${minute} ${hour} * * ${days}`;
    }

    return {
      type: 'schedule',
      description: text,
      cronExpression,
      enabled: true,
    };
  }

  const startsWithEmail = detectedApps[0]?.category === 'email';
  return {
    type: startsWithEmail ? 'email_received' : 'manual',
    description: text,
    enabled: true,
  };
}

function mapStepToCapability(
  step: ObservedStep,
  detectedApps: DetectedApp[],
  isMeridian = true
): AgentCapability {
  const appLower = step.appName.toLowerCase();
  const titleLower = `${step.title} ${step.visualObservation} ${step.voiceIntent}`.toLowerCase();
  const matchedApp = detectedApps.find((a) => a.name.toLowerCase() === appLower);

  if (step.actionType === 'send_email') return 'email.send';
  if (step.actionType === 'api_call') return 'http.request';

  if (matchedApp?.isCustomApp) {
    return matchedApp.suggestedCapability;
  }

  // Non-Meridian Classic Outlook Desktop open/read/move steps execute via native Windows Outlook COM
  if (!isMeridian && isOutlookDesktopStep(step, detectedApps)) {
    const stepHeaderIntent = extractOutlookIntent(
      `${step.title} ${step.visualObservation} ${step.targetElement ?? ''}`
    );
    if (stepHeaderIntent.wantsSend && !stepHeaderIntent.wantsMove) {
      return 'email.send';
    }
    return 'desktop.action';
  }

  if (/\b(outlook|gmail|email|inbox|mail)\b/.test(appLower)) {
    const stepIntent = extractOutlookIntent(`${step.title} ${step.visualObservation}`);
    if (stepIntent.wantsMove) return isMeridian ? 'email.read' : 'desktop.action';
    return /\b(send|draft|compose|reply|forward|dispatch|prepare\s+(?:a\s+|an\s+)?(?:formal\s+|dual-control\s+)?(?:escalation\s+)?email)\b/.test(
      titleLower
    )
      ? 'email.send'
      : 'email.read';
  }
  if (/\b(excel|sheet|spreadsheet|csv|workbook|ledger\s+sheet)\b/.test(appLower)) {
    return 'spreadsheet.ops';
  }
  if (/\b(mobile|ios|android|authenticator|2fa|phone|expense\s+app)\b/.test(appLower)) {
    return 'mobile.action';
  }
  if (/\b(slack|teams|whatsapp|notify|chat)\b/.test(appLower)) {
    return 'notify.user';
  }
  if (
    /\b(pdf|vault|sharepoint|drive|folder|file\s+explorer|windows\s+explorer|finder|acrobat|file)\b/.test(
      appLower
    ) ||
    step.actionType === 'upload_download'
  ) {
    return 'fs.read_write';
  }
  if (/\b(portal|browser|chrome|edge|web|sanction|compliance|salesforce|crm|jira)\b/.test(appLower)) {
    return 'browser.automate';
  }
  if (
    /\b(corebank|terminal|desktop|sap|netsuite|citrix|erp|mainframe|powershell|quickbooks|tally|autocad)\b/.test(
      appLower
    ) ||
    /\.exe\b/i.test(appLower)
  ) {
    return 'desktop.action';
  }
  if (step.actionType === 'decision') return 'llm.reason';
  if (matchedApp) {
    return matchedApp.suggestedCapability;
  }
  return 'desktop.action';
}

function buildActionParams(
  step: ObservedStep,
  capability: AgentCapability,
  inputs: DetectedVariable[],
  session: RecordingSession,
  decisionAnswer: string,
  outputAnswer: string,
  detectedApps: DetectedApp[] = [],
  isMeridian = true,
  sessionOutlookIntent?: OutlookIntent
): Record<string, unknown> {
  const matchedApp = detectedApps.find(
    (a) => a.name.toLowerCase() === step.appName.toLowerCase()
  );
  const automationStrategy =
    matchedApp?.automationStrategy ??
    (capability === 'spreadsheet.ops'
      ? 'excel_com_graph'
      : capability === 'desktop.action'
        ? 'windows_uia'
        : undefined);
  const hasVar = (name: string) => inputs.some((i) => i.name === name);
  const refExpr = hasVar('reference_id')
    ? '{{reference_id}}'
    : hasVar('item_identifier')
      ? '{{item_identifier}}'
      : isMeridian
        ? 'REF-2026-001'
        : '';
  const amountExpr = hasVar('transaction_amount') ? '{{transaction_amount}}' : '0';
  const thresholdExpr = hasVar('escalation_threshold') ? '{{escalation_threshold}}' : '10000';
  const recipientExpr = hasVar('recipient_email')
    ? '{{recipient_email}}'
    : isMeridian
      ? 'wire-compliance@meridianbank.internal'
      : '';
  const counterpartyExpr = hasVar('counterparty_name')
    ? '{{counterparty_name}}'
    : 'Counterparty Record';
  const fileExpr = hasVar('source_workbook')
    ? '{{source_workbook}}'
    : hasVar('source_file')
      ? '{{source_file}}'
      : 'operations_reconciliation.xlsx';
  const urlExpr = hasVar('portal_url') ? '{{portal_url}}' : 'https://portal.internal.local/cases';

  switch (capability) {
    case 'email.read':
      return {
        mailbox: step.appName,
        folder: 'Inbox',
        searchFilter: refExpr,
        extractFields: ['sender', 'subject', 'referenceId', 'amount', 'attachments'],
        targetElement: step.targetElement ?? (isMeridian ? 'Unread Alerts Queue' : 'Inbox'),
      };

    case 'email.send':
      return {
        provider: step.appName,
        to: recipientExpr,
        ...(hasVar('cc_recipients')
          ? { cc: '{{cc_recipients}}' }
          : isMeridian
            ? { cc: 'treasury-head@meridianbank.internal' }
            : {}),
        subject: refExpr ? `[Action Required] ${session.title} — Ref ${refExpr}` : session.title,
        body: isMeridian
          ? [
              `Hello Team,`,
              ``,
              `This is an automated operational escalation prepared for "${session.title}".`,
              `• Reference ID: ${refExpr}`,
              `• Counterparty / Subject: ${counterpartyExpr}`,
              `• Observed Amount / Variance: $${amountExpr} (Policy Threshold: $${thresholdExpr})`,
              `• Step Context: ${step.title}`,
              ``,
              `Rationale: ${step.voiceIntent}`,
              outputAnswer ? `Format Policy: ${outputAnswer}` : '',
              ``,
              `Please review and confirm dual-control sign-off.`,
            ]
              .filter(Boolean)
              .join('\n')
          : [
              `Hello,`,
              ``,
              `Prepared email for "${session.title}" (${step.title}).`,
              `Details: ${step.voiceIntent}`,
              outputAnswer ? `Format Policy: ${outputAnswer}` : '',
            ]
              .filter(Boolean)
              .join('\n'),
      };

    case 'spreadsheet.ops':
      return {
        workbook: fileExpr,
        appName: step.appName,
        operation: 'reconcile_and_check_variance',
        referenceId: refExpr,
        observedAmount: amountExpr,
        thresholdAmount: thresholdExpr,
        targetColumns: ['ReferenceID', 'LedgerAmount', 'StatementAmount', 'Variance', 'Status'],
        windowTitle: step.windowTitle,
        processName: step.processName ?? matchedApp?.executableHint,
        keyboardShortcut: step.keyboardShortcut,
        excelContext: step.excelContext,
        automationStrategy: automationStrategy ?? 'excel_com_graph',
      };

    case 'desktop.action': {
      // Non-Meridian Classic Outlook Desktop COM automation
      if (!isMeridian && isOutlookDesktopStep(step, detectedApps)) {
        const stepHeaderIntent = extractOutlookIntent(
          [step.title, step.visualObservation, step.targetElement ?? ''].filter(Boolean).join('\n')
        );
        const fallbackSessionIntent =
          sessionOutlookIntent ??
          extractOutlookIntent(
            [session.title, session.description, step.voiceIntent].filter(Boolean).join('\n')
          );
        const outlookAction = resolveOutlookComAction(
          step,
          stepHeaderIntent,
          fallbackSessionIntent
        );
        const varSender = inputs.find((i) =>
          ['email_sender', 'sender_query', 'sender', 'from_sender'].includes(i.name)
        )?.exampleValue;
        const varFolder = inputs.find((i) =>
          ['target_folder', 'destination_folder', 'folder_name', 'outlook_folder'].includes(i.name)
        )?.exampleValue;
        const varSubject = inputs.find((i) =>
          ['email_subject', 'subject_query', 'subject'].includes(i.name)
        )?.exampleValue;

        const extractedSender =
          stepHeaderIntent.senderQuery ?? fallbackSessionIntent.senderQuery ?? varSender;
        const extractedFolder =
          stepHeaderIntent.targetFolder ?? fallbackSessionIntent.targetFolder ?? varFolder;
        const extractedSubject =
          stepHeaderIntent.subjectQuery ?? fallbackSessionIntent.subjectQuery ?? varSubject;

        return {
          appName: 'Outlook Desktop',
          automationStrategy: 'outlook_com',
          outlookAction,
          ...(extractedSender ? { senderQuery: extractedSender } : {}),
          ...(extractedSubject ? { subjectQuery: extractedSubject } : {}),
          sourceFolder:
            stepHeaderIntent.sourceFolder || fallbackSessionIntent.sourceFolder || 'Inbox',
          ...(outlookAction === 'move_email' && extractedFolder
            ? { targetFolder: extractedFolder, createFolderIfMissing: true }
            : {}),
          ...(outlookAction === 'move_email' &&
          (stepHeaderIntent.moveAll || fallbackSessionIntent.moveAll)
            ? { moveAll: true }
            : {}),
          targetElement:
            step.targetElement ??
            (outlookAction === 'move_email' && extractedFolder
              ? `Outlook Folder: ${extractedFolder}`
              : extractedSender
                ? `Inbox — Email from ${extractedSender}`
                : 'Outlook Inbox'),
          notes: step.visualObservation,
        };
      }

      const isTypingStep = step.actionType === 'type' || step.actionType === 'copy_paste';
      return {
        appName: step.appName,
        action: step.actionType,
        targetElement: step.targetElement ?? `${step.appName} Main Window`,
        windowTitle: step.windowTitle,
        processName: step.processName ?? matchedApp?.executableHint,
        keyboardShortcut: step.keyboardShortcut,
        automationStrategy: automationStrategy ?? 'windows_uia',
        lookupValue: refExpr,
        shouldType: isTypingStep,
        inputValue: isTypingStep ? (step.inputValues?.[0] ?? refExpr) : undefined,
        counterparty: counterpartyExpr,
        notes: step.visualObservation,
      };
    }

    case 'browser.automate':
      return {
        appName: step.appName,
        url: urlExpr,
        action: step.actionType,
        targetElement: step.targetElement ?? 'Portal Case Form',
        fields: {
          referenceId: refExpr,
          counterparty: counterpartyExpr,
          amount: amountExpr,
          summary: step.title,
        },
      };

    case 'mobile.action':
      return {
        appName: step.appName,
        devicePlatform: 'iOS / Android',
        action: step.actionType,
        targetElement: step.targetElement ?? 'Approval Queue Card',
        referenceId: refExpr,
        amount: amountExpr,
        verificationMode: 'Dual-Control Biometric / Officer Confirmation',
      };

    case 'http.request':
      return {
        method: step.actionType === 'read_data' ? 'GET' : 'POST',
        url: urlExpr,
        headers: { 'Content-Type': 'application/json' },
        body: {
          referenceId: refExpr,
          counterparty: counterpartyExpr,
          amount: amountExpr,
          sourceWorkflow: session.title,
        },
      };

    case 'fs.read_write':
      return {
        operation: step.actionType === 'read_data' ? 'read_document' : 'archive_evidence',
        filePath: fileExpr,
        referenceId: refExpr,
        targetFolder: 'audit-archive/{{reference_id}}',
      };

    case 'llm.reason':
      return {
        objective: step.title,
        criteria: decisionAnswer || step.voiceIntent,
        evaluatedAmount: amountExpr,
        thresholdAmount: thresholdExpr,
        referenceId: refExpr,
      };

    case 'notify.user':
    default:
      return {
        channel: step.appName,
        severity: 'high',
        message: `[${session.title}] Ref ${refExpr} processed — review audit log & next steps.`,
      };
  }
}

export function findBestConnectorForCapability(
  capability: AgentCapability,
  connectors: EnterpriseConnector[],
  appHint?: string,
  options?: { excludeSandbox?: boolean }
): EnterpriseConnector | undefined {
  const candidates = connectors.filter(
    (c) =>
      c.capabilities.includes(capability) &&
      (!options?.excludeSandbox || !c.endpointUrl.startsWith('sandbox://'))
  );
  if (candidates.length === 0) return undefined;

  const hint = (appHint ?? '').toLowerCase();
  if (hint) {
    const byHint = candidates.find(
      (c) =>
        (hint.includes('corebank') || hint.includes('nostro') || hint.includes('ledger')) &&
        c.category === 'core_banking'
    );
    if (byHint) return byHint;
    const byVdi = candidates.find(
      (c) =>
        (hint.includes('sap') || hint.includes('netsuite') || hint.includes('vdi') || hint.includes('erp')) &&
        c.category === 'desktop_vdi'
    );
    if (byVdi) return byVdi;
  }

  return (
    candidates.find((c) => c.enabled && c.status === 'sandbox_live') ??
    candidates.find((c) => c.enabled && c.status === 'connected') ??
    candidates.find((c) => c.enabled) ??
    candidates[0]
  );
}

function buildToolBindings(
  blueprint: AgentBlueprintStep[],
  detectedApps: DetectedApp[],
  settings: InternalSettings,
  connectors: EnterpriseConnector[],
  isMeridian = true
): AgentToolBinding[] {
  const hasOutlookComSteps =
    !isMeridian &&
    blueprint.some(
      (b) =>
        b.capability === 'desktop.action' &&
        b.actionParams?.automationStrategy === 'outlook_com'
    );
  const uniqueCaps = new Set<AgentCapability>(blueprint.map((b) => b.capability));
  for (const app of detectedApps) {
    // When non-Meridian Outlook Desktop is handled via local Outlook COM desktop.action,
    // do not pull in a redundant email.read tool binding (which could bind the Meridian Exchange sandbox).
    if (
      hasOutlookComSteps &&
      app.suggestedCapability === 'email.read' &&
      (app.automationStrategy === 'outlook_com' || /\boutlook\b/i.test(app.name))
    ) {
      continue;
    }
    uniqueCaps.add(app.suggestedCapability);
  }

  const catalog: Record<
    AgentCapability,
    { name: string; description: string; configSchema: Record<string, string>; requiresApproval: boolean }
  > = {
    'email.read': {
      name: 'Email Inbox Reader',
      description: 'Reads incoming operational alerts, attachments, and thread metadata from Outlook/Gmail.',
      configSchema: { mailbox: 'string', imapOrGraphEndpoint: 'url', folder: 'string' },
      requiresApproval: false,
    },
    'email.send': {
      name: 'SMTP / Mail Escalation Dispatcher',
      description: 'Drafts and sends formal escalation emails or client notifications with full preview.',
      configSchema: { smtpHost: 'string', smtpPort: 'number', fromAddress: 'email' },
      requiresApproval: true,
    },
    'desktop.action': {
      name: 'Desktop UI Automation Runner',
      description: 'Interacts with native Windows/macOS/Linux desktop apps (Core Banking, ERP, Outlook Desktop).',
      configSchema: { targetApplication: 'string', uiDriver: 'uia|applescript|xdotool' },
      requiresApproval: false,
    },
    'browser.automate': {
      name: 'Web Portal Automation Engine',
      description: 'Automates authenticated compliance, sanctions, CRM, and enterprise web portals.',
      configSchema: { portalBaseUrl: 'url', authMode: 'sso|session|token' },
      requiresApproval: true,
    },
    'spreadsheet.ops': {
      name: 'Spreadsheet & CSV Reconciliation Engine',
      description: 'Loads Excel/CSV workbooks, computes exact ledger variances, and flags policy exceptions.',
      configSchema: { workbookPath: 'file', varianceTolerance: 'number' },
      requiresApproval: false,
    },
    'mobile.action': {
      name: 'Mobile App & Approval Bridge',
      description: 'Coordinates iOS/Android approval apps, receipt inspections, and mobile 2FA prompts.',
      configSchema: { deviceTarget: 'ios|android', bridgeMode: 'adb|wda|assisted' },
      requiresApproval: true,
    },
    'http.request': {
      name: 'REST API / Webhook Connector',
      description: 'Calls internal or external REST endpoints to read or synchronize operational records.',
      configSchema: { baseUrl: 'url', authHeader: 'secret' },
      requiresApproval: true,
    },
    'fs.read_write': {
      name: 'Document & Audit Vault Storage',
      description: 'Reads PDF/CSV evidence files and archives immutable run logs.',
      configSchema: { rootDirectory: 'file', retentionDays: 'number' },
      requiresApproval: false,
    },
    'llm.reason': {
      name: 'Policy & Exception Reasoning Engine',
      description: 'Evaluates spoken operational rules, thresholds, and anomaly patterns deterministically.',
      configSchema: { provider: 'local|gemini|openai|anthropic', privacyMode: 'string' },
      requiresApproval: false,
    },
    'notify.user': {
      name: 'Team Notification Dispatcher',
      description: 'Posts structured operational alerts to Slack, Microsoft Teams, or Ops Dashboards.',
      configSchema: { channel: 'string', webhookUrl: 'url' },
      requiresApproval: false,
    },
    'schedule.cron': {
      name: 'Cron Schedule Orchestrator',
      description: 'Executes the agent automatically on configured business-day intervals.',
      configSchema: { cronExpression: 'string', timezone: 'string' },
      requiresApproval: false,
    },
    'mcp.call': {
      name: 'Model Context Protocol (MCP) Tool Runner',
      description: 'Discovers and invokes JSON-RPC 2.0 tools exposed by connected MCP servers.',
      configSchema: { endpointUrl: 'url', toolName: 'string' },
      requiresApproval: false,
    },
    'agent.delegate': {
      name: 'Multi-Agent Supervisor Delegation Engine',
      description: 'Delegates bounded sub-tasks to specialist Echoform worker agents with cycle protection.',
      configSchema: { targetAgentId: 'string', maxDepth: 'number' },
      requiresApproval: false,
    },
    'knowledge.search': {
      name: 'RAG Knowledge Base Retriever',
      description: 'Performs BM25 chunked retrieval over indexed SOPs, policies, and institutional docs.',
      configSchema: { topK: 'number', sourceFilter: 'string' },
      requiresApproval: false,
    },
    'memory.ops': {
      name: 'Long-Term Persistent Agent Memory',
      description: 'Reads and persists structured operational rules, preferences, and episodic facts across runs.',
      configSchema: { operation: 'read|write|read_all', kind: 'fact|preference|episodic|rule' },
      requiresApproval: false,
    },
    'code.transform': {
      name: 'Sandboxed JavaScript Transform (node:vm)',
      description: 'Executes isolated deterministic data transforms and aggregations inside a 500ms VM sandbox.',
      configSchema: { timeoutMs: 'number', runtime: 'node:vm' },
      requiresApproval: false,
    },
  };

  const smtpReady = Boolean(settings.smtpHost && settings.smtpUser && settings.smtpPass);

  return Array.from(uniqueCaps).map((cap) => {
    const info = catalog[cap];
    const stepForCap = blueprint.find((b) => b.capability === cap && b.connectorId);

    // Local Windows Classic Outlook Desktop COM runs natively without an enterprise bank connector
    if (cap === 'desktop.action' && hasOutlookComSteps && !stepForCap?.connectorId) {
      return {
        id: createId('tool'),
        name: 'Classic Outlook Desktop (Windows COM)',
        capability: cap,
        description:
          'Automates local Classic Outlook Desktop via Windows COM (open, read, search, and move emails into folders).',
        configSchema: { targetApplication: 'Outlook Desktop', uiDriver: 'outlook_com' },
        requiresApproval: blueprint.some((b) => b.capability === cap && b.requiresHumanApproval),
        status: 'ready',
      };
    }

    const matchedConnector =
      (stepForCap?.connectorId
        ? connectors.find((c) => c.id === stepForCap.connectorId)
        : undefined) ??
      findBestConnectorForCapability(cap, connectors, undefined, {
        excludeSandbox: !isMeridian,
      });

    let status: AgentToolBinding['status'] = 'ready';
    if (matchedConnector) {
      status =
        matchedConnector.enabled &&
        (matchedConnector.status === 'sandbox_live' || matchedConnector.status === 'connected')
          ? 'ready'
          : 'needs_config';
    } else if (cap === 'email.send') {
      status = smtpReady ? 'ready' : 'simulated';
    } else if (cap === 'desktop.action' || cap === 'mobile.action' || cap === 'browser.automate') {
      status = 'simulated';
    } else if (cap === 'email.read' || cap === 'notify.user') {
      status = 'needs_config';
    }

    return {
      id: createId('tool'),
      name: matchedConnector ? matchedConnector.name : info.name,
      capability: cap,
      description: matchedConnector ? matchedConnector.description : info.description,
      configSchema: info.configSchema,
      requiresApproval:
        info.requiresApproval ||
        matchedConnector?.riskTier === 'HIGH_RISK_APPROVAL' ||
        blueprint.some((b) => b.capability === cap && b.requiresHumanApproval),
      status,
      connectorId: matchedConnector?.id,
    };
  });
}

function synthesizeAgentLocally(
  session: RecordingSession,
  analysis: WorkflowAnalysis,
  questions: ClarificationQuestion[],
  settings: InternalSettings,
  overrides: { customName?: string; customNotes?: string } = {},
  connectors: EnterpriseConnector[] = [],
  actor?: ActorContext
): AgentSpec & { createdById?: string } {
  const isMeridian = isMeridianDemoSession(session, analysis);
  const sessionTextForOutlook = [
    session.title,
    session.description,
    ...session.transcript.map((t) => t.text),
    ...session.markers.map((m) => `${m.label}\n${m.note ?? ''}\n${m.appContext ?? ''}`),
  ].join('\n');
  const sessionOutlookIntent = extractOutlookIntent(sessionTextForOutlook);

  const name = deriveAgentName(
    session,
    analysis,
    questions,
    overrides.customName,
    isMeridian,
    sessionOutlookIntent
  );
  const codename = slugify(name);
  const avatarColor = pickAvatarColor(`${name}:${session.id}`);
  const avatarInitials = makeInitials(name);
  const persona = derivePersona(name, session, questions);

  const triggerAnswer = findAnswerByCategory(questions, 'trigger');
  const approvalAnswer = findAnswerByCategory(questions, 'approval_gate');
  const decisionAnswer = findAnswerByCategory(questions, 'decision_rule');
  const edgeCaseAnswer = findAnswerByCategory(questions, 'edge_case');
  const credentialsAnswer = findAnswerByCategory(questions, 'credentials');
  const outputAnswer = findAnswerByCategory(questions, 'output_format');
  const scopeAnswer = findAnswerByCategory(questions, 'scope');

  const trigger = parseTrigger(triggerAnswer, analysis.detectedApps);

  // Merge inputs from analysis + any extra thresholds/emails found in Q&A answers
  const inputs: DetectedVariable[] = analysis.detectedVariables.map((v) => ({ ...v }));
  const allAnswersText = questions.map((q) => q.answer ?? '').join(' ');
  const answerEmail = allAnswersText.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
  if (answerEmail && !inputs.some((i) => i.name === 'recipient_email')) {
    inputs.push({
      name: 'recipient_email',
      label: 'Escalation Recipient Email',
      type: 'email',
      description: 'Email recipient specified during the clarifying interview.',
      exampleValue: answerEmail[0],
      required: true,
      source: 'interview',
    });
  }
  const answerAmount = allAnswersText.match(/[$€£]\s?(\d[\d,]*(?:\.\d{1,2})?)/);
  if (answerAmount?.[1]) {
    const cleanNum = answerAmount[1].replace(/,/g, '');
    const existingThreshold = inputs.find((i) => i.name === 'escalation_threshold');
    if (existingThreshold) {
      existingThreshold.exampleValue = cleanNum;
    } else {
      inputs.push({
        name: 'escalation_threshold',
        label: 'Policy Escalation Threshold',
        type: 'number',
        description: 'Threshold specified in interview answers for human escalation.',
        exampleValue: cleanNum,
        required: true,
        source: 'interview',
      });
    }
  }

  // Determine maker-checker approval strictness
  const lowerApproval = approvalAnswer.toLowerCase();
  const requestsAutonomous =
    /\b(no\s+pause|never\s+pause|autonomously\s+with\s+full|fully\s+autonomous|execute\s+autonomously)\b/.test(
      lowerApproval
    );
  const requestsGate =
    /\b(dual-control|human\s+approval|draft-only|always\s+pause|require\s+approval|pause\s+(?:before|for))\b/.test(
      lowerApproval
    );
  const isAutonomousNoPause = requestsAutonomous && !requestsGate;

  const onErrorPolicy: AgentBlueprintStep['onError'] = /\babort\b/i.test(edgeCaseAnswer)
    ? 'abort'
    : /\bskip\b/i.test(edgeCaseAnswer)
      ? 'skip'
      : /\bmanual|notify|pause|human\b/i.test(edgeCaseAnswer)
        ? 'ask_human'
        : 'retry';

  // Map observed steps into executable blueprint steps bound to enterprise connectors
  const blueprint: AgentBlueprintStep[] = analysis.steps.map((step, idx) => {
    const capability = mapStepToCapability(step, analysis.detectedApps, isMeridian);
    const actionParams = buildActionParams(
      step,
      capability,
      inputs,
      session,
      decisionAnswer,
      outputAnswer,
      analysis.detectedApps,
      isMeridian,
      sessionOutlookIntent
    );

    const isLocalOutlookComStep =
      !isMeridian &&
      capability === 'desktop.action' &&
      actionParams.automationStrategy === 'outlook_com';
    const isLowRiskOutlookAction =
      isLocalOutlookComStep &&
      ['open_email', 'read_email', 'move_email'].includes(String(actionParams.outlookAction ?? ''));

    // Never bind Meridian Exchange / CoreBank sandbox connectors to local Outlook Desktop COM steps
    const matchedConnector = isLocalOutlookComStep
      ? undefined
      : findBestConnectorForCapability(capability, connectors, step.appName, {
          excludeSandbox: !isMeridian,
        });

    const isFinalStep = idx === analysis.steps.length - 1;
    const isHighImpact =
      capability === 'email.send' ||
      (capability === 'browser.automate' &&
        /\b(submit|create|case|ticket|escalat|approve|post|file)\b/i.test(
          `${step.title} ${step.visualObservation}`
        )) ||
      (capability === 'mobile.action' &&
        /\b(approv|confirm|sign|reject|2fa)\b/i.test(`${step.title} ${step.voiceIntent}`)) ||
      (capability === 'http.request' && step.actionType !== 'read_data');

    const requiresHumanApproval = isLowRiskOutlookAction
      ? requestsGate
      : !isAutonomousNoPause &&
        (isHighImpact || (isFinalStep && capability !== 'fs.read_write' && capability !== 'llm.reason'));

    const approvalPrompt = requiresHumanApproval
      ? `Dual-Control Review Required for Step ${idx + 1} ("${step.title}" via ${
          matchedConnector?.name ?? step.appName
        }): Inspect the generated preview payload and approve before executing.`
      : undefined;

    const condition =
      step.actionType === 'decision' || capability === 'email.send'
        ? decisionAnswer
          ? `Apply policy: ${decisionAnswer.slice(0, 140)}`
          : undefined
        : undefined;

    return {
      id: createId('bps'),
      order: idx + 1,
      title: step.title,
      description: `${step.visualObservation} Intent: ${step.voiceIntent}`,
      capability,
      actionParams,
      condition,
      requiresHumanApproval,
      approvalPrompt,
      onError: onErrorPolicy,
      maxRetries: onErrorPolicy === 'retry' ? 2 : 1,
      connectorId: matchedConnector?.id,
    };
  });

  const allStepsAreLowRiskOutlook =
    !isMeridian &&
    blueprint.length > 0 &&
    blueprint.every(
      (b) =>
        b.capability === 'desktop.action' &&
        b.actionParams?.automationStrategy === 'outlook_com' &&
        ['open_email', 'read_email', 'move_email'].includes(
          String(b.actionParams?.outlookAction ?? '')
        )
    );

  // Guarantee at least one approval checkpoint if user requested maker-checker and none was tagged
  // (Skip for simple solo-user local Outlook open/read/move workflows unless user explicitly requested a gate)
  if (
    !isAutonomousNoPause &&
    (!allStepsAreLowRiskOutlook || requestsGate) &&
    blueprint.length > 0 &&
    !blueprint.some((b) => b.requiresHumanApproval)
  ) {
    const last = blueprint[blueprint.length - 1];
    last.requiresHumanApproval = true;
    last.approvalPrompt = `Dual-Control Approval Required: Review the final payload for "${last.title}" before completion.`;
  }

  const tools = buildToolBindings(
    blueprint,
    analysis.detectedApps,
    settings,
    connectors,
    isMeridian
  );

  const guardrails: string[] = [
    allStepsAreLowRiskOutlook && !requestsGate
      ? 'Local Outlook Desktop COM Scope: Only open, read, or move matching emails inside the user\'s active Outlook profile and record full audit logs.'
      : isAutonomousNoPause
        ? 'Log every external side-effect with immutable timestamp and input snapshot.'
        : `Maker-Checker Dual Control: ${
            approvalAnswer || 'Always pause for explicit human approval before external emails, portal submissions, or financial actions.'
          }`,
    `Privacy Enforcement: Respect active data governance mode (${settings.privacyMode}); never log raw secrets, passwords, or unmasked API tokens.`,
    credentialsAnswer
      ? `Access Boundary: ${credentialsAnswer}`
      : `Least-Privilege Scope: Restrict actions strictly to ${analysis.detectedApps
          .map((a) => a.name)
          .join(', ')}.`,
    allStepsAreLowRiskOutlook
      ? 'Honest Failure Reporting: Never fabricate success when Outlook is unavailable or no matching email is found.'
      : 'Idempotency Check: Detect duplicate reference IDs within the same operating day before creating tickets or sending escalations.',
  ];
  if (overrides.customNotes?.trim()) {
    guardrails.push(`Operator Directive: ${overrides.customNotes.trim()}`);
  }

  const edgeCaseRules: AgentEdgeCaseRule[] = allStepsAreLowRiskOutlook
    ? [
        {
          condition: 'Classic Outlook Desktop is closed or COM interface is temporarily busy',
          action:
            edgeCaseAnswer ||
            'Attach to running Outlook or launch Outlook.Application via COM, retry once, and report a clear diagnostic if unavailable.',
        },
        {
          condition: 'Target destination folder does not yet exist in Outlook',
          action:
            decisionAnswer ||
            'Automatically create the destination folder under the user\'s Inbox before moving the matching email.',
        },
        {
          condition: 'No email matching the sender or subject query is found in Inbox',
          action:
            'Report an explicit not-found error in run output without modifying unrelated messages.',
        },
      ]
    : [
        {
          condition: 'Target desktop, web, or mobile application times out or returns HTTP 5xx',
          action:
            edgeCaseAnswer ||
            'Retry up to 2 times with exponential backoff, then pause and notify the operations officer with diagnostic snapshot.',
        },
        {
          condition: 'Record amount or variance exceeds configured escalation threshold',
          action:
            decisionAnswer ||
            'Classify as High Priority, draft structured compliance exception evidence, and halt at maker-checker approval gate.',
        },
        {
          condition: 'Duplicate reference ID or missing required supporting fields detected',
          action:
            'Prevent duplicate external submission, flag missing fields in run artifacts, and route to manual review queue.',
        },
      ];

  const successCriteria: string[] = [
    scopeAnswer ||
      `All ${blueprint.length} workflow steps across ${analysis.detectedApps
        .map((a) => a.name)
        .join(', ')} execute cleanly with complete audit artifacts.`,
    allStepsAreLowRiskOutlook && !requestsGate
      ? 'Matching email(s) are processed in real Classic Outlook Desktop and the exact Outlook COM outcome is recorded.'
      : 'Every required human maker-checker approval checkpoint is explicitly signed off with officer timestamp.',
    outputAnswer
      ? `Final output adheres to specified format: ${outputAnswer}`
      : 'Structured audit summary and evidence artifacts are persisted for compliance traceability.',
  ];

  const qaSummaryBlock = questions
    .filter((q) => q.answer && q.answer.trim().length > 0)
    .map((q) => `- [${q.category}] ${q.question}\n  Policy: ${q.answer!.trim()}`)
    .join('\n');

  const systemPrompt = `You are ${name} (${persona.role}), an operational AI Agent forged by Echoform from a live multi-platform demonstration of "${session.title}".

OBJECTIVE:
${analysis.goalStatement}

TARGET PLATFORMS & APPS:
${analysis.detectedApps.map((a) => `- ${a.name} (${a.platform}, ${a.suggestedCapability})`).join('\n')}

EXECUTION BLUEPRINT:
${blueprint
  .map(
    (b) =>
      `${b.order}. ${b.title} [${b.capability}]${
        b.requiresHumanApproval ? ' [REQUIRES HUMAN APPROVAL]' : ''
      } — ${b.description}`
  )
  .join('\n')}

CLARIFIED OPERATING RULES & INTERVIEW POLICIES:
${qaSummaryBlock || (allStepsAreLowRiskOutlook ? '- Execute local Outlook Desktop COM actions accurately and log outcomes.' : '- Follow observed demonstration rules and require human sign-off for external actions.')}
${overrides.customNotes?.trim() ? `\nADDITIONAL OPERATOR NOTES:\n${overrides.customNotes.trim()}` : ''}

GUARDRAILS:
${guardrails.map((g) => `- ${g}`).join('\n')}

COMMUNICATION STYLE:
Tone: ${persona.tone}. ${persona.communicationStyle}`;

  const tagline = `Automates ${analysis.detectedApps
    .slice(0, 3)
    .map((a) => a.name)
    .join(' → ')} with ${
    allStepsAreLowRiskOutlook && !requestsGate
      ? 'native Windows Outlook COM'
      : isAutonomousNoPause
        ? 'full audit logging'
        : 'dual-control approval gates'
  }`;

  const description = `${analysis.summary}${
    overrides.customNotes?.trim() ? ` Operator note: ${overrides.customNotes.trim()}` : ''
  }`;

  const ts = new Date().toISOString();
  return {
    id: createId('agt'),
    sessionId: session.id,
    name,
    codename,
    tagline,
    description,
    archetype: 'workflow_ops',
    avatarColor,
    avatarInitials,
    version: 1,
    status: 'active',
    environment: 'draft',
    createdBy: actor?.name ?? 'Maya Chen',
    createdById: actor?.id,
    targetPlatform: analysis.detectedPlatform,
    persona,
    systemPrompt,
    trigger,
    inputs,
    tools,
    blueprint,
    guardrails,
    edgeCaseRules,
    successCriteria,
    providerUsed: 'local',
    createdAt: ts,
    updatedAt: ts,
  };
}

export const cloudAgentRefinementSchema = z.object({
  name: z.string().max(120).optional(),
  tagline: z.string().max(300).optional(),
  description: z.string().max(4000).optional(),
  persona: z
    .object({
      role: z.string().max(200).optional(),
      tone: z.string().max(200).optional(),
      communicationStyle: z.string().max(500).optional(),
    })
    .optional(),
  systemPrompt: z.string().max(20_000).optional(),
  guardrails: z.array(z.string().max(2000)).max(50).optional(),
  edgeCaseRules: z
    .array(
      z.object({
        condition: z.string().min(1).max(1000),
        action: z.string().min(1).max(2000),
      })
    )
    .max(50)
    .optional(),
  successCriteria: z.array(z.string().max(2000)).max(50).optional(),
});

type ValidatedCloudAgentRefinement = z.infer<typeof cloudAgentRefinementSchema>;

export async function synthesizeAgentFromSession(
  session: RecordingSession,
  analysis: WorkflowAnalysis,
  questions: ClarificationQuestion[],
  settings: InternalSettings,
  overrides: { customName?: string; customNotes?: string } = {},
  connectors: EnterpriseConnector[] = [],
  actor?: ActorContext
): Promise<AgentSpec & { createdById?: string }> {
  const baseAgent = synthesizeAgentLocally(
    session,
    analysis,
    questions,
    settings,
    overrides,
    connectors,
    actor
  );
  const { provider } = getEffectiveProvider(settings);

  if (provider === 'local') {
    return baseAgent;
  }

  const systemPrompt = `You are Echoform's AI Agent Architect. Refine the drafted operational AI Agent metadata, executive system prompt, guardrails, edge-case rules, and success criteria so they read like an enterprise-grade autonomous operations specification.
Multilingual support: The session transcript and interview Q&A may be in Arabic (including Palestinian/Levantine, Gulf, Egyptian, or MSA), English, or mixed Arabic+English. Understand all business rules and nuances accurately, preserve exact on-screen application titles, executables, and UI control labels verbatim, and keep descriptions/guardrails clear and aligned with the operator's language.
Respond ONLY with valid JSON:
{
  "name": "string",
  "tagline": "string (under 110 chars)",
  "description": "string (2-3 crisp sentences)",
  "persona": { "role": "string", "tone": "string", "communicationStyle": "string" },
  "systemPrompt": "string",
  "guardrails": ["string"],
  "edgeCaseRules": [{ "condition": "string", "action": "string" }],
  "successCriteria": ["string"]
}`;

  const userPrompt = `Refine this synthesized AI Agent based on the session and interview answers:
Workflow Title: ${session.title}
Requested Name Override: ${overrides.customName ?? '(none)'}
Custom Operator Notes: ${overrides.customNotes ?? '(none)'}
Draft Agent Name: ${baseAgent.name}
Detected Apps: ${analysis.detectedApps.map((a) => a.name).join(', ')}
Blueprint Steps:
${baseAgent.blueprint.map((s) => `${s.order}. ${s.title} (${s.capability}, approval=${s.requiresHumanApproval})`).join('\n')}

Interview Q&A:
${questions.map((q) => `- [${q.category}] ${q.question} => ${q.answer ?? '(skipped)'}`).join('\n')}`;

  const aiResult = await callStructuredAI<ValidatedCloudAgentRefinement>({
    settings,
    systemPrompt,
    userPrompt,
    maxTokens: 3072,
    schema: cloudAgentRefinementSchema,
  });

  if (!aiResult?.data) {
    return baseAgent;
  }

  const d = aiResult.data;
  const finalName = overrides.customName?.trim() || d.name?.trim() || baseAgent.name;

  return {
    ...baseAgent,
    name: finalName,
    codename: slugify(finalName),
    avatarInitials: makeInitials(finalName),
    tagline: d.tagline?.trim() || baseAgent.tagline,
    description: d.description?.trim() || baseAgent.description,
    persona: {
      role: d.persona?.role?.trim() || baseAgent.persona.role,
      tone: d.persona?.tone?.trim() || baseAgent.persona.tone,
      communicationStyle:
        d.persona?.communicationStyle?.trim() || baseAgent.persona.communicationStyle,
    },
    systemPrompt: d.systemPrompt?.trim() || baseAgent.systemPrompt,
    guardrails:
      Array.isArray(d.guardrails) && d.guardrails.length > 0
        ? d.guardrails.map((g) => g.trim()).filter(Boolean)
        : baseAgent.guardrails,
    edgeCaseRules:
      Array.isArray(d.edgeCaseRules) && d.edgeCaseRules.length > 0
        ? d.edgeCaseRules
            .map((r) => ({ condition: r.condition.trim(), action: r.action.trim() }))
            .filter((r) => r.condition.length > 0 && r.action.length > 0)
        : baseAgent.edgeCaseRules,
    successCriteria:
      Array.isArray(d.successCriteria) && d.successCriteria.length > 0
        ? d.successCriteria.map((s) => s.trim()).filter(Boolean)
        : baseAgent.successCriteria,
    providerUsed: aiResult.providerUsed as AIProviderId,
  };
}
