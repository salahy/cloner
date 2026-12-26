import { z } from 'zod';
import type {
  AIProviderId,
  AgentCapability,
  AmbiguityCategory,
  AmbiguityItem,
  AppCategory,
  DetectedApp,
  DetectedVariable,
  MediaAsset,
  ObservedStep,
  PlatformType,
  RecordingSession,
  StepActionType,
  StepMarker,
  TranscriptSegment,
  WorkflowAnalysis,
} from '@cloner/shared';
import { createId, type InternalSettings } from '../db/database.js';
import {
  callStructuredAI,
  getEffectiveProvider,
  readAudioAssetForProvider,
  readImageAssetForProvider,
  type MultimodalImageInput,
} from './aiProviders.js';

interface AppMatcher {
  name: string;
  patterns: RegExp[];
  category: AppCategory;
  platform: PlatformType;
  suggestedCapability: AgentCapability;
  automationStrategy: NonNullable<DetectedApp['automationStrategy']>;
}

const APP_CATALOG: AppMatcher[] = [
  {
    name: 'Outlook Desktop',
    patterns: [/\boutlook\b/i, /\bmicrosoft mail\b/i, /\bexchange inbox\b/i],
    category: 'email',
    platform: 'desktop',
    suggestedCapability: 'email.read',
    automationStrategy: 'windows_uia',
  },
  {
    name: 'Gmail',
    patterns: [/\bgmail\b/i, /\bgoogle mail\b/i],
    category: 'email',
    platform: 'web',
    suggestedCapability: 'email.read',
    automationStrategy: 'playwright_web',
  },
  {
    name: 'Email Client',
    patterns: [/\bemail\b/i, /\binbox\b/i, /\bmail client\b/i, /\bwebmail\b/i],
    category: 'email',
    platform: 'cross-platform',
    suggestedCapability: 'email.read',
    automationStrategy: 'api_connector',
  },
  {
    name: 'CoreBank Desktop',
    patterns: [
      /\bcore\s?bank(?:ing)?\b/i,
      /\btemenos\b/i,
      /\bfinacle\b/i,
      /\bflexcube\b/i,
      /\bnostro\s+ledger\b/i,
      /\bcore ledger\b/i,
      /\bmainframe\b/i,
    ],
    category: 'desktop_app',
    platform: 'desktop',
    suggestedCapability: 'desktop.action',
    automationStrategy: 'windows_uia',
  },
  {
    name: 'SAP / NetSuite ERP',
    patterns: [/\bsap\b/i, /\bnetsuite\b/i, /\boracle erp\b/i, /\berp\b/i, /\bworkday\b/i],
    category: 'desktop_app',
    platform: 'desktop',
    suggestedCapability: 'desktop.action',
    automationStrategy: 'windows_uia',
  },
  {
    name: 'Microsoft Excel',
    patterns: [
      /\bexcel\b/i,
      /\b\.xls[xmb]?\b/i,
      /\bworkbook\b/i,
      /\breconciliation sheet\b/i,
      /\bpolicy ledger\b/i,
    ],
    category: 'spreadsheet',
    platform: 'desktop',
    suggestedCapability: 'spreadsheet.ops',
    automationStrategy: 'excel_com_graph',
  },
  {
    name: 'Google Sheets',
    patterns: [/\bgoogle sheets?\b/i, /\bairtable\b/i],
    category: 'spreadsheet',
    platform: 'web',
    suggestedCapability: 'spreadsheet.ops',
    automationStrategy: 'excel_com_graph',
  },
  {
    name: 'Spreadsheet / CSV',
    patterns: [/\bspreadsheet\b/i, /\b\.csv\b/i, /\bcsv file\b/i],
    category: 'spreadsheet',
    platform: 'desktop',
    suggestedCapability: 'spreadsheet.ops',
    automationStrategy: 'excel_com_graph',
  },
  {
    name: 'Compliance & Sanctions Portal',
    patterns: [
      /\bcompliance\s*(?:web\s*)?portal\b/i,
      /\bsanctions?\s*(?:screening\s*)?portal\b/i,
      /\baml\s*portal\b/i,
      /\bkyc\s*portal\b/i,
      /\bofac\b/i,
      /\bswift\s*(?:portal|alliance|terminal)\b/i,
    ],
    category: 'browser',
    platform: 'web',
    suggestedCapability: 'browser.automate',
    automationStrategy: 'playwright_web',
  },
  {
    name: 'Mobile Approval App',
    patterns: [
      /\bmobile\s+(?:expense|approval|banking|2fa|auth(?:enticator)?)\s*app\b/i,
      /\b2fa\s*app\b/i,
      /\bauthenticator\b/i,
      /\bios\s+app\b/i,
      /\bandroid\s+app\b/i,
      /\bmobile\s+app\b/i,
      /\bphone\s+app\b/i,
    ],
    category: 'mobile_app',
    platform: 'mobile',
    suggestedCapability: 'mobile.action',
    automationStrategy: 'vision_rpa',
  },
  {
    name: 'Salesforce / CRM',
    patterns: [/\bsalesforce\b/i, /\bhubspot\b/i, /\bcrm\b/i, /\bzendesk\b/i],
    category: 'crm',
    platform: 'web',
    suggestedCapability: 'http.request',
    automationStrategy: 'api_connector',
  },
  {
    name: 'Jira / Ticketing',
    patterns: [/\bjira\b/i, /\bservicenow\b/i, /\blinear\b/i, /\bticket(?:ing)?\s+system\b/i],
    category: 'crm',
    platform: 'web',
    suggestedCapability: 'http.request',
    automationStrategy: 'api_connector',
  },
  {
    name: 'Slack / Microsoft Teams',
    patterns: [/\bslack\b/i, /\bmicrosoft teams\b/i, /\bteams\s+channel\b/i, /\bwhatsapp\b/i],
    category: 'chat',
    platform: 'cross-platform',
    suggestedCapability: 'notify.user',
    automationStrategy: 'api_connector',
  },
  {
    name: 'Windows File Explorer / Finder',
    patterns: [
      /\b(?:windows\s+)?file\s+explorer\b/i,
      /\bwindows\s+explorer\b/i,
      /\bexplorer\.exe\b/i,
      /\bfinder\b/i,
      /\bfile\s+vault\b/i,
    ],
    category: 'files',
    platform: 'desktop',
    suggestedCapability: 'fs.read_write',
    automationStrategy: 'windows_uia',
  },
  {
    name: 'Terminal / PowerShell / CLI',
    patterns: [
      /\bpowershell\b/i,
      /\bcommand\s+prompt\b/i,
      /\bcmd\.exe\b/i,
      /\bwindows\s+terminal\b/i,
      /\bbash\s+terminal\b/i,
      /\bcli\s+tool\b/i,
    ],
    category: 'desktop_app',
    platform: 'desktop',
    suggestedCapability: 'desktop.action',
    automationStrategy: 'windows_uia',
  },
  {
    name: 'Citrix / Remote Desktop (VDI)',
    patterns: [
      /\bcitrix\b/i,
      /\bremote\s+desktop\b/i,
      /\brdp\b/i,
      /\bvdi\b/i,
      /\bvmware\s+horizon\b/i,
    ],
    category: 'desktop_app',
    platform: 'desktop',
    suggestedCapability: 'desktop.action',
    automationStrategy: 'vision_rpa',
  },
  {
    name: 'Adobe Acrobat / PDF Viewer',
    patterns: [
      /\badobe\s+acrobat\b/i,
      /\bacrobat\s+reader\b/i,
      /\bpdf\s+viewer\b/i,
      /\bfoxit\b/i,
      /\bpdf\s+reader\b/i,
    ],
    category: 'files',
    platform: 'desktop',
    suggestedCapability: 'fs.read_write',
    automationStrategy: 'windows_uia',
  },
  {
    name: 'QuickBooks / Tally / Desktop Accounting',
    patterns: [
      /\bquickbooks\b/i,
      /\btally\b/i,
      /\bsage\s+50\b/i,
      /\bdesktop\s+accounting\b/i,
    ],
    category: 'desktop_app',
    platform: 'desktop',
    suggestedCapability: 'desktop.action',
    automationStrategy: 'windows_uia',
  },
  {
    name: 'AutoCAD / Engineering Desktop',
    patterns: [
      /\bautocad\b/i,
      /\bsolidworks\b/i,
      /\bmatlab\b/i,
      /\bengineering\s+desktop\b/i,
    ],
    category: 'desktop_app',
    platform: 'desktop',
    suggestedCapability: 'desktop.action',
    automationStrategy: 'windows_uia',
  },
  {
    name: 'PDF / Document Vault',
    patterns: [
      /\bpdf\s*(?:document\s*)?vault\b/i,
      /\bsharepoint\b/i,
      /\bgoogle drive\b/i,
      /\bdocument\s+folder\b/i,
      /\b\.pdf\b/i,
    ],
    category: 'files',
    platform: 'desktop',
    suggestedCapability: 'fs.read_write',
    automationStrategy: 'windows_uia',
  },
  {
    name: 'Web Portal / Browser',
    patterns: [
      /\bweb\s*portal\b/i,
      /\badmin\s*dashboard\b/i,
      /\bchrome\b/i,
      /\bedge\b/i,
      /\bbrowser\b/i,
      /\bhttps?:\/\//i,
    ],
    category: 'browser',
    platform: 'web',
    suggestedCapability: 'browser.automate',
    automationStrategy: 'playwright_web',
  },
  {
    name: 'REST API / Webhook',
    patterns: [/\brest\s+api\b/i, /\bwebhook\b/i, /\bendpoint\b/i, /\bjson\s+api\b/i],
    category: 'api',
    platform: 'web',
    suggestedCapability: 'http.request',
    automationStrategy: 'api_connector',
  },
];

