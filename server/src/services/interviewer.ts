import type {
  AmbiguityCategory,
  ClarificationQuestion,
  RecordingSession,
  WorkflowAnalysis,
} from '@cloner/shared';
import { createId, type InternalSettings } from '../db/database.js';
import {
  callStructuredAI,
  getEffectiveProvider,
  transcribeAudioWithProvider,
} from './aiProviders.js';

export function calculateReadinessPercent(questions: ClarificationQuestion[]): number {
  if (questions.length === 0) return 0;

  const isAnswered = (q: ClarificationQuestion) => Boolean(q.answer && q.answer.trim().length > 0);
  const required = questions.filter((q) => q.required);
  const optional = questions.filter((q) => !q.required);

  if (required.length === 0) {
    const answeredOpt = optional.filter(isAnswered).length;
    return Math.round((answeredOpt / optional.length) * 100);
  }

  const reqRatio = required.filter(isAnswered).length / required.length;
  if (optional.length === 0) {
    return Math.round(reqRatio * 100);
  }

  const optRatio = optional.filter(isAnswered).length / optional.length;
  return Math.round((reqRatio * 0.78 + optRatio * 0.22) * 100);
}

function suggestAgentNames(session: RecordingSession, analysis: WorkflowAnalysis): string[] {
  const text = `${session.title} ${analysis.goalStatement}`.toLowerCase();

  if (text.includes('wire') || text.includes('nostro') || text.includes('swift')) {
    return [
      'Wire Reconciliation Sentinel — Formal, audit-ready operations tone',
      'Nostro Control Officer — Concise executive exception reporting',
      'Treasury Settlement Guardian — Strict dual-control compliance tone',
      'Cross-Border Wire Specialist — Clear, structured escalation memos',
    ];
  }
  if (text.includes('kyc') || text.includes('sanction') || text.includes('onboarding')) {
    return [
      'KYC Onboarding Analyst — Thorough compliance-grade tone',
      'Sanctions Intake Guardian — Formal regulatory documentation style',
      'Client Due Diligence Specialist — Warm client outreach, strict internal logs',
      'AML Screening Concierge — Concise exception briefs',
    ];
  }
  if (text.includes('expense') || text.includes('receipt') || text.includes('card')) {
    return [
      'Expense Policy Auditor — Direct, policy-referenced feedback',
      'Corporate Card Controller — Concise finance review summaries',
      'Spend Governance Assistant — Helpful employee tone, strict audit trail',
      'Mobile Receipt Verifier — Fast executive exception alerts',
    ];
  }

  const cleanedTitle = session.title
    .replace(/[^A-Za-z0-9\s]/g, '')
    .split(/\s+/)
    .filter((w) => w.length > 2)
    .slice(0, 2)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join(' ');
  const prefix = cleanedTitle || 'Workflow';

  return [
    `${prefix} Sentinel — Formal, audit-ready tone`,
    `${prefix} Specialist — Concise executive summaries`,
    `${prefix} Operations Agent — Clear & collaborative team tone`,
    `${prefix} Autopilot — Minimal alerts, strict exception escalation`,
  ];
}

function getRelevantQuote(session: RecordingSession, keywords: RegExp): string | null {
  for (const seg of session.transcript) {
    if (keywords.test(seg.text)) {
      const snippet = seg.text.trim();
      return snippet.length > 110 ? `${snippet.slice(0, 107)}...` : snippet;
    }
  }
  return null;
}

