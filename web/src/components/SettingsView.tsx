import { useState } from 'react';
import {
  CheckCircle2,
  Cpu,
  KeyRound,
  Mail,
  Mic,
  Monitor,
  PlugZap,
  Save,
  Shield,
  Smartphone,
  XCircle,
} from 'lucide-react';
import type {
  ActiveOperator,
  AIProviderId,
  ProviderSettings,
  UpdateSettingsPayload,
} from '@cloner/shared';
import { api } from '../api/client';
import '../styles/forge.css';

export interface SettingsViewProps {
  settings: ProviderSettings | null;
  isDesktopApp: boolean;
  activeOperator?: ActiveOperator;
  onSettingsUpdated: (settings: ProviderSettings) => void;
  onToast: (message: string, isError?: boolean) => void;
}

const PROVIDERS: Array<{
  id: AIProviderId;
  title: string;
  badge: string;
  description: string;
}> = [
  {
    id: 'local',
    title: 'Local Built-in Engine',
    badge: 'Zero API Keys · Private',
    description:
      'Runs 100% locally with zero external network calls. Ideal for air-gapped banking ops, testing, and instant demos.',
  },
  {
    id: 'gemini',
    title: 'Google Gemini',
    badge: 'Multimodal Vision + Audio',
    description:
      'Native multimodal analysis over recorded screen keyframes, voice narration, and complex cross-app reasoning.',
  },
  {
    id: 'openai',
    title: 'OpenAI GPT-4o + Whisper',
    badge: 'Vision + Whisper STT',
    description:
      'Pairs Whisper speech transcription with GPT-4o visual frame inspection and deterministic agent synthesis.',
  },
  {
    id: 'anthropic',
    title: 'Anthropic Claude',
    badge: 'Deep Ops Reasoning',
    description:
      'High-precision step extraction, compliance guardrail synthesis, and structured Maker-Checker SOP generation.',
  },
];

const PRIVACY_MODES: Array<{
  id: ProviderSettings['privacyMode'];
  title: string;
  badge: string;
  description: string;
}> = [
  {
    id: 'local_only',
    title: 'Local-Only (Air-Gapped / Bank Ops)',
    badge: 'Strictest',
    description:
      'All screen frames, voice audio, and blueprints remain strictly on this machine. Cloud AI calls are blocked.',
  },
  {
    id: 'redacted_cloud',
    title: 'Redacted Cloud',
    badge: 'Recommended for Enterprise',
    description:
      'Masks account numbers, IBANs, tokens, and PII patterns before calling your configured cloud AI provider.',
  },
  {
    id: 'standard_cloud',
    title: 'Standard Cloud',
    badge: 'Full Fidelity',
    description:
      'Sends unredacted multimodal keyframes and transcripts directly to your chosen cloud provider.',
  },
];

const SPEECH_LANGUAGES = [
  { code: 'auto', label: 'Auto-detect (Arabic + English / Multilingual)' },
  { code: 'ar-PS', label: 'Arabic (Palestine / Levant)' },
  { code: 'ar-JO', label: 'Arabic (Jordan / Levant)' },
  { code: 'ar-EG', label: 'Arabic (Egypt)' },
  { code: 'ar-SA', label: 'Arabic (Saudi Arabia)' },
  { code: 'ar-AE', label: 'Arabic (UAE)' },
  { code: 'en-US', label: 'English (United States)' },
  { code: 'en-GB', label: 'English (United Kingdom)' },
  { code: 'fr-FR', label: 'French (France)' },
  { code: 'de-DE', label: 'German (Germany)' },
  { code: 'es-ES', label: 'Spanish (Spain)' },
  { code: 'pt-BR', label: 'Portuguese (Brazil)' },
  { code: 'ja-JP', label: 'Japanese (Japan)' },
  { code: 'zh-CN', label: 'Chinese (Simplified)' },
];

