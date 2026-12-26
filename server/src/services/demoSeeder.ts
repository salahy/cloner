import fs from 'node:fs';
import path from 'node:path';
import type { DemoPresetInfo, RecordingSession } from '@cloner/shared';
import { ClonerDatabase } from '../db/database.js';

export const DEMO_PRESETS: DemoPresetInfo[] = [
  {
    id: 'bank_wire_ops',
    title: 'Cross-Border Wire Discrepancy & Dual-Control Escalation',
    subtitle: 'Outlook Desktop → CoreBank Terminal → Excel Reconciliation → Compliance Portal',
    platform: 'cross-platform',
    durationSec: 142,
    apps: [
      'Outlook Desktop',
      'CoreBank Desktop',
      'Microsoft Excel',
      'Compliance & Sanctions Portal',
    ],
    description:
      'Bank Operations analyst investigates a SWIFT MT103 wire settlement alert across Outlook Desktop, CoreBank Nostro Ledger, Excel Daily Reconciliation workbook, and files a Compliance Portal exception case before drafting a dual-control escalation email.',
  },
  {
    id: 'custom_desktop_excel_ops',
    title: 'Full-Desktop Credit Pricing: Excel Macro Workbook → Custom LoanDeskPro.exe → File Vault',
    subtitle: 'Pricing_Model_Q4.xlsm → LoanDeskPro.exe (Custom WinForms) → File Explorer → RiskGrid Client',
    platform: 'desktop',
    durationSec: 128,
    apps: [
      'Microsoft Excel',
      'LoanDeskPro.exe',
      'Windows File Explorer',
      'RiskGrid Desktop Client',
    ],
    description:
      'Credit analyst models Q4 facility pricing in Excel (Pricing_Model_Q4.xlsm) using XLOOKUP formulas, transfers DSCR figures via Ctrl+C/Ctrl+V into custom WinForms app LoanDeskPro.exe v4.2, archives CreditMemo_7741.pdf to Z:\\CreditVault\\ in Windows File Explorer, and submits #FAC-7741 in RiskGrid Desktop Client for dual-control sign-off.',
  },
  {
    id: 'kyc_email_onboarding',
    title: 'Corporate Client KYC Document Intake & Sanctions Screening',
    subtitle: 'Gmail → PDF Vault → Sanctions Screening Portal → Salesforce CRM',
    platform: 'cross-platform',
    durationSec: 118,
    apps: ['Gmail', 'PDF / Document Vault', 'Compliance & Sanctions Portal', 'Salesforce / CRM'],
    description:
      'Onboarding specialist receives corporate incorporation packets via Gmail, verifies beneficial ownership PDFs, screens directors in the Sanctions Screening Portal, updates Salesforce CRM, and prepares a client follow-up request.',
  },
  {
    id: 'mobile_expense_approval',
    title: 'Executive Corporate Card & Mobile Receipt Approval Audit',
    subtitle: 'Mobile Approval App → NetSuite ERP → Excel Policy Ledger → Teams Alert',
    platform: 'mobile',
    durationSec: 96,
    apps: [
      'Mobile Approval App',
      'SAP / NetSuite ERP',
      'Microsoft Excel',
      'Slack / Microsoft Teams',
    ],
    description:
      'Finance controller reviews flagged travel receipts on the Mobile Approval App, cross-checks vendor spend in NetSuite ERP and the Excel policy sheet, flags out-of-policy charges over $2,500, and routes exceptions to department heads.',
  },
];

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

interface KeyframeSpec {
  timestampMs: number;
  appName: string;
  windowTitle: string;
  platformTag: 'DESKTOP APP' | 'WEB PORTAL' | 'SPREADSHEET' | 'MOBILE APP' | 'EMAIL CLIENT';
  accentColor: string;
  badgeText: string;
  badgeColor: string;
  headline: string;
  rows: Array<{ col1: string; col2: string; col3: string; highlight?: boolean }>;
  footerNote: string;
  label: string;
  markerNote: string;
  processName?: string;
  uiControl?: string;
  hotkey?: string;
  formulaBar?: string;
  taskbarApps?: string[];
}