const GENERIC_MARKER_LABELS = new Set([
  'full desktop',
  'full desktop (all apps)',
  'app',
  'active workspace',
  'screen',
  'workspace',
  'desktop',
  'screen capture',
  'screen recording',
  'keyframe',
  'browser',
]);

const SKIPPED_STANDARD_EXES = new Set([
  'excel.exe',
  'outlook.exe',
  'chrome.exe',
  'msedge.exe',
  'explorer.exe',
  'firefox.exe',
  'cmd.exe',
  'powershell.exe',
]);

const SKIPPED_NL_APP_FIRST_WORDS = new Set([
  'The',
  'This',
  'Next',
  'First',
  'New',
  'Desktop',
  'Mobile',
  'Web',
  'Local',
  'Email',
  'Excel',
  'Browser',
  'Our',
  'My',
  'An',
  'Some',
]);

const MEDIA_EXT_RX = /\.(?:mp4|webm|mov|png|jpe?g|svg)$/i;
const CUSTOM_EXE_RX = /\b([A-Za-z][A-Za-z0-9_-]{2,40}\.(?:exe|app|msi))\b/gi;
const WORKBOOK_FILE_RX = /\b([A-Za-z0-9_-]{2,50}\.(?:xlsx|xlsm|xlsb|xls|csv))\b/gi;
const NL_CUSTOM_APP_RX =
  /(?:open|launch|switch(?:\s+over)?\s+to|go\s+into|in\s+our\s+(?:custom|internal|in-house|legacy))\s+(?:our\s+)?(?:custom\s+|internal\s+|in-house\s+)?([A-Z][A-Za-z0-9._-]*(?:\s+[A-Z0-9][A-Za-z0-9._-]*){0,2})\s+(?:desktop\s+app|app|application|client|software|program|tool|terminal|utility)\b/g;

function normalizeAppDedupeKey(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/\.(?:exe|app|msi)$/i, '')
    .replace(/\s+(?:desktop\s+)?(?:app|application|client|software|program|tool|terminal|utility)$/i, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function isGenericOrMediaLabel(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length < 2) return true;
  if (GENERIC_MARKER_LABELS.has(trimmed.toLowerCase())) return true;
  if (MEDIA_EXT_RX.test(trimmed)) return true;
  return false;
}

function matchesAnyCatalogApp(raw: string, catalogApps: DetectedApp[]): boolean {
  const lower = raw.toLowerCase().trim();
  const key = normalizeAppDedupeKey(raw);
  if (APP_CATALOG.some((m) => m.patterns.some((rx) => rx.test(raw)))) {
    return true;
  }
  return catalogApps.some((a) => {
    const aLower = a.name.toLowerCase();
    return aLower === lower || normalizeAppDedupeKey(a.name) === key;
  });
}

export function discoverCustomApps(
  session: RecordingSession,
  catalogApps: DetectedApp[]
): DetectedApp[] {
  const discovered: DetectedApp[] = [];
  const seenKeys = new Set<string>(
    catalogApps
      .filter((a) => !['Desktop Application', 'Web Application', 'Mobile Application'].includes(a.name))
      .map((a) => normalizeAppDedupeKey(a.name))
  );

  const registerCustomApp = (rawName: string, executableHint?: string) => {
    const clean = rawName.trim().replace(/[.,;:]+$/, '');
    if (isGenericOrMediaLabel(clean)) return;
    if (matchesAnyCatalogApp(clean, catalogApps)) return;

    const exeMatch = executableHint ?? clean.match(/\b([A-Za-z][A-Za-z0-9_-]{2,40}\.(?:exe|app|msi))\b/i)?.[1];
    if (exeMatch && SKIPPED_STANDARD_EXES.has(exeMatch.toLowerCase())) return;

    const key = normalizeAppDedupeKey(exeMatch ?? clean);
    if (!key) return;
    if (seenKeys.has(key)) {
      if (exeMatch) {
        const existing = discovered.find(
          (d) => normalizeAppDedupeKey(d.executableHint ?? d.name) === key
        );
        if (existing && !existing.executableHint) {
          existing.executableHint = exeMatch;
        }
      }
      return;
    }

    seenKeys.add(key);
    discovered.push({
      name: clean,
      category: 'desktop_app',
      platform: 'desktop',
      suggestedCapability: 'desktop.action',
      isCustomApp: true,
      executableHint: exeMatch,
      automationStrategy: 'windows_uia',
    });
  };

  // 1. Inspect structured markers (appContext, processName, windowTitle)
  for (const marker of session.markers) {
    if (marker.appContext && !isGenericOrMediaLabel(marker.appContext)) {
      const exeFromProc =
        marker.processName && /\.(?:exe|app|msi)$/i.test(marker.processName)
          ? marker.processName.trim()
          : undefined;
      registerCustomApp(marker.appContext, exeFromProc);
    } else if (marker.processName && !isGenericOrMediaLabel(marker.processName)) {
      registerCustomApp(marker.processName, marker.processName.trim());
    }

    if (marker.windowTitle) {
      const wtMatches = marker.windowTitle.match(CUSTOM_EXE_RX) ?? [];
      for (const exe of wtMatches) {
        if (!SKIPPED_STANDARD_EXES.has(exe.toLowerCase())) {
          registerCustomApp(exe, exe);
        }
      }
    }
  }

  const allText = [
    session.title,
    session.description,
    ...session.media.map((m) => m.label ?? ''),
    ...session.markers.map(
      (m) => `${m.label} ${m.note ?? ''} ${m.appContext ?? ''} ${m.windowTitle ?? ''} ${m.processName ?? ''}`
    ),
    ...session.transcript.map((t) => t.text),
  ].join('\n');

  // 2. Scan text for custom executables (*.exe, *.app, *.msi)
  for (const match of allText.matchAll(CUSTOM_EXE_RX)) {
    const exe = match[1];
    if (exe && !SKIPPED_STANDARD_EXES.has(exe.toLowerCase())) {
      registerCustomApp(exe, exe);
    }
  }

  // 3. Scan text for Excel/CSV workbooks -> ensure Microsoft Excel is included
  if (WORKBOOK_FILE_RX.test(allText)) {
    WORKBOOK_FILE_RX.lastIndex = 0;
    const hasExcel =
      catalogApps.some((a) => a.name === 'Microsoft Excel') ||
      discovered.some((a) => a.name === 'Microsoft Excel');
    if (!hasExcel) {
      discovered.unshift({
        name: 'Microsoft Excel',
        category: 'spreadsheet',
        platform: 'desktop',
        suggestedCapability: 'spreadsheet.ops',
        automationStrategy: 'excel_com_graph',
      });
    }
  }
  WORKBOOK_FILE_RX.lastIndex = 0;

  // 4. Scan transcript / description / title for natural-language custom app mentions
  const speechAndMeta = [
    session.title,
    session.description,
    ...session.transcript.map((t) => t.text),
  ].join('\n');
  for (const match of speechAndMeta.matchAll(NL_CUSTOM_APP_RX)) {
    const rawCandidate = match[1]?.trim();
    if (!rawCandidate) continue;
    const firstWord = rawCandidate.split(/\s+/)[0] ?? '';
    if (SKIPPED_NL_APP_FIRST_WORDS.has(firstWord)) continue;
    if (rawCandidate.length < 3 || rawCandidate.length > 60) continue;

    // Preserve descriptive suffix when the phrase uses "Desktop Client", "Client", etc.
    const fullPhrase = match[0];
    const suffixMatch = fullPhrase.match(/\b(Desktop\s+App|Client|Terminal|Utility)$/i);
    const displayName =
      suffixMatch && !rawCandidate.toLowerCase().includes(suffixMatch[1].toLowerCase())
        ? `${rawCandidate} ${suffixMatch[1]}`
        : rawCandidate;
    registerCustomApp(displayName);
  }

  return discovered;
}