function generateRound1QuestionsLocally(
  session: RecordingSession,
  analysis: WorkflowAnalysis
): ClarificationQuestion[] {
  const apps = analysis.detectedApps.map((a) => a.name);
  const primaryApp = apps[0] ?? 'the primary application';
  const secondaryApp = apps[1] ?? apps[0] ?? 'downstream systems';
  const emailStep = analysis.steps.find((s) => s.actionType === 'send_email');
  const decisionStep = analysis.steps.find((s) => s.actionType === 'decision');
  const firstStep = analysis.steps[0];
  const lastStep = analysis.steps[analysis.steps.length - 1];

  const amountVar = analysis.detectedVariables.find(
    (v) => v.type === 'number' || /amount|threshold/i.test(v.name)
  );
  const amountHint = amountVar?.exampleValue
    ? `$${Number(amountVar.exampleValue).toLocaleString('en-US')}`
    : '$10,000';

  const triggerQuote = getRelevantQuote(
    session,
    /\b(morning|daily|every|when|arrives|inbox|alert|start|first|cutoff)\b/i
  );
  const decisionQuote = getRelevantQuote(
    session,
    /\b(if|over|above|discrepancy|mismatch|threshold|flag|sanction|receipt|exceed|policy)\b/i
  );
  const approvalQuote = getRelevantQuote(
    session,
    /\b(approv|dual|control|check|send|escalat|email|submit|manager|compliance|officer)\b/i
  );

  const hasEmailApp = analysis.detectedApps.some((a) => a.category === 'email');
  const hasFileOrSheet = analysis.detectedApps.some(
    (a) => a.category === 'spreadsheet' || a.category === 'files'
  );

  const questions: ClarificationQuestion[] = [];
  let order = 1;

  // 1. Trigger & Schedule
  const triggerOptions: string[] = [];
  if (hasEmailApp) {
    triggerOptions.push(`Automatically whenever a matching alert email arrives in ${primaryApp}`);
  }
  triggerOptions.push('On a weekday schedule (Every Monday–Friday at 09:00 AM)');
  if (hasFileOrSheet) {
    triggerOptions.push('Whenever a new reconciliation spreadsheet or PDF drops into the watched folder');
  }
  triggerOptions.push('Manual on-demand run triggered by an operations analyst');
  if (triggerOptions.length < 4) {
    triggerOptions.push('Every 30 minutes during business hours (08:00–18:00)');
  }

  questions.push({
    id: createId('qst'),
    sessionId: session.id,
    round: 1,
    orderIndex: order++,
    category: 'trigger',
    question: `When and how should this AI Agent kick off "${session.title}"?`,
    whyAsking: triggerQuote
      ? `In Step 1 ("${firstStep?.title ?? 'Start'}"), you noted: "${triggerQuote}" — we need an exact trigger rule or cron schedule.`
      : `Your recording begins inside ${primaryApp} ("${firstStep?.title ?? 'Initial inspection'}"), so the agent needs to know whether to run on a schedule, incoming event, or manually.`,
    suggestedOptions: triggerOptions.slice(0, 4),
    required: true,
  });

  // 2. Maker-Checker / Human Approval Gate
  const highImpactStep = emailStep ?? lastStep;
  questions.push({
    id: createId('qst'),
    sessionId: session.id,
    round: 1,
    orderIndex: order++,
    category: 'approval_gate',
    question: `Before executing "${highImpactStep?.title ?? 'external actions'}" in ${
      highImpactStep?.appName ?? secondaryApp
    }, what human-in-the-loop approval gate should apply?`,
    whyAsking: approvalQuote
      ? `You mentioned: "${approvalQuote}". High-impact operational actions require explicit maker-checker boundaries.`
      : `Step ${highImpactStep?.index ?? analysis.steps.length} performs an external or state-changing action (${
          highImpactStep?.actionType ?? 'submit'
        }) — Echoform enforces your approval policy at runtime.`,
    suggestedOptions: [
      'Always pause for dual-control human approval with full preview before sending or submitting',
      `Auto-execute low-risk cases below ${amountHint}, but pause for officer approval above ${amountHint}`,
      'Run in draft-only mode: prepare the email/ticket and wait for human confirmation',
      'Execute autonomously with full immutable audit log (no pause unless an error occurs)',
    ],
    required: true,
  });

  // 2b. Custom / Native Desktop App execution strategy question
  const customDesktopApps = analysis.detectedApps.filter(
    (a) => a.isCustomApp || a.category === 'desktop_app'
  );
  if (customDesktopApps.length > 0) {
    const customNames = customDesktopApps
      .slice(0, 3)
      .map((a) => a.name)
      .join(', ');
    questions.push({
      id: createId('qst'),
      sessionId: session.id,
      round: 1,
      orderIndex: order++,
      category: 'credentials',
      question: `How should the agent drive the custom desktop software (${customNames})?`,
      whyAsking: `Open-world capture detected native/proprietary desktop applications (${customNames}) which require choosing a reliable UI automation or bridge strategy.`,
      suggestedOptions: [
        'Windows UI Automation control selectors + keyboard shortcuts on a dedicated VDI/Desktop worker',
        'Vision + coordinate RPA fallback for legacy/Citrix UIs',
        'Assisted local desktop execution',
        'Direct file/DB integration',
      ],
      required: true,
    });
  }

  // 2c. Excel / Spreadsheet workbook path, sheet names, and macro/formula rules
  const hasExcelApp = analysis.detectedApps.some(
    (a) => a.category === 'spreadsheet' || /excel/i.test(a.name)
  );
  if (hasExcelApp) {
    const workbookVar = analysis.detectedVariables.find(
      (v) => v.name === 'source_workbook' || v.name === 'source_file'
    );
    const wbHint = workbookVar?.exampleValue ? ` (${workbookVar.exampleValue})` : '';
    questions.push({
      id: createId('qst'),
      sessionId: session.id,
      round: 1,
      orderIndex: order++,
      category: 'scope',
      question: `Please confirm the Excel workbook path${wbHint}, target sheet names, and macro/formula execution rules.`,
      whyAsking: `Spreadsheet automation across live workbooks must know whether to recalculate formulas, invoke VBA macros, or read/write values via COM / Microsoft Graph.`,
      suggestedOptions: [
        'Recalculate formulas read-only via Excel COM / Graph API and preserve existing VBA macros untouched',
        'Execute approved workbook macros on a copy first, then save updated output sheet to archive folder',
        'Read specific named sheets & cell ranges directly with openpyxl / Graph API (no GUI launch)',
        'Always open in desktop Excel under the operator session and pause before saving changes',
      ],
      required: true,
    });
  }

  // 3. Decision Rules & Thresholds
  questions.push({
    id: createId('qst'),
    sessionId: session.id,
    round: 1,
    orderIndex: order++,
    category: 'decision_rule',
    question: decisionStep
      ? `For "${decisionStep.title}", what exact thresholds or conditions separate a normal pass from an escalation?`
      : `What exact verification rules or thresholds determine whether an item passes cleanly vs. gets escalated?`,
    whyAsking: decisionQuote
      ? `You explained: "${decisionQuote}" — turning spoken intuition into deterministic decision rules prevents false escalations.`
      : `Encoding exact numeric thresholds and matching criteria across ${apps.slice(0, 3).join(', ')} ensures repeatable accuracy.`,
    suggestedOptions: [
      `Flag any discrepancy or value over ${amountHint} as High Priority and escalate immediately`,
      'Flag any mismatch above $0.01 for reconciliation review; auto-clear exact matches',
      'Escalate automatically if required supporting documents, IDs, or approvals are missing',
      'Route borderline cases to Tier-2 Compliance review while logging standard items',
    ],
    required: true,
  });

  // 4. Edge Cases & Recovery
  questions.push({
    id: createId('qst'),
    sessionId: session.id,
    round: 1,
    orderIndex: order++,
    category: 'edge_case',
    question: `If ${primaryApp} or ${secondaryApp} times out, has a locked file, or shows a duplicate record, how should the agent respond?`,
    whyAsking: `Multi-app workflows across ${apps.join(', ')} frequently encounter session timeouts, duplicate alerts, or locked workbooks in production.`,
    suggestedOptions: [
      'Retry up to 2 times with backoff, then pause and notify the on-call operator',
      'Skip duplicate references already logged today and attach a warning to the audit summary',
      'Immediately abort and send an urgent exception alert to Operations Ops Desk',
      'Create a manual review task with captured screenshots and continue remaining items',
    ],
    required: true,
  });

  // 5. Credentials / Output Format (pick highest relevance; skip duplicate credentials question if already asked for custom desktop apps)
  const hasOutputNeed = Boolean(emailStep) || analysis.ambiguities.some((a) => a.category === 'output_format');
  const alreadyAskedCredentials = questions.some((q) => q.category === 'credentials');
  if (hasOutputNeed || alreadyAskedCredentials) {
    questions.push({
      id: createId('qst'),
      sessionId: session.id,
      round: 1,
      orderIndex: order++,
      category: 'output_format',
      question: `What tone, recipient routing, and audit format should the agent use for its outputs in ${
        emailStep?.appName ?? lastStep?.appName ?? primaryApp
      }?`,
      whyAsking: `Standardizing subject lines, CC lists, and structured summary tables makes every agent run audit-ready.`,
      suggestedOptions: [
        'Formal executive summary with reference ID, variance table, and CC to Compliance & Ops Manager',
        'Concise bulleted alert including timestamp, root cause, and recommended next action',
        'Append structured row to the daily audit log and draft a polite escalation memo',
        'Include raw JSON evidence payload plus human-readable status brief',
      ],
      required: false,
    });
  } else {
    questions.push({
      id: createId('qst'),
      sessionId: session.id,
      round: 1,
      orderIndex: order++,
      category: 'credentials',
      question: `How should the agent access ${apps.slice(0, 3).join(', ')} in your environment?`,
      whyAsking: `Clarifying authentication and local vs. service-account execution ensures safe deployment under enterprise security rules.`,
      suggestedOptions: [
        'Run inside the operator’s authenticated desktop/browser session with dual-control pause',
        'Use dedicated service account / SMTP credentials stored securely in local env variables',
        'Use read-only API/service tokens for lookup and pause for human sign-off on writes',
        'Dry-run simulation mode first until IT approves production service credentials',
      ],
      required: false,
    });
  }

  // 6. Agent Identity
  questions.push({
    id: createId('qst'),
    sessionId: session.id,
    round: 1,
    orderIndex: order++,
    category: 'identity',
    question: 'What would you like to name this AI Agent, and what operational persona should it adopt?',
    whyAsking: 'Giving your forged agent a clear identity and persona shapes its system prompt, audit signatures, and communication style.',
    suggestedOptions: suggestAgentNames(session, analysis),
    required: false,
  });

  return questions;
}

