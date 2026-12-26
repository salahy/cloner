import { useEffect, useMemo, useState } from 'react';
import {
  ArrowRight,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  KeyRound,
  Play,
  RefreshCw,
  ShieldCheck,
  Webhook,
} from 'lucide-react';
import type {
  AgentRun,
  AgentSpec,
  SchedulerStatus,
  WebhookConfigInfo,
} from '@cloner/shared';
import { api } from '../api/client';

export interface AgentTriggersPanelProps {
  agent: AgentSpec;
  onAgentUpdated: (agent: AgentSpec) => void;
  onRunTriggered?: (run: AgentRun) => void;
  onOpenRunConsole?: (runId: string) => void;
  onToast: (message: string, isError?: boolean) => void;
}

function buildDefaultTestPayload(agent: AgentSpec): string {
  const sample: Record<string, unknown> = {};
  for (const field of agent.inputs) {
    if (field.type === 'number') {
      const n = Number(field.exampleValue);
      sample[field.name] = Number.isFinite(n) && field.exampleValue ? n : 42500;
    } else if (field.type === 'boolean') {
      sample[field.name] = field.exampleValue?.toLowerCase() !== 'false';
    } else if (field.type === 'list') {
      sample[field.name] = field.exampleValue
        ? field.exampleValue.split(',').map((s) => s.trim())
        : ['WR-88412'];
    } else {
      sample[field.name] = field.exampleValue || 'WR-88412';
    }
  }
  if (Object.keys(sample).length === 0) {
    sample.wireRef = 'WR-88412';
    sample.event = 'inbound_webhook_test';
    sample.source = 'meridian_core_gateway';
  }
  return JSON.stringify(sample, null, 2);
}

