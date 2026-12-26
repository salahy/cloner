import type {
  GovernancePolicy,
  LiveSandboxState,
  SecurityGovernanceConfig,
} from '@cloner/shared';
import type { ClonerDatabase } from '../db/database.js';
import { getAuthMode } from './actorContext.js';
import { appendAudit } from './auditService.js';
import { hashPassword } from './cryptoService.js';

export const DEFAULT_ALLOWED_EMAIL_DOMAINS = [
  'meridianbank.internal',
  'meridianbank.example',
  'apex-industrial.de',
  'treasury-ops.example',
];

export function buildDefaultSecurityConfig(): SecurityGovernanceConfig {
  return {
    ssoProvider: 'entra_id',
    ssoTenantDomain: 'meridianbank.internal',
    ssoEnforced: true,
    vaultProvider: 'hashicorp_vault',
    vaultAddress: 'https://vault.meridianbank.internal:8200',
    fourEyesEnforced: true,
    piiRedactionEnabled: true,
    sensitiveWindowBlocklist: [
      '1Password',
      'KeePassXC',
      'Windows Hello',
      'SWIFT HSM Token',
      'CyberArk PAM',
    ],
    rawMediaRetentionDays: 30,
    auditRetentionYears: 7,
    siemExportTarget: 'microsoft_sentinel',
    siemEndpoint: 'https://sentinel.meridianbank.internal/api/logs?api-version=2024-01-01',
    updatedAt: new Date().toISOString(),
  };
}