function detectAppsFromText(
  text: string,
  fallbackPlatform: PlatformType,
  session?: RecordingSession
): DetectedApp[] {
  const found: DetectedApp[] = [];
  const seenNames = new Set<string>();

  for (const matcher of APP_CATALOG) {
    if (matcher.patterns.some((rx) => rx.test(text))) {
      // Avoid adding generic "Email Client" when Outlook or Gmail already matched
      if (
        matcher.name === 'Email Client' &&
        (seenNames.has('Outlook Desktop') || seenNames.has('Gmail'))
      ) {
        continue;
      }
      // Avoid adding generic "Spreadsheet / CSV" when Excel or Google Sheets already matched
      if (
        matcher.name === 'Spreadsheet / CSV' &&
        (seenNames.has('Microsoft Excel') || seenNames.has('Google Sheets'))
      ) {
        continue;
      }
      // Avoid generic "Web Portal / Browser" if a specific portal already matched
      if (
        matcher.name === 'Web Portal / Browser' &&
        (seenNames.has('Compliance & Sanctions Portal') || seenNames.has('Salesforce / CRM'))
      ) {
        continue;
      }
      // Avoid generic "PDF / Document Vault" when Adobe Acrobat or File Explorer already matched
      if (
        matcher.name === 'PDF / Document Vault' &&
        (seenNames.has('Adobe Acrobat / PDF Viewer') ||
          seenNames.has('Windows File Explorer / Finder')) &&
        !/\b(pdf\s*vault|sharepoint|google drive)\b/i.test(text)
      ) {
        continue;
      }

      seenNames.add(matcher.name);
      found.push({
        name: matcher.name,
        category: matcher.category,
        platform: matcher.platform,
        suggestedCapability: matcher.suggestedCapability,
        automationStrategy: matcher.automationStrategy,
      });
    }
  }

  // Merge open-world discovered custom apps when session metadata/markers are available
  if (session) {
    const customApps = discoverCustomApps(session, found);
    for (const custom of customApps) {
      if (!found.some((f) => f.name.toLowerCase() === custom.name.toLowerCase())) {
        found.push(custom);
      }
    }
  }

  if (found.length === 0) {
    const defaultCap: AgentCapability =
      fallbackPlatform === 'mobile'
        ? 'mobile.action'
        : fallbackPlatform === 'web'
          ? 'browser.automate'
          : 'desktop.action';
    found.push({
      name:
        fallbackPlatform === 'mobile'
          ? 'Mobile Application'
          : fallbackPlatform === 'web'
            ? 'Web Application'
            : 'Desktop Application',
      category:
        fallbackPlatform === 'mobile'
          ? 'mobile_app'
          : fallbackPlatform === 'web'
            ? 'browser'
            : 'desktop_app',
      platform: fallbackPlatform,
      suggestedCapability: defaultCap,
      automationStrategy:
        fallbackPlatform === 'mobile'
          ? 'vision_rpa'
          : fallbackPlatform === 'web'
            ? 'playwright_web'
            : 'windows_uia',
    });
  }

  return found;
}

function detectSingleAppName(text: string, knownApps: DetectedApp[], previousApp: string): string {
  const lower = text.toLowerCase();

  // Check discovered custom apps first so proprietary .exe / desktop names match accurately
  for (const app of knownApps) {
    if (!app.isCustomApp) continue;
    const baseName = app.name.replace(/\.(?:exe|app|msi)$/i, '').toLowerCase();
    const exeLower = app.executableHint?.toLowerCase();
    if (
      lower.includes(app.name.toLowerCase()) ||
      (exeLower && lower.includes(exeLower)) ||
      (baseName.length >= 4 && lower.includes(baseName))
    ) {
      return app.name;
    }
  }

  for (const matcher of APP_CATALOG) {
    if (matcher.patterns.some((rx) => rx.test(text))) {
      if (
        matcher.name === 'Email Client' &&
        knownApps.some((a) => a.name === 'Outlook Desktop' || a.name === 'Gmail')
      ) {
        return knownApps.find((a) => a.category === 'email')!.name;
      }
      if (
        matcher.name === 'Spreadsheet / CSV' &&
        knownApps.some((a) => a.category === 'spreadsheet')
      ) {
        return knownApps.find((a) => a.category === 'spreadsheet')!.name;
      }
      return matcher.name;
    }
  }
  return previousApp || knownApps[0]?.name || 'Active Workspace';
}

function classifyActionType(text: string, appName: string): StepActionType {
  const lower = text.toLowerCase();
  const appLower = appName.toLowerCase();

  const isEmailApp = /\b(outlook|gmail|email|mail)\b/.test(appLower);
  const isWebPortalApp = /\b(portal|compliance|sanction|crm|salesforce|jira)\b/.test(appLower);
  const hasExplicitSendVerb =
    /\b(send|draft|compose|reply|forward|dispatch|prepare\s+(?:a\s+|an\s+)?(?:formal\s+|dual-control\s+)?(?:escalation\s+)?email|write\s+(?:a\s+|an\s+)?email|escalat\w*\s+(?:via\s+)?email|notify\s+via\s+email)\b/.test(
      lower
    );

  if (
    hasExplicitSendVerb &&
    !isWebPortalApp &&
    (isEmailApp || /\b(email|outlook|gmail|recipient|subject|escalation\s+email|reply|follow-?up)\b/i.test(text))
  ) {
    return 'send_email';
  }
  if (
    /\b(if|when|threshold|discrepancy|mismatch|exceed|over\s+\$|above\s+\$|compare|reconcil|check\s+whether|verify\s+if|screen|flag|sanction|decide|policy|rule|escalat|reject|approve)\b/.test(
      lower
    )
  ) {
    return 'decision';
  }
  if (/\b(copy|paste|transfer\s+fields|move\s+data|cross-?reference)\b/.test(lower)) {
    return 'copy_paste';
  }
  if (/\b(upload|download|export|attach|import|save\s+file|extract\s+pdf)\b/.test(lower)) {
    return 'upload_download';
  }
  if (/\b(api|webhook|post\s+to|http|endpoint|sync\s+record|trigger\s+job)\b/.test(lower)) {
    return 'api_call';
  }
  if (
    /\b(read|lookup|look\s+up|inspect|review|pull|fetch|scan|check\s+the|view|extract|locate|find|filter)\b/.test(
      lower
    )
  ) {
    return 'read_data';
  }
  if (/\b(open|launch|switch\s+to|start\s+up|log\s+into|sign\s+in)\b/.test(lower)) {
    return 'open_app';
  }
  if (/\b(navigate|go\s+to|visit|browse|load\s+url|portal)\b/.test(lower)) {
    return 'navigate';
  }
  if (/\b(type|enter|fill|write|input|log\s+case|create\s+ticket|record)\b/.test(lower)) {
    return 'type';
  }
  if (/\b(click|tap|press|select|submit|confirm|toggle)\b/.test(lower)) {
    return 'click';
  }
  return 'other';
}

function inferTargetElement(text: string, actionType: StepActionType, appName: string): string {
  const quoted = text.match(/["']([^"']{2,50})["']/);
  if (quoted?.[1]) return quoted[1];

  const lower = text.toLowerCase();
  if (actionType === 'send_email') return `${appName} — Compose / Escalation Draft`;
  if (lower.includes('reconcil')) return 'Reconciliation Ledger & Variance Column';
  if (lower.includes('ticket') || lower.includes('case')) return 'Exception Ticket Form';
  if (lower.includes('sanction') || lower.includes('kyc')) return 'Entity Screening Search Bar';
  if (lower.includes('receipt') || lower.includes('expense')) return 'Expense Approval Queue';
  if (lower.includes('ledger') || lower.includes('nostro')) return 'Ledger Lookup Query Panel';
  if (lower.includes('inbox') || lower.includes('alert')) return 'Unread Alerts Inbox List';
  if (lower.includes('pdf') || lower.includes('document')) return 'Document Attachment Viewer';
  if (actionType === 'decision') return 'Threshold & Policy Verification Panel';
  return `${appName} Main Workspace`;
}

function extractInlineValues(text: string): string[] {
  const values = new Set<string>();

  const amounts = text.match(/[$€£]\s?\d[\d,]*(?:\.\d{1,2})?/g);
  if (amounts) amounts.forEach((a) => values.add(a.trim()));

  const emails = text.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g);
  if (emails) emails.forEach((e) => values.add(e));

  const refs = text.match(/#[A-Z0-9-]{3,20}|\b(?:WR|EXC|KYC|EXP|INV|TXN|FAC|BATCH)-[A-Z0-9-]{2,16}\b/g);
  if (refs) refs.forEach((r) => values.add(r));

  const files = text.match(/\b[\w.-]+\.(?:xlsx|xlsm|xlsb|xls|csv|pdf|docx?|json)\b/gi);
  if (files) files.forEach((f) => values.add(f));

  const urls = text.match(/https?:\/\/[^\s,)]+/gi);
  if (urls) urls.forEach((u) => values.add(u));

  return Array.from(values).slice(0, 6);
}

