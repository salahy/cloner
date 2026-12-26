import { z } from 'zod';
import type {
  AgentBlueprintStep,
  AgentCapability,
  AgentSpec,
  AgentToolBinding,
  DetectedApp,
  EnterpriseConnector,
  ObservedStep,
  RecordingSession,
  StepActionType,
  WorkflowAnalysis,
} from '@cloner/shared';
import { createId, type InternalSettings } from '../db/database.js';
import { callStructuredAI } from './aiProviders.js';
import { extractOutlookIntent } from './workflowAnalyzer.js';

export interface AgentCopilotEditResult {
  summary: string;
  blueprint: AgentBlueprintStep[];
  tools?: AgentToolBinding[];
  changedStepId?: string;
}

export interface SessionCopilotEditResult {
  summary: string;
  steps: ObservedStep[];
  detectedApps?: DetectedApp[];
  changedStepId?: string;
}

const AGENT_CAPABILITY_VALUES = [
  'email.read',
  'email.send',
  'browser.automate',
  'spreadsheet.ops',
  'http.request',
  'fs.read_write',
  'desktop.action',
  'mobile.action',
  'llm.reason',
  'notify.user',
  'schedule.cron',
  'mcp.call',
  'agent.delegate',
  'knowledge.search',
  'memory.ops',
  'code.transform',
] as const;

const STEP_ACTION_TYPE_VALUES = [
  'open_app',
  'navigate',
  'click',
  'type',
  'read_data',
  'send_email',
  'decision',
  'copy_paste',
  'upload_download',
  'api_call',
  'other',
] as const;

const agentCapabilitySchema = z.enum(AGENT_CAPABILITY_VALUES);
const stepActionTypeSchema = z.enum(STEP_ACTION_TYPE_VALUES);

const copilotBlueprintStepSchema = z.object({
  id: z.string().trim().min(1).max(120),
  order: z.number().int().min(1).max(200).optional(),
  title: z.string().trim().min(1).max(240),
  description: z.string().max(4000).default(''),
  capability: agentCapabilitySchema,
  actionParams: z.record(z.string(), z.unknown()).default({}),
  condition: z.string().max(1000).optional(),
  requiresHumanApproval: z.boolean().default(false),
  approvalPrompt: z.string().max(1000).optional(),
  onError: z.enum(['retry', 'ask_human', 'skip', 'abort']).default('abort'),
  maxRetries: z.number().int().min(0).max(5).default(1),
  connectorId: z.string().max(120).optional(),
});

const agentCopilotResponseSchema = z.object({
  summary: z.string().trim().min(1).max(1000),
  blueprint: z.array(copilotBlueprintStepSchema).min(1).max(100),
  changedStepId: z.string().trim().min(1).max(120).optional(),
});

const copilotObservedStepSchema = z.object({
  id: z.string().trim().min(1).max(120),
  index: z.number().int().min(1).max(10_000).optional(),
  timestampMs: z.number().nonnegative().default(0),
  title: z.string().trim().min(1).max(300),
  appName: z.string().trim().min(1).max(200),
  actionType: stepActionTypeSchema,
  visualObservation: z.string().max(4000).default(''),
  voiceIntent: z.string().max(4000).default(''),
  targetElement: z.string().max(400).optional(),
  windowTitle: z.string().max(400).optional(),
  processName: z.string().max(200).optional(),
  keyboardShortcut: z.string().max(100).optional(),
  excelContext: z.string().max(1000).optional(),
  inputValues: z.array(z.string().max(500)).max(50).optional(),
  confidence: z.number().min(0).max(1).default(0.9),
  keyframeUrl: z.string().max(500).optional(),
});

const sessionCopilotResponseSchema = z.object({
  summary: z.string().trim().min(1).max(1000),
  steps: z.array(copilotObservedStepSchema).min(1).max(200),
  changedStepId: z.string().trim().min(1).max(120).optional(),
});

// ==================== TEXT NORMALIZATION & EXTRACTION HELPERS ====================

const ARABIC_DIACRITICS_RX = /[\u064B-\u065F\u0670\u0640]/g;
const HAS_ARABIC_RX = /[\u0600-\u06FF]/u;

function stripArabicDiacritics(input: string): string {
  return input.replace(ARABIC_DIACRITICS_RX, '');
}

function normalizeArabicDigits(input: string): string {
  return input
    .replace(/[\u0660-\u0669]/g, (ch) => String(ch.charCodeAt(0) - 0x0660))
    .replace(/[\u06F0-\u06F9]/g, (ch) => String(ch.charCodeAt(0) - 0x06f0));
}

function normalizeInstruction(raw: string): string {
  return normalizeArabicDigits(stripArabicDiacritics(raw))
    .replace(/\r\n?/g, '\n')
    .replace(/[^\S\n]+/g, ' ')
    .trim();
}

function hasArabic(text: string): boolean {
  return HAS_ARABIC_RX.test(text);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function replaceInsensitive(source: string, needle: string, replacement: string): string {
  if (!needle.trim()) return source;
  return source.replace(new RegExp(escapeRegExp(needle), 'giu'), replacement);
}

function extractUrl(text: string): string | undefined {
  const match = text.match(/https?:\/\/[^\s"'<>،؛)]+/i);
  if (!match?.[0]) return undefined;
  return match[0].replace(/[.,;!?]+$/, '');
}

function extractUrlHost(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).hostname;
  } catch {
    return undefined;
  }
}

function extractUrlPath(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    return parsed.pathname && parsed.pathname !== '/' ? `${parsed.pathname}${parsed.search}` : '/';
  } catch {
    return undefined;
  }
}

function extractHttpMethod(text: string): 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' {
  const explicit = text.match(/\b(GET|POST|PUT|PATCH|DELETE)\b/i);
  if (explicit?.[1]) {
    return explicit[1].toUpperCase() as 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  }
  if (/\b(?:fetch|query|lookup|list|retrieve|read)\b|جلب|استعلام|قراءة/iu.test(text)) {
    return 'GET';
  }
  return 'POST';
}

function extractEmailAddress(text: string): string | undefined {
  const match = text.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
  return match?.[0];
}

