import { useMemo, useState } from 'react';
import {
  Bot,
  Check,
  Copy,
  Download,
  ExternalLink,
  Play,
  Plus,
  Search,
  ShieldAlert,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import type { AgentSpec, ExportBundle } from '@cloner/shared';
import { api } from '../api/client';
import { formatArchetypeLabel } from '../utils/archetypeLabels';
import { UniversalAgentCreatorModal } from './UniversalAgentCreatorModal';
import '../styles/forge.css';
import '../styles/enterprise.css';

export interface AgentsRosterProps {
  agents: AgentSpec[];
  loading: boolean;
  onInspectAgent: (agent: AgentSpec) => void;
  onAgentCreated: (agent: AgentSpec) => void;
  onDeleteAgent: (agentId: string) => Promise<void>;
  onNewCapture: () => void;
  onToast: (message: string, isError?: boolean) => void;
}

const STATUS_FILTERS: Array<{ id: 'all' | AgentSpec['status']; label: string }> = [
  { id: 'all', label: 'All Statuses' },
  { id: 'active', label: 'Active' },
  { id: 'draft', label: 'Draft' },
  { id: 'paused', label: 'Paused' },
];

const EXPORT_FORMATS: Array<{
  id: ExportBundle['format'];
  label: string;
  desc: string;
}> = [
  { id: 'node_script', label: 'Node.js Runner', desc: 'Standalone .mjs runner' },
  { id: 'json', label: 'JSON Blueprint', desc: 'Portable agent spec' },
  { id: 'mcp_tool', label: 'MCP Tool Manifest', desc: 'MCP tool definition' },
  { id: 'prompt_spec', label: 'Prompt + Tools', desc: 'LLM instruction spec' },
  { id: 'sop_markdown', label: 'Ops SOP Runbook', desc: 'Compliance audit doc' },
];

function statusTagClass(status: AgentSpec['status']): string {
  if (status === 'active') return 'tag-ready';
  if (status === 'paused') return 'tag-amber';
  return '';
}

function envTagClass(env: AgentSpec['environment']): string {
  if (env === 'production') return 'tag-ready';
  if (env === 'staging') return 'tag-amber';
  return 'tag-slate';
}

export function AgentsRoster({
  agents,
  loading,
  onInspectAgent,
  onAgentCreated,
  onDeleteAgent,
  onNewCapture,
  onToast,
}: AgentsRosterProps) {
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | AgentSpec['status']>(
    'all'
  );
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [showCreatorModal, setShowCreatorModal] = useState(false);

  // Quick export modal state
  const [exportAgent, setExportAgent] = useState<AgentSpec | null>(null);
  const [exportFormat, setExportFormat] =
    useState<ExportBundle['format']>('node_script');
  const [exportBundle, setExportBundle] = useState<ExportBundle | null>(null);
  const [exportLoading, setExportLoading] = useState(false);
  const [copied, setCopied] = useState(false);

  const filteredAgents = useMemo(() => {
    const q = query.trim().toLowerCase();
    return agents.filter((a) => {
      if (statusFilter !== 'all' && a.status !== statusFilter) {
        return false;
      }
      if (!q) return true;
      return (
        a.name.toLowerCase().includes(q) ||
        a.codename.toLowerCase().includes(q) ||
        a.tagline.toLowerCase().includes(q) ||
        a.description.toLowerCase().includes(q) ||
        a.targetPlatform.toLowerCase().includes(q) ||
        formatArchetypeLabel(a.archetype).toLowerCase().includes(q)
      );
    });
  }, [agents, query, statusFilter]);

  async function openQuickExport(
    agent: AgentSpec,
    format: ExportBundle['format'] = 'node_script'
  ) {
    setExportAgent(agent);
    setExportFormat(format);
    setExportLoading(true);
    setExportBundle(null);
    setCopied(false);
    try {
      const bundle = await api.exportAgent(agent.id, format);
      setExportBundle(bundle);
    } catch (err) {
      onToast(
        err instanceof Error ? err.message : 'Failed to export agent',
        true
      );
    } finally {
      setExportLoading(false);
    }
  }

  async function handleCopyExport() {
    if (!exportBundle) return;
    try {
      await navigator.clipboard.writeText(exportBundle.content);
      setCopied(true);
      onToast(`Copied ${exportBundle.filename} to clipboard.`);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      onToast('Clipboard access failed.', true);
    }
  }

  function handleDownloadExport() {
    if (!exportBundle) return;
    const blob = new Blob([exportBundle.content], {
      type: exportBundle.mimeType,
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = exportBundle.filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    onToast(`Downloaded ${exportBundle.filename}`);
  }

  async function handleConfirmDelete(id: string) {
    setDeletingId(id);
    try {
      await onDeleteAgent(id);
      setConfirmDeleteId(null);
    } finally {
      setDeletingId(null);
    }
  }

  return (
    <div className="forge-stage">
      <div className="stage-intro">
        <div className="stage-intro-copy">
          <span className="stage-eyebrow">Echoform Workforce · AI Agents</span>
          <h1 className="stage-heading">AI Agents Roster</h1>
          <p className="stage-description">
            Inspect visual blueprints, promote agents from Draft → Staging →
            Production, execute against connected live systems with
            Maker-Checker approvals, or export portable bundles.
          </p>
        </div>
        <div className="stage-actions">
          <button
            id="btn-create-universal-agent"
            type="button"
            className="btn btn-primary"
            onClick={() => setShowCreatorModal(true)}
          >
            <Sparkles size={15} />
            + New Universal AI Agent
          </button>
          <button
            id="btn-roster-new-capture"
            type="button"
            className="btn"
            onClick={onNewCapture}
          >
            <Plus size={15} />
            Clone New Workflow
          </button>
        </div>
      </div>

      <div className="library-toolbar">
        <div className="search-box">
          <Search size={15} className="search-box-icon" />
          <input
            id="agents-search-input"
            type="search"
            className="input"
            placeholder="Search agents by name, codename, archetype, or platform…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>

        <div className="filter-pills" role="group" aria-label="Filter by status">
          {STATUS_FILTERS.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`filter-pill ${
                statusFilter === item.id ? 'is-active' : ''
              }`}
              onClick={() => setStatusFilter(item.id)}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>

      {loading ? (
        <div className="panel">
          <div className="empty-state">
            <span className="spinner" />
            <h3>Loading forged AI agents…</h3>
          </div>
        </div>
      ) : filteredAgents.length === 0 ? (
        <div className="panel">
          <div className="empty-state">
            <Bot size={28} />
            <h3>
              {agents.length === 0
                ? 'No AI agents forged yet'
                : 'No agents match your filter'}
            </h3>
            <p>
              {agents.length === 0
                ? 'Create any of the 8 Universal AI Agent archetypes directly or record a workflow in Echoform Capture.'
                : 'Clear your search query or select a different status filter.'}
            </p>
            <div className="stage-actions">
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => setShowCreatorModal(true)}
              >
                <Sparkles size={15} />
                + New Universal AI Agent
              </button>
              <button
                type="button"
                className="btn"
                onClick={onNewCapture}
              >
                <Plus size={15} />
                Launch Echoform Capture
              </button>
            </div>
          </div>
        </div>
      ) : (
        <div className="cards-grid">
          {filteredAgents.map((agent) => {
            const approvalCount = agent.blueprint.filter(
              (s) => s.requiresHumanApproval
            ).length;
            const isConfirming = confirmDeleteId === agent.id;
            const isDeleting = deletingId === agent.id;
            const envStage = agent.environment ?? 'draft';

            return (
              <article key={agent.id} className="agent-card">
                <div className="card-body">
                  <div className="agent-card-header">
                    <div
                      className="agent-monogram agent-monogram-sm"
                      style={{ backgroundColor: agent.avatarColor }}
                    >
                      {agent.avatarInitials}
                    </div>
                    <div className="agent-card-titles">
                      <div className="card-badges">
                        <span className="dossier-codename">
                          {agent.codename}
                        </span>
                        <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                          <span
                            className={`tag mono ${envTagClass(envStage)}`}
                          >
                            {envStage}
                          </span>
                          <span className={`tag ${statusTagClass(agent.status)}`}>
                            {agent.status}
                          </span>
                        </div>
                      </div>
                      <h3 className="agent-card-name">{agent.name}</h3>
                    </div>
                  </div>

                  <p className="card-desc">{agent.tagline}</p>

                  <div className="agent-trigger-line">
                    <strong>Trigger:</strong> {agent.trigger.description}
                  </div>

                  <div className="card-stats">
                    <span className="tag tag-slate">
                      {formatArchetypeLabel(agent.archetype)}
                    </span>
                    <span className="tag">{agent.targetPlatform}</span>
                    <span className="tag">{agent.blueprint.length} steps</span>
                    <span className="tag">{agent.tools.length} tools</span>
                    {approvalCount > 0 && (
                      <span className="tag tag-amber">
                        <ShieldAlert size={12} />
                        {approvalCount} gate{approvalCount > 1 ? 's' : ''}
                      </span>
                    )}
                  </div>
                </div>

                <div className="card-footer">
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    onClick={() => onInspectAgent(agent)}
                  >
                    <Play size={12} />
                    Inspect & Run
                  </button>

                  <div className="card-footer-actions">
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => void openQuickExport(agent)}
                    >
                      <ExternalLink size={12} />
                      Quick Export
                    </button>

                    {isConfirming ? (
                      <>
                        <button
                          type="button"
                          className="btn btn-sm btn-signal"
                          disabled={isDeleting}
                          onClick={() => void handleConfirmDelete(agent.id)}
                        >
                          {isDeleting ? <span className="spinner" /> : 'Delete'}
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm btn-ghost"
                          disabled={isDeleting}
                          onClick={() => setConfirmDeleteId(null)}
                        >
                          Cancel
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost"
                        aria-label={`Delete ${agent.name}`}
                        onClick={() => setConfirmDeleteId(agent.id)}
                      >
                        <Trash2 size={14} />
                      </button>
                    )}
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {/* Quick Export Modal */}
      {exportAgent && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={`Export ${exportAgent.name}`}
          onClick={() => setExportAgent(null)}
        >
          <div className="modal-dialog" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <div>
                <h2 className="panel-title">
                  Quick Export — {exportAgent.name}
                </h2>
                <p className="panel-subtitle">
                  {exportAgent.codename} · v{exportAgent.version}
                </p>
              </div>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={() => setExportAgent(null)}
                aria-label="Close export modal"
              >
                <X size={16} />
              </button>
            </div>

            <div className="modal-body">
              <div className="export-formats-grid">
                {EXPORT_FORMATS.map((fmt) => (
                  <button
                    key={fmt.id}
                    type="button"
                    className={`export-format-btn ${
                      exportFormat === fmt.id ? 'is-active' : ''
                    }`}
                    onClick={() => void openQuickExport(exportAgent, fmt.id)}
                  >
                    <strong>{fmt.label}</strong>
                    <span>{fmt.desc}</span>
                  </button>
                ))}
              </div>

              {exportLoading ? (
                <div className="empty-state">
                  <span className="spinner" />
                  <p>Generating export bundle…</p>
                </div>
              ) : exportBundle ? (
                <div className="code-viewer-shell">
                  <div className="code-viewer-bar">
                    <div className="code-viewer-meta">
                      <span>{exportBundle.filename}</span>
                      <span className="code-viewer-mime">
                        {exportBundle.mimeType}
                      </span>
                    </div>
                    <div className="code-viewer-actions">
                      <button
                        type="button"
                        className="btn-dark-ghost"
                        onClick={() => void handleCopyExport()}
                      >
                        {copied ? <Check size={13} /> : <Copy size={13} />}
                        {copied ? 'Copied' : 'Copy'}
                      </button>
                      <button
                        type="button"
                        className="btn-dark-ghost"
                        onClick={handleDownloadExport}
                      >
                        <Download size={13} />
                        Download
                      </button>
                    </div>
                  </div>
                  <pre className="code-viewer-pre">{exportBundle.content}</pre>
                </div>
              ) : null}
            </div>
          </div>
        </div>
      )}

      {/* Universal 8-Archetype AI Agent Creator Modal */}
      <UniversalAgentCreatorModal
        open={showCreatorModal}
        agents={agents}
        onClose={() => setShowCreatorModal(false)}
        onAgentCreated={(created) => {
          setShowCreatorModal(false);
          onAgentCreated(created);
        }}
        onToast={onToast}
      />
    </div>
  );
}