function summarizeStepTitle(raw: string, appName: string, actionType: StepActionType, idx: number): string {
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (cleaned.length >= 6 && cleaned.length <= 72 && !cleaned.includes('. ')) {
    return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
  }

  // Extract first clause up to 64 chars
  const firstClause = cleaned.split(/[.!?;]/)[0]?.trim() ?? '';
  if (firstClause.length >= 8 && firstClause.length <= 68) {
    return firstClause.charAt(0).toUpperCase() + firstClause.slice(1);
  }

  const verbMap: Record<StepActionType, string> = {
    open_app: `Open ${appName}`,
    navigate: `Navigate in ${appName}`,
    click: `Trigger Action in ${appName}`,
    type: `Enter Details in ${appName}`,
    read_data: `Inspect Records in ${appName}`,
    send_email: `Draft & Send Email via ${appName}`,
    decision: `Evaluate Rules & Thresholds (${appName})`,
    copy_paste: `Cross-Reference Data into ${appName}`,
    upload_download: `Process Files in ${appName}`,
    api_call: `Sync Record via ${appName}`,
    other: `Step ${idx + 1} in ${appName}`,
  };
  return verbMap[actionType];
}

function findClosestKeyframeUrl(
  timestampMs: number,
  keyframes: MediaAsset[],
  stepIndex: number,
  totalSteps: number
): string | undefined {
  if (keyframes.length === 0) return undefined;

  let best: MediaAsset | undefined;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const kf of keyframes) {
    if (kf.timestampMs !== undefined) {
      const dist = Math.abs(kf.timestampMs - timestampMs);
      if (dist < bestDist) {
        bestDist = dist;
        best = kf;
      }
    }
  }
  if (best && bestDist <= 30_000) {
    return best.url;
  }

  // Proportional fallback across captured keyframes
  const ratio = totalSteps > 1 ? stepIndex / (totalSteps - 1) : 0;
  const idx = Math.min(keyframes.length - 1, Math.round(ratio * (keyframes.length - 1)));
  return keyframes[idx]?.url;
}

function extractVariablesFromSession(
  session: RecordingSession,
  steps: ObservedStep[],
  detectedApps: DetectedApp[]
): DetectedVariable[] {
  const fullText = [
    session.title,
    session.description,
    ...session.transcript.map((t) => t.text),
    ...session.markers.map((m) => `${m.label} ${m.note ?? ''} ${m.appContext ?? ''}`),
  ].join('\n');

  const vars: DetectedVariable[] = [];
  const seen = new Set<string>();

  const addVar = (v: DetectedVariable) => {
    if (seen.has(v.name)) return;
    seen.add(v.name);
    vars.push(v);
  };

  // 1. Emails found in narration/markers
  const emails = Array.from(
    new Set(fullText.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) ?? [])
  );
  if (emails.length > 0) {
    addVar({
      name: 'recipient_email',
      label: 'Recipient / Escalation Email',
      type: 'email',
      description: 'Target recipient email address observed during the workflow.',
      exampleValue: emails[0],
      required: true,
      source: 'voice',
    });
    if (emails.length > 1) {
      addVar({
        name: 'cc_recipients',
        label: 'CC / Secondary Recipients',
        type: 'list',
        description: 'Additional distribution emails mentioned for visibility or dual control.',
        exampleValue: emails.slice(1).join(', '),
        required: false,
        source: 'voice',
      });
    }
  } else if (steps.some((s) => s.actionType === 'send_email')) {
    addVar({
      name: 'recipient_email',
      label: 'Recipient / Escalation Email',
      type: 'email',
      description: 'Email address that receives notifications or escalation drafts.',
      exampleValue: 'ops-review@company.com',
      required: true,
      source: 'inferred',
    });
  }

  // 2. Monetary amounts / thresholds
  const currencyMatches = Array.from(
    new Set(fullText.match(/[$€£]\s?\d[\d,]*(?:\.\d{1,2})?/g) ?? [])
  );
  if (currencyMatches.length > 0) {
    const parsedNums = currencyMatches
      .map((raw) => ({ raw, num: Number(raw.replace(/[^0-9.]/g, '')) }))
      .filter((x) => !Number.isNaN(x.num))
      .sort((a, b) => b.num - a.num);

    if (parsedNums[0]) {
      addVar({
        name: 'transaction_amount',
        label: 'Transaction / Variance Amount (USD)',
        type: 'number',
        description: 'Primary monetary amount or discrepancy evaluated by the workflow.',
        exampleValue: String(parsedNums[0].num),
        required: true,
        source: 'visual',
      });
    }
    if (parsedNums.length > 1 && parsedNums[parsedNums.length - 1]) {
      addVar({
        name: 'escalation_threshold',
        label: 'Escalation Threshold Amount',
        type: 'number',
        description: 'Policy threshold above which human dual-control or compliance escalation triggers.',
        exampleValue: String(parsedNums[parsedNums.length - 1].num),
        required: true,
        source: 'voice',
      });
    }
  }

  // 3. Reference / Transaction / Case IDs
  const refMatches = Array.from(
    new Set(
      fullText.match(/\b(?:WR|EXC|KYC|EXP|INV|TXN|FAC|CASE|BATCH)-[A-Z0-9-]{2,16}\b/gi) ?? []
    )
  );
  if (refMatches.length > 0) {
    addVar({
      name: 'reference_id',
      label: 'Reference / Case ID',
      type: 'string',
      description: 'Primary transaction, ticket, or batch identifier tracked across applications.',
      exampleValue: refMatches[0],
      required: true,
      source: 'visual',
    });
  }

  // 4. Excel / CSV Workbooks & Documents
  const workbookMatches = Array.from(
    new Set(fullText.match(/\b([A-Za-z0-9_-]{2,50}\.(?:xlsx|xlsm|xlsb|xls|csv))\b/gi) ?? [])
  );
  if (workbookMatches.length > 0) {
    addVar({
      name: 'source_workbook',
      label: 'Excel / CSV Source Workbook',
      type: 'file',
      description: 'Excel or CSV workbook referenced during modeling, formulas, or reconciliation.',
      exampleValue: workbookMatches[0],
      required: true,
      source: 'visual',
    });
  }

  const fileMatches = Array.from(
    new Set(fullText.match(/\b[\w.-]+\.(?:xlsx|xlsm|xlsb|xls|csv|pdf)\b/gi) ?? [])
  );
  if (fileMatches.length > 0) {
    addVar({
      name: 'source_file',
      label: 'Workbook / Document File',
      type: 'file',
      description: 'File path or filename processed during reconciliation or document intake.',
      exampleValue: fileMatches[0],
      required: true,
      source: 'visual',
    });
  } else if (detectedApps.some((a) => a.category === 'spreadsheet' || a.category === 'files')) {
    addVar({
      name: 'source_file',
      label: 'Source Workbook / Document',
      type: 'file',
      description: 'Spreadsheet or document file used in this workflow.',
      exampleValue: 'daily_operations_sheet.xlsx',
      required: false,
      source: 'inferred',
    });
  }

  // 5. URLs
  const urlMatches = Array.from(new Set(fullText.match(/https?:\/\/[^\s,)]+/gi) ?? []));
  if (urlMatches.length > 0) {
    addVar({
      name: 'portal_url',
      label: 'Target Portal URL',
      type: 'url',
      description: 'Web portal or API endpoint accessed during execution.',
      exampleValue: urlMatches[0],
      required: true,
      source: 'visual',
    });
  }

  // 6. Account / Client / Counterparty context
  if (/\b(client|customer|counterparty|beneficiary|vendor|employee)\b/i.test(fullText)) {
    addVar({
      name: 'counterparty_name',
      label: 'Client / Counterparty Name',
      type: 'string',
      description: 'Name of the client, vendor, or counterparty associated with the record.',
      exampleValue: 'Meridian Global Holdings Ltd.',
      required: true,
      source: 'voice',
    });
  }

  // 7. Ensure at least 2 practical inputs exist for any custom recording
  if (vars.length < 2) {
    addVar({
      name: 'item_identifier',
      label: 'Record / Request Identifier',
      type: 'string',
      description: 'Unique identifier for the item or request being processed.',
      exampleValue: 'REQ-2026-001',
      required: true,
      source: 'inferred',
    });
    addVar({
      name: 'operator_notes',
      label: 'Additional Context / Notes',
      type: 'string',
      description: 'Optional operator notes included in audit trail and notifications.',
      exampleValue: 'Standard daily processing run',
      required: false,
      source: 'inferred',
    });
  }

  return vars.slice(0, 8);
}

