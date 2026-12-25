import { useEffect, useRef, useState } from 'react';
import {
  ArrowRight,
  BookOpen,
  Bot,
  ChevronDown,
  ChevronUp,
  Database,
  MessageSquare,
  Play,
  Send,
  Sparkles,
  Trash2,
} from 'lucide-react';
import type {
  AgentChatCitation,
  AgentChatMessage,
  AgentRun,
  AgentSpec,
} from '@cloner/shared';
import { api } from '../api/client';
import { formatArchetypeLabel } from '../utils/archetypeLabels';

export interface AgentChatPanelProps {
  agent: AgentSpec;
  onRunTriggered?: (run: AgentRun) => void;
  onOpenRunConsole?: (runId: string) => void;
  onToast: (message: string, isError?: boolean) => void;
}

const STARTER_PROMPTS = [
  'Explain your policy rules',
  'Remember that wires to Apex Industrial always require VP Treasury CC',
  'Run workflow for WR-88412',
];

function formatCitationScore(score: number): string {
  if (!Number.isFinite(score)) return '';
  if (score <= 1) {
    return `${Math.round(score * 100)}%`;
  }
  return `${Math.min(99, Math.round(score))}%`;
}

export function AgentChatPanel({
  agent,
  onRunTriggered,
  onOpenRunConsole,
  onToast,
}: AgentChatPanelProps) {
  const [messages, setMessages] = useState<AgentChatMessage[]>([]);
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [draft, setDraft] = useState('');
  const [allowRunTrigger, setAllowRunTrigger] = useState(true);
  const [expandedCitations, setExpandedCitations] = useState<
    Record<string, boolean>
  >({});

  const messagesEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    async function loadHistory() {
      setLoading(true);
      setExpandedCitations({});
      try {
        const history = await api.listChatMessages(agent.id);
        if (!cancelled) {
          setMessages(history);
        }
      } catch (err) {
        if (!cancelled) {
          onToast(
            err instanceof Error ? err.message : 'Failed to load chat history',
            true
          );
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    void loadHistory();
    return () => {
      cancelled = true;
    };
  }, [agent.id, onToast]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages.length, sending]);

  function toggleCitation(key: string) {
    setExpandedCitations((prev) => ({ ...prev, [key]: !prev[key] }));
  }

  async function handleSend(overrideText?: string) {
    const text = (overrideText ?? draft).trim();
    if (!text || sending) return;

    setSending(true);
    if (!overrideText) {
      setDraft('');
    }

    const optimisticId = `optimistic_${Date.now()}`;
    const optimisticUserMsg: AgentChatMessage = {
      id: optimisticId,
      agentId: agent.id,
      role: 'user',
      content: text,
      createdAt: new Date().toISOString(),
    };
    setMessages((prev) => [...prev, optimisticUserMsg]);

    try {
      const res = await api.sendChatMessage(agent.id, {
        message: text,
        allowRunTrigger,
      });
      setMessages((prev) => [
        ...prev.filter((m) => m.id !== optimisticId),
        res.userMessage,
        res.assistantMessage,
      ]);

      if (res.triggeredRun) {
        onRunTriggered?.(res.triggeredRun);
        onToast(
          `Chat triggered live agent run #${res.triggeredRun.id.slice(0, 8)} (${res.triggeredRun.status}).`
        );
      } else if (
        res.assistantMessage.memoryUpdates &&
        res.assistantMessage.memoryUpdates.length > 0
      ) {
        onToast(
          `Saved ${res.assistantMessage.memoryUpdates.length} long-term memory rule${res.assistantMessage.memoryUpdates.length > 1 ? 's' : ''}.`
        );
      }
    } catch (err) {
      setMessages((prev) => prev.filter((m) => m.id !== optimisticId));
      if (!overrideText) {
        setDraft(text);
      }
      onToast(
        err instanceof Error ? err.message : 'Failed to send chat message',
        true
      );
    } finally {
      setSending(false);
    }
  }

  async function handleClearChat() {
    if (clearing || messages.length === 0) return;
    setClearing(true);
    try {
      await api.clearChatHistory(agent.id);
      setMessages([]);
      setExpandedCitations({});
      onToast('Cleared agent chat conversation.');
    } catch (err) {
      onToast(
        err instanceof Error ? err.message : 'Failed to clear chat history',
        true
      );
    } finally {
      setClearing(false);
    }
  }

  function renderCitations(msgId: string, citations: AgentChatCitation[]) {
    return (
      <div className="chat-citations-block">
        <span className="chat-meta-kicker">
          <BookOpen size={11} />
          Knowledge Citations ({citations.length})
        </span>
        <div className="chat-citations-row">
          {citations.map((cit, idx) => {
            const citKey = `${msgId}:${cit.docId}:${idx}`;
            const isOpen = Boolean(expandedCitations[citKey]);
            return (
              <div key={citKey} className="chat-citation-item">
                <button
                  type="button"
                  className={`chat-citation-chip ${isOpen ? 'is-open' : ''}`}
                  aria-expanded={isOpen}
                  onClick={() => toggleCitation(citKey)}
                >
                  <BookOpen size={11} />
                  <span>{cit.docTitle}</span>
                  <span className="chat-citation-score">
                    {formatCitationScore(cit.score)}
                  </span>
                  {isOpen ? <ChevronUp size={11} /> : <ChevronDown size={11} />}
                </button>
                {isOpen && (
                  <div className="chat-citation-excerpt">
                    <div className="chat-citation-excerpt-head">
                      <strong>{cit.docTitle}</strong>
                      <span className="mono">
                        Relevance: {formatCitationScore(cit.score)}
                      </span>
                    </div>
                    <p>{cit.excerpt}</p>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  return (
    <section className="panel chat-shell" aria-label="Agent Chat & Copilot">
      <div className="panel-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <div
            className="agent-monogram agent-monogram-sm"
            style={{ backgroundColor: agent.avatarColor }}
            aria-hidden="true"
          >
            {agent.avatarInitials}
          </div>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <h2 className="panel-title">{agent.name} · Interactive Copilot</h2>
              <span className="tag tag-slate">
                {formatArchetypeLabel(agent.archetype)}
              </span>
            </div>
            <p className="panel-subtitle">
              Grounded in attached RAG Knowledge documents, persistent Long-Term
              Memory, and executable blueprint actions.
            </p>
          </div>
        </div>

        <div className="stage-actions">
          <button
            id="btn-chat-clear"
            type="button"
            className="btn btn-sm btn-ghost"
            disabled={clearing || messages.length === 0}
            onClick={() => void handleClearChat()}
          >
            {clearing ? <span className="spinner" /> : <Trash2 size={13} />}
            Clear Chat
          </button>
        </div>
      </div>

      {/* Scrollable Conversation Feed */}
      <div className="chat-messages" role="log" aria-live="polite">
        {loading ? (
          <div className="empty-state" style={{ padding: '44px 16px' }}>
            <span className="spinner" />
            <p>Loading conversation history…</p>
          </div>
        ) : messages.length === 0 ? (
          <div className="chat-empty-card">
            <div className="chat-empty-icon">
              <MessageSquare size={22} />
            </div>
            <h3>Start conversing with {agent.name}</h3>
            <p>
              Ask policy questions grounded in attached SOPs &amp; knowledge
              docs, teach persistent rules into Long-Term Memory, or instruct
              the agent to launch a governed blueprint run.
            </p>
          </div>
        ) : (
          messages.map((msg) => {
            const isUser = msg.role === 'user';
            return (
              <div
                key={msg.id}
                className={
                  isUser ? 'chat-bubble-user' : 'chat-bubble-assistant'
                }
              >
                <div className="chat-bubble-meta">
                  <span className="chat-bubble-author">
                    {isUser ? 'Operator' : agent.name}
                  </span>
                  <span className="mono chat-bubble-time">
                    {new Date(msg.createdAt).toLocaleTimeString([], {
                      hour: '2-digit',
                      minute: '2-digit',
                    })}
                  </span>
                </div>

                <div className="chat-bubble-body">
                  {msg.content.split(/(\*\*[^*]+\*\*|`[^`]+`)/g).map((part, idx) => {
                    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
                      return <strong key={idx}>{part.slice(2, -2)}</strong>;
                    }
                    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
                      return (
                        <code key={idx} className="mono">
                          {part.slice(1, -1)}
                        </code>
                      );
                    }
                    return <span key={idx}>{part}</span>;
                  })}
                </div>

                {/* RAG Knowledge Citations */}
                {!isUser && msg.citations && msg.citations.length > 0 && (
                  renderCitations(msg.id, msg.citations)
                )}

                {/* Memory Saved Badges */}
                {!isUser &&
                  msg.memoryUpdates &&
                  msg.memoryUpdates.length > 0 && (
                    <div className="chat-memory-row">
                      {msg.memoryUpdates.map((memText, i) => (
                        <span key={i} className="tag tag-ready">
                          <Database size={11} />
                          Memory Saved: {memText}
                        </span>
                      ))}
                    </div>
                  )}

                {/* Triggered Run Link Card */}
                {!isUser && msg.triggeredRunId && (
                  <div className="chat-run-card">
                    <div className="chat-run-card-info">
                      <span className="tag tag-signal">
                        <Play size={11} />
                        Triggered Run
                      </span>
                      <span className="mono" style={{ fontSize: '0.74rem' }}>
                        Run #{msg.triggeredRunId.slice(0, 8)}
                      </span>
                    </div>
                    {onOpenRunConsole && (
                      <button
                        type="button"
                        className="btn btn-sm btn-primary"
                        onClick={() => onOpenRunConsole(msg.triggeredRunId!)}
                      >
                        Inspect Run Trace
                        <ArrowRight size={13} />
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}

        {sending && (
          <div className="chat-bubble-assistant is-pending">
            <div className="chat-bubble-meta">
              <span className="chat-bubble-author">
                <Bot size={12} style={{ marginRight: 4, verticalAlign: -1 }} />
                {agent.name}
              </span>
            </div>
            <div
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 8,
                fontSize: 'var(--text-xs)',
                color: 'var(--ink-muted)',
              }}
            >
              <span className="spinner" />
              Searching knowledge base, checking memory, and composing reply…
            </div>
          </div>
        )}
        <div ref={messagesEndRef} />
      </div>

      {/* Starter Prompt Chips + Composer */}
      <div className="chat-composer">
        <div className="chat-starter-row" aria-label="Quick starter prompts">
          <span className="chat-starter-label">
            <Sparkles size={11} />
            Quick prompts:
          </span>
          {STARTER_PROMPTS.map((prompt) => (
            <button
              key={prompt}
              type="button"
              className="quick-chip"
              disabled={sending}
              onClick={() => void handleSend(prompt)}
            >
              {prompt}
            </button>
          ))}
        </div>

        <div className="chat-composer-controls">
          <label
            className="chat-trigger-toggle"
            htmlFor="chat-allow-run-trigger"
          >
            <input
              id="chat-allow-run-trigger"
              type="checkbox"
              checked={allowRunTrigger}
              onChange={(e) => setAllowRunTrigger(e.target.checked)}
              disabled={sending}
            />
            <span>Allow agent to trigger live runs from chat</span>
          </label>
          <span className="mono" style={{ fontSize: '0.68rem', color: 'var(--ink-muted)' }}>
            Enter to send · Shift+Enter for new line
          </span>
        </div>

        <div className="chat-composer-row">
          <textarea
            id="chat-message-input"
            className="textarea chat-textarea"
            rows={2}
            placeholder={`Ask ${agent.name} about policies, teach a rule to remember, or command a workflow run…`}
            value={draft}
            disabled={sending}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void handleSend();
              }
            }}
          />
          <button
            id="btn-chat-send"
            type="button"
            className="btn btn-primary"
            disabled={sending || !draft.trim()}
            onClick={() => void handleSend()}
          >
            {sending ? <span className="spinner" /> : <Send size={15} />}
            Send
          </button>
        </div>
      </div>
    </section>
  );
}
