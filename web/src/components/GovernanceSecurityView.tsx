import { useState } from 'react';
import {
  KeyRound,
  Lock,
  Plus,
  Save,
  ShieldCheck,
  ShieldEllipsis,
  Users,
  X,
} from 'lucide-react';
import type {
  ActiveOperator,
  GovernancePolicy,
  SecurityGovernanceConfig,
} from '@cloner/shared';
import { api } from '../api/client';

export interface GovernanceSecurityViewProps {
  securityConfig: SecurityGovernanceConfig | null;
  policies: GovernancePolicy[];
  loading: boolean;
  activeOperator: ActiveOperator;
  onSecurityConfigUpdated: (config: SecurityGovernanceConfig) => void;
  onPoliciesChanged: () => Promise<void> | void;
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

export function GovernanceSecurityView({
  securityConfig,
  policies,
  loading,
  activeOperator,
  onSecurityConfigUpdated,
  onPoliciesChanged,
  onToast,
}: GovernanceSecurityViewProps) {
  const [secDraft, setSecDraft] = useState<Partial<SecurityGovernanceConfig>>(
    {}
  );
  const [newBlocklistApp, setNewBlocklistApp] = useState('');
  const [savingSecurity, setSavingSecurity] = useState(false);

  // Per-policy local draft map
  const [policyDrafts, setPolicyDrafts] = useState<
    Record<string, PolicyDraft>
  >({});
  const [savingPolicyId, setSavingPolicyId] = useState<string | null>(null);

  const effectiveConfig: SecurityGovernanceConfig = {
    ssoProvider: secDraft.ssoProvider ?? securityConfig?.ssoProvider ?? 'entra_id',
    ssoTenantDomain:
      secDraft.ssoTenantDomain ??
      securityConfig?.ssoTenantDomain ??
      'meridianbank.internal',
    ssoEnforced: secDraft.ssoEnforced ?? securityConfig?.ssoEnforced ?? true,
    vaultProvider:
      secDraft.vaultProvider ??
      securityConfig?.vaultProvider ??
      'hashicorp_vault',
    vaultAddress:
      secDraft.vaultAddress ??
      securityConfig?.vaultAddress ??
      'https://vault.meridianbank.internal:8200',
    fourEyesEnforced:
      secDraft.fourEyesEnforced ?? securityConfig?.fourEyesEnforced ?? true,
    piiRedactionEnabled:
      secDraft.piiRedactionEnabled ??
      securityConfig?.piiRedactionEnabled ??
      true,
    sensitiveWindowBlocklist:
      secDraft.sensitiveWindowBlocklist ??
      securityConfig?.sensitiveWindowBlocklist ??
      [],
    rawMediaRetentionDays:
      secDraft.rawMediaRetentionDays ??
      securityConfig?.rawMediaRetentionDays ??
      7,
    auditRetentionYears:
      secDraft.auditRetentionYears ?? securityConfig?.auditRetentionYears ?? 7,
    siemExportTarget:
      secDraft.siemExportTarget ?? securityConfig?.siemExportTarget ?? 'splunk',
    siemEndpoint: secDraft.siemEndpoint ?? securityConfig?.siemEndpoint ?? '',
    updatedAt: securityConfig?.updatedAt ?? '',
  };

  function setSecField<K extends keyof SecurityGovernanceConfig>(
    key: K,
    value: SecurityGovernanceConfig[K]
  ) {
    setSecDraft((prev) => ({ ...prev, [key]: value }));
  }

  function handleAddBlocklistItem() {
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
    setSecField(
      'sensitiveWindowBlocklist',
      effectiveConfig.sensitiveWindowBlocklist.filter((item) => item !== target)
    );
  }

  async function handleSaveSecurityConfig() {
    setSavingSecurity(true);
    try {
      const updated = await api.updateSecurityConfig({
        ssoProvider: effectiveConfig.ssoProvider,
        ssoTenantDomain: effectiveConfig.ssoTenantDomain.trim(),
        ssoEnforced: effectiveConfig.ssoEnforced,
        vaultProvider: effectiveConfig.vaultProvider,
        vaultAddress: effectiveConfig.vaultAddress.trim(),
        fourEyesEnforced: effectiveConfig.fourEyesEnforced,
        piiRedactionEnabled: effectiveConfig.piiRedactionEnabled,
        sensitiveWindowBlocklist: effectiveConfig.sensitiveWindowBlocklist,
        rawMediaRetentionDays: Math.max(
          1,
          Number(effectiveConfig.rawMediaRetentionDays) || 7
        ),
        auditRetentionYears: Math.max(
          1,
          Number(effectiveConfig.auditRetentionYears) || 7
        ),
        siemExportTarget: effectiveConfig.siemExportTarget,
        siemEndpoint: effectiveConfig.siemEndpoint.trim(),
      });
      onSecurityConfigUpdated(updated);
      setSecDraft({});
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
            id="btn-save-security-config"
            type="button"
            className="btn btn-primary"
            disabled={savingSecurity}
            onClick={() => void handleSaveSecurityConfig()}
          >
            {savingSecurity ? <span className="spinner" /> : <Save size={15} />}
            Save Security Config
          </button>
        </div>
      </div>

      {loading && !securityConfig ? (
        <div className="panel">
          <div className="empty-state">
            <span className="spinner" />
            <h3>Loading enterprise governance configuration…</h3>
          </div>
        </div>
      ) : (
        <div className="gov-layout">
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
            </div>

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
                    placeholder="https://splunk-hec.meridianbank.internal:8088/services/collector"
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
    </div>
  );
}