function detectAmbiguitiesFromSession(
  session: RecordingSession,
  steps: ObservedStep[],
  detectedApps: DetectedApp[],
  variables: DetectedVariable[]
): AmbiguityItem[] {
  const fullText = [
    session.description,
    ...session.transcript.map((t) => t.text),
    ...session.markers.map((m) => `${m.label} ${m.note ?? ''}`),
  ].join(' ');
  const lower = fullText.toLowerCase();

  const ambiguities: AmbiguityItem[] = [];
  const push = (
    category: AmbiguityCategory,
    summary: string,
    severity: 'high' | 'medium' | 'low'
  ) => {
    if (ambiguities.some((a) => a.category === category)) return;
    ambiguities.push({
      id: createId('amb'),
      category,
      summary,
      severity,
      resolved: false,
    });
  };

  // 1. Trigger / schedule ambiguity
  const hasExplicitSchedule =
    /\b(every\s+(?:day|morning|weekday|hour|\d+\s*(?:min|hour))|cron|at\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)|automatically\s+when)\b/i.test(
      lower
    );
  push(
    'trigger',
    hasExplicitSchedule
      ? 'Confirm exact activation trigger, timezone, and business-holiday exclusions for starting this workflow.'
      : `Recording does not specify how the agent should be triggered (schedule, incoming ${
          detectedApps[0]?.name ?? 'app'
        } event, file drop, or manual run).`,
    'high'
  );

  // 2. Approval gate / dual control ambiguity
  const hasHighRiskAction =
    steps.some((s) =>
      ['send_email', 'api_call', 'click'].includes(s.actionType)
    ) ||
    /\b(wire|transfer|approve|escalat|submit|send|payment|compliance|sanction|delete|refund)\b/i.test(
      lower
    );
  if (hasHighRiskAction) {
    push(
      'approval_gate',
      'External communication or operational submission detected without an explicit maker-checker human approval rule.',
      'high'
    );
  }

  // 3. Decision rules & thresholds
  const hasConditions =
    steps.some((s) => s.actionType === 'decision') ||
    /\b(if|over|above|below|exceed|discrepancy|mismatch|threshold|flag|match|policy|reject)\b/i.test(
      lower
    );
  push(
    'decision_rule',
    hasConditions
      ? 'Confirm exact numeric thresholds, matching tolerances, and escalation branches for conditional steps.'
      : 'Clarify what validation checks determine success vs. exception routing before finalizing the workflow.',
    hasConditions ? 'high' : 'medium'
  );

  // 4. Edge cases & error recovery
  push(
    'edge_case',
    `Define fallback behavior when ${detectedApps
      .slice(0, 2)
      .map((a) => a.name)
      .join(' or ')} is unreachable, locked, times out, or returns duplicate/missing records.`,
    'medium'
  );

  // 5. Credentials / environment binding
  if (detectedApps.length >= 2 || detectedApps.some((a) => a.category !== 'files')) {
    push(
      'credentials',
      `Specify how the agent should authenticate across ${detectedApps
        .map((a) => a.name)
        .slice(0, 3)
        .join(', ')} (service account, SMTP credentials, SSO session, or human-assisted sign-in).`,
      'medium'
    );
  }

  // 6. Output format & audit trail
  if (
    steps.some((s) => s.actionType === 'send_email' || s.actionType === 'type') ||
    variables.length > 0
  ) {
    push(
      'output_format',
      'Confirm expected output template, communication tone, and audit log fields for every completed run.',
      'medium'
    );
  }

  // 7. Agent identity
  push(
    'identity',
    'Select the AI Agent name, operational role persona, and ownership scope for deployment.',
    'low'
  );

  return ambiguities;
}

function buildStepsLocally(
  session: RecordingSession,
  detectedApps: DetectedApp[]
): ObservedStep[] {
  const keyframes = session.media.filter((m) => m.kind === 'keyframe');
  const markers = [...session.markers].sort((a, b) => a.timestampMs - b.timestampMs);
  const transcripts = [...session.transcript].sort((a, b) => a.startMs - b.startMs);

  interface RawCluster {
    timestampMs: number;
    marker?: StepMarker;
    transcripts: TranscriptSegment[];
    keyframe?: MediaAsset;
  }

  const clusters: RawCluster[] = [];

  if (markers.length > 0) {
    // Anchor around step markers and attach nearby transcript segments
    for (const marker of markers) {
      clusters.push({
        timestampMs: marker.timestampMs,
        marker,
        transcripts: [],
      });
    }

    const usedTranscriptIds = new Set<string>();
    for (const tr of transcripts) {
      let closestIdx = -1;
      let closestDist = Number.POSITIVE_INFINITY;
      for (let i = 0; i < clusters.length; i++) {
        const dist = Math.abs(clusters[i].timestampMs - tr.startMs);
        if (dist < closestDist) {
          closestDist = dist;
          closestIdx = i;
        }
      }
      if (closestIdx !== -1 && closestDist <= 18_000) {
        clusters[closestIdx].transcripts.push(tr);
        usedTranscriptIds.add(tr.id);
      }
    }

    // Add any unmatched transcript segments as additional steps
    for (const tr of transcripts) {
      if (!usedTranscriptIds.has(tr.id)) {
        clusters.push({
          timestampMs: tr.startMs,
          transcripts: [tr],
        });
      }
    }
    clusters.sort((a, b) => a.timestampMs - b.timestampMs);
  } else if (transcripts.length > 0) {
    // Group closely timed short transcript utterances, keeping distinct actions separate
    for (const tr of transcripts) {
      const prev = clusters[clusters.length - 1];
      if (
        prev &&
        tr.startMs - prev.timestampMs < 4_000 &&
        prev.transcripts.map((t) => t.text).join(' ').length < 90
      ) {
        prev.transcripts.push(tr);
      } else {
        clusters.push({
          timestampMs: tr.startMs,
          transcripts: [tr],
        });
      }
    }
  } else if (keyframes.length > 0) {
    for (let i = 0; i < keyframes.length; i++) {
      const kf = keyframes[i];
      clusters.push({
        timestampMs: kf.timestampMs ?? i * 5_000,
        transcripts: [],
        keyframe: kf,
      });
    }
  } else {
    // Derive starter steps from title + description so analysis always produces meaningful structure
    const fallbackSentences = `${session.title}. ${session.description}`
      .split(/[.!?]+/)
      .map((s) => s.trim())
      .filter((s) => s.length > 4);
    const items =
      fallbackSentences.length > 0
        ? fallbackSentences.slice(0, 4)
        : [
            `Open ${detectedApps[0]?.name ?? 'target application'} and inspect incoming item`,
            `Verify details and apply operational rules for ${session.title}`,
            `Complete output update and notify reviewer for approval`,
          ];
    items.forEach((sentence, idx) => {
      clusters.push({
        timestampMs: idx * 8_000,
        transcripts: [
          {
            id: `synthetic_${idx}`,
            sessionId: session.id,
            startMs: idx * 8_000,
            endMs: (idx + 1) * 8_000,
            text: sentence,
            speaker: 'user',
            source: 'manual',
          },
        ],
      });
    });
  }

  // Cap at 12 clean steps
  const limited = clusters.slice(0, 12);
  let lastApp = detectedApps[0]?.name ?? 'Active Workspace';

  return limited.map((cluster, idx) => {
    const markerText = cluster.marker
      ? `${cluster.marker.label}${cluster.marker.note ? ` — ${cluster.marker.note}` : ''}`
      : '';
    const transcriptText = cluster.transcripts.map((t) => t.text.trim()).join(' ').trim();
    const keyframeLabel = cluster.keyframe?.label ?? '';
    const combinedText = [
      cluster.marker?.appContext ?? '',
      markerText,
      transcriptText,
      keyframeLabel,
    ]
      .filter(Boolean)
      .join(' ');

    const explicitApp = cluster.marker?.appContext?.trim();
    const appName = explicitApp || detectSingleAppName(combinedText, detectedApps, lastApp);
    lastApp = appName;

    const matchedApp = detectedApps.find(
      (a) => a.name.toLowerCase() === appName.toLowerCase()
    );
    const windowTitle = cluster.marker?.windowTitle?.trim() || undefined;
    const processName =
      cluster.marker?.processName?.trim() || matchedApp?.executableHint || undefined;

    const hotkeyRegex = /\b(?:Ctrl|Cmd|Alt|Shift)\s*\+\s*[A-Za-z0-9+]+|\bF(?:[1-9]|1[0-2])\b/gi;
    const extractedHotkeys = Array.from(
      new Set(
        [
          ...(cluster.marker?.hotkey?.trim() ? [cluster.marker.hotkey.trim()] : []),
          ...(combinedText.match(hotkeyRegex) ?? []).map((h) => h.replace(/\s+/g, '')),
        ]
      )
    );
    const keyboardShortcut =
      extractedHotkeys.length > 0 ? extractedHotkeys.join(', ') : undefined;

    const isExcelStep =
      matchedApp?.category === 'spreadsheet' ||
      /\b(excel|sheet|workbook|\.xlsx|\.xlsm|\.xlsb|\.xls|\.csv|xlookup|vlookup|sumif|pivot|macro)\b/i.test(
        `${appName} ${windowTitle ?? ''} ${combinedText}`
      );
    let excelContext: string | undefined;
    if (isExcelStep) {
      const ctxParts: string[] = [];
      const wbMatch = `${windowTitle ?? ''} ${combinedText}`.match(
        /\b([A-Za-z0-9_-]{2,50}\.(?:xlsm|xlsx|xlsb|xls|csv))\b/i
      );
      if (wbMatch?.[1]) ctxParts.push(`Workbook: ${wbMatch[1]}`);

      const sheetMatch =
        `${windowTitle ?? ''} ${combinedText}`.match(/\bSheet:\s*([A-Za-z0-9_-]{2,40})/i) ??
        `${combinedText}`.match(/\bon\s+(?:the\s+)?([A-Za-z0-9_]{2,40})\s+sheet\b/i) ??
        `${windowTitle ?? ''} ${combinedText}`.match(/\b([A-Za-z0-9_]{2,32})![A-Z]{1,3}(?:\d+|:[A-Z]{1,3})/);
      if (sheetMatch?.[1]) ctxParts.push(`Sheet: ${sheetMatch[1].trim()}`);

      const formulaMatches = Array.from(
        new Set(
          `${windowTitle ?? ''} ${combinedText}`.match(
            /\b(?:VLOOKUP|XLOOKUP|SUMIFS?|INDEX|MATCH|PIVOT|MACRO)\b/gi
          ) ?? []
        )
      );
      if (formulaMatches.length > 0) {
        ctxParts.push(`Formulas: ${formulaMatches.map((f) => f.toUpperCase()).join(', ')}`);
      }

      const cellMatches = Array.from(
        new Set(
          `${windowTitle ?? ''} ${combinedText}`.match(/\b[A-Z]{1,2}\d{1,4}(?::[A-Z]{1,2}\d{1,4})?\b/g) ?? []
        )
      )
        .filter((ref) => !/^F(?:[1-9]|1[0-2])$/i.test(ref))
        .slice(0, 4);
      if (cellMatches.length > 0) {
        ctxParts.push(`Cells: ${cellMatches.join(', ')}`);
      }

      if (ctxParts.length > 0) {
        excelContext = ctxParts.join(' | ');
      }
    }

    const actionType = classifyActionType(combinedText, appName);
    const title = summarizeStepTitle(
      cluster.marker?.label || keyframeLabel || transcriptText || session.title,
      appName,
      actionType,
      idx
    );

    const keyframeUrl =
      cluster.marker?.keyframeUrl ||
      cluster.keyframe?.url ||
      findClosestKeyframeUrl(cluster.timestampMs, keyframes, idx, limited.length);

    const visualObservation = cluster.marker
      ? `Observed in ${appName}: ${cluster.marker.label}${
          cluster.marker.note ? ` (${cluster.marker.note})` : ''
        }.`
      : keyframeLabel
        ? `Visual capture in ${appName}: ${keyframeLabel}.`
        : `Active screen interaction observed in ${appName} (${actionType.replace('_', ' ')}).`;

    const voiceIntent = transcriptText
      ? transcriptText
      : `Demonstrated ${title.toLowerCase()} inside ${appName}.`;

    const inputValues = extractInlineValues(combinedText);
    const hasBothVisualAndVoice = Boolean((cluster.marker || keyframeUrl) && transcriptText);
    const confidence = Number(
      Math.min(0.97, Math.max(0.74, (hasBothVisualAndVoice ? 0.91 : 0.81) - idx * 0.005)).toFixed(2)
    );

    return {
      id: createId('stp'),
      index: idx + 1,
      timestampMs: cluster.timestampMs,
      title,
      appName,
      actionType,
      visualObservation,
      voiceIntent,
      targetElement: cluster.marker?.uiControl?.trim() || inferTargetElement(combinedText, actionType, appName),
      windowTitle,
      processName,
      keyboardShortcut,
      excelContext,
      inputValues: inputValues.length > 0 ? inputValues : undefined,
      confidence,
      keyframeUrl,
    };
  });
}

