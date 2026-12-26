import { useEffect, useMemo, useState } from 'react';
import {
  BarChart3,
  BookOpen,
  Bot,
  Check,
  Cpu,
  Globe,
  Monitor,
  Network,
  Plug,
  RefreshCw,
  Sparkles,
  Workflow,
  X,
} from 'lucide-react';
import type {
  AgentArchetype,
  AgentArchetypeTemplate,
  AgentSpec,
  PlatformType,
} from '@cloner/shared';
import { api } from '../api/client';
import { formatArchetypeLabel } from '../utils/archetypeLabels';
import '../styles/forge.css';
import '../styles/enterprise.css';

export interface UniversalAgentCreatorModalProps {
  open: boolean;
  agents: AgentSpec[];
  onClose: () => void;
  onAgentCreated: (agent: AgentSpec) => void;
  onToast: (message: string, isError?: boolean) => void;
}

function ArchetypeIcon({ archetype }: { archetype: AgentArchetype }) {
  switch (archetype) {
    case 'workflow_ops':
      return <Workflow size={18} strokeWidth={1.9} />;
    case 'autonomous_react':
      return <Cpu size={18} strokeWidth={1.9} />;
    case 'conversational_rag':
      return <BookOpen size={18} strokeWidth={1.9} />;
    case 'browser_web':
      return <Globe size={18} strokeWidth={1.9} />;
    case 'data_analyst':
      return <BarChart3 size={18} strokeWidth={1.9} />;
    case 'mcp_specialist':
      return <Plug size={18} strokeWidth={1.9} />;
    case 'multi_agent_supervisor':
      return <Network size={18} strokeWidth={1.9} />;
    case 'desktop_rpa':
      return <Monitor size={18} strokeWidth={1.9} />;
  }
}

const PLATFORM_OPTIONS: Array<{ value: PlatformType; label: string }> = [
  { value: 'web', label: 'Web / Cloud SaaS' },
  { value: 'desktop', label: 'Desktop / VDI Workstation' },
  { value: 'cross-platform', label: 'Cross-Platform (Hybrid)' },
  { value: 'mobile', label: 'Mobile Companion' },
];

export function UniversalAgentCreatorModal(
  props: UniversalAgentCreatorModalProps
) {
  if (!props.open) return null;
  return <UniversalAgentCreatorDialog {...props} />;
}

