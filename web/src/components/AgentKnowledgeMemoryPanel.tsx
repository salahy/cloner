import { type ChangeEvent, useEffect, useRef, useState } from 'react';
import {
  BookOpen,
  Database,
  FileText,
  Plus,
  Save,
  Trash2,
  Upload,
} from 'lucide-react';
import type {
  AgentKnowledgeDoc,
  AgentMemoryItem,
  AgentSpec,
} from '@cloner/shared';
import { api } from '../api/client';

export interface AgentKnowledgeMemoryPanelProps {
  agent: AgentSpec;
  onToast: (message: string, isError?: boolean) => void;
}

const SOURCE_TYPES: Array<{
  value: AgentKnowledgeDoc['sourceType'];
  label: string;
}> = [
  { value: 'sop', label: 'SOP Runbook' },
  { value: 'policy', label: 'Compliance Policy' },
  { value: 'markdown', label: 'Markdown Doc' },
  { value: 'csv', label: 'CSV / Reference Data' },
  { value: 'notes', label: 'Operations Notes' },
];

const MEMORY_KINDS: Array<{
  value: AgentMemoryItem['kind'];
  label: string;
}> = [
  { value: 'rule', label: 'Rule' },
  { value: 'fact', label: 'Fact' },
  { value: 'preference', label: 'Preference' },
  { value: 'episodic', label: 'Episodic' },
];

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function sourceTypeTagClass(sourceType: AgentKnowledgeDoc['sourceType']): string {
  switch (sourceType) {
    case 'policy':
      return 'tag-amber';
    case 'sop':
      return 'tag-slate';
    case 'csv':
      return 'tag-ready';
    default:
      return '';
  }
}

function memoryKindTagClass(kind: AgentMemoryItem['kind']): string {
  switch (kind) {
    case 'rule':
      return 'tag-amber';
    case 'fact':
      return 'tag-slate';
    case 'preference':
      return 'tag-ready';
    case 'episodic':
      return '';
  }
}

function inferSourceTypeFromFilename(
  filename: string
): AgentKnowledgeDoc['sourceType'] {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.csv')) return 'csv';
  if (lower.endsWith('.md')) return 'markdown';
  if (lower.includes('policy')) return 'policy';
  if (lower.includes('sop') || lower.includes('runbook')) return 'sop';
  return 'notes';
}