function resolveDetectedPlatform(
  sessionPlatform: PlatformType,
  detectedApps: DetectedApp[]
): PlatformType {
  const uniquePlatforms = new Set(
    detectedApps.map((a) => a.platform).filter((p) => p !== 'cross-platform')
  );
  if (uniquePlatforms.size > 1) return 'cross-platform';
  if (detectedApps.some((a) => a.platform === 'cross-platform') && uniquePlatforms.size >= 1) {
    return 'cross-platform';
  }
  if (uniquePlatforms.size === 1) {
    const only = Array.from(uniquePlatforms)[0];
    return only;
  }
  return sessionPlatform;
}

function analyzeSessionLocally(session: RecordingSession): WorkflowAnalysis {
  const allText = [
    session.title,
    session.description,
    ...session.transcript.map((t) => t.text),
    ...session.markers.map(
      (m) =>
        `${m.label} ${m.note ?? ''} ${m.appContext ?? ''} ${m.windowTitle ?? ''} ${m.processName ?? ''} ${m.uiControl ?? ''} ${m.hotkey ?? ''}`
    ),
    ...session.media.map((m) => m.label ?? ''),
  ].join('\n');

  const detectedApps = detectAppsFromText(allText, session.platform, session);
  const steps = buildStepsLocally(session, detectedApps);
  const detectedVariables = extractVariablesFromSession(session, steps, detectedApps);
  const ambiguities = detectAmbiguitiesFromSession(session, steps, detectedApps, detectedVariables);
  const detectedPlatform = resolveDetectedPlatform(session.platform, detectedApps);

  const appListStr = detectedApps.map((a) => a.name).join(' → ');
  const hasApprovalNeeds = ambiguities.some((a) => a.category === 'approval_gate');
  const hasMobileOrDesktop = detectedApps.some(
    (a) => a.category === 'mobile_app' || a.category === 'desktop_app'
  );

  const firstStep = steps[0]?.title ?? 'initial intake';
  const midStep = steps.length > 2 ? steps[Math.floor(steps.length / 2)].title : undefined;
  const lastStep = steps[steps.length - 1]?.title ?? 'final completion';

  const summary = `Observed a ${steps.length}-step ${detectedPlatform} workflow spanning ${appListStr}. It starts with "${firstStep}" and progresses through ${
    midStep ? `"${midStep}" to "${lastStep}"` : `"${lastStep}"`
  }${hasApprovalNeeds ? ', with human maker-checker verification recommended before external execution.' : '.'}`;

  const goalStatement = session.description.trim()
    ? `Automate "${session.title}": ${session.description.trim()}`
    : `Reliably automate "${session.title}" across ${appListStr} while enforcing operational rules, exception handling, and audit logging.`;

  const estimatedTimeSavedMinutes = Math.max(
    8,
    Math.min(
      120,
      steps.length * 4 + detectedApps.length * 3 + (detectedVariables.length > 2 ? 6 : 0)
    )
  );

  const automationFeasibility: WorkflowAnalysis['automationFeasibility'] =
    hasMobileOrDesktop && hasApprovalNeeds
      ? 'assisted'
      : detectedApps.length >= 3
        ? 'medium'
        : 'high';

  const ts = new Date().toISOString();
  return {
    id: createId('ana'),
    sessionId: session.id,
    summary,
    goalStatement,
    detectedPlatform,
    providerUsed: 'local',
    steps,
    detectedApps,
    detectedVariables,
    ambiguities,
    estimatedTimeSavedMinutes,
    automationFeasibility,
    createdAt: ts,
    updatedAt: ts,
  };
}

const VALID_ACTION_TYPES = new Set<StepActionType>([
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
]);

const VALID_AMBIGUITY_CATS = new Set<AmbiguityCategory>([
  'trigger',
  'decision_rule',
  'credentials',
  'edge_case',
  'approval_gate',
  'output_format',
  'scope',
  'identity',
]);

const VALID_AUTOMATION_STRATEGIES = new Set<NonNullable<DetectedApp['automationStrategy']>>([
  'api_connector',
  'excel_com_graph',
  'windows_uia',
  'macos_ax',
  'playwright_web',
  'vision_rpa',
]);

