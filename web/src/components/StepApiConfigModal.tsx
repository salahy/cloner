import { useMemo, useState } from 'react';
import {
  CheckCircle2,
  Plug,
  Plus,
  Save,
  Terminal,
  Webhook,
  Wrench,
  X,
} from 'lucide-react';
import type {
  AgentBlueprintStep,
  AgentCapability,
  ConnectorAuthType,
  ConnectorRiskTier,
  EnterpriseConnector,
} from '@cloner/shared';
import { api } from '../api/client';

export interface StepApiConfigModalProps {
  step: AgentBlueprintStep;
  connectors: EnterpriseConnector[];
  agentEnvironment: string;
  onClose: () => void;
  onSave: (
    updatedStep: AgentBlueprintStep,
    connector?: EnterpriseConnector
  ) => Promise<void>;
  onConnectorsChanged?: () => Promise<void> | void;
  onToast: (message: string, isError?: boolean) => void;
}

type ExecutionModeTab = 'http.request' | 'mcp.call' | 'desktop.action' | 'custom';

function stringifyJsonSafe(value: unknown, fallback: string): string {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return fallback;
  }
}

export function StepApiConfigModal({
  step,
  connectors,
  agentEnvironment,
  onClose,
  onSave,
  onConnectorsChanged,
  onToast,
}: StepApiConfigModalProps) {
  const initialMode: ExecutionModeTab =
    step.capability === 'http.request'
      ? 'http.request'
      : step.capability === 'mcp.call'
        ? 'mcp.call'
        : step.capability === 'desktop.action'
          ? 'desktop.action'
          : 'custom';

  const [modeTab, setModeTab] = useState<ExecutionModeTab>(initialMode);
  const [title, setTitle] = useState(step.title);
  const [description, setDescription] = useState(step.description);
  const [condition, setCondition] = useState(step.condition ?? '');
  const [onError, setOnError] = useState<AgentBlueprintStep['onError']>(step.onError);
  const [maxRetries, setMaxRetries] = useState<number>(step.maxRetries);
  const [requiresHumanApproval, setRequiresHumanApproval] = useState<boolean>(
    step.requiresHumanApproval
  );
  const [approvalPrompt, setApprovalPrompt] = useState<string>(
    step.approvalPrompt ?? ''
  );

  // Connector selection & inline quick-create state
  const [localConnectors, setLocalConnectors] = useState<EnterpriseConnector[]>(connectors);
  const mergedConnectors = useMemo(() => {
    const byId = new Map<string, EnterpriseConnector>();
    for (const c of connectors) byId.set(c.id, c);
    for (const c of localConnectors) byId.set(c.id, c);
    return Array.from(byId.values());
  }, [connectors, localConnectors]);

  const [selectedConnectorId, setSelectedConnectorId] = useState<string>(
    step.connectorId ??
      (typeof step.actionParams?.connectorId === 'string'
        ? step.actionParams.connectorId
        : '')
  );

  // Direct REST API (http.request) fields
  const [httpMethod, setHttpMethod] = useState<string>(
    String(step.actionParams?.method ?? 'POST').toUpperCase()
  );
  const [httpPathOrUrl, setHttpPathOrUrl] = useState<string>(
    String(step.actionParams?.path ?? step.actionParams?.url ?? '')
  );
  const [httpBodyText, setHttpBodyText] = useState<string>(
    stringifyJsonSafe(step.actionParams?.body, '{\n  \n}')
  );

  // MCP Tool (mcp.call) fields
  const [mcpToolName, setMcpToolName] = useState<string>(
    String(step.actionParams?.toolName ?? '')
  );
  const [mcpArgsText, setMcpArgsText] = useState<string>(
    stringifyJsonSafe(step.actionParams?.args, '{}')
  );

  // Desktop UI Automation (desktop.action) fields
  const [desktopAppName, setDesktopAppName] = useState<string>(
    String(step.actionParams?.appName ?? '')
  );
  const [desktopWindowTitle, setDesktopWindowTitle] = useState<string>(
    String(step.actionParams?.windowTitle ?? '')
  );
  const [desktopTargetElement, setDesktopTargetElement] = useState<string>(
    String(step.actionParams?.targetElement ?? '')
  );
  const [desktopHotkey, setDesktopHotkey] = useState<string>(
    String(step.actionParams?.hotkey ?? '')
  );
  const [desktopInputValue, setDesktopInputValue] = useState<string>(
    String(step.actionParams?.inputValue ?? '')
  );

  // Quick-Connect New REST API inline form
  const [showNewApiForm, setShowNewApiForm] = useState(false);
  const [newApiName, setNewApiName] = useState('');
  const [newApiBaseUrl, setNewApiBaseUrl] = useState('');
  const [newApiAuthType, setNewApiAuthType] = useState<ConnectorAuthType>('vault_api_key');
  const [newApiKeyHeader, setNewApiKeyHeader] = useState('X-API-Key');
  const [newApiSecret, setNewApiSecret] = useState('');
  const [newApiRiskTier, setNewApiRiskTier] = useState<ConnectorRiskTier>('REVERSIBLE_WRITE');
  const [creatingApi, setCreatingApi] = useState(false);

  // Test connector & save state
  const [testingConnector, setTestingConnector] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(
    null
  );
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const selectedConnector = useMemo(
    () => mergedConnectors.find((c) => c.id === selectedConnectorId),
    [mergedConnectors, selectedConnectorId]
  );

  const handleCreateQuickConnector = async () => {
    setFormError(null);
    const cleanName = newApiName.trim();
    const cleanUrl = newApiBaseUrl.trim();
    if (cleanName.length < 2) {
      setFormError('Enter an API connector name (at least 2 characters).');
      return;
    }
    if (!/^https?:\/\//i.test(cleanUrl)) {
      setFormError('Base URL must start with https:// (or http:// for internal gateways).');
      return;
    }
    setCreatingApi(true);
    try {
      let hostDomain = '';
      try {
        hostDomain = new URL(cleanUrl).hostname;
      } catch {
        hostDomain = '';
      }
      const slugHint = cleanName
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 32);

      const created = await api.createConnector({
        name: cleanName,
        vendor: 'Custom REST API',
        category: modeTab === 'mcp.call' ? 'mcp_custom' : 'core_banking',
        description: `Connected directly from workflow step "${title.trim() || step.title}".`,
        capabilities:
          modeTab === 'mcp.call' ? ['mcp.call', 'http.request'] : ['http.request'],
        riskTier: newApiRiskTier,
        authType: newApiAuthType,
        endpointUrl: cleanUrl,
        vaultSecretPath: `secret/data/echoform/apis/${slugHint || 'custom-api'}`,
        allowedDomains: hostDomain ? [hostDomain] : [],
        enabled: true,
        secretValue: newApiSecret.trim() || undefined,
        config:
          newApiAuthType === 'vault_api_key' && newApiKeyHeader.trim()
            ? { apiKeyHeader: newApiKeyHeader.trim() }
            : {},
      });

      setLocalConnectors((prev) => [created, ...prev]);
      setSelectedConnectorId(created.id);
      setShowNewApiForm(false);
      setNewApiName('');
      setNewApiBaseUrl('');
      setNewApiSecret('');
      setTestResult(null);
      await onConnectorsChanged?.();
      onToast(`Connected API "${created.name}" (credentials encrypted with AES-256-GCM).`);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Failed to create API connector');
    } finally {
      setCreatingApi(false);
    }
  };

  const handleTestSelectedConnector = async () => {
    if (!selectedConnector) return;
    setTestingConnector(true);
    setTestResult(null);
    setFormError(null);
    try {
      const res = await api.testConnector(selectedConnector.id);
      setTestResult({ ok: res.ok, message: res.message });
      await onConnectorsChanged?.();
    } catch (err) {
      setTestResult({
        ok: false,
        message: err instanceof Error ? err.message : 'Connector test failed',
      });
    } finally {
      setTestingConnector(false);
    }
  };

  const handleSave = async () => {
    setFormError(null);
    const cleanTitle = title.trim();
    if (!cleanTitle) {
      setFormError('Step title is required.');
      return;
    }

    let nextCapability: AgentCapability = step.capability;
    let nextParams: Record<string, unknown> = { ...(step.actionParams ?? {}) };
    let nextConnectorId: string | undefined = step.connectorId;

    if (modeTab === 'http.request') {
      nextCapability = 'http.request';
      const method = httpMethod.trim().toUpperCase() || 'POST';
      const target = httpPathOrUrl.trim();
      if (!target && !selectedConnector?.endpointUrl) {
        setFormError('Enter an API URL or choose a connected API with a Base URL.');
        return;
      }

      let parsedBody: unknown = undefined;
      if (method !== 'GET' && method !== 'HEAD' && httpBodyText.trim().length > 0) {
        try {
          parsedBody = JSON.parse(httpBodyText);
        } catch {
          setFormError('Request body must be valid JSON.');
          return;
        }
      }

      const isFullUrl = /^https?:\/\//i.test(target) || target.startsWith('sandbox://');
      nextParams = {
        method,
        ...(isFullUrl ? { url: target } : target ? { path: target } : {}),
        ...(selectedConnector ? { connectorId: selectedConnector.id } : {}),
        ...(parsedBody !== undefined ? { body: parsedBody } : {}),
      };
      nextConnectorId = selectedConnector?.id || undefined;
    } else if (modeTab === 'mcp.call') {
      nextCapability = 'mcp.call';
      const cleanTool = mcpToolName.trim();
      if (!cleanTool) {
        setFormError('MCP tool name is required.');
        return;
      }
      let parsedArgs: Record<string, unknown> = {};
      if (mcpArgsText.trim().length > 0) {
        try {
          const parsed = JSON.parse(mcpArgsText) as unknown;
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            setFormError('MCP arguments must be a JSON object.');
            return;
          }
          parsedArgs = parsed as Record<string, unknown>;
        } catch {
          setFormError('MCP arguments must be valid JSON.');
          return;
        }
      }
      nextParams = {
        toolName: cleanTool,
        args: parsedArgs,
        ...(selectedConnector ? { connectorId: selectedConnector.id } : {}),
      };
      nextConnectorId = selectedConnector?.id || undefined;
    } else if (modeTab === 'desktop.action') {
      nextCapability = 'desktop.action';
      nextParams = {
        ...nextParams,
        appName: desktopAppName.trim() || String(step.actionParams?.appName ?? 'Desktop App'),
        ...(desktopWindowTitle.trim() ? { windowTitle: desktopWindowTitle.trim() } : {}),
        ...(desktopTargetElement.trim()
          ? { targetElement: desktopTargetElement.trim() }
          : {}),
        ...(desktopHotkey.trim() ? { hotkey: desktopHotkey.trim() } : {}),
        shouldType: desktopInputValue.trim().length > 0,
        ...(desktopInputValue.trim() ? { inputValue: desktopInputValue.trim() } : {}),
      };
      nextConnectorId = selectedConnector?.id || step.connectorId;
    } else {
      nextConnectorId = selectedConnector?.id || step.connectorId;
    }

    const updatedStep: AgentBlueprintStep = {
      ...step,
      title: cleanTitle,
      description: description.trim() || step.description,
      capability: nextCapability,
      connectorId: nextConnectorId,
      actionParams: nextParams,
      condition: condition.trim() || undefined,
      onError,
      maxRetries: Math.max(0, Math.min(10, Number(maxRetries) || 0)),
      requiresHumanApproval,
      approvalPrompt: requiresHumanApproval
        ? approvalPrompt.trim() ||
          `Approve execution of "${cleanTitle}" before proceeding.`
        : undefined,
    };

    setSaving(true);
    try {
      await onSave(updatedStep, selectedConnector);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Failed to save step');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      id="step-api-config-modal"
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={`Configure workflow step ${step.order}`}
      onClick={() => {
        if (!saving && !creatingApi) onClose();
      }}
    >
      <div
        className="modal-dialog"
        style={{ maxWidth: 680, maxHeight: '90vh', overflowY: 'auto' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <div>
            <span className="stage-eyebrow">
              Step {String(step.order).padStart(2, '0')} · Execution & API Binding
            </span>
            <h2 className="panel-title" style={{ marginTop: 2 }}>
              Connect API or Configure Step
            </h2>
          </div>
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            aria-label="Close step configuration"
            disabled={saving || creatingApi}
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>

        <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {agentEnvironment === 'production' && (
            <div className="gov-alert-banner is-amber" role="status">
              Editing a blueprint step on a <strong>PRODUCTION</strong> agent resets
              its status to <strong>DRAFT</strong> for Maker-Checker re-approval.
            </div>
          )}

          {/* Execution Mode Tabs */}
          <div className="step-mode-tabs" role="tablist" aria-label="Step execution mode">
            <button
              id="tab-step-mode-http"
              type="button"
              role="tab"
              aria-selected={modeTab === 'http.request'}
              className={`step-mode-tab ${modeTab === 'http.request' ? 'is-active' : ''}`}
              onClick={() => setModeTab('http.request')}
            >
              <Webhook size={13} />
              Direct REST API
            </button>
            <button
              id="tab-step-mode-mcp"
              type="button"
              role="tab"
              aria-selected={modeTab === 'mcp.call'}
              className={`step-mode-tab ${modeTab === 'mcp.call' ? 'is-active' : ''}`}
              onClick={() => setModeTab('mcp.call')}
            >
              <Plug size={13} />
              MCP Tool
            </button>
            <button
              id="tab-step-mode-desktop"
              type="button"
              role="tab"
              aria-selected={modeTab === 'desktop.action'}
              className={`step-mode-tab ${modeTab === 'desktop.action' ? 'is-active' : ''}`}
              onClick={() => setModeTab('desktop.action')}
            >
              <Terminal size={13} />
              Desktop UI
            </button>
            {initialMode === 'custom' && (
              <button
                type="button"
                role="tab"
                aria-selected={modeTab === 'custom'}
                className={`step-mode-tab ${modeTab === 'custom' ? 'is-active' : ''}`}
                onClick={() => setModeTab('custom')}
              >
                <Wrench size={13} />
                Keep {step.capability}
              </button>
            )}
          </div>

          <div className="identity-editor-grid">
            <label className="field identity-editor-full">
              <span className="field-label">Step Title</span>
              <input
                type="text"
                className="input"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
              />
            </label>

            <label className="field identity-editor-full">
              <span className="field-label">Description</span>
              <input
                type="text"
                className="input"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
              />
            </label>
          </div>

          {/* Direct REST API / MCP Connector Picker + Quick Connect */}
          {(modeTab === 'http.request' || modeTab === 'mcp.call') && (
            <div className="step-api-box">
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  flexWrap: 'wrap',
                }}
              >
                <span className="field-label" style={{ margin: 0 }}>
                  {modeTab === 'http.request'
                    ? 'Bound REST API Connector (Auth & Base URL)'
                    : 'Bound MCP Server Connector'}
                </span>
                <div style={{ display: 'flex', gap: 6 }}>
                  {selectedConnector && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={testingConnector}
                      onClick={() => void handleTestSelectedConnector()}
                    >
                      {testingConnector ? <span className="spinner" /> : <CheckCircle2 size={12} />}
                      Test API
                    </button>
                  )}
                  <button
                    id="btn-toggle-quick-api"
                    type="button"
                    className="btn btn-sm btn-ready"
                    onClick={() => setShowNewApiForm((prev) => !prev)}
                  >
                    <Plus size={12} />
                    {showNewApiForm ? 'Hide New API' : 'Quick-Connect New API'}
                  </button>
                </div>
              </div>

              <select
                id="select-step-connector"
                className="select"
                value={selectedConnectorId}
                onChange={(e) => {
                  setSelectedConnectorId(e.target.value);
                  setTestResult(null);
                }}
              >
                <option value="">
                  — Direct URL (no bound connector credentials) —
                </option>
                {mergedConnectors.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name} ({c.endpointUrl}) · {c.status}
                  </option>
                ))}
              </select>

              {testResult && (
                <div
                  className={`gov-alert-banner ${testResult.ok ? 'is-ready' : 'is-amber'}`}
                  style={{ margin: 0 }}
                >
                  {testResult.message}
                </div>
              )}

              {showNewApiForm && (
                <div className="quick-api-card">
                  <div className="field-label" style={{ marginBottom: 4 }}>
                    Connect a New REST / Graph / MCP API (AES-256-GCM Encrypted)
                  </div>
                  <div className="identity-editor-grid">
                    <label className="field">
                      <span className="field-label">API Name</span>
                      <input
                        id="input-quick-api-name"
                        type="text"
                        className="input"
                        placeholder="e.g. Microsoft Graph Mail API / ERP API"
                        value={newApiName}
                        onChange={(e) => setNewApiName(e.target.value)}
                      />
                    </label>
                    <label className="field">
                      <span className="field-label">Base URL</span>
                      <input
                        id="input-quick-api-url"
                        type="text"
                        className="input mono"
                        placeholder="https://graph.microsoft.com/v1.0"
                        value={newApiBaseUrl}
                        onChange={(e) => setNewApiBaseUrl(e.target.value)}
                      />
                    </label>
                    <label className="field">
                      <span className="field-label">Authentication</span>
                      <select
                        className="select"
                        value={newApiAuthType}
                        onChange={(e) =>
                          setNewApiAuthType(e.target.value as ConnectorAuthType)
                        }
                      >
                        <option value="vault_api_key">API Key Header</option>
                        <option value="vault_oauth2">Bearer / OAuth2 Token</option>
                        <option value="mcp_bearer">MCP Bearer Token</option>
                        <option value="smtp_basic">Basic Auth (user:pass)</option>
                      </select>
                    </label>
                    <label className="field">
                      <span className="field-label">Risk Tier</span>
                      <select
                        className="select"
                        value={newApiRiskTier}
                        onChange={(e) =>
                          setNewApiRiskTier(e.target.value as ConnectorRiskTier)
                        }
                      >
                        <option value="READ_ONLY">Read-Only</option>
                        <option value="REVERSIBLE_WRITE">Reversible Write</option>
                        <option value="HIGH_RISK_APPROVAL">High-Risk (Four-Eyes)</option>
                      </select>
                    </label>
                    {newApiAuthType === 'vault_api_key' && (
                      <label className="field">
                        <span className="field-label">Header Name</span>
                        <input
                          type="text"
                          className="input mono"
                          placeholder="X-API-Key"
                          value={newApiKeyHeader}
                          onChange={(e) => setNewApiKeyHeader(e.target.value)}
                        />
                      </label>
                    )}
                    <label className="field">
                      <span className="field-label">API Key / Bearer Token</span>
                      <input
                        id="input-quick-api-secret"
                        type="password"
                        className="input mono"
                        placeholder="Encrypted at rest via AES-256-GCM"
                        value={newApiSecret}
                        onChange={(e) => setNewApiSecret(e.target.value)}
                      />
                    </label>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 8 }}>
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost"
                      disabled={creatingApi}
                      onClick={() => setShowNewApiForm(false)}
                    >
                      Cancel
                    </button>
                    <button
                      id="btn-save-quick-api"
                      type="button"
                      className="btn btn-sm btn-primary"
                      disabled={creatingApi}
                      onClick={() => void handleCreateQuickConnector()}
                    >
                      {creatingApi ? <span className="spinner" /> : <Plug size={12} />}
                      Save & Bind API Connector
                    </button>
                  </div>
                </div>
              )}

              {modeTab === 'http.request' ? (
                <div className="identity-editor-grid" style={{ marginTop: 6 }}>
                  <label className="field">
                    <span className="field-label">HTTP Method</span>
                    <select
                      id="select-http-method"
                      className="select mono"
                      value={httpMethod}
                      onChange={(e) => setHttpMethod(e.target.value)}
                    >
                      <option value="GET">GET</option>
                      <option value="POST">POST</option>
                      <option value="PUT">PUT</option>
                      <option value="PATCH">PATCH</option>
                      <option value="DELETE">DELETE</option>
                    </select>
                  </label>
                  <label className="field">
                    <span className="field-label">
                      {selectedConnector ? 'Endpoint Path (or full URL)' : 'Full Endpoint URL'}
                    </span>
                    <input
                      id="input-http-url"
                      type="text"
                      className="input mono"
                      placeholder={
                        selectedConnector
                          ? '/me/messages/{{message_id}}/move'
                          : 'https://api.example.com/v1/resource'
                      }
                      value={httpPathOrUrl}
                      onChange={(e) => setHttpPathOrUrl(e.target.value)}
                    />
                  </label>
                  {httpMethod !== 'GET' && httpMethod !== 'HEAD' && (
                    <label className="field identity-editor-full">
                      <span className="field-label">
                        JSON Request Body (supports {'{{variable}}'} templates)
                      </span>
                      <textarea
                        id="textarea-http-body"
                        className="textarea mono"
                        rows={4}
                        value={httpBodyText}
                        onChange={(e) => setHttpBodyText(e.target.value)}
                      />
                    </label>
                  )}
                </div>
              ) : (
                <div className="identity-editor-grid" style={{ marginTop: 6 }}>
                  <label className="field identity-editor-full">
                    <span className="field-label">MCP Tool Name</span>
                    <input
                      type="text"
                      className="input mono"
                      placeholder="e.g. move_email_to_folder or swift_parse_mt103"
                      value={mcpToolName}
                      onChange={(e) => setMcpToolName(e.target.value)}
                    />
                  </label>
                  <label className="field identity-editor-full">
                    <span className="field-label">MCP Arguments (JSON)</span>
                    <textarea
                      className="textarea mono"
                      rows={3}
                      value={mcpArgsText}
                      onChange={(e) => setMcpArgsText(e.target.value)}
                    />
                  </label>
                </div>
              )}
            </div>
          )}

          {/* Desktop UI Automation Fields */}
          {modeTab === 'desktop.action' && (
            <div className="step-api-box">
              <div className="identity-editor-grid">
                <label className="field">
                  <span className="field-label">Target Desktop App</span>
                  <input
                    type="text"
                    className="input"
                    placeholder="e.g. Outlook Desktop / Excel"
                    value={desktopAppName}
                    onChange={(e) => setDesktopAppName(e.target.value)}
                  />
                </label>
                <label className="field">
                  <span className="field-label">Window Title Hint</span>
                  <input
                    type="text"
                    className="input"
                    placeholder="e.g. Inbox - Outlook"
                    value={desktopWindowTitle}
                    onChange={(e) => setDesktopWindowTitle(e.target.value)}
                  />
                </label>
                <label className="field">
                  <span className="field-label">UI Control / Button Name</span>
                  <input
                    type="text"
                    className="input"
                    placeholder="e.g. Payments folder / Move"
                    value={desktopTargetElement}
                    onChange={(e) => setDesktopTargetElement(e.target.value)}
                  />
                </label>
                <label className="field">
                  <span className="field-label">Keyboard Shortcut (optional)</span>
                  <input
                    type="text"
                    className="input mono"
                    placeholder="e.g. Ctrl+Shift+V"
                    value={desktopHotkey}
                    onChange={(e) => setDesktopHotkey(e.target.value)}
                  />
                </label>
                <label className="field identity-editor-full">
                  <span className="field-label">Text to Type (optional — leave blank for click/hotkey only)</span>
                  <input
                    type="text"
                    className="input"
                    value={desktopInputValue}
                    onChange={(e) => setDesktopInputValue(e.target.value)}
                  />
                </label>
              </div>
            </div>
          )}

          {/* Governance, Branching & Error Policy */}
          <div className="identity-editor-grid">
            <label className="field">
              <span className="field-label">Condition (optional branch)</span>
              <input
                type="text"
                className="input mono"
                placeholder="e.g. sender == 'Majdi'"
                value={condition}
                onChange={(e) => setCondition(e.target.value)}
              />
            </label>
            <label className="field">
              <span className="field-label">On Error / Retries</span>
              <div style={{ display: 'flex', gap: 6 }}>
                <select
                  className="select"
                  value={onError}
                  onChange={(e) =>
                    setOnError(e.target.value as AgentBlueprintStep['onError'])
                  }
                >
                  <option value="abort">abort</option>
                  <option value="retry">retry</option>
                  <option value="skip">skip</option>
                  <option value="ask_human">ask_human</option>
                </select>
                <input
                  type="number"
                  min={0}
                  max={10}
                  className="input mono"
                  style={{ width: 70 }}
                  value={maxRetries}
                  onChange={(e) => setMaxRetries(Number(e.target.value))}
                />
              </div>
            </label>
          </div>

          <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: '0.82rem' }}>
            <input
              type="checkbox"
              checked={requiresHumanApproval}
              onChange={(e) => setRequiresHumanApproval(e.target.checked)}
            />
            <span>Require Four-Eyes Human Approval Gate before executing this step</span>
          </label>

          {requiresHumanApproval && (
            <label className="field">
              <span className="field-label">Approval Prompt for Checker</span>
              <input
                type="text"
                className="input"
                value={approvalPrompt}
                onChange={(e) => setApprovalPrompt(e.target.value)}
              />
            </label>
          )}

          {formError && (
            <div className="gov-alert-banner is-signal" role="alert">
              {formError}
            </div>
          )}

          <div className="identity-editor-actions" style={{ marginTop: 4 }}>
            <button
              type="button"
              className="btn btn-ghost"
              disabled={saving || creatingApi}
              onClick={onClose}
            >
              Cancel
            </button>
            <button
              id="btn-save-step-api-config"
              type="button"
              className="btn btn-primary"
              disabled={saving || creatingApi}
              onClick={() => void handleSave()}
            >
              {saving ? <span className="spinner" /> : <Save size={14} />}
              Save Step to Workflow
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