export function AgentTriggersPanel({
  agent,
  onAgentUpdated,
  onRunTriggered,
  onOpenRunConsole,
  onToast,
}: AgentTriggersPanelProps) {
  // Scheduler state
  const [scheduler, setScheduler] = useState<SchedulerStatus | null>(null);
  const [loadingScheduler, setLoadingScheduler] = useState(true);
  const [firingNow, setFiringNow] = useState(false);

  // Webhook state
  const [webhookConfig, setWebhookConfig] = useState<WebhookConfigInfo | null>(
    null
  );
  const [loadingWebhook, setLoadingWebhook] = useState(true);
  const [updatingWebhook, setUpdatingWebhook] = useState(false);
  const [revealedSecret, setRevealedSecret] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // Test Webhook Runner state
  const [testMode, setTestMode] = useState<'live' | 'dry_run'>('live');
  const defaultTestPayload = useMemo(
    () => buildDefaultTestPayload(agent),
    [agent]
  );
  const [testPayloadEdit, setTestPayloadEdit] = useState<string | null>(null);
  const testPayloadText = testPayloadEdit ?? defaultTestPayload;
  const [firingWebhook, setFiringWebhook] = useState(false);
  const [testWebhookResult, setTestWebhookResult] = useState<{
    run: AgentRun;
    verifiedSignature: string;
  } | null>(null);

  const [schedulerError, setSchedulerError] = useState<string | null>(null);
  const [webhookError, setWebhookError] = useState<string | null>(null);

  async function refreshScheduler() {
    setLoadingScheduler(true);
    setSchedulerError(null);
    try {
      const status = await api.getSchedulerStatus();
      setScheduler(status);
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'Failed to load scheduler status.';
      setSchedulerError(msg);
      onToast(msg, true);
    } finally {
      setLoadingScheduler(false);
    }
  }

  async function refreshWebhook() {
    setLoadingWebhook(true);
    setWebhookError(null);
    try {
      const info = await api.getWebhookConfig(agent.id);
      setWebhookConfig(info);
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'Failed to load webhook configuration.';
      setWebhookError(msg);
      onToast(msg, true);
    } finally {
      setLoadingWebhook(false);
    }
  }

  useEffect(() => {
    let cancelled = false;
    async function load() {
      setSchedulerError(null);
      setWebhookError(null);
      const [schedRes, hookRes] = await Promise.allSettled([
        api.getSchedulerStatus(),
        api.getWebhookConfig(agent.id),
      ]);
      if (cancelled) return;
      if (schedRes.status === 'fulfilled') {
        setScheduler(schedRes.value);
      } else {
        setSchedulerError(
          schedRes.reason instanceof Error
            ? schedRes.reason.message
            : 'Failed to load scheduler status.'
        );
      }
      if (hookRes.status === 'fulfilled') {
        setWebhookConfig(hookRes.value);
      } else {
        setWebhookError(
          hookRes.reason instanceof Error
            ? hookRes.reason.message
            : 'Failed to load webhook configuration.'
        );
      }
      setLoadingScheduler(false);
      setLoadingWebhook(false);
    }
    void load();
    return () => {
      cancelled = true;
    };
  }, [agent.id]);

  const scheduledEntry = useMemo(
    () => scheduler?.scheduledAgents.find((s) => s.agentId === agent.id) ?? null,
    [scheduler, agent.id]
  );

  const webhookPath =
    webhookConfig?.webhookPath || `/api/webhooks/${agent.id}`;
  const fullWebhookUrl =
    typeof window !== 'undefined'
      ? `${window.location.origin}${webhookPath}`
      : webhookPath;

  const curlSnippet = useMemo(() => {
    const secretPlaceholder = revealedSecret || '<YOUR_WEBHOOK_SIGNING_SECRET>';
    let compactBody = '{"wireRef":"WR-88412"}';
    try {
      compactBody = JSON.stringify(JSON.parse(testPayloadText));
    } catch {
      // keep fallback
    }
    const escapedBody = compactBody.replace(/'/g, "'\\''");
    return [
      `PAYLOAD='${escapedBody}'`,
      `SIG=$(printf '%s' "$PAYLOAD" | openssl dgst -sha256 -hmac "${secretPlaceholder}" | awk '{print $2}')`,
      `curl -X POST "${fullWebhookUrl}" \\`,
      `  -H "Content-Type: application/json" \\`,
      `  -H "X-Echoform-Signature: sha256=$SIG" \\`,
      `  -d "$PAYLOAD"`,
    ].join('\n');
  }, [fullWebhookUrl, revealedSecret, testPayloadText]);

  async function copyText(text: string, label: string, key: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey(null), 1800);
      onToast(`Copied ${label} to clipboard.`);
    } catch {
      onToast('Clipboard access failed.', true);
    }
  }

  async function handleFireTriggerNow() {
    setFiringNow(true);
    try {
      const run = await api.fireScheduledAgentNow(agent.id);
      onRunTriggered?.(run);
      onToast(
        `Fired scheduled trigger — opened run #${run.id.slice(0, 8)} (${run.status}).`
      );
      void refreshScheduler();
      onOpenRunConsole?.(run.id);
    } catch (err) {
      onToast(
        err instanceof Error ? err.message : 'Failed to fire agent trigger',
        true
      );
    } finally {
      setFiringNow(false);
    }
  }

  async function handleToggleWebhookEnabled() {
    if (!webhookConfig) return;
    setUpdatingWebhook(true);
    try {
      const nextEnabled = !webhookConfig.enabled;
      const updated = await api.configureWebhook(agent.id, {
        enabled: nextEnabled,
      });
      setWebhookConfig(updated);
      if (updated.plainSecret) {
        setRevealedSecret(updated.plainSecret);
      }
      onAgentUpdated({
        ...agent,
        webhookEnabled: updated.enabled,
        hasWebhookSecret: updated.hasSecret,
      });
      onToast(
        `Inbound HMAC webhook ${updated.enabled ? 'enabled' : 'disabled'}.`
      );
    } catch (err) {
      onToast(
        err instanceof Error ? err.message : 'Failed to update webhook state',
        true
      );
    } finally {
      setUpdatingWebhook(false);
    }
  }

  async function handleRotateSecret() {
    setUpdatingWebhook(true);
    try {
      const updated = await api.configureWebhook(agent.id, {
        enabled: true,
        rotateSecret: true,
      });
      setWebhookConfig(updated);
      if (updated.plainSecret) {
        setRevealedSecret(updated.plainSecret);
      }
      onAgentUpdated({
        ...agent,
        webhookEnabled: updated.enabled,
        hasWebhookSecret: updated.hasSecret,
      });
      onToast(
        'Generated new HMAC-SHA256 webhook signing secret — copy it below.'
      );
    } catch (err) {
      onToast(
        err instanceof Error ? err.message : 'Failed to rotate webhook secret',
        true
      );
    } finally {
      setUpdatingWebhook(false);
    }
  }

  async function handleFireTestWebhook() {
    let parsedBody: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(testPayloadText);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        onToast('Test webhook payload must be a valid JSON object.', true);
        return;
      }
      parsedBody = parsed as Record<string, unknown>;
    } catch {
      onToast('Invalid JSON in webhook test payload.', true);
      return;
    }

    setFiringWebhook(true);
    try {
      const res = await api.fireTestWebhook(agent.id, {
        mode: testMode,
        body: parsedBody,
      });
      setTestWebhookResult(res);
      onRunTriggered?.(res.run);
      void refreshWebhook();
      onToast(
        `Signed HMAC-SHA256 webhook verified — created run #${res.run.id.slice(0, 8)}!`
      );
    } catch (err) {
      onToast(
        err instanceof Error ? err.message : 'Failed to fire signed test webhook',
        true
      );
    } finally {
      setFiringWebhook(false);
    }
  }

  return (
    <div className="trigger-grid">
      {/* PANEL 1: AUTONOMOUS CRON SCHEDULER */}
      <section className="panel" aria-label="Autonomous Cron Scheduler">
        <div className="panel-header">
          <div>
            <h2 className="panel-title">
              <Clock size={15} style={{ marginRight: 7, verticalAlign: -2 }} />
              Autonomous Cron Scheduler
            </h2>
            <p className="panel-subtitle">
              Background scheduler daemon evaluating cron rules and launching
              governed agent runs automatically.
            </p>
          </div>
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            disabled={loadingScheduler}
            onClick={() => void refreshScheduler()}
          >
            <RefreshCw size={13} />
            Refresh
          </button>
        </div>

        <div
          className="panel-body"
          style={{ display: 'flex', flexDirection: 'column', gap: 14 }}
        >
          {schedulerError && (
            <div className="ent-banner is-signal" role="alert">
              <div className="ent-banner-copy">
                <div>
                  <div className="ent-banner-title">Scheduler status unavailable</div>
                  <p className="ent-banner-desc">{schedulerError}</p>
                </div>
              </div>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void refreshScheduler()}
              >
                Retry
              </button>
            </div>
          )}
          <div className="spec-list">
            <div className="spec-row">
              <div className="spec-row-head">
                <span className="spec-row-title">Configured Agent Trigger</span>
                <div style={{ display: 'flex', gap: 6 }}>
                  <span className="tag tag-slate mono">
                    {agent.trigger.type}
                  </span>
                  <span
                    className={`tag ${
                      agent.trigger.enabled ? 'tag-ready' : 'tag-amber'
                    }`}
                  >
                    {agent.trigger.enabled ? 'Enabled' : 'Paused'}
                  </span>
                </div>
              </div>
              <p className="spec-row-desc">{agent.trigger.description}</p>
              <div className="ent-mono-strip" style={{ marginTop: 4 }}>
                <span className="ent-mono-strip-text">
                  cron:{' '}
                  {agent.trigger.cronExpression ||
                    scheduledEntry?.cronExpression ||
                    'On-demand (no cron expression set)'}
                </span>
                {scheduledEntry?.lastFiredAt && (
                  <span className="tag mono">
                    Last fired:{' '}
                    {new Date(scheduledEntry.lastFiredAt).toLocaleTimeString()}
                  </span>
                )}
              </div>
            </div>

            <div className="spec-row">
              <div className="spec-row-head">
                <span className="spec-row-title">Scheduler Engine Status</span>
                {loadingScheduler ? (
                  <span className="spinner" />
                ) : scheduler ? (
                  <span
                    className={`ent-status-pill ${
                      scheduler.running ? 'is-sandbox_live' : 'is-degraded'
                    }`}
                  >
                    <span
                      className={`ent-led ${
                        scheduler.running ? 'is-sandbox_live' : 'is-degraded'
                      }`}
                    />
                    {scheduler.running ? 'DAEMON RUNNING' : 'PAUSED'}
                  </span>
                ) : (
                  <span className="tag">Unavailable</span>
                )}
              </div>

              {scheduler && (
                <div className="blueprint-meta-row" style={{ marginTop: 4 }}>
                  <span className="mono">
                    Tick interval: {Math.round(scheduler.tickIntervalMs / 1000)}s
                  </span>
                  <span>·</span>
                  <span className="mono">
                    Active schedules:{' '}
                    {scheduler.scheduledAgents.filter((s) => s.enabled).length}/
                    {scheduler.scheduledAgents.length}
                  </span>
                  {scheduler.lastTickAt && (
                    <>
                      <span>·</span>
                      <span className="mono">
                        Last tick:{' '}
                        {new Date(scheduler.lastTickAt).toLocaleTimeString()}
                      </span>
                    </>
                  )}
                </div>
              )}
            </div>
          </div>

          <div className="trigger-action-bar">
            <span className="panel-subtitle">
              Dispatch an immediate manual tick of this agent&apos;s scheduled
              pipeline and inspect the live run trace.
            </span>
            <button
              id="btn-fire-trigger-now"
              type="button"
              className="btn btn-primary"
              disabled={firingNow}
              onClick={() => void handleFireTriggerNow()}
            >
              {firingNow ? (
                <>
                  <span className="spinner" />
                  Firing Trigger…
                </>
              ) : (
                <>
                  <Play size={14} />
                  Fire Trigger Now
                </>
              )}
            </button>
          </div>
        </div>
      </section>

      {/* PANEL 2: SIGNED INBOUND WEBHOOK (HMAC-SHA256) */}
      <section className="panel" aria-label="Signed Inbound Webhook">
        <div className="panel-header">
          <div>
            <h2 className="panel-title">
              <Webhook size={15} style={{ marginRight: 7, verticalAlign: -2 }} />
              Signed Inbound Webhook (HMAC-SHA256)
            </h2>
            <p className="panel-subtitle">
              Trigger this agent securely from upstream banking buses, ERPs, or
              CI pipelines with cryptographic HMAC-SHA256 verification.
            </p>
          </div>

          {webhookConfig && (
            <label className="ent-toggle">
              <input
                id="toggle-webhook-enabled"
                type="checkbox"
                checked={webhookConfig.enabled}
                disabled={updatingWebhook}
                onChange={() => void handleToggleWebhookEnabled()}
              />
              <span className="ent-toggle-track">
                <span className="ent-toggle-thumb" />
              </span>
              <span>{webhookConfig.enabled ? 'Enabled' : 'Disabled'}</span>
            </label>
          )}
        </div>

        <div
          className="panel-body"
          style={{ display: 'flex', flexDirection: 'column', gap: 14 }}
        >
          {webhookError && (
            <div className="ent-banner is-signal" role="alert">
              <div className="ent-banner-copy">
                <div>
                  <div className="ent-banner-title">Webhook configuration unavailable</div>
                  <p className="ent-banner-desc">{webhookError}</p>
                </div>
              </div>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void refreshWebhook()}
              >
                Retry
              </button>
            </div>
          )}
          {loadingWebhook ? (
            <div className="empty-state" style={{ padding: '24px 12px' }}>
              <span className="spinner" />
              <p>Loading webhook configuration…</p>
            </div>
          ) : (
            <>
              {/* Endpoint + Rotate Signing Secret */}
              <div className="spec-row">
                <div className="spec-row-head">
                  <span className="field-label">Inbound Endpoint URL</span>
                  <div className="stage-actions">
                    {webhookConfig && (
                      <span className="tag mono">
                        {webhookConfig.triggerCount} deliveries
                      </span>
                    )}
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost"
                      onClick={() =>
                        void copyText(
                          fullWebhookUrl,
                          'webhook endpoint URL',
                          'webhook_url'
                        )
                      }
                    >
                      {copiedKey === 'webhook_url' ? (
                        <Check size={12} />
                      ) : (
                        <Copy size={12} />
                      )}
                      Copy URL
                    </button>
                  </div>
                </div>
                <div className="ent-mono-strip">
                  <span className="ent-mono-strip-text">
                    POST {webhookPath}
                  </span>
                  <span
                    className={`tag ${
                      webhookConfig?.hasSecret ? 'tag-ready' : 'tag-amber'
                    }`}
                  >
                    <ShieldCheck size={11} />
                    {webhookConfig?.hasSecret
                      ? webhookConfig.secretPreview || 'HMAC Secret Active'
                      : 'No Secret Yet'}
                  </span>
                </div>

                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 10,
                    marginTop: 6,
                    flexWrap: 'wrap',
                  }}
                >
                  <span className="panel-subtitle">
                    {webhookConfig?.lastTriggeredAt
                      ? `Last triggered ${new Date(webhookConfig.lastTriggeredAt).toLocaleString()}`
                      : 'Generate a signing secret to verify X-Echoform-Signature headers.'}
                  </span>
                  <button
                    id="btn-webhook-rotate-secret"
                    type="button"
                    className="btn btn-sm"
                    disabled={updatingWebhook}
                    onClick={() => void handleRotateSecret()}
                  >
                    {updatingWebhook ? (
                      <span className="spinner" />
                    ) : (
                      <KeyRound size={13} />
                    )}
                    Generate / Rotate Signing Secret
                  </button>
                </div>
              </div>

              {/* One-time Revealed Signing Secret Box */}
              {revealedSecret && (
                <div className="webhook-secret-box" role="status">
                  <div className="spec-row-head">
                    <span
                      style={{
                        fontSize: 'var(--text-xs)',
                        fontWeight: 700,
                        color: 'var(--accent-amber)',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 6,
                      }}
                    >
                      <KeyRound size={13} />
                      One-Time Signing Secret (copy now — masked after refresh)
                    </span>
                    <button
                      id="btn-copy-webhook-secret"
                      type="button"
                      className="btn btn-sm btn-primary"
                      onClick={() =>
                        void copyText(
                          revealedSecret,
                          'webhook signing secret',
                          'webhook_secret'
                        )
                      }
                    >
                      {copiedKey === 'webhook_secret' ? (
                        <Check size={12} />
                      ) : (
                        <Copy size={12} />
                      )}
                      {copiedKey === 'webhook_secret' ? 'Copied' : 'Copy Secret'}
                    </button>
                  </div>
                  <code className="webhook-secret-value">{revealedSecret}</code>
                </div>
              )}

              {/* Ready-to-copy Signed cURL Snippet */}
              <div className="curl-box">
                <div className="curl-box-head">
                  <span>Signed cURL Example (HMAC-SHA256)</span>
                  <button
                    type="button"
                    className="btn-dark-ghost"
                    onClick={() =>
                      void copyText(curlSnippet, 'signed cURL example', 'curl')
                    }
                  >
                    {copiedKey === 'curl' ? (
                      <Check size={12} />
                    ) : (
                      <Copy size={12} />
                    )}
                    {copiedKey === 'curl' ? 'Copied' : 'Copy cURL'}
                  </button>
                </div>
                <pre className="curl-box-pre">{curlSnippet}</pre>
              </div>

              {/* Interactive Signed Test Webhook Runner */}
              <div className="km-form-box">
                <div className="spec-row-head">
                  <span className="field-label">
                    Signed Test Webhook Payload (JSON)
                  </span>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button
                      type="button"
                      className={`filter-pill ${
                        testMode === 'live' ? 'is-active' : ''
                      }`}
                      onClick={() => setTestMode('live')}
                    >
                      Live Run
                    </button>
                    <button
                      type="button"
                      className={`filter-pill ${
                        testMode === 'dry_run' ? 'is-active' : ''
                      }`}
                      onClick={() => setTestMode('dry_run')}
                    >
                      Dry-Run
                    </button>
                  </div>
                </div>

                <textarea
                  id="webhook-test-payload"
                  className="textarea mono"
                  rows={4}
                  style={{ fontSize: '0.76rem' }}
                  value={testPayloadText}
                  onChange={(e) => setTestPayloadEdit(e.target.value)}
                  disabled={firingWebhook}
                />

                <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                  <button
                    id="btn-fire-test-webhook"
                    type="button"
                    className="btn btn-sm btn-ready"
                    disabled={firingWebhook}
                    onClick={() => void handleFireTestWebhook()}
                  >
                    {firingWebhook ? (
                      <>
                        <span className="spinner" />
                        Signing &amp; Dispatching…
                      </>
                    ) : (
                      <>
                        <Webhook size={14} />
                        Fire Signed Test Webhook
                      </>
                    )}
                  </button>
                </div>

                {testWebhookResult && (
                  <div className="webhook-result-box">
                    <div className="spec-row-head">
                      <span
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 6,
                          fontSize: 'var(--text-xs)',
                          fontWeight: 700,
                          color: 'var(--accent-ready)',
                        }}
                      >
                        <CheckCircle2 size={14} />
                        HMAC-SHA256 Verified · Live AgentRun Created
                      </span>
                      <span className="tag tag-ready mono">
                        {testWebhookResult.run.status}
                      </span>
                    </div>

                    <div className="webhook-result-grid">
                      <div>
                        <span className="connector-meta-label">
                          Verified HMAC-SHA256 Digest
                        </span>
                        <div className="ent-mono-strip" style={{ marginTop: 3 }}>
                          <span className="ent-mono-strip-text">
                            {testWebhookResult.verifiedSignature}
                          </span>
                        </div>
                      </div>
                      <div>
                        <span className="connector-meta-label">
                          Resulting AgentRun ID
                        </span>
                        <div className="ent-mono-strip" style={{ marginTop: 3 }}>
                          <span className="ent-mono-strip-text">
                            {testWebhookResult.run.id}
                          </span>
                          {onOpenRunConsole && (
                            <button
                              type="button"
                              className="btn btn-sm btn-primary"
                              onClick={() =>
                                onOpenRunConsole(testWebhookResult.run.id)
                              }
                            >
                              Inspect Trace
                              <ArrowRight size={12} />
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </section>
    </div>
  );
}