function extractChannelName(text: string): string | undefined {
  const hashMatch = text.match(/(?:^|\s)(#[a-zA-Z0-9_-]{2,40})/);
  if (hashMatch?.[1]) return hashMatch[1];
  const channelMatch = text.match(/\bchannel\s+["']?([#a-zA-Z0-9_-]{2,40})["']?/i);
  if (channelMatch?.[1]) {
    return channelMatch[1].startsWith('#') ? channelMatch[1] : `#${channelMatch[1]}`;
  }
  return undefined;
}

const ORDINAL_MAP: Record<string, number> = {
  first: 1,
  '1st': 1,
  second: 2,
  '2nd': 2,
  third: 3,
  '3rd': 3,
  fourth: 4,
  '4th': 4,
  fifth: 5,
  '5th': 5,
  الاولى: 1,
  الأولى: 1,
  اول: 1,
  أول: 1,
  الثانية: 2,
  الثانيه: 2,
  ثاني: 2,
  الثالثة: 3,
  الثالثه: 3,
  ثالث: 3,
  الرابعة: 4,
  الرابعه: 4,
  الخامسة: 5,
  الخامسه: 5,
};

function extractExplicitStepIndex(clean: string, stepCount: number): number | undefined {
  if (stepCount <= 0) return undefined;

  // Numeric: "step 2", "step #2", "node 3", "الخطوة 2", "خطوة 2", "الخطوه 2"
  const numMatch =
    clean.match(/\b(?:step|node|action)\s*#?\s*(\d{1,3})\b/i) ??
    clean.match(/(?:الخطوة|الخطوه|خطوة|خطوه)\s*(?:رقم\s*)?#?\s*(\d{1,3})/u);
  if (numMatch?.[1]) {
    const idx = Number(numMatch[1]) - 1;
    if (idx >= 0 && idx < stepCount) return idx;
  }

  // Last / final step
  if (
    /\b(?:last|final)\s*(?:step|node|action)?\b/i.test(clean) ||
    /(?:الخطوة|الخطوه|خطوة|خطوه)\s+(?:الأخيرة|الاخيرة|الأخيره|الاخيره)|(?:آخر|اخر)\s+(?:خطوة|خطوه)/u.test(
      clean
    )
  ) {
    return stepCount - 1;
  }

  // English ordinals ("first step", "2nd step")
  const enOrdinal = clean.match(
    /\b(first|1st|second|2nd|third|3rd|fourth|4th|fifth|5th)\s+(?:step|node|action)\b/i
  );
  if (enOrdinal?.[1]) {
    const pos = ORDINAL_MAP[enOrdinal[1].toLowerCase()];
    if (pos && pos <= stepCount) return pos - 1;
  }

  // Arabic ordinals ("الخطوة الأولى", "الخطوة الثانية")
  const arOrdinal = clean.match(
    /(?:الخطوة|الخطوه|خطوة|خطوه)\s+(الأولى|الاولى|الثانية|الثانيه|الثالثة|الثالثه|الرابعة|الرابعه|الخامسة|الخامسه)/u
  );
  if (arOrdinal?.[1]) {
    const pos = ORDINAL_MAP[arOrdinal[1]];
    if (pos && pos <= stepCount) return pos - 1;
  }

  const arPrefixOrdinal = clean.match(/(?:أول|اول|ثاني|ثالث)\s+(?:خطوة|خطوه)/u);
  if (arPrefixOrdinal?.[0]) {
    const firstWord = arPrefixOrdinal[0].split(/\s+/)[0];
    const pos = ORDINAL_MAP[firstWord];
    if (pos && pos <= stepCount) return pos - 1;
  }

  return undefined;
}

interface InsertionPosition {
  index: number;
  label?: string;
}

function matchStepIndexByClause(
  clause: string,
  steps: Array<{
    title: string;
    capability?: AgentCapability;
    actionType?: StepActionType;
    actionParams?: Record<string, unknown>;
  }>
): number {
  const clauseLower = clause.toLowerCase();
  return steps.findIndex((s) => {
    const t = s.title.toLowerCase();
    if (/(?:move|نقل|انقل|فولدر|مجلد)/u.test(clauseLower)) {
      return (
        s.actionParams?.outlookAction === 'move_email' ||
        /(?:move|نقل|فولدر|مجلد)/u.test(t)
      );
    }
    if (/(?:send|email|mail|ارسال|إرسال|بريد|ايميل|إيميل)/u.test(clauseLower)) {
      return (
        s.capability === 'email.send' ||
        s.actionType === 'send_email' ||
        /(?:send|email|mail|outlook|ايميل|إيميل)/u.test(t)
      );
    }
    if (/(?:api|webhook|http|post|واجهة|ربط)/u.test(clauseLower)) {
      return s.capability === 'http.request' || s.actionType === 'api_call';
    }
    const words = clauseLower.split(/\s+/).filter((w) => w.length >= 3);
    return words.some((w) => t.includes(w));
  });
}

function resolveInsertionPosition(
  clean: string,
  steps: Array<{ title: string; capability?: AgentCapability; actionType?: StepActionType; actionParams?: Record<string, unknown> }>
): InsertionPosition {
  // Check "before step N" / "قبل الخطوة N"
  const beforeNum =
    clean.match(/\bbefore\s+(?:step|node)\s*#?\s*(\d{1,3})\b/i) ??
    clean.match(/قبل\s+(?:الخطوة|الخطوه|خطوة|خطوه)\s*(?:رقم\s*)?#?\s*(\d{1,3})/u);
  if (beforeNum?.[1]) {
    const idx = Math.max(0, Math.min(steps.length, Number(beforeNum[1]) - 1));
    return { index: idx, label: `before step ${idx + 1}` };
  }

  // Check "after step N" / "بعد الخطوة N"
  const afterNum =
    clean.match(/\bafter\s+(?:step|node)\s*#?\s*(\d{1,3})\b/i) ??
    clean.match(/بعد\s+(?:الخطوة|الخطوه|خطوة|خطوه)\s*(?:رقم\s*)?#?\s*(\d{1,3})/u);
  if (afterNum?.[1]) {
    const idx = Math.max(0, Math.min(steps.length, Number(afterNum[1])));
    return { index: idx, label: `after step ${idx}` };
  }

  // "at the start" / "first" / "في البداية"
  if (/\b(?:at\s+the\s+(?:start|beginning)|as\s+first\s+step)\b|في\s+البداية|في\s+البدايه/iu.test(clean)) {
    return { index: 0, label: 'at the beginning' };
  }

  // "before <keyword>" / "قبل <keyword>" matching an existing step (e.g. "before moving email", "قبل نقل الإيميل")
  const beforeClause =
    clean.match(/\bbefore\s+([A-Za-z0-9\u0600-\u06FF _-]{2,40})/iu)?.[1] ??
    clean.match(/قبل\s+([A-Za-z0-9\u0600-\u06FF _-]{2,40})/iu)?.[1];
  if (beforeClause) {
    const matchedIdx = matchStepIndexByClause(beforeClause, steps);
    if (matchedIdx >= 0) {
      return { index: matchedIdx, label: `before "${steps[matchedIdx].title}"` };
    }
  }

  // "after <keyword>" / "بعد <keyword>" matching an existing step (e.g. "after move", "بعد النقل")
  const afterClause =
    clean.match(/\bafter\s+([A-Za-z0-9\u0600-\u06FF _-]{2,40})/iu)?.[1] ??
    clean.match(/بعد\s+([A-Za-z0-9\u0600-\u06FF _-]{2,40})/iu)?.[1];
  if (afterClause) {
    const matchedIdx = matchStepIndexByClause(afterClause, steps);
    if (matchedIdx >= 0) {
      return { index: matchedIdx + 1, label: `after "${steps[matchedIdx].title}"` };
    }
  }

  return { index: steps.length };
}

const FOLDER_UPDATE_STOPWORDS = new Set([
  'to',
  'into',
  'from',
  'the',
  'a',
  'an',
  'folder',
  'target',
  'destination',
  'new',
  'this',
  'that',
  'فولدر',
  'الفولدر',
  'مجلد',
  'المجلد',
  'الى',
  'إلى',
  'على',
  'في',
  'من',
]);

const SENDER_UPDATE_STOPWORDS = new Set([
  'to',
  'from',
  'into',
  'as',
  'is',
  'the',
  'a',
  'an',
  'sender',
  'email',
  'mail',
  'folder',
  'new',
  'المرسل',
  'مرسل',
  'الى',
  'إلى',
  'من',
  'على',
  'في',
  'فولدر',
  'الفولدر',
  'مجلد',
  'المجلد',
  'هو',
]);

function cleanExtractedName(raw: string | undefined, stopwords: Set<string>): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw
    .trim()
    .replace(/^["'«»`]+|["'«»`.,!?;:،؛]+$/g, '')
    .replace(/^(?:the|a|an)\s+/i, '')
    .replace(/^(?:فولدر|الفولدر|مجلد|المجلد)\s+/u, '')
    .trim();
  if (!trimmed || trimmed.length < 2 || trimmed.length > 60) return undefined;
  if (stopwords.has(trimmed.toLowerCase())) return undefined;
  return trimmed;
}

// Shared Arabic/English clause boundary fragment: stops before standalone conjunctions AND attached Arabic و-clauses (وأضف, وغير, وبدل, وارسل, وبعدها, وثم, والمرسل, ...)
const ATTACHED_ARABIC_CONJ_CLAUSE =
  '(?:و|ف)(?:أضف|اضف|ضيف|إضافة|اضافة|غير|تغيير|عدل|تعديل|بدل|حول|ارسل|أرسل|ارسال|إرسال|ابعت|انقل|نقل|شغل|اعمل|فعل|ضع|حط|احذف|امسح|ازل|أزل|شيل|الغي|ألغ|بعدها|بعدين|ثم|كمان|ايضا|أيضا|المرسل|مرسل|الفولدر|فولدر|المجلد|مجلد|بشرط|شرط|اذا|إذا|موافقة|موافقه|اعتماد|تنبيه|اشعار|إشعار|واجهة|ربط)';

const FOLDER_CLAUSE_STOP = new RegExp(
  `(?=[ \\t]+(?:(?:folder|and|then|also|plus|before|after|with|for|in|from|sender|add|require|send|notify|if|only|when)\\b|(?:و|ثم|مع|في|من|قبل|بعد|إذا|اذا|لو|شرط|بشرط|فقط|المرسل|مرسل|${ATTACHED_ARABIC_CONJ_CLAUSE})(?=[ \\t\\n.,;!?،؛]|$))|[.,;!?،؛\\n]|$)`,
  'iu'
);

const SENDER_CLAUSE_STOP = new RegExp(
  `(?=[ \\t]+(?:(?:and|then|also|plus|before|after|folder|to|into|in|with|on|for|add|require|send|notify|if|only|when)\\b|(?:و|ثم|مع|في|على|الى|إلى|قبل|بعد|إذا|اذا|لو|شرط|بشرط|فقط|فولدر|الفولدر|مجلد|المجلد|${ATTACHED_ARABIC_CONJ_CLAUSE})(?=[ \\t\\n.,;!?،؛]|$))|[.,;!?،؛\\n]|$)`,
  'iu'
);

function extractFolderUpdate(clean: string): string | undefined {
  const stopSrc = FOLDER_CLAUSE_STOP.source;
  const patterns: RegExp[] = [
    // English: "change/update/set/rename folder (from X) to Invoices"
    new RegExp(
      `\\b(?:target\\s+|destination\\s+|outlook\\s+)?folder(?:\\s+name)?\\s+(?:from\\s+["']?[^"'\\s]+["']?\\s+)?(?:to|into|as|=|:)\\s+(?:the\\s+)?["'«»]?([A-Za-z0-9\\u0600-\\u06FF][A-Za-z0-9\\u0600-\\u06FF _-]{0,44}?)["'«»]?${stopSrc}`,
      'iu'
    ),
    // Arabic explicit preposition: "غير الفولدر الى فواتير", "غير الفولدر إلى Invoices وأضف موافقة قبل النقل"
    new RegExp(
      `(?:الفولدر|فولدر|المجلد|مجلد)(?:[ \\t]+(?:الهدف|المستهدف|الجديد))?(?:[ \\t]+من[ \\t]+\\S+)?[ \\t]*(?:إلى|الى|لـ|ل[ \\t]+|على|علي|=|:)[ \\t]*(?:فولدر[ \\t]+|مجلد[ \\t]+)?["'«»]?([A-Za-z0-9\\u0600-\\u06FF][A-Za-z0-9\\u0600-\\u06FF _-]{0,44}?)["'«»]?${stopSrc}`,
      'iu'
    ),
    // Arabic attached "ل": "غير الفولدر لفواتير"
    /(?:الفولدر|فولدر|المجلد|مجلد)[ \t]+ل(?!ـ|ا(?=[ \t]|$))([A-Za-z\u0600-\u06FF][A-Za-z0-9\u0600-\u06FF_-]{1,36})(?=[ \t\n.,;!?،؛]|$)/iu,
    // Direct "folder: Invoices" or "folder Invoices"
    new RegExp(
      `(?:^|\\s)(?:target\\s+)?folder[ \\t]*[:=]?[ \\t]+["'«»]?([A-Za-z0-9\\u0600-\\u06FF][A-Za-z0-9\\u0600-\\u06FF _-]{1,40}?)["'«»]?${stopSrc}`,
      'iu'
    ),
  ];

  for (const rx of patterns) {
    const match = clean.match(rx);
    const candidate = cleanExtractedName(match?.[1], FOLDER_UPDATE_STOPWORDS);
    if (candidate) return candidate;
  }

  // Fallback to workflowAnalyzer's Outlook folder parser when folder/move is mentioned
  if (/\b(?:folder|move|route)\b|فولدر|مجلد|انقل/iu.test(clean)) {
    const intent = extractOutlookIntent(clean);
    if (intent.targetFolder) return intent.targetFolder;
  }

  return undefined;
}

function extractSenderUpdate(clean: string): string | undefined {
  const stopSrc = SENDER_CLAUSE_STOP.source;
  const patterns: RegExp[] = [
    // English: "change sender (from X) to Ahmed", "sender: Ahmed", "sender Ahmed"
    new RegExp(
      `\\b(?:email\\s+)?sender\\s+(?:from\\s+["']?[^"'\\s]+["']?\\s+)?(?:(?:to|as|is|=|:)\\s+)?["'«»]?([A-Za-z0-9\\u0600-\\u06FF._@+-]+(?:\\s+[A-Za-z0-9\\u0600-\\u06FF._@+-]+)?)["'«»]?${stopSrc}`,
      'iu'
    ),
    // Arabic: "غير المرسل الى أحمد", "المرسل أحمد وأضف موافقة", "عدل المرسل لـ سارة"
    new RegExp(
      `(?:المرسل|مرسل|الراسل)(?:[ \\t]+من[ \\t]+\\S+)?[ \\t]*(?:(?:هو|إلى|الى|لـ|ل[ \\t]+|على|=|:)[ \\t]*)?["'«»]?([A-Za-z0-9\\u0600-\\u06FF._@+-]+(?:[ \\t]+[A-Za-z0-9\\u0600-\\u06FF._@+-]+)?)["'«»]?${stopSrc}`,
      'iu'
    ),
    // Arabic attached "ل": "غير المرسل لأحمد"
    /(?:المرسل|مرسل)[ \t]+ل(?!ـ)([A-Za-z\u0600-\u06FF][A-Za-z0-9\u0600-\u06FF._@+-]{1,36})(?=[ \t\n.,;!?،؛]|$)/iu,
  ];

  for (const rx of patterns) {
    const match = clean.match(rx);
    const candidate = cleanExtractedName(match?.[1], SENDER_UPDATE_STOPWORDS);
    if (candidate) return candidate;
  }

  return undefined;
}

function normalizeConditionExpression(rawClause: string): string {
  const trimmed = rawClause
    .trim()
    .replace(/^[:=\-–—\s]+/, '')
    .replace(/[.,;!?،؛]+$/, '')
    .trim();

  if (!trimmed) return '';

  // Arabic numeric comparison: "كان المبلغ أكبر من 10000" / "المبلغ >= 5000"
  const arCmp = trimmed.match(
    /(?:كان\s+)?(المبلغ|القيمة|القيمه|الرصيد|الإجمالي|الاجمالي|العدد|amount|total|value)\s*(أكبر\s+من\s+أو\s+يساوي|اكبر\s+من\s+او\s+يساوي|أقل\s+من\s+أو\s+يساوي|اقل\s+من\s+او\s+يساوي|أكبر\s+من|اكبر\s+من|أقل\s+من|اقل\s+من|يساوي|لا\s+يساوي|>=|<=|==|!=|>|<)\s*([^\s،؛.]+)/iu
  );
  if (arCmp) {
    const varRaw = arCmp[1].toLowerCase();
    const varName =
      varRaw === 'amount' || varRaw === 'المبلغ'
        ? 'amount'
        : varRaw === 'total' || varRaw === 'الإجمالي' || varRaw === 'الاجمالي'
          ? 'total'
          : varRaw === 'العدد'
            ? 'count'
            : varRaw === 'الرصيد'
              ? 'balance'
              : 'value';
    const opRaw = arCmp[2].replace(/\s+/g, ' ').trim();
    const op =
      opRaw.includes('أكبر') || opRaw.includes('اكبر')
        ? opRaw.includes('يساوي')
          ? '>='
          : '>'
        : opRaw.includes('أقل') || opRaw.includes('اقل')
          ? opRaw.includes('يساوي')
            ? '<='
            : '<'
          : opRaw.includes('لا يساوي')
            ? '!='
            : opRaw === 'يساوي'
              ? '=='
              : opRaw;
    return `{{${varName}}} ${op} ${arCmp[3]}`;
  }

  // English symbolic comparison: "amount > 10000" or "status == approved"
  const enCmp = trimmed.match(
    /^([a-zA-Z_][a-zA-Z0-9_.-]{0,40})\s*(===|!==|==|!=|>=|<=|>|<)\s*(.+)$/
  );
  if (enCmp) {
    const lhs = enCmp[1].startsWith('{{') ? enCmp[1] : `{{${enCmp[1]}}}`;
    return `${lhs} ${enCmp[2]} ${enCmp[3].trim()}`;
  }

  // English prose comparison: "amount is greater than 10000"
  const enWordsCmp = trimmed.match(
    /^([a-zA-Z_][a-zA-Z0-9_.-]{0,40})\s+(?:is\s+)?(greater\s+than\s+or\s+equal\s+to|less\s+than\s+or\s+equal\s+to|greater\s+than|more\s+than|above|over|less\s+than|below|under|equals?|not\s+equals?)\s+([^\s.,;!?]+)/i
  );
  if (enWordsCmp) {
    const opPhrase = enWordsCmp[2].toLowerCase();
    const op = opPhrase.includes('greater') && opPhrase.includes('equal')
      ? '>='
      : opPhrase.includes('less') && opPhrase.includes('equal')
        ? '<='
        : /greater|more|above|over/.test(opPhrase)
          ? '>'
          : /less|below|under/.test(opPhrase)
            ? '<'
            : opPhrase.includes('not')
              ? '!='
              : '==';
    return `{{${enWordsCmp[1]}}} ${op} ${enWordsCmp[3]}`;
  }

  return trimmed.slice(0, 300);
}

function extractConditionClause(clean: string): string | undefined {
  const patterns: RegExp[] = [
    /\bonly\s+if\s+(.+)$/i,
    /\bcondition(?:\s+(?:on|for)\s+(?:step|node)\s*#?\s*\d+)?\s*[:=-]?\s+(.+)$/i,
    /\bif\s+(.+)$/i,
    /\bunless\s+(.+)$/i,
    /(?:فقط\s+)?(?:إذا|اذا|لو|في\s+حال)\s+(.+)$/u,
    /(?:بشرط|شرط)(?:\s+(?:على|لـ?)\s+(?:الخطوة|الخطوه|خطوة)\s*\d+)?\s*[:=-]?\s+(.+)$/u,
  ];

  for (const rx of patterns) {
    const match = clean.match(rx);
    if (match?.[1]) {
      const normalized = normalizeConditionExpression(match[1]);
      if (normalized.length >= 2) return normalized;
    }
  }
  return undefined;
}

const CONNECTOR_NAME_STOPWORDS = new Set([
  'the',
  'and',
  'for',
  'api',
  'rest',
  'http',
  'custom',
  'live',
  'server',
  'connector',
  'client',
  'service',
  'engine',
]);

function matchReferencedConnector(
  clean: string,
  connectors: EnterpriseConnector[],
  url: string | undefined,
  preferredCapabilities?: AgentCapability[]
): EnterpriseConnector | undefined {
  const enabled = connectors.filter((c) => c.enabled);
  const pool =
    preferredCapabilities && preferredCapabilities.length > 0
      ? enabled.filter((c) => c.capabilities.some((cap) => preferredCapabilities.includes(cap)))
      : enabled;

  const lower = clean.toLowerCase();
  const urlHost = extractUrlHost(url)?.toLowerCase();

  // 1. Exact ID, slug, full name, or URL domain match
  for (const conn of pool) {
    if (
      lower.includes(conn.id.toLowerCase()) ||
      lower.includes(conn.slug.toLowerCase()) ||
      lower.includes(conn.name.toLowerCase())
    ) {
      return conn;
    }
    if (urlHost) {
      const connHost = extractUrlHost(conn.endpointUrl)?.toLowerCase();
      if (connHost && connHost === urlHost) return conn;
      if (conn.allowedDomains.some((d) => d.toLowerCase() === urlHost)) return conn;
    }
  }

  // 2. Distinctive token overlap (>= 2 tokens from connector name)
  for (const conn of pool) {
    const tokens = conn.name
      .toLowerCase()
      .split(/[^a-z0-9\u0600-\u06FF]+/u)
      .filter((w) => w.length >= 3 && !CONNECTOR_NAME_STOPWORDS.has(w));
    if (tokens.length >= 2) {
      const hits = tokens.filter((t) => lower.includes(t));
      if (hits.length >= 2) return conn;
    }
  }

  return undefined;
}

// ==================== NORMALIZATION & TOOL SYNC ====================

function normalizeBlueprintSteps(
  rawSteps: Array<Partial<AgentBlueprintStep> & { id: string; title: string; capability: AgentCapability }>,
  validConnectorIds: Set<string>
): AgentBlueprintStep[] {
  const seenIds = new Set<string>();
  return rawSteps.slice(0, 100).map((step, idx) => {
    let id = step.id.trim().slice(0, 120) || createId('bps');
    if (seenIds.has(id)) {
      id = createId('bps');
    }
    seenIds.add(id);

    const rawParams =
      step.actionParams && typeof step.actionParams === 'object' && !Array.isArray(step.actionParams)
        ? { ...step.actionParams }
        : {};

    const condition =
      typeof step.condition === 'string' && step.condition.trim().length > 0
        ? step.condition.trim().slice(0, 1000)
        : undefined;

    const approvalPrompt =
      typeof step.approvalPrompt === 'string' && step.approvalPrompt.trim().length > 0
        ? step.approvalPrompt.trim().slice(0, 1000)
        : undefined;

    const connectorId =
      typeof step.connectorId === 'string' &&
      step.connectorId.trim().length > 0 &&
      validConnectorIds.has(step.connectorId.trim())
        ? step.connectorId.trim()
        : undefined;

    const onError: AgentBlueprintStep['onError'] =
      step.onError === 'retry' ||
      step.onError === 'ask_human' ||
      step.onError === 'skip' ||
      step.onError === 'abort'
        ? step.onError
        : 'abort';

    const maxRetries =
      typeof step.maxRetries === 'number' && Number.isFinite(step.maxRetries)
        ? Math.max(0, Math.min(5, Math.round(step.maxRetries)))
        : 1;

    const normalized: AgentBlueprintStep = {
      id,
      order: idx + 1,
      title: step.title.trim().slice(0, 240) || `Step ${idx + 1}`,
      description: typeof step.description === 'string' ? step.description.slice(0, 4000) : '',
      capability: step.capability,
      actionParams: rawParams,
      requiresHumanApproval: Boolean(step.requiresHumanApproval),
      onError,
      maxRetries,
    };
    if (condition !== undefined) normalized.condition = condition;
    if (approvalPrompt !== undefined) normalized.approvalPrompt = approvalPrompt;
    if (connectorId !== undefined) normalized.connectorId = connectorId;

    return normalized;
  });
}

function syncAgentToolsWithBlueprint(
  existingTools: AgentToolBinding[],
  blueprint: AgentBlueprintStep[],
  connectors: EnterpriseConnector[]
): AgentToolBinding[] | undefined {
  const nextTools: AgentToolBinding[] = existingTools.map((t) => ({ ...t }));
  const connectorMap = new Map(connectors.map((c) => [c.id, c]));
  let mutated = false;

  for (const step of blueprint) {
    if (step.connectorId) {
      const conn = connectorMap.get(step.connectorId);
      if (conn) {
        const alreadyBound = nextTools.find(
          (t) => t.connectorId === conn.id && t.capability === step.capability
        );
        if (!alreadyBound) {
          const unboundSameCap = nextTools.find(
            (t) => !t.connectorId && t.capability === step.capability
          );
          if (unboundSameCap) {
            unboundSameCap.connectorId = conn.id;
            unboundSameCap.name = conn.name;
            unboundSameCap.description = conn.description || unboundSameCap.description;
            unboundSameCap.status = 'ready';
            unboundSameCap.requiresApproval =
              unboundSameCap.requiresApproval || conn.riskTier === 'HIGH_RISK_APPROVAL';
          } else {
            nextTools.push({
              id: createId('tool'),
              name: conn.name,
              capability: step.capability,
              description: conn.description || `Enterprise connector (${conn.vendor})`,
              configSchema: {
                endpointUrl: conn.endpointUrl,
                authType: conn.authType,
              },
              requiresApproval: conn.riskTier === 'HIGH_RISK_APPROVAL',
              status: 'ready',
              connectorId: conn.id,
            });
          }
          mutated = true;
        }
      }
      continue;
    }

    // Ensure newly introduced http.request / notify.user / email.send capabilities have a tool entry
    if (
      (step.capability === 'http.request' ||
        step.capability === 'notify.user' ||
        step.capability === 'email.send') &&
      !nextTools.some((t) => t.capability === step.capability)
    ) {
      if (step.capability === 'http.request') {
        const hasUrl = typeof step.actionParams.url === 'string' && step.actionParams.url.trim().length > 0;
        nextTools.push({
          id: createId('tool'),
          name: 'REST API / Webhook Connector',
          capability: 'http.request',
          description: 'Calls internal or external REST API endpoints and webhooks.',
          configSchema: { baseUrl: 'url', authHeader: 'secret' },
          requiresApproval: step.requiresHumanApproval,
          status: hasUrl ? 'ready' : 'needs_config',
        });
      } else if (step.capability === 'notify.user') {
        nextTools.push({
          id: createId('tool'),
          name: 'Team Notification Dispatcher',
          capability: 'notify.user',
          description: 'Posts structured operational alerts to Slack, Microsoft Teams, or Ops Dashboards.',
          configSchema: { channel: 'string', webhookUrl: 'url' },
          requiresApproval: false,
          status: 'ready',
        });
      } else if (step.capability === 'email.send') {
        nextTools.push({
          id: createId('tool'),
          name: 'Email Notification Dispatcher',
          capability: 'email.send',
          description: 'Sends structured operational emails and escalation notices.',
          configSchema: { smtpHost: 'string', fromAddress: 'email' },
          requiresApproval: true,
          status: 'needs_config',
        });
      }
      mutated = true;
    }
  }

  return mutated ? nextTools : undefined;
}

function normalizeObservedSteps(
  rawSteps: Array<
    Partial<ObservedStep> & {
      id: string;
      title: string;
      appName: string;
      actionType: StepActionType;
    }
  >
): ObservedStep[] {
  const seenIds = new Set<string>();
  return rawSteps.slice(0, 200).map((step, idx) => {
    let id = step.id.trim().slice(0, 120) || createId('stp');
    if (seenIds.has(id)) {
      id = createId('stp');
    }
    seenIds.add(id);

    const normalized: ObservedStep = {
      id,
      index: idx + 1,
      timestampMs:
        typeof step.timestampMs === 'number' && Number.isFinite(step.timestampMs) && step.timestampMs >= 0
          ? Math.round(step.timestampMs)
          : idx * 2500,
      title: step.title.trim().slice(0, 300) || `Step ${idx + 1}`,
      appName: step.appName.trim().slice(0, 200) || 'Desktop App',
      actionType: step.actionType,
      visualObservation:
        typeof step.visualObservation === 'string' ? step.visualObservation.slice(0, 4000) : '',
      voiceIntent: typeof step.voiceIntent === 'string' ? step.voiceIntent.slice(0, 4000) : '',
      confidence:
        typeof step.confidence === 'number' && Number.isFinite(step.confidence)
          ? Math.max(0, Math.min(1, step.confidence))
          : 0.9,
    };

    if (typeof step.targetElement === 'string' && step.targetElement.trim()) {
      normalized.targetElement = step.targetElement.trim().slice(0, 400);
    }
    if (typeof step.windowTitle === 'string' && step.windowTitle.trim()) {
      normalized.windowTitle = step.windowTitle.trim().slice(0, 400);
    }
    if (typeof step.processName === 'string' && step.processName.trim()) {
      normalized.processName = step.processName.trim().slice(0, 200);
    }
    if (typeof step.keyboardShortcut === 'string' && step.keyboardShortcut.trim()) {
      normalized.keyboardShortcut = step.keyboardShortcut.trim().slice(0, 100);
    }
    if (typeof step.excelContext === 'string' && step.excelContext.trim()) {
      normalized.excelContext = step.excelContext.trim().slice(0, 1000);
    }
    if (Array.isArray(step.inputValues)) {
      const cleanedValues = step.inputValues
        .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        .map((v) => v.trim().slice(0, 500))
        .slice(0, 50);
      if (cleanedValues.length > 0) {
        normalized.inputValues = cleanedValues;
      }
    }
    if (typeof step.keyframeUrl === 'string' && step.keyframeUrl.trim()) {
      normalized.keyframeUrl = step.keyframeUrl.trim().slice(0, 500);
    }

    return normalized;
  });
}

// ==================== INTENT CLASSIFIERS ====================

const REMOVE_VERB_RX =
  /\b(?:remove|delete|drop|discard)\b|(?:^|[\s،,.;:!?])(?:و|ف)?(?:احذف|حذف|امسح|مسح|ازل|أزل|إزالة|ازالة|شيل|الغي|ألغ|إلغاء|الغاء)(?=$|[\s،,.;:!?])/iu;

const ADD_VERB_RX =
  /\b(?:add|append|insert|create|include|attach|new)\b|(?:^|[\s،,.;:!?])(?:و|ف)?(?:اضف|أضف|ضيف|اضافة|إضافة|زيد|انشئ|أنشئ|حط|أدخل|ادخل)(?=$|[\s،,.;:!?])/iu;

const UPDATE_VERB_RX =
  /\b(?:change|update|set|rename|switch|convert|edit|modify|replace|use)\b|(?:^|[\s،,.;:!?])(?:و|ف)?(?:غير|تغيير|عدل|تعديل|بدل|تبديل|حدث|تحديث|خلي|اجعل|حول|تحويل|استخدم)(?=$|[\s،,.;:!?])/iu;

const SWITCH_TO_API_VERB_RX =
  /\b(?:switch|convert|change|replace|turn|migrate|use)\b|(?:^|[\s،,.;:!?])(?:و|ف)?(?:حول|تحويل|بدل|تبديل|غير|استخدم)(?=$|[\s،,.;:!?])/iu;

const REST_API_RX =
  /\b(?:rest\s*api|api|webhook|http|https|endpoint|post\s+to|get\s+from|call\s+api|api_call)\b|https?:\/\/|(?:واجهة(?:\s+برمجية)?|ربط(?:\s+برمجي|\s+خارجي|\s+بنظام)?|ويب\s*هوك|اتصال\s+برمجي)/iu;

const APPROVAL_RX =
  /\b(?:approval|approve|manager|checker|four[- ]?eyes|review|sign[- ]?off|dual[- ]?control|human\s+gate)\b|(?:موافقة|موافقه|اعتماد|مراجعة|مراجعه|تصديق|رقابة\s+مزدوجة|المدير|مدير)/iu;

const NOTIFY_RX =
  /\b(?:slack|teams|microsoft\s+teams|notify|notification|alert|ping|broadcast|send\s+(?:a\s+)?(?:notification|alert|summary))\b|(?:تنبيه|اشعار|إشعار|اشعارات|إشعارات|ابلاغ|إبلاغ|سلاك|تيمز|تيمس|بلغ|أبلغ|خبر|أخبر)/iu;

const CONDITION_RX =
  /\b(?:only\s+if|if|condition|branch|when|whenever|unless)\b|(?:^|[\s،,.;:!?])(?:و|ف)?(?:شرط|بشرط|اذا|إذا|لو|في\s+حال|عندما)(?=$|[\s،,.;:!?])/iu;

const OUTLOOK_STEP_RX =
  /\b(?:outlook|e-?mail|inbox|folder|move)\b|(?:اوتلوك|أوتلوك|ايميل|إيميل|الايميل|الإيميل|بريد|فولدر|الفولدر|مجلد|المجلد|انقل|نقل)/iu;

function isOutlookBlueprintStep(step: AgentBlueprintStep): boolean {
  if (step.actionParams?.automationStrategy === 'outlook_com') return true;
  if (typeof step.actionParams?.outlookAction === 'string') return true;
  if (step.capability === 'email.read' || step.capability === 'email.send') return true;
  const appName = typeof step.actionParams?.appName === 'string' ? step.actionParams.appName : '';
  return /\boutlook\b|اوتلوك|أوتلوك/iu.test(`${appName} ${step.title}`);
}

function isOutlookObservedStep(step: ObservedStep): boolean {
  return (
    /\boutlook\b|e-?mail|inbox|اوتلوك|أوتلوك|ايميل|إيميل|بريد/iu.test(
      `${step.appName} ${step.title} ${step.targetElement ?? ''}`
    ) || step.actionType === 'send_email'
  );
}

function readObservedMetaTag(
  inputValues: string[] | undefined,
  prefix: 'folder:' | 'sender:' | 'condition:' | 'approval:' | 'strategy:'
): string | undefined {
  const match = (inputValues ?? []).find((entry) => entry.startsWith(prefix));
  const val = match ? match.slice(prefix.length).trim() : '';
  return val || undefined;
}

function upsertObservedMetaTag(
  inputValues: string[] | undefined,
  prefix: 'folder:' | 'sender:' | 'condition:' | 'approval:' | 'strategy:',
  newValue: string,
  legacyValue?: string
): string[] {
  const legacyLower = legacyValue?.trim().toLowerCase();
  const preserved = (inputValues ?? []).filter((entry) => {
    const trimmed = entry.trim();
    if (!trimmed) return false;
    if (trimmed.startsWith(prefix)) return false;
    if (legacyLower && trimmed.toLowerCase() === legacyLower) return false;
    return true;
  });
  return [...preserved, `${prefix}${newValue}`];
}

// ==================== DETERMINISTIC AGENT COPILOT EDITOR ====================

function applyAgentCopilotEditLocal(
  agent: AgentSpec,
  rawInstruction: string,
  connectors: EnterpriseConnector[]
): AgentCopilotEditResult {
  const clean = normalizeInstruction(rawInstruction);
  const arabic = hasArabic(clean);
  const steps: AgentBlueprintStep[] = agent.blueprint.map((s) => ({
    ...s,
    actionParams: { ...s.actionParams },
  }));

  const validConnectorIds = new Set([
    ...connectors.map((c) => c.id),
    ...agent.blueprint.map((s) => s.connectorId).filter((id): id is string => Boolean(id)),
  ]);

  let outlookUpdateSummary: string | undefined;
  let outlookUpdatedStepId: string | undefined;

  const finish = (
    nextSteps: AgentBlueprintStep[],
    summary: string,
    changedStepId?: string
  ): AgentCopilotEditResult => {
    const normalized = normalizeBlueprintSteps(nextSteps, validConnectorIds);
    const tools = syncAgentToolsWithBlueprint(agent.tools, normalized, connectors);
    const safeChangedId =
      changedStepId && normalized.some((s) => s.id === changedStepId) ? changedStepId : undefined;
    const mergedSummary =
      outlookUpdateSummary && summary !== outlookUpdateSummary
        ? `${outlookUpdateSummary} ${summary}`
        : summary;
    return {
      summary: mergedSummary,
      blueprint: normalized,
      ...(tools ? { tools } : {}),
      ...(safeChangedId ? { changedStepId: safeChangedId } : {}),
    };
  };

  // 1. REMOVE / DELETE A STEP (or remove approval flag)
  if (REMOVE_VERB_RX.test(clean) && !ADD_VERB_RX.test(clean)) {
    const explicitIdx = extractExplicitStepIndex(clean, steps.length);

    // Special case: "remove approval from step 2" / "احذف الموافقة" when not a dedicated approval step
    if (
      APPROVAL_RX.test(clean) &&
      !/\b(?:step|node|gate)\b|خطوة|خطوه|بوابة|بوابه/iu.test(clean)
    ) {
      const targetIdx =
        explicitIdx ?? steps.findIndex((s) => s.requiresHumanApproval);
      if (targetIdx >= 0 && steps[targetIdx]?.requiresHumanApproval) {
        steps[targetIdx].requiresHumanApproval = false;
        delete steps[targetIdx].approvalPrompt;
        const summary = arabic
          ? `تمت إزالة شرط الموافقة البشرية من الخطوة ${targetIdx + 1} ("${steps[targetIdx].title}").`
          : `Removed human approval gate from step ${targetIdx + 1} ("${steps[targetIdx].title}").`;
        return finish(steps, summary, steps[targetIdx].id);
      }
    }

    if (steps.length <= 1) {
      const summary = arabic
        ? 'لا يمكن حذف الخطوة الوحيدة في سير العمل؛ يجب أن يحتوي الوكيل على خطوة واحدة على الأقل.'
        : 'Cannot remove the only remaining step; a workflow must keep at least 1 step.';
      return finish(steps, summary, steps[0]?.id);
    }

    let removeIdx = explicitIdx;
    if (removeIdx === undefined) {
      if (REST_API_RX.test(clean)) {
        removeIdx = steps.findIndex((s) => s.capability === 'http.request');
      } else if (APPROVAL_RX.test(clean)) {
        removeIdx = steps.findIndex((s) => s.requiresHumanApproval);
      } else if (NOTIFY_RX.test(clean)) {
        removeIdx = steps.findIndex((s) => s.capability === 'notify.user');
      } else if (OUTLOOK_STEP_RX.test(clean)) {
        removeIdx = steps.findIndex((s) => isOutlookBlueprintStep(s));
      }
      if (removeIdx === undefined || removeIdx < 0) {
        removeIdx = steps.length - 1;
      }
    }

    const [removed] = steps.splice(removeIdx, 1);
    const summary = arabic
      ? `تم حذف الخطوة ${removeIdx + 1} ("${removed.title}") وإعادة ترقيم الخطوات المتبقية (${steps.length}).`
      : `Removed step ${removeIdx + 1} ("${removed.title}") and re-indexed ${steps.length} remaining step(s).`;
    return finish(steps, summary);
  }

  const extractedCondition = CONDITION_RX.test(clean) ? extractConditionClause(clean) : undefined;
  const wantsApi = REST_API_RX.test(clean);
  const wantsApproval = APPROVAL_RX.test(clean);
  const wantsNotify = NOTIFY_RX.test(clean);
  const hasSecondaryStepAction =
    wantsApi || wantsApproval || wantsNotify || Boolean(extractedCondition);

  // 2. UPDATE EXISTING OUTLOOK FOLDER OR SENDER (supports both standalone & compound edits)
  const existingOutlookSteps = steps
    .map((s, idx) => ({ step: s, idx }))
    .filter(({ step }) => isOutlookBlueprintStep(step));
  const folderUpdate = extractFolderUpdate(clean);
  const senderUpdate = extractSenderUpdate(clean);
  const mentionsFolderOrSender =
    /\b(?:folder|sender|mailbox)\b|فولدر|الفولدر|مجلد|المجلد|المرسل|مرسل/iu.test(clean);
  const isOutlookUpdateIntent =
    existingOutlookSteps.length > 0 &&
    Boolean(folderUpdate || senderUpdate) &&
    ((!ADD_VERB_RX.test(clean) &&
      !hasSecondaryStepAction &&
      (UPDATE_VERB_RX.test(clean) || mentionsFolderOrSender)) ||
      (hasSecondaryStepAction &&
        mentionsFolderOrSender &&
        (UPDATE_VERB_RX.test(clean) ||
          /(?:^|\s)(?:folder|sender|فولدر|الفولدر|مجلد|المجلد|المرسل|مرسل)\s*[:=]/iu.test(
            clean
          ))));

  if (isOutlookUpdateIntent) {
    const explicitIdx = extractExplicitStepIndex(clean, steps.length);
    const moveStepEntry = existingOutlookSteps.find(
      ({ step }) =>
        step.actionParams.outlookAction === 'move_email' ||
        typeof step.actionParams.targetFolder === 'string'
    );
    const primaryIdx =
      explicitIdx !== undefined && isOutlookBlueprintStep(steps[explicitIdx])
        ? explicitIdx
        : (moveStepEntry?.idx ?? existingOutlookSteps[existingOutlookSteps.length - 1].idx);

    const changes: string[] = [];

    if (folderUpdate) {
      const target = steps[primaryIdx];
      const prevFolder =
        typeof target.actionParams.targetFolder === 'string'
          ? target.actionParams.targetFolder
          : undefined;
      target.actionParams.targetFolder = folderUpdate;
      target.actionParams.createFolderIfMissing = true;
      if (!target.actionParams.outlookAction) {
        target.actionParams.outlookAction = 'move_email';
      }
      if (!target.actionParams.automationStrategy && target.capability === 'desktop.action') {
        target.actionParams.automationStrategy = 'outlook_com';
      }
      target.actionParams.targetElement = `Outlook Folder: ${folderUpdate}`;

      if (prevFolder && target.title.toLowerCase().includes(prevFolder.toLowerCase())) {
        target.title = replaceInsensitive(target.title, prevFolder, folderUpdate);
      } else if (!target.title.toLowerCase().includes(folderUpdate.toLowerCase())) {
        target.title = `${target.title} → ${folderUpdate}`;
      }
      if (prevFolder && target.description.toLowerCase().includes(prevFolder.toLowerCase())) {
        target.description = replaceInsensitive(target.description, prevFolder, folderUpdate);
      }
      changes.push(
        arabic ? `المجلد المستهدف إلى "${folderUpdate}"` : `target folder to "${folderUpdate}"`
      );
    }

    if (senderUpdate) {
      const indicesToUpdate =
        explicitIdx !== undefined
          ? [primaryIdx]
          : existingOutlookSteps.map(({ idx }) => idx);
      for (const idx of indicesToUpdate) {
        const s = steps[idx];
        const prevSender =
          typeof s.actionParams.senderQuery === 'string' ? s.actionParams.senderQuery : undefined;
        s.actionParams.senderQuery = senderUpdate;
        if (prevSender && s.title.toLowerCase().includes(prevSender.toLowerCase())) {
          s.title = replaceInsensitive(s.title, prevSender, senderUpdate);
        }
        if (prevSender && s.description.toLowerCase().includes(prevSender.toLowerCase())) {
          s.description = replaceInsensitive(s.description, prevSender, senderUpdate);
        }
      }
      changes.push(arabic ? `المرسل إلى "${senderUpdate}"` : `sender filter to "${senderUpdate}"`);
    }

    outlookUpdateSummary = arabic
      ? `تم تحديث خطوة Outlook (${changes.join(' و')}).`
      : `Updated Outlook step (${changes.join(' and ')}).`;
    outlookUpdatedStepId = steps[primaryIdx].id;

    if (!hasSecondaryStepAction) {
      return finish(steps, outlookUpdateSummary, outlookUpdatedStepId);
    }
  }

  // 3. SWITCH / CONVERT AN EXISTING STEP TO REST API
  const wantsSwitchToApi =
    REST_API_RX.test(clean) &&
    SWITCH_TO_API_VERB_RX.test(clean) &&
    !ADD_VERB_RX.test(clean) &&
    (extractExplicitStepIndex(clean, steps.length) !== undefined ||
      /\b(?:to|into)\s+(?:a\s+)?(?:rest\s*)?api\b|(?:إلى|الى|لـ?)\s*(?:واجهة|ربط|api)/iu.test(clean));

  if (wantsSwitchToApi && steps.length > 0) {
    const targetIdx =
      extractExplicitStepIndex(clean, steps.length) ??
      steps.findIndex((s) => s.capability !== 'http.request');
    const idx = targetIdx >= 0 ? targetIdx : 0;
    const target = steps[idx];
    const url = extractUrl(clean);
    const method = extractHttpMethod(clean);
    const matchedConn = matchReferencedConnector(clean, connectors, url, ['http.request']);

    target.capability = 'http.request';
    if (matchedConn) {
      target.connectorId = matchedConn.id;
    } else {
      delete target.connectorId;
    }
    target.actionParams = {
      method,
      ...(url ? { url } : {}),
      path: extractUrlPath(url) ?? '/api/action',
      headers: { 'Content-Type': 'application/json' },
      body: {
        previousStep: target.title,
        payload: '{{last_output}}',
      },
    };
    if (!/\b(?:api|rest|http|webhook)\b|واجهة/iu.test(target.title)) {
      target.title = matchedConn
        ? `${target.title} (${matchedConn.name})`
        : `${target.title} (REST API)`;
    }
    target.onError = 'retry';
    target.maxRetries = 2;

    const summary = arabic
      ? `تم تحويل الخطوة ${idx + 1} ("${target.title}") إلى استدعاء REST API (${method}).`
      : `Switched step ${idx + 1} ("${target.title}") to REST API (${method}${
          matchedConn ? `, bound to ${matchedConn.name}` : ''
        }).`;
    return finish(steps, summary, target.id);
  }

  const isSlackOrTeamsOnly =
    /\b(?:slack|teams|microsoft\s+teams)\b|سلاك|تيمز|تيمس/iu.test(clean) &&
    !/\b(?:rest\s*api|rest|http|https|endpoint|get\s+from|post\s+to)\b|https?:\/\/|واجهة|ربط/iu.test(
      clean
    );

  // Determine whether approval is the primary goal vs an attribute on a new API step
  const isPrimarilyApproval =
    wantsApproval &&
    (!wantsApi ||
      /\b(?:add|insert|require)\s+(?:a\s+|an\s+)?(?:four[- ]?eyes\s+|human\s+|manager\s+)?(?:approval|review|sign[- ]?off)|(?:و|ف)?(?:أضف|اضف|ضيف|تفعيل)\s+(?:بوابة\s+|خطوة\s+)?(?:موافقة|موافقه|اعتماد|مراجعة)/iu.test(
        clean
      ));

  // 4. ADD REST API / WEBHOOK / HTTP STEP
  if (wantsApi && !isPrimarilyApproval && !isSlackOrTeamsOnly) {
    const url = extractUrl(clean);
    const host = extractUrlHost(url);
    const method = extractHttpMethod(clean);
    const matchedConn = matchReferencedConnector(clean, connectors, url, ['http.request']);
    const pos = resolveInsertionPosition(clean, steps);

    const newStepId = createId('bps');
    const title = matchedConn
      ? `Call ${matchedConn.name} (${method})`
      : host
        ? `${method} ${host}`
        : arabic
          ? `استدعاء واجهة برمجية (${method} REST API)`
          : `Call REST API (${method})`;

    const newStep: AgentBlueprintStep = {
      id: newStepId,
      order: pos.index + 1,
      title,
      description: clean.slice(0, 400),
      capability: 'http.request',
      actionParams: {
        method,
        ...(url ? { url } : {}),
        path: extractUrlPath(url) ?? '/webhook',
        headers: { 'Content-Type': 'application/json' },
        body: { payload: '{{last_output}}' },
      },
      ...(extractedCondition ? { condition: extractedCondition } : {}),
      requiresHumanApproval: wantsApproval,
      ...(wantsApproval
        ? {
            approvalPrompt: arabic
              ? `مطلوب موافقة المدير قبل تنفيذ استدعاء الواجهة البرمجية "${title}".`
              : `Four-Eyes approval required before executing "${title}".`,
          }
        : {}),
      onError: 'retry',
      maxRetries: 2,
      ...(matchedConn ? { connectorId: matchedConn.id } : {}),
    };

    steps.splice(pos.index, 0, newStep);
    const summary = arabic
      ? `تمت إضافة خطوة REST API جديدة ("${title}") في الموضع ${pos.index + 1}${
          matchedConn ? ` مع ربط الموصل ${matchedConn.name}` : ''
        }.`
      : `Added REST API step "${title}" at position ${pos.index + 1}${
          matchedConn ? ` bound to ${matchedConn.name}` : url ? ` (${url})` : ''
        }.`;
    return finish(steps, summary, newStepId);
  }

  // 5. FOUR-EYES HUMAN APPROVAL GATE
  if (wantsApproval) {
    const explicitIdx = extractExplicitStepIndex(clean, steps.length);
    const mentionsBeforeOrAfter =
      /\b(?:before|after)\b|قبل|بعد/iu.test(clean);
    const targetsExistingStepForFlag =
      explicitIdx !== undefined &&
      !mentionsBeforeOrAfter &&
      (/\b(?:on|for|to)\s+(?:step|node)\s*#?\s*\d+|\b(?:require|enable|mark|set)\b|(?:على|لـ?)\s*(?:الخطوة|الخطوه|خطوة)|(?:تفعيل|اجعل|يتطلب)/iu.test(
        clean
      ) ||
        !/\b(?:gate|new\s+step|approval\s+step)\b|بوابة|بوابه|خطوة\s+موافقة|خطوة\s+اعتماد/iu.test(
          clean
        ));

    // If explicitly targeting an existing step (e.g. "require approval on step 2") without asking to insert a separate gate
    if (explicitIdx !== undefined && targetsExistingStepForFlag) {
      const target = steps[explicitIdx];
      target.requiresHumanApproval = true;
      target.approvalPrompt = arabic
        ? `بوابة موافقة المدير (Four-Eyes): يرجى مراجعة واعتماد الخطوة "${target.title}" قبل التنفيذ.`
        : `Four-Eyes Approval Gate: Review and approve "${target.title}" before execution.`;
      if (extractedCondition) {
        target.condition = extractedCondition;
      }
      const summary = arabic
        ? `تم تفعيل بوابة الموافقة البشرية (Four-Eyes) على الخطوة ${explicitIdx + 1} ("${target.title}").`
        : `Enabled Four-Eyes human approval gate on step ${explicitIdx + 1} ("${target.title}").`;
      return finish(steps, summary, target.id);
    }

    // Otherwise insert a dedicated Four-Eyes Approval Gate step
    const pos = resolveInsertionPosition(clean, steps);
    const newStepId = createId('bps');
    const title = arabic
      ? 'بوابة موافقة المدير (Four-Eyes)'
      : 'Four-Eyes Manager Approval Gate';
    const approvalStep: AgentBlueprintStep = {
      id: newStepId,
      order: pos.index + 1,
      title,
      description: clean.slice(0, 400),
      capability: 'notify.user',
      actionParams: {
        channel: '#approvals',
        role: 'checker',
        message: arabic
          ? 'طلب اعتماد ثنائي (Four-Eyes) قبل المتابعة في سير العمل.'
          : 'Four-Eyes dual-control approval requested before proceeding.',
      },
      ...(extractedCondition ? { condition: extractedCondition } : {}),
      requiresHumanApproval: true,
      approvalPrompt: arabic
        ? `موافقة المدير مطلوبة (Four-Eyes): ${clean.slice(0, 240)}`
        : `Four-Eyes Manager Approval required: ${clean.slice(0, 240)}`,
      onError: 'ask_human',
      maxRetries: 0,
    };

    steps.splice(pos.index, 0, approvalStep);
    const summary = arabic
      ? `تمت إضافة بوابة موافقة المدير (Four-Eyes) في الخطوة ${pos.index + 1}${
          extractedCondition ? ` مع الشرط (${extractedCondition})` : ''
        }.`
      : `Added Four-Eyes human approval gate "${title}" at step ${pos.index + 1}${
          pos.label ? ` (${pos.label})` : ''
        }.`;
    return finish(steps, summary, newStepId);
  }

  // 6. SLACK / TEAMS / EMAIL NOTIFICATION STEP
  if (wantsNotify) {
    const pos = resolveInsertionPosition(clean, steps);
    const isSlack = /\bslack\b|سلاك/iu.test(clean);
    const isTeams = /\b(?:teams|microsoft\s+teams)\b|تيمز|تيمس/iu.test(clean);
    const recipientEmail = extractEmailAddress(clean);
    const isEmailNotify =
      !isSlack &&
      !isTeams &&
      (Boolean(recipientEmail) ||
        /\b(?:send\s+(?:an?\s+)?e-?mail|e-?mail\s+(?:notification|alert))\b|(?:ارسال|إرسال)\s+(?:ايميل|إيميل|بريد)/iu.test(
          clean
        ));

    const channel =
      extractChannelName(clean) ??
      (isSlack ? '#ops-alerts' : isTeams ? 'Microsoft Teams' : '#notifications');
    const matchedConn = matchReferencedConnector(clean, connectors, undefined, [
      'notify.user',
      'email.send',
    ]);
    const newStepId = createId('bps');

    const title = isEmailNotify
      ? arabic
        ? `إرسال إشعار عبر البريد الإلكتروني${recipientEmail ? ` إلى ${recipientEmail}` : ''}`
        : `Send Email Notification${recipientEmail ? ` to ${recipientEmail}` : ''}`
      : isSlack
        ? arabic
          ? `إرسال تنبيه Slack إلى ${channel}`
          : `Send Slack Notification (${channel})`
        : isTeams
          ? arabic
            ? 'إرسال تنبيه عبر Microsoft Teams'
            : 'Send Microsoft Teams Notification'
          : arabic
            ? `إرسال إشعار تشغيلي (${channel})`
            : `Send Team Notification (${channel})`;

    const newStep: AgentBlueprintStep = isEmailNotify
      ? {
          id: newStepId,
          order: pos.index + 1,
          title,
          description: clean.slice(0, 400),
          capability: 'email.send',
          actionParams: {
            to: recipientEmail ?? '{{notify_email}}',
            subject: `Echoform Workflow Update: ${agent.name}`,
            body: clean.slice(0, 400),
          },
          ...(extractedCondition ? { condition: extractedCondition } : {}),
          requiresHumanApproval: false,
          onError: 'retry',
          maxRetries: 1,
          ...(matchedConn ? { connectorId: matchedConn.id } : {}),
        }
      : {
          id: newStepId,
          order: pos.index + 1,
          title,
          description: clean.slice(0, 400),
          capability: 'notify.user',
          actionParams: {
            channel,
            platform: isSlack ? 'slack' : isTeams ? 'teams' : 'ops',
            message: clean.slice(0, 400),
          },
          ...(extractedCondition ? { condition: extractedCondition } : {}),
          requiresHumanApproval: false,
          onError: 'skip',
          maxRetries: 1,
          ...(matchedConn ? { connectorId: matchedConn.id } : {}),
        };

    steps.splice(pos.index, 0, newStep);
    const summary = arabic
      ? `تمت إضافة خطوة الإشعار ("${title}") في الخطوة ${pos.index + 1}.`
      : `Added notification step "${title}" at step ${pos.index + 1}.`;
    return finish(steps, summary, newStepId);
  }

  // 7. ADD AN OUTLOOK ACTION STEP (with automationStrategy: 'outlook_com')
  const outlookIntent = extractOutlookIntent(clean);
  if (!outlookUpdateSummary && (outlookIntent.isOutlookOrEmail || OUTLOOK_STEP_RX.test(clean))) {
    const pos = resolveInsertionPosition(clean, steps);
    const targetFolder = folderUpdate ?? outlookIntent.targetFolder;
    const senderQuery = senderUpdate ?? outlookIntent.senderQuery;
    const outlookAction: 'move_email' | 'open_email' | 'read_email' =
      outlookIntent.wantsMove || Boolean(targetFolder)
        ? 'move_email'
        : outlookIntent.wantsOpen
          ? 'open_email'
          : 'read_email';

    const newStepId = createId('bps');
    const title =
      outlookAction === 'move_email'
        ? arabic
          ? `نقل إيميل${senderQuery ? ` ${senderQuery}` : ''} إلى مجلد ${targetFolder ?? 'Target'} في Outlook`
          : `Move${senderQuery ? ` ${senderQuery}` : ''} Email to ${targetFolder ?? 'Target'} Folder in Outlook`
        : outlookAction === 'open_email'
          ? arabic
            ? `فتح إيميل${senderQuery ? ` ${senderQuery}` : ''} في Outlook`
            : `Open${senderQuery ? ` ${senderQuery}` : ''} Email in Outlook`
          : arabic
            ? `قراءة البريد${senderQuery ? ` من ${senderQuery}` : ''} في Outlook`
            : `Read Outlook Email${senderQuery ? ` from ${senderQuery}` : ''}`;

    const newStep: AgentBlueprintStep = {
      id: newStepId,
      order: pos.index + 1,
      title,
      description: clean.slice(0, 400),
      capability: 'desktop.action',
      actionParams: {
        appName: 'Outlook Desktop',
        automationStrategy: 'outlook_com',
        outlookAction,
        ...(senderQuery ? { senderQuery } : {}),
        ...(outlookIntent.subjectQuery ? { subjectQuery: outlookIntent.subjectQuery } : {}),
        sourceFolder: outlookIntent.sourceFolder || 'Inbox',
        ...(targetFolder ? { targetFolder, createFolderIfMissing: true } : {}),
        ...(outlookIntent.moveAll ? { moveAll: true } : {}),
        targetElement: targetFolder
          ? `Outlook Folder: ${targetFolder}`
          : senderQuery
            ? `Inbox — Email from ${senderQuery}`
            : 'Outlook Inbox',
      },
      ...(extractedCondition ? { condition: extractedCondition } : {}),
      requiresHumanApproval: false,
      onError: 'abort',
      maxRetries: 1,
    };

    steps.splice(pos.index, 0, newStep);
    const summary = arabic
      ? `تمت إضافة خطوة Outlook Desktop COM ("${title}") في الخطوة ${pos.index + 1}.`
      : `Added Outlook Desktop (COM) step "${title}" at step ${pos.index + 1}.`;
    return finish(steps, summary, newStepId);
  }

  // 8. ADD CONDITION BRANCH ONTO A STEP
  if (extractedCondition && steps.length > 0) {
    const explicitIdx = extractExplicitStepIndex(clean, steps.length);
    const updatedIdx = outlookUpdatedStepId
      ? steps.findIndex((s) => s.id === outlookUpdatedStepId)
      : -1;
    const targetIdx = explicitIdx ?? (updatedIdx >= 0 ? updatedIdx : steps.length - 1);
    const target = steps[targetIdx];
    target.condition = extractedCondition;
    const summary = arabic
      ? `تمت إضافة الشرط (${extractedCondition}) على الخطوة ${targetIdx + 1} ("${target.title}").`
      : `Added condition branch "${extractedCondition}" to step ${targetIdx + 1} ("${target.title}").`;
    return finish(steps, summary, target.id);
  }

  // 9. FALLBACK: GENERIC STEP ADDITION (Excel / Browser / Desktop / Reasoning)
  const pos = resolveInsertionPosition(clean, steps);
  const newStepId = createId('bps');
  const capability: AgentCapability = /\b(?:excel|spreadsheet|csv|sheet)\b|اكسل|إكسل/iu.test(clean)
    ? 'spreadsheet.ops'
    : /\b(?:browser|chrome|edge|website|portal|web)\b|متصفح|موقع/iu.test(clean)
      ? 'browser.automate'
      : /\b(?:desktop|window|click|app|exe)\b|تطبيق|شاشة|زر/iu.test(clean)
        ? 'desktop.action'
        : 'llm.reason';

  const shortTitle =
    clean.length <= 72 ? clean : `${clean.slice(0, 68).trim()}…`;
  const newStep: AgentBlueprintStep = {
    id: newStepId,
    order: pos.index + 1,
    title: shortTitle,
    description: clean.slice(0, 400),
    capability,
    actionParams:
      capability === 'desktop.action'
        ? { appName: 'Desktop Application', automationStrategy: 'windows_uia', notes: clean }
        : { instruction: clean },
    requiresHumanApproval: false,
    onError: 'abort',
    maxRetries: 1,
  };

  steps.splice(pos.index, 0, newStep);
  const summary = arabic
    ? `تمت إضافة خطوة جديدة ("${shortTitle}") في الموضع ${pos.index + 1}.`
    : `Added workflow step "${shortTitle}" at position ${pos.index + 1}.`;
  return finish(steps, summary, newStepId);
}

// ==================== DETERMINISTIC SESSION COPILOT EDITOR ====================

function ensureDetectedApp(
  detectedApps: DetectedApp[],
  app: DetectedApp
): DetectedApp[] {
  if (detectedApps.some((a) => a.name.toLowerCase() === app.name.toLowerCase())) {
    return detectedApps;
  }
  return [...detectedApps, app];
}

function applySessionCopilotEditLocal(
  _session: RecordingSession,
  analysis: WorkflowAnalysis,
  rawInstruction: string
): SessionCopilotEditResult {
  const clean = normalizeInstruction(rawInstruction);
  const arabic = hasArabic(clean);
  const steps: ObservedStep[] = analysis.steps.map((s) => ({
    ...s,
    ...(s.inputValues ? { inputValues: [...s.inputValues] } : {}),
  }));
  let detectedApps: DetectedApp[] = analysis.detectedApps.map((a) => ({ ...a }));

  const nextTimestampMs = () =>
    steps.length > 0 ? steps[steps.length - 1].timestampMs + 2500 : 1000;

  let outlookUpdateSummary: string | undefined;
  let outlookUpdatedStepId: string | undefined;

  const finish = (
    nextSteps: ObservedStep[],
    summary: string,
    changedStepId?: string
  ): SessionCopilotEditResult => {
    const normalized = normalizeObservedSteps(nextSteps);
    const safeChangedId =
      changedStepId && normalized.some((s) => s.id === changedStepId) ? changedStepId : undefined;
    const mergedSummary =
      outlookUpdateSummary && summary !== outlookUpdateSummary
        ? `${outlookUpdateSummary} ${summary}`
        : summary;
    return {
      summary: mergedSummary,
      steps: normalized,
      detectedApps,
      ...(safeChangedId ? { changedStepId: safeChangedId } : {}),
    };
  };

  // 1. REMOVE / DELETE STEP
  if (REMOVE_VERB_RX.test(clean) && !ADD_VERB_RX.test(clean)) {
    if (steps.length <= 1) {
      const summary = arabic
        ? 'لا يمكن حذف الخطوة الوحيدة في التحليل؛ يجب الاحتفاظ بخطوة واحدة على الأقل.'
        : 'Cannot remove the only remaining step in the workflow analysis.';
      return finish(steps, summary, steps[0]?.id);
    }

    let removeIdx = extractExplicitStepIndex(clean, steps.length);
    if (removeIdx === undefined) {
      if (REST_API_RX.test(clean)) {
        removeIdx = steps.findIndex((s) => s.actionType === 'api_call');
      } else if (APPROVAL_RX.test(clean)) {
        removeIdx = steps.findIndex((s) => s.actionType === 'decision');
      } else if (OUTLOOK_STEP_RX.test(clean)) {
        removeIdx = steps.findIndex((s) => isOutlookObservedStep(s));
      }
      if (removeIdx === undefined || removeIdx < 0) {
        removeIdx = steps.length - 1;
      }
    }

    const [removed] = steps.splice(removeIdx, 1);
    const summary = arabic
      ? `تم حذف الخطوة ${removeIdx + 1} ("${removed.title}") وإعادة ترقيم ${steps.length} خطوة.`
      : `Removed step ${removeIdx + 1} ("${removed.title}") and re-indexed ${steps.length} step(s).`;
    return finish(steps, summary);
  }

  const extractedCondition = CONDITION_RX.test(clean) ? extractConditionClause(clean) : undefined;
  const wantsApi = REST_API_RX.test(clean);
  const wantsApproval = APPROVAL_RX.test(clean);
  const wantsNotify = NOTIFY_RX.test(clean);
  const hasSecondaryStepAction =
    wantsApi || wantsApproval || wantsNotify || Boolean(extractedCondition);

  // 2. UPDATE OUTLOOK FOLDER OR SENDER (supports standalone & compound edits + UnderstandingView folder:/sender: tags)
  const outlookSteps = steps
    .map((s, idx) => ({ step: s, idx }))
    .filter(({ step }) => isOutlookObservedStep(step));
  const folderUpdate = extractFolderUpdate(clean);
  const senderUpdate = extractSenderUpdate(clean);
  const mentionsFolderOrSender =
    /\b(?:folder|sender|mailbox)\b|فولدر|الفولدر|مجلد|المجلد|المرسل|مرسل/iu.test(clean);

  const isOutlookUpdateIntent =
    outlookSteps.length > 0 &&
    Boolean(folderUpdate || senderUpdate) &&
    ((!ADD_VERB_RX.test(clean) &&
      !hasSecondaryStepAction &&
      (UPDATE_VERB_RX.test(clean) || mentionsFolderOrSender)) ||
      (hasSecondaryStepAction &&
        mentionsFolderOrSender &&
        (UPDATE_VERB_RX.test(clean) ||
          /(?:^|\s)(?:folder|sender|فولدر|الفولدر|مجلد|المجلد|المرسل|مرسل)\s*[:=]/iu.test(
            clean
          ))));

  if (isOutlookUpdateIntent) {
    const explicitIdx = extractExplicitStepIndex(clean, steps.length);
    const moveEntry = outlookSteps.find(({ step }) =>
      /\b(?:move|folder)\b|نقل|انقل|فولدر|مجلد/iu.test(
        `${step.title} ${step.targetElement ?? ''} ${step.visualObservation}`
      ) || Boolean(readObservedMetaTag(step.inputValues, 'folder:'))
    );
    const primaryIdx =
      explicitIdx !== undefined && isOutlookObservedStep(steps[explicitIdx])
        ? explicitIdx
        : (moveEntry?.idx ?? outlookSteps[outlookSteps.length - 1].idx);

    const target = steps[primaryIdx];
    const changes: string[] = [];

    if (folderUpdate) {
      const oldFolder =
        readObservedMetaTag(target.inputValues, 'folder:') ??
        extractOutlookIntent(
          `${target.title} ${target.targetElement ?? ''} ${target.visualObservation}`
        ).targetFolder;
      target.targetElement = `Outlook Folder: ${folderUpdate}`;
      if (oldFolder && target.title.toLowerCase().includes(oldFolder.toLowerCase())) {
        target.title = replaceInsensitive(target.title, oldFolder, folderUpdate);
      } else if (!target.title.toLowerCase().includes(folderUpdate.toLowerCase())) {
        target.title = `${target.title} → ${folderUpdate}`;
      }
      target.visualObservation = oldFolder
        ? replaceInsensitive(target.visualObservation, oldFolder, folderUpdate)
        : `${target.visualObservation} Target folder: ${folderUpdate}.`.trim();
      target.voiceIntent = `${target.voiceIntent} | Folder: ${folderUpdate}`.trim();
      target.inputValues = upsertObservedMetaTag(
        target.inputValues,
        'folder:',
        folderUpdate,
        oldFolder
      );
      changes.push(arabic ? `المجلد إلى "${folderUpdate}"` : `folder to "${folderUpdate}"`);
    }

    if (senderUpdate) {
      for (const { step } of outlookSteps) {
        const oldSender =
          readObservedMetaTag(step.inputValues, 'sender:') ??
          extractOutlookIntent(
            `${step.title} ${step.visualObservation} ${step.voiceIntent}`
          ).senderQuery;
        if (oldSender && step.title.toLowerCase().includes(oldSender.toLowerCase())) {
          step.title = replaceInsensitive(step.title, oldSender, senderUpdate);
        }
        step.visualObservation = oldSender
          ? replaceInsensitive(step.visualObservation, oldSender, senderUpdate)
          : `${step.visualObservation} Sender: ${senderUpdate}.`.trim();
        step.inputValues = upsertObservedMetaTag(
          step.inputValues,
          'sender:',
          senderUpdate,
          oldSender
        );
      }
      changes.push(arabic ? `المرسل إلى "${senderUpdate}"` : `sender to "${senderUpdate}"`);
    }

    outlookUpdateSummary = arabic
      ? `تم تحديث خطوة Outlook (${changes.join(' و')}).`
      : `Updated Outlook step (${changes.join(' and ')}).`;
    outlookUpdatedStepId = target.id;

    if (!hasSecondaryStepAction) {
      return finish(steps, outlookUpdateSummary, outlookUpdatedStepId);
    }
  }

  // 3. SWITCH / CONVERT AN EXISTING STEP TO api_call
  const wantsSwitchToApi =
    REST_API_RX.test(clean) &&
    SWITCH_TO_API_VERB_RX.test(clean) &&
    !ADD_VERB_RX.test(clean) &&
    (extractExplicitStepIndex(clean, steps.length) !== undefined ||
      /\b(?:to|into)\s+(?:a\s+)?(?:rest\s*)?(?:api|api_call)\b|(?:إلى|الى|لـ?)\s*(?:واجهة|ربط|api)/iu.test(
        clean
      ));

  if (wantsSwitchToApi && steps.length > 0) {
    const explicitIdx = extractExplicitStepIndex(clean, steps.length);
    const targetIdx =
      explicitIdx ??
      Math.max(
        0,
        steps.findIndex((s) => s.actionType !== 'api_call')
      );
    const target = steps[targetIdx];
    const url = extractUrl(clean);
    const host = extractUrlHost(url);
    const method = extractHttpMethod(clean);

    target.actionType = 'api_call';
    target.appName = host ? `REST API (${host})` : 'REST API';
    target.targetElement = url ?? `${method} REST API Endpoint`;
    target.visualObservation = `Converted to ${method} REST API integration${url ? ` (${url})` : ''}.`;
    target.voiceIntent = clean.slice(0, 400);
    if (!/\b(?:api|rest|http|webhook)\b|واجهة/iu.test(target.title)) {
      target.title = `${target.title} via REST API`;
    }

    detectedApps = ensureDetectedApp(detectedApps, {
      name: 'REST API',
      category: 'api',
      platform: 'web',
      suggestedCapability: 'http.request',
      automationStrategy: 'api_connector',
    });

    const summary = arabic
      ? `تم تحويل الخطوة ${targetIdx + 1} ("${target.title}") إلى استدعاء REST API (api_call).`
      : `Switched step ${targetIdx + 1} ("${target.title}") to REST API (api_call).`;
    return finish(steps, summary, target.id);
  }

  const isSlackOrTeamsOnly =
    /\b(?:slack|teams|microsoft\s+teams)\b|سلاك|تيمز|تيمس/iu.test(clean) &&
    !/\b(?:rest\s*api|rest|http|https|endpoint|get\s+from|post\s+to)\b|https?:\/\/|واجهة|ربط/iu.test(
      clean
    );

  // 4. ADD REST API STEP
  if (wantsApi && !isSlackOrTeamsOnly) {
    const pos = resolveInsertionPosition(clean, steps);
    const url = extractUrl(clean);
    const host = extractUrlHost(url);
    const method = extractHttpMethod(clean);
    const newId = createId('stp');
    const title = host
      ? `${method} ${host}`
      : arabic
        ? `استدعاء واجهة برمجية (${method} REST API)`
        : `Call REST API (${method})`;

    const newStep: ObservedStep = {
      id: newId,
      index: pos.index + 1,
      timestampMs: nextTimestampMs(),
      title,
      appName: host ? `REST API (${host})` : 'REST API',
      actionType: 'api_call',
      visualObservation: `Invoke ${method} REST API endpoint${url ? ` at ${url}` : ''}${
        extractedCondition ? ` when ${extractedCondition}` : ''
      }.`,
      voiceIntent: clean.slice(0, 400),
      targetElement: url ?? `${method} REST API Endpoint`,
      ...(extractedCondition ? { inputValues: [`condition:${extractedCondition}`] } : {}),
      confidence: 0.92,
    };

    steps.splice(pos.index, 0, newStep);
    detectedApps = ensureDetectedApp(detectedApps, {
      name: 'REST API',
      category: 'api',
      platform: 'web',
      suggestedCapability: 'http.request',
      automationStrategy: 'api_connector',
    });

    const summary = arabic
      ? `تمت إضافة خطوة REST API ("${title}") في الموضع ${pos.index + 1}.`
      : `Added REST API step "${title}" at position ${pos.index + 1}.`;
    return finish(steps, summary, newId);
  }

  // 5. ADD APPROVAL / DECISION STEP
  if (wantsApproval) {
    const pos = resolveInsertionPosition(clean, steps);
    const newId = createId('stp');
    const title = arabic
      ? 'بوابة موافقة المدير (Four-Eyes)'
      : 'Four-Eyes Manager Approval Gate';

    const newStep: ObservedStep = {
      id: newId,
      index: pos.index + 1,
      timestampMs: nextTimestampMs(),
      title,
      appName: 'Echoform Approval Gate',
      actionType: 'decision',
      visualObservation: arabic
        ? `بوابة اعتماد ومراجعة بشرية قبل المتابعة${extractedCondition ? ` (${extractedCondition})` : ''}.`
        : `Human approval decision gate before continuing${extractedCondition ? ` (${extractedCondition})` : ''}.`,
      voiceIntent: clean.slice(0, 400),
      targetElement: 'Approval Checkpoint',
      inputValues: [
        'approval:required',
        ...(extractedCondition ? [`condition:${extractedCondition}`] : []),
      ],
      confidence: 0.94,
    };

    steps.splice(pos.index, 0, newStep);
    const summary = arabic
      ? `تمت إضافة خطوة الموافقة والاعتماد ("${title}") في الموضع ${pos.index + 1}.`
      : `Added approval decision step "${title}" at position ${pos.index + 1}.`;
    return finish(steps, summary, newId);
  }

  // 6. ADD NOTIFICATION STEP
  if (wantsNotify) {
    const pos = resolveInsertionPosition(clean, steps);
    const isSlack = /\bslack\b|سلاك/iu.test(clean);
    const isTeams = /\b(?:teams|microsoft\s+teams)\b|تيمز|تيمس/iu.test(clean);
    const recipient = extractEmailAddress(clean);
    const isEmail = !isSlack && !isTeams && Boolean(recipient || /\be-?mail\b|ايميل|إيميل|بريد/iu.test(clean));
    const channel = extractChannelName(clean) ?? (isSlack ? '#ops-alerts' : isTeams ? 'Microsoft Teams' : '#notifications');
    const newId = createId('stp');

    const title = isEmail
      ? arabic
        ? `إرسال إشعار بريد إلكتروني${recipient ? ` إلى ${recipient}` : ''}`
        : `Send Email Notification${recipient ? ` to ${recipient}` : ''}`
      : isSlack
        ? arabic
          ? `إرسال تنبيه Slack إلى ${channel}`
          : `Send Slack Notification (${channel})`
        : isTeams
          ? arabic
            ? 'إرسال تنبيه Microsoft Teams'
            : 'Send Microsoft Teams Notification'
          : arabic
            ? `إرسال إشعار (${channel})`
            : `Send Notification (${channel})`;

    const newStep: ObservedStep = {
      id: newId,
      index: pos.index + 1,
      timestampMs: nextTimestampMs(),
      title,
      appName: isEmail ? 'Email' : isSlack ? 'Slack' : isTeams ? 'Microsoft Teams' : 'Notifications',
      actionType: isEmail ? 'send_email' : 'other',
      visualObservation: `Dispatch workflow notification to ${recipient ?? channel}.`,
      voiceIntent: clean.slice(0, 400),
      targetElement: recipient ?? channel,
      ...(extractedCondition ? { inputValues: [`condition:${extractedCondition}`] } : {}),
      confidence: 0.91,
    };

    steps.splice(pos.index, 0, newStep);
    const summary = arabic
      ? `تمت إضافة خطوة الإشعار ("${title}") في الموضع ${pos.index + 1}.`
      : `Added notification step "${title}" at position ${pos.index + 1}.`;
    return finish(steps, summary, newId);
  }

  // 7. ADD OUTLOOK ACTION STEP
  const outlookIntent = extractOutlookIntent(clean);
  if (!outlookUpdateSummary && (outlookIntent.isOutlookOrEmail || OUTLOOK_STEP_RX.test(clean))) {
    const pos = resolveInsertionPosition(clean, steps);
    const targetFolder = folderUpdate ?? outlookIntent.targetFolder;
    const senderQuery = senderUpdate ?? outlookIntent.senderQuery;
    const newId = createId('stp');
    const isMove = outlookIntent.wantsMove || Boolean(targetFolder);
    const title = isMove
      ? arabic
        ? `نقل إيميل${senderQuery ? ` ${senderQuery}` : ''} إلى مجلد ${targetFolder ?? 'Target'} في Outlook`
        : `Move${senderQuery ? ` ${senderQuery}` : ''} Email to ${targetFolder ?? 'Target'} Folder in Outlook`
      : arabic
        ? `فتح إيميل${senderQuery ? ` ${senderQuery}` : ''} في Outlook`
        : `Open${senderQuery ? ` ${senderQuery}` : ''} Email in Outlook`;

    const metaTags: string[] = ['strategy:outlook_com'];
    if (senderQuery) metaTags.push(`sender:${senderQuery}`);
    if (targetFolder) metaTags.push(`folder:${targetFolder}`);
    if (extractedCondition) metaTags.push(`condition:${extractedCondition}`);

    const newStep: ObservedStep = {
      id: newId,
      index: pos.index + 1,
      timestampMs: nextTimestampMs(),
      title,
      appName: 'Outlook Desktop',
      actionType: outlookIntent.wantsSend ? 'send_email' : isMove ? 'click' : 'read_data',
      visualObservation: `Outlook Desktop COM action${senderQuery ? ` for sender "${senderQuery}"` : ''}${
        targetFolder ? ` targeting folder "${targetFolder}"` : ''
      }.`,
      voiceIntent: clean.slice(0, 400),
      targetElement: targetFolder
        ? `Outlook Folder: ${targetFolder}`
        : senderQuery
          ? `Inbox — Email from ${senderQuery}`
          : 'Outlook Inbox',
      inputValues: metaTags,
      confidence: 0.92,
    };

    steps.splice(pos.index, 0, newStep);
    detectedApps = ensureDetectedApp(detectedApps, {
      name: 'Outlook Desktop',
      category: 'email',
      platform: 'desktop',
      suggestedCapability: 'desktop.action',
      automationStrategy: 'outlook_com',
    });

    const summary = arabic
      ? `تمت إضافة خطوة Outlook ("${title}") في الموضع ${pos.index + 1}.`
      : `Added Outlook Desktop step "${title}" at position ${pos.index + 1}.`;
    return finish(steps, summary, newId);
  }

  // 8. ADD CONDITION / DECISION BRANCH
  if (extractedCondition && steps.length > 0) {
    const explicitIdx = extractExplicitStepIndex(clean, steps.length);
    const updatedIdx = outlookUpdatedStepId
      ? steps.findIndex((s) => s.id === outlookUpdatedStepId)
      : -1;
    const targetIdx = explicitIdx ?? (updatedIdx >= 0 ? updatedIdx : undefined);

    if (targetIdx !== undefined) {
      const target = steps[targetIdx];
      target.voiceIntent = `${target.voiceIntent} | Condition: ${extractedCondition}`.trim();
      target.visualObservation = `${target.visualObservation} Runs only if ${extractedCondition}.`.trim();
      target.inputValues = upsertObservedMetaTag(
        target.inputValues,
        'condition:',
        extractedCondition
      );
      const summary = arabic
        ? `تمت إضافة الشرط (${extractedCondition}) على الخطوة ${targetIdx + 1} ("${target.title}").`
        : `Added condition "${extractedCondition}" to step ${targetIdx + 1} ("${target.title}").`;
      return finish(steps, summary, target.id);
    }

    const pos = resolveInsertionPosition(clean, steps);
    const newId = createId('stp');
    const title = arabic ? `شرط: ${extractedCondition}` : `Condition: ${extractedCondition}`;
    const newStep: ObservedStep = {
      id: newId,
      index: pos.index + 1,
      timestampMs: nextTimestampMs(),
      title,
      appName: 'Decision Branch',
      actionType: 'decision',
      visualObservation: `Evaluate condition: ${extractedCondition}.`,
      voiceIntent: clean.slice(0, 400),
      targetElement: extractedCondition,
      confidence: 0.9,
    };
    steps.splice(pos.index, 0, newStep);
    const summary = arabic
      ? `تمت إضافة خطوة شرطية ("${title}") في الموضع ${pos.index + 1}.`
      : `Added conditional decision step "${title}" at position ${pos.index + 1}.`;
    return finish(steps, summary, newId);
  }

  // 9. FALLBACK GENERIC OBSERVED STEP
  const pos = resolveInsertionPosition(clean, steps);
  const newId = createId('stp');
  const shortTitle = clean.length <= 72 ? clean : `${clean.slice(0, 68).trim()}…`;
  const newStep: ObservedStep = {
    id: newId,
    index: pos.index + 1,
    timestampMs: nextTimestampMs(),
    title: shortTitle,
    appName: 'Workflow Step',
    actionType: 'other',
    visualObservation: clean.slice(0, 400),
    voiceIntent: clean.slice(0, 400),
    confidence: 0.88,
  };
  steps.splice(pos.index, 0, newStep);
  const summary = arabic
    ? `تمت إضافة خطوة جديدة ("${shortTitle}") في الموضع ${pos.index + 1}.`
    : `Added workflow step "${shortTitle}" at position ${pos.index + 1}.`;
  return finish(steps, summary, newId);
}

// ==================== PUBLIC COPILOT SERVICES (CLOUD AI + LOCAL FALLBACK) ====================

export async function applyAgentCopilotEdit(
  agent: AgentSpec,
  instruction: string,
  connectors: EnterpriseConnector[],
  settings: InternalSettings
): Promise<AgentCopilotEditResult> {
  const validConnectorIds = new Set([
    ...connectors.map((c) => c.id),
    ...agent.blueprint.map((s) => s.connectorId).filter((id): id is string => Boolean(id)),
  ]);

  const connectorContext = connectors
    .filter((c) => c.enabled)
    .map((c) => ({
      id: c.id,
      name: c.name,
      capabilities: c.capabilities,
      endpointUrl: c.endpointUrl,
    }));

  const aiResult = await callStructuredAI({
    settings,
    schema: agentCopilotResponseSchema,
    maxTokens: 3000,
    systemPrompt: `You are Echoform Workflow Setup Copilot. You edit an existing agent's blueprint steps accurately according to the user's Arabic, English, or mixed instruction.
Rules:
1. Return ONLY valid JSON matching: { "summary": string, "blueprint": AgentBlueprintStep[], "changedStepId"?: string }.
2. Preserve existing step IDs and unchanged steps faithfully. Never leave "blueprint" empty (at least 1 step).
3. Valid "capability" values: ${AGENT_CAPABILITY_VALUES.join(', ')}.
4. Valid "onError" values: retry, ask_human, skip, abort. "maxRetries" must be an integer 0..5.
5. For Classic Outlook Desktop actions, use capability "desktop.action" with actionParams.automationStrategy = "outlook_com", actionParams.appName = "Outlook Desktop", and appropriate outlookAction ("open_email" | "read_email" | "move_email"), senderQuery, sourceFolder, targetFolder, createFolderIfMissing.
6. Only assign "connectorId" from the provided enabled connectors when the instruction explicitly references that connector or API domain. Never invent connector IDs or fake demo banking data.
7. For Four-Eyes approval gates, set requiresHumanApproval = true and provide a clear approvalPrompt.
8. Write "summary" in the same language as the user's instruction.`,
    userPrompt: JSON.stringify({
      agent: {
        id: agent.id,
        name: agent.name,
        description: agent.description,
        targetPlatform: agent.targetPlatform,
      },
      currentBlueprint: agent.blueprint,
      availableConnectors: connectorContext,
      instruction,
    }),
  });

  if (aiResult?.data && aiResult.data.blueprint.length > 0) {
    const normalized = normalizeBlueprintSteps(aiResult.data.blueprint, validConnectorIds);
    const tools = syncAgentToolsWithBlueprint(agent.tools, normalized, connectors);
    const changedStepId =
      aiResult.data.changedStepId && normalized.some((s) => s.id === aiResult.data.changedStepId)
        ? aiResult.data.changedStepId
        : undefined;
    return {
      summary: aiResult.data.summary,
      blueprint: normalized,
      ...(tools ? { tools } : {}),
      ...(changedStepId ? { changedStepId } : {}),
    };
  }

  return applyAgentCopilotEditLocal(agent, instruction, connectors);
}

export async function applySessionCopilotEdit(
  session: RecordingSession,
  analysis: WorkflowAnalysis,
  instruction: string,
  settings: InternalSettings
): Promise<SessionCopilotEditResult> {
  const aiResult = await callStructuredAI({
    settings,
    schema: sessionCopilotResponseSchema,
    maxTokens: 3000,
    systemPrompt: `You are Echoform Workflow Setup Copilot for captured recording sessions. You edit an analyzed workflow's ObservedStep list according to the user's Arabic, English, or mixed instruction.
Rules:
1. Return ONLY valid JSON matching: { "summary": string, "steps": ObservedStep[], "changedStepId"?: string }.
2. Preserve existing step IDs and unchanged steps faithfully. Never leave "steps" empty (at least 1 step).
3. Valid "actionType" values: ${STEP_ACTION_TYPE_VALUES.join(', ')}.
4. When adding or converting a step to a REST API / webhook call, set actionType = "api_call".
5. When adding an approval gate or conditional check, set actionType = "decision".
6. Never invent fake demo banking data. Write "summary" in the same language as the user's instruction.`,
    userPrompt: JSON.stringify({
      session: {
        id: session.id,
        title: session.title,
        platform: session.platform,
      },
      currentSteps: analysis.steps,
      instruction,
    }),
  });

  if (aiResult?.data && aiResult.data.steps.length > 0) {
    const normalized = normalizeObservedSteps(aiResult.data.steps);
    let detectedApps = analysis.detectedApps;
    if (normalized.some((s) => s.actionType === 'api_call')) {
      detectedApps = ensureDetectedApp(detectedApps, {
        name: 'REST API',
        category: 'api',
        platform: 'web',
        suggestedCapability: 'http.request',
        automationStrategy: 'api_connector',
      });
    }
    const changedStepId =
      aiResult.data.changedStepId && normalized.some((s) => s.id === aiResult.data.changedStepId)
        ? aiResult.data.changedStepId
        : undefined;
    return {
      summary: aiResult.data.summary,
      steps: normalized,
      detectedApps,
      ...(changedStepId ? { changedStepId } : {}),
    };
  }

  return applySessionCopilotEditLocal(session, analysis, instruction);
}