function generateFollowUpQuestionsLocally(
  session: RecordingSession,
  analysis: WorkflowAnalysis,
  existingQuestions: ClarificationQuestion[]
): ClarificationQuestion[] {
  const answered = existingQuestions.filter((q) => q.answer && q.answer.trim().length > 0);
  const combinedAnswers = answered.map((q) => q.answer!).join(' ');
  const lowerAnswers = combinedAnswers.toLowerCase();
  const nextRound = Math.max(1, ...existingQuestions.map((q) => q.round)) + 1;
  const existingTexts = new Set(existingQuestions.map((q) => q.question.toLowerCase()));

  const candidates: Array<Omit<ClarificationQuestion, 'id' | 'sessionId' | 'round' | 'orderIndex'>> = [];

  // Branch 1: User mentioned escalating or thresholds or compliance
  const amountMention = combinedAnswers.match(/[$€£]\s?\d[\d,]*(?:\.\d{1,2})?/);
  if (
    /\b(escalat|compliance|manager|tier-?2|above|over\s+\$|threshold|pause|hold)\b/i.test(
      lowerAnswers
    )
  ) {
    candidates.push({
      category: 'decision_rule',
      question: amountMention
        ? `When an item crosses ${amountMention[0]} and triggers escalation, should the agent place a hold/freeze automatically or only tag it as "Pending Review"?`
        : 'When an exception triggers escalation, should the agent place an automated hold or only tag the record as "Pending Review"?',
      whyAsking:
        'Your Round 1 answers introduced an escalation branch — clarifying whether the agent mutates status immediately prevents unintended locks.',
      suggestedOptions: [
        'Tag as "Pending Dual-Control Review" without mutating core ledger state until approved',
        'Place an automatic temporary hold and notify the Compliance desk immediately',
        'Draft the exception ticket and escalation email, then wait for human approval to submit',
      ],
      required: false,
    });
  }

  // Branch 2: Schedule / holiday / SLA follow-up
  if (/\b(schedule|weekday|daily|morning|9:00|09:00|cron|every|hour|minutes)\b/i.test(lowerAnswers)) {
    candidates.push({
      category: 'trigger',
      question:
        'For scheduled runs, should the agent skip bank holidays/weekends and what SLA deadline applies if an approval sits pending?',
      whyAsking:
        'Scheduled operational agents need explicit holiday-calendar handling and stale-approval escalation timing.',
      suggestedOptions: [
        'Skip weekends & bank holidays; send a reminder if approval is pending for >30 minutes',
        'Run on business days only; escalate unapproved items to backup officer after 2 hours',
        'Run 7 days/week; auto-cancel pending approvals at end-of-day cutoff (17:00)',
      ],
      required: false,
    });
  }

  // Branch 3: Credentials / security follow-up if not yet asked
  if (!existingQuestions.some((q) => q.category === 'credentials')) {
    const appsStr = analysis.detectedApps
      .slice(0, 3)
      .map((a) => a.name)
      .join(', ');
    candidates.push({
      category: 'credentials',
      question: `What credential & data-privacy boundary should govern ${appsStr} during live runs?`,
      whyAsking:
        'Before forging the production blueprint, confirming local-only vs. redacted execution and credential isolation protects sensitive records.',
      suggestedOptions: [
        'Keep all sensitive account numbers & IBANs strictly local; use local env credentials only',
        'Mask PII/account numbers before any cloud LLM reasoning; use scoped service accounts',
        'Require interactive human session for desktop/mobile steps and SMTP service token for email',
      ],
      required: false,
    });
  }

  // Branch 4: Audit & success criteria follow-up
  candidates.push({
    category: 'scope',
    question:
      'What single outcome proves this agent completed a run successfully and is ready to close the case?',
    whyAsking:
      'Defining an explicit completion verification check lets the agent self-verify before marking a run complete.',
    suggestedOptions: [
      'Confirmation receipt/ticket ID returned plus escalation memo logged in audit trail',
      'Zero unresolved variances above threshold and spreadsheet ledger reconciled cleanly',
      'Human officer approval recorded with timestamp and final notification delivered',
    ],
    required: false,
  });

  const filtered = candidates
    .filter((c) => !existingTexts.has(c.question.toLowerCase()))
    .slice(0, 3);

  return filtered.map((c, idx) => ({
    id: createId('qst'),
    sessionId: session.id,
    round: nextRound,
    orderIndex: existingQuestions.length + idx + 1,
    ...c,
  }));
}