const VALID_PLATFORMS = new Set<PlatformType>(['desktop', 'mobile', 'web', 'cross-platform']);
const VALID_APP_CATEGORIES = new Set<AppCategory>([
  'email',
  'browser',
  'desktop_app',
  'mobile_app',
  'spreadsheet',
  'chat',
  'crm',
  'files',
  'api',
  'other',
]);
const VALID_CAPABILITIES = new Set<AgentCapability>([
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
]);
const VALID_VAR_TYPES = new Set<DetectedVariable['type']>([
  'string',
  'email',
  'url',
  'number',
  'boolean',
  'secret',
  'file',
  'list',
]);
const VALID_VAR_SOURCES = new Set<DetectedVariable['source']>([
  'visual',
  'voice',
  'interview',
  'inferred',
]);
const VALID_SEVERITIES = new Set<AmbiguityItem['severity']>(['high', 'medium', 'low']);
const VALID_FEASIBILITIES = new Set<WorkflowAnalysis['automationFeasibility']>([
  'high',
  'medium',
  'assisted',
]);

export const cloudAnalysisPayloadSchema = z.object({
  summary: z.string().max(4000).optional(),
  goalStatement: z.string().max(2000).optional(),
  detectedPlatform: z.string().max(40).optional(),
  steps: z
    .array(
      z.object({
        timestampMs: z.number().finite().optional(),
        title: z.string().max(400).optional(),
        appName: z.string().max(200).optional(),
        actionType: z.string().max(60).optional(),
        visualObservation: z.string().max(2000).optional(),
        voiceIntent: z.string().max(2000).optional(),
        targetElement: z.string().max(400).optional(),
        windowTitle: z.string().max(400).optional(),
        processName: z.string().max(200).optional(),
        keyboardShortcut: z.string().max(80).optional(),
        excelContext: z.string().max(800).optional(),
        inputValues: z.array(z.union([z.string(), z.number(), z.boolean()])).max(50).optional(),
        confidence: z.number().finite().optional(),
        keyframeUrl: z.string().max(500).optional(),
      })
    )
    .max(100)
    .optional(),
  detectedApps: z
    .array(
      z.object({
        name: z.string().min(1).max(200),
        category: z.string().max(60).optional(),
        platform: z.string().max(40).optional(),
        suggestedCapability: z.string().max(60).optional(),
        isCustomApp: z.boolean().optional(),
        executableHint: z.string().max(200).optional(),
        automationStrategy: z.string().max(60).optional(),
      })
    )
    .max(50)
    .optional(),
  detectedVariables: z
    .array(
      z.object({
        name: z.string().min(1).max(120),
        label: z.string().max(200).optional(),
        type: z.string().max(40).optional(),
        description: z.string().max(1000).optional(),
        exampleValue: z.union([z.string(), z.number(), z.boolean()]).optional(),
        required: z.boolean().optional(),
        source: z.string().max(40).optional(),
      })
    )
    .max(50)
    .optional(),
  ambiguities: z
    .array(
      z.object({
        category: z.string().max(60).optional(),
        summary: z.string().min(1).max(1000),
        severity: z.string().max(20).optional(),
      })
    )
    .max(50)
    .optional(),
  estimatedTimeSavedMinutes: z.number().finite().optional(),
  automationFeasibility: z.string().max(40).optional(),
});

type ValidatedCloudAnalysis = z.infer<typeof cloudAnalysisPayloadSchema>;

function normalizeCloudAnalysis(
  raw: ValidatedCloudAnalysis,
  session: RecordingSession,
  providerUsed: AIProviderId,
  localFallback: WorkflowAnalysis
): WorkflowAnalysis {
  const keyframes = session.media.filter((m) => m.kind === 'keyframe');
  const allowedKeyframeUrls = new Set(keyframes.map((k) => k.url));

  const rawSteps = Array.isArray(raw.steps) && raw.steps.length > 0 ? raw.steps : [];
  const steps: ObservedStep[] =
    rawSteps.length > 0
      ? rawSteps.map((s, idx) => {
          const tsMs =
            typeof s.timestampMs === 'number' ? Math.max(0, Math.round(s.timestampMs)) : idx * 10_000;
          const actionType: StepActionType =
            s.actionType && VALID_ACTION_TYPES.has(s.actionType as StepActionType)
              ? (s.actionType as StepActionType)
              : 'other';
          const safeKeyframeUrl =
            s.keyframeUrl && allowedKeyframeUrls.has(s.keyframeUrl)
              ? s.keyframeUrl
              : findClosestKeyframeUrl(tsMs, keyframes, idx, rawSteps.length);
          return {
            id: createId('stp'),
            index: idx + 1,
            timestampMs: tsMs,
            title: s.title?.trim() || `Step ${idx + 1}`,
            appName: s.appName?.trim() || localFallback.detectedApps[0]?.name || 'Workspace',
            actionType,
            visualObservation: s.visualObservation?.trim() || 'Observed in screen recording.',
            voiceIntent: s.voiceIntent?.trim() || 'Explained by operator.',
            targetElement: s.targetElement?.trim() || undefined,
            windowTitle: s.windowTitle?.trim() || undefined,
            processName: s.processName?.trim() || undefined,
            keyboardShortcut: s.keyboardShortcut?.trim() || undefined,
            excelContext: s.excelContext?.trim() || undefined,
            inputValues: Array.isArray(s.inputValues)
              ? s.inputValues.map(String).filter(Boolean)
              : undefined,
            confidence:
              typeof s.confidence === 'number'
                ? Math.max(0.5, Math.min(1, Number(s.confidence.toFixed(2))))
                : 0.9,
            keyframeUrl: safeKeyframeUrl,
          };
        })
      : localFallback.steps;

  const detectedApps: DetectedApp[] =
    Array.isArray(raw.detectedApps) && raw.detectedApps.length > 0
      ? raw.detectedApps
          .filter((a) => a.name.trim().length > 0)
          .map((a) => ({
            name: a.name.trim(),
            category:
              a.category && VALID_APP_CATEGORIES.has(a.category as AppCategory)
                ? (a.category as AppCategory)
                : 'other',
            platform:
              a.platform && VALID_PLATFORMS.has(a.platform as PlatformType)
                ? (a.platform as PlatformType)
                : session.platform,
            suggestedCapability:
              a.suggestedCapability &&
              VALID_CAPABILITIES.has(a.suggestedCapability as AgentCapability)
                ? (a.suggestedCapability as AgentCapability)
                : 'desktop.action',
            isCustomApp: typeof a.isCustomApp === 'boolean' ? a.isCustomApp : undefined,
            executableHint: a.executableHint?.trim() || undefined,
            automationStrategy:
              a.automationStrategy &&
              VALID_AUTOMATION_STRATEGIES.has(
                a.automationStrategy as NonNullable<DetectedApp['automationStrategy']>
              )
                ? (a.automationStrategy as NonNullable<DetectedApp['automationStrategy']>)
                : undefined,
          }))
      : localFallback.detectedApps;

  const usedVarNames = new Set<string>();
  const detectedVariables: DetectedVariable[] =
    Array.isArray(raw.detectedVariables) && raw.detectedVariables.length > 0
      ? raw.detectedVariables
          .filter((v) => v.name.trim().length > 0)
          .map((v, idx) => {
            const rawAscii = v.name
              .trim()
              .toLowerCase()
              .replace(/[^a-z0-9_]+/g, '_')
              .replace(/^_+|_+$/g, '');
            const baseName = rawAscii.length > 0 ? rawAscii : `var_${idx + 1}`;
            let uniqueName = baseName;
            let suffix = 2;
            while (usedVarNames.has(uniqueName)) {
              uniqueName = `${baseName}_${suffix}`;
              suffix += 1;
            }
            usedVarNames.add(uniqueName);
            return {
              name: uniqueName,
              label: v.label?.trim() || v.name.trim(),
              type:
                v.type && VALID_VAR_TYPES.has(v.type as DetectedVariable['type'])
                  ? (v.type as DetectedVariable['type'])
                  : 'string',
              description: v.description?.trim() || 'Extracted workflow variable.',
              exampleValue: v.exampleValue !== undefined ? String(v.exampleValue) : undefined,
              required: v.required ?? true,
              source:
                v.source && VALID_VAR_SOURCES.has(v.source as DetectedVariable['source'])
                  ? (v.source as DetectedVariable['source'])
                  : 'voice',
            };
          })
      : localFallback.detectedVariables;

  const ambiguities: AmbiguityItem[] =
    Array.isArray(raw.ambiguities) && raw.ambiguities.length > 0
      ? raw.ambiguities
          .filter((a) => a.summary.trim().length > 0)
          .map((a) => ({
            id: createId('amb'),
            category:
              a.category && VALID_AMBIGUITY_CATS.has(a.category as AmbiguityCategory)
                ? (a.category as AmbiguityCategory)
                : 'edge_case',
            summary: a.summary.trim(),
            severity:
              a.severity && VALID_SEVERITIES.has(a.severity as AmbiguityItem['severity'])
                ? (a.severity as AmbiguityItem['severity'])
                : 'medium',
            resolved: false,
          }))
      : localFallback.ambiguities;

  const detectedPlatform: PlatformType =
    raw.detectedPlatform && VALID_PLATFORMS.has(raw.detectedPlatform as PlatformType)
      ? (raw.detectedPlatform as PlatformType)
      : localFallback.detectedPlatform;

  const automationFeasibility: WorkflowAnalysis['automationFeasibility'] =
    raw.automationFeasibility &&
    VALID_FEASIBILITIES.has(raw.automationFeasibility as WorkflowAnalysis['automationFeasibility'])
      ? (raw.automationFeasibility as WorkflowAnalysis['automationFeasibility'])
      : localFallback.automationFeasibility;

  const ts = new Date().toISOString();
  return {
    id: createId('ana'),
    sessionId: session.id,
    summary: raw.summary?.trim() || localFallback.summary,
    goalStatement: raw.goalStatement?.trim() || localFallback.goalStatement,
    detectedPlatform,
    providerUsed,
    steps,
    detectedApps,
    detectedVariables,
    ambiguities,
    estimatedTimeSavedMinutes:
      typeof raw.estimatedTimeSavedMinutes === 'number' && raw.estimatedTimeSavedMinutes > 0
        ? Math.round(raw.estimatedTimeSavedMinutes)
        : localFallback.estimatedTimeSavedMinutes,
    automationFeasibility,
    createdAt: ts,
    updatedAt: ts,
  };
}

