import { useMemo, useRef, useState, type FormEvent } from 'react';
import type {
  ConnectorAuthType,
  EnterpriseConnector,
  RecordingSession,
} from '@cloner/shared';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Mail,
  Monitor,
  Play,
  Plug,
  Plus,
  Save,
  Send,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  UserCheck,
  Webhook,
  X,
} from 'lucide-react';
import { api } from '../api/client';
import type { CanvasNodeItem } from './HorizontalWorkflowCanvas';

export interface NodeInspectorPatch {
  mode?: 'outlook_com' | 'rest_api' | 'windows_uia';
  title?: string;
  subtitle?: string;
  condition?: string;
  requiresHumanApproval?: boolean;
  senderQuery?: string;
  targetFolder?: string;
  moveAll?: boolean;
  connectorId?: string;
  boundConnector?: EnterpriseConnector;
  httpMethod?: string;
  httpTarget?: string;
  appName?: string;
  windowTitle?: string;
  targetElement?: string;
  hotkey?: string;
}

export interface CopilotEditResult {
  summary: string;
  changedStepId?: string;
  demotedToDraft?: boolean;
}

export interface WorkflowSetupCopilotProps {
  mode: 'observed' | 'blueprint';
  nodes: CanvasNodeItem[];
  selectedNodeId?: string;
  connectors: EnterpriseConnector[];
  session?: RecordingSession | null;
  onFocusNode: (nodeId: string) => void;
  onApplyNodePatch: (
    nodeId: string,
    patch: NodeInspectorPatch
  ) => Promise<void> | void;
  onReorderStep?: (fromIndex: number, toIndex: number) => void;
  onDeleteStep?: (nodeId: string) => void;
  onOpenFullConfigModal?: (nodeId: string) => void;
  onCopilotSubmit?: (instruction: string) => Promise<CopilotEditResult>;
  onConnectorsChanged?: () => Promise<void> | void;
  onToast?: (message: string, isError?: boolean) => void;
}

interface CopilotLogEntry {
  id: string;
  role: 'user' | 'assistant' | 'error';
  text: string;
}

interface NodeDraftFields {
  key: string;
  title: string;
  subtitle: string;
  condition: string;
  senderQuery: string;
  targetFolder: string;
  moveAll: boolean;
  connectorId: string;
  httpMethod: string;
  httpTarget: string;
  appName: string;
  windowTitle: string;
  targetElement: string;
  hotkey: string;
}

const COPILOT_SUGGESTION_CHIPS = [
  { label: '+ Add REST API', prompt: 'Add a REST API step' },
  { label: '+ Add Approval Gate', prompt: 'Add a human approval gate' },
  { label: '+ Add Notification', prompt: 'Add a notification step' },
];