interface RawCloudQuestionsPayload {
  questions?: Array<{
    category?: AmbiguityCategory;
    question?: string;
    whyAsking?: string;
    suggestedOptions?: string[];
    required?: boolean;
  }>;
}

const VALID_CATEGORIES = new Set<AmbiguityCategory>([
  'trigger',
  'decision_rule',
  'credentials',
  'edge_case',
  'approval_gate',
  'output_format',
  'scope',
  'identity',
]);

export async function generateInterviewQuestions(
  session: RecordingSession,
  analysis: WorkflowAnalysis,
  existingQuestions: ClarificationQuestion[],
  settings: InternalSettings,
  options: { followUp?: boolean } = {}
): Promise<ClarificationQuestion[]> {
  const isFollowUp = Boolean(options.followUp && existingQuestions.length > 0);
  const localQuestions = isFollowUp
    ? generateFollowUpQuestionsLocally(session, analysis, existingQuestions)
    : generateRound1QuestionsLocally(session, analysis);

  const { provider } = getEffectiveProvider(settings);
  if (provider === 'local') {
    return localQuestions;
  }

  const nextRound = isFollowUp
    ? Math.max(1, ...existingQuestions.map((q) => q.round)) + 1
    : 1;

  const systemPrompt = `You are Echoform's Senior Workflow Architect interviewing an operations specialist who just recorded a multi-app workflow.
Generate ${isFollowUp ? '2 to 3 targeted follow-up questions' : '5 to 6 crisp clarifying questions'} to remove every ambiguity before forging an executable AI Agent.
Multilingual support: The recorded narration or step notes may be in Arabic (including Palestinian/Levantine, Gulf, Egyptian, or MSA), English, or mixed Arabic+English. Understand the spoken intent accurately, match the operator's language in "question", "whyAsking", and "suggestedOptions" (keeping exact on-screen app/control names verbatim), and keep "category" strictly in the English enum below.
Respond ONLY with valid JSON:
{
  "questions": [
    {
      "category": "trigger | decision_rule | credentials | edge_case | approval_gate | output_format | scope | identity",
      "question": "Specific, crisp question referencing the actual apps/steps",
      "whyAsking": "1 sentence citing the exact step, quote, or risk from their recording",
      "suggestedOptions": ["Option 1", "Option 2", "Option 3", "Option 4"],
      "required": true
    }
  ]
}`;

  const previousQA = existingQuestions
    .map((q) => `Q (${q.category}): ${q.question}\nA: ${q.answer ?? '(unanswered)'}`)
    .join('\n\n');

  const userPrompt = `Workflow Title: ${session.title}
Goal: ${analysis.goalStatement}
Detected Apps: ${analysis.detectedApps.map((a) => `${a.name} (${a.platform})`).join(', ')}
Observed Steps:
${analysis.steps.map((s) => `${s.index}. [${s.appName}] ${s.title} — Voice: "${s.voiceIntent}"`).join('\n')}

Detected Variables:
${analysis.detectedVariables.map((v) => `- ${v.label} (${v.type}): ${v.exampleValue ?? ''}`).join('\n')}

Ambiguities:
${analysis.ambiguities.map((a) => `- [${a.severity}] (${a.category}) ${a.summary}`).join('\n')}
${isFollowUp ? `\nPREVIOUS INTERVIEW Q&A (do NOT repeat these; probe newly introduced branches/edge cases only):\n${previousQA}` : ''}

Produce the next round of questions with 3-4 practical quick-select options per question.`;

  const aiResult = await callStructuredAI<RawCloudQuestionsPayload>({
    settings,
    systemPrompt,
    userPrompt,
    maxTokens: 2048,
  });

  if (!aiResult?.data?.questions || !Array.isArray(aiResult.data.questions)) {
    return localQuestions;
  }

  const normalized = aiResult.data.questions
    .filter((q) => q?.question && q.question.trim().length > 8)
    .slice(0, isFollowUp ? 3 : 6)
    .map((q, idx): ClarificationQuestion => ({
      id: createId('qst'),
      sessionId: session.id,
      round: nextRound,
      orderIndex: (isFollowUp ? existingQuestions.length : 0) + idx + 1,
      category:
        q.category && VALID_CATEGORIES.has(q.category) ? q.category : 'edge_case',
      question: q.question!.trim(),
      whyAsking:
        q.whyAsking?.trim() ||
        'Clarifying this detail ensures accurate, auditable execution across your recorded apps.',
      suggestedOptions:
        Array.isArray(q.suggestedOptions) && q.suggestedOptions.length >= 2
          ? q.suggestedOptions.map((o) => String(o).trim()).filter(Boolean).slice(0, 4)
          : localQuestions[idx]?.suggestedOptions ?? [
              'Require human approval before executing',
              'Follow standard policy rules with audit log',
              'Escalate exceptions to operations team',
            ],
      required: typeof q.required === 'boolean' ? q.required : idx < 4,
    }));

  return normalized.length >= 2 ? normalized : localQuestions;
}

export async function transcribeVoiceAnswer(params: {
  settings: InternalSettings;
  uploadsDir: string;
  filename: string;
  mimeType: string;
  transcriptFallback?: string;
}): Promise<string> {
  const aiTranscript = await transcribeAudioWithProvider({
    settings: params.settings,
    uploadsDir: params.uploadsDir,
    filename: params.filename,
    mimeType: params.mimeType,
    language: params.settings.speechLanguage,
  });

  if (aiTranscript?.text) {
    return aiTranscript.text;
  }

  if (params.transcriptFallback && params.transcriptFallback.trim().length > 0) {
    return params.transcriptFallback.trim();
  }

  return 'Voice note recorded (configure OpenAI Whisper or Gemini in Settings, or use browser live speech-to-text for automatic transcription).';
}
