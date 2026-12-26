import { useMemo, useState } from 'react';
import {
  CheckCircle2,
  Compass,
  KeyRound,
  Play,
  Plug,
  PlugZap,
  Plus,
  Save,
  Search,
  Settings2,
  ShieldAlert,
  Trash2,
  Wrench,
  X,
} from 'lucide-react';
import type {
  AgentCapability,
  ConnectorAuthType,
  ConnectorCategory,
  ConnectorRiskTier,
  CreateConnectorPayload,
  EnterpriseConnector,
  McpDiscoveryResult,
  McpToolCallResult,
  McpToolDescriptor,
  UpdateConnectorPayload,
} from '@cloner/shared';
import { api } from '../api/client';
import '../styles/forge.css';
import '../styles/enterprise.css';

export interface ConnectorsAdminViewProps {
  connectors: EnterpriseConnector[];
  loading: boolean;
  isDemoMode?: boolean;
  onConnectorsChanged: () => Promise<void> | void;
  onToast: (message: string, isError?: boolean) => void;
}

const CATEGORY_FILTERS: Array<{ id: 'all' | ConnectorCategory; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'email', label: 'Email' },
  { id: 'core_banking', label: 'Core Banking' },
  { id: 'spreadsheet', label: 'Spreadsheet' },
  { id: 'compliance_portal', label: 'Compliance Portal' },
  { id: 'desktop_vdi', label: 'Desktop / VDI' },
  { id: 'messaging', label: 'Messaging' },
  { id: 'mcp_custom', label: 'Custom MCP' },
];

const ALL_CAPABILITIES: AgentCapability[] = [
  'email.read',
  'email.send',
  'http.request',
  'spreadsheet.ops',
  'browser.automate',
  'desktop.action',
  'mobile.action',
  'fs.read_write',
  'llm.reason',
  'notify.user',
  'schedule.cron',
  'mcp.call',
  'agent.delegate',
  'knowledge.search',
  'memory.ops',
  'code.transform',
];

const RISK_TIERS: Array<{ value: ConnectorRiskTier; label: string }> = [
  { value: 'READ_ONLY', label: 'READ_ONLY' },
  { value: 'REVERSIBLE_WRITE', label: 'REVERSIBLE_WRITE' },
  { value: 'HIGH_RISK_APPROVAL', label: 'HIGH_RISK_APPROVAL' },
];

const AUTH_TYPES: Array<{ value: ConnectorAuthType; label: string }> = [
  { value: 'vault_oauth2', label: 'Vault OAuth2' },
  { value: 'vault_mtls', label: 'Vault mTLS Certificate' },
  { value: 'vault_api_key', label: 'Vault API Key' },
  { value: 'mcp_bearer', label: 'MCP Bearer Token' },
  { value: 'smtp_basic', label: 'SMTP Credentials' },
  { value: 'local_sandbox', label: 'Local Live Sandbox' },
];

function isMcpCapableConnector(c: EnterpriseConnector): boolean {
  return (
    c.category === 'mcp_custom' ||
    c.capabilities.includes('mcp.call') ||
    c.authType === 'mcp_bearer' ||
    /mcp/i.test(c.endpointUrl)
  );
}

function buildSampleMcpArgs(tool: McpToolDescriptor): string {
  const lowerName = tool.name.toLowerCase();
  if (lowerName.includes('swift') || lowerName.includes('mt103')) {
    return JSON.stringify(
      {
        wireRef: 'WR-88412',
        rawMessage:
          ':20:WR-88412\n:32A:261225USD42500,00\n:50K:/US9100028841\nAPEX INDUSTRIAL CORP\n:59:/DE89370400440532013000\nRHEINMETALL LOGISTICS GMBH',
      },
      null,
      2
    );
  }
  if (lowerName.includes('fx') || lowerName.includes('currency')) {
    return JSON.stringify(
      {
        amount: 42500,
        from: 'USD',
        to: 'EUR',
      },
      null,
      2
    );
  }
  if (lowerName.includes('sanction') || lowerName.includes('screen')) {
    return JSON.stringify(
      {
        entityName: 'Apex Industrial Corp',
        country: 'US',
        wireRef: 'WR-88412',
      },
      null,
      2
    );
  }

  const schemaProps = tool.inputSchema?.properties;
  if (schemaProps && typeof schemaProps === 'object' && !Array.isArray(schemaProps)) {
    const sample: Record<string, unknown> = {};
    for (const [key, def] of Object.entries(
      schemaProps as Record<string, Record<string, unknown>>
    )) {
      if (def?.default !== undefined) {
        sample[key] = def.default;
      } else if (def?.example !== undefined) {
        sample[key] = def.example;
      } else if (Array.isArray(def?.enum) && def.enum.length > 0) {
        sample[key] = def.enum[0];
      } else if (def?.type === 'number' || def?.type === 'integer') {
        sample[key] = /amount|limit|usd/i.test(key) ? 42500 : 1;
      } else if (def?.type === 'boolean') {
        sample[key] = true;
      } else if (def?.type === 'array') {
        sample[key] = ['WR-88412'];
      } else if (def?.type === 'object') {
        sample[key] = {};
      } else if (/currency|from/i.test(key)) {
        sample[key] = 'USD';
      } else if (/^to$/i.test(key)) {
        sample[key] = 'EUR';
      } else if (/wire|ref/i.test(key)) {
        sample[key] = 'WR-88412';
      } else if (/entity|name|counterparty/i.test(key)) {
        sample[key] = 'Apex Industrial Corp';
      } else {
        sample[key] = 'sample_value';
      }
    }
    return JSON.stringify(sample, null, 2);
  }

  return JSON.stringify({ wireRef: 'WR-88412' }, null, 2);
}

function formatStatusLabel(status: EnterpriseConnector['status']): string {
  switch (status) {
    case 'sandbox_live':
      return 'SANDBOX LIVE';
    case 'connected':
      return 'CONNECTED';
    case 'degraded':
      return 'DEGRADED';
    case 'disconnected':
      return 'DISCONNECTED';
  }
}

