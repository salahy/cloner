import { useCallback, useState } from 'react';
import {
  AlertTriangle,
  AppWindow,
  Calculator,
  Check,
  CheckCircle2,
  ClipboardCopy,
  ClipboardPaste,
  FileSpreadsheet,
  Globe,
  Mail,
  Search,
  Send,
  ShieldAlert,
  Terminal,
} from 'lucide-react';

export type OpsAppId =
  | 'outlook'
  | 'corebank'
  | 'excel'
  | 'loandesk'
  | 'compliance';

export interface PracticeActionEvent {
  actionLabel: string;
  appName: string;
  narrationSuggestion: string;
  snapshotDataUrl: string;
  snapshotBlob: Blob | null;
  windowTitle?: string;
  processName?: string;
  uiControl?: string;
  hotkey?: string;
}

export interface PracticeWorkspaceProps {
  isRecording: boolean;
  onActionCaptured: (event: PracticeActionEvent) => void;
}

interface SnapshotState {
  appId: OpsAppId;
  appTitle: string;
  actionLabel: string;
  copiedRef: boolean;
  holdPlaced: boolean;
  varianceLogged: boolean;
  dscrCopied: boolean;
  covenantPasted: boolean;
  covenantStaged: boolean;
  complianceCaseId: string | null;
  escalationSent: boolean;
}

const EMAILS = [
  {
    id: 'wire-4092',
    sender: 'Treasury Wire Desk',
    from: 'wire-alerts@meridian-ops.bank',
    time: '09:14',
    subject: 'URGENT: Wire Batch #WB-4092 Discrepancy — Meridian Capital ($42,500)',
    urgent: true,
    body: `Operations Team,\n\nIncoming Fedwire batch #WB-4092 for client Meridian Capital LLC (Account ACC-884120) settled with an unexplained variance.\n\n• Expected Instruction: $425,000.00\n• Settled CoreBank Credit: $382,500.00\n• Net Discrepancy: -$42,500.00\n\nPlease verify CoreBank ledger status, confirm the variance in the daily Excel Recon workbook, log a Tier-2 Maker-Checker case in the Compliance Portal (threshold > $25,000), and reply with the Case ID before 11:00 AM cutoff.`,
  },
  {
    id: 'swift-98211',
    sender: 'SWIFT Gateway',
    from: 'mt103@swift-bridge.internal',
    time: '08:52',
    subject: 'MT103 Settlement Confirmed — Apex Logistics (#WB-4091)',
    urgent: false,
    body: `Settlement notice:\n\nWire batch #WB-4091 for Apex Logistics ($94,200.00) matched Nostro feed with $0.00 variance. No manual intervention required.`,
  },
  {
    id: 'eod-nostro',
    sender: 'Nostro Reconciliation',
    from: 'nostro-eod@internal.bank',
    time: '08:15',
    subject: 'Morning Nostro Open Items Summary — 1 Exception Pending',
    urgent: false,
    body: `Summary for today's settlement cycle:\n\n• 412 wires auto-matched\n• 1 exception requires manual operations review (#WB-4092, -$42,500.00)`,
  },
];

const APP_DOCK: Array<{
  id: OpsAppId;
  name: string;
  platform: string;
  icon: typeof Mail;
}> = [
  { id: 'outlook', name: 'Outlook Desktop', platform: 'Desktop', icon: Mail },
  {
    id: 'corebank',
    name: 'CoreBank Ledger',
    platform: 'Terminal',
    icon: Terminal,
  },
  {
    id: 'excel',
    name: 'Recon Sheet (Excel)',
    platform: 'Spreadsheet',
    icon: FileSpreadsheet,
  },
  {
    id: 'loandesk',
    name: 'LoanDeskPro.exe',
    platform: 'Custom .exe',
    icon: AppWindow,
  },
  {
    id: 'compliance',
    name: 'Compliance Portal',
    platform: 'Web App',
    icon: ShieldAlert,
  },
];