interface SettingsDraft {
  activeProvider?: AIProviderId;
  privacyMode?: ProviderSettings['privacyMode'];
  geminiModel?: string;
  openaiModel?: string;
  anthropicModel?: string;
  captureKeyframeIntervalSec?: number;
  speechLanguage?: string;
  smtpHost?: string;
  smtpPort?: string;
  smtpFrom?: string;
}

export function SettingsView({
  settings,
  isDesktopApp,
  activeOperator,
  onSettingsUpdated,
  onToast,
}: SettingsViewProps) {
  const [draft, setDraft] = useState<SettingsDraft>({});

  const activeProvider =
    draft.activeProvider ?? settings?.activeProvider ?? 'local';
  const privacyMode =
    draft.privacyMode ?? settings?.privacyMode ?? 'redacted_cloud';
  const geminiModel =
    draft.geminiModel ?? settings?.geminiModel ?? 'gemini-2.5-flash';
  const openaiModel = draft.openaiModel ?? settings?.openaiModel ?? 'gpt-4o';
  const anthropicModel =
    draft.anthropicModel ??
    settings?.anthropicModel ??
    'claude-sonnet-4-20250514';
  const keyframeInterval =
    draft.captureKeyframeIntervalSec ??
    settings?.captureKeyframeIntervalSec ??
    4;
  const speechLanguage =
    draft.speechLanguage ?? settings?.speechLanguage ?? 'en-US';
  const smtpHost = draft.smtpHost ?? settings?.smtpHost ?? '';
  const smtpPort =
    draft.smtpPort ?? (settings?.smtpPort ? String(settings.smtpPort) : '587');
  const smtpFrom = draft.smtpFrom ?? settings?.smtpFrom ?? '';

  const [geminiApiKey, setGeminiApiKey] = useState('');
  const [openaiApiKey, setOpenaiApiKey] = useState('');
  const [anthropicApiKey, setAnthropicApiKey] = useState('');
  const [smtpUser, setSmtpUser] = useState('');
  const [smtpPass, setSmtpPass] = useState('');

  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{
    ok: boolean;
    provider: string;
    message: string;
  } | null>(null);

  function setField<K extends keyof SettingsDraft>(
    key: K,
    value: SettingsDraft[K]
  ) {
    setDraft((prev) => ({ ...prev, [key]: value }));
  }

  function buildPayload(): UpdateSettingsPayload {
    const payload: UpdateSettingsPayload = {
      activeProvider,
      privacyMode,
      geminiModel: geminiModel.trim() || undefined,
      openaiModel: openaiModel.trim() || undefined,
      anthropicModel: anthropicModel.trim() || undefined,
      captureKeyframeIntervalSec: Math.min(
        30,
        Math.max(1, Number(keyframeInterval) || 4)
      ),
      speechLanguage,
      smtpHost: smtpHost.trim() || undefined,
      smtpPort: smtpPort.trim() ? Number(smtpPort) : undefined,
      smtpFrom: smtpFrom.trim() || undefined,
    };

    if (geminiApiKey.trim()) payload.geminiApiKey = geminiApiKey.trim();
    if (openaiApiKey.trim()) payload.openaiApiKey = openaiApiKey.trim();
    if (anthropicApiKey.trim()) {
      payload.anthropicApiKey = anthropicApiKey.trim();
    }
    if (smtpUser.trim()) payload.smtpUser = smtpUser.trim();
    if (smtpPass.trim()) payload.smtpPass = smtpPass.trim();

    return payload;
  }

  async function handleSave(): Promise<boolean> {
    setSaving(true);
    try {
      const updated = await api.updateSettings(buildPayload());
      onSettingsUpdated(updated);
      setDraft({});
      setGeminiApiKey('');
      setOpenaiApiKey('');
      setAnthropicApiKey('');
      setSmtpPass('');
      onToast('Studio settings saved.');
      return true;
    } catch (err) {
      onToast(
        err instanceof Error ? err.message : 'Failed to save settings',
        true
      );
      return false;
    } finally {
      setSaving(false);
    }
  }

  async function handleTestConnection() {
    setTesting(true);
    setTestResult(null);
    try {
      // Persist current provider/key edits first so test validates current selection
      const saved = await handleSave();
      if (!saved) return;
      const result = await api.testProviderConnection();
      setTestResult(result);
      onToast(result.message, !result.ok);
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Provider connection test failed';
      setTestResult({ ok: false, provider: activeProvider, message });
      onToast(message, true);
    } finally {
      setTesting(false);
    }
  }

  return (
    <div className="forge-stage">
      <div className="stage-intro">
        <div className="stage-intro-copy">
          <span className="stage-eyebrow">Studio Configuration</span>
          <h1 className="stage-heading">AI Engine, Privacy & Delivery</h1>
          <p className="stage-description">
            Configure local vs. cloud multimodal AI providers, banking-grade
            data redaction, voice recognition, SMTP email dispatch, and native
            desktop capture.
          </p>
        </div>
        <div className="stage-actions">
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void handleSave()}
            disabled={saving}
          >
            {saving ? <span className="spinner" /> : <Save size={15} />}
            Save Settings
          </button>
        </div>
      </div>

      {activeOperator && activeOperator.role !== 'admin' && (
        <div
          className="admin-role-notice"
          role="note"
          aria-live="polite"
        >
          <Shield size={14} />
          <span>
            <strong>Admin role required to save changes</strong> — Signed in as{' '}
            {activeOperator.name} ({activeOperator.role.toUpperCase()}). Switch
            to or sign in as an Admin account to update workspace settings.
          </span>
        </div>
      )}

      <div className="settings-layout">
        {/* 1. AI Provider Engine */}
        <section className="panel">
          <div className="panel-header">
            <div>
              <h2 className="panel-title">
                <Cpu size={15} style={{ marginRight: 7, verticalAlign: -2 }} />
                AI Provider Engine
              </h2>
              <p className="panel-subtitle">
                Choose the engine used for screen/voice analysis, clarifying
                interviews, and agent blueprint synthesis.
              </p>
            </div>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => void handleTestConnection()}
              disabled={testing || saving}
            >
              {testing ? <span className="spinner" /> : <PlugZap size={14} />}
              Test Connection
            </button>
          </div>
          <div className="panel-body">
            <div className="option-cards-grid" role="radiogroup" aria-label="AI Provider">
              {PROVIDERS.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  role="radio"
                  aria-checked={activeProvider === p.id}
                  className={`option-card ${
                    activeProvider === p.id ? 'is-selected' : ''
                  }`}
                  onClick={() => setField('activeProvider', p.id)}
                >
                  <div className="option-card-head">
                    <span className="option-card-title">{p.title}</span>
                    <span
                      className={`tag ${
                        activeProvider === p.id ? 'tag-ready' : ''
                      }`}
                    >
                      {p.badge}
                    </span>
                  </div>
                  <p className="option-card-desc">{p.description}</p>
                </button>
              ))}
            </div>

            {activeProvider !== 'local' && (
              <div className="settings-form-grid">
                {activeProvider === 'gemini' && (
                  <>
                    <label className="field">
                      <span className="field-label">Gemini Model</span>
                      <input
                        type="text"
                        className="input mono"
                        value={geminiModel}
                        onChange={(e) => setField('geminiModel', e.target.value)}
                        list="gemini-models"
                      />
                      <datalist id="gemini-models">
                        <option value="gemini-2.5-flash" />
                        <option value="gemini-2.5-pro" />
                        <option value="gemini-2.0-flash" />
                      </datalist>
                    </label>
                    <label className="field">
                      <span className="field-label" style={{ display: 'flex', justifyContent: 'space-between' }}>
                        <span>
                          <KeyRound size={12} style={{ marginRight: 4, verticalAlign: -1 }} />
                          Gemini API Key
                        </span>
                        {settings?.hasGeminiKey && (
                          <span className="tag tag-ready">Configured</span>
                        )}
                      </span>
                      <input
                        type="password"
                        className="input mono"
                        placeholder={
                          settings?.hasGeminiKey
                            ? '•••••••••••• (leave blank to keep)'
                            : 'AIza...'
                        }
                        value={geminiApiKey}
                        onChange={(e) => setGeminiApiKey(e.target.value)}
                      />
                    </label>
                  </>
                )}

                {activeProvider === 'openai' && (
                  <>
                    <label className="field">
                      <span className="field-label">OpenAI Model</span>
                      <input
                        type="text"
                        className="input mono"
                        value={openaiModel}
                        onChange={(e) => setField('openaiModel', e.target.value)}
                        list="openai-models"
                      />
                      <datalist id="openai-models">
                        <option value="gpt-4o" />
                        <option value="gpt-4o-mini" />
                        <option value="gpt-4.1" />
                      </datalist>
                    </label>
                    <label className="field">
                      <span className="field-label" style={{ display: 'flex', justifyContent: 'space-between' }}>
                        <span>
                          <KeyRound size={12} style={{ marginRight: 4, verticalAlign: -1 }} />
                          OpenAI API Key
                        </span>
                        {settings?.hasOpenaiKey && (
                          <span className="tag tag-ready">Configured</span>
                        )}
                      </span>
                      <input
                        type="password"
                        className="input mono"
                        placeholder={
                          settings?.hasOpenaiKey
                            ? '•••••••••••• (leave blank to keep)'
                            : 'sk-...'
                        }
                        value={openaiApiKey}
                        onChange={(e) => setOpenaiApiKey(e.target.value)}
                      />
                    </label>
                  </>
                )}

                {activeProvider === 'anthropic' && (
                  <>
                    <label className="field">
                      <span className="field-label">Anthropic Model</span>
                      <input
                        type="text"
                        className="input mono"
                        value={anthropicModel}
                        onChange={(e) =>
                          setField('anthropicModel', e.target.value)
                        }
                        list="anthropic-models"
                      />
                      <datalist id="anthropic-models">
                        <option value="claude-sonnet-4-20250514" />
                        <option value="claude-3-7-sonnet-latest" />
                        <option value="claude-3-5-haiku-latest" />
                      </datalist>
                    </label>
                    <label className="field">
                      <span className="field-label" style={{ display: 'flex', justifyContent: 'space-between' }}>
                        <span>
                          <KeyRound size={12} style={{ marginRight: 4, verticalAlign: -1 }} />
                          Anthropic API Key
                        </span>
                        {settings?.hasAnthropicKey && (
                          <span className="tag tag-ready">Configured</span>
                        )}
                      </span>
                      <input
                        type="password"
                        className="input mono"
                        placeholder={
                          settings?.hasAnthropicKey
                            ? '•••••••••••• (leave blank to keep)'
                            : 'sk-ant-...'
                        }
                        value={anthropicApiKey}
                        onChange={(e) => setAnthropicApiKey(e.target.value)}
                      />
                    </label>
                  </>
                )}
              </div>
            )}

            {testResult && (
              <div
                className={`settings-test-result ${
                  testResult.ok ? 'is-ok' : 'is-error'
                }`}
              >
                {testResult.ok ? (
                  <CheckCircle2 size={15} />
                ) : (
                  <XCircle size={15} />
                )}
                <span>
                  <strong>{testResult.provider}:</strong> {testResult.message}
                </span>
              </div>
            )}
          </div>
        </section>

        {/* 2. Enterprise Data Privacy Mode */}
        <section className="panel">
          <div className="panel-header">
            <div>
              <h2 className="panel-title">
                <Shield size={15} style={{ marginRight: 7, verticalAlign: -2 }} />
                Enterprise Data Privacy Mode
              </h2>
              <p className="panel-subtitle">
                Control whether sensitive operational data can leave your local
                workstation.
              </p>
            </div>
          </div>
          <div className="panel-body">
            <div
              className="option-cards-grid option-cards-grid-3"
              role="radiogroup"
              aria-label="Enterprise Data Privacy Mode"
            >
              {PRIVACY_MODES.map((mode) => (
                <button
                  key={mode.id}
                  type="button"
                  role="radio"
                  aria-checked={privacyMode === mode.id}
                  className={`option-card ${
                    privacyMode === mode.id ? 'is-selected' : ''
                  }`}
                  onClick={() => setField('privacyMode', mode.id)}
                >
                  <div className="option-card-head">
                    <span className="option-card-title">{mode.title}</span>
                  </div>
                  <span
                    className={`tag ${
                      privacyMode === mode.id ? 'tag-ready' : ''
                    }`}
                  >
                    {mode.badge}
                  </span>
                  <p className="option-card-desc">{mode.description}</p>
                </button>
              ))}
            </div>
          </div>
        </section>

        {/* 3. Capture & Voice Settings */}
        <section className="panel">
          <div className="panel-header">
            <div>
              <h2 className="panel-title">
                <Mic size={15} style={{ marginRight: 7, verticalAlign: -2 }} />
                Capture & Voice Recognition
              </h2>
              <p className="panel-subtitle">
                Configure automatic keyframe sampling and live speech-to-text
                language for narration and voice interview answers.
              </p>
            </div>
          </div>
          <div className="panel-body">
            <div className="settings-form-grid" style={{ marginTop: 0 }}>
              <label className="field">
                <span className="field-label">
                  Keyframe Sampling Interval (seconds)
                </span>
                <input
                  type="number"
                  min={1}
                  max={30}
                  className="input mono"
                  value={keyframeInterval}
                  onChange={(e) =>
                    setField(
                      'captureKeyframeIntervalSec',
                      Number(e.target.value)
                    )
                  }
                />
              </label>

              <label className="field">
                <span className="field-label">
                  Speech Recognition Language
                </span>
                <select
                  className="select"
                  value={speechLanguage}
                  onChange={(e) => setField('speechLanguage', e.target.value)}
                >
                  {SPEECH_LANGUAGES.map((lang) => (
                    <option key={lang.code} value={lang.code}>
                      {lang.label} ({lang.code})
                    </option>
                  ))}
                </select>
                <span className="field-hint">
                  Use <strong>Auto-detect</strong> for mixed Arabic + English, or an Arabic dialect
                  to lock OpenAI Whisper to Arabic. Requires <strong>Standard Cloud</strong> privacy
                  mode for cloud voice transcription.
                </span>
              </label>
            </div>
          </div>
        </section>

        {/* 4. Email Delivery (SMTP) */}
        <section className="panel">
          <div className="panel-header">
            <div>
              <h2 className="panel-title">
                <Mail size={15} style={{ marginRight: 7, verticalAlign: -2 }} />
                Email Delivery (SMTP) for Live Agent Execution
              </h2>
              <p className="panel-subtitle">
                Optional SMTP relay enabling Live Mode agents to dispatch real
                emails after Maker-Checker sign-off.
              </p>
            </div>
            <span
              className={`tag ${
                settings?.smtpConfigured ? 'tag-ready' : ''
              }`}
            >
              {settings?.smtpConfigured ? 'SMTP Configured' : 'Dry-Run Only'}
            </span>
          </div>
          <div className="panel-body">
            <div className="settings-form-grid" style={{ marginTop: 0 }}>
              <label className="field">
                <span className="field-label">SMTP Host</span>
                <input
                  type="text"
                  className="input mono"
                  placeholder="smtp.office365.com"
                  value={smtpHost}
                  onChange={(e) => setField('smtpHost', e.target.value)}
                />
              </label>
              <label className="field">
                <span className="field-label">SMTP Port</span>
                <input
                  type="number"
                  className="input mono"
                  placeholder="587"
                  value={smtpPort}
                  onChange={(e) => setField('smtpPort', e.target.value)}
                />
              </label>
              <label className="field">
                <span className="field-label">SMTP Username</span>
                <input
                  type="text"
                  className="input"
                  placeholder="ops-agent@bank.com"
                  value={smtpUser}
                  onChange={(e) => setSmtpUser(e.target.value)}
                />
              </label>
              <label className="field">
                <span className="field-label">SMTP Password / App Token</span>
                <input
                  type="password"
                  className="input mono"
                  placeholder={
                    settings?.smtpConfigured
                      ? '•••••••••••• (leave blank to keep)'
                      : 'App password'
                  }
                  value={smtpPass}
                  onChange={(e) => setSmtpPass(e.target.value)}
                />
              </label>
                <label className="field identity-editor-full">
                <span className="field-label">Default From Address</span>
                <input
                  type="email"
                  className="input"
                  placeholder="Echoform Ops Agent <ops-agent@company.internal>"
                  value={smtpFrom}
                  onChange={(e) => setField('smtpFrom', e.target.value)}
                />
              </label>
            </div>
          </div>
        </section>

        {/* 5. Desktop & Mobile Companion Setup */}
        <section className="panel">
          <div className="panel-header">
            <div>
              <h2 className="panel-title">Desktop & Mobile Companion Setup</h2>
              <p className="panel-subtitle">
                Run Echoform Capture on analyst workstations (Outlook, Excel,
                CoreBank) and Echoform Workforce in enterprise operations.
              </p>
            </div>
            {isDesktopApp && (
              <span className="tag tag-ready">Echoform Desktop Active</span>
            )}
          </div>
          <div className="panel-body">
            <div className="companion-grid">
              <div className="companion-box">
                <h4>
                  <Monitor size={15} />
                  Native Dual-App Desktop Suite (Electron)
                </h4>
                <p>
                  Launch <strong>Echoform Capture</strong> on analyst
                  workstations with cross-app capture, sensitive-window
                  blocklist guard, active-window tracking, and Floating
                  Mini-HUD:
                </p>
                <p>
                  Capture App:{' '}
                  <code className="kbd-inline">cd desktop &amp;&amp; npm run capture</code>{' '}
                  · Workforce Console:{' '}
                  <code className="kbd-inline">cd desktop &amp;&amp; npm run workforce</code>
                </p>
                <p>
                  Global shortcuts while working in any native app:{' '}
                  <span className="kbd-inline">Cmd/Ctrl+Shift+R</span> Toggle
                  Recording ·{' '}
                  <span className="kbd-inline">Cmd/Ctrl+Shift+M</span> Mark Step
                  &amp; capture active window.
                </p>
              </div>

              <div className="companion-box">
                <h4>
                  <Smartphone size={15} />
                  Mobile Companion (PWA)
                </h4>
                <p>
                  Open Echoform in Safari (iOS) or Chrome (Android) and tap{' '}
                  <strong>Add to Home Screen</strong> to install the native-feel
                  mobile companion.
                </p>
                <p>
                  Use Mobile mode in Echoform Capture to upload iOS/Android
                  screen recordings with spoken walkthroughs, or countersign
                  Maker-Checker approval gates in Echoform Workforce on the go.
                </p>
              </div>
            </div>
          </div>
        </section>

        <div className="settings-save-bar">
          <span style={{ fontSize: 'var(--text-xs)', color: 'var(--ink-secondary)' }}>
            Secret keys and SMTP passwords are stored locally on the Echoform
            server and never returned in plaintext.
          </span>
          <button
            id="btn-save-all-settings"
            type="button"
            className="btn btn-primary"
            onClick={() => void handleSave()}
            disabled={saving}
          >
            {saving ? <span className="spinner" /> : <Save size={15} />}
            Save All Settings
          </button>
        </div>
      </div>
    </div>
  );
}