function formatCategoryLabel(category: ConnectorCategory): string {
  switch (category) {
    case 'email':
      return 'Email';
    case 'core_banking':
      return 'Core Banking';
    case 'spreadsheet':
      return 'Spreadsheet';
    case 'compliance_portal':
      return 'Compliance Portal';
    case 'desktop_vdi':
      return 'Desktop / VDI';
    case 'messaging':
      return 'Messaging';
    case 'mcp_custom':
      return 'Custom MCP';
  }
}

function riskTierClass(tier: ConnectorRiskTier): string {
  switch (tier) {
    case 'READ_ONLY':
      return 'is-read_only';
    case 'REVERSIBLE_WRITE':
      return 'is-reversible_write';
    case 'HIGH_RISK_APPROVAL':
      return 'is-high_risk_approval';
  }
}

interface ConnectorEditDraft {
  endpointUrl: string;
  vaultSecretPath: string;
  allowedDomainsText: string;
  riskTier: ConnectorRiskTier;
  authType: ConnectorAuthType;
  rateLimitPerHour: string;
  secretValue: string;
  configEntries: Array<{ key: string; value: string }>;
}

interface NewConnectorForm {
  name: string;
  vendor: string;
  category: ConnectorCategory;
  description: string;
  capabilities: AgentCapability[];
  riskTier: ConnectorRiskTier;
  authType: ConnectorAuthType;
  endpointUrl: string;
  vaultSecretPath: string;
  allowedDomainsText: string;
  rateLimitPerHour: string;
  secretValue: string;
  enabled: boolean;
}

const EMPTY_CONNECTOR_FORM: NewConnectorForm = {
  name: '',
  vendor: '',
  category: 'mcp_custom',
  description: '',
  capabilities: ['mcp.call', 'http.request'],
  riskTier: 'READ_ONLY',
  authType: 'mcp_bearer',
  endpointUrl: '',
  vaultSecretPath: '',
  allowedDomainsText: '',
  rateLimitPerHour: '120',
  secretValue: '',
  enabled: true,
};

const MCP_TEMPLATE: NewConnectorForm = {
  name: 'Custom MCP Tool Server',
  vendor: 'Internal MCP Server',
  category: 'mcp_custom',
  description:
    'Model Context Protocol tool server exposing read-only lookup and risk scoring tools for enterprise workflow agents.',
  capabilities: ['mcp.call', 'http.request', 'llm.reason'],
  riskTier: 'READ_ONLY',
  authType: 'mcp_bearer',
  endpointUrl: 'https://mcp-server.example.internal/v1/mcp',
  vaultSecretPath: 'vault://secret/echoform/mcp/server-bearer',
  allowedDomainsText: 'example.internal',
  rateLimitPerHour: '240',
  secretValue: '',
  enabled: true,
};

const REST_API_TEMPLATE: NewConnectorForm = {
  name: 'Enterprise REST Gateway API',
  vendor: 'Internal REST Service',
  category: 'core_banking',
  description:
    'Enterprise REST gateway for querying account state and submitting approved actions under dual-control governance.',
  capabilities: ['http.request'],
  riskTier: 'HIGH_RISK_APPROVAL',
  authType: 'vault_mtls',
  endpointUrl: 'https://api-gateway.example.internal/api/v2/records',
  vaultSecretPath: 'vault://pki/echoform/api-gateway-mtls',
  allowedDomainsText: 'example.internal',
  rateLimitPerHour: '60',
  secretValue: '',
  enabled: true,
};