function formatShortTs(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function WorkflowSetupCopilot({
  mode,
  nodes,
  selectedNodeId,
  connectors,
  session,
  onFocusNode,
  onApplyNodePatch,
  onReorderStep,
  onDeleteStep,
  onOpenFullConfigModal,
  onCopilotSubmit,
  onConnectorsChanged,
  onToast,
}: WorkflowSetupCopilotProps) {
  const [clipDrawerOpen, setClipDrawerOpen] = useState(false);
  const [clipKeyframeIdx, setClipKeyframeIdx] = useState(0);
  const clipVideoRef = useRef<HTMLVideoElement | null>(null);
  const clipAudioRef = useRef<HTMLAudioElement | null>(null);

  // Track which node explicitly opened the inline REST API configuration section
  const [apiPanelNodeId, setApiPanelNodeId] = useState<string | null>(null);
  const [showQuickCreateApi, setShowQuickCreateApi] = useState(false);
  const [newApiName, setNewApiName] = useState('');
  const [newApiBaseUrl, setNewApiBaseUrl] = useState('');
  const [newApiAuthType, setNewApiAuthType] =
    useState<ConnectorAuthType>('vault_api_key');
  const [newApiSecret, setNewApiSecret] = useState('');
  const [creatingApi, setCreatingApi] = useState(false);
  const [localCreatedConnectors, setLocalCreatedConnectors] = useState<
    EnterpriseConnector[]
  >([]);
  const [testingConn, setTestingConn] = useState(false);
  const [testFeedback, setTestFeedback] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);
  const [applyingStep, setApplyingStep] = useState(false);

  // Live Copilot bar state
  const [copilotInput, setCopilotInput] = useState('');
  const [copilotBusy, setCopilotBusy] = useState(false);
  const [copilotLog, setCopilotLog] = useState<CopilotLogEntry[]>([]);

  const mergedConnectors = useMemo(() => {
    const map = new Map<string, EnterpriseConnector>();
    for (const c of connectors) map.set(c.id, c);
    for (const c of localCreatedConnectors) map.set(c.id, c);
    return Array.from(map.values());
  }, [connectors, localCreatedConnectors]);

  const itemsNeedingSetup = useMemo(
    () =>
      nodes.filter(
        (n) =>
          n.readiness === 'needs_outlook' ||
          n.readiness === 'needs_api_url' ||
          n.readiness === 'api_available'
      ),
    [nodes]
  );

  const urgentSetupCount = useMemo(
    () =>
      nodes.filter(
        (n) =>
          n.readiness === 'needs_outlook' || n.readiness === 'needs_api_url'
      ).length,
    [nodes]
  );

  const selectedNode = useMemo(() => {
    if (selectedNodeId) {
      const exact = nodes.find((n) => n.id === selectedNodeId);
      if (exact) return exact;
    }
    return itemsNeedingSetup[0] ?? nodes[0] ?? null;
  }, [itemsNeedingSetup, nodes, selectedNodeId]);

  const selectedIdx = useMemo(
    () =>
      selectedNode ? nodes.findIndex((n) => n.id === selectedNode.id) : -1,
    [nodes, selectedNode]
  );

  // Recording clip drawer assets
  const videoAsset = useMemo(
    () =>
      session?.media.find(
        (m) => m.kind === 'screen_video' || m.kind === 'combined_recording'
      ) ?? null,
    [session?.media]
  );
  const voiceAsset = useMemo(
    () => session?.media.find((m) => m.kind === 'voice_audio') ?? null,
    [session?.media]
  );
  const keyframes = useMemo(
    () =>
      (session?.media ?? [])
        .filter((m) => m.kind === 'keyframe')
        .sort((a, b) => (a.timestampMs ?? 0) - (b.timestampMs ?? 0)),
    [session?.media]
  );
  const transcript = session?.transcript ?? [];
  const hasClipContent = Boolean(
    videoAsset || voiceAsset || keyframes.length > 0 || transcript.length > 0
  );

  // Version-keyed draft state for selected node fields (no useEffect setState)
  const nodeDraftKey = selectedNode
    ? [
        selectedNode.id,
        selectedNode.title,
        selectedNode.subtitle,
        selectedNode.condition ?? '',
        selectedNode.senderQuery ?? '',
        selectedNode.targetFolder ?? '',
        String(Boolean(selectedNode.moveAll)),
        selectedNode.connectorId ?? '',
        selectedNode.httpMethod ?? '',
        selectedNode.httpTarget ?? '',
        selectedNode.appName ?? '',
        selectedNode.windowTitle ?? '',
        selectedNode.targetElement ?? '',
        selectedNode.hotkey ?? '',
        selectedNode.readiness,
      ].join('|')
    : 'none';

  const [draftState, setDraftState] = useState<NodeDraftFields | null>(null);

  const fields: NodeDraftFields = useMemo(() => {
    if (draftState && draftState.key === nodeDraftKey) return draftState;
    return {
      key: nodeDraftKey,
      title: selectedNode?.title ?? '',
      subtitle: selectedNode?.subtitle ?? '',
      condition: selectedNode?.condition ?? '',
      senderQuery: selectedNode?.senderQuery ?? '',
      targetFolder: selectedNode?.targetFolder ?? '',
      moveAll: Boolean(selectedNode?.moveAll),
      connectorId: selectedNode?.connectorId ?? '',
      httpMethod: selectedNode?.httpMethod ?? 'POST',
      httpTarget: selectedNode?.httpTarget ?? '',
      appName: selectedNode?.appName ?? '',
      windowTitle: selectedNode?.windowTitle ?? '',
      targetElement: selectedNode?.targetElement ?? '',
      hotkey: selectedNode?.hotkey ?? '',
    };
  }, [draftState, nodeDraftKey, selectedNode]);

  const updateField = <K extends keyof Omit<NodeDraftFields, 'key'>>(
    key: K,
    value: NodeDraftFields[K]
  ) => {
    setDraftState({
      ...fields,
      key: nodeDraftKey,
      [key]: value,
    });
  };

  const isFieldDirty = Boolean(draftState && draftState.key === nodeDraftKey);
  const showApiSection = Boolean(
    selectedNode &&
      (selectedNode.isApiStep || apiPanelNodeId === selectedNode.id)
  );
  const selectedConnector = useMemo(
    () => mergedConnectors.find((c) => c.id === fields.connectorId),
    [fields.connectorId, mergedConnectors]
  );

  const seekClipToMs = (ms: number) => {
    const sec = Math.max(0, ms) / 1000;
    if (clipVideoRef.current && Number.isFinite(sec)) {
      try {
        clipVideoRef.current.currentTime = sec;
      } catch {
        // Ignore seek error before metadata loads
      }
    }
    if (clipAudioRef.current && Number.isFinite(sec)) {
      try {
        clipAudioRef.current.currentTime = sec;
      } catch {
        // Ignore seek error
      }
    }
    if (keyframes.length > 0) {
      let bestIdx = 0;
      let bestDiff = Math.abs((keyframes[0].timestampMs ?? 0) - ms);
      for (let i = 1; i < keyframes.length; i += 1) {
        const diff = Math.abs((keyframes[i].timestampMs ?? 0) - ms);
        if (diff < bestDiff) {
          bestDiff = diff;
          bestIdx = i;
        }
      }
      setClipKeyframeIdx(bestIdx);
    }
  };

  const runPatch = async (patch: NodeInspectorPatch) => {
    if (!selectedNode || applyingStep) return;
    setApplyingStep(true);
    try {
      await onApplyNodePatch(selectedNode.id, patch);
      setDraftState(null);
    } catch (err) {
      onToast?.(
        err instanceof Error ? err.message : 'Could not update workflow step.',
        true
      );
    } finally {
      setApplyingStep(false);
    }
  };

  const handleSaveStepFields = async () => {
    if (!selectedNode) return;
    const patch: NodeInspectorPatch = {
      title: fields.title.trim() || selectedNode.title,
      subtitle: fields.subtitle.trim() || selectedNode.subtitle,
      condition: fields.condition.trim(),
      ...(selectedNode.isOutlookStep
        ? {
            senderQuery: fields.senderQuery.trim(),
            targetFolder: fields.targetFolder.trim(),
            moveAll: fields.moveAll,
          }
        : {}),
      ...(showApiSection
        ? {
            mode: 'rest_api',
            connectorId: fields.connectorId || undefined,
            boundConnector: selectedConnector,
            httpMethod: fields.httpMethod.toUpperCase() || 'POST',
            httpTarget: fields.httpTarget.trim(),
          }
        : {
            appName: fields.appName.trim() || undefined,
            windowTitle: fields.windowTitle.trim() || undefined,
            targetElement: fields.targetElement.trim() || undefined,
            hotkey: fields.hotkey.trim() || undefined,
          }),
    };
    await runPatch(patch);
  };

  const handleQuickCreateApi = async () => {
    const cleanName = newApiName.trim();
    const cleanUrl = newApiBaseUrl.trim();
    if (cleanName.length < 2) {
      onToast?.('Enter an API connector name (at least 2 characters).', true);
      return;
    }
    if (!/^https?:\/\//i.test(cleanUrl)) {
      onToast?.('Base URL must start with https:// or http://.', true);
      return;
    }
    setCreatingApi(true);
    setTestFeedback(null);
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
        category: selectedNode?.isOutlookStep ? 'email' : 'core_banking',
        description: `Connected via Setup Copilot for "${selectedNode?.title ?? 'Workflow Step'}".`,
        capabilities: selectedNode?.isOutlookStep
          ? ['http.request', 'email.read', 'email.send']
          : ['http.request'],
        riskTier: 'REVERSIBLE_WRITE',
        authType: newApiAuthType,
        endpointUrl: cleanUrl,
        vaultSecretPath: `secret/data/echoform/apis/${slugHint || 'custom-api'}`,
        allowedDomains: hostDomain ? [hostDomain] : [],
        enabled: true,
        secretValue: newApiSecret.trim() || undefined,
        config:
          newApiAuthType === 'vault_api_key'
            ? { apiKeyHeader: 'X-API-Key' }
            : {},
      });

      setLocalCreatedConnectors((prev) => [created, ...prev]);
      updateField('connectorId', created.id);
      setShowQuickCreateApi(false);
      setNewApiName('');
      setNewApiBaseUrl('');
      setNewApiSecret('');
      await onConnectorsChanged?.();
      onToast?.(
        `Connected "${created.name}" (credentials encrypted with AES-256-GCM).`
      );

      // Immediately bind the newly created connector to the selected node
      if (selectedNode) {
        await runPatch({
          mode: 'rest_api',
          connectorId: created.id,
          boundConnector: created,
          httpMethod: fields.httpMethod.toUpperCase() || 'POST',
          httpTarget: fields.httpTarget.trim() || created.endpointUrl,
        });
      }
    } catch (err) {
      onToast?.(
        err instanceof Error ? err.message : 'Failed to create API connector.',
        true
      );
    } finally {
      setCreatingApi(false);
    }
  };

  const handleTestConnector = async () => {
    if (!selectedConnector || testingConn) return;
    setTestingConn(true);
    setTestFeedback(null);
    try {
      const res = await api.testConnector(selectedConnector.id);
      setTestFeedback({ ok: res.ok, message: res.message });
      await onConnectorsChanged?.();
    } catch (err) {
      setTestFeedback({
        ok: false,
        message: err instanceof Error ? err.message : 'Connection test failed.',
      });
    } finally {
      setTestingConn(false);
    }
  };

  const submitCopilotInstruction = async (rawInstruction: string) => {
    const instruction = rawInstruction.trim();
    if (!instruction || !onCopilotSubmit || copilotBusy) return;
    setCopilotBusy(true);
    setCopilotInput('');
    setCopilotLog((prev) => [
      ...prev.slice(-6),
      { id: `u-${Date.now()}`, role: 'user', text: instruction },
    ]);
    try {
      const result = await onCopilotSubmit(instruction);
      const replyText = result.demotedToDraft
        ? `${result.summary} (Moved to DRAFT for Four-Eyes re-approval.)`
        : result.summary;
      setCopilotLog((prev) => [
        ...prev.slice(-6),
        { id: `a-${Date.now()}`, role: 'assistant', text: replyText },
      ]);
      if (result.changedStepId) {
        onFocusNode(result.changedStepId);
      }
    } catch (err) {
      const errMsg =
        err instanceof Error ? err.message : 'Copilot edit could not be applied.';
      setCopilotLog((prev) => [
        ...prev.slice(-6),
        { id: `e-${Date.now()}`, role: 'error', text: errMsg },
      ]);
      onToast?.(errMsg, true);
    } finally {
      setCopilotBusy(false);
    }
  };

  const handleCopilotFormSubmit = (e: FormEvent) => {
    e.preventDefault();
    void submitCopilotInstruction(copilotInput);
  };

  const isOutlookComActive = Boolean(
    selectedNode?.isOutlookStep &&
      !showApiSection &&
      selectedNode.readiness === 'ready' &&
      !selectedNode.isApiStep
  );
  const isWindowsUiaActive = Boolean(
    selectedNode &&
      !selectedNode.isOutlookStep &&
      !showApiSection &&
      selectedNode.readiness === 'ready' &&
      !selectedNode.isApiStep
  );

  return (
    <aside className="hwf-copilot" aria-label="Workflow Setup Copilot">
      {/* Copilot Header */}
      <div className="hwf-copilot-head">
        <div className="hwf-copilot-title-wrap">
          <span
            className={`hwf-copilot-badge-dot ${
              urgentSetupCount > 0 ? 'is-amber' : ''
            }`}
            aria-hidden="true"
          />
          <span className="hwf-copilot-title">Setup Copilot</span>
          <span
            className={`tag mono ${
              urgentSetupCount > 0 ? 'tag-amber' : 'tag-ready'
            }`}
            style={{ fontSize: '0.64rem', padding: '1px 6px' }}
          >
            {urgentSetupCount > 0
              ? `${urgentSetupCount} to connect`
              : 'Ready'}
          </span>
        </div>

        <div className="hwf-copilot-head-right">
          {hasClipContent && (
            <button
              type="button"
              className={`hwf-clip-toggle-btn ${clipDrawerOpen ? 'is-open' : ''}`}
              aria-expanded={clipDrawerOpen}
              onClick={() => setClipDrawerOpen((prev) => !prev)}
            >
              {clipDrawerOpen ? <X size={11} /> : <Play size={11} />}
              <span>{clipDrawerOpen ? 'Hide Clip' : 'Watch Clip'}</span>
            </button>
          )}
        </div>
      </div>

      {/* Scrollable Middle: Clip Drawer + Proactive Summary + Selected Node Inspector */}
      <div className="hwf-copilot-scroll">
        {/* Optional Video + Voice Clip Drawer */}
        {hasClipContent && clipDrawerOpen && (
          <div className="hwf-clip-drawer" aria-label="Recording clip preview">
            <div className="hwf-clip-drawer-head">
              <span>RECORDED CLIP &amp; TRANSCRIPT</span>
              {keyframes.length > 1 && !videoAsset && (
                <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                  <button
                    type="button"
                    className="hwf-reorder-btn"
                    style={{ color: '#F6F5F1' }}
                    disabled={clipKeyframeIdx <= 0}
                    aria-label="Previous clip frame"
                    onClick={() =>
                      setClipKeyframeIdx((i) => Math.max(0, i - 1))
                    }
                  >
                    <ChevronLeft size={12} />
                  </button>
                  <span>
                    {clipKeyframeIdx + 1}/{keyframes.length}
                  </span>
                  <button
                    type="button"
                    className="hwf-reorder-btn"
                    style={{ color: '#F6F5F1' }}
                    disabled={clipKeyframeIdx >= keyframes.length - 1}
                    aria-label="Next clip frame"
                    onClick={() =>
                      setClipKeyframeIdx((i) =>
                        Math.min(keyframes.length - 1, i + 1)
                      )
                    }
                  >
                    <ChevronRight size={12} />
                  </button>
                </div>
              )}
            </div>

            {(videoAsset || keyframes.length > 0) && (
              <div className="hwf-clip-media-box">
                {videoAsset ? (
                  <video ref={clipVideoRef} src={videoAsset.url} controls />
                ) : keyframes[clipKeyframeIdx] ? (
                  <img
                    src={keyframes[clipKeyframeIdx].url}
                    alt={
                      keyframes[clipKeyframeIdx].label ||
                      `Keyframe ${clipKeyframeIdx + 1}`
                    }
                  />
                ) : null}
              </div>
            )}

            {voiceAsset && (
              <div className="hwf-clip-audio-row">
                <audio ref={clipAudioRef} src={voiceAsset.url} controls />
              </div>
            )}

            {transcript.length > 0 && (
              <div className="hwf-clip-transcript">
                {transcript.map((seg) => (
                  <button
                    key={seg.id}
                    type="button"
                    className="hwf-clip-seg-btn"
                    dir="auto"
                    onClick={() => seekClipToMs(seg.startMs)}
                  >
                    <span className="hwf-clip-seg-ts">
                      {formatShortTs(seg.startMs)}
                    </span>
                    <span>{seg.text}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Proactive Summary Card with Clickable Amber Jump Pills */}
        <div
          className={`hwf-proactive-card ${
            itemsNeedingSetup.length > 0 ? 'has-attention' : 'is-all-ready'
          }`}
        >
          <div className="hwf-proactive-text">
            I mapped <strong>{nodes.length}</strong>{' '}
            {nodes.length === 1 ? 'step' : 'steps'} from your recording &amp;
            voice.{' '}
            {itemsNeedingSetup.length > 0 ? (
              <>
                <strong>{itemsNeedingSetup.length}</strong>{' '}
                {itemsNeedingSetup.length === 1 ? 'item needs' : 'items need'} a
                connection or API choice:
              </>
            ) : nodes.length > 0 ? (
              <>All steps are connected and ready to run.</>
            ) : (
              <>Click + on the wire to add your first workflow step.</>
            )}
          </div>

          {itemsNeedingSetup.length > 0 && (
            <div className="hwf-jump-pills" aria-label="Steps needing setup">
              {itemsNeedingSetup.map((item) => {
                const isActive = selectedNode?.id === item.id;
                const isSubtle = item.readiness === 'api_available';
                return (
                  <button
                    key={`jump-${item.id}`}
                    type="button"
                    className={`hwf-jump-pill ${isSubtle ? 'is-subtle' : ''} ${
                      isActive ? 'is-active' : ''
                    }`}
                    onClick={() => onFocusNode(item.id)}
                  >
                    {isSubtle ? (
                      <Plug size={10} />
                    ) : (
                      <AlertTriangle size={10} />
                    )}
                    <span className="hwf-jump-pill-label" dir="auto">
                      {String(item.order).padStart(2, '0')} · {item.title}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Selected Node 1-Click Setup Inspector */}
        {selectedNode ? (
          <div
            className="hwf-inspector-card"
            aria-label={`Inspector for step ${selectedNode.order}`}
          >
            <div className="hwf-inspector-head">
              <div className="hwf-inspector-step-title">
                <span className="hwf-step-num-chip">
                  {String(selectedNode.order).padStart(2, '0')}
                </span>
                <div style={{ minWidth: 0 }}>
                  <div className="hwf-inspector-heading" dir="auto">
                    {selectedNode.title}
                  </div>
                  <div
                    className="mono"
                    style={{
                      fontSize: '0.64rem',
                      color:
                        selectedNode.readiness === 'ready'
                          ? '#1D6F52'
                          : '#8F5006',
                    }}
                  >
                    {selectedNode.readiness === 'ready'
                      ? `✓ ${selectedNode.readinessLabel}`
                      : selectedNode.readinessLabel}
                  </div>
                </div>
              </div>

              <div className="hwf-inspector-mini-actions">
                {onReorderStep && selectedIdx >= 0 && (
                  <>
                    <button
                      type="button"
                      className="hwf-icon-btn"
                      disabled={selectedIdx <= 0}
                      aria-label="Move selected step left"
                      title="Move step left"
                      onClick={() =>
                        onReorderStep(selectedIdx, selectedIdx - 1)
                      }
                    >
                      <ArrowLeft size={12} />
                    </button>
                    <button
                      type="button"
                      className="hwf-icon-btn"
                      disabled={selectedIdx >= nodes.length - 1}
                      aria-label="Move selected step right"
                      title="Move step right"
                      onClick={() =>
                        onReorderStep(selectedIdx, selectedIdx + 1)
                      }
                    >
                      <ArrowRight size={12} />
                    </button>
                  </>
                )}
                {onDeleteStep && (
                  <button
                    type="button"
                    className="hwf-icon-btn is-danger"
                    disabled={nodes.length <= 1 || applyingStep}
                    aria-label="Delete selected step"
                    title={
                      nodes.length <= 1
                        ? 'At least 1 step is required in the workflow'
                        : 'Delete step'
                    }
                    onClick={() => onDeleteStep(selectedNode.id)}
                  >
                    <Trash2 size={12} />
                  </button>
                )}
              </div>
            </div>

            {/* 1-Click Strategy Switcher: Outlook vs Desktop/App */}
            {selectedNode.isOutlookStep ? (
              <div className="hwf-choice-section">
                <span className="hwf-section-kicker">
                  HOW SHOULD ECHOFORM RUN OUTLOOK?
                </span>
                <div className="hwf-choice-grid">
                  <button
                    type="button"
                    className={`hwf-choice-btn ${
                      isOutlookComActive ? 'is-selected' : ''
                    }`}
                    disabled={applyingStep}
                    onClick={() => {
                      setApiPanelNodeId(null);
                      void runPatch({
                        mode: 'outlook_com',
                        senderQuery: fields.senderQuery.trim() || undefined,
                        targetFolder: fields.targetFolder.trim() || undefined,
                        moveAll: fields.moveAll,
                      });
                    }}
                  >
                    <div className="hwf-choice-btn-top">
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                        <Mail size={12} />
                        Use Classic Outlook Desktop (COM)
                      </span>
                      {isOutlookComActive && <Check size={12} />}
                    </div>
                    <span className="hwf-choice-btn-sub">
                      Direct local Outlook COM · no cloud token needed
                    </span>
                  </button>

                  <button
                    type="button"
                    className={`hwf-choice-btn ${
                      showApiSection ? 'is-selected' : ''
                    }`}
                    disabled={applyingStep}
                    onClick={() => setApiPanelNodeId(selectedNode.id)}
                  >
                    <div className="hwf-choice-btn-top">
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                        <Webhook size={12} />
                        Connect Graph / REST API
                      </span>
                      {showApiSection && <Check size={12} />}
                    </div>
                    <span className="hwf-choice-btn-sub">
                      Microsoft Graph or custom mail API
                    </span>
                  </button>
                </div>

                {/* Outlook Quick Parameters: Sender, Target Folder, Scope Toggle */}
                {!showApiSection && (
                  <div className="hwf-field-grid" style={{ marginTop: 4 }}>
                    <label className="hwf-field">
                      <span className="hwf-field-label">Sender</span>
                      <input
                        type="text"
                        dir="auto"
                        className="hwf-input"
                        placeholder="e.g. Majdi / مجدي"
                        value={fields.senderQuery}
                        onChange={(e) =>
                          updateField('senderQuery', e.target.value)
                        }
                      />
                    </label>
                    <label className="hwf-field">
                      <span className="hwf-field-label">Target Folder</span>
                      <input
                        type="text"
                        dir="auto"
                        className="hwf-input"
                        placeholder="e.g. Payments"
                        value={fields.targetFolder}
                        onChange={(e) =>
                          updateField('targetFolder', e.target.value)
                        }
                      />
                    </label>
                    <div className="hwf-field is-full">
                      <span className="hwf-field-label">Email Scope</span>
                      <div
                        className="hwf-segmented"
                        role="group"
                        aria-label="Outlook email scope"
                      >
                        <button
                          type="button"
                          className={`hwf-seg-btn ${
                            !fields.moveAll ? 'is-active' : ''
                          }`}
                          aria-pressed={!fields.moveAll}
                          onClick={() => updateField('moveAll', false)}
                        >
                          Latest email only
                        </button>
                        <button
                          type="button"
                          className={`hwf-seg-btn ${
                            fields.moveAll ? 'is-active' : ''
                          }`}
                          aria-pressed={fields.moveAll}
                          onClick={() => updateField('moveAll', true)}
                        >
                          All unread
                        </button>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            ) : !selectedNode.isApiStep ? (
              <div className="hwf-choice-section">
                <span className="hwf-section-kicker">EXECUTION CHANNEL</span>
                <div className="hwf-choice-grid">
                  <button
                    type="button"
                    className={`hwf-choice-btn ${
                      showApiSection ? 'is-selected' : ''
                    }`}
                    disabled={applyingStep}
                    onClick={() => setApiPanelNodeId(selectedNode.id)}
                  >
                    <div className="hwf-choice-btn-top">
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                        <Plug size={12} />
                        Connect REST API
                      </span>
                      {showApiSection && <Check size={12} />}
                    </div>
                    <span className="hwf-choice-btn-sub">
                      Faster &amp; headless via encrypted connector
                    </span>
                  </button>

                  <button
                    type="button"
                    className={`hwf-choice-btn ${
                      isWindowsUiaActive ? 'is-selected' : ''
                    }`}
                    disabled={applyingStep}
                    onClick={() => {
                      setApiPanelNodeId(null);
                      void runPatch({
                        mode: 'windows_uia',
                        appName: fields.appName.trim() || undefined,
                        windowTitle: fields.windowTitle.trim() || undefined,
                        targetElement: fields.targetElement.trim() || undefined,
                        hotkey: fields.hotkey.trim() || undefined,
                      });
                    }}
                  >
                    <div className="hwf-choice-btn-top">
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                        <Monitor size={12} />
                        Automate on Desktop Screen (Windows UIA)
                      </span>
                      {isWindowsUiaActive && <Check size={12} />}
                    </div>
                    <span className="hwf-choice-btn-sub">
                      Click, type &amp; hotkeys on native Windows UI
                    </span>
                  </button>
                </div>

                {!showApiSection && (
                  <div className="hwf-field-grid" style={{ marginTop: 4 }}>
                    <label className="hwf-field">
                      <span className="hwf-field-label">App</span>
                      <input
                        type="text"
                        className="hwf-input"
                        placeholder="e.g. Excel / ERP"
                        value={fields.appName}
                        onChange={(e) => updateField('appName', e.target.value)}
                      />
                    </label>
                    <label className="hwf-field">
                      <span className="hwf-field-label">Window</span>
                      <input
                        type="text"
                        className="hwf-input"
                        placeholder="Window title hint"
                        value={fields.windowTitle}
                        onChange={(e) =>
                          updateField('windowTitle', e.target.value)
                        }
                      />
                    </label>
                    <label className="hwf-field">
                      <span className="hwf-field-label">Control / Button</span>
                      <input
                        type="text"
                        className="hwf-input"
                        placeholder="UI control label"
                        value={fields.targetElement}
                        onChange={(e) =>
                          updateField('targetElement', e.target.value)
                        }
                      />
                    </label>
                    <label className="hwf-field">
                      <span className="hwf-field-label">Hotkey</span>
                      <input
                        type="text"
                        className="hwf-input mono"
                        placeholder="e.g. Ctrl+S"
                        value={fields.hotkey}
                        onChange={(e) => updateField('hotkey', e.target.value)}
                      />
                    </label>
                  </div>
                )}
              </div>
            ) : null}

            {/* Inline REST API / MCP Connector & Endpoint Config */}
            {showApiSection && (
              <div className="hwf-inline-api-box">
                <div className="hwf-inline-api-head">
                  <span className="hwf-section-kicker">
                    REST / GRAPH / MCP API BINDING
                  </span>
                  <div style={{ display: 'flex', gap: 4 }}>
                    {selectedConnector && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        style={{ padding: '2px 7px', fontSize: '0.66rem' }}
                        disabled={testingConn}
                        onClick={() => void handleTestConnector()}
                      >
                        <CheckCircle2 size={10} />
                        {testingConn ? 'Testing…' : 'Test'}
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-sm btn-ready"
                      style={{ padding: '2px 7px', fontSize: '0.66rem' }}
                      onClick={() => setShowQuickCreateApi((prev) => !prev)}
                    >
                      <Plus size={10} />
                      {showQuickCreateApi ? 'Close' : 'New API'}
                    </button>
                  </div>
                </div>

                <label className="hwf-field">
                  <span className="hwf-field-label">Bound Connector</span>
                  <select
                    className="hwf-select"
                    value={fields.connectorId}
                    onChange={(e) => {
                      updateField('connectorId', e.target.value);
                      setTestFeedback(null);
                    }}
                  >
                    <option value="">— Direct URL (no stored secret) —</option>
                    {mergedConnectors.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name} ({c.endpointUrl})
                      </option>
                    ))}
                  </select>
                </label>

                {testFeedback && (
                  <div
                    style={{
                      fontSize: '0.69rem',
                      padding: '5px 8px',
                      borderRadius: 7,
                      background: testFeedback.ok ? '#E6F4EE' : '#FDF3E4',
                      color: testFeedback.ok ? '#1D6F52' : '#8F5006',
                      border: `1px solid ${
                        testFeedback.ok ? '#B7DFD0' : '#EDD2A7'
                      }`,
                    }}
                  >
                    {testFeedback.message}
                  </div>
                )}

                {showQuickCreateApi && (
                  <div className="hwf-inline-api-create">
                    <span className="hwf-section-kicker">
                      QUICK-CONNECT NEW API (AES-256-GCM)
                    </span>
                    <input
                      type="text"
                      className="hwf-input"
                      placeholder="API Name (e.g. Microsoft Graph Mail)"
                      value={newApiName}
                      onChange={(e) => setNewApiName(e.target.value)}
                    />
                    <input
                      type="text"
                      className="hwf-input mono"
                      placeholder="Base URL (https://api.example.com/v1)"
                      value={newApiBaseUrl}
                      onChange={(e) => setNewApiBaseUrl(e.target.value)}
                    />
                    <div className="hwf-field-grid">
                      <select
                        className="hwf-select"
                        value={newApiAuthType}
                        onChange={(e) =>
                          setNewApiAuthType(e.target.value as ConnectorAuthType)
                        }
                      >
                        <option value="vault_api_key">API Key Header</option>
                        <option value="vault_oauth2">Bearer / OAuth2</option>
                        <option value="mcp_bearer">MCP Bearer</option>
                      </select>
                      <input
                        type="password"
                        className="hwf-input mono"
                        placeholder="API Key / Token"
                        value={newApiSecret}
                        onChange={(e) => setNewApiSecret(e.target.value)}
                      />
                    </div>
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      disabled={creatingApi}
                      onClick={() => void handleQuickCreateApi()}
                    >
                      <Plug size={11} />
                      {creatingApi ? 'Saving…' : 'Save & Bind API'}
                    </button>
                  </div>
                )}

                <div className="hwf-field-grid">
                  <label className="hwf-field">
                    <span className="hwf-field-label">Method</span>
                    <select
                      className="hwf-select mono"
                      value={fields.httpMethod}
                      onChange={(e) =>
                        updateField('httpMethod', e.target.value)
                      }
                    >
                      <option value="GET">GET</option>
                      <option value="POST">POST</option>
                      <option value="PUT">PUT</option>
                      <option value="PATCH">PATCH</option>
                      <option value="DELETE">DELETE</option>
                    </select>
                  </label>
                  <label className="hwf-field">
                    <span className="hwf-field-label">Path or URL</span>
                    <input
                      type="text"
                      className="hwf-input mono"
                      placeholder="/v1/endpoint or https://..."
                      value={fields.httpTarget}
                      onChange={(e) =>
                        updateField('httpTarget', e.target.value)
                      }
                    />
                  </label>
                </div>
              </div>
            )}

            {/* Common Step Controls: Title, Description, Condition, Approval Gate */}
            <div className="hwf-field-grid">
              <label className="hwf-field is-full">
                <span className="hwf-field-label">Step Title</span>
                <input
                  type="text"
                  dir="auto"
                  className="hwf-input"
                  value={fields.title}
                  onChange={(e) => updateField('title', e.target.value)}
                />
              </label>

              <label className="hwf-field is-full">
                <span className="hwf-field-label">Description / Intent</span>
                <textarea
                  rows={2}
                  dir="auto"
                  className="hwf-textarea"
                  value={fields.subtitle}
                  onChange={(e) => updateField('subtitle', e.target.value)}
                />
              </label>

              <label className="hwf-field is-full">
                <span className="hwf-field-label">
                  Condition Branch (optional)
                </span>
                <input
                  type="text"
                  className="hwf-input mono"
                  placeholder="e.g. sender == 'Majdi'"
                  value={fields.condition}
                  onChange={(e) => updateField('condition', e.target.value)}
                />
              </label>
            </div>

            <label
              className={`hwf-approval-toggle-row ${
                selectedNode.requiresHumanApproval ? 'is-enabled' : ''
              }`}
            >
              <span
                style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
              >
                <UserCheck size={13} />
                Require Approval Gate
              </span>
              <input
                type="checkbox"
                checked={Boolean(selectedNode.requiresHumanApproval)}
                disabled={applyingStep}
                onChange={(e) =>
                  void runPatch({
                    requiresHumanApproval: e.target.checked,
                  })
                }
              />
            </label>

            <div className="hwf-inspector-footer">
              {mode === 'blueprint' && onOpenFullConfigModal && (
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  style={{ padding: '4px 8px', fontSize: '0.7rem' }}
                  onClick={() => onOpenFullConfigModal(selectedNode.id)}
                >
                  <SlidersHorizontal size={11} />
                  Full API Modal
                </button>
              )}

              <button
                type="button"
                className="btn btn-sm btn-primary"
                style={{ marginLeft: 'auto' }}
                disabled={applyingStep || (!isFieldDirty && !showApiSection)}
                onClick={() => void handleSaveStepFields()}
              >
                <Save size={11} />
                {applyingStep ? 'Saving…' : 'Apply Step'}
              </button>
            </div>
          </div>
        ) : (
          <div className="hwf-inspector-card">
            <div style={{ fontSize: '0.78rem', color: '#5F5D56' }}>
              Select any step on the horizontal canvas to configure its
              connection, API, or parameters.
            </div>
          </div>
        )}
      </div>

      {/* Bottom Pinned Live Copilot Pill Bar (Arabic & English dir="auto") */}
      {onCopilotSubmit && (
        <div className="hwf-copilot-footer">
          {copilotLog.length > 0 && (
            <div
              className="hwf-copilot-log"
              role="log"
              aria-live="polite"
              aria-label="Copilot edit history"
            >
              {copilotLog.map((entry) => (
                <div
                  key={entry.id}
                  dir="auto"
                  className={`hwf-copilot-msg is-${entry.role}`}
                >
                  {entry.text}
                </div>
              ))}
            </div>
          )}

          <div className="hwf-copilot-chips">
            {COPILOT_SUGGESTION_CHIPS.map((chip) => (
              <button
                key={chip.label}
                type="button"
                className="hwf-copilot-chip"
                disabled={copilotBusy}
                onClick={() => void submitCopilotInstruction(chip.prompt)}
              >
                {chip.label}
              </button>
            ))}
          </div>

          <form
            className="hwf-copilot-composer"
            onSubmit={handleCopilotFormSubmit}
          >
            <Sparkles size={13} color="#5F5D56" style={{ flexShrink: 0 }} />
            <input
              type="text"
              dir="auto"
              className="hwf-copilot-input"
              aria-label="Ask Setup Copilot to edit workflow"
              placeholder="Edit flow in English or العربية… e.g. 'Add approval gate'"
              value={copilotInput}
              disabled={copilotBusy}
              onChange={(e) => setCopilotInput(e.target.value)}
            />
            <button
              type="submit"
              className="hwf-copilot-send-btn"
              aria-label="Send Copilot edit instruction"
              disabled={copilotBusy || copilotInput.trim().length < 2}
            >
              {copilotBusy ? (
                <span className="spinner" style={{ width: 12, height: 12 }} />
              ) : (
                <Send size={13} />
              )}
            </button>
          </form>
        </div>
      )}
    </aside>
  );
}