export function AgentKnowledgeMemoryPanel({
  agent,
  onToast,
}: AgentKnowledgeMemoryPanelProps) {
  const [docs, setDocs] = useState<AgentKnowledgeDoc[]>([]);
  const [memories, setMemories] = useState<AgentMemoryItem[]>([]);
  const [loading, setLoading] = useState(true);

  // Add Knowledge Doc form state
  const [docTitle, setDocTitle] = useState('');
  const [docSourceType, setDocSourceType] =
    useState<AgentKnowledgeDoc['sourceType']>('sop');
  const [docContent, setDocContent] = useState('');
  const [addingDoc, setAddingDoc] = useState(false);
  const [deletingDocId, setDeletingDocId] = useState<string | null>(null);

  // Add/Upsert Memory form state
  const [memKey, setMemKey] = useState('');
  const [memKind, setMemKind] = useState<AgentMemoryItem['kind']>('rule');
  const [memValue, setMemValue] = useState('');
  const [savingMem, setSavingMem] = useState(false);
  const [deletingMemId, setDeletingMemId] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    async function loadAll() {
      setLoading(true);
      const [docsRes, memRes] = await Promise.allSettled([
        api.listKnowledgeDocs(agent.id),
        api.listAgentMemories(agent.id),
      ]);
      if (cancelled) return;
      if (docsRes.status === 'fulfilled') setDocs(docsRes.value);
      if (memRes.status === 'fulfilled') setMemories(memRes.value);
      setLoading(false);
    }
    void loadAll();
    return () => {
      cancelled = true;
    };
  }, [agent.id]);

  function handleFileUpload(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const text = typeof reader.result === 'string' ? reader.result : '';
      if (!text.trim()) {
        onToast('Selected file appears empty.', true);
        return;
      }
      setDocContent(text);
      if (!docTitle.trim()) {
        setDocTitle(file.name.replace(/\.[^/.]+$/, ''));
      }
      setDocSourceType(inferSourceTypeFromFilename(file.name));
      onToast(`Loaded "${file.name}" (${formatBytes(file.size)}) into form.`);
    };
    reader.onerror = () => {
      onToast('Could not read uploaded file.', true);
    };
    reader.readAsText(file);
    e.target.value = '';
  }

  async function handleAddDoc() {
    if (!docTitle.trim() || !docContent.trim()) {
      onToast('Document title and content are required.', true);
      return;
    }
    setAddingDoc(true);
    try {
      const created = await api.addKnowledgeDoc(agent.id, {
        title: docTitle.trim(),
        sourceType: docSourceType,
        content: docContent.trim(),
      });
      setDocs((prev) => [created, ...prev]);
      setDocTitle('');
      setDocContent('');
      onToast(
        `Indexed "${created.title}" (${created.chunkCount} RAG chunks) for ${agent.name}.`
      );
    } catch (err) {
      onToast(
        err instanceof Error ? err.message : 'Failed to add knowledge document',
        true
      );
    } finally {
      setAddingDoc(false);
    }
  }

  async function handleDeleteDoc(doc: AgentKnowledgeDoc) {
    setDeletingDocId(doc.id);
    try {
      await api.deleteKnowledgeDoc(agent.id, doc.id);
      setDocs((prev) => prev.filter((d) => d.id !== doc.id));
      onToast(`Removed knowledge document "${doc.title}".`);
    } catch (err) {
      onToast(
        err instanceof Error ? err.message : 'Failed to delete document',
        true
      );
    } finally {
      setDeletingDocId(null);
    }
  }

  async function handleSaveMemory() {
    if (!memKey.trim() || !memValue.trim()) {
      onToast('Memory key and value are required.', true);
      return;
    }
    setSavingMem(true);
    try {
      const saved = await api.upsertAgentMemory(agent.id, {
        key: memKey.trim(),
        value: memValue.trim(),
        kind: memKind,
      });
      setMemories((prev) => [
        saved,
        ...prev.filter((m) => m.id !== saved.id && m.key !== saved.key),
      ]);
      setMemKey('');
      setMemValue('');
      onToast(`Saved long-term memory "${saved.key}".`);
    } catch (err) {
      onToast(
        err instanceof Error ? err.message : 'Failed to save agent memory',
        true
      );
    } finally {
      setSavingMem(false);
    }
  }

  async function handleDeleteMemory(item: AgentMemoryItem) {
    setDeletingMemId(item.id);
    try {
      await api.deleteAgentMemory(agent.id, item.id);
      setMemories((prev) => prev.filter((m) => m.id !== item.id));
      onToast(`Deleted memory "${item.key}".`);
    } catch (err) {
      onToast(
        err instanceof Error ? err.message : 'Failed to delete memory item',
        true
      );
    } finally {
      setDeletingMemId(null);
    }
  }

  const totalChunks = docs.reduce((sum, d) => sum + d.chunkCount, 0);

  return (
    <div className="km-grid">
      {/* LEFT COLUMN: KNOWLEDGE BASE (RAG DOCUMENTS) */}
      <section className="panel" aria-label="Knowledge Base RAG Documents">
        <div className="panel-header">
          <div>
            <h2 className="panel-title">
              <BookOpen
                size={15}
                style={{ marginRight: 7, verticalAlign: -2 }}
              />
              Knowledge Base (RAG Documents)
            </h2>
            <p className="panel-subtitle">
              Chunked &amp; indexed reference SOPs, policies, CSVs, and
              markdown docs retrieved at runtime and during Copilot chat.
            </p>
          </div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <span className="tag tag-slate">{docs.length} docs</span>
            <span className="tag mono">{totalChunks} chunks</span>
          </div>
        </div>

        <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
          {/* Add Knowledge Document Form */}
          <div className="km-form-box">
            <div className="spec-row-head">
              <span className="field-label">Add Knowledge Document</span>
              <div className="kb-upload-row">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".txt,.md,.csv,.json"
                  style={{ display: 'none' }}
                  onChange={handleFileUpload}
                />
                <button
                  id="btn-kb-upload-file"
                  type="button"
                  className="btn btn-sm"
                  disabled={addingDoc}
                  onClick={() => fileInputRef.current?.click()}
                >
                  <Upload size={13} />
                  Upload .txt / .md / .csv / .json
                </button>
              </div>
            </div>

            <div className="km-form-row">
              <label className="field">
                <span className="field-label">Document Title *</span>
                <input
                  id="kb-doc-title"
                  type="text"
                  className="input"
                  placeholder="e.g., Wire Variance Escalation SOP v4"
                  value={docTitle}
                  onChange={(e) => setDocTitle(e.target.value)}
                  disabled={addingDoc}
                />
              </label>

              <label className="field">
                <span className="field-label">Source Type</span>
                <select
                  id="kb-doc-source-type"
                  className="select"
                  value={docSourceType}
                  onChange={(e) =>
                    setDocSourceType(
                      e.target.value as AgentKnowledgeDoc['sourceType']
                    )
                  }
                  disabled={addingDoc}
                >
                  {SOURCE_TYPES.map((st) => (
                    <option key={st.value} value={st.value}>
                      {st.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <label className="field">
              <span className="field-label">
                Document Content (paste text or upload local file above) *
              </span>
              <textarea
                id="kb-doc-content"
                className="textarea"
                rows={4}
                placeholder="Paste SOP rules, compliance thresholds, CSV lookup tables, or markdown notes…"
                value={docContent}
                onChange={(e) => setDocContent(e.target.value)}
                disabled={addingDoc}
              />
            </label>

            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
              <button
                id="btn-kb-add-doc"
                type="button"
                className="btn btn-sm btn-primary"
                disabled={addingDoc || !docTitle.trim() || !docContent.trim()}
                onClick={() => void handleAddDoc()}
              >
                {addingDoc ? (
                  <span className="spinner" />
                ) : (
                  <Plus size={14} />
                )}
                Index Knowledge Document
              </button>
            </div>
          </div>

          {/* Attached Documents List */}
          {loading ? (
            <div className="empty-state" style={{ padding: '28px 12px' }}>
              <span className="spinner" />
              <p>Loading knowledge documents…</p>
            </div>
          ) : docs.length === 0 ? (
            <div className="empty-state" style={{ padding: '28px 16px' }}>
              <FileText size={24} />
              <h3>No knowledge documents attached yet</h3>
              <p>
                Upload a local SOP, CSV, or policy document above so this agent
                cites grounded enterprise sources.
              </p>
            </div>
          ) : (
            <div className="spec-list">
              {docs.map((doc) => (
                <article key={doc.id} className="doc-card">
                  <div className="doc-card-head">
                    <div className="doc-card-title-group">
                      <h3 className="doc-card-title">{doc.title}</h3>
                      <div className="doc-card-meta">
                        <span
                          className={`tag mono ${sourceTypeTagClass(doc.sourceType)}`}
                        >
                          {doc.sourceType}
                        </span>
                        <span className="tag mono">
                          {doc.chunkCount} chunks
                        </span>
                        <span className="mono">{formatBytes(doc.sizeBytes)}</span>
                        <span>· Added by {doc.createdBy}</span>
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost"
                      aria-label={`Delete ${doc.title}`}
                      disabled={deletingDocId === doc.id}
                      onClick={() => void handleDeleteDoc(doc)}
                    >
                      {deletingDocId === doc.id ? (
                        <span className="spinner" />
                      ) : (
                        <Trash2 size={14} />
                      )}
                    </button>
                  </div>

                  <details className="doc-card-preview">
                    <summary>Preview indexed content</summary>
                    <pre className="doc-card-pre">{doc.content}</pre>
                  </details>
                </article>
              ))}
            </div>
          )}
        </div>
      </section>

      {/* RIGHT COLUMN: LONG-TERM AGENT MEMORY */}
      <section className="panel" aria-label="Long-Term Agent Memory">
        <div className="panel-header">
          <div>
            <h2 className="panel-title">
              <Database
                size={15}
                style={{ marginRight: 7, verticalAlign: -2 }}
              />
              Long-Term Agent Memory
            </h2>
            <p className="panel-subtitle">
              Persistent rules, facts, preferences, and episodic context learned
              across chat sessions and live executions.
            </p>
          </div>
          <span className="tag tag-ready">{memories.length} items</span>
        </div>

        <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
          {/* Save Memory Rule Form */}
          <div className="km-form-box">
            <span className="field-label">Save Memory Rule / Fact</span>
            <div className="km-form-row">
              <label className="field">
                <span className="field-label">Memory Key *</span>
                <input
                  id="mem-key"
                  type="text"
                  className="input mono"
                  placeholder="e.g., apex_industrial_cc_rule"
                  value={memKey}
                  onChange={(e) => setMemKey(e.target.value)}
                  disabled={savingMem}
                />
              </label>

              <label className="field">
                <span className="field-label">Memory Kind</span>
                <select
                  id="mem-kind"
                  className="select"
                  value={memKind}
                  onChange={(e) =>
                    setMemKind(e.target.value as AgentMemoryItem['kind'])
                  }
                  disabled={savingMem}
                >
                  {MEMORY_KINDS.map((k) => (
                    <option key={k.value} value={k.value}>
                      {k.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <label className="field">
              <span className="field-label">Memory Value / Policy Rule *</span>
              <textarea
                id="mem-value"
                className="textarea"
                rows={3}
                placeholder="e.g., Always CC VP Treasury Operations when wire variance exceeds $25,000 for Apex Industrial Corp."
                value={memValue}
                onChange={(e) => setMemValue(e.target.value)}
                disabled={savingMem}
              />
            </label>

            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
              <button
                id="btn-mem-save"
                type="button"
                className="btn btn-sm btn-primary"
                disabled={savingMem || !memKey.trim() || !memValue.trim()}
                onClick={() => void handleSaveMemory()}
              >
                {savingMem ? <span className="spinner" /> : <Save size={14} />}
                Save Memory Rule
              </button>
            </div>
          </div>

          {/* Persistent Memories List */}
          {loading ? (
            <div className="empty-state" style={{ padding: '28px 12px' }}>
              <span className="spinner" />
              <p>Loading persistent memories…</p>
            </div>
          ) : memories.length === 0 ? (
            <div className="empty-state" style={{ padding: '28px 16px' }}>
              <Database size={24} />
              <h3>No persistent memories recorded yet</h3>
              <p>
                Add a memory rule above or tell the agent to &ldquo;Remember
                that…&rdquo; in Chat &amp; Copilot.
              </p>
            </div>
          ) : (
            <div className="spec-list">
              {memories.map((item) => (
                <article key={item.id} className="memory-row">
                  <div className="memory-row-top">
                    <div className="memory-row-title-line">
                      <code className="memory-key">{item.key}</code>
                      <span
                        className={`tag mono ${memoryKindTagClass(item.kind)}`}
                      >
                        {item.kind}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost"
                      aria-label={`Delete memory ${item.key}`}
                      disabled={deletingMemId === item.id}
                      onClick={() => void handleDeleteMemory(item)}
                    >
                      {deletingMemId === item.id ? (
                        <span className="spinner" />
                      ) : (
                        <Trash2 size={14} />
                      )}
                    </button>
                  </div>
                  <p className="memory-value">{item.value}</p>
                  <div className="memory-meta">
                    <span>Updated by {item.updatedBy}</span>
                    <span>·</span>
                    <span className="mono">
                      {new Date(item.updatedAt).toLocaleString()}
                    </span>
                  </div>
                </article>
              ))}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
