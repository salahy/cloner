import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  KeyRound,
  Lock,
  LogIn,
  LogOut,
  Plus,
  RefreshCw,
  Save,
  ShieldAlert,
  ShieldCheck,
  ShieldEllipsis,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import type {
  ActiveOperator,
  AuthSessionState,
  AuthUser,
  GovernancePolicy,
  ProductionReadinessReport,
  ReadinessCheckItem,
  SecurityGovernanceConfig,
  UserRole,
} from '@cloner/shared';
import { api, ApiError } from '../api/client';

export interface GovernanceSecurityViewProps {
  securityConfig: SecurityGovernanceConfig | null;
  policies: GovernancePolicy[];
  loading: boolean;
  activeOperator: ActiveOperator;
  /** True only when the server confirmed demo_hybrid mode. */
  isDemoMode?: boolean;
  onSecurityConfigUpdated: (config: SecurityGovernanceConfig) => void;
  onPoliciesChanged: () => Promise<void> | void;
  onAuthenticatedOperator?: (user: AuthUser) => void;
  onSignedOut?: () => void;
  onToast: (message: string, isError?: boolean) => void;
}

const SSO_PROVIDERS: Array<{
  value: SecurityGovernanceConfig['ssoProvider'];
  label: string;
}> = [
  { value: 'entra_id', label: 'Microsoft Entra ID (OIDC / SAML 2.0)' },
  { value: 'okta', label: 'Okta Workforce Identity' },
  { value: 'ping_identity', label: 'Ping Identity / PingFederate' },
  { value: 'local_demo', label: 'Local Directory (Demo)' },
];

const VAULT_PROVIDERS: Array<{
  value: SecurityGovernanceConfig['vaultProvider'];
  label: string;
}> = [
  { value: 'hashicorp_vault', label: 'HashiCorp Vault Enterprise' },
  { value: 'cyberark', label: 'CyberArk Conjur / PAM' },
  { value: 'azure_key_vault', label: 'Azure Key Vault HSM' },
  { value: 'aws_secrets', label: 'AWS Secrets Manager' },
  { value: 'local_encrypted', label: 'Local AES-256 Encrypted Store' },
];

const SIEM_TARGETS: Array<{
  value: SecurityGovernanceConfig['siemExportTarget'];
  label: string;
}> = [
  { value: 'splunk', label: 'Splunk HEC (Enterprise Security)' },
  { value: 'microsoft_sentinel', label: 'Microsoft Sentinel' },
  { value: 'datadog', label: 'Datadog Cloud SIEM' },
  { value: 'none', label: 'Local Ledger Only (No External SIEM)' },
];

const ENFORCEMENT_MODES: Array<{
  value: GovernancePolicy['enforcement'];
  label: string;
}> = [
  { value: 'require_approval', label: 'Require Maker-Checker Approval' },
  { value: 'block', label: 'Hard Block Execution' },
  { value: 'redact', label: 'Auto-Redact Sensitive Data' },
  { value: 'audit_only', label: 'Log Warning (Audit Only)' },
];

const USER_ROLES: Array<{ value: UserRole; label: string }> = [
  { value: 'maker', label: 'Maker (Analyst)' },
  { value: 'checker', label: 'Checker (VP Control)' },
  { value: 'admin', label: 'Admin (InfoSec)' },
  { value: 'auditor', label: 'Auditor (Compliance)' },
];

const DEMO_LOGIN_ACCOUNTS: Array<{
  email: string;
  role: string;
  label: string;
}> = [
  {
    email: 'maya.chen@meridianbank.internal',
    role: 'MAKER',
    label: 'Maya Chen',
  },
  {
    email: 'david.alvarez@meridianbank.internal',
    role: 'CHECKER',
    label: 'David Alvarez',
  },
  {
    email: 'nadia.khoury@meridianbank.internal',
    role: 'ADMIN',
    label: 'Nadia Khoury',
  },
  {
    email: 'robert.patel@meridianbank.internal',
    role: 'AUDITOR',
    label: 'Robert Patel',
  },
];

interface PolicyDraft {
  enabled: boolean;
  enforcement: GovernancePolicy['enforcement'];
  thresholdAmount: string;
  allowedDomainsText: string;
  requireFourEyes: boolean;
}

function categoryLabel(category: GovernancePolicy['category']): string {
  switch (category) {
    case 'maker_checker':
      return 'Maker-Checker';
    case 'egress':
      return 'Egress Control';
    case 'privacy':
      return 'Privacy & PII';
    case 'rate_limit':
      return 'Rate Limit';
    case 'promotion':
      return 'Lifecycle Promotion';
  }
}

function readinessCheckTagClass(status: ReadinessCheckItem['status']): string {
  if (status === 'pass') return 'tag-ready';
  if (status === 'warn') return 'tag-amber';
  return 'tag-signal';
}

function readinessSummaryLabel(score: number): string {
  if (score >= 85) return 'Enterprise Ready';
  if (score >= 65) return 'Needs Attention';
  return 'Action Required';
}

