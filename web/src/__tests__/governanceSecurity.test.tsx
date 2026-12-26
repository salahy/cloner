import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ActiveOperator,
  RetentionRunSummary,
  RetentionStatus,
  SecurityGovernanceConfig,
  WorkerTokenSummary,
} from '@cloner/shared';
import { api } from '../api/client';
import { GovernanceSecurityView } from '../components/GovernanceSecurityView';

const ADMIN_OP: ActiveOperator = {
  id: 'usr_admin_1',
  name: 'Nadia Khoury',
  email: 'nadia.khoury@corp.internal',
  role: 'admin',
  title: 'InfoSec Lead',
  department: 'Platform Security',
};

const LOADED_SECURITY_CONFIG: SecurityGovernanceConfig = {
  ssoProvider: 'entra_id',
  ssoTenantDomain: 'corp.internal',
  ssoEnforced: true,
  vaultProvider: 'hashicorp_vault',
  vaultAddress: 'https://vault.corp.internal:8200',
  fourEyesEnforced: true,
  piiRedactionEnabled: true,
  sensitiveWindowBlocklist: ['1Password', 'KeePassXC'],
  rawMediaRetentionDays: 7,
  auditRetentionYears: 7,
  siemExportTarget: 'splunk',
  siemEndpoint: 'https://splunk.corp.internal:8088',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const INITIAL_RETENTION_STATUS: RetentionStatus = {
  runsRetentionDays: 90,
  jobsRetentionDays: 30,
  auditArchiveDays: 90,
  archiveDir: '/var/echoform/data/archives',
  lastRun: null,
};

function stubBaselineGovernanceApis(options?: {
  tokens?: WorkerTokenSummary[];
  retention?: RetentionStatus;
}) {
  vi.spyOn(api, 'getReadinessReport').mockResolvedValue({
    scorePercent: 100,
    environment: 'production',
    encryptionAlgorithm: 'AES-256-GCM',
    authMode: 'enforced',
    checks: [],
    generatedAt: '2026-01-01T00:00:00.000Z',
  });
  vi.spyOn(api, 'getAuthMe').mockResolvedValue({
    authenticated: true,
    authMode: 'enforced',
    encryptionAtRest: true,
    user: {
      id: ADMIN_OP.id,
      email: ADMIN_OP.email,
      name: ADMIN_OP.name,
      role: 'admin',
      title: ADMIN_OP.title,
      department: ADMIN_OP.department,
      active: true,
      createdAt: '2026-01-01T00:00:00.000Z',
    },
  });
  vi.spyOn(api, 'listUsers').mockResolvedValue([]);
  vi.spyOn(api, 'listWorkerTokens').mockResolvedValue(options?.tokens ?? []);
  vi.spyOn(api, 'getRetentionStatus').mockResolvedValue(
    options?.retention ?? INITIAL_RETENTION_STATUS
  );
}

describe('GovernanceSecurityView controls, Worker Tokens & Data Retention', () => {
  beforeEach(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
      writable: true,
      configurable: true,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('keeps Save Security Config disabled until securityConfig loads and edits are made', async () => {
    stubBaselineGovernanceApis();

    const { rerender } = render(
      <GovernanceSecurityView
        securityConfig={null}
        policies={[]}
        loading={false}
        activeOperator={ADMIN_OP}
        isDemoMode={false}
        onSecurityConfigUpdated={vi.fn()}
        onPoliciesChanged={vi.fn()}
        onToast={vi.fn()}
      />
    );

    const saveBtn = document.getElementById('btn-save-security-config') as HTMLButtonElement;
    expect(saveBtn).toBeDisabled();
    expect(screen.getByText(/Security configuration unavailable/i)).toBeInTheDocument();

    // Once securityConfig loads, Save stays disabled until a field actually changes
    rerender(
      <GovernanceSecurityView
        securityConfig={LOADED_SECURITY_CONFIG}
        policies={[]}
        loading={false}
        activeOperator={ADMIN_OP}
        isDemoMode={false}
        onSecurityConfigUpdated={vi.fn()}
        onPoliciesChanged={vi.fn()}
        onToast={vi.fn()}
      />
    );

    expect(saveBtn).toBeDisabled();

    // Editing a non-downgrade field enables Save
    const user = userEvent.setup();
    const tenantInput = document.getElementById('gov-sso-tenant')!;
    await user.clear(tenantInput);
    await user.type(tenantInput, 'eu.corp.internal');
    expect(saveBtn).toBeEnabled();
  });

  it('triggers Confirm Security Downgrade modal before saving weakened controls', async () => {
    const user = userEvent.setup();
    stubBaselineGovernanceApis();
    const updatedConfig: SecurityGovernanceConfig = {
      ...LOADED_SECURITY_CONFIG,
      fourEyesEnforced: false,
    };
    const updateSpy = vi
      .spyOn(api, 'updateSecurityConfig')
      .mockResolvedValue(updatedConfig);
    const onUpdated = vi.fn();

    render(
      <GovernanceSecurityView
        securityConfig={LOADED_SECURITY_CONFIG}
        policies={[]}
        loading={false}
        activeOperator={ADMIN_OP}
        isDemoMode={false}
        onSecurityConfigUpdated={onUpdated}
        onPoliciesChanged={vi.fn()}
        onToast={vi.fn()}
      />
    );

    // Disable Four-Eyes Separation of Duties and click Save
    const fourEyesToggle = document.getElementById('gov-toggle-four-eyes') as HTMLInputElement;
    expect(fourEyesToggle.checked).toBe(true);
    await user.click(fourEyesToggle);
    await user.click(document.getElementById('btn-save-security-config')!);

    // Downgrade modal appears and API has NOT been called yet
    expect(document.getElementById('security-downgrade-modal')).toBeInTheDocument();
    expect(
      screen.getByText(/Disable Four-Eyes Separation of Duties/i)
    ).toBeInTheDocument();
    expect(updateSpy).not.toHaveBeenCalled();

    // Confirming calls updateSecurityConfig with only the changed field
    await user.click(document.getElementById('btn-confirm-security-downgrade')!);
    await waitFor(() => {
      expect(updateSpy).toHaveBeenCalledWith({ fourEyesEnforced: false });
    });
    expect(onUpdated).toHaveBeenCalledWith(updatedConfig);
    expect(document.getElementById('security-downgrade-modal')).not.toBeInTheDocument();
  });

  it('issues a Desktop Worker Token showing plaintext once, copies it, and supports revocation with confirmation', async () => {
    const user = userEvent.setup();
    const onToast = vi.fn();
    stubBaselineGovernanceApis({ tokens: [] });

    const issuedToken: WorkerTokenSummary = {
      id: 'wtok_1',
      name: 'Treasury VDI Pool East',
      workerIdPrefix: 'win-vdi-treasury-',
      tokenPrefix: 'efw_a1b2c3d4',
      scopes: ['worker:claim', 'worker:report'],
      createdBy: 'Nadia Khoury',
      createdAt: '2026-01-02T00:00:00.000Z',
      expiresAt: '2027-04-02T00:00:00.000Z',
    };
    const plaintextSecret = 'efw_a1b2c3d4e5f60718293a4b5c6d7e8f901122334455667788';

    const createTokenSpy = vi.spyOn(api, 'createWorkerToken').mockResolvedValue({
      token: issuedToken,
      plaintextToken: plaintextSecret,
    });
    const revokeTokenSpy = vi.spyOn(api, 'revokeWorkerToken').mockResolvedValue({
      ok: true,
      token: {
        ...issuedToken,
        revokedAt: '2026-01-03T12:00:00.000Z',
      },
    });

    render(
      <GovernanceSecurityView
        securityConfig={LOADED_SECURITY_CONFIG}
        policies={[]}
        loading={false}
        activeOperator={ADMIN_OP}
        isDemoMode={false}
        onSecurityConfigUpdated={vi.fn()}
        onPoliciesChanged={vi.fn()}
        onToast={onToast}
      />
    );

    // Open Issue Worker Token modal
    await user.click(document.getElementById('btn-open-issue-worker-token')!);
    expect(document.getElementById('issue-worker-token-modal')).toBeInTheDocument();

    // Fill token form & submit
    await user.type(
      document.getElementById('worker-token-name-input')!,
      'Treasury VDI Pool East'
    );
    await user.type(
      document.getElementById('worker-token-prefix-input')!,
      'win-vdi-treasury-'
    );
    await user.click(document.getElementById('btn-submit-issue-worker-token')!);

    await waitFor(() => {
      expect(createTokenSpy).toHaveBeenCalledWith({
        name: 'Treasury VDI Pool East',
        workerIdPrefix: 'win-vdi-treasury-',
        expiresInDays: 90,
      });
    });

    // Plaintext token is displayed ONCE with warning & Copy button
    expect(
      await screen.findByText(/Shown once — copy this token now/i)
    ).toBeInTheDocument();
    expect(
      document.getElementById('issued-worker-token-plaintext')
    ).toHaveTextContent(plaintextSecret);

    const clipboardSpy = vi.spyOn(navigator.clipboard, 'writeText');
    await user.click(document.getElementById('btn-copy-worker-token')!);
    expect(clipboardSpy).toHaveBeenCalledWith(plaintextSecret);
    expect(await screen.findByText(/^Copied$/i)).toBeInTheDocument();

    // Dismissing hides the plaintext secret permanently from DOM
    await user.click(document.getElementById('btn-dismiss-issued-worker-token')!);
    expect(document.getElementById('issued-worker-token-plaintext')).not.toBeInTheDocument();
    expect(screen.queryByText(plaintextSecret)).not.toBeInTheDocument();

    // Token appears in inventory table with prefix and active Revoke button
    expect(screen.getByText('Treasury VDI Pool East')).toBeInTheDocument();
    expect(screen.getByText('efw_a1b2c3d4…')).toBeInTheDocument();
    expect(screen.getByText('win-vdi-treasury-*')).toBeInTheDocument();

    // Click Revoke -> opens confirmation modal -> confirm revokes token
    await user.click(document.getElementById('btn-revoke-worker-token-wtok_1')!);
    expect(document.getElementById('revoke-worker-token-modal')).toBeInTheDocument();
    expect(revokeTokenSpy).not.toHaveBeenCalled();

    await user.click(document.getElementById('btn-confirm-revoke-worker-token')!);
    await waitFor(() => {
      expect(revokeTokenSpy).toHaveBeenCalledWith('wtok_1');
    });

    // Modal closes and token row shows Revoked status with button removed
    expect(document.getElementById('revoke-worker-token-modal')).not.toBeInTheDocument();
    expect(
      document.getElementById('btn-revoke-worker-token-wtok_1')
    ).not.toBeInTheDocument();
    expect(screen.getAllByText('Revoked').length).toBeGreaterThanOrEqual(1);
  });

  it('displays Data Retention & Cold Archive status and executes an on-demand archive run', async () => {
    const user = userEvent.setup();
    const onToast = vi.fn();
    stubBaselineGovernanceApis({ retention: INITIAL_RETENTION_STATUS });

    const runSummary: RetentionRunSummary = {
      archivedRuns: 14,
      prunedRuns: 14,
      archivedJobs: 6,
      prunedJobs: 6,
      archivedAuditRows: 120,
      archivePath: '/var/echoform/data/archives/retention-2026-12-26.ndjson',
      ranAt: '2026-12-26T07:00:00.000Z',
    };
    const runRetentionSpy = vi
      .spyOn(api, 'runDataRetention')
      .mockResolvedValue(runSummary);
    vi.spyOn(api, 'getRetentionStatus')
      .mockResolvedValueOnce(INITIAL_RETENTION_STATUS)
      .mockResolvedValue({
        ...INITIAL_RETENTION_STATUS,
        lastRun: runSummary,
      });

    render(
      <GovernanceSecurityView
        securityConfig={LOADED_SECURITY_CONFIG}
        policies={[]}
        loading={false}
        activeOperator={ADMIN_OP}
        isDemoMode={false}
        onSecurityConfigUpdated={vi.fn()}
        onPoliciesChanged={vi.fn()}
        onToast={onToast}
      />
    );

    // Configured windows & archive directory appear
    expect(await screen.findByText('/var/echoform/data/archives', { exact: false })).toBeInTheDocument();
    expect(screen.getAllByText('90d').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText('30d')).toBeInTheDocument();
    expect(screen.getByText(/No archive cycle has completed yet/i)).toBeInTheDocument();

    // Trigger immediate retention & cold archive run
    await user.click(document.getElementById('btn-run-retention-now')!);

    await waitFor(() => {
      expect(runRetentionSpy).toHaveBeenCalledTimes(1);
    });

    const summaryBox = await screen.findByText(
      /Runs: 14 archived \/ 14 pruned/i
    );
    expect(summaryBox).toBeInTheDocument();
    expect(screen.getByText(/Jobs: 6 archived \/ 6 pruned/i)).toBeInTheDocument();
    expect(screen.getByText(/Audit: 120 snapshotted/i)).toBeInTheDocument();
    expect(
      screen.getByText(/retention-2026-12-26\.ndjson/i)
    ).toBeInTheDocument();
  });
});