function renderMockScreenSvg(spec: KeyframeSpec): string {
  const isMobile = spec.platformTag === 'MOBILE APP';
  const rowsXml = spec.rows
    .map((row, idx) => {
      const y = (spec.formulaBar ? 276 : 260) + idx * (spec.formulaBar ? 58 : 66);
      const rowHeight = spec.formulaBar ? 48 : 54;
      const bg = row.highlight ? '#FEF3C7' : idx % 2 === 0 ? '#FFFFFF' : '#F8FAFC';
      const stroke = row.highlight ? '#D97706' : '#E2E8F0';
      const col3Fill = row.highlight ? '#B45309' : '#1E293B';
      if (isMobile) {
        return `
        <rect x="330" y="${y}" width="540" height="${rowHeight}" rx="10" fill="${bg}" stroke="${stroke}" stroke-width="${
          row.highlight ? 2 : 1
        }" />
        <text x="352" y="${y + 24}" font-family="ui-sans-serif, system-ui, sans-serif" font-size="14" font-weight="600" fill="#0F172A">${escapeXml(
          row.col1
        )}</text>
        <text x="352" y="${y + 43}" font-family="ui-monospace, monospace" font-size="12" fill="#475569">${escapeXml(
          row.col2
        )}</text>
        <text x="850" y="${y + 33}" text-anchor="end" font-family="ui-monospace, monospace" font-size="14" font-weight="700" fill="${col3Fill}">${escapeXml(
          row.col3
        )}</text>`;
      }
      return `
      <rect x="72" y="${y}" width="1056" height="${rowHeight}" rx="8" fill="${bg}" stroke="${stroke}" stroke-width="${
        row.highlight ? 2 : 1
      }" />
      <text x="96" y="${y + Math.round(rowHeight * 0.6)}" font-family="ui-sans-serif, system-ui, sans-serif" font-size="15" font-weight="600" fill="#0F172A">${escapeXml(
        row.col1
      )}</text>
      <text x="500" y="${y + Math.round(rowHeight * 0.6)}" font-family="ui-monospace, monospace" font-size="14" fill="#475569">${escapeXml(
        row.col2
      )}</text>
      <text x="1104" y="${y + Math.round(rowHeight * 0.6)}" text-anchor="end" font-family="ui-monospace, monospace" font-size="15" font-weight="700" fill="${col3Fill}">${escapeXml(
        row.col3
      )}</text>`;
    })
    .join('\n');

  const tsSec = Math.round(spec.timestampMs / 1000);
  const mm = String(Math.floor(tsSec / 60)).padStart(2, '0');
  const ss = String(tsSec % 60).padStart(2, '0');

  if (isMobile) {
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 720" width="1200" height="720">
  <rect width="1200" height="720" fill="#ECEAE4" />
  <rect x="295" y="28" width="610" height="664" rx="34" fill="#111827" />
  <rect x="310" y="44" width="580" height="632" rx="24" fill="#F8FAFC" />
  <rect x="520" y="54" width="160" height="18" rx="9" fill="#1E293B" />
  <rect x="310" y="84" width="580" height="74" fill="${spec.accentColor}" />
  <text x="336" y="116" font-family="ui-sans-serif, system-ui, sans-serif" font-size="12" font-weight="700" fill="#E2E8F0" letter-spacing="1.2">${escapeXml(
    spec.platformTag
  )} • ${escapeXml(spec.appName)}</text>
  <text x="336" y="144" font-family="ui-sans-serif, system-ui, sans-serif" font-size="20" font-weight="700" fill="#FFFFFF">${escapeXml(
    spec.windowTitle
  )}</text>
  <rect x="330" y="176" width="540" height="64" rx="10" fill="#FFFFFF" stroke="#E2E8F0" />
  <text x="350" y="203" font-family="ui-sans-serif, system-ui, sans-serif" font-size="15" font-weight="700" fill="#0F172A">${escapeXml(
    spec.headline
  )}</text>
  <rect x="350" y="213" width="210" height="20" rx="10" fill="${spec.badgeColor}" />
  <text x="362" y="227" font-family="ui-sans-serif, system-ui, sans-serif" font-size="11" font-weight="700" fill="#FFFFFF">${escapeXml(
    spec.badgeText
  )}</text>
  ${rowsXml}
  <rect x="330" y="608" width="540" height="46" rx="10" fill="#0F172A" />
  <text x="352" y="636" font-family="ui-sans-serif, system-ui, sans-serif" font-size="13" fill="#E2E8F0">${escapeXml(
    spec.footerNote
  )}</text>
  <rect x="1038" y="24" width="136" height="34" rx="8" fill="#111827" fill-opacity="0.88" />
  <text x="1106" y="46" text-anchor="middle" font-family="ui-monospace, monospace" font-size="14" font-weight="700" fill="#FFFFFF">REC ${mm}:${ss}</text>
</svg>`;
  }

  const hasTaskbar = Array.isArray(spec.taskbarApps) && spec.taskbarApps.length > 0;
  const windowHeight = hasTaskbar ? 626 : 656;
  const footerY = hasTaskbar ? 592 : 608;
  const formulaXml = spec.formulaBar
    ? `<rect x="72" y="228" width="1056" height="36" rx="6" fill="#0F172A" />
  <text x="88" y="251" font-family="ui-monospace, monospace" font-size="13" font-weight="700" fill="#34D399">fx</text>
  <text x="118" y="251" font-family="ui-monospace, monospace" font-size="13" fill="#F8FAFC">${escapeXml(
    spec.formulaBar
  )}</text>`
    : '';
  const hotkeyBadgeXml = spec.hotkey
    ? `<rect x="862" y="45" width="104" height="28" rx="6" fill="#334155" />
  <text x="914" y="63" text-anchor="middle" font-family="ui-monospace, monospace" font-size="11" font-weight="700" fill="#FDE68A">${escapeXml(
    spec.hotkey
  )}</text>`
    : '';
  const taskbarXml = hasTaskbar
    ? `<rect x="0" y="674" width="1200" height="46" fill="#0F172A" />
  <rect x="16" y="683" width="28" height="28" rx="6" fill="#38BDF8" />
  <text x="30" y="702" text-anchor="middle" font-family="ui-sans-serif, system-ui, sans-serif" font-size="13" font-weight="800" fill="#0F172A">⊞</text>
  ${spec
    .taskbarApps!.slice(0, 5)
    .map((appLabel, idx) => {
      const isActive = appLabel.toLowerCase() === spec.appName.toLowerCase();
      const x = 60 + idx * 198;
      return `<rect x="${x}" y="682" width="188" height="30" rx="6" fill="${
        isActive ? '#1E293B' : '#111827'
      }" stroke="${isActive ? spec.accentColor : '#334155'}" stroke-width="${isActive ? 2 : 1}" />
  <text x="${x + 12}" y="702" font-family="ui-sans-serif, system-ui, sans-serif" font-size="11" font-weight="${
        isActive ? 700 : 500
      }" fill="${isActive ? '#FFFFFF' : '#CBD5E1'}">${escapeXml(
        appLabel.length > 22 ? `${appLabel.slice(0, 21)}…` : appLabel
      )}</text>`;
    })
    .join('\n  ')}
  <text x="1180" y="702" text-anchor="end" font-family="ui-monospace, monospace" font-size="12" fill="#CBD5E1">10:${ss} • REC</text>`
    : '';

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 720" width="1200" height="720">
  <rect width="1200" height="720" fill="${hasTaskbar ? '#1E293B' : '#E9E6DF'}" />
  <rect x="36" y="32" width="1128" height="${windowHeight}" rx="14" fill="#FFFFFF" stroke="#CBD5E1" stroke-width="2" />
  <!-- Window Header -->
  <rect x="36" y="32" width="1128" height="54" rx="14" fill="#18222F" />
  <rect x="36" y="68" width="1128" height="18" fill="#18222F" />
  <circle cx="64" cy="59" r="6" fill="#EF4444" />
  <circle cx="86" cy="59" r="6" fill="#F59E0B" />
  <circle cx="108" cy="59" r="6" fill="#22C55E" />
  <text x="136" y="64" font-family="ui-sans-serif, system-ui, sans-serif" font-size="15" font-weight="600" fill="#F8FAFC">${escapeXml(
    `${spec.appName} — ${spec.windowTitle}`.slice(0, 74)
  )}</text>
  ${hotkeyBadgeXml}
  <rect x="976" y="45" width="166" height="28" rx="6" fill="${spec.accentColor}" />
  <text x="1059" y="63" text-anchor="middle" font-family="ui-monospace, monospace" font-size="12" font-weight="700" fill="#FFFFFF">${escapeXml(
    spec.platformTag
  )}</text>

  <!-- Context Banner -->
  <rect x="72" y="106" width="1056" height="112" rx="10" fill="#F8FAFC" stroke="#E2E8F0" />
  <rect x="72" y="106" width="8" height="112" rx="4" fill="${spec.accentColor}" />
  <text x="102" y="146" font-family="ui-sans-serif, system-ui, sans-serif" font-size="20" font-weight="700" fill="#0F172A">${escapeXml(
    spec.headline.length > 56 ? `${spec.headline.slice(0, 55)}…` : spec.headline
  )}</text>
  <rect x="102" y="164" width="320" height="28" rx="14" fill="${spec.badgeColor}" />
  <text x="118" y="183" font-family="ui-sans-serif, system-ui, sans-serif" font-size="12" font-weight="700" fill="#FFFFFF">${escapeXml(
    spec.badgeText
  )}</text>
  <text x="1104" y="144" text-anchor="end" font-family="ui-monospace, monospace" font-size="14" font-weight="700" fill="#475569">TIMESTAMP ${mm}:${ss}</text>
  <text x="1104" y="182" text-anchor="end" font-family="ui-sans-serif, system-ui, sans-serif" font-size="13" fill="#64748B">Echoform Full-Desktop Keyframe Capture</text>

  ${formulaXml}

  <!-- Data Rows -->
  ${rowsXml}

  <!-- Status Footer -->
  <rect x="72" y="${footerY}" width="1056" height="48" rx="8" fill="#0F172A" />
  <text x="96" y="${footerY + 29}" font-family="ui-sans-serif, system-ui, sans-serif" font-size="13" fill="#F1F5F9">${escapeXml(
    spec.footerNote
  )}</text>
  ${taskbarXml}
</svg>`;
}

/**
 * Generates a real, valid RIFF/WAVE 16-bit PCM mono audio buffer with gentle studio
 * narration cadence tones so HTML5 <audio controls> renders real duration and plays cleanly.
 */
function generateStudioNarrationWav(durationSec: number): Buffer {
  const sampleRate = 16_000;
  const clampedSec = Math.max(3, Math.min(18, durationSec));
  const numSamples = Math.floor(sampleRate * clampedSec);
  const bytesPerSample = 2;
  const dataSize = numSamples * bytesPerSample;
  const buffer = Buffer.alloc(44 + dataSize);

  // RIFF header
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8);

  // fmt chunk
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16); // PCM chunk size
  buffer.writeUInt16LE(1, 20); // PCM format
  buffer.writeUInt16LE(1, 22); // Mono
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * bytesPerSample, 28);
  buffer.writeUInt16LE(bytesPerSample, 32);
  buffer.writeUInt16LE(16, 34); // Bits per sample

  // data chunk
  buffer.write('data', 36);
  buffer.writeUInt32LE(dataSize, 40);

  // Synthesize gentle warm studio harmonic pulses (speech-cadence envelope)
  const chordFreqs = [220, 277.18, 329.63, 293.66];
  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    const phraseIndex = Math.floor(t / 1.5) % chordFreqs.length;
    const localT = t % 1.5;
    // Soft syllable-like envelope with pauses between phrases
    const env =
      localT < 0.1
        ? localT / 0.1
        : localT < 1.15
          ? 0.55 + 0.45 * Math.sin(localT * 9)
          : Math.max(0, (1.3 - localT) / 0.15);

    const freq = chordFreqs[phraseIndex];
    const wave =
      Math.sin(2 * Math.PI * freq * t) * 0.65 +
      Math.sin(2 * Math.PI * freq * 1.5 * t) * 0.25 +
      Math.sin(2 * Math.PI * (freq * 0.5) * t) * 0.1;

    const sample = Math.max(-1, Math.min(1, wave * env * 0.12));
    buffer.writeInt16LE(Math.round(sample * 32767), 44 + i * 2);
  }

  return buffer;
}