export async function resetLiveSandbox(db: ClonerDatabase): Promise<LiveSandboxState> {
  await db.clearLiveSandbox();

  // 1. Seed 2 incoming SWIFT MT103 settlement alert emails in Inbox
  await db.insertSandboxMail({
    id: 'mail_wr88412',
    folder: 'inbox',
    from: 'swift-gateway@treasury-ops.example',
    to: 'treasury-alerts@meridianbank.internal',
    cc: 'nostro-desk@meridianbank.internal',
    subject: '[URGENT] SWIFT MT103 Settlement Discrepancy — Wire WR-88412 (-$42,500.00)',
    body: [
      'MERIDIAN BANK TREASURY — AUTOMATED SWIFT MT103 ALERT',
      '------------------------------------------------------------',
      'Wire Reference     : WR-88412',
      'Counterparty       : Apex Industrial GmbH',
      'Nostro Account     : NOSTRO-USD-8810 (Deutsche Nostro DE89...13000)',
      'Instructed Amount  : $482,500.00 USD',
      'Settled Amount     : $440,000.00 USD',
      'Settlement Variance: -$42,500.00 USD (EXCEEDS $25,000 DUAL-CONTROL CAP)',
      'Fedwire Cutoff     : 16:30 EST (Same-Day Value Date 2026-12-25)',
      '',
      'Action Required:',
      '1. Inspect wire WR-88412 in CoreBank Nostro Ledger and place dual-control HOLD.',
      '2. Reconcile variance in Daily_Wire_Recon_Dec25.xlsx.',
      '3. File Tier-2 Compliance Exception Case with sanctions screening snapshot.',
      '4. Escalate to wire-compliance@meridianbank.example (CC treasury-head@meridianbank.example).',
    ].join('\n'),
    wireRef: 'WR-88412',
    severity: 'urgent',
    receivedAt: '2026-12-25T08:47:00.000Z',
    read: false,
  });

  await db.insertSandboxMail({
    id: 'mail_wr88415',
    folder: 'inbox',
    from: 'swift-gateway@treasury-ops.example',
    to: 'treasury-alerts@meridianbank.internal',
    subject: 'SWIFT MT103 Minor FX Fee Variance — Wire WR-88415 (-$150.00)',
    body: [
      'MERIDIAN BANK TREASURY — SWIFT MT103 SETTLEMENT NOTICE',
      '------------------------------------------------------------',
      'Wire Reference     : WR-88415',
      'Counterparty       : Nordic Freight AB',
      'Nostro Account     : NOSTRO-USD-8810 (SEB Nostro SE45...9012)',
      'Instructed Amount  : $18,200.00 USD',
      'Settled Amount     : $18,050.00 USD',
      'Settlement Variance: -$150.00 USD (Correspondent intermediary FX lifting fee — below $25,000 threshold)',
      'Fedwire Cutoff     : 16:30 EST (Value Date 2026-12-25)',
    ].join('\n'),
    wireRef: 'WR-88415',
    severity: 'normal',
    receivedAt: '2026-12-25T09:05:00.000Z',
    read: false,
  });

  // 2. Seed 3 CoreBank Nostro Ledger Wire Records
  await db.upsertSandboxWire({
    wireRef: 'WR-88412',
    accountNumber: 'NOSTRO-USD-8810',
    counterparty: 'Apex Industrial GmbH',
    currency: 'USD',
    instructedAmount: 482_500,
    settledAmount: 440_000,
    varianceAmount: -42_500,
    valueDate: '2026-12-25',
    cutoffWindow: '16:30 EST',
    status: 'UNRECONCILED',
    notes:
      'Unexplained -$42,500.00 shortfall on Deutsche Nostro correspondent credit; no FX fee code attached to MT103.',
  });

  await db.upsertSandboxWire({
    wireRef: 'WR-88415',
    accountNumber: 'NOSTRO-USD-8810',
    counterparty: 'Nordic Freight AB',
    currency: 'USD',
    instructedAmount: 18_200,
    settledAmount: 18_050,
    varianceAmount: -150,
    valueDate: '2026-12-25',
    cutoffWindow: '16:30 EST',
    status: 'UNRECONCILED',
    notes: 'Minor -$150.00 intermediary lifting fee variance (below $25,000 escalation threshold).',
  });

  await db.upsertSandboxWire({
    wireRef: 'WR-88409',
    accountNumber: 'NOSTRO-USD-8810',
    counterparty: 'Helvetia Precision AG',
    currency: 'USD',
    instructedAmount: 125_000,
    settledAmount: 125_000,
    varianceAmount: 0,
    valueDate: '2026-12-25',
    cutoffWindow: '16:30 EST',
    status: 'RESOLVED',
    notes: 'Settled cleanly at correspondent with zero variance.',
  });

  // 3. Seed 1 baseline reconciliation entry (0 compliance cases initially so live runs visibly create them!)
  await db.insertReconEntry({
    id: 'rec_baseline_wr88409',
    batchId: 'BATCH-2026-1225',
    wireRef: 'WR-88409',
    instructedAmount: 125_000,
    settledAmount: 125_000,
    varianceAmount: 0,
    thresholdExceeded: false,
    reconciledBy: 'Maya Chen',
    reconciledAt: '2026-12-25T08:15:00.000Z',
    status: 'MATCHED',
  });

  return db.getLiveSandboxState();
}