export async function analyzeRecordingSession(
  session: RecordingSession,
  settings: InternalSettings,
  uploadsDir: string
): Promise<WorkflowAnalysis> {
  const localAnalysis = analyzeSessionLocally(session);
  const { provider } = getEffectiveProvider(settings);

  if (provider === 'local') {
    return localAnalysis;
  }

  // Only load raw screen keyframes and voice audio when standard_cloud is explicitly selected.
  // In redacted_cloud mode, only PII-redacted text prompts are sent.
  const allowRawMedia = settings.privacyMode === 'standard_cloud';
  const images: MultimodalImageInput[] = [];
  if (allowRawMedia) {
    const keyframeAssets = session.media.filter((m) => m.kind === 'keyframe').slice(0, 10);
    for (const kf of keyframeAssets) {
      const img = readImageAssetForProvider(
        uploadsDir,
        kf.filename,
        kf.mimeType,
        `${kf.label ?? kf.originalName} @ ${Math.round((kf.timestampMs ?? 0) / 1000)}s`
      );
      if (img) images.push(img);
    }
  }

  // For Gemini, optionally include voice audio recording if available and standard_cloud is enabled
  let audioInput: { mimeType: string; base64Data: string } | undefined;
  if (allowRawMedia && provider === 'gemini') {
    const voiceAsset = session.media.find((m) => m.kind === 'voice_audio');
    if (voiceAsset) {
      const loaded = readAudioAssetForProvider(
        uploadsDir,
        voiceAsset.filename,
        voiceAsset.mimeType
      );
      if (loaded) {
        audioInput = { mimeType: loaded.mimeType, base64Data: loaded.base64Data };
      }
    }
  }

  const systemPrompt = `You are Echoform's Full-Desktop Multimodal Workflow Analyst.
You analyze full-desktop screen recordings (keyframes), step markers, and voice narration across ANY application — including custom/proprietary .exe, WinForms, .NET, Java, Electron, Citrix/VDI title bars, OS taskbar icons, active & background windows, Microsoft Excel formula bars/sheets/cell ranges/macros, menus, dialogs, keyboard hotkeys, web portals, email clients, and mobile apps.
Explicitly inspect:
1. OS taskbar, active and background window headers, and proprietary .exe / custom desktop title bars.
2. Excel formula bars (e.g., XLOOKUP, VLOOKUP, SUMIFS, INDEX/MATCH, pivots, VBA macros), sheet tabs, cell/range references, and .xlsm/.xlsx/.xlsb workbook filenames.
3. UI controls, menus, modal dialogs, and keyboard shortcuts (Ctrl+C, Ctrl+V, Alt+S, F2, etc.).
4. Multilingual & Arabic support + concrete specificity: Voice narration, markers, or screen text may be in Arabic (including Palestinian/Levantine, Gulf, Egyptian, or MSA), English, or mixed Arabic+English. Understand the spoken intent accurately regardless of language, read exact visible sender names, email subjects, folders (e.g., "Majdi", "Payments"), buttons, and values from keyframes, and combine them with the voice transcript so EVERY step has a concrete title, visualObservation, voiceIntent, targetElement, and inputValues — NEVER write generic placeholders like "Explained by operator." or "User navigates within Outlook." when voice or screen details exist. Keep JSON key/enum fields ("detectedVariables[].name" in ASCII snake_case, "actionType", "category", "platform", "suggestedCapability", "automationStrategy") in English and preserve exact on-screen window titles, executable names, and UI control labels verbatim.
Respond ONLY with a valid JSON object matching this exact schema:
{
  "summary": "string (2-3 crisp sentences)",
  "goalStatement": "string (clear automation objective)",
  "detectedPlatform": "desktop | mobile | web | cross-platform",
  "steps": [
    {
      "timestampMs": number,
      "title": "string",
      "appName": "string",
      "actionType": "open_app | navigate | click | type | read_data | send_email | decision | copy_paste | upload_download | api_call | other",
      "visualObservation": "string",
      "voiceIntent": "string",
      "targetElement": "string",
      "windowTitle": "string (optional active window title bar)",
      "processName": "string (optional executable or process name)",
      "keyboardShortcut": "string (optional e.g. Ctrl+C, Alt+S)",
      "excelContext": "string (optional workbook, sheet name, cell range, formulas)",
      "inputValues": ["string"],
      "confidence": number
    }
  ],
  "detectedApps": [
    {
      "name": "string",
      "category": "email | browser | desktop_app | mobile_app | spreadsheet | chat | crm | files | api | other",
      "platform": "desktop | mobile | web | cross-platform",
      "suggestedCapability": "email.read | email.send | browser.automate | spreadsheet.ops | http.request | fs.read_write | desktop.action | mobile.action | llm.reason | notify.user | schedule.cron",
      "isCustomApp": boolean,
      "executableHint": "string (optional e.g. LoanDeskPro.exe)",
      "automationStrategy": "api_connector | excel_com_graph | windows_uia | macos_ax | playwright_web | vision_rpa"
    }
  ],
  "detectedVariables": [
    {
      "name": "snake_case_name",
      "label": "Human Label",
      "type": "string | email | url | number | boolean | secret | file | list",
      "description": "string",
      "exampleValue": "string",
      "required": boolean,
      "source": "visual | voice | inferred"
    }
  ],
  "ambiguities": [
    {
      "category": "trigger | decision_rule | credentials | edge_case | approval_gate | output_format | scope | identity",
      "summary": "string",
      "severity": "high | medium | low"
    }
  ],
  "estimatedTimeSavedMinutes": number,
  "automationFeasibility": "high | medium | assisted"
}`;

  const transcriptLines = session.transcript
    .map((t) => `[${(t.startMs / 1000).toFixed(1)}s - ${(t.endMs / 1000).toFixed(1)}s] ${t.text}`)
    .join('\n');
  const markerLines = session.markers
    .map(
      (m) =>
        `[${(m.timestampMs / 1000).toFixed(1)}s] (${m.appContext ?? 'App'}${
          m.processName ? ` / ${m.processName}` : ''
        }${m.windowTitle ? ` — "${m.windowTitle}"` : ''}) ${m.label}${
          m.hotkey ? ` [${m.hotkey}]` : ''
        }${m.uiControl ? ` <${m.uiControl}>` : ''}${m.note ? `: ${m.note}` : ''}`
    )
    .join('\n');

  const userPrompt = `Analyze this recorded workflow session:
Title: ${session.title}
Description: ${session.description || '(none)'}
Platform hint: ${session.platform}
Duration: ${Math.round(session.durationMs / 1000)}s

STEP MARKERS:
${markerLines || '(none)'}

VOICE TRANSCRIPT:
${transcriptLines || '(none)'}

MEDIA ASSETS:
${session.media.map((m) => `- ${m.kind}: ${m.label ?? m.originalName} (${m.mimeType})`).join('\n') || '(none)'}

Extract every observable step across applications, all custom desktop executables/windows, Excel workbook/sheet/formula details, hotkeys, dynamic variables, and concrete ambiguities that must be clarified before building an executable AI Agent.`;

  const aiResult = await callStructuredAI<ValidatedCloudAnalysis>({
    settings,
    systemPrompt,
    userPrompt,
    images,
    audio: audioInput,
    maxTokens: 4096,
    schema: cloudAnalysisPayloadSchema,
  });

  if (!aiResult) {
    return localAnalysis;
  }

  return normalizeCloudAnalysis(aiResult.data, session, aiResult.providerUsed, localAnalysis);
}