interface DemoSeedDefinition {
  preset: DemoPresetInfo;
  keyframes: KeyframeSpec[];
  transcript: Array<{ startMs: number; endMs: number; text: string }>;
}

function getDemoDefinition(presetId: DemoPresetInfo['id']): DemoSeedDefinition {
  if (presetId === 'custom_desktop_excel_ops') {
    const preset = DEMO_PRESETS.find((p) => p.id === 'custom_desktop_excel_ops')!;
    const taskbarApps = [
      'Microsoft Excel',
      'LoanDeskPro.exe',
      'Windows File Explorer',
      'RiskGrid Desktop Client',
    ];
    return {
      preset,
      keyframes: [
        {
          timestampMs: 6_000,
          appName: 'Microsoft Excel',
          windowTitle: 'Pricing_Model_Q4.xlsm — Sheet: Facility_Pricing',
          processName: 'EXCEL.EXE',
          uiControl: 'FormulaBar / Range B4:D12',
          hotkey: 'Ctrl+C',
          formulaBar: '=XLOOKUP(B4,Rates!A:A,Rates!D:D)  |  DSCR Cell D12 = 1.42x',
          taskbarApps,
          platformTag: 'SPREADSHEET',
          accentColor: '#1D6F52',
          badgeText: 'EXCEL MACRO WORKBOOK • .XLSM',
          badgeColor: '#1D6F52',
          headline: 'Facility #FAC-7741 Pricing Model & XLOOKUP Base Rate',
          rows: [
            { col1: 'B4 • Facility Tier', col2: 'Senior Secured Term B', col3: 'SOFR + 325 bps' },
            { col1: 'D8 • Base Rate Lookup', col2: '=XLOOKUP(B4,Rates!A:A,Rates!D:D)', col3: '4.85%', highlight: true },
            { col1: 'D12 • Computed DSCR', col2: 'Min Covenant Threshold: 1.25x', col3: '1.42x PASS', highlight: true },
            { col1: 'Exposure Amount', col2: 'Ref #FAC-7741 • Meridian Freight Co.', col3: '$18,500,000' },
          ],
          footerNote: 'Step 1: Verify XLOOKUP formula in Pricing_Model_Q4.xlsm, copy DSCR 1.42x (Ctrl+C).',
          label: 'Microsoft Excel — Pricing_Model_Q4.xlsm XLOOKUP & DSCR Copy',
          markerNote: 'Checked =XLOOKUP(B4,Rates!A:A,Rates!D:D) on Sheet Facility_Pricing and copied DSCR 1.42x with Ctrl+C.',
        },
        {
          timestampMs: 32_000,
          appName: 'LoanDeskPro.exe',
          windowTitle: 'LoanDeskPro.exe v4.2 — Facility Underwriting',
          processName: 'LoanDeskPro.exe',
          uiControl: 'Button "Calculate Covenant" / txtDSCR',
          hotkey: 'Ctrl+V',
          taskbarApps,
          platformTag: 'DESKTOP APP',
          accentColor: '#2C4A6E',
          badgeText: 'CUSTOM WINFORMS .NET APP',
          badgeColor: '#B4690E',
          headline: 'LoanDeskPro.exe — Paste DSCR & Calculate Covenant',
          rows: [
            { col1: 'Facility ID', col2: 'txtFacilityId (#FAC-7741)', col3: 'LOADED' },
            { col1: 'DSCR Input Field', col2: 'Pasted from Pricing_Model_Q4.xlsm (Ctrl+V)', col3: '1.42x', highlight: true },
            { col1: 'Covenant Trigger', col2: 'Button: "Calculate Covenant" (UIA Invoke)', col3: 'CLICKED', highlight: true },
            { col1: 'Underwriting Status', col2: 'Leverage 3.1x • Senior Coverage OK', col3: 'APPROVED PREVIEW' },
          ],
          footerNote: 'Step 2: Paste DSCR into LoanDeskPro.exe v4.2 and click "Calculate Covenant".',
          label: 'LoanDeskPro.exe — Covenant Calculation (#FAC-7741)',
          markerNote: 'Switched to custom WinForms desktop app LoanDeskPro.exe, pasted DSCR via Ctrl+V, clicked "Calculate Covenant".',
        },
        {
          timestampMs: 62_000,
          appName: 'LoanDeskPro.exe',
          windowTitle: 'LoanDeskPro.exe v4.2 — Export Credit Memo PDF',
          processName: 'LoanDeskPro.exe',
          uiControl: 'Menu File -> Export PDF / CreditMemo_7741.pdf',
          hotkey: 'Ctrl+P',
          taskbarApps,
          platformTag: 'DESKTOP APP',
          accentColor: '#2C4A6E',
          badgeText: 'COVENANT RESULT VERIFIED',
          badgeColor: '#1D6F52',
          headline: 'Generate Signed CreditMemo_7741.pdf Evidence Pack',
          rows: [
            { col1: 'Covenant Rating', col2: 'Tier-A Corporate Credit (DSCR 1.42x >= 1.25x)', col3: 'PASS' },
            { col1: 'Pricing Spread', col2: 'All-In Rate 8.10% ($18.5M Facility)', col3: 'LOCKED' },
            { col1: 'Export Output', col2: 'CreditMemo_7741.pdf (4 pages, checksummed)', col3: 'SAVED', highlight: true },
            { col1: 'Print / PDF Hotkey', col2: 'Triggered Ctrl+P -> Save to Local Staging', col3: 'DONE' },
          ],
          footerNote: 'Step 3: Export CreditMemo_7741.pdf from LoanDeskPro.exe before vault archival.',
          label: 'LoanDeskPro.exe — Export CreditMemo_7741.pdf',
          markerNote: 'Verified covenant pass and exported CreditMemo_7741.pdf using Ctrl+P.',
        },
        {
          timestampMs: 90_000,
          appName: 'Windows File Explorer',
          windowTitle: 'Z:\\CreditVault\\2026\\FAC-7741 — File Explorer',
          processName: 'explorer.exe',
          uiControl: 'ListView Drop Zone Z:\\CreditVault\\',
          hotkey: 'Ctrl+S',
          taskbarApps,
          platformTag: 'DESKTOP APP',
          accentColor: '#3D4F44',
          badgeText: 'NETWORK VAULT ARCHIVAL',
          badgeColor: '#2C4A6E',
          headline: 'Archive CreditMemo_7741.pdf & Workbook to Z:\\CreditVault\\',
          rows: [
            { col1: 'Source File 1', col2: 'CreditMemo_7741.pdf (Signed Underwriting)', col3: 'ARCHIVED', highlight: true },
            { col1: 'Source File 2', col2: 'Pricing_Model_Q4.xlsm (Snapshot Copy)', col3: 'ARCHIVED' },
            { col1: 'Target Directory', col2: 'Z:\\CreditVault\\2026\\FAC-7741\\', col3: 'WRITE OK' },
            { col1: 'Retention Policy', col2: '7-Year Regulatory Credit File Lock', col3: 'APPLIED' },
          ],
          footerNote: 'Step 4: Confirm both files exist inside Z:\\CreditVault\\2026\\FAC-7741\\.',
          label: 'Windows File Explorer — Archive CreditMemo_7741.pdf to Z:\\CreditVault\\',
          markerNote: 'Moved CreditMemo_7741.pdf and Pricing_Model_Q4.xlsm snapshot into Z:\\CreditVault\\.',
        },
        {
          timestampMs: 118_000,
          appName: 'RiskGrid Desktop Client',
          windowTitle: 'RiskGrid Desktop Client — Dual-Control Sign-Off #FAC-7741',
          processName: 'RiskGridClient.exe',
          uiControl: 'Button "Submit for Dual-Control Sign-Off"',
          hotkey: 'Alt+S',
          taskbarApps,
          platformTag: 'DESKTOP APP',
          accentColor: '#9B3B2E',
          badgeText: 'DUAL-CONTROL APPROVAL GATE',
          badgeColor: '#9B3B2E',
          headline: 'Submit Facility #FAC-7741 for Credit Officer Sign-Off',
          rows: [
            { col1: 'Facility Reference', col2: '#FAC-7741 • Meridian Freight Co.', col3: '$18,500,000' },
            { col1: 'Attached Evidence', col2: 'Z:\\CreditVault\\CreditMemo_7741.pdf', col3: 'LINKED' },
            { col1: 'Approver Queue', col2: 'credit-committee@meridianbank.internal', col3: 'PENDING', highlight: true },
            { col1: 'Release Policy', col2: 'Require Checker Sign-Off before Binding Quote', col3: 'GATED', highlight: true },
          ],
          footerNote: 'Step 5: Press Alt+S to submit #FAC-7741 into RiskGrid dual-control queue.',
          label: 'RiskGrid Desktop Client — Submit #FAC-7741 for Dual-Control Sign-Off',
          markerNote: 'Submitted #FAC-7741 in RiskGrid Desktop Client for credit officer dual-control approval (Alt+S).',
        },
      ],
      transcript: [
        {
          startMs: 2_000,
          endMs: 24_000,
          text: 'Every Thursday I open Pricing_Model_Q4.xlsm in Microsoft Excel on the Facility_Pricing sheet. I check the formula =XLOOKUP(B4,Rates!A:A,Rates!D:D) in cell D8, confirm the DSCR of 1.42x in cell D12, and press Ctrl+C to copy it.',
        },
        {
          startMs: 26_000,
          endMs: 52_000,
          text: 'Next I switch to our custom LoanDeskPro.exe desktop app for Facility Underwriting. I paste the DSCR into the input field using Ctrl+V and click "Calculate Covenant" to validate the $18,500,000 facility against our 1.25x minimum.',
        },
        {
          startMs: 54_000,
          endMs: 78_000,
          text: 'Once LoanDeskPro.exe confirms the covenant pass, I press Ctrl+P to export the signed evidence pack as CreditMemo_7741.pdf.',
        },
        {
          startMs: 80_000,
          endMs: 104_000,
          text: 'Then I open Windows File Explorer and archive both CreditMemo_7741.pdf and a snapshot of Pricing_Model_Q4.xlsm into Z:\\CreditVault\\2026\\FAC-7741\\.',
        },
        {
          startMs: 106_000,
          endMs: 126_000,
          text: 'Finally I open our RiskGrid Desktop Client, attach the vault path for #FAC-7741, and press Alt+S to submit the pricing package to credit-committee@meridianbank.internal for dual-control sign-off.',
        },
      ],
    };
  }

  if (presetId === 'kyc_email_onboarding') {
    const preset = DEMO_PRESETS.find((p) => p.id === 'kyc_email_onboarding')!;
    return {
      preset,
      keyframes: [
        {
          timestampMs: 8_000,
          appName: 'Gmail',
          windowTitle: 'Corporate Onboarding Queue — New Client Packet',
          platformTag: 'EMAIL CLIENT',
          accentColor: '#2C4A6E',
          badgeText: 'KYC INTAKE • 3 PDF ATTACHMENTS',
          badgeColor: '#1D6F52',
          headline: 'Incoming Packet: Meridian Global Holdings Ltd. (KYC-2026-904)',
          rows: [
            { col1: 'From', col2: 'legal@meridianglobal.example', col3: '09:12 AM' },
            { col1: 'Certificate_of_Incorporation.pdf', col2: 'Jurisdiction: Cayman / UK', col3: '1.8 MB' },
            { col1: 'Beneficial_Owners_UBO.pdf', col2: '3 Directors (>25% equity)', col3: '940 KB', highlight: true },
            { col1: 'Board_Resolution_Signed.pdf', col2: 'Notarized Dec 2026', col3: '610 KB' },
          ],
          footerNote: 'Action: Download all 3 PDFs into KYC Vault and extract Beneficial Owner names & DOBs.',
          label: 'Gmail — Client KYC Packet Arrival (KYC-2026-904)',
          markerNote: 'Opened onboarding email with incorporation and UBO PDFs.',
        },
        {
          timestampMs: 36_000,
          appName: 'PDF / Document Vault',
          windowTitle: 'KYC Evidence Archive / 2026 / KYC-2026-904',
          platformTag: 'DESKTOP APP',
          accentColor: '#3D4F44',
          badgeText: 'UBO VERIFICATION CHECKLIST',
          badgeColor: '#B4690E',
          headline: 'Beneficial Ownership Verification — 3 Individuals Extracted',
          rows: [
            { col1: 'Director 1: Elena Vance', col2: '45% Ownership • Passport Valid', col3: 'VERIFIED' },
            { col1: 'Director 2: Tariq Al-Mansoor', col2: '35% Ownership • Passport Valid', col3: 'VERIFIED' },
            { col1: 'Director 3: Viktor K. Petrov', col2: '20% Ownership • Missing Proof of Address', col3: 'MISSING DOC', highlight: true },
            { col1: 'Corporate Registry Match', col2: 'Registration #CR-778214', col3: 'MATCHED' },
          ],
          footerNote: 'Gap found: Missing utility/bank proof of address (<90 days) for Director 3.',
          label: 'PDF Vault — Beneficial Ownership & Document Completeness Check',
          markerNote: 'Verified PDFs; noticed missing proof-of-address document.',
        },
        {
          timestampMs: 74_000,
          appName: 'Compliance & Sanctions Portal',
          windowTitle: 'OFAC / EU / UN Global Sanctions & PEP Screening',
          platformTag: 'WEB PORTAL',
          accentColor: '#9B3B2E',
          badgeText: '1 POTENTIAL PEP NAME MATCH (84%)',
          badgeColor: '#9B3B2E',
          headline: 'Sanctions & PEP Screening Result — Batch KYC-2026-904',
          rows: [
            { col1: 'Meridian Global Holdings Ltd.', col2: 'OFAC / EU / UN Entity Watchlist', col3: 'CLEAR (0%)' },
            { col1: 'Elena Vance', col2: 'Global PEP & Adverse Media', col3: 'CLEAR (0%)' },
            { col1: 'Viktor K. Petrov', col2: 'PEP Watchlist Fuzzy Match', col3: '84% REVIEW', highlight: true },
            { col1: 'Risk Rating Preview', col2: 'High-Risk Jurisdiction + Missing POA', col3: 'ENHANCED DD', highlight: true },
          ],
          footerNote: 'Policy rule: Any screening score >= 80% requires Tier-2 AML Officer review.',
          label: 'Sanctions Screening Portal — 84% Fuzzy PEP Match Flagged',
          markerNote: 'Ran entity and UBO screening; flagged 84% PEP hit for enhanced due diligence.',
        },
        {
          timestampMs: 106_000,
          appName: 'Salesforce / CRM',
          windowTitle: 'Onboarding Case #KYC-2026-904 — Draft Client Request',
          platformTag: 'WEB PORTAL',
          accentColor: '#1D6F52',
          badgeText: 'AWAITING COMPLIANCE SIGN-OFF',
          badgeColor: '#2C4A6E',
          headline: 'CRM Case Updated to "Enhanced Due Diligence" & Follow-Up Drafted',
          rows: [
            { col1: 'CRM Stage', col2: 'Onboarding → Enhanced DD Hold', col3: 'UPDATED' },
            { col1: 'Assigned Reviewer', col2: 'aml-desk@meridianbank.example', col3: 'TIER-2 AML' },
            { col1: 'Client Follow-Up Draft', col2: 'Request Proof of Address for Dir. 3', col3: 'DRAFT READY', highlight: true },
            { col1: 'Approval Gate', col2: 'Hold external email until AML Officer approves', col3: 'LOCKED' },
          ],
          footerNote: 'Never send client outreach mentioning PEP/sanctions hits — request missing documents only.',
          label: 'Salesforce CRM — Stage Update & Client Follow-Up Draft',
          markerNote: 'Updated CRM stage and prepared compliant client follow-up draft.',
        },
      ],
      transcript: [
        {
          startMs: 2_000,
          endMs: 24_000,
          text: 'Every morning I open Gmail and look for new corporate onboarding packets. Here we received KYC-2026-904 from Meridian Global Holdings with three PDF attachments.',
        },
        {
          startMs: 26_000,
          endMs: 56_000,
          text: 'I archive all PDFs into our PDF Document Vault and check every beneficial owner above 20 percent equity. Notice that Director 3 is missing a proof of address dated within 90 days.',
        },
        {
          startMs: 58_000,
          endMs: 88_000,
          text: 'Next I open the Sanctions Screening Portal and screen the company and all three directors. Whenever a fuzzy PEP or sanctions match scores 80 percent or higher, we must flag it for Enhanced Due Diligence and notify aml-desk@meridianbank.example.',
        },
        {
          startMs: 90_000,
          endMs: 116_000,
          text: 'Finally I update Salesforce CRM to Enhanced DD Hold and draft a polite follow-up email to legal@meridianglobal.example asking only for the missing proof of address — never mention internal screening hits, and always pause for compliance approval before sending.',
        },
      ],
    };
  }

  if (presetId === 'mobile_expense_approval') {
    const preset = DEMO_PRESETS.find((p) => p.id === 'mobile_expense_approval')!;
    return {
      preset,
      keyframes: [
        {
          timestampMs: 7_000,
          appName: 'Mobile Approval App',
          windowTitle: 'Corporate Card Queue (4 Pending)',
          platformTag: 'MOBILE APP',
          accentColor: '#2C4A6E',
          badgeText: 'POLICY ALERT • OVER $2,500',
          badgeColor: '#B4690E',
          headline: 'Expense #EXP-5521 — Grand Meridian Hotel',
          rows: [
            { col1: 'Employee', col2: 'Marcus Reed (VP Sales)', col3: 'EMEA' },
            { col1: 'Merchant & Amount', col2: 'Grand Meridian London • 4 Nights', col3: '$3,480.00', highlight: true },
            { col1: 'Receipt Image', col2: 'Summary folio attached (no itemization)', col3: 'INCOMPLETE', highlight: true },
            { col1: 'Policy Cap', col2: 'Executive Travel Limit: $2,500', col3: '+$980 OVER' },
          ],
          footerNote: 'Tap Hold & Inspect in NetSuite ERP before approving mobile card settlement.',
          label: 'Mobile Approval App — Flagged $3,480 Expense (#EXP-5521)',
          markerNote: 'Opened mobile expense approval app; spotted unitemized $3,480 hotel charge.',
        },
        {
          timestampMs: 34_000,
          appName: 'SAP / NetSuite ERP',
          windowTitle: 'Corporate Card Ledger — Cost Center 4100',
          platformTag: 'DESKTOP APP',
          accentColor: '#3D4F44',
          badgeText: 'BUDGET VARIANCE CHECK',
          badgeColor: '#1D6F52',
          headline: 'NetSuite ERP Vendor & Quarter-to-Date Spend Verification',
          rows: [
            { col1: 'Expense Reference', col2: 'EXP-5521 • Corp Amex Ending 4491', col3: '$3,480.00' },
            { col1: 'Duplicate Charge Check', col2: 'Last 30 days at Grand Meridian', col3: 'NO DUPLICATE' },
            { col1: 'Pre-Approved Travel ID', col2: 'TRV-2026-881 (Cap: $2,500)', col3: 'EXCEEDED', highlight: true },
            { col1: 'Department Budget Remaining', col2: 'Q4 EMEA Travel Allocation', col3: '$14,200.00' },
          ],
          footerNote: 'Confirmed genuine charge, no duplicate, but exceeds pre-approved travel cap by $980.',
          label: 'NetSuite ERP — Cost Center & Duplicate Verification',
          markerNote: 'Verified no duplicate in NetSuite ERP and checked pre-approved travel cap.',
        },
        {
          timestampMs: 62_000,
          appName: 'Microsoft Excel',
          windowTitle: 'Q4_Expense_Policy_Audit.xlsx — Exceptions Tab',
          platformTag: 'SPREADSHEET',
          accentColor: '#1D6F52',
          badgeText: '1 EXCEPTION LOGGED',
          badgeColor: '#B4690E',
          headline: 'Corporate Card Policy Reconciliation Sheet',
          rows: [
            { col1: 'EXP-5519 • Air France', col2: 'Itemized Receipt • Within Cap', col3: '$1,120 PASS' },
            { col1: 'EXP-5520 • Client Dinner', col2: 'Attendees Listed • Within Cap', col3: '$410 PASS' },
            { col1: 'EXP-5521 • Grand Meridian', col2: 'Missing Itemized Folio • +$980 Over', col3: 'HOLD / ESCALATE', highlight: true },
            { col1: 'Policy Threshold', col2: 'Require CFO/Dept Head approval > $2,500', col3: '$2,500 CAP' },
          ],
          footerNote: 'Logged exception variance of $980 into Q4_Expense_Policy_Audit.xlsx.',
          label: 'Microsoft Excel — Policy Exception Audit Entry',
          markerNote: 'Logged $980 policy overage and missing itemized receipt in Excel audit workbook.',
        },
        {
          timestampMs: 88_000,
          appName: 'Slack / Microsoft Teams',
          windowTitle: '#finance-approvals & Controller Notification',
          platformTag: 'DESKTOP APP',
          accentColor: '#4A3F5C',
          badgeText: 'APPROVAL REQUEST READY',
          badgeColor: '#2C4A6E',
          headline: 'Exception Notice Drafted for Department Head & Employee',
          rows: [
            { col1: 'Teams Channel', col2: '#finance-expense-exceptions', col3: 'READY' },
            { col1: 'Escalation Email', col2: 'finance-controller@company.example', col3: 'CC APPLIED' },
            { col1: 'Required Employee Action', col2: 'Upload itemized hotel bill within 48h', col3: 'REQUESTED', highlight: true },
            { col1: 'Mobile Approval Status', col2: 'Held Pending Controller Sign-Off', col3: 'PAUSED' },
          ],
          footerNote: 'Wait for Finance Controller approval before rejecting or releasing payment on mobile.',
          label: 'Teams & Email — Exception Escalation Notice',
          markerNote: 'Prepared exception alert for department head and itemized receipt request.',
        },
      ],
      transcript: [
        {
          startMs: 2_000,
          endMs: 24_000,
          text: 'I start on the Mobile Approval App to clear pending corporate card expenses. Expense EXP-5521 for $3,480 at Grand Meridian Hotel jumped out because it exceeds our $2,500 travel cap and lacks an itemized hotel folio.',
        },
        {
          startMs: 26_000,
          endMs: 52_000,
          text: 'I switch to NetSuite ERP on my desktop to check for duplicate card charges and verify the pre-approved travel request TRV-2026-881. No duplicate exists, but it is $980 over the pre-approved cap.',
        },
        {
          startMs: 54_000,
          endMs: 76_000,
          text: 'Next I log the variance in Q4_Expense_Policy_Audit.xlsx inside Microsoft Excel. Anything over $2,500 or missing an itemized receipt cannot be auto-approved.',
        },
        {
          startMs: 78_000,
          endMs: 95_000,
          text: 'Finally I post a summary to Microsoft Teams and prepare an escalation notice to finance-controller@company.example requesting the itemized folio within 48 hours, holding the mobile approval until the controller signs off.',
        },
      ],
    };
  }

  // Default: bank_wire_ops (Flagship Multi-Platform Bank Operations Demo)
  const preset = DEMO_PRESETS.find((p) => p.id === 'bank_wire_ops')!;
  return {
    preset,
    keyframes: [
      {
        timestampMs: 8_000,
        appName: 'Outlook Desktop',
        windowTitle: 'Treasury Wire Alerts — Inbox (1 Unread)',
        platformTag: 'EMAIL CLIENT',
        accentColor: '#2C4A6E',
        badgeText: 'SWIFT MT103 SETTLEMENT ALERT',
        badgeColor: '#9B3B2E',
        headline: 'Alert: Unreconciled Cross-Border Wire #WR-88412 ($42,500.00 Variance)',
        rows: [
          { col1: 'From', col2: 'swift-gateway@treasury-ops.example', col3: '08:47 AM' },
          { col1: 'Wire Reference', col2: 'WR-88412 • Counterparty: Apex Industrial GmbH', col3: 'EUR→USD' },
          { col1: 'Settlement Discrepancy', col2: 'Instructed $482,500 vs Settled $440,000', col3: '-$42,500.00', highlight: true },
          { col1: 'Cutoff Window', col2: 'Fedwire Same-Day Value Cutoff', col3: '16:30 EST' },
        ],
        footerNote: 'Step 1: Copy Wire Reference WR-88412 and verify Nostro ledger entry in CoreBank Desktop.',
        label: 'Outlook Desktop — SWIFT MT103 Wire Variance Alert (#WR-88412)',
        markerNote: 'Opened urgent SWIFT wire discrepancy email showing -$42,500 variance.',
      },
      {
        timestampMs: 36_000,
        appName: 'CoreBank Desktop',
        windowTitle: 'CoreBank Terminal v8.4 — Nostro Settlement Ledger',
        platformTag: 'DESKTOP APP',
        accentColor: '#1D6F52',
        badgeText: 'LEDGER MISMATCH CONFIRMED',
        badgeColor: '#B4690E',
        headline: 'Nostro Account Lookup — Batch #BATCH-2026-1225 / Ref WR-88412',
        rows: [
          { col1: 'Core Ledger Debit', col2: 'Account ****8810 • Value Date 2026-12-25', col3: '$482,500.00' },
          { col1: 'Correspondent Credit', col2: 'Deutsche Nostro DE89...13000', col3: '$440,000.00', highlight: true },
          { col1: 'Unexplained Shortfall', col2: 'No FX fee code attached to MT103', col3: '-$42,500.00', highlight: true },
          { col1: 'Beneficiary Status', col2: 'Apex Industrial GmbH • Pending Release', col3: 'HELD' },
        ],
        footerNote: 'Step 2: Confirmed $42,500 shortfall in CoreBank Desktop without corresponding FX fee entry.',
        label: 'CoreBank Desktop — Nostro Ledger Verification (#WR-88412)',
        markerNote: 'Looked up wire WR-88412 in CoreBank Desktop and confirmed -$42,500 shortfall.',
      },
      {
        timestampMs: 68_000,
        appName: 'Microsoft Excel',
        windowTitle: 'Daily_Wire_Recon_Dec25.xlsx — Sheet: Nostro_Variances',
        platformTag: 'SPREADSHEET',
        accentColor: '#1D6F52',
        badgeText: 'EXCEEDS $10,000 COMPLIANCE CAP',
        badgeColor: '#9B3B2E',
        headline: 'Daily Wire Reconciliation Workbook — Discrepancy Highlighted',
        rows: [
          { col1: 'WR-88410 • Nordic Shipping', col2: 'Core $125,000 | Nostro $125,000', col3: '$0.00 OK' },
          { col1: 'WR-88411 • Atlas Pharma', col2: 'Core $64,200 | Nostro $64,200', col3: '$0.00 OK' },
          { col1: 'WR-88412 • Apex Industrial', col2: 'Core $482,500 | Nostro $440,000', col3: '-$42,500 FLAG', highlight: true },
          { col1: 'Policy Threshold Check', col2: 'Mandatory Tier-2 Escalation > $10,000', col3: 'BREACHED', highlight: true },
        ],
        footerNote: 'Step 3: Variance -$42,500 exceeds $10,000 threshold → must file Compliance Exception Case.',
        label: 'Microsoft Excel — Daily Wire Reconciliation (-$42,500 Variance)',
        markerNote: 'Updated Daily_Wire_Recon_Dec25.xlsx; variance exceeded $10,000 escalation policy.',
      },
      {
        timestampMs: 102_000,
        appName: 'Compliance & Sanctions Portal',
        windowTitle: 'Enterprise Ops Governance — New Exception Ticket #EXC-4491',
        platformTag: 'WEB PORTAL',
        accentColor: '#9B3B2E',
        badgeText: 'TIER-2 COMPLIANCE TICKET DRAFT',
        badgeColor: '#9B3B2E',
        headline: 'Exception Case #EXC-4491 — Cross-Border Wire Shortfall',
        rows: [
          { col1: 'Ticket Category', col2: 'Cross-Border Settlement Discrepancy', col3: 'HIGH PRIORITY' },
          { col1: 'Linked Wire & Batch', col2: 'WR-88412 • BATCH-2026-1225', col3: '$42,500.00', highlight: true },
          { col1: 'Evidence Attached', col2: 'Daily_Wire_Recon_Dec25.xlsx + Ledger PDF', col3: 'ATTACHED' },
          { col1: 'Dual-Control Sign-Off', col2: 'Requires Operations Officer Approval', col3: 'PENDING' },
        ],
        footerNote: 'Step 4: Ticket fields populated in Compliance Portal; ready for dual-control verification.',
        label: 'Compliance Portal — Exception Case #EXC-4491 Prepared',
        markerNote: 'Drafted Tier-2 Compliance exception ticket EXC-4491 with workbook evidence.',
      },
      {
        timestampMs: 132_000,
        appName: 'Outlook Desktop',
        windowTitle: 'Draft Escalation — Dual-Control Wire Hold Notice',
        platformTag: 'EMAIL CLIENT',
        accentColor: '#2C4A6E',
        badgeText: 'DUAL-CONTROL APPROVAL REQUIRED',
        badgeColor: '#B4690E',
        headline: 'Escalation Draft to Compliance & Treasury Desk',
        rows: [
          { col1: 'To', col2: 'wire-compliance@meridianbank.example', col3: 'PRIMARY' },
          { col1: 'CC', col2: 'treasury-head@meridianbank.example', col3: 'DUAL CONTROL' },
          { col1: 'Subject', col2: '[URGENT] Wire WR-88412 Variance (-$42,500) — Case EXC-4491', col3: 'DRAFTED', highlight: true },
          { col1: 'Release Policy', col2: 'Pause for Maker-Checker Officer Sign-Off before Send', col3: 'GATED' },
        ],
        footerNote: 'Step 5: Never dispatch wire escalations without dual-control officer approval.',
        label: 'Outlook Desktop — Escalation Email Draft Awaiting Dual-Control',
        markerNote: 'Drafted formal escalation email to wire-compliance@meridianbank.example awaiting approval.',
      },
    ],
    transcript: [
      {
        startMs: 2_000,
        endMs: 24_000,
        text: 'First thing every weekday morning, I check Outlook Desktop for SWIFT MT103 settlement alerts. Today we have an urgent discrepancy on wire WR-88412 for Apex Industrial GmbH showing a $42,500 variance.',
      },
      {
        startMs: 26_000,
        endMs: 54_000,
        text: 'I copy reference WR-88412 into CoreBank Desktop to inspect the Nostro settlement ledger. Sure enough, we debited $482,500 on batch BATCH-2026-1225, but only $440,000 settled at the correspondent bank with no FX fee code attached.',
      },
      {
        startMs: 56_000,
        endMs: 84_000,
        text: 'Next I open Daily_Wire_Recon_Dec25.xlsx in Microsoft Excel and reconcile the batch rows. Our bank operations policy is strict: any wire discrepancy over $10,000 cannot be cleared locally and must be escalated to Tier-2 Compliance before the 4:30 PM Fedwire cutoff.',
      },
      {
        startMs: 86_000,
        endMs: 116_000,
        text: 'So I switch to the Compliance Web Portal and draft exception case EXC-4491 with the wire reference, counterparty name, and reconciliation workbook attached.',
      },
      {
        startMs: 118_000,
        endMs: 140_000,
        text: 'Finally I return to Outlook Desktop to draft a formal escalation email to wire-compliance@meridianbank.example and CC treasury-head@meridianbank.example. Because this affects a live wire hold, we always require dual-control officer approval before sending.',
      },
    ],
  };
}