export async function ensureEnterpriseSeeded(db: ClonerDatabase): Promise<void> {
  const ts = new Date().toISOString();

  // 1. Seed 7 Enterprise Connectors
  if ((await db.countConnectors()) === 0) {
    await db.createConnector({
      id: 'conn_ms_graph',
      slug: 'ms-graph-outlook-exchange',
      name: 'Microsoft Graph — Outlook & Exchange',
      vendor: 'Microsoft',
      category: 'email',
      description:
        'Reads incoming SWIFT MT103 settlement alerts from Treasury Exchange mailboxes and dispatches policy-checked escalation emails.',
      capabilities: ['email.read', 'email.send'],
      riskTier: 'HIGH_RISK_APPROVAL',
      authType: 'local_sandbox',
      endpointUrl: 'sandbox://meridian-exchange.internal/v1.0/mailFolders/inbox/messages',
      vaultSecretPath: 'vault://secret/meridian/ms-graph-treasury',
      allowedDomains: [...DEFAULT_ALLOWED_EMAIL_DOMAINS],
      rateLimitPerHour: 120,
      enabled: true,
      status: 'sandbox_live',
      secretValue: 'vault-managed:ms-graph-treasury',
      lastTestedAt: ts,
      lastTestMessage: 'Live Meridian Exchange Sandbox ready (2 inbox alerts staged).',
      config: {
        mailbox: 'treasury-alerts@meridianbank.internal',
        tenantDomain: 'meridianbank.internal',
        protocol: 'Microsoft Graph / Local Bank Sandbox',
      },
    });

    await db.createConnector({
      id: 'conn_corebank_ledger',
      slug: 'corebank-iso20022-nostro',
      name: 'CoreBank ISO 20022 Nostro Ledger API',
      vendor: 'CoreBank Financial Systems',
      category: 'core_banking',
      description:
        'Queries Nostro settlement ledger balances and places audited dual-control holds on unreconciled wires.',
      capabilities: ['desktop.action', 'http.request'],
      riskTier: 'HIGH_RISK_APPROVAL',
      authType: 'local_sandbox',
      endpointUrl: 'sandbox://corebank-nostro.meridianbank.internal/api/v8/wires',
      vaultSecretPath: 'vault://secret/meridian/corebank-mtls',
      allowedDomains: ['meridianbank.internal'],
      rateLimitPerHour: 60,
      enabled: true,
      status: 'sandbox_live',
      secretValue: 'vault-managed:corebank-mtls',
      lastTestedAt: ts,
      lastTestMessage: 'Live CoreBank Nostro Sandbox ready (3 settlement wires loaded).',
      config: {
        messageStandard: 'ISO 20022 pacs.008 / camt.053',
        ledgerAccount: 'NOSTRO-USD-8810',
        runtimeMode: 'Stateful Sandbox',
      },
    });

    await db.createConnector({
      id: 'conn_excel_recon',
      slug: 'treasury-excel-recon',
      name: 'Treasury Excel & CSV Recon Engine',
      vendor: 'Microsoft / SharePoint',
      category: 'spreadsheet',
      description:
        'Computes exact settlement variances against CoreBank balances and appends reconciled rows to the Daily Wire Reconciliation Workbook.',
      capabilities: ['spreadsheet.ops', 'fs.read_write'],
      riskTier: 'REVERSIBLE_WRITE',
      authType: 'local_sandbox',
      endpointUrl: 'sandbox://sharepoint.meridianbank.internal/treasury/Daily_Wire_Recon_Dec25.xlsx',
      vaultSecretPath: 'vault://secret/meridian/sharepoint-recon',
      allowedDomains: ['meridianbank.internal'],
      rateLimitPerHour: 240,
      enabled: true,
      status: 'sandbox_live',
      secretValue: 'vault-managed:sharepoint-recon',
      lastTestedAt: ts,
      lastTestMessage: 'Live Reconciliation Workbook ready (BATCH-2026-1225 active).',
      config: {
        workbook: 'Daily_Wire_Recon_Dec25.xlsx',
        worksheet: 'Nostro_Variances',
        precision: '2-decimal USD deterministic arithmetic',
      },
    });

    await db.createConnector({
      id: 'conn_compliance_portal',
      slug: 'compliance-sanctions-portal',
      name: 'Compliance & Sanctions Portal (Playwright)',
      vendor: 'Meridian Risk & AML',
      category: 'compliance_portal',
      description:
        'Automates Tier-2 Compliance Exception Case filing with OFAC/EU sanctions screening snapshots and evidence attachments.',
      capabilities: ['browser.automate'],
      riskTier: 'REVERSIBLE_WRITE',
      authType: 'local_sandbox',
      endpointUrl: 'sandbox://compliance.meridianbank.internal/portal/exceptions',
      vaultSecretPath: 'vault://secret/meridian/compliance-sso',
      allowedDomains: ['meridianbank.internal'],
      rateLimitPerHour: 90,
      enabled: true,
      status: 'sandbox_live',
      secretValue: 'vault-managed:compliance-sso',
      lastTestedAt: ts,
      lastTestMessage: 'Live Compliance Case Portal ready (0 open cases staged).',
      config: {
        automationEngine: 'Playwright Chromium',
        ssoMode: 'Entra ID OIDC',
        watchlists: 'OFAC / EU / UN Consolidated',
      },
    });

    await db.createConnector({
      id: 'conn_windows_vdi',
      slug: 'windows-uia-vdi-pool',
      name: 'Windows UIA / Robot VDI Pool',
      vendor: 'Echoform Desktop Runtime',
      category: 'desktop_vdi',
      description:
        'Hardened virtual desktop pool executing native Windows UI Automation (FlaUI) flows for legacy thick-client banking terminals.',
      capabilities: ['desktop.action'],
      riskTier: 'HIGH_RISK_APPROVAL',
      authType: 'vault_mtls',
      endpointUrl: 'https://vdi-pool-01.meridianbank.internal:8443/uia',
      vaultSecretPath: 'vault://secret/meridian/vdi-pool-01',
      allowedDomains: ['meridianbank.internal'],
      rateLimitPerHour: 60,
      enabled: true,
      status: 'connected',
      secretValue: 'vault-managed:vdi-pool-01',
      lastTestedAt: ts,
      lastTestMessage: 'mTLS handshake verified across 4 Windows UIA VDI workers.',
      config: {
        poolSize: '4 VDI hosts',
        uiEngine: 'Windows UIA (FlaUI)',
        resolution: '1920x1080',
      },
    });

    await db.createConnector({
      id: 'conn_teams_mobile',
      slug: 'teams-biometric-checker-push',
      name: 'Teams & Biometric Mobile Checker Push',
      vendor: 'Microsoft Teams / Intune',
      category: 'messaging',
      description:
        'Delivers real-time dual-control approval cards to Operations Checkers via Microsoft Teams and FIDO2 mobile push notifications.',
      capabilities: ['notify.user', 'mobile.action'],
      riskTier: 'READ_ONLY',
      authType: 'vault_oauth2',
      endpointUrl: 'https://teams.meridianbank.internal/webhooks/dual-control',
      vaultSecretPath: 'vault://secret/meridian/teams-approvals',
      allowedDomains: ['meridianbank.internal'],
      rateLimitPerHour: 300,
      enabled: true,
      status: 'connected',
      secretValue: 'vault-managed:teams-approvals',
      lastTestedAt: ts,
      lastTestMessage: 'OAuth2 token active for #treasury-dual-control approval channel.',
      config: {
        channel: '#treasury-dual-control',
        biometricPush: 'FIDO2 / Microsoft Authenticator',
      },
    });

    await db.createConnector({
      id: 'conn_mcp_swift',
      slug: 'swift-mt103-parser-mcp',
      name: 'SWIFT MT103 Parser MCP Server',
      vendor: 'Meridian Internal MCP',
      category: 'mcp_custom',
      description:
        'Live Model Context Protocol JSON-RPC 2.0 server providing executable SWIFT MT103 parsing, live FX conversion, and OFAC/EU/UN sanctions screening tools.',
      capabilities: ['mcp.call', 'llm.reason', 'http.request'],
      riskTier: 'READ_ONLY',
      authType: 'mcp_bearer',
      endpointUrl: '/api/mcp/demo',
      vaultSecretPath: 'vault://secret/meridian/mcp-swift-parser',
      allowedDomains: ['meridianbank.internal'],
      rateLimitPerHour: 500,
      enabled: true,
      status: 'connected',
      secretValue: 'vault-managed:mcp-swift-parser',
      lastTestedAt: ts,
      lastTestMessage:
        'Live Echoform MCP JSON-RPC 2.0 Server healthy (3 executable tools: swift_parse_mt103, fx_convert_currency, sanctions_screen_entity).',
      config: {
        protocol: 'MCP JSON-RPC 2.0',
        standards: 'SWIFT MT103 / FX / OFAC Sanctions',
        transport: 'Streamable HTTP + In-Process Demo',
      },
    });
  }

  // 2. Seed 5 Deterministic Governance Policies
  if ((await db.countPolicies()) === 0) {
    const policies: GovernancePolicy[] = [
      {
        id: 'pol_maker_checker_wire',
        name: 'Maker-Checker Dual Control (>= $25,000)',
        description:
          'Pauses high-risk banking actions and wire variances >= $25,000 for independent Checker or Admin countersignature under Four-Eyes Separation of Duties.',
        category: 'maker_checker',
        enabled: true,
        enforcement: 'require_approval',
        thresholdAmount: 25_000,
        requireFourEyes: true,
        updatedAt: ts,
      },
      {
        id: 'pol_email_domains',
        name: 'Approved Email Egress Allowlist',
        description:
          'Blocks autonomous outbound email dispatch to any recipient domain outside Meridian Bank approved institutional & counterparty domains.',
        category: 'egress',
        enabled: true,
        enforcement: 'block',
        allowedDomains: [...DEFAULT_ALLOWED_EMAIL_DOMAINS],
        updatedAt: ts,
      },
      {
        id: 'pol_pii_redaction',
        name: 'Capture PII & Secret Auto-Redaction',
        description:
          'Scans and masks account numbers, IBANs, tokens, and sensitive fields during Echoform Capture handoff to Echoform Workforce.',
        category: 'privacy',
        enabled: true,
        enforcement: 'redact',
        updatedAt: ts,
      },
      {
        id: 'pol_prod_promotion',
        name: 'Production Lifecycle Promotion Gate',
        description:
          'Requires an independent Checker or Admin to promote synthesized agents from Staging into Production; Makers and Auditors are blocked.',
        category: 'promotion',
        enabled: true,
        enforcement: 'require_approval',
        requireFourEyes: true,
        updatedAt: ts,
      },
      {
        id: 'pol_rate_limit',
        name: 'Connector Hourly Execution Quota',
        description:
          'Tracks connector invocation frequency against hourly institutional thresholds and emits audit warnings on burst spikes.',
        category: 'rate_limit',
        enabled: true,
        enforcement: 'audit_only',
        thresholdAmount: 120,
        updatedAt: ts,
      },
    ];

    for (const pol of policies) {
      await db.upsertPolicy(pol);
    }
  }

  // 3. Seed Security Governance Config if missing
  if (!(await db.hasSecurityConfig())) {
    await db.saveSecurityConfig(buildDefaultSecurityConfig());
  }

  // 4. Seed Live Meridian Bank Sandbox Systems if empty
  if ((await db.countSandboxWires()) === 0) {
    await resetLiveSandbox(db);
  }

  // 5. Provision users: demo personas ONLY in loopback demo_hybrid; bootstrap admin required in enforced mode
  const authMode = getAuthMode();
  let usersSeeded = 0;
  if ((await db.countUsers()) === 0) {
    if (authMode === 'demo_hybrid') {
      const demoUsers = [
        {
          id: 'usr_maya_chen',
          email: 'maya.chen@meridianbank.internal',
          name: 'Maya Chen',
          role: 'maker' as const,
          title: 'Senior Wire Operations Analyst',
          department: 'Global Treasury & Settlements',
        },
        {
          id: 'usr_david_alvarez',
          email: 'david.alvarez@meridianbank.internal',
          name: 'David Alvarez',
          role: 'checker' as const,
          title: 'VP, Treasury Operations Control',
          department: 'Operations Risk & Dual Control',
        },
        {
          id: 'usr_nadia_khoury',
          email: 'nadia.khoury@meridianbank.internal',
          name: 'Nadia Khoury',
          role: 'admin' as const,
          title: 'Enterprise Automation & InfoSec Lead',
          department: 'Platform Security & Connectors',
        },
        {
          id: 'usr_robert_patel',
          email: 'robert.patel@meridianbank.internal',
          name: 'Robert Patel',
          role: 'auditor' as const,
          title: 'Internal Audit & Compliance Officer',
          department: 'Enterprise Risk & Audit',
        },
      ];

      for (const user of demoUsers) {
        await db.createUser({
          ...user,
          passwordHash: hashPassword('EchoformDemo2026!'),
          active: true,
          mustChangePassword: false,
        });
      }
      usersSeeded = demoUsers.length;
    } else {
      const bootstrapEmail = process.env.ECHOFORM_BOOTSTRAP_ADMIN_EMAIL?.trim().toLowerCase() ?? '';
      const bootstrapPassword = process.env.ECHOFORM_BOOTSTRAP_ADMIN_PASSWORD ?? '';
      if (!bootstrapEmail || !bootstrapPassword) {
        throw new Error(
          '[Echoform Security] FATAL: Cannot start in enforced auth mode with an empty users table. Set ECHOFORM_BOOTSTRAP_ADMIN_EMAIL and ECHOFORM_BOOTSTRAP_ADMIN_PASSWORD (min 12 characters) to provision the initial administrator account.'
        );
      }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(bootstrapEmail)) {
        throw new Error(
          '[Echoform Security] FATAL: ECHOFORM_BOOTSTRAP_ADMIN_EMAIL must be a valid email address.'
        );
      }
      if (bootstrapPassword.length < 12) {
        throw new Error(
          '[Echoform Security] FATAL: ECHOFORM_BOOTSTRAP_ADMIN_PASSWORD must be at least 12 characters long.'
        );
      }

      await db.createUser({
        id: 'usr_bootstrap_admin',
        email: bootstrapEmail,
        name: process.env.ECHOFORM_BOOTSTRAP_ADMIN_NAME?.trim() || 'Platform Administrator',
        passwordHash: hashPassword(bootstrapPassword),
        role: 'admin',
        title: 'Initial Platform Administrator',
        department: 'Platform Security',
        active: true,
        mustChangePassword: true,
      });
      usersSeeded = 1;
    }
  } else if (authMode === 'enforced') {
    const demoAdmin = await db.getUserByEmail('nadia.khoury@meridianbank.internal');
    if (demoAdmin?.active && !process.env.VITEST && process.env.NODE_ENV !== 'test') {
      console.warn(
        '[Echoform Security] WARNING: Active demo admin account (nadia.khoury@meridianbank.internal) detected in enforced mode. Deactivate or rotate credentials immediately via Admin API.'
      );
    }
  }

  // 6. Seed initial genesis audit entry if audit log is empty
  if ((await db.countAuditLogs()) === 0) {
    await appendAudit(db, {
      actorId: 'sys_echoform',
      actorName: 'Echoform Control Plane',
      actorRole: 'admin',
      appSource: 'admin',
      action: 'control_plane.initialized',
      resourceType: 'security',
      resourceId: authMode === 'demo_hybrid' ? 'meridianbank.internal' : 'enterprise_control_plane',
      summary:
        authMode === 'demo_hybrid'
          ? 'Echoform Control Plane Initialized (demo_hybrid loopback) — 7 connectors, 5 governance policies, 4 demo RBAC users, AES-256-GCM encryption, and live sandbox provisioned.'
          : 'Echoform Control Plane Initialized (enforced mode) — governance policies, AES-256-GCM encryption, and bootstrap administrator (mustChangePassword=true) provisioned.',
      outcome: 'success',
      metadata: {
        authMode,
        connectorsSeeded: 7,
        policiesSeeded: 5,
        usersSeeded,
        bootstrapMustChangePassword: authMode === 'enforced' && usersSeeded === 1,
      },
    });
  }
}