function UniversalAgentCreatorDialog({
  agents,
  onClose,
  onAgentCreated,
  onToast,
}: UniversalAgentCreatorModalProps) {
  const [templates, setTemplates] = useState<AgentArchetypeTemplate[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedArchetype, setSelectedArchetype] =
    useState<AgentArchetype | null>(null);

  // Customization fields
  const [customName, setCustomName] = useState('');
  const [customDescription, setCustomDescription] = useState('');
  const [targetPlatform, setTargetPlatform] = useState<PlatformType>('web');
  const [delegateAgentId, setDelegateAgentId] = useState(agents[0]?.id ?? '');
  const [creating, setCreating] = useState(false);

  async function fetchTemplates() {
    setLoading(true);
    setLoadError(null);
    try {
      const list = await api.listAgentTemplates();
      setTemplates(list);
      if (list.length > 0) {
        const first = list[0];
        setSelectedArchetype((prev) =>
          prev && list.some((t) => t.archetype === prev)
            ? prev
            : first.archetype
        );
        setTargetPlatform(first.platform);
      }
    } catch (err) {
      setLoadError(
        err instanceof Error ? err.message : 'Failed to load agent archetypes'
      );
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    let cancelled = false;
    async function load() {
      try {
        const list = await api.listAgentTemplates();
        if (cancelled) return;
        setTemplates(list);
        if (list.length > 0) {
          setSelectedArchetype(list[0].archetype);
          setTargetPlatform(list[0].platform);
        }
      } catch (err) {
        if (!cancelled) {
          setLoadError(
            err instanceof Error
              ? err.message
              : 'Failed to load agent archetypes'
          );
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    void load();
    return () => {
      cancelled = true;
    };
  }, []);

  const selectedTemplate = useMemo(
    () =>
      templates.find((t) => t.archetype === selectedArchetype) ??
      templates[0] ??
      null,
    [templates, selectedArchetype]
  );

  function handleSelectTemplate(tpl: AgentArchetypeTemplate) {
    setSelectedArchetype(tpl.archetype);
    setTargetPlatform(tpl.platform);
    if (
      tpl.archetype === 'multi_agent_supervisor' &&
      !delegateAgentId &&
      agents.length > 0
    ) {
      setDelegateAgentId(agents[0].id);
    }
  }

  async function handleSubmit() {
    if (!selectedTemplate) return;
    setCreating(true);
    try {
      const created = await api.createAgentFromTemplate({
        archetype: selectedTemplate.archetype,
        name: customName.trim() || undefined,
        description: customDescription.trim() || undefined,
        targetPlatform,
        delegateAgentId:
          selectedTemplate.archetype === 'multi_agent_supervisor' &&
          delegateAgentId
            ? delegateAgentId
            : undefined,
      });
      onToast(
        `Forged "${created.name}" (${formatArchetypeLabel(created.archetype)}) and opened in Agent Forge.`
      );
      onAgentCreated(created);
    } catch (err) {
      onToast(
        err instanceof Error ? err.message : 'Failed to create AI agent',
        true
      );
    } finally {
      setCreating(false);
    }
  }

  return (
    <div
      id="universal-agent-creator-modal"
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Create Universal AI Agent"
      onClick={() => {
        if (!creating) onClose();
      }}
    >
      <div
        className="modal-dialog archetype-modal"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <div>
            <span className="stage-eyebrow">
              Echoform v3 · Universal Agent Studio
            </span>
            <h2 className="panel-title" style={{ marginTop: 2 }}>
              Create Any AI Agent Archetype (8 Classes)
            </h2>
            <p className="panel-subtitle">
              Provision a governed, runnable AI agent with pre-wired tools,
              RAG/Memory support, Maker-Checker controls, and exportable specs.
            </p>
          </div>
          <button
            id="btn-close-universal-modal"
            type="button"
            className="btn btn-sm btn-ghost"
            aria-label="Close modal"
            disabled={creating}
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>

        <div className="modal-body">
          {loading ? (
            <div className="empty-state" style={{ padding: '40px 20px' }}>
              <span className="spinner" />
              <h3>Loading 8 AI Agent Archetypes…</h3>
            </div>
          ) : loadError ? (
            <div className="empty-state" style={{ padding: '36px 20px' }}>
              <Bot size={26} />
              <h3>Could not load agent template catalog</h3>
              <p>{loadError}</p>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void fetchTemplates()}
              >
                <RefreshCw size={13} />
                Retry
              </button>
            </div>
          ) : (
            <>
              {/* 8 Archetype Selection Grid */}
              <div
                className="archetype-grid"
                role="radiogroup"
                aria-label="Select AI agent archetype"
              >
                {templates.map((tpl) => {
                  const isSelected =
                    selectedTemplate?.archetype === tpl.archetype;
                  return (
                    <button
                      key={tpl.id}
                      id={`archetype-card-${tpl.archetype}`}
                      type="button"
                      role="radio"
                      aria-checked={isSelected}
                      className={`archetype-card ${isSelected ? 'is-selected' : ''}`}
                      onClick={() => handleSelectTemplate(tpl)}
                    >
                      <div className="archetype-card-top">
                        <span className="archetype-card-icon">
                          <ArchetypeIcon archetype={tpl.archetype} />
                        </span>
                        <div className="archetype-card-badges">
                          <span className="tag tag-slate mono">
                            {tpl.platform}
                          </span>
                          {isSelected && (
                            <span className="tag tag-ready">
                              <Check size={11} />
                              Selected
                            </span>
                          )}
                        </div>
                      </div>

                      <div className="archetype-card-head">
                        <h3 className="archetype-card-title">{tpl.name}</h3>
                        <span className="archetype-card-sub">
                          {formatArchetypeLabel(tpl.archetype)}
                        </span>
                      </div>

                      <p className="archetype-card-desc">{tpl.tagline}</p>

                      {tpl.highlights.length > 0 && (
                        <ul className="archetype-highlights">
                          {tpl.highlights.slice(0, 3).map((item, idx) => (
                            <li key={idx}>{item}</li>
                          ))}
                        </ul>
                      )}

                      <div className="archetype-cap-row">
                        {tpl.capabilities.slice(0, 4).map((cap) => (
                          <span key={cap} className="tag mono">
                            {cap}
                          </span>
                        ))}
                        {tpl.capabilities.length > 4 && (
                          <span className="tag mono">
                            +{tpl.capabilities.length - 4}
                          </span>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>

              {/* Selected Archetype Customization Drawer */}
              {selectedTemplate && (
                <section
                  className="archetype-config-bar"
                  aria-label="Configure new agent"
                >
                  <div className="archetype-config-head">
                    <div>
                      <span className="stage-eyebrow">
                        Selected Blueprint Class
                      </span>
                      <h3 className="panel-title" style={{ marginTop: 2 }}>
                        {selectedTemplate.name}
                      </h3>
                      <p className="panel-subtitle">
                        {selectedTemplate.description}
                      </p>
                    </div>
                    <span className="tag mono">
                      Trigger: {selectedTemplate.sampleTrigger}
                    </span>
                  </div>

                  <div className="archetype-form-grid">
                    <label className="field">
                      <span className="field-label">
                        Custom Agent Name{' '}
                        <span style={{ fontWeight: 400 }}>(optional)</span>
                      </span>
                      <input
                        id="universal-agent-name"
                        type="text"
                        className="input"
                        placeholder={selectedTemplate.name}
                        value={customName}
                        onChange={(e) => setCustomName(e.target.value)}
                        disabled={creating}
                      />
                    </label>

                    <label className="field">
                      <span className="field-label">Target Platform</span>
                      <select
                        id="universal-agent-platform"
                        className="select"
                        value={targetPlatform}
                        onChange={(e) =>
                          setTargetPlatform(e.target.value as PlatformType)
                        }
                        disabled={creating}
                      >
                        {PLATFORM_OPTIONS.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </label>

                    {selectedTemplate.archetype === 'multi_agent_supervisor' && (
                      <label className="field archetype-form-full">
                        <span className="field-label">
                          Target Child Agent to Delegate To
                        </span>
                        <select
                          id="universal-agent-delegate"
                          className="select"
                          value={delegateAgentId}
                          onChange={(e) => setDelegateAgentId(e.target.value)}
                          disabled={creating}
                        >
                          <option value="">
                            Auto-resolve specialist agent at runtime
                          </option>
                          {agents.map((a) => (
                            <option key={a.id} value={a.id}>
                              {a.name} ({a.codename}) ·{' '}
                              {formatArchetypeLabel(a.archetype)}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}

                    <label className="field archetype-form-full">
                      <span className="field-label">
                        Goal Description &amp; Scope{' '}
                        <span style={{ fontWeight: 400 }}>(optional)</span>
                      </span>
                      <textarea
                        id="universal-agent-description"
                        className="textarea"
                        rows={2}
                        placeholder="Describe mission objectives, target systems, compliance thresholds, or escalation rules…"
                        value={customDescription}
                        onChange={(e) => setCustomDescription(e.target.value)}
                        disabled={creating}
                      />
                    </label>
                  </div>

                  <div className="archetype-config-footer">
                    <span className="panel-subtitle">
                      Created agents start in <strong>DRAFT</strong> with
                      Chat, RAG Knowledge, Memory, Cron &amp; HMAC Webhooks
                      ready.
                    </span>
                    <div className="stage-actions">
                      <button
                        type="button"
                        className="btn btn-ghost"
                        onClick={onClose}
                        disabled={creating}
                      >
                        Cancel
                      </button>
                      <button
                        id="btn-submit-universal-agent"
                        type="button"
                        className="btn btn-primary"
                        disabled={creating}
                        onClick={() => void handleSubmit()}
                      >
                        {creating ? (
                          <>
                            <span className="spinner" />
                            Forging Agent…
                          </>
                        ) : (
                          <>
                            <Sparkles size={15} />
                            Create {formatArchetypeLabel(selectedTemplate.archetype)}
                          </>
                        )}
                      </button>
                    </div>
                  </div>
                </section>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