export async function createDemoSession(
  db: ClonerDatabase,
  presetId: DemoPresetInfo['id']
): Promise<RecordingSession> {
  const def = getDemoDefinition(presetId);

  const session = await db.createSession({
    title: def.preset.title,
    description: def.preset.description,
    platform: def.preset.platform,
    stage: 'capture',
    status: 'captured',
    durationMs: def.preset.durationSec * 1000,
  });

  // 1. Generate and persist real crisp SVG keyframe files
  const keyframeUrls: string[] = [];
  for (let idx = 0; idx < def.keyframes.length; idx++) {
    const kf = def.keyframes[idx];
    const svgContent = renderMockScreenSvg(kf);
    const filename = `${session.id}_kf_${idx + 1}.svg`;
    const filePath = path.join(db.uploadsDir, filename);
    fs.writeFileSync(filePath, svgContent, 'utf8');
    const url = `/uploads/${filename}`;
    keyframeUrls.push(url);

    await db.addMediaAsset({
      sessionId: session.id,
      kind: 'keyframe',
      filename,
      originalName: `keyframe-${idx + 1}-${kf.appName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.svg`,
      mimeType: 'image/svg+xml',
      sizeBytes: Buffer.byteLength(svgContent, 'utf8'),
      url,
      timestampMs: kf.timestampMs,
      label: kf.label,
    });

    await db.addStepMarker({
      sessionId: session.id,
      timestampMs: kf.timestampMs,
      label: kf.label,
      note: kf.markerNote,
      appContext: kf.appName,
      windowTitle: kf.windowTitle,
      processName: kf.processName,
      uiControl: kf.uiControl,
      hotkey: kf.hotkey,
      keyframeUrl: url,
    });
  }

  // 2. Generate and persist real playable PCM WAV narration audio
  const wavBuffer = generateStudioNarrationWav(8);
  const wavFilename = `${session.id}_narration.wav`;
  const wavPath = path.join(db.uploadsDir, wavFilename);
  fs.writeFileSync(wavPath, wavBuffer);

  await db.addMediaAsset({
    sessionId: session.id,
    kind: 'voice_audio',
    filename: wavFilename,
    originalName: `${presetId}_voice_narration.wav`,
    mimeType: 'audio/wav',
    sizeBytes: wavBuffer.length,
    url: `/uploads/${wavFilename}`,
    durationMs: def.preset.durationSec * 1000,
    timestampMs: 0,
    label: 'Operator Voice Narration Track',
  });

  // 3. Persist timestamped transcript segments
  await db.addTranscriptSegments(
    session.id,
    def.transcript.map((seg) => ({
      startMs: seg.startMs,
      endMs: seg.endMs,
      text: seg.text,
      speaker: 'user' as const,
      source: 'demo' as const,
    }))
  );

  // Ensure session stays cleanly in capture / captured ready for 1-click analysis
  return (await db.updateSession(session.id, {
    stage: 'capture',
    status: 'captured',
    durationMs: def.preset.durationSec * 1000,
  }))!;
}