export function ConnectorsAdminView({
  connectors,
  loading,
  isDemoMode = false,
  onConnectorsChanged,
  onToast,
}: ConnectorsAdminViewProps) {
  const [categoryFilter, setCategoryFilter] = useState<'all' | ConnectorCategory>(
    'all'
  );
  const [searchQuery, setSearchQuery] = useState('');

  // Per-connector live test results & busy state
  const [testingId, setTestingId] = useState<string | null>(null);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [liveTestResults, setLiveTestResults] = useState<
    Record<string, { ok: boolean; latencyMs: number; message: string }>
  >({});

  // Live MCP Discovery & Tool Invocation Explorer state
  const [discoveringMcpId, setDiscoveringMcpId] = useState<string | null>(null);
  const [mcpDiscoveries, setMcpDiscoveries] = useState<
    Record<string, McpDiscoveryResult>
  >({});
  const [mcpArgDrafts, setMcpArgDrafts] = useState<Record<string, string>>({});
  const [invokingMcpKey, setInvokingMcpKey] = useState<string | null>(null);
  const [mcpCallResults, setMcpCallResults] = useState<
    Record<string, McpToolCallResult>
  >({});

  // Inline Config Drawer state
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<ConnectorEditDraft | null>(null);
  const [savingEdit, setSavingEdit] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  // Register Custom Connector / MCP Modal state
  const [showRegisterModal, setShowRegisterModal] = useState(false);
  const [newForm, setNewForm] = useState<NewConnectorForm>(() =>
    isDemoMode ? MCP_TEMPLATE : EMPTY_CONNECTOR_FORM
  );
  const [creatingConnector, setCreatingConnector] = useState(false);

  const filteredConnectors = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return connectors.filter((c) => {
      if (categoryFilter !== 'all' && c.category !== categoryFilter) {
        return false;
      }
      if (!q) return true;
      return (
        c.name.toLowerCase().includes(q) ||
        c.vendor.toLowerCase().includes(q) ||
        c.slug.toLowerCase().includes(q) ||
        c.vaultSecretPath.toLowerCase().includes(q) ||
        c.description.toLowerCase().includes(q) ||
        c.capabilities.some((cap) => cap.toLowerCase().includes(q))
      );
    });
  }, [connectors, categoryFilter, searchQuery]);

  const kpiStats = useMemo(() => {
    const liveCount = connectors.filter(
      (c) => c.enabled && (c.status === 'sandbox_live' || c.status === 'connected')
    ).length;
    const vaultBackedCount = connectors.filter(
      (c) => c.hasSecretConfigured || c.vaultSecretPath.startsWith('vault://')
    ).length;
    const highRiskCount = connectors.filter(
      (c) => c.riskTier === 'HIGH_RISK_APPROVAL'
    ).length;
    return { liveCount, vaultBackedCount, highRiskCount };
  }, [connectors]);

  function openConfigureDrawer(connector: EnterpriseConnector) {
    if (editingId === connector.id) {
      setEditingId(null);
      setEditDraft(null);
      return;
    }
    setEditingId(connector.id);
    setEditDraft({
      endpointUrl: connector.endpointUrl,
      vaultSecretPath: connector.vaultSecretPath,
      allowedDomainsText: connector.allowedDomains.join(', '),
      riskTier: connector.riskTier,
      authType: connector.authType,
      rateLimitPerHour: String(connector.rateLimitPerHour),
      secretValue: '',
      configEntries: Object.entries(connector.config ?? {}).map(
        ([key, value]) => ({ key, value })
      ),
    });
  }

  async function handleToggleEnabled(connector: EnterpriseConnector) {
    setTogglingId(connector.id);
    try {
      await api.updateConnector(connector.id, { enabled: !connector.enabled });
      await onConnectorsChanged();
      onToast(
        `${connector.name} ${!connector.enabled ? 'enabled' : 'disabled'}.`
      );
    } catch (err) {
      onToast(
        err instanceof Error ? err.message : 'Failed to update connector state',
        true
      );
    } finally {
      setTogglingId(null);
    }
  }

  async function handleTestConnector(connector: EnterpriseConnector) {
    setTestingId(connector.id);
    try {
      const res = await api.testConnector(connector.id);
      setLiveTestResults((prev) => ({
        ...prev,
        [connector.id]: {
          ok: res.ok,
          latencyMs: res.latencyMs,
          message: res.message,
        },
      }));
      await onConnectorsChanged();
      onToast(
        `${connector.name}: ${res.message} (${res.latencyMs}ms)`,
        !res.ok
      );
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'Connector health check failed';
      setLiveTestResults((prev) => ({
        ...prev,
        [connector.id]: { ok: false, latencyMs: 0, message: msg },
      }));
      onToast(`${connector.name}: ${msg}`, true);
    } finally {
      setTestingId(null);
    }
  }

  async function handleDiscoverMcpTools(connector: EnterpriseConnector) {
    setDiscoveringMcpId(connector.id);
    try {
      const discovery = await api.discoverMcpTools(connector.id);
      setMcpDiscoveries((prev) => ({ ...prev, [connector.id]: discovery }));
      setMcpArgDrafts((prev) => {
        const next = { ...prev };
        for (const tool of discovery.tools) {
          const key = `${connector.id}:${tool.name}`;
          if (!(key in next)) {
            next[key] = buildSampleMcpArgs(tool);
          }
        }
        return next;
      });
      onToast(
        `Discovered ${discovery.tools.length} live MCP tool${discovery.tools.length === 1 ? '' : 's'} on ${discovery.serverName} (${discovery.latencyMs}ms).`
      );
    } catch (err) {
      onToast(
        err instanceof Error
          ? err.message
          : `Failed to discover MCP tools on ${connector.name}`,
        true
      );
    } finally {
      setDiscoveringMcpId(null);
    }
  }

  async function handleInvokeMcpTool(
    connector: EnterpriseConnector,
    tool: McpToolDescriptor
  ) {
    const key = `${connector.id}:${tool.name}`;
    const rawArgs = mcpArgDrafts[key] ?? buildSampleMcpArgs(tool);
    let parsedArgs: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(rawArgs);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        onToast('MCP tool arguments must be a valid JSON object.', true);
        return;
      }
      parsedArgs = parsed as Record<string, unknown>;
    } catch {
      onToast(`Invalid JSON arguments for ${tool.name}.`, true);
      return;
    }

    setInvokingMcpKey(key);
    try {
      const result = await api.invokeMcpTool(connector.id, {
        toolName: tool.name,
        args: parsedArgs,
      });
      setMcpCallResults((prev) => ({ ...prev, [key]: result }));
      onToast(
        result.ok
          ? `MCP tool "${tool.name}" succeeded (${result.latencyMs}ms).`
          : `MCP tool "${tool.name}" returned an error: ${result.error ?? 'Unknown error'}`,
        !result.ok
      );
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'MCP tool invocation failed';
      setMcpCallResults((prev) => ({
        ...prev,
        [key]: {
          ok: false,
          toolName: tool.name,
          latencyMs: 0,
          output: null,
          error: msg,
        },
      }));
      onToast(`${tool.name}: ${msg}`, true);
    } finally {
      setInvokingMcpKey(null);
    }
  }

  async function handleSaveConnectorConfig(connector: EnterpriseConnector) {
    if (!editDraft) return;
    setSavingEdit(true);
    try {
      const configObj: Record<string, string> = {};
      for (const entry of editDraft.configEntries) {
        const k = entry.key.trim();
        if (k) {
          configObj[k] = entry.value.trim();
        }
      }

      const payload: UpdateConnectorPayload = {
        endpointUrl: editDraft.endpointUrl.trim(),
        vaultSecretPath: editDraft.vaultSecretPath.trim(),
        allowedDomains: editDraft.allowedDomainsText
          .split(',')
          .map((d) => d.trim())
          .filter(Boolean),
        riskTier: editDraft.riskTier,
        authType: editDraft.authType,
        rateLimitPerHour: Math.max(
          1,
          Number(editDraft.rateLimitPerHour) || connector.rateLimitPerHour
        ),
        config: configObj,
      };
      if (editDraft.secretValue.trim()) {
        payload.secretValue = editDraft.secretValue.trim();
      }

      await api.updateConnector(connector.id, payload);
      await onConnectorsChanged();
      setEditingId(null);
      setEditDraft(null);
      onToast(`Saved configuration for ${connector.name}.`);
    } catch (err) {
      onToast(
        err instanceof Error ? err.message : 'Failed to save connector config',
        true
      );
    } finally {
      setSavingEdit(false);
    }
  }

  async function handleDeleteConnector(connector: EnterpriseConnector) {
    setDeletingId(connector.id);
    try {
      await api.deleteConnector(connector.id);
      await onConnectorsChanged();
      if (editingId === connector.id) {
        setEditingId(null);
        setEditDraft(null);
      }
      onToast(`Removed connector ${connector.name}.`);
    } catch (err) {
      onToast(
        err instanceof Error ? err.message : 'Failed to remove connector',
        true
      );
    } finally {
      setDeletingId(null);
    }
  }

  function toggleNewCapability(cap: AgentCapability) {
    setNewForm((prev) => {
      const exists = prev.capabilities.includes(cap);
      const next = exists
        ? prev.capabilities.filter((c) => c !== cap)
        : [...prev.capabilities, cap];
      return { ...prev, capabilities: next.length > 0 ? next : [cap] };
    });
  }

  async function handleCreateConnector() {
    if (!newForm.name.trim() || !newForm.endpointUrl.trim()) {
      onToast('Connector name and endpoint URL are required.', true);
      return;
    }
    setCreatingConnector(true);
    try {
      const payload: CreateConnectorPayload = {
        name: newForm.name.trim(),
        vendor: newForm.vendor.trim() || 'Enterprise Custom',
        category: newForm.category,
        description: newForm.description.trim(),
        capabilities: newForm.capabilities,
        riskTier: newForm.riskTier,
        authType: newForm.authType,
        endpointUrl: newForm.endpointUrl.trim(),
        vaultSecretPath:
          newForm.vaultSecretPath.trim() || 'vault://secret/echoform/custom',
        allowedDomains: newForm.allowedDomainsText
          .split(',')
          .map((d) => d.trim())
          .filter(Boolean),
        rateLimitPerHour: Math.max(1, Number(newForm.rateLimitPerHour) || 120),
        enabled: newForm.enabled,
        ...(newForm.secretValue.trim()
          ? { secretValue: newForm.secretValue.trim() }
          : {}),
      };
      const created = await api.createConnector(payload);
      await onConnectorsChanged();
      setShowRegisterModal(false);
      setNewForm(isDemoMode ? MCP_TEMPLATE : EMPTY_CONNECTOR_FORM);
      onToast(`Registered enterprise connector "${created.name}".`);
    } catch (err) {
      onToast(
        err instanceof Error ? err.message : 'Failed to register connector',
        true
      );
    } finally {
      setCreatingConnector(false);
    }
  }

  return (
    <div className="forge-stage">
      <div className="stage-intro">
        <div className="stage-intro-copy">
          <span className="stage-eyebrow">
            Echoform Workforce · Enterprise Admin
          </span>
          <h1 className="stage-heading">Connectors Hub & MCP Registry</h1>
          <p className="stage-description">
            Manage Vault-backed enterprise integrations, risk tiers, egress
            allowlists, rate limits, and custom Model Context Protocol (MCP)
            servers used by AI agents during live execution.
          </p>
        </div>
        <div className="stage-actions">
          <button
            id="btn-open-register-connector"
            type="button"
            className="btn btn-primary"
            onClick={() => {
              setNewForm(isDemoMode ? MCP_TEMPLATE : EMPTY_CONNECTOR_FORM);
              setShowRegisterModal(true);
            }}
          >
            <Plus size={15} />
            Register Connector / MCP Server
          </button>
        </div>
      </div>

      {/* KPI Summary Strip */}
      <section className="ent-kpi-strip" aria-label="Connector metrics">
        <div className="ent-kpi-card">
          <div className="ent-kpi-label">
            <span>Registered Connectors</span>
            <Plug size={13} />
          </div>
          <div className="ent-kpi-value">{connectors.length}</div>
          <div className="ent-kpi-sub">Active enterprise tool catalog</div>
        </div>

        <div className="ent-kpi-card">
          <div className="ent-kpi-label">
            <span>Live / Connected</span>
            <span className="ent-led is-sandbox_live" />
          </div>
          <div className="ent-kpi-value is-ready">{kpiStats.liveCount}</div>
          <div className="ent-kpi-sub">Ready for agent runtime dispatch</div>
        </div>

        <div className="ent-kpi-card">
          <div className="ent-kpi-label">
            <span>Vault-Backed Credentials</span>
            <KeyRound size={13} />
          </div>
          <div className="ent-kpi-value is-slate">
            {kpiStats.vaultBackedCount}
          </div>
          <div className="ent-kpi-sub">Zero plaintext keys in blueprints</div>
        </div>

        <div className="ent-kpi-card">
          <div className="ent-kpi-label">
            <span>Approval-Gated High Risk</span>
            <ShieldAlert size={13} />
          </div>
          <div className="ent-kpi-value is-signal">
            {kpiStats.highRiskCount}
          </div>
          <div className="ent-kpi-sub">Requires Maker-Checker sign-off</div>
        </div>
      </section>

      {/* Filter & Search Toolbar */}
      <div className="library-toolbar">
        <div className="search-box">
          <Search size={15} className="search-box-icon" />
          <input
            id="connectors-search-input"
            type="search"
            className="input"
            placeholder="Search connectors, vendors, Vault paths, or capabilities…"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
          />
        </div>

        <div
          className="filter-pills"
          role="group"
          aria-label="Filter connectors by category"
        >
          {CATEGORY_FILTERS.map((cat) => (
            <button
              key={cat.id}
              id={`connector-filter-${cat.id}`}
              type="button"
              className={`filter-pill ${
                categoryFilter === cat.id ? 'is-active' : ''
              }`}
              onClick={() => setCategoryFilter(cat.id)}
            >
              {cat.label}
            </button>
          ))}
        </div>
      </div>

      {/* Connectors Grid */}
      {loading ? (
        <div className="panel">
          <div className="empty-state">
            <span className="spinner" />
            <h3>Loading enterprise connectors…</h3>
          </div>
        </div>
      ) : filteredConnectors.length === 0 ? (
        <div className="panel">
          <div className="empty-state">
            <Plug size={28} />
            <h3>No connectors match this filter</h3>
            <p>
              Adjust your category filter or register a new enterprise REST /
              MCP server connector.
            </p>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => setShowRegisterModal(true)}
            >
              <Plus size={15} />
              Register Connector / MCP Server
            </button>
          </div>
        </div>
      ) : (
        <div className="connectors-grid">
          {filteredConnectors.map((connector) => {
            const isEditing = editingId === connector.id && editDraft !== null;
            const isTesting = testingId === connector.id;
            const isToggling = togglingId === connector.id;
            const testInfo = liveTestResults[connector.id];
            const supportsMcp = isMcpCapableConnector(connector);
            const isDiscoveringMcp = discoveringMcpId === connector.id;
            const mcpDiscovery = mcpDiscoveries[connector.id];

            return (
              <article
                key={connector.id}
                className={`connector-card ${
                  !connector.enabled ? 'is-disabled' : ''
                }`}
              >
                <div className="connector-card-body">
                  <div className="connector-card-top">
                    <div className="connector-title-group">
                      <h2 className="connector-name">{connector.name}</h2>
                      <div className="connector-vendor">
                        <span>{connector.vendor}</span>
                        <span>·</span>
                        <span>{formatCategoryLabel(connector.category)}</span>
                      </div>
                    </div>

                    <span className={`ent-status-pill is-${connector.status}`}>
                      <span className={`ent-led is-${connector.status}`} />
                      {formatStatusLabel(connector.status)}
                    </span>
                  </div>

                  <p className="connector-desc">{connector.description}</p>

                  {/* Risk Tier & Capabilities */}
                  <div className="connector-badges-row">
                    <span
                      className={`risk-tag ${riskTierClass(connector.riskTier)}`}
                    >
                      {connector.riskTier}
                    </span>
                    {connector.capabilities.map((cap) => (
                      <span key={cap} className="tag mono">
                        {cap}
                      </span>
                    ))}
                  </div>

                  {/* Vault Secret Path Monospace Strip */}
                  <div
                    className="ent-mono-strip"
                    title={connector.vaultSecretPath}
                  >
                    <KeyRound size={12} style={{ flexShrink: 0 }} />
                    <span className="ent-mono-strip-text">
                      {connector.vaultSecretPath}
                    </span>
                    <span
                      className={`tag ${
                        connector.hasSecretConfigured ? 'tag-ready' : 'tag-amber'
                      }`}
                    >
                      {connector.hasSecretConfigured
                        ? 'Secret Mounted'
                        : 'No Secret'}
                    </span>
                  </div>

                  {/* Endpoint, Allowed Domains, Rate Limit */}
                  <div className="connector-meta-grid">
                    <div className="connector-meta-cell">
                      <span className="connector-meta-label">Endpoint URL</span>
                      <span
                        className="connector-meta-val"
                        title={connector.endpointUrl}
                      >
                        {connector.endpointUrl}
                      </span>
                    </div>
                    <div className="connector-meta-cell">
                      <span className="connector-meta-label">
                        Rate Limit & Auth
                      </span>
                      <span className="connector-meta-val">
                        {connector.rateLimitPerHour}/hr · {connector.authType}
                      </span>
                    </div>
                    <div
                      className="connector-meta-cell"
                      style={{ gridColumn: '1 / -1' }}
                    >
                      <span className="connector-meta-label">
                        Allowed Egress Domains
                      </span>
                      <span
                        className="connector-meta-val"
                        title={connector.allowedDomains.join(', ')}
                      >
                        {connector.allowedDomains.length > 0
                          ? connector.allowedDomains.join(', ')
                          : 'Unrestricted (local sandbox)'}
                      </span>
                    </div>
                  </div>

                  {/* Last Tested Result */}
                  {(testInfo || connector.lastTestMessage) && (
                    <div
                      className={`connector-test-status ${
                        testInfo
                          ? testInfo.ok
                            ? 'is-ok'
                            : 'is-err'
                          : connector.status === 'disconnected'
                            ? 'is-err'
                            : 'is-ok'
                      }`}
                    >
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                        <CheckCircle2 size={13} />
                        {testInfo
                          ? `${testInfo.message}${
                              testInfo.latencyMs ? ` · ${testInfo.latencyMs}ms` : ''
                            }`
                          : connector.lastTestMessage}
                      </span>
                      {connector.lastTestedAt && (
                        <span className="mono" style={{ fontSize: '0.66rem' }}>
                          {new Date(connector.lastTestedAt).toLocaleTimeString()}
                        </span>
                      )}
                    </div>
                  )}
                </div>

                {/* Card Footer: Enable Toggle + Test + Configure */}
                <div className="connector-card-footer">
                  <label className="ent-toggle">
                    <input
                      type="checkbox"
                      checked={connector.enabled}
                      disabled={isToggling}
                      onChange={() => void handleToggleEnabled(connector)}
                    />
                    <span className="ent-toggle-track">
                      <span className="ent-toggle-thumb" />
                    </span>
                    <span>{connector.enabled ? 'Enabled' : 'Disabled'}</span>
                  </label>

                  <div className="stage-actions">
                    {supportsMcp && (
                      <button
                        id={`btn-discover-mcp-${connector.id}`}
                        type="button"
                        className="btn btn-sm btn-ready"
                        disabled={isDiscoveringMcp}
                        onClick={() => void handleDiscoverMcpTools(connector)}
                      >
                        {isDiscoveringMcp ? (
                          <span className="spinner" />
                        ) : (
                          <Compass size={13} />
                        )}
                        Discover MCP Tools
                      </button>
                    )}
                    <button
                      id={`btn-test-connector-${connector.slug}`}
                      type="button"
                      className="btn btn-sm"
                      disabled={isTesting}
                      onClick={() => void handleTestConnector(connector)}
                    >
                      {isTesting ? (
                        <span className="spinner" />
                      ) : (
                        <PlugZap size={13} />
                      )}
                      Test Connection
                    </button>
                    <button
                      id={`btn-config-connector-${connector.slug}`}
                      type="button"
                      className={`btn btn-sm ${isEditing ? 'btn-primary' : ''}`}
                      onClick={() => openConfigureDrawer(connector)}
                    >
                      <Settings2 size={13} />
                      {isEditing ? 'Close' : 'Configure'}
                    </button>
                  </div>
                </div>

                {/* Live MCP Tool Explorer */}
                {mcpDiscovery && (
                  <div
                    className="mcp-explorer"
                    aria-label={`Live MCP Tool Explorer for ${connector.name}`}
                  >
                    <div className="mcp-explorer-head">
                      <div>
                        <span className="stage-eyebrow">
                          Live MCP Tool Explorer · JSON-RPC 2.0
                        </span>
                        <div className="mcp-explorer-meta">
                          <strong>{mcpDiscovery.serverName}</strong>
                          <span className="tag tag-slate mono">
                            protocol {mcpDiscovery.protocolVersion}
                          </span>
                          <span className="tag tag-ready mono">
                            {mcpDiscovery.tools.length} tool
                            {mcpDiscovery.tools.length === 1 ? '' : 's'}
                          </span>
                          <span className="tag mono">
                            {mcpDiscovery.latencyMs}ms
                          </span>
                        </div>
                      </div>
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost"
                        aria-label="Close MCP tool explorer"
                        onClick={() =>
                          setMcpDiscoveries((prev) => {
                            const next = { ...prev };
                            delete next[connector.id];
                            return next;
                          })
                        }
                      >
                        <X size={14} />
                      </button>
                    </div>

                    {mcpDiscovery.tools.length === 0 ? (
                      <p className="panel-subtitle">
                        Connected to MCP server, but zero tools were advertised
                        by tools/list.
                      </p>
                    ) : (
                      <div className="mcp-tools-list">
                        {mcpDiscovery.tools.map((tool) => {
                          const toolKey = `${connector.id}:${tool.name}`;
                          const argValue =
                            mcpArgDrafts[toolKey] ?? buildSampleMcpArgs(tool);
                          const isInvoking = invokingMcpKey === toolKey;
                          const callResult = mcpCallResults[toolKey];

                          return (
                            <div key={tool.name} className="mcp-tool-card">
                              <div className="mcp-tool-head">
                                <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                                  <Wrench size={13} />
                                  <code className="mcp-tool-name">
                                    {tool.name}
                                  </code>
                                </div>
                                <button
                                  id={`btn-run-mcp-${connector.id}-${tool.name}`}
                                  type="button"
                                  className="btn btn-sm btn-primary"
                                  disabled={isInvoking}
                                  onClick={() =>
                                    void handleInvokeMcpTool(connector, tool)
                                  }
                                >
                                  {isInvoking ? (
                                    <span className="spinner" />
                                  ) : (
                                    <Play size={12} />
                                  )}
                                  Run MCP Tool Live
                                </button>
                              </div>

                              <p className="mcp-tool-desc">
                                {tool.description}
                              </p>

                              <label className="field">
                                <span className="field-label">
                                  Tool Arguments (JSON)
                                </span>
                                <textarea
                                  id={`mcp-args-${connector.id}-${tool.name}`}
                                  className="textarea mono"
                                  rows={3}
                                  style={{
                                    minHeight: 68,
                                    fontSize: '0.73rem',
                                  }}
                                  value={argValue}
                                  disabled={isInvoking}
                                  onChange={(e) =>
                                    setMcpArgDrafts((prev) => ({
                                      ...prev,
                                      [toolKey]: e.target.value,
                                    }))
                                  }
                                />
                              </label>

                              {callResult && (
                                <div className="mcp-output-block">
                                  <div className="spec-row-head">
                                    <span
                                      className={`tag mono ${
                                        callResult.ok
                                          ? 'tag-ready'
                                          : 'tag-signal'
                                      }`}
                                    >
                                      {callResult.ok ? 'OK' : 'ERROR'} ·{' '}
                                      {callResult.latencyMs}ms
                                    </span>
                                    <span
                                      className="mono"
                                      style={{
                                        fontSize: '0.68rem',
                                        color: 'var(--ink-muted)',
                                      }}
                                    >
                                      Structured JSON Tool Output
                                    </span>
                                  </div>
                                  <pre className="mcp-output-pre">
                                    {callResult.error
                                      ? callResult.error
                                      : typeof callResult.output === 'string'
                                        ? callResult.output
                                        : JSON.stringify(
                                            callResult.output,
                                            null,
                                            2
                                          )}
                                  </pre>
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}

                {/* Inline Configuration Drawer */}
                {isEditing && editDraft && (
                  <div className="connector-drawer">
                    <div className="connector-drawer-grid">
                      <label className="field connector-drawer-full">
                        <span className="field-label">Endpoint URL</span>
                        <input
                          type="text"
                          className="input mono"
                          value={editDraft.endpointUrl}
                          onChange={(e) =>
                            setEditDraft((prev) =>
                              prev
                                ? { ...prev, endpointUrl: e.target.value }
                                : null
                            )
                          }
                        />
                      </label>

                      <label className="field connector-drawer-full">
                        <span className="field-label">
                          Vault Secret Reference Path
                        </span>
                        <input
                          type="text"
                          className="input mono"
                          value={editDraft.vaultSecretPath}
                          onChange={(e) =>
                            setEditDraft((prev) =>
                              prev
                                ? { ...prev, vaultSecretPath: e.target.value }
                                : null
                            )
                          }
                        />
                      </label>

                      <label className="field">
                        <span className="field-label">Risk Tier</span>
                        <select
                          className="select"
                          value={editDraft.riskTier}
                          onChange={(e) =>
                            setEditDraft((prev) =>
                              prev
                                ? {
                                    ...prev,
                                    riskTier: e.target
                                      .value as ConnectorRiskTier,
                                  }
                                : null
                            )
                          }
                        >
                          {RISK_TIERS.map((r) => (
                            <option key={r.value} value={r.value}>
                              {r.label}
                            </option>
                          ))}
                        </select>
                      </label>

                      <label className="field">
                        <span className="field-label">Auth Mechanism</span>
                        <select
                          className="select"
                          value={editDraft.authType}
                          onChange={(e) =>
                            setEditDraft((prev) =>
                              prev
                                ? {
                                    ...prev,
                                    authType: e.target
                                      .value as ConnectorAuthType,
                                  }
                                : null
                            )
                          }
                        >
                          {AUTH_TYPES.map((a) => (
                            <option key={a.value} value={a.value}>
                              {a.label}
                            </option>
                          ))}
                        </select>
                      </label>

                      <label className="field">
                        <span className="field-label">Rate Limit (req/hr)</span>
                        <input
                          type="number"
                          min={1}
                          className="input mono"
                          value={editDraft.rateLimitPerHour}
                          onChange={(e) =>
                            setEditDraft((prev) =>
                              prev
                                ? { ...prev, rateLimitPerHour: e.target.value }
                                : null
                            )
                          }
                        />
                      </label>

                      <label className="field">
                        <span className="field-label">
                          Rotate Secret / Token (masked)
                        </span>
                        <input
                          type="password"
                          className="input mono"
                          placeholder={
                            connector.hasSecretConfigured
                              ? '•••••••••••• (leave blank to keep)'
                              : 'Enter token / API key'
                          }
                          value={editDraft.secretValue}
                          onChange={(e) =>
                            setEditDraft((prev) =>
                              prev
                                ? { ...prev, secretValue: e.target.value }
                                : null
                            )
                          }
                        />
                      </label>

                      <label className="field connector-drawer-full">
                        <span className="field-label">
                          Allowed Domains (comma-separated)
                        </span>
                        <input
                          type="text"
                          className="input mono"
                          value={editDraft.allowedDomainsText}
                          onChange={(e) =>
                            setEditDraft((prev) =>
                              prev
                                ? {
                                    ...prev,
                                    allowedDomainsText: e.target.value,
                                  }
                                : null
                            )
                          }
                        />
                      </label>

                      {/* Key-Value Config Pairs */}
                      <div className="field connector-drawer-full">
                        <div className="spec-row-head">
                          <span className="field-label">
                            Connector Config Parameters (Key / Value)
                          </span>
                          <button
                            type="button"
                            className="btn btn-sm btn-ghost"
                            onClick={() =>
                              setEditDraft((prev) =>
                                prev
                                  ? {
                                      ...prev,
                                      configEntries: [
                                        ...prev.configEntries,
                                        { key: '', value: '' },
                                      ],
                                    }
                                  : null
                              )
                            }
                          >
                            <Plus size={12} />
                            Add Field
                          </button>
                        </div>

                        <div className="connector-kv-list">
                          {editDraft.configEntries.length === 0 ? (
                            <span
                              style={{
                                fontSize: 'var(--text-xs)',
                                color: 'var(--ink-muted)',
                              }}
                            >
                              No extra config parameters defined.
                            </span>
                          ) : (
                            editDraft.configEntries.map((entry, idx) => (
                              <div key={idx} className="connector-kv-row">
                                <input
                                  type="text"
                                  className="input mono"
                                  placeholder="config_key"
                                  value={entry.key}
                                  onChange={(e) =>
                                    setEditDraft((prev) => {
                                      if (!prev) return null;
                                      const next = [...prev.configEntries];
                                      next[idx] = {
                                        ...next[idx],
                                        key: e.target.value,
                                      };
                                      return { ...prev, configEntries: next };
                                    })
                                  }
                                />
                                <input
                                  type="text"
                                  className="input mono"
                                  placeholder="value"
                                  value={entry.value}
                                  onChange={(e) =>
                                    setEditDraft((prev) => {
                                      if (!prev) return null;
                                      const next = [...prev.configEntries];
                                      next[idx] = {
                                        ...next[idx],
                                        value: e.target.value,
                                      };
                                      return { ...prev, configEntries: next };
                                    })
                                  }
                                />
                                <button
                                  type="button"
                                  className="btn btn-sm btn-ghost"
                                  aria-label="Remove config row"
                                  onClick={() =>
                                    setEditDraft((prev) =>
                                      prev
                                        ? {
                                            ...prev,
                                            configEntries:
                                              prev.configEntries.filter(
                                                (_, i) => i !== idx
                                              ),
                                          }
                                        : null
                                    )
                                  }
                                >
                                  <X size={13} />
                                </button>
                              </div>
                            ))
                          )}
                        </div>
                      </div>
                    </div>

                    <div className="connector-drawer-actions">
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost"
                        style={{ color: 'var(--accent-signal)' }}
                        disabled={deletingId === connector.id}
                        onClick={() => void handleDeleteConnector(connector)}
                      >
                        <Trash2 size={13} />
                        Remove Connector
                      </button>

                      <div className="stage-actions">
                        <button
                          type="button"
                          className="btn btn-sm btn-ghost"
                          onClick={() => {
                            setEditingId(null);
                            setEditDraft(null);
                          }}
                          disabled={savingEdit}
                        >
                          Cancel
                        </button>
                        <button
                          id={`btn-save-connector-${connector.slug}`}
                          type="button"
                          className="btn btn-sm btn-primary"
                          disabled={savingEdit}
                          onClick={() =>
                            void handleSaveConnectorConfig(connector)
                          }
                        >
                          {savingEdit ? (
                            <span className="spinner" />
                          ) : (
                            <Save size={13} />
                          )}
                          Save Configuration
                        </button>
                      </div>
                    </div>
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}

      {/* Register Custom Connector / MCP Server Modal */}
      {showRegisterModal && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Register Enterprise Connector or MCP Server"
          onClick={() => setShowRegisterModal(false)}
        >
          <div className="modal-dialog" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <div>
                <h2 className="panel-title">
                  Register Enterprise Connector / MCP Server
                </h2>
                <p className="panel-subtitle">
                  Bind an internal REST API, core system gateway, or Model
                  Context Protocol (MCP) server to Echoform Workforce.
                </p>
              </div>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                aria-label="Close modal"
                onClick={() => setShowRegisterModal(false)}
              >
                <X size={16} />
              </button>
            </div>

            <div className="modal-body">
              <div className="stage-actions">
                <span className="field-label">Quick Templates:</span>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => setNewForm(MCP_TEMPLATE)}
                >
                  Custom MCP Server Template
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => setNewForm(REST_API_TEMPLATE)}
                >
                  Core Banking REST API Template
                </button>
              </div>

              <div className="connector-modal-grid">
                <label className="field">
                  <span className="field-label">Connector Name *</span>
                  <input
                    id="new-connector-name"
                    type="text"
                    className="input"
                    value={newForm.name}
                    onChange={(e) =>
                      setNewForm((prev) => ({ ...prev, name: e.target.value }))
                    }
                  />
                </label>

                <label className="field">
                  <span className="field-label">Vendor / Owner</span>
                  <input
                    id="new-connector-vendor"
                    type="text"
                    className="input"
                    value={newForm.vendor}
                    onChange={(e) =>
                      setNewForm((prev) => ({
                        ...prev,
                        vendor: e.target.value,
                      }))
                    }
                  />
                </label>

                <label className="field">
                  <span className="field-label">Category</span>
                  <select
                    id="new-connector-category"
                    className="select"
                    value={newForm.category}
                    onChange={(e) =>
                      setNewForm((prev) => ({
                        ...prev,
                        category: e.target.value as ConnectorCategory,
                      }))
                    }
                  >
                    {CATEGORY_FILTERS.filter((c) => c.id !== 'all').map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.label}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="field">
                  <span className="field-label">Risk Tier</span>
                  <select
                    id="new-connector-risk-tier"
                    className="select"
                    value={newForm.riskTier}
                    onChange={(e) =>
                      setNewForm((prev) => ({
                        ...prev,
                        riskTier: e.target.value as ConnectorRiskTier,
                      }))
                    }
                  >
                    {RISK_TIERS.map((r) => (
                      <option key={r.value} value={r.value}>
                        {r.label}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="field connector-drawer-full">
                  <span className="field-label">Description</span>
                  <textarea
                    id="new-connector-description"
                    className="textarea"
                    rows={2}
                    value={newForm.description}
                    onChange={(e) =>
                      setNewForm((prev) => ({
                        ...prev,
                        description: e.target.value,
                      }))
                    }
                  />
                </label>

                <label className="field connector-drawer-full">
                  <span className="field-label">Endpoint / MCP URI *</span>
                  <input
                    id="new-connector-endpoint"
                    type="text"
                    className="input mono"
                    value={newForm.endpointUrl}
                    onChange={(e) =>
                      setNewForm((prev) => ({
                        ...prev,
                        endpointUrl: e.target.value,
                      }))
                    }
                  />
                </label>

                <label className="field">
                  <span className="field-label">Vault Secret Path</span>
                  <input
                    id="new-connector-vault-path"
                    type="text"
                    className="input mono"
                    value={newForm.vaultSecretPath}
                    onChange={(e) =>
                      setNewForm((prev) => ({
                        ...prev,
                        vaultSecretPath: e.target.value,
                      }))
                    }
                  />
                </label>

                <label className="field">
                  <span className="field-label">Auth Mechanism</span>
                  <select
                    id="new-connector-auth-type"
                    className="select"
                    value={newForm.authType}
                    onChange={(e) =>
                      setNewForm((prev) => ({
                        ...prev,
                        authType: e.target.value as ConnectorAuthType,
                      }))
                    }
                  >
                    {AUTH_TYPES.map((a) => (
                      <option key={a.value} value={a.value}>
                        {a.label}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="field">
                  <span className="field-label">
                    Allowed Egress Domains (comma-separated)
                  </span>
                  <input
                    id="new-connector-domains"
                    type="text"
                    className="input mono"
                    value={newForm.allowedDomainsText}
                    onChange={(e) =>
                      setNewForm((prev) => ({
                        ...prev,
                        allowedDomainsText: e.target.value,
                      }))
                    }
                  />
                </label>

                <label className="field">
                  <span className="field-label">Rate Limit (req/hr)</span>
                  <input
                    id="new-connector-rate-limit"
                    type="number"
                    min={1}
                    className="input mono"
                    value={newForm.rateLimitPerHour}
                    onChange={(e) =>
                      setNewForm((prev) => ({
                        ...prev,
                        rateLimitPerHour: e.target.value,
                      }))
                    }
                  />
                </label>

                <label className="field connector-drawer-full">
                  <span className="field-label">
                    Secret Token / Bearer Key (optional, stored encrypted)
                  </span>
                  <input
                    id="new-connector-secret"
                    type="password"
                    className="input mono"
                    placeholder="mcp_live_..."
                    value={newForm.secretValue}
                    onChange={(e) =>
                      setNewForm((prev) => ({
                        ...prev,
                        secretValue: e.target.value,
                      }))
                    }
                  />
                </label>

                <div className="field connector-drawer-full">
                  <span className="field-label">Exposed Agent Capabilities</span>
                  <div className="connector-cap-selector">
                    {ALL_CAPABILITIES.map((cap) => {
                      const selected = newForm.capabilities.includes(cap);
                      return (
                        <button
                          key={cap}
                          type="button"
                          className={`connector-cap-chip ${
                            selected ? 'is-selected' : ''
                          }`}
                          onClick={() => toggleNewCapability(cap)}
                        >
                          {cap}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>

              <div className="identity-editor-actions">
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() => setShowRegisterModal(false)}
                  disabled={creatingConnector}
                >
                  Cancel
                </button>
                <button
                  id="btn-submit-new-connector"
                  type="button"
                  className="btn btn-primary"
                  disabled={creatingConnector}
                  onClick={() => void handleCreateConnector()}
                >
                  {creatingConnector ? (
                    <span className="spinner" />
                  ) : (
                    <Plus size={14} />
                  )}
                  Register Connector
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