export function GovernanceSecurityView({
  securityConfig,
  policies,
  loading,
  activeOperator,
  isDemoMode = false,
  onSecurityConfigUpdated,
  onPoliciesChanged,
  onAuthenticatedOperator,
  onSignedOut,
  onToast,
}: GovernanceSecurityViewProps) {
  const [secDraft, setSecDraft] = useState<Partial<SecurityGovernanceConfig>>(
    {}
  );
  const [newBlocklistApp, setNewBlocklistApp] = useState('');
  const [savingSecurity, setSavingSecurity] = useState(false);
  const [pendingDowngradeReasons, setPendingDowngradeReasons] = useState<
    string[] | null
  >(null);

  // Per-policy local draft map
  const [policyDrafts, setPolicyDrafts] = useState<
    Record<string, PolicyDraft>
  >({});
  const [savingPolicyId, setSavingPolicyId] = useState<string | null>(null);

  // Production Readiness Scorecard state
  const [readiness, setReadiness] = useState<ProductionReadinessReport | null>(
    null
  );
  const [loadingReadiness, setLoadingReadiness] = useState(true);
  const [readinessError, setReadinessError] = useState<string | null>(null);

  // Enterprise Users & Auth Session state
  const [authSession, setAuthSession] = useState<AuthSessionState | null>(null);
  const [users, setUsers] = useState<AuthUser[]>([]);
  const [loadingUsers, setLoadingUsers] = useState(true);
  const [usersError, setUsersError] = useState<string | null>(null);
  const [usersRestricted, setUsersRestricted] = useState(false);
  const [showAddUserForm, setShowAddUserForm] = useState(false);
  const [creatingUser, setCreatingUser] = useState(false);
  const [newUserName, setNewUserName] = useState('');
  const [newUserEmail, setNewUserEmail] = useState('');
  const [newUserPassword, setNewUserPassword] = useState('');
  const [newUserRole, setNewUserRole] = useState<UserRole>('checker');
  const [newUserTitle, setNewUserTitle] = useState('');
  const [newUserDept, setNewUserDept] = useState('');

  // Real Email & Password Sign-In Modal state (never prefilled with credentials)
  const [showSignInModal, setShowSignInModal] = useState(false);
  const [loginEmail, setLoginEmail] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [signingIn, setSigningIn] = useState(false);
  const [signingOut, setSigningOut] = useState(false);

  const refreshReadinessAndAuth = useCallback(async () => {
    setLoadingReadiness(true);
    setLoadingUsers(true);
    setReadinessError(null);
    setUsersError(null);
    setUsersRestricted(false);
    const [readinessRes, authRes, usersRes] = await Promise.allSettled([
      api.getReadinessReport(),
      api.getAuthMe(),
      api.listUsers(),
    ]);
    if (readinessRes.status === 'fulfilled') {
      setReadiness(readinessRes.value);
    } else {
      setReadinessError(
        readinessRes.reason instanceof Error
          ? readinessRes.reason.message
          : 'Failed to load production readiness checks.'
      );
    }
    if (authRes.status === 'fulfilled') setAuthSession(authRes.value);
    if (usersRes.status === 'fulfilled') {
      setUsers(usersRes.value);
    } else if (
      usersRes.reason instanceof ApiError &&
      usersRes.reason.status === 403
    ) {
      setUsersRestricted(true);
    } else {
      setUsersError(
        usersRes.reason instanceof Error
          ? usersRes.reason.message
          : 'Failed to load enterprise user directory.'
      );
    }
    setLoadingReadiness(false);
    setLoadingUsers(false);
  }, []);

  useEffect(() => {
    let cancelled = false;
    async function loadInitial() {
      setReadinessError(null);
      setUsersError(null);
      setUsersRestricted(false);
      const [readinessRes, authRes, usersRes] = await Promise.allSettled([
        api.getReadinessReport(),
        api.getAuthMe(),
        api.listUsers(),
      ]);
      if (cancelled) return;
      if (readinessRes.status === 'fulfilled') {
        setReadiness(readinessRes.value);
      } else {
        setReadinessError(
          readinessRes.reason instanceof Error
            ? readinessRes.reason.message
            : 'Failed to load production readiness checks.'
        );
      }
      if (authRes.status === 'fulfilled') setAuthSession(authRes.value);
      if (usersRes.status === 'fulfilled') {
        setUsers(usersRes.value);
      } else if (
        usersRes.reason instanceof ApiError &&
        usersRes.reason.status === 403
      ) {
        setUsersRestricted(true);
      } else {
        setUsersError(
          usersRes.reason instanceof Error
            ? usersRes.reason.message
            : 'Failed to load enterprise user directory.'
        );
      }
      setLoadingReadiness(false);
      setLoadingUsers(false);
    }
    void loadInitial();
    return () => {
      cancelled = true;
    };
  }, []);

  async function handleCreateUser() {
    if (!newUserName.trim() || !newUserEmail.trim() || !newUserPassword.trim()) {
      onToast('Name, email, and password are required.', true);
      return;
    }
    setCreatingUser(true);
    try {
      const created = await api.createUser({
        name: newUserName.trim(),
        email: newUserEmail.trim(),
        password: newUserPassword,
        role: newUserRole,
        title: newUserTitle.trim() || undefined,
        department: newUserDept.trim() || undefined,
      });
      setUsers((prev) => [created, ...prev.filter((u) => u.id !== created.id)]);
      setNewUserName('');
      setNewUserEmail('');
      setNewUserPassword('');
      setNewUserTitle('');
      setNewUserDept('');
      setShowAddUserForm(false);
      onToast(`Created enterprise user "${created.name}" (${created.role.toUpperCase()}).`);
    } catch (err) {
      onToast(
        err instanceof Error ? err.message : 'Failed to create enterprise user',
        true
      );
    } finally {
      setCreatingUser(false);
    }
  }

  async function handleSignIn() {
    if (!loginEmail.trim() || !loginPassword) {
      onToast('Email and password are required to sign in.', true);
      return;
    }
    setSigningIn(true);
    try {
      const session = await api.login({
        email: loginEmail.trim(),
        password: loginPassword,
      });
      setAuthSession(session);
      setLoginPassword('');
      onAuthenticatedOperator?.(session.user);
      setShowSignInModal(false);
      void refreshReadinessAndAuth();
      onToast(
        `Signed in as ${session.user.name} (${session.user.role.toUpperCase()}) with signed HttpOnly session cookie.`
      );
    } catch (err) {
      onToast(
        err instanceof Error ? err.message : 'Invalid email or password',
        true
      );
    } finally {
      setSigningIn(false);
    }
  }

  async function handleSignOut() {
    setSigningOut(true);
    try {
      await api.logout();
      onSignedOut?.();
      await refreshReadinessAndAuth();
      onToast('Signed out of cryptographically signed session.');
    } catch (err) {
      onToast(
        err instanceof Error ? err.message : 'Failed to sign out',
        true
      );
    } finally {
      setSigningOut(false);
    }
  }

  const effectiveConfig: SecurityGovernanceConfig | null = securityConfig
    ? {
        ...securityConfig,
        ...secDraft,
      }
    : null;

  const hasSecDraftChanges = Object.keys(secDraft).length > 0;

  function setSecField<K extends keyof SecurityGovernanceConfig>(
    key: K,
    value: SecurityGovernanceConfig[K]
  ) {
    setSecDraft((prev) => ({ ...prev, [key]: value }));
  }

  function handleAddBlocklistItem() {
    if (!effectiveConfig) return;
    const trimmed = newBlocklistApp.trim();
    if (!trimmed) return;
    const current = effectiveConfig.sensitiveWindowBlocklist;
    if (current.some((item) => item.toLowerCase() === trimmed.toLowerCase())) {
      setNewBlocklistApp('');
      return;
    }
    setSecField('sensitiveWindowBlocklist', [...current, trimmed]);
    setNewBlocklistApp('');
  }

  function handleRemoveBlocklistItem(target: string) {
    if (!effectiveConfig) return;
    setSecField(
      'sensitiveWindowBlocklist',
      effectiveConfig.sensitiveWindowBlocklist.filter((item) => item !== target)
    );
  }

  function detectSecurityDowngrades(): string[] {
    if (!securityConfig) return [];
    const reasons: string[] = [];
    if (securityConfig.fourEyesEnforced && secDraft.fourEyesEnforced === false) {
      reasons.push('Disable Four-Eyes Separation of Duties');
    }
    if (securityConfig.piiRedactionEnabled && secDraft.piiRedactionEnabled === false) {
      reasons.push('Disable On-Device PII Redaction');
    }
    if (securityConfig.ssoEnforced && secDraft.ssoEnforced === false) {
      reasons.push('Disable Enterprise SSO Enforcement');
    }
    if (
      securityConfig.sensitiveWindowBlocklist.length > 0 &&
      secDraft.sensitiveWindowBlocklist !== undefined &&
      secDraft.sensitiveWindowBlocklist.length === 0
    ) {
      reasons.push('Clear all Sensitive-Window Blocklist patterns');
    }
    return reasons;
  }

  async function commitSaveSecurityConfig() {
    if (!securityConfig || !hasSecDraftChanges) return;
    setSavingSecurity(true);
    try {
      // Send only changed fields so unloaded or untouched server settings are never overwritten.
      const patch: Partial<SecurityGovernanceConfig> = {};
      if (secDraft.ssoProvider !== undefined) patch.ssoProvider = secDraft.ssoProvider;
      if (secDraft.ssoTenantDomain !== undefined) {
        patch.ssoTenantDomain = secDraft.ssoTenantDomain.trim();
      }
      if (secDraft.ssoEnforced !== undefined) patch.ssoEnforced = secDraft.ssoEnforced;
      if (secDraft.vaultProvider !== undefined) patch.vaultProvider = secDraft.vaultProvider;
      if (secDraft.vaultAddress !== undefined) {
        patch.vaultAddress = secDraft.vaultAddress.trim();
      }
      if (secDraft.fourEyesEnforced !== undefined) {
        patch.fourEyesEnforced = secDraft.fourEyesEnforced;
      }
      if (secDraft.piiRedactionEnabled !== undefined) {
        patch.piiRedactionEnabled = secDraft.piiRedactionEnabled;
      }
      if (secDraft.sensitiveWindowBlocklist !== undefined) {
        patch.sensitiveWindowBlocklist = secDraft.sensitiveWindowBlocklist;
      }
      if (secDraft.rawMediaRetentionDays !== undefined) {
        patch.rawMediaRetentionDays = Math.max(
          1,
          Number(secDraft.rawMediaRetentionDays) || 7
        );
      }
      if (secDraft.auditRetentionYears !== undefined) {
        patch.auditRetentionYears = Math.max(
          1,
          Number(secDraft.auditRetentionYears) || 7
        );
      }
      if (secDraft.siemExportTarget !== undefined) {
        patch.siemExportTarget = secDraft.siemExportTarget;
      }
      if (secDraft.siemEndpoint !== undefined) {
        patch.siemEndpoint = secDraft.siemEndpoint.trim();
      }

      const updated = await api.updateSecurityConfig(patch);
      onSecurityConfigUpdated(updated);
      setSecDraft({});
      setPendingDowngradeReasons(null);
      onToast('Enterprise security, SSO & Vault configuration saved.');
    } catch (err) {
      onToast(
        err instanceof Error
          ? err.message
          : 'Failed to save security configuration',
        true
      );
    } finally {
      setSavingSecurity(false);
    }
  }

  function handleSaveSecurityConfig() {
    if (!securityConfig || !hasSecDraftChanges) return;
    const downgrades = detectSecurityDowngrades();
    if (downgrades.length > 0) {
      setPendingDowngradeReasons(downgrades);
      return;
    }
    void commitSaveSecurityConfig();
  }

  function getPolicyDraft(policy: GovernancePolicy): PolicyDraft {
    return (
      policyDrafts[policy.id] ?? {
        enabled: policy.enabled,
        enforcement: policy.enforcement,
        thresholdAmount:
          policy.thresholdAmount !== undefined
            ? String(policy.thresholdAmount)
            : '',
        allowedDomainsText: (policy.allowedDomains ?? []).join(', '),
        requireFourEyes: Boolean(policy.requireFourEyes),
      }
    );
  }

  function updatePolicyDraft(
    policy: GovernancePolicy,
    patch: Partial<PolicyDraft>
  ) {
    const current = getPolicyDraft(policy);
    setPolicyDrafts((prev) => ({
      ...prev,
      [policy.id]: { ...current, ...patch },
    }));
  }

  async function handleSavePolicy(policy: GovernancePolicy) {
    const draft = getPolicyDraft(policy);
    setSavingPolicyId(policy.id);
    try {
      const payload: Parameters<typeof api.updatePolicy>[1] = {
        enabled: draft.enabled,
        enforcement: draft.enforcement,
        requireFourEyes: draft.requireFourEyes,
      };
      if (
        policy.thresholdAmount !== undefined ||
        draft.thresholdAmount.trim() !== ''
      ) {
        const parsed = Number(draft.thresholdAmount);
        if (Number.isFinite(parsed) && parsed >= 0) {
          payload.thresholdAmount = parsed;
        }
      }
      if (
        policy.allowedDomains !== undefined ||
        policy.category === 'egress'
      ) {
        payload.allowedDomains = draft.allowedDomainsText
          .split(',')
          .map((d) => d.trim())
          .filter(Boolean);
      }

      await api.updatePolicy(policy.id, payload);
      await onPoliciesChanged();
      setPolicyDrafts((prev) => {
        const next = { ...prev };
        delete next[policy.id];
        return next;
      });
      onToast(`Saved Policy-as-Code rule "${policy.name}".`);
    } catch (err) {
      onToast(
        err instanceof Error ? err.message : 'Failed to save policy',
        true
      );
    } finally {
      setSavingPolicyId(null);
    }
  }

  return (
    <div className="forge-stage">
      <div className="stage-intro">
        <div className="stage-intro-copy">
          <span className="stage-eyebrow">
            Echoform Workforce · Security & Governance
          </span>
          <h1 className="stage-heading">
            Identity, Vault & Policy-as-Code Admin
          </h1>
          <p className="stage-description">
            Configure enterprise SSO federation, hardware Vault bindings,
            Four-Eyes Separation of Duties, capture privacy guardrails, and
            deterministic Policy-as-Code rules enforced at agent runtime.
          </p>
        </div>
        <div className="stage-actions">
          <span className="tag tag-slate">
            <Users size={12} />
            Operator: {activeOperator.name} ({activeOperator.role.toUpperCase()})
          </span>
          <button
            id="btn-open-signin-modal"
            type="button"
            className="btn btn-sm"
            onClick={() => setShowSignInModal(true)}
          >
            <LogIn size={14} />
            Sign In
          </button>
          <button
            id="btn-save-security-config"
            type="button"
            className="btn btn-primary"
            disabled={savingSecurity || loading || !securityConfig || !hasSecDraftChanges}
            onClick={handleSaveSecurityConfig}
          >
            {savingSecurity ? <span className="spinner" /> : <Save size={15} />}
            Save Security Config
          </button>
        </div>
      </div>

      {activeOperator.role !== 'admin' && (
        <div
          className="admin-role-notice"
          role="note"
          aria-live="polite"
        >
          <Lock size={14} />
          <span>
            <strong>Admin role required to save changes</strong> — Signed in as{' '}
            {activeOperator.name} ({activeOperator.role.toUpperCase()}). Switch
            to or sign in as an Admin account to modify security config or
            policies.
          </span>
        </div>
      )}

      {/* SECTION 0: LIVE PRODUCTION READINESS SCORECARD */}
      <section
        className="readiness-scorecard"
        aria-label="Production Readiness Scorecard"
      >
        <div className="readiness-scorecard-head">
          <div className="readiness-score-block">
            <span className="stage-eyebrow">
              Echoform v3 · Live Production Readiness Audit
            </span>
            <div className="readiness-score-row">
              <span
                className={`readiness-score-num ${
                  readiness
                    ? readiness.scorePercent >= 85
                      ? 'is-ready'
                      : readiness.scorePercent >= 65
                        ? 'is-amber'
                        : 'is-signal'
                    : ''
                }`}
              >
                {readiness ? `${readiness.scorePercent}%` : '—'}
              </span>
              <span className="readiness-score-label">
                {readiness
                  ? readinessSummaryLabel(readiness.scorePercent)
                  : 'Evaluating…'}
              </span>
            </div>
          </div>

          <div className="readiness-meta-pills">
            {readiness && (
              <>
                <span className="tag tag-ready mono">
                  <Lock size={11} />
                  {readiness.encryptionAlgorithm}
                </span>
                <span
                  className={`tag mono ${
                    readiness.authMode === 'enforced'
                      ? 'tag-ready'
                      : 'tag-amber'
                  }`}
                >
                  Auth: {readiness.authMode}
                </span>
                <span className="tag tag-slate mono">
                  Env: {readiness.environment}
                </span>
              </>
            )}
            <button
              id="btn-refresh-readiness"
              type="button"
              className="btn btn-sm btn-ghost"
              disabled={loadingReadiness}
              onClick={() => void refreshReadinessAndAuth()}
            >
              <RefreshCw size={13} />
              Refresh
            </button>
          </div>
        </div>

        {/* Readiness Progress Meter */}
        <div className="readiness-meter" role="progressbar" aria-valuenow={readiness?.scorePercent ?? 0} aria-valuemin={0} aria-valuemax={100}>
          <div
            className={`readiness-meter-fill ${
              readiness
                ? readiness.scorePercent >= 85
                  ? 'is-ready'
                  : readiness.scorePercent >= 65
                    ? 'is-amber'
                    : 'is-signal'
                : ''
            }`}
            style={{ width: `${Math.min(100, Math.max(0, readiness?.scorePercent ?? 0))}%` }}
          />
        </div>

        {readiness && readiness.authMode === 'demo_hybrid' && (
          <div
            className="admin-role-notice"
            role="note"
            style={{ marginTop: 12 }}
          >
            <ShieldEllipsis size={15} />
            <span>
              <strong>97% in local demo_hybrid mode (8/9 PASS · 1 WARN)</strong>{' '}
              — The 1-click Demo Role Switcher stays enabled for local evaluation.
              Run <code>npm run start:enforced</code> (or set{' '}
              <code>ECHOFORM_AUTH_MODE=enforced</code> +{' '}
              <code>ECHOFORM_MASTER_KEY</code> in <code>.env</code> / Docker) to
              enforce strict <code>scrypt</code> / OIDC HttpOnly cookies and lock{' '}
              <strong>100% (9/9 PASS)</strong>.
            </span>
          </div>
        )}

        {loadingReadiness && !readiness ? (
          <div className="empty-state" style={{ padding: '20px 12px' }}>
            <span className="spinner" />
            <p>Running live security, runtime, and governance checks…</p>
          </div>
        ) : readinessError && !readiness ? (
          <div className="ent-banner is-signal" role="alert" style={{ marginTop: 12 }}>
            <div className="ent-banner-copy">
              <ShieldAlert size={15} style={{ marginTop: 2, flexShrink: 0 }} />
              <div>
                <div className="ent-banner-title">Readiness check failed</div>
                <p className="ent-banner-desc">{readinessError}</p>
              </div>
            </div>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => void refreshReadinessAndAuth()}
            >
              Retry
            </button>
          </div>
        ) : readiness ? (
          <div className="readiness-check-grid">
            {readiness.checks.map((chk) => (
              <div key={chk.id} className="readiness-check-row">
                <div className="readiness-check-top">
                  <div className="readiness-check-title-wrap">
                    {chk.status === 'pass' ? (
                      <CheckCircle2 size={14} color="var(--accent-ready)" />
                    ) : chk.status === 'warn' ? (
                      <AlertTriangle size={14} color="var(--accent-amber)" />
                    ) : (
                      <ShieldAlert size={14} color="var(--accent-signal)" />
                    )}
                    <span className="readiness-check-label">{chk.label}</span>
                  </div>
                  <div style={{ display: 'flex', gap: 5, alignItems: 'center' }}>
                    <span className="tag mono">{chk.category}</span>
                    <span
                      className={`tag mono ${readinessCheckTagClass(chk.status)}`}
                    >
                      {chk.status.toUpperCase()}
                    </span>
                  </div>
                </div>
                <p className="readiness-check-detail">{chk.detail}</p>
              </div>
            ))}
          </div>
        ) : null}
      </section>

      {loading && !securityConfig ? (
        <div className="panel">
          <div className="empty-state">
            <span className="spinner" />
            <h3>Loading enterprise governance configuration…</h3>
          </div>
        </div>
      ) : (
        <div className="gov-layout">
          {/* SECTION 0B: ENTERPRISE USERS & AUTHENTICATION */}
          <section
            className="panel"
            aria-label="Enterprise Users and Authentication"
          >
            <div className="panel-header">
              <div>
                <h2 className="panel-title">
                  <Users
                    size={15}
                    style={{ marginRight: 7, verticalAlign: -2 }}
                  />
                  Enterprise Users &amp; Authentication
                </h2>
                <p className="panel-subtitle">
                  Manage local RBAC directory accounts, inspect signed HttpOnly
                  session state, and test real email/password sign-in.
                </p>
              </div>

              <div className="stage-actions">
                {authSession && (
                  <span
                    className={`tag mono ${
                      authSession.authenticated ? 'tag-ready' : 'tag-amber'
                    }`}
                  >
                    <Lock size={11} />
                    {authSession.authenticated
                      ? `Signed In · ${authSession.user.email}`
                      : `Session: ${authSession.authMode}`}
                  </span>
                )}
                <button
                  id="btn-section-signin"
                  type="button"
                  className="btn btn-sm"
                  onClick={() => setShowSignInModal(true)}
                >
                  <LogIn size={13} />
                  Sign In with Email &amp; Password
                </button>
                {authSession?.authenticated && (
                  <button
                    id="btn-sign-out"
                    type="button"
                    className="btn btn-sm btn-ghost"
                    disabled={signingOut}
                    onClick={() => void handleSignOut()}
                  >
                    <LogOut size={13} />
                    Sign Out
                  </button>
                )}
                <button
                  id="btn-toggle-create-user"
                  type="button"
                  className="btn btn-sm btn-primary"
                  onClick={() => setShowAddUserForm((prev) => !prev)}
                >
                  <UserPlus size={13} />
                  {showAddUserForm ? 'Close Form' : 'Add Enterprise User'}
                </button>
              </div>
            </div>

            <div
              className="panel-body"
              style={{ display: 'flex', flexDirection: 'column', gap: 16 }}
            >
              {showAddUserForm && (
                <div className="km-form-box">
                  <span className="field-label">
                    Provision New Enterprise User (scrypt password hash)
                  </span>
                  <div className="gov-form-grid">
                    <label className="field">
                      <span className="field-label">Full Name *</span>
                      <input
                        id="new-user-name"
                        type="text"
                        className="input"
                        placeholder="e.g., Elena Rostova"
                        value={newUserName}
                        onChange={(e) => setNewUserName(e.target.value)}
                        disabled={creatingUser}
                      />
                    </label>
                    <label className="field">
                      <span className="field-label">Corporate Email *</span>
                      <input
                        id="new-user-email"
                        type="email"
                        className="input mono"
                        placeholder="jane.doe@company.internal"
                        value={newUserEmail}
                        onChange={(e) => setNewUserEmail(e.target.value)}
                        disabled={creatingUser}
                      />
                    </label>
                    <label className="field">
                      <span className="field-label">Initial Password *</span>
                      <input
                        id="new-user-password"
                        type="password"
                        className="input mono"
                        placeholder="Minimum 8 characters"
                        value={newUserPassword}
                        onChange={(e) => setNewUserPassword(e.target.value)}
                        disabled={creatingUser}
                      />
                    </label>
                    <label className="field">
                      <span className="field-label">RBAC Role</span>
                      <select
                        id="new-user-role"
                        className="select"
                        value={newUserRole}
                        onChange={(e) =>
                          setNewUserRole(e.target.value as UserRole)
                        }
                        disabled={creatingUser}
                      >
                        {USER_ROLES.map((r) => (
                          <option key={r.value} value={r.value}>
                            {r.label}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="field">
                      <span className="field-label">Title</span>
                      <input
                        id="new-user-title"
                        type="text"
                        className="input"
                        placeholder="VP, Risk & Treasury Control"
                        value={newUserTitle}
                        onChange={(e) => setNewUserTitle(e.target.value)}
                        disabled={creatingUser}
                      />
                    </label>
                    <label className="field">
                      <span className="field-label">Department</span>
                      <input
                        id="new-user-dept"
                        type="text"
                        className="input"
                        placeholder="Global Operations Control"
                        value={newUserDept}
                        onChange={(e) => setNewUserDept(e.target.value)}
                        disabled={creatingUser}
                      />
                    </label>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost"
                      disabled={creatingUser}
                      onClick={() => setShowAddUserForm(false)}
                    >
                      Cancel
                    </button>
                    <button
                      id="btn-submit-new-user"
                      type="button"
                      className="btn btn-sm btn-primary"
                      disabled={creatingUser}
                      onClick={() => void handleCreateUser()}
                    >
                      {creatingUser ? (
                        <span className="spinner" />
                      ) : (
                        <UserPlus size={13} />
                      )}
                      Create Enterprise User
                    </button>
                  </div>
                </div>
              )}

              {loadingUsers && users.length === 0 ? (
                <div className="empty-state" style={{ padding: '24px 12px' }}>
                  <span className="spinner" />
                  <p>Loading enterprise directory…</p>
                </div>
              ) : usersRestricted ? (
                <div className="admin-role-notice" role="note">
                  <Lock size={14} />
                  <span>
                    User directory visibility is restricted to Admin and Auditor roles.
                  </span>
                </div>
              ) : usersError && users.length === 0 ? (
                <div className="ent-banner is-signal" role="alert">
                  <div className="ent-banner-copy">
                    <ShieldAlert size={15} style={{ marginTop: 2, flexShrink: 0 }} />
                    <div>
                      <div className="ent-banner-title">Could not load user directory</div>
                      <p className="ent-banner-desc">{usersError}</p>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => void refreshReadinessAndAuth()}
                  >
                    Retry
                  </button>
                </div>
              ) : users.length === 0 ? (
                <p className="panel-subtitle">
                  No users returned from enterprise directory.
                </p>
              ) : (
                <div className="live-table-wrap">
                  <table className="user-table">
                    <thead>
                      <tr>
                        <th>Operator</th>
                        <th>Email</th>
                        <th>RBAC Role</th>
                        <th>Title &amp; Department</th>
                        <th>Status</th>
                        <th>Last Login</th>
                      </tr>
                    </thead>
                    <tbody>
                      {users.map((u) => (
                        <tr key={u.id}>
                          <td>
                            <strong>{u.name}</strong>
                          </td>
                          <td className="mono">{u.email}</td>
                          <td>
                            <span className={`rail-role-pill role-${u.role}`}>
                              {u.role}
                            </span>
                          </td>
                          <td>
                            <div>{u.title || '—'}</div>
                            {u.department && (
                              <span
                                style={{
                                  fontSize: '0.68rem',
                                  color: 'var(--ink-muted)',
                                }}
                              >
                                {u.department}
                              </span>
                            )}
                          </td>
                          <td>
                            <span
                              className={`tag ${
                                u.active ? 'tag-ready' : 'tag-signal'
                              }`}
                            >
                              {u.active ? 'Active' : 'Disabled'}
                            </span>
                          </td>
                          <td className="mono" style={{ fontSize: '0.7rem' }}>
                            {u.lastLoginAt
                              ? new Date(u.lastLoginAt).toLocaleString()
                              : 'Never'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </section>

          {/* SECTION 1: Identity (SSO), Vault & Enterprise Readiness */}
          <section className="panel" aria-label="Identity, Vault and Privacy">
            <div className="panel-header">
              <div>
                <h2 className="panel-title">
                  <Lock size={15} style={{ marginRight: 7, verticalAlign: -2 }} />
                  Identity (SSO), Secrets Vault & Enterprise Readiness
                </h2>
                <p className="panel-subtitle">
                  Controls identity federation, secret retrieval paths, media
                  retention, and capture-time privacy blocklists across Echoform
                  Capture and Echoform Workforce.
                </p>
              </div>
              {effectiveConfig && (
                <span
                  className={`tag ${
                    effectiveConfig.fourEyesEnforced ? 'tag-ready' : 'tag-amber'
                  }`}
                >
                  <ShieldCheck size={12} />
                  {effectiveConfig.fourEyesEnforced
                    ? 'Four-Eyes Active'
                    : 'Four-Eyes Relaxed'}
                </span>
              )}
            </div>

            {!effectiveConfig ? (
              <div className="panel-body">
                <div className="ent-banner is-signal" role="alert">
                  <div className="ent-banner-copy">
                    <ShieldAlert size={16} style={{ marginTop: 2, flexShrink: 0 }} />
                    <div>
                      <div className="ent-banner-title">
                        Security configuration unavailable
                      </div>
                      <p className="ent-banner-desc">
                        The live security configuration could not be loaded from the server. Editing is disabled to prevent overwriting active controls with defaults.
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => void onPoliciesChanged()}
                  >
                    Retry
                  </button>
                </div>
              </div>
            ) : (
            <div className="panel-body">
              <div className="gov-form-grid">
                <label className="field">
                  <span className="field-label">Enterprise SSO Provider</span>
                  <select
                    id="gov-sso-provider"
                    className="select"
                    value={effectiveConfig.ssoProvider}
                    onChange={(e) =>
                      setSecField(
                        'ssoProvider',
                        e.target.value as SecurityGovernanceConfig['ssoProvider']
                      )
                    }
                  >
                    {SSO_PROVIDERS.map((p) => (
                      <option key={p.value} value={p.value}>
                        {p.label}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="field">
                  <span className="field-label">SSO Tenant Domain</span>
                  <input
                    id="gov-sso-tenant"
                    type="text"
                    className="input mono"
                    value={effectiveConfig.ssoTenantDomain}
                    onChange={(e) =>
                      setSecField('ssoTenantDomain', e.target.value)
                    }
                  />
                </label>

                <label className="field">
                  <span className="field-label">
                    <KeyRound
                      size={12}
                      style={{ marginRight: 4, verticalAlign: -1 }}
                    />
                    Enterprise Secrets Vault
                  </span>
                  <select
                    id="gov-vault-provider"
                    className="select"
                    value={effectiveConfig.vaultProvider}
                    onChange={(e) =>
                      setSecField(
                        'vaultProvider',
                        e.target
                          .value as SecurityGovernanceConfig['vaultProvider']
                      )
                    }
                  >
                    {VAULT_PROVIDERS.map((v) => (
                      <option key={v.value} value={v.value}>
                        {v.label}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="field">
                  <span className="field-label">Vault Endpoint URI</span>
                  <input
                    id="gov-vault-address"
                    type="text"
                    className="input mono"
                    value={effectiveConfig.vaultAddress}
                    onChange={(e) =>
                      setSecField('vaultAddress', e.target.value)
                    }
                  />
                </label>

                <label className="field">
                  <span className="field-label">
                    Raw Capture Media Retention (Days)
                  </span>
                  <input
                    id="gov-media-retention"
                    type="number"
                    min={1}
                    max={365}
                    className="input mono"
                    value={effectiveConfig.rawMediaRetentionDays}
                    onChange={(e) =>
                      setSecField(
                        'rawMediaRetentionDays',
                        Number(e.target.value)
                      )
                    }
                  />
                </label>

                <label className="field">
                  <span className="field-label">
                    Immutable Audit Ledger Retention (Years)
                  </span>
                  <input
                    id="gov-audit-retention"
                    type="number"
                    min={1}
                    max={25}
                    className="input mono"
                    value={effectiveConfig.auditRetentionYears}
                    onChange={(e) =>
                      setSecField('auditRetentionYears', Number(e.target.value))
                    }
                  />
                </label>

                <label className="field">
                  <span className="field-label">SIEM Export Target</span>
                  <select
                    id="gov-siem-target"
                    className="select"
                    value={effectiveConfig.siemExportTarget}
                    onChange={(e) =>
                      setSecField(
                        'siemExportTarget',
                        e.target
                          .value as SecurityGovernanceConfig['siemExportTarget']
                      )
                    }
                  >
                    {SIEM_TARGETS.map((s) => (
                      <option key={s.value} value={s.value}>
                        {s.label}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="field">
                  <span className="field-label">SIEM Ingestion Endpoint</span>
                  <input
                    id="gov-siem-endpoint"
                    type="text"
                    className="input mono"
                    placeholder="https://splunk-hec.company.internal:8088/services/collector"
                    value={effectiveConfig.siemEndpoint}
                    onChange={(e) =>
                      setSecField('siemEndpoint', e.target.value)
                    }
                  />
                </label>
              </div>

              {/* Three Critical Security Toggles */}
              <div className="gov-toggle-cards">
                <div
                  className={`gov-toggle-card ${
                    effectiveConfig.fourEyesEnforced ? 'is-emphasized' : ''
                  }`}
                >
                  <div className="gov-toggle-card-head">
                    <span className="gov-toggle-card-title">
                      Four-Eyes Separation of Duties
                    </span>
                    <label className="ent-toggle">
                      <input
                        id="gov-toggle-four-eyes"
                        type="checkbox"
                        checked={effectiveConfig.fourEyesEnforced}
                        onChange={(e) =>
                          setSecField('fourEyesEnforced', e.target.checked)
                        }
                      />
                      <span className="ent-toggle-track">
                        <span className="ent-toggle-thumb" />
                      </span>
                    </label>
                  </div>
                  <p className="gov-toggle-card-desc">
                    Enforces dual control: Makers cannot approve their own wire
                    or compliance executions, nor self-promote agents to
                    Production.
                  </p>
                </div>

                <div className="gov-toggle-card">
                  <div className="gov-toggle-card-head">
                    <span className="gov-toggle-card-title">
                      On-Device PII Redaction
                    </span>
                    <label className="ent-toggle">
                      <input
                        id="gov-toggle-pii"
                        type="checkbox"
                        checked={effectiveConfig.piiRedactionEnabled}
                        onChange={(e) =>
                          setSecField('piiRedactionEnabled', e.target.checked)
                        }
                      />
                      <span className="ent-toggle-track">
                        <span className="ent-toggle-thumb" />
                      </span>
                    </label>
                  </div>
                  <p className="gov-toggle-card-desc">
                    Automatically redacts IBANs, SSNs, account numbers, and
                    tokens in Echoform Capture before generating SHA-256 handoff
                    packages.
                  </p>
                </div>

                <div className="gov-toggle-card">
                  <div className="gov-toggle-card-head">
                    <span className="gov-toggle-card-title">
                      Enforce Enterprise SSO
                    </span>
                    <label className="ent-toggle">
                      <input
                        id="gov-toggle-sso"
                        type="checkbox"
                        checked={effectiveConfig.ssoEnforced}
                        onChange={(e) =>
                          setSecField('ssoEnforced', e.target.checked)
                        }
                      />
                      <span className="ent-toggle-track">
                        <span className="ent-toggle-thumb" />
                      </span>
                    </label>
                  </div>
                  <p className="gov-toggle-card-desc">
                    Requires signed IdP assertions mapped to Maker, Checker,
                    Admin, and Auditor RBAC claims across both apps.
                  </p>
                </div>
              </div>

              {/* Sensitive-Window Blocklist Chips */}
              <div className="blocklist-box">
                <div className="spec-row-head">
                  <div>
                    <span className="field-label">
                      Sensitive-Window Blocklist (Echoform Capture Privacy Guard)
                    </span>
                    <p
                      style={{
                        fontSize: 'var(--text-xs)',
                        color: 'var(--ink-muted)',
                        marginTop: 2,
                      }}
                    >
                      Echoform Capture automatically pauses screen/frame capture
                      when any matching desktop window or password manager is
                      focused.
                    </p>
                  </div>
                  <span className="tag mono">
                    {effectiveConfig.sensitiveWindowBlocklist.length} blocked
                    patterns
                  </span>
                </div>

                <div className="blocklist-chips">
                  {effectiveConfig.sensitiveWindowBlocklist.map((app) => (
                    <span key={app} className="blocklist-chip">
                      <span>{app}</span>
                      <button
                        type="button"
                        className="blocklist-chip-remove"
                        aria-label={`Remove ${app} from blocklist`}
                        onClick={() => handleRemoveBlocklistItem(app)}
                      >
                        <X size={11} />
                      </button>
                    </span>
                  ))}
                </div>

                <div className="blocklist-add-row">
                  <input
                    id="gov-blocklist-input"
                    type="text"
                    className="input"
                    placeholder="Add window title or app (e.g. CyberArk PAM, 1Password)…"
                    value={newBlocklistApp}
                    onChange={(e) => setNewBlocklistApp(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleAddBlocklistItem();
                      }
                    }}
                  />
                  <button
                    id="btn-add-blocklist-app"
                    type="button"
                    className="btn btn-sm"
                    onClick={handleAddBlocklistItem}
                  >
                    <Plus size={13} />
                    Add
                  </button>
                </div>
              </div>
            </div>
            )}
          </section>

          {/* SECTION 2: Policy-as-Code Deterministic Guardrails */}
          <section
            className="panel"
            aria-label="Policy-as-Code Deterministic Guardrails"
          >
            <div className="panel-header">
              <div>
                <h2 className="panel-title">
                  <ShieldEllipsis
                    size={16}
                    style={{ marginRight: 7, verticalAlign: -2 }}
                  />
                  Policy-as-Code Deterministic Guardrails
                </h2>
                <p className="panel-subtitle">
                  Evaluated deterministically in the Echoform runtime before
                  every tool call — independent of LLM prompt compliance.
                </p>
              </div>
              <span className="tag">{policies.length} active rules</span>
            </div>

            <div className="panel-body">
              <div className="policy-list">
                {policies.map((policy) => {
                  const draft = getPolicyDraft(policy);
                  const isDirty = Boolean(policyDrafts[policy.id]);
                  const isSaving = savingPolicyId === policy.id;
                  const showThreshold =
                    policy.thresholdAmount !== undefined ||
                    policy.category === 'maker_checker' ||
                    policy.category === 'rate_limit';
                  const showDomains =
                    policy.allowedDomains !== undefined ||
                    policy.category === 'egress';
                  const showFourEyes =
                    policy.requireFourEyes !== undefined ||
                    policy.category === 'maker_checker' ||
                    policy.category === 'promotion';

                  return (
                    <article
                      key={policy.id}
                      className={`policy-row ${
                        !draft.enabled ? 'is-disabled' : ''
                      }`}
                    >
                      <div className="policy-row-top">
                        <div className="policy-row-title-block">
                          <div className="policy-row-title-line">
                            <h3 className="policy-row-name">{policy.name}</h3>
                            <span className="tag tag-slate">
                              {categoryLabel(policy.category)}
                            </span>
                            <span className="tag mono">{policy.id}</span>
                            {isDirty && (
                              <span className="tag tag-amber">Unsaved</span>
                            )}
                          </div>
                          <p className="policy-row-desc">
                            {policy.description}
                          </p>
                        </div>

                        <label className="ent-toggle">
                          <input
                            id={`policy-toggle-${policy.id}`}
                            type="checkbox"
                            checked={draft.enabled}
                            onChange={(e) =>
                              updatePolicyDraft(policy, {
                                enabled: e.target.checked,
                              })
                            }
                          />
                          <span className="ent-toggle-track">
                            <span className="ent-toggle-thumb" />
                          </span>
                          <span>{draft.enabled ? 'Enforced' : 'Paused'}</span>
                        </label>
                      </div>

                      <div className="policy-controls-grid">
                        <label className="field">
                          <span className="field-label">Enforcement Action</span>
                          <select
                            id={`policy-enforcement-${policy.id}`}
                            className="select"
                            value={draft.enforcement}
                            onChange={(e) =>
                              updatePolicyDraft(policy, {
                                enforcement: e.target
                                  .value as GovernancePolicy['enforcement'],
                              })
                            }
                          >
                            {ENFORCEMENT_MODES.map((m) => (
                              <option key={m.value} value={m.value}>
                                {m.label}
                              </option>
                            ))}
                          </select>
                        </label>

                        {showThreshold && (
                          <label className="field">
                            <span className="field-label">
                              {policy.category === 'rate_limit'
                                ? 'Max Actions / Hour'
                                : 'Threshold Amount (USD)'}
                            </span>
                            <div className="policy-threshold-wrap">
                              {policy.category !== 'rate_limit' && (
                                <span className="policy-threshold-prefix">
                                  $
                                </span>
                              )}
                              <input
                                id={`policy-threshold-${policy.id}`}
                                type="number"
                                min={0}
                                className="input mono"
                                style={
                                  policy.category === 'rate_limit'
                                    ? { paddingLeft: 12 }
                                    : undefined
                                }
                                value={draft.thresholdAmount}
                                onChange={(e) =>
                                  updatePolicyDraft(policy, {
                                    thresholdAmount: e.target.value,
                                  })
                                }
                              />
                            </div>
                          </label>
                        )}

                        {showDomains && (
                          <label className="field">
                            <span className="field-label">
                              Allowed Domains (comma-separated)
                            </span>
                            <input
                              id={`policy-domains-${policy.id}`}
                              type="text"
                              className="input mono"
                              value={draft.allowedDomainsText}
                              onChange={(e) =>
                                updatePolicyDraft(policy, {
                                  allowedDomainsText: e.target.value,
                                })
                              }
                            />
                          </label>
                        )}

                        {showFourEyes && (
                          <label className="checkbox-row">
                            <input
                              id={`policy-foureyes-${policy.id}`}
                              type="checkbox"
                              checked={draft.requireFourEyes}
                              onChange={(e) =>
                                updatePolicyDraft(policy, {
                                  requireFourEyes: e.target.checked,
                                })
                              }
                            />
                            <span style={{ fontSize: 'var(--text-xs)' }}>
                              Require Four-Eyes Dual Control
                            </span>
                          </label>
                        )}

                        <div className="policy-save-cell">
                          <button
                            id={`btn-save-policy-${policy.id}`}
                            type="button"
                            className={`btn btn-sm ${
                              isDirty ? 'btn-primary' : ''
                            }`}
                            disabled={isSaving}
                            onClick={() => void handleSavePolicy(policy)}
                          >
                            {isSaving ? (
                              <span className="spinner" />
                            ) : (
                              <Save size={13} />
                            )}
                            Save Policy
                          </button>
                        </div>
                      </div>
                    </article>
                  );
                })}
              </div>
            </div>
          </section>
        </div>
      )}

      {/* Real Enterprise Sign-In Modal */}
      {showSignInModal && (
        <div
          id="signin-modal"
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Sign In with Email and Password"
          onClick={() => {
            if (!signingIn) setShowSignInModal(false);
          }}
        >
          <div
            className="modal-dialog"
            style={{ maxWidth: 520 }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-header">
              <div>
                <span className="stage-eyebrow">
                  Echoform v3 · Signed HttpOnly Session Auth
                </span>
                <h2 className="panel-title" style={{ marginTop: 2 }}>
                  Sign In with Email &amp; Password
                </h2>
                <p className="panel-subtitle">
                  Authenticates against scrypt-hashed enterprise users and
                  issues a cryptographically signed HttpOnly session cookie.
                </p>
              </div>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                aria-label="Close sign in modal"
                disabled={signingIn}
                onClick={() => setShowSignInModal(false)}
              >
                <X size={16} />
              </button>
            </div>

            <div className="modal-body">
              {isDemoMode && authSession?.authMode === 'demo_hybrid' && (
                <div className="ent-banner is-slate" style={{ padding: '12px 14px' }}>
                  <div className="ent-banner-copy">
                    <KeyRound size={15} style={{ marginTop: 2, flexShrink: 0 }} />
                    <div>
                      <div className="ent-banner-title">
                        Demo Hybrid Mode Accounts
                      </div>
                      <p className="ent-banner-desc">
                        Click a seeded local demo operator to fill their email,
                        then enter the local demo password configured on the server:
                      </p>
                      <div className="quick-chips" style={{ marginTop: 8 }}>
                        {DEMO_LOGIN_ACCOUNTS.map((acct) => (
                          <button
                            key={acct.email}
                            type="button"
                            className={`quick-chip ${
                              loginEmail === acct.email ? 'is-selected' : ''
                            }`}
                            onClick={() => {
                              setLoginEmail(acct.email);
                            }}
                          >
                            {acct.label} ({acct.role})
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                </div>
              )}

              <label className="field">
                <span className="field-label">Corporate Email</span>
                <input
                  id="signin-email-input"
                  type="email"
                  autoComplete="username"
                  className="input mono"
                  placeholder="operator@company.internal"
                  value={loginEmail}
                  disabled={signingIn}
                  onChange={(e) => setLoginEmail(e.target.value)}
                />
              </label>

              <label className="field">
                <span className="field-label">Password</span>
                <input
                  id="signin-password-input"
                  type="password"
                  autoComplete="current-password"
                  className="input mono"
                  placeholder="Enter password"
                  value={loginPassword}
                  disabled={signingIn}
                  onChange={(e) => setLoginPassword(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void handleSignIn();
                    }
                  }}
                />
              </label>

              <div className="identity-editor-actions" style={{ marginTop: 4 }}>
                <button
                  type="button"
                  className="btn btn-ghost"
                  disabled={signingIn}
                  onClick={() => setShowSignInModal(false)}
                >
                  Cancel
                </button>
                <button
                  id="btn-submit-signin"
                  type="button"
                  className="btn btn-primary"
                  disabled={signingIn || !loginEmail.trim() || !loginPassword}
                  onClick={() => void handleSignIn()}
                >
                  {signingIn ? (
                    <>
                      <span className="spinner" />
                      Authenticating…
                    </>
                  ) : (
                    <>
                      <LogIn size={14} />
                      Sign In
                    </>
                  )}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Security Control Downgrade Confirmation Modal */}
      {pendingDowngradeReasons && pendingDowngradeReasons.length > 0 && (
        <div
          id="security-downgrade-modal"
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Confirm Security Control Downgrade"
          onClick={() => {
            if (!savingSecurity) setPendingDowngradeReasons(null);
          }}
        >
          <div
            className="modal-dialog"
            style={{ maxWidth: 480 }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-header">
              <div>
                <span className="stage-eyebrow" style={{ color: 'var(--accent-signal)' }}>
                  Security Control Warning
                </span>
                <h2 className="panel-title" style={{ marginTop: 2 }}>
                  Confirm Security Downgrade
                </h2>
              </div>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                aria-label="Cancel security downgrade"
                disabled={savingSecurity}
                onClick={() => setPendingDowngradeReasons(null)}
              >
                <X size={16} />
              </button>
            </div>
            <div className="modal-body">
              <p className="panel-subtitle">
                You are about to weaken or disable the following enterprise security controls:
              </p>
              <ul style={{ margin: '8px 0 12px 18px', display: 'grid', gap: 6, fontSize: 'var(--text-sm)' }}>
                {pendingDowngradeReasons.map((reason) => (
                  <li key={reason}>
                    <strong>{reason}</strong>
                  </li>
                ))}
              </ul>
              <p className="panel-subtitle">
                This change will be recorded in the immutable audit ledger. Proceed only if authorized.
              </p>
              <div className="identity-editor-actions" style={{ marginTop: 8 }}>
                <button
                  type="button"
                  className="btn btn-ghost"
                  disabled={savingSecurity}
                  onClick={() => setPendingDowngradeReasons(null)}
                >
                  Cancel
                </button>
                <button
                  id="btn-confirm-security-downgrade"
                  type="button"
                  className="btn btn-signal"
                  disabled={savingSecurity}
                  onClick={() => void commitSaveSecurityConfig()}
                >
                  {savingSecurity ? <span className="spinner" /> : <AlertTriangle size={14} />}
                  Confirm &amp; Save Downgrade
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