function renderAppSnapshotCanvas(
  snap: SnapshotState
): Promise<{ dataUrl: string; blob: Blob | null }> {
  const canvas = document.createElement('canvas');
  canvas.width = 960;
  canvas.height = 540;
  const ctx = canvas.getContext('2d');

  if (!ctx) {
    return Promise.resolve({ dataUrl: '', blob: null });
  }

  // Warm paper desktop frame
  ctx.fillStyle = '#F6F5F1';
  ctx.fillRect(0, 0, 960, 540);

  // Dark desktop window chrome bar
  ctx.fillStyle = '#181816';
  ctx.fillRect(0, 0, 960, 44);

  // Window controls
  ctx.fillStyle = '#D9381E';
  ctx.beginPath();
  ctx.arc(24, 22, 5.5, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#55544E';
  ctx.beginPath();
  ctx.arc(42, 22, 5.5, 0, Math.PI * 2);
  ctx.fill();
  ctx.beginPath();
  ctx.arc(60, 22, 5.5, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = '#F6F5F1';
  ctx.font = '600 14px monospace';
  ctx.fillText(snap.appTitle, 84, 27);

  ctx.fillStyle = '#B6B3A8';
  ctx.font = '500 12px monospace';
  ctx.fillText('ECHOFORM DESKTOP CAPTURE', 752, 27);

  // Sub-header strip
  ctx.fillStyle = '#ECEAE3';
  ctx.fillRect(0, 44, 960, 38);
  ctx.fillStyle = '#4C4B46';
  ctx.font = '600 11.5px sans-serif';
  ctx.fillText(
    'Outlook Desktop   |   CoreBank Ledger   |   Pricing_Model_Q4.xlsm (Excel)   |   LoanDeskPro.exe   |   Compliance Portal',
    24,
    67
  );

  // Main surface card (leave room for action stamp + Windows taskbar)
  ctx.fillStyle = '#FFFFFF';
  ctx.strokeStyle = '#D9D6CC';
  ctx.lineWidth = 1.5;
  ctx.fillRect(28, 98, 904, 336);
  ctx.strokeRect(28, 98, 904, 336);

  if (snap.appId === 'outlook') {
    // Split inbox sidebar
    ctx.fillStyle = '#FAF9F6';
    ctx.fillRect(29, 99, 250, 334);
    ctx.strokeStyle = '#E6E4DC';
    ctx.beginPath();
    ctx.moveTo(279, 99);
    ctx.lineTo(279, 433);
    ctx.stroke();

    ctx.fillStyle = '#2C4A6E';
    ctx.fillRect(29, 99, 4, 82);
    ctx.fillStyle = '#171715';
    ctx.font = '700 13px sans-serif';
    ctx.fillText('Treasury Wire Desk', 45, 128);
    ctx.font = '500 12px sans-serif';
    ctx.fillStyle = '#4C4B46';
    ctx.fillText('URGENT: Wire Batch #WB-4092', 45, 150);
    ctx.fillText('Discrepancy (-$42,500.00)', 45, 168);

    ctx.fillStyle = '#78766E';
    ctx.fillText('SWIFT Gateway · #WB-4091', 45, 214);
    ctx.fillText('Nostro EOD Summary', 45, 254);

    // Reading pane
    ctx.fillStyle = '#171715';
    ctx.font = '700 18px sans-serif';
    ctx.fillText(
      'URGENT: Wire Batch #WB-4092 — Meridian Capital ($42,500)',
      305,
      140
    );
    ctx.fillStyle = '#78766E';
    ctx.font = '500 12px monospace';
    ctx.fillText(
      'From: wire-alerts@meridian-ops.bank  |  Account: ACC-884120',
      305,
      164
    );

    ctx.fillStyle = '#4C4B46';
    ctx.font = '400 14px sans-serif';
    ctx.fillText('Expected Instruction:   $425,000.00', 305, 210);
    ctx.fillText('Settled Credit:         $382,500.00', 305, 236);
    ctx.fillStyle = '#D9381E';
    ctx.font = '700 14px sans-serif';
    ctx.fillText('Net Variance:           -$42,500.00  (Tier-2 Maker-Checker)', 305, 264);

    if (snap.copiedRef) {
      ctx.fillStyle = '#E6F4EE';
      ctx.fillRect(305, 296, 320, 34);
      ctx.fillStyle = '#1D6F52';
      ctx.font = '600 13px monospace';
      ctx.fillText('CLIPBOARD: WB-4092 / ACC-884120', 318, 318);
    }
    if (snap.escalationSent) {
      ctx.fillStyle = '#E6F4EE';
      ctx.fillRect(305, 344, 430, 36);
      ctx.fillStyle = '#1D6F52';
      ctx.font = '700 13px sans-serif';
      ctx.fillText('SENT: Escalation reply dispatched to Treasury Supervisor', 318, 367);
    }
  } else if (snap.appId === 'corebank') {
    ctx.fillStyle = '#171715';
    ctx.font = '700 17px monospace';
    ctx.fillText('COREBANK DESKTOP TERMINAL // WIRE LEDGER LOOKUP', 52, 138);

    ctx.fillStyle = '#FAF9F6';
    ctx.fillRect(52, 158, 856, 38);
    ctx.strokeStyle = '#D9D6CC';
    ctx.strokeRect(52, 158, 856, 38);
    ctx.fillStyle = '#171715';
    ctx.font = '600 13px monospace';
    ctx.fillText('QUERY: WB-4092  |  ACCOUNT: ACC-884120 (Meridian Capital LLC)', 68, 182);

    // Table rows
    ctx.fillStyle = '#78766E';
    ctx.font = '600 12px monospace';
    ctx.fillText('WIRE REF      CLIENT                EXPECTED       SETTLED        STATUS', 62, 228);

    ctx.fillStyle = snap.holdPlaced ? '#E6F4EE' : '#FDF3E4';
    ctx.fillRect(52, 242, 856, 48);
    ctx.fillStyle = '#171715';
    ctx.font = '600 14px monospace';
    ctx.fillText(
      `WB-4092       Meridian Capital      $425,000.00    $382,500.00    ${
        snap.holdPlaced ? 'HOLD_PLACED' : 'PENDING_HOLD'
      }`,
      62,
      272
    );

    ctx.fillStyle = '#4C4B46';
    ctx.font = '500 13px monospace';
    ctx.fillText('WB-4091       Apex Logistics        $94,200.00     $94,200.00     SETTLED', 62, 322);
    ctx.fillText('WB-4090       Northstar Imports     $128,400.00    $128,400.00    SETTLED', 62, 358);
  } else if (snap.appId === 'excel') {
    ctx.fillStyle = '#FAF9F6';
    ctx.fillRect(29, 99, 902, 38);
    ctx.fillStyle = '#1D6F52';
    ctx.font = '700 12.5px monospace';
    ctx.fillText(
      'fx  =XLOOKUP(B4,Rates!A:A,Rates!D:D)   //  Pricing_Model_Q4.xlsm',
      48,
      123
    );

    ctx.fillStyle = '#78766E';
    ctx.font = '600 11.5px monospace';
    ctx.fillText(
      'ROW  BATCH     COUNTERPARTY        DSCR     SPREAD     VARIANCE     FLAG',
      48,
      168
    );

    const rows = [
      ['2', 'WB-4090', 'Northstar Imports', '1.62x', '+185 bps', '$0.00', 'MATCHED', false],
      ['3', 'WB-4091', 'Apex Logistics', '1.48x', '+210 bps', '$0.00', 'MATCHED', false],
      [
        '4',
        'WB-4092',
        'Meridian Capital',
        '1.34x',
        '+265 bps',
        '-$42,500',
        snap.varianceLogged ? 'LOGGED_AUDIT' : 'DISCREPANCY',
        true,
      ],
      ['5', 'WB-4093', 'Harborview Trust', '1.71x', '+160 bps', '$0.00', 'MATCHED', false],
    ] as const;

    rows.forEach((row, idx) => {
      const y = 206 + idx * 44;
      if (row[7]) {
        ctx.fillStyle = snap.varianceLogged ? '#E6F4EE' : '#FCEBE8';
        ctx.fillRect(42, y - 24, 876, 36);
      }
      ctx.fillStyle = row[7] ? (snap.varianceLogged ? '#1D6F52' : '#D9381E') : '#171715';
      ctx.font = row[7] ? '700 12.5px monospace' : '500 12.5px monospace';
      ctx.fillText(
        `${row[0]}    ${row[1]}   ${row[2].padEnd(19)} ${row[3].padEnd(8)} ${row[4].padEnd(10)} ${row[5].padEnd(12)} ${row[6]}`,
        48,
        y
      );
    });

    if (snap.dscrCopied) {
      ctx.fillStyle = '#EAF0F7';
      ctx.fillRect(48, 376, 470, 34);
      ctx.fillStyle = '#2C4A6E';
      ctx.font = '700 12px monospace';
      ctx.fillText('CTRL+C COPIED: DSCR=1.34x | SPREAD=+265bps | FAC-7741', 62, 397);
    }
  } else if (snap.appId === 'loandesk') {
    // Classic WinForms custom .exe chrome inside desktop viewport
    ctx.fillStyle = '#2C4A6E';
    ctx.fillRect(29, 99, 902, 32);
    ctx.fillStyle = '#FFFFFF';
    ctx.font = '700 12.5px monospace';
    ctx.fillText('LoanDeskPro.exe v4.2 — Facility Underwriting #FAC-7741', 46, 119);
    ctx.fillStyle = '#DCE6F2';
    ctx.fillText('_   □   ×', 856, 119);

    ctx.fillStyle = '#ECEAE3';
    ctx.fillRect(29, 131, 902, 26);
    ctx.fillStyle = '#4C4B46';
    ctx.font = '500 11.5px sans-serif';
    ctx.fillText('File   Facility   Covenants   Pricing   Underwrite   Export   Help', 46, 148);

    // WinForms grouped panels
    ctx.fillStyle = '#FAF9F6';
    ctx.fillRect(52, 176, 405, 176);
    ctx.strokeStyle = '#C2BEB2';
    ctx.strokeRect(52, 176, 405, 176);
    ctx.fillStyle = '#171715';
    ctx.font = '700 12.5px monospace';
    ctx.fillText('FACILITY DETAILS [WINFORMS UIA]', 68, 200);
    ctx.font = '500 12.5px monospace';
    ctx.fillStyle = '#4C4B46';
    ctx.fillText('Facility ID:   FAC-7741', 68, 232);
    ctx.fillText('Borrower:      Meridian Capital LLC', 68, 258);
    ctx.fillText('Linked Batch:  WB-4092 (ACC-884120)', 68, 284);
    ctx.fillText('Min DSCR:      1.25x  (Policy Tier 2)', 68, 310);

    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(482, 176, 424, 176);
    ctx.strokeStyle = snap.covenantStaged ? '#1D6F52' : '#C2BEB2';
    ctx.strokeRect(482, 176, 424, 176);
    ctx.fillStyle = '#171715';
    ctx.font = '700 12.5px monospace';
    ctx.fillText('COVENANT INPUTS (PASTE FROM EXCEL)', 498, 200);
    ctx.font = '600 13px monospace';
    ctx.fillStyle = snap.covenantPasted ? '#2C4A6E' : '#78766E';
    ctx.fillText(
      `DSCR Ratio:     ${snap.covenantPasted ? '1.34x (Ctrl+V)' : '— pending paste —'}`,
      498,
      238
    );
    ctx.fillText(
      `Quoted Spread:  ${snap.covenantPasted ? '+265 bps (XLOOKUP)' : '— pending paste —'}`,
      498,
      268
    );
    ctx.fillStyle = snap.covenantStaged ? '#1D6F52' : '#B4690E';
    ctx.fillText(
      `Covenant Gate:  ${snap.covenantStaged ? 'PASS — STAGED FOR COMMITTEE' : 'AWAITING CALCULATION'}`,
      498,
      308
    );

    if (snap.covenantStaged) {
      ctx.fillStyle = '#E6F4EE';
      ctx.fillRect(52, 370, 854, 40);
      ctx.strokeStyle = '#1D6F52';
      ctx.strokeRect(52, 370, 854, 40);
      ctx.fillStyle = '#1D6F52';
      ctx.font = '700 13px monospace';
      ctx.fillText(
        'STAGED: Covenant Headroom +0.09x (+7.2%) · Queued for Underwriting Committee',
        68,
        395
      );
    }
  } else {
    ctx.fillStyle = '#ECEAE3';
    ctx.fillRect(29, 99, 902, 34);
    ctx.fillStyle = '#4C4B46';
    ctx.font = '500 12px monospace';
    ctx.fillText('https://compliance.internal.bank/cases/maker-checker/new', 48, 121);

    ctx.fillStyle = '#171715';
    ctx.font = '700 18px sans-serif';
    ctx.fillText('Maker-Checker Wire Exception Portal', 52, 170);

    ctx.fillStyle = '#4C4B46';
    ctx.font = '500 14px monospace';
    ctx.fillText('Wire Batch Ref:   WB-4092 (ACC-884120)', 52, 212);
    ctx.fillText('Discrepancy:      -$42,500.00 USD', 52, 242);
    ctx.fillText('Risk Tier:        Tier 2 (> $25,000 Maker-Checker Approval)', 52, 272);
    ctx.fillText('Approver Queue:   Treasury Operations Supervisor', 52, 302);

    if (snap.complianceCaseId) {
      ctx.fillStyle = '#E6F4EE';
      ctx.fillRect(52, 336, 520, 54);
      ctx.strokeStyle = '#1D6F52';
      ctx.strokeRect(52, 336, 520, 54);
      ctx.fillStyle = '#1D6F52';
      ctx.font = '700 15px monospace';
      ctx.fillText(
        `CASE CREATED: ${snap.complianceCaseId} — AWAITING CHECKER SIGN-OFF`,
        68,
        369
      );
    }
  }

  // Bottom action stamp bar
  ctx.fillStyle = '#181816';
  ctx.fillRect(28, 448, 904, 42);
  ctx.fillStyle = '#D9381E';
  ctx.fillRect(28, 448, 6, 42);
  ctx.fillStyle = '#F6F5F1';
  ctx.font = '600 12.5px sans-serif';
  ctx.fillText(`CAPTURED ACTION: ${snap.actionLabel}`, 48, 474);

  // Simulated OS Desktop Taskbar
  ctx.fillStyle = '#1F201D';
  ctx.fillRect(0, 502, 960, 38);
  ctx.fillStyle = '#2E302C';
  ctx.fillRect(14, 509, 64, 24);
  ctx.fillStyle = '#F6F5F1';
  ctx.font = '700 11px monospace';
  ctx.fillText('START', 27, 525);

  const taskbarApps: Array<{ id: OpsAppId; label: string; x: number; w: number }> = [
    { id: 'outlook', label: 'Outlook', x: 92, w: 94 },
    { id: 'corebank', label: 'CoreBank', x: 194, w: 100 },
    { id: 'excel', label: 'Excel .xlsm', x: 302, w: 112 },
    { id: 'loandesk', label: 'LoanDeskPro.exe', x: 422, w: 138 },
    { id: 'compliance', label: 'Compliance', x: 568, w: 112 },
  ];
  for (const item of taskbarApps) {
    const active = snap.appId === item.id;
    ctx.fillStyle = active ? '#2C4A6E' : '#2A2B27';
    ctx.fillRect(item.x, 508, item.w, 26);
    if (active) {
      ctx.fillStyle = '#D9381E';
      ctx.fillRect(item.x, 532, item.w, 2);
    }
    ctx.fillStyle = active ? '#FFFFFF' : '#B6B3A8';
    ctx.font = active ? '700 11px monospace' : '500 11px monospace';
    ctx.fillText(item.label, item.x + 12, 525);
  }
  ctx.fillStyle = '#B6B3A8';
  ctx.font = '500 11px monospace';
  ctx.fillText('09:18 AM  12/25/2026', 804, 525);

  const dataUrl = canvas.toDataURL('image/jpeg', 0.84);
  return new Promise((resolve) => {
    canvas.toBlob(
      (blob) => {
        resolve({ dataUrl, blob });
      },
      'image/jpeg',
      0.84
    );
  });
}

export function PracticeWorkspace({
  isRecording,
  onActionCaptured,
}: PracticeWorkspaceProps) {
  const [activeApp, setActiveApp] = useState<OpsAppId>('outlook');
  const [selectedEmailId, setSelectedEmailId] = useState<string>('wire-4092');
  const [copiedRef, setCopiedRef] = useState(false);
  const [showComposer, setShowComposer] = useState(false);
  const [replyText, setReplyText] = useState(
    'Hi Treasury Supervisor,\n\nI verified Wire Batch #WB-4092 (ACC-884120) in CoreBank, placed a temporary settlement hold, logged the -$42,500.00 variance in the daily Excel Recon sheet, and submitted Maker-Checker Case #CMP-2026-4092 for your approval.\n\nBest,\nOps Analyst'
  );
  const [escalationSent, setEscalationSent] = useState(false);

  const [lookupQuery, setLookupQuery] = useState('WB-4092');
  const [coreBankInspected, setCoreBankInspected] = useState(false);
  const [holdPlaced, setHoldPlaced] = useState(false);

  const [selectedExcelRow, setSelectedExcelRow] = useState<number>(4);
  const [varianceLogged, setVarianceLogged] = useState(false);
  const [dscrCopied, setDscrCopied] = useState(false);

  const [covenantPasted, setCovenantPasted] = useState(false);
  const [covenantStaged, setCovenantStaged] = useState(false);

  const [complianceTier, setComplianceTier] = useState(
    'Tier 2 — > $25,000 Maker-Checker Required'
  );
  const [complianceApprover, setComplianceApprover] = useState(
    'Treasury Operations Supervisor'
  );
  const [complianceCaseId, setComplianceCaseId] = useState<string | null>(null);

  const [completedMilestones, setCompletedMilestones] = useState<string[]>([]);

  const emitAction = useCallback(
    async (
      appId: OpsAppId,
      appName: string,
      actionLabel: string,
      narrationSuggestion: string,
      milestoneKey?: string,
      overrides?: Partial<SnapshotState>,
      meta?: Pick<
        PracticeActionEvent,
        'windowTitle' | 'processName' | 'uiControl' | 'hotkey'
      >
    ) => {
      if (milestoneKey) {
        setCompletedMilestones((prev) =>
          prev.includes(milestoneKey) ? prev : [...prev, milestoneKey]
        );
      }

      const snapState: SnapshotState = {
        appId,
        appTitle:
          appId === 'loandesk'
            ? 'LoanDeskPro.exe v4.2 — Facility Underwriting #FAC-7741'
            : `${appName} — Enterprise Operations Workstation`,
        actionLabel,
        copiedRef: overrides?.copiedRef ?? copiedRef,
        holdPlaced: overrides?.holdPlaced ?? holdPlaced,
        varianceLogged: overrides?.varianceLogged ?? varianceLogged,
        dscrCopied: overrides?.dscrCopied ?? dscrCopied,
        covenantPasted: overrides?.covenantPasted ?? covenantPasted,
        covenantStaged: overrides?.covenantStaged ?? covenantStaged,
        complianceCaseId:
          overrides?.complianceCaseId !== undefined
            ? overrides.complianceCaseId
            : complianceCaseId,
        escalationSent: overrides?.escalationSent ?? escalationSent,
      };

      const { dataUrl, blob } = await renderAppSnapshotCanvas(snapState);
      onActionCaptured({
        actionLabel,
        appName,
        narrationSuggestion,
        snapshotDataUrl: dataUrl,
        snapshotBlob: blob,
        windowTitle: meta?.windowTitle,
        processName: meta?.processName,
        uiControl: meta?.uiControl,
        hotkey: meta?.hotkey,
      });
    },
    [
      complianceCaseId,
      copiedRef,
      covenantPasted,
      covenantStaged,
      dscrCopied,
      escalationSent,
      holdPlaced,
      onActionCaptured,
      varianceLogged,
    ]
  );

  const selectedEmail =
    EMAILS.find((e) => e.id === selectedEmailId) ?? EMAILS[0];

  const activeAppMeta =
    APP_DOCK.find((a) => a.id === activeApp) ?? APP_DOCK[0];

  return (
    <div className="ops-desktop-shell" aria-label="Multi-App Operations Sandbox">
      {/* Simulated OS Chrome */}
      <div className="ops-os-chrome">
        <div className="ops-chrome-left">
          <span className="ops-window-dots" aria-hidden="true">
            <span className={`ops-dot ${isRecording ? 'is-rec' : ''}`} />
            <span className="ops-dot" />
            <span className="ops-dot" />
          </span>
          <span className="ops-window-title">
            {activeAppMeta.name} — Bank Ops Workstation
          </span>
        </div>
        <div className="ops-chrome-right">
          {copiedRef && (
            <span style={{ color: '#9ae0c4' }}>CLIPBOARD: WB-4092</span>
          )}
          <span>{isRecording ? 'CAPTURING ACTIONS' : 'INTERACTIVE SANDBOX'}</span>
        </div>
      </div>

      {/* Multi-Platform App Switcher Dock */}
      <div className="ops-app-dock" role="tablist" aria-label="Operations apps">
        {APP_DOCK.map((app) => {
          const Icon = app.icon;
          const isCurrent = activeApp === app.id;
          return (
            <button
              key={app.id}
              id={`ops-dock-${app.id}`}
              type="button"
              role="tab"
              aria-selected={isCurrent}
              className={`ops-dock-btn ${isCurrent ? 'is-active' : ''}`}
              onClick={() => {
                setActiveApp(app.id);
                void emitAction(
                  app.id,
                  app.name,
                  `Switched to ${app.name}`,
                  `Now I switch over to ${app.name} to continue checking Wire Batch WB-4092.`
                );
              }}
            >
              <Icon size={14} strokeWidth={2} />
              <span>{app.name}</span>
              <span className="ops-dock-platform">{app.platform}</span>
            </button>
          );
        })}
      </div>

      {/* Active App Viewport */}
      <div className="ops-viewport">
        {activeApp === 'outlook' && (
          <div className="ops-outlook-grid">
            <div className="ops-mail-list">
              {EMAILS.map((mail) => (
                <button
                  key={mail.id}
                  id={`ops-email-${mail.id}`}
                  type="button"
                  className={`ops-mail-item ${
                    selectedEmailId === mail.id ? 'is-selected' : ''
                  }`}
                  onClick={() => {
                    setSelectedEmailId(mail.id);
                    void emitAction(
                      'outlook',
                      'Outlook Desktop',
                      `Opened email "${mail.subject.slice(0, 42)}..."`,
                      `First I open the urgent Treasury Wire Desk email in Outlook Desktop to inspect the discrepancy details for Meridian Capital.`,
                      'outlook'
                    );
                  }}
                >
                  <div className="ops-mail-sender">
                    <span>{mail.sender}</span>
                    <span className="mono" style={{ fontSize: '0.66rem' }}>
                      {mail.time}
                    </span>
                  </div>
                  <div className="ops-mail-subject">{mail.subject}</div>
                  {mail.urgent && (
                    <span
                      className="tag tag-signal"
                      style={{ alignSelf: 'flex-start', marginTop: 2 }}
                    >
                      Discrepancy Alert
                    </span>
                  )}
                </button>
              ))}
            </div>

            <div className="ops-mail-pane">
              <div className="ops-mail-header">
                <div style={{ fontWeight: 650, fontSize: '0.92rem' }}>
                  {selectedEmail.subject}
                </div>
                <div
                  className="mono"
                  style={{
                    fontSize: '0.7rem',
                    color: 'var(--ink-muted)',
                    marginTop: 4,
                  }}
                >
                  From: {selectedEmail.from} · Received {selectedEmail.time} AM
                </div>
              </div>

              <div className="ops-mail-body">{selectedEmail.body}</div>

              <div className="ops-action-bar">
                <button
                  id="ops-copy-wire-ref"
                  type="button"
                  className="btn btn-sm"
                  onClick={() => {
                    setCopiedRef(true);
                    void emitAction(
                      'outlook',
                      'Outlook Desktop',
                      'Copied Wire Ref #WB-4092 & Account ACC-884120',
                      'I copy the wire reference WB-4092 and account number ACC-884120 so I can verify the settlement ledger in CoreBank.',
                      'outlook',
                      { copiedRef: true }
                    );
                  }}
                >
                  <ClipboardCopy size={13} />
                  {copiedRef ? 'Copied WB-4092' : 'Copy Wire Ref #WB-4092'}
                </button>

                <button
                  id="ops-compose-reply-toggle"
                  type="button"
                  className="btn btn-sm btn-primary"
                  onClick={() => setShowComposer((prev) => !prev)}
                >
                  <Send size={13} />
                  {showComposer ? 'Hide Reply Draft' : 'Compose Escalation Reply'}
                </button>

                {escalationSent && (
                  <span className="tag tag-ready">
                    <CheckCircle2 size={12} /> Escalation Sent
                  </span>
                )}
              </div>

              {showComposer && (
                <div
                  className="field"
                  style={{
                    padding: 12,
                    background: 'var(--bg-surface-subtle)',
                    border: '1px solid var(--border-subtle)',
                    borderRadius: 8,
                  }}
                >
                  <label className="field-label" htmlFor="ops-reply-textarea">
                    Reply to: treasury-supervisor@internal.bank
                  </label>
                  <textarea
                    id="ops-reply-textarea"
                    className="textarea"
                    rows={4}
                    value={replyText}
                    onChange={(e) => setReplyText(e.target.value)}
                  />
                  <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                    <button
                      id="ops-send-escalation"
                      type="button"
                      className="btn btn-sm btn-ready"
                      onClick={() => {
                        setEscalationSent(true);
                        setShowComposer(false);
                        void emitAction(
                          'outlook',
                          'Outlook Desktop',
                          'Sent Treasury escalation reply with Compliance Case ID',
                          'Finally, I reply in Outlook Desktop to the Treasury Supervisor with the settlement hold status and Compliance Case ID.',
                          'outlook',
                          { escalationSent: true }
                        );
                      }}
                    >
                      <Send size={13} />
                      Send Escalation Email
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        {activeApp === 'corebank' && (
          <div className="ops-corebank">
            <div className="ops-terminal-bar">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flex: 1 }}>
                <Search size={14} color="var(--ink-muted)" />
                <input
                  id="ops-corebank-query"
                  type="text"
                  className="input mono"
                  style={{ maxWidth: 240, padding: '6px 10px' }}
                  value={lookupQuery}
                  onChange={(e) => setLookupQuery(e.target.value)}
                  aria-label="CoreBank wire reference lookup"
                />
                <button
                  id="ops-corebank-lookup"
                  type="button"
                  className="btn btn-sm"
                  onClick={() => {
                    setCoreBankInspected(true);
                    void emitAction(
                      'corebank',
                      'CoreBank Desktop Terminal',
                      `Looked up Wire #${lookupQuery || 'WB-4092'} in CoreBank Ledger`,
                      'Inside CoreBank Desktop Terminal, I look up wire WB-4092 for account ACC-884120 and confirm only $382,500 settled out of $425,000.',
                      'corebank'
                    );
                  }}
                >
                  Lookup Ledger
                </button>
              </div>
              <span className="tag tag-slate mono">COREBANK v4.8 · PROD</span>
            </div>

            <div style={{ overflowX: 'auto' }}>
              <table className="ops-data-table">
                <thead>
                  <tr>
                    <th>Wire Ref</th>
                    <th>Account</th>
                    <th>Expected</th>
                    <th>Settled</th>
                    <th>Delta</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  <tr
                    className={
                      holdPlaced
                        ? ''
                        : coreBankInspected
                        ? 'ops-row-danger'
                        : 'ops-row-highlight'
                    }
                  >
                    <td className="mono" style={{ fontWeight: 650 }}>
                      WB-4092
                    </td>
                    <td>ACC-884120 · Meridian Capital</td>
                    <td className="mono">$425,000.00</td>
                    <td className="mono">$382,500.00</td>
                    <td
                      className="mono"
                      style={{ color: 'var(--accent-signal)', fontWeight: 650 }}
                    >
                      -$42,500.00
                    </td>
                    <td>
                      <span
                        className={`tag ${holdPlaced ? 'tag-ready' : 'tag-amber'}`}
                      >
                        {holdPlaced ? 'HOLD_PLACED' : 'PENDING_HOLD'}
                      </span>
                    </td>
                  </tr>
                  <tr>
                    <td className="mono">WB-4091</td>
                    <td>ACC-441082 · Apex Logistics</td>
                    <td className="mono">$94,200.00</td>
                    <td className="mono">$94,200.00</td>
                    <td className="mono">$0.00</td>
                    <td>
                      <span className="tag">SETTLED</span>
                    </td>
                  </tr>
                  <tr>
                    <td className="mono">WB-4090</td>
                    <td>ACC-209914 · Northstar Imports</td>
                    <td className="mono">$128,400.00</td>
                    <td className="mono">$128,400.00</td>
                    <td className="mono">$0.00</td>
                    <td>
                      <span className="tag">SETTLED</span>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>

            <div className="ops-action-bar">
              <button
                id="ops-place-hold"
                type="button"
                className={`btn btn-sm ${holdPlaced ? 'btn-ready' : 'btn-signal'}`}
                onClick={() => {
                  setHoldPlaced(true);
                  void emitAction(
                    'corebank',
                    'CoreBank Desktop Terminal',
                    'Placed Temporary Settlement Hold on Wire #WB-4092',
                    'Because the discrepancy exceeds our $25,000 threshold, I place a temporary settlement hold in CoreBank so funds do not auto-release.',
                    'corebank',
                    { holdPlaced: true }
                  );
                }}
              >
                <AlertTriangle size={13} />
                {holdPlaced
                  ? 'Temporary Settlement Hold Active'
                  : 'Place Temporary Settlement Hold'}
              </button>
              <span style={{ fontSize: '0.73rem', color: 'var(--ink-muted)' }}>
                Policy: Discrepancies over $25,000 require immediate ledger hold.
              </span>
            </div>
          </div>
        )}

        {activeApp === 'excel' && (
          <div>
            <div className="ops-excel-formula">
              <span className="ops-excel-cell-ref">E{selectedExcelRow}</span>
              <span style={{ color: 'var(--accent-ready)', fontWeight: 700 }}>
                fx
              </span>
              <span>
                =XLOOKUP(B{selectedExcelRow},Rates!A:A,Rates!D:D) &nbsp;·&nbsp;
                Pricing_Model_Q4.xlsm
              </span>
            </div>

            <div style={{ padding: '14px 16px', overflowX: 'auto' }}>
              <table className="ops-data-table">
                <thead>
                  <tr>
                    <th>Row</th>
                    <th>A · Batch</th>
                    <th>B · Client</th>
                    <th>C · Expected</th>
                    <th>D · DSCR</th>
                    <th>E · Spread</th>
                    <th>F · Variance</th>
                    <th>G · Audit Status</th>
                  </tr>
                </thead>
                <tbody>
                  {[
                    {
                      row: 2,
                      batch: 'WB-4090',
                      client: 'Northstar Imports',
                      exp: '$128,400.00',
                      dscr: '1.62x',
                      spread: '+185 bps',
                      varText: '$0.00',
                      isBad: false,
                    },
                    {
                      row: 3,
                      batch: 'WB-4091',
                      client: 'Apex Logistics',
                      exp: '$94,200.00',
                      dscr: '1.48x',
                      spread: '+210 bps',
                      varText: '$0.00',
                      isBad: false,
                    },
                    {
                      row: 4,
                      batch: 'WB-4092',
                      client: 'Meridian Capital',
                      exp: '$425,000.00',
                      dscr: '1.34x',
                      spread: '+265 bps',
                      varText: '-$42,500.00',
                      isBad: true,
                    },
                    {
                      row: 5,
                      batch: 'WB-4093',
                      client: 'Harborview Trust',
                      exp: '$61,800.00',
                      dscr: '1.71x',
                      spread: '+160 bps',
                      varText: '$0.00',
                      isBad: false,
                    },
                  ].map((item) => (
                    <tr
                      key={item.row}
                      id={`ops-excel-row-${item.row}`}
                      style={{ cursor: 'pointer' }}
                      className={
                        item.isBad
                          ? varianceLogged
                            ? ''
                            : 'ops-row-danger'
                          : ''
                      }
                      onClick={() => {
                        setSelectedExcelRow(item.row);
                        if (item.isBad) {
                          void emitAction(
                            'excel',
                            'Excel Reconciliation',
                            'Verified -$42,500.00 discrepancy on Row 4 (WB-4092)',
                            'In Pricing_Model_Q4.xlsm, I verify Row 4 uses XLOOKUP against the Rates tab and shows DSCR 1.34x, +265 bps spread, and -$42,500 variance.',
                            'excel',
                            undefined,
                            {
                              windowTitle: 'Pricing_Model_Q4.xlsm - Excel',
                              processName: 'EXCEL.EXE',
                              uiControl: `Cell E${item.row}`,
                            }
                          );
                        }
                      }}
                    >
                      <td className="mono">{item.row}</td>
                      <td className="mono" style={{ fontWeight: 600 }}>
                        {item.batch}
                      </td>
                      <td>{item.client}</td>
                      <td className="mono">{item.exp}</td>
                      <td className="mono">{item.dscr}</td>
                      <td className="mono">{item.spread}</td>
                      <td
                        className="mono"
                        style={{
                          fontWeight: item.isBad ? 700 : 400,
                          color: item.isBad
                            ? 'var(--accent-signal)'
                            : 'var(--ink-primary)',
                        }}
                      >
                        {item.varText}
                      </td>
                      <td>
                        <span
                          className={`tag ${
                            item.isBad
                              ? varianceLogged
                                ? 'tag-ready'
                                : 'tag-signal'
                              : ''
                          }`}
                        >
                          {item.isBad
                            ? varianceLogged
                              ? 'LOGGED_AUDIT'
                              : 'DISCREPANCY'
                            : 'MATCHED'}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>

              <div className="ops-action-bar" style={{ marginTop: 12 }}>
                <button
                  id="ops-excel-copy-dscr"
                  type="button"
                  className="btn btn-sm"
                  onClick={() => {
                    setDscrCopied(true);
                    void emitAction(
                      'excel',
                      'Excel Reconciliation',
                      'Copied DSCR 1.34x & Spread +265 bps (Ctrl+C)',
                      'I press Ctrl+C in Pricing_Model_Q4.xlsm to copy the XLOOKUP DSCR (1.34x) and quoted spread (+265 bps) so I can paste them into LoanDeskPro.exe.',
                      'excel',
                      { dscrCopied: true },
                      {
                        windowTitle: 'Pricing_Model_Q4.xlsm - Excel',
                        processName: 'EXCEL.EXE',
                        uiControl: 'Range D4:E4',
                        hotkey: 'Ctrl+C',
                      }
                    );
                  }}
                >
                  <ClipboardCopy size={13} />
                  {dscrCopied
                    ? 'Copied DSCR/Spread (Ctrl+C)'
                    : 'Copy DSCR / Spread (Ctrl+C)'}
                </button>

                <button
                  id="ops-excel-log-variance"
                  type="button"
                  className="btn btn-sm btn-primary"
                  onClick={() => {
                    setVarianceLogged(true);
                    void emitAction(
                      'excel',
                      'Excel Reconciliation',
                      'Logged variance audit note for WB-4092 in Excel sheet',
                      'I mark row 4 as logged for audit in Excel so EOD treasury close knows this variance is under active review.',
                      'excel',
                      { varianceLogged: true },
                      {
                        windowTitle: 'Pricing_Model_Q4.xlsm - Excel',
                        processName: 'EXCEL.EXE',
                        uiControl: 'AuditStatusCell G4',
                      }
                    );
                  }}
                >
                  <FileSpreadsheet size={13} />
                  {varianceLogged
                    ? 'Variance Logged in Audit Column'
                    : 'Log Variance Audit Entry'}
                </button>
              </div>
            </div>
          </div>
        )}

        {activeApp === 'loandesk' && (
          <div>
            <div className="ops-winforms-chrome">
              <div className="ops-winforms-title">
                <AppWindow size={13} />
                <span>
                  LoanDeskPro.exe v4.2 — Facility Underwriting #FAC-7741
                </span>
              </div>
              <span className="ops-winforms-controls mono" aria-hidden="true">
                _ &nbsp; □ &nbsp; ×
              </span>
            </div>
            <div className="ops-winforms-menu">
              <span>File</span>
              <span>Facility</span>
              <span>Covenants</span>
              <span>Pricing</span>
              <span>Underwrite</span>
              <span>Help</span>
            </div>

            <div className="ops-compliance">
              <div className="ops-form-grid">
                <div className="field">
                  <label className="field-label" htmlFor="ops-ld-facility">
                    Facility &amp; Borrower (Read-Only)
                  </label>
                  <input
                    id="ops-ld-facility"
                    className="input mono"
                    readOnly
                    value="FAC-7741 · Meridian Capital LLC"
                  />
                </div>
                <div className="field">
                  <label className="field-label" htmlFor="ops-ld-policy">
                    Minimum Covenant Floor
                  </label>
                  <input
                    id="ops-ld-policy"
                    className="input mono"
                    readOnly
                    value="DSCR ≥ 1.25x  (Tier-2 Credit Policy)"
                  />
                </div>
                <div className="field">
                  <label className="field-label" htmlFor="ops-ld-dscr">
                    DSCR Ratio (From Excel)
                  </label>
                  <input
                    id="ops-ld-dscr"
                    className="input mono"
                    readOnly
                    value={covenantPasted ? '1.34x' : '— pending Ctrl+V paste —'}
                  />
                </div>
                <div className="field">
                  <label className="field-label" htmlFor="ops-ld-spread">
                    Quoted Spread (bps)
                  </label>
                  <input
                    id="ops-ld-spread"
                    className="input mono"
                    readOnly
                    value={covenantPasted ? '+265 bps' : '— pending Ctrl+V paste —'}
                  />
                </div>
              </div>

              <div className="ops-action-bar">
                <button
                  id="ops-loandesk-paste"
                  type="button"
                  className="btn btn-sm"
                  onClick={() => {
                    setCovenantPasted(true);
                    void emitAction(
                      'loandesk',
                      'LoanDeskPro.exe',
                      'Pasted DSCR 1.34x & Spread +265 bps into LoanDeskPro.exe (Ctrl+V)',
                      'I switch to our custom WinForms client LoanDeskPro.exe for facility FAC-7741 and press Ctrl+V to paste the DSCR and spread copied from Excel.',
                      'loandesk',
                      { covenantPasted: true },
                      {
                        windowTitle:
                          'LoanDeskPro.exe v4.2 — Facility Underwriting #FAC-7741',
                        processName: 'LoanDeskPro.exe',
                        uiControl: 'txtCovenantDscr',
                        hotkey: 'Ctrl+V',
                      }
                    );
                  }}
                >
                  <ClipboardPaste size={13} />
                  {covenantPasted
                    ? 'Pasted Covenant Figures (Ctrl+V)'
                    : 'Paste Covenant Figures (Ctrl+V)'}
                </button>

                <button
                  id="ops-loandesk-calculate"
                  type="button"
                  className={`btn btn-sm ${
                    covenantStaged ? 'btn-ready' : 'btn-primary'
                  }`}
                  onClick={() => {
                    setCovenantPasted(true);
                    setCovenantStaged(true);
                    void emitAction(
                      'loandesk',
                      'LoanDeskPro.exe',
                      'Calculated covenant headroom (+0.09x) & staged FAC-7741',
                      'I click Calculate Covenant & Stage in LoanDeskPro.exe. Since 1.34x clears the 1.25x floor, the facility is staged for the underwriting committee.',
                      'loandesk',
                      { covenantPasted: true, covenantStaged: true },
                      {
                        windowTitle:
                          'LoanDeskPro.exe v4.2 — Facility Underwriting #FAC-7741',
                        processName: 'LoanDeskPro.exe',
                        uiControl: 'btnCalculateCovenantStage',
                      }
                    );
                  }}
                >
                  <Calculator size={13} />
                  {covenantStaged
                    ? 'Covenant PASS · FAC-7741 Staged'
                    : 'Calculate Covenant & Stage'}
                </button>

                {covenantStaged && (
                  <span className="tag tag-ready mono">
                    <CheckCircle2 size={12} /> HEADROOM +0.09x · STAGED
                  </span>
                )}
              </div>
            </div>
          </div>
        )}

        {activeApp === 'compliance' && (
          <div>
            <div className="ops-url-bar">
              <Globe size={13} />
              <span>https://compliance.internal.bank/cases/maker-checker/new</span>
            </div>

            <div className="ops-compliance">
              <div className="ops-form-grid">
                <div className="field">
                  <label className="field-label" htmlFor="ops-comp-wire">
                    Wire Batch Reference
                  </label>
                  <input
                    id="ops-comp-wire"
                    className="input mono"
                    defaultValue="WB-4092 (ACC-884120)"
                  />
                </div>
                <div className="field">
                  <label className="field-label" htmlFor="ops-comp-amount">
                    Discrepancy Amount
                  </label>
                  <input
                    id="ops-comp-amount"
                    className="input mono"
                    defaultValue="-$42,500.00 USD"
                  />
                </div>
                <div className="field">
                  <label className="field-label" htmlFor="ops-comp-tier">
                    Risk & Approval Policy
                  </label>
                  <select
                    id="ops-comp-tier"
                    className="select"
                    value={complianceTier}
                    onChange={(e) => setComplianceTier(e.target.value)}
                  >
                    <option value="Tier 1 — Under $25,000 Standard Review">
                      Tier 1 — Under $25,000 Standard Review
                    </option>
                    <option value="Tier 2 — > $25,000 Maker-Checker Required">
                      Tier 2 — &gt; $25,000 Maker-Checker Required
                    </option>
                    <option value="Tier 3 — > $250,000 Executive Escalation">
                      Tier 3 — &gt; $250,000 Executive Escalation
                    </option>
                  </select>
                </div>
                <div className="field">
                  <label className="field-label" htmlFor="ops-comp-approver">
                    Checker Approver Queue
                  </label>
                  <input
                    id="ops-comp-approver"
                    className="input"
                    value={complianceApprover}
                    onChange={(e) => setComplianceApprover(e.target.value)}
                  />
                </div>
              </div>

              <div className="ops-action-bar">
                <button
                  id="ops-submit-compliance"
                  type="button"
                  className="btn btn-sm btn-primary"
                  onClick={() => {
                    const generatedId = 'CMP-2026-4092';
                    setComplianceCaseId(generatedId);
                    void emitAction(
                      'compliance',
                      'Compliance Web Portal',
                      `Submitted Maker-Checker exception case ${generatedId}`,
                      'Finally, I log a Tier-2 Maker-Checker exception case in the Compliance Portal assigned to the Treasury Operations Supervisor before sending confirmation.',
                      'compliance',
                      { complianceCaseId: generatedId }
                    );
                  }}
                >
                  <ShieldAlert size={13} />
                  {complianceCaseId
                    ? `Submitted Case ${complianceCaseId}`
                    : 'Submit Maker-Checker Case'}
                </button>

                {complianceCaseId && (
                  <span className="tag tag-ready mono">
                    <CheckCircle2 size={12} /> {complianceCaseId} · AWAITING
                    CHECKER
                  </span>
                )}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Walkthrough Progress Footer */}
      <div className="ops-checklist-footer">
        <div className="ops-checklist-steps">
          {[
            { key: 'outlook', label: '1. Outlook Desktop' },
            { key: 'corebank', label: '2. CoreBank Ledger' },
            { key: 'excel', label: '3. Excel (.xlsm)' },
            { key: 'loandesk', label: '4. LoanDeskPro.exe' },
            { key: 'compliance', label: '5. Compliance Portal' },
          ].map((item) => {
            const done = completedMilestones.includes(item.key);
            return (
              <span
                key={item.key}
                className={`ops-check-item ${done ? 'is-done' : ''}`}
              >
                <Check size={12} strokeWidth={done ? 2.6 : 1.5} />
                {item.label}
              </span>
            );
          })}
        </div>
        <span className="mono" style={{ fontSize: '0.68rem', color: 'var(--ink-muted)' }}>
          {completedMilestones.length}/5 apps demonstrated
        </span>
      </div>
    </div>
  );
}
