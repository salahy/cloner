import { useMemo, useRef, useState } from 'react';
import type {
  AppCategory,
  EnterpriseConnector,
  ObservedStep,
  ProviderSettings,
  RecordingSession,
  StepActionType,
} from '@cloner/shared';
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  Cpu,
  Database,
  Edit3,
  Eye,
  FileSpreadsheet,
  Folder,
  Globe,
  Layers,
  Mail,
  MessageSquare,
  Mic,
  Monitor,
  Plug,
  Plus,
  RefreshCw,
  Rocket,
  Save,
  Settings,
  Smartphone,
  Sparkles,
  Trash2,
  Volume2,
  Webhook,
} from 'lucide-react';
import { api } from '../api/client';
import {
  HorizontalWorkflowCanvas,
  type CanvasInsertTemplateId,
  type CanvasNodeItem,
  type NodeCategoryKind,
  type NodeReadinessKind,
} from './HorizontalWorkflowCanvas';
import {
  WorkflowSetupCopilot,
  type NodeInspectorPatch,
} from './WorkflowSetupCopilot';
import '../styles/studio.css';

export interface UnderstandingViewProps {
  session: RecordingSession;
  connectors?: EnterpriseConnector[];
  privacyMode?: ProviderSettings['privacyMode'];
  onSessionUpdated: (session: RecordingSession) => void;
  onProceedToInterview: () => void;
  onBuildAgentDirect?: () => Promise<void> | void;
  onBackToCapture: () => void;
  onOpenConnectors?: () => void;
  onConnectorsChanged?: () => Promise<void> | void;
  onOpenSettings?: () => void;
  onToast: (message: string, isError?: boolean) => void;
}

const ACTION_TYPES: Array<{ value: StepActionType; label: string }> = [
  { value: 'open_app', label: 'Open App' },
  { value: 'navigate', label: 'Navigate' },
  { value: 'click', label: 'Click / Select' },
  { value: 'type', label: 'Type / Enter' },
  { value: 'read_data', label: 'Read / Verify Data' },
  { value: 'copy_paste', label: 'Copy / Transfer' },
  { value: 'decision', label: 'Decision / Branch' },
  { value: 'send_email', label: 'Send Email / Message' },
  { value: 'upload_download', label: 'Upload / Export File' },
  { value: 'api_call', label: 'API / System Call' },
  { value: 'other', label: 'Other Action' },
];

function formatShortTs(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function getCategoryIcon(category: AppCategory) {
  switch (category) {
    case 'email':
      return Mail;
    case 'spreadsheet':
      return FileSpreadsheet;
    case 'desktop_app':
      return Monitor;
    case 'mobile_app':
      return Smartphone;
    case 'browser':
      return Globe;
    case 'chat':
      return MessageSquare;
    case 'files':
      return Folder;
    case 'crm':
    case 'api':
      return Database;
    default:
      return Layers;
  }
}

function formatCategoryLabel(value: string): string {
  return value.replace(/_/g, ' ');
}

function formatAutomationStrategy(
  strategy: NonNullable<
    RecordingSession['analysis']
  >['detectedApps'][number]['automationStrategy']
): string {
  switch (strategy) {
    case 'outlook_com':
      return 'Outlook COM';
    case 'windows_uia':
      return 'Windows UIA';
    case 'excel_com_graph':
      return 'Excel COM/Graph';
    case 'playwright_web':
      return 'Playwright';
    case 'vision_rpa':
      return 'Vision RPA';
    case 'api_connector':
      return 'API Connector';
    case 'macos_ax':
      return 'macOS AX';
    default:
      return '';
  }
}

function readObservedMeta(
  step: ObservedStep,
  prefix: string
): string | undefined {
  const match = (step.inputValues ?? []).find((entry) =>
    entry.startsWith(prefix)
  );
  return match ? match.slice(prefix.length) : undefined;
}

function upsertObservedMeta(
  existing: string[] | undefined,
  updates: Record<string, string | undefined>
): string[] {
  const prefixes = Object.keys(updates);
  const kept = (existing ?? []).filter(
    (entry) => !prefixes.some((prefix) => entry.startsWith(prefix))
  );
  for (const [prefix, val] of Object.entries(updates)) {
    if (val !== undefined && val.trim().length > 0) {
      kept.push(`${prefix}${val.trim()}`);
    }
  }
  return kept;
}

function inferSenderFromText(text: string): string | undefined {
  const en = text.match(/\bfrom\s+([A-Za-z\u0600-\u06FF][\w\u0600-\u06FF.-]{1,30})/i);
  if (en?.[1]) return en[1];
  const poss = text.match(/([A-Za-z][\w.-]{1,24})'s\s+(?:email|mail)/i);
  if (poss?.[1]) return poss[1];
  const ar = text.match(/(?:ايميل|إيميل|رسالة)\s+([\u0600-\u06FF]{2,24})/);
  if (ar?.[1]) return ar[1];
  return undefined;
}

function inferFolderFromText(text: string): string | undefined {
  const en = text.match(/\b(?:to|into|under)\s+(?:the\s+)?([A-Za-z0-9\u0600-\u06FF_-]{2,32})\s+folder\b/i);
  if (en?.[1]) return en[1];
  const ar = text.match(/(?:فولدر|مجلد)\s+([A-Za-z0-9\u0600-\u06FF_-]{2,32})/);
  if (ar?.[1]) return ar[1];
  return undefined;
}

function looksLikeObservedOutlook(step: ObservedStep): boolean {
  if (step.actionType === 'send_email') return true;
  const text = `${step.appName} ${step.title} ${step.visualObservation} ${step.voiceIntent}`;
  return /outlook|email|e-mail|inbox|mailitem|ايميل|إيميل|أوتلوك|اوتلوك|بريد/i.test(
    text
  );
}

function getObservedCategory(
  step: ObservedStep,
  isOutlook: boolean
): NodeCategoryKind {
  if (step.actionType === 'api_call') return 'rest_api';
  if (isOutlook) return 'outlook';
  if (/excel|sheet|spreadsheet/i.test(step.appName)) return 'spreadsheet';
  if (/chrome|edge|browser|web|safari|firefox/i.test(step.appName)) {
    return 'browser';
  }
  if (/alert|notify|slack|teams/i.test(`${step.appName} ${step.title}`)) {
    return 'notify';
  }
  if (step.actionType === 'decision') return 'llm';
  return 'desktop';
}

function observedStepToCanvasNode(
  step: ObservedStep,
  idx: number,
  connectors: EnterpriseConnector[]
): CanvasNodeItem {
  const isApiStep = step.actionType === 'api_call';
  const isOutlook = looksLikeObservedOutlook(step);
  const strategyMeta = readObservedMeta(step, 'strategy:');
  const connectorId = readObservedMeta(step, 'connectorId:');
  const boundConnector = connectorId
    ? connectors.find((c) => c.id === connectorId || c.slug === connectorId)
    : undefined;
  const httpMethod =
    readObservedMeta(step, 'httpMethod:') || (isApiStep ? 'POST' : undefined);
  const httpTarget =
    readObservedMeta(step, 'httpTarget:') ||
    (isApiStep &&
    step.targetElement &&
    (/https?:\/\//i.test(step.targetElement) ||
      step.targetElement.startsWith('/'))
      ? step.targetElement
      : undefined);

  const isConfirmedOutlookCom = Boolean(
    strategyMeta === 'outlook_com' ||
      step.processName?.toLowerCase().includes('outlook_com')
  );
  const isConfirmedWindowsUia = Boolean(
    strategyMeta === 'windows_uia' ||
      step.processName?.toLowerCase().includes('windows_uia')
  );

  let readiness: NodeReadinessKind = 'ready';
  let readinessLabel = 'Connected / Ready';
  let strategyBadge: string | undefined;

  if (isApiStep) {
    if (boundConnector || httpTarget) {
      readiness = 'ready';
      readinessLabel = 'Connected / Ready';
      strategyBadge = 'REST API';
    } else {
      readiness = 'needs_api_url';
      readinessLabel = 'Needs API URL';
      strategyBadge = 'REST API';
    }
  } else if (isOutlook) {
    if (isConfirmedOutlookCom) {
      readiness = 'ready';
      readinessLabel = 'Connected / Ready';
      strategyBadge = 'Classic Outlook COM';
    } else if (boundConnector) {
      readiness = 'ready';
      readinessLabel = 'Connected / Ready';
      strategyBadge = 'Mail API';
    } else {
      readiness = 'needs_outlook';
      readinessLabel = 'Needs Outlook / API';
    }
  } else if (
    step.actionType === 'decision' ||
    /alert|notify/i.test(step.appName)
  ) {
    readiness = 'ready';
    readinessLabel = 'Connected / Ready';
  } else if (boundConnector) {
    readiness = 'ready';
    readinessLabel = 'Connected / Ready';
    strategyBadge = 'API Bound';
  } else if (isConfirmedWindowsUia) {
    readiness = 'ready';
    readinessLabel = 'Connected / Ready';
    strategyBadge = 'Windows UIA';
  } else {
    readiness = 'api_available';
    readinessLabel = 'API available?';
  }

  const combinedText = `${step.title} ${step.voiceIntent} ${step.visualObservation}`;
  const senderQuery =
    readObservedMeta(step, 'sender:') ??
    (isOutlook ? inferSenderFromText(combinedText) : undefined);
  const targetFolder =
    readObservedMeta(step, 'folder:') ??
    (isOutlook ? inferFolderFromText(combinedText) : undefined);
  const moveAll = readObservedMeta(step, 'scope:') === 'all';
  const condition = readObservedMeta(step, 'condition:');
  const requiresHumanApproval =
    readObservedMeta(step, 'approval:') === 'required';

  const hasMeaningfulVoice =
    Boolean(step.voiceIntent) &&
    step.voiceIntent !== 'Explained by operator.';

  return {
    id: step.id,
    order: step.index || idx + 1,
    title: step.title,
    subtitle: hasMeaningfulVoice ? step.voiceIntent : step.visualObservation,
    appOrCapabilityLabel: step.appName,
    category: getObservedCategory(step, isOutlook),
    readiness,
    readinessLabel,
    strategyBadge,
    connectorId: boundConnector?.id ?? connectorId,
    connectorName: boundConnector?.name,
    connectorStatus: boundConnector?.status,
    isApiStep,
    isOutlookStep: isOutlook,
    requiresHumanApproval,
    condition,
    timestampMs: step.timestampMs,
    senderQuery,
    targetFolder,
    moveAll,
    httpMethod,
    httpTarget,
    appName: step.appName,
    windowTitle: step.windowTitle,
    targetElement: step.targetElement,
    hotkey: step.keyboardShortcut,
  };
}

function createObservedStepFromTemplate(
  templateId: CanvasInsertTemplateId,
  index: number,
  timestampMs: number
): ObservedStep {
  const id = `step_${templateId}_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
  switch (templateId) {
    case 'rest_api':
      return {
        id,
        index,
        timestampMs,
        title: 'Call REST API',
        appName: 'REST API',
        actionType: 'api_call',
        visualObservation: 'Execute direct REST API request.',
        voiceIntent: 'Replace manual steps with a direct API call.',
        inputValues: ['httpMethod:POST'],
        confidence: 1,
      };
    case 'outlook_action':
      return {
        id,
        index,
        timestampMs,
        title: 'Process Outlook Email',
        appName: 'Microsoft Outlook',
        actionType: 'click',
        visualObservation: 'Locate matching email in Outlook Inbox.',
        voiceIntent: 'Handle matching Outlook email and file it.',
        inputValues: ['folder:Payments'],
        confidence: 1,
      };
    case 'desktop_ui':
      return {
        id,
        index,
        timestampMs,
        title: 'Desktop UI Action',
        appName: 'Desktop Application',
        actionType: 'click',
        visualObservation: 'Click or type in desktop window control.',
        voiceIntent: 'Automate desktop interface action via Windows UIA.',
        confidence: 1,
      };
    case 'condition_branch':
      return {
        id,
        index,
        timestampMs,
        title: 'Evaluate Condition Branch',
        appName: 'Workflow Rule',
        actionType: 'decision',
        visualObservation: 'Check business rule before continuing.',
        voiceIntent: 'Branch workflow when condition is met.',
        inputValues: ["condition:status == 'approved'"],
        confidence: 1,
      };
    case 'approval_gate':
      return {
        id,
        index,
        timestampMs,
        title: 'Human Approval Gate',
        appName: 'Echoform Approvals',
        actionType: 'decision',
        visualObservation: 'Pause workflow for operator approval.',
        voiceIntent: 'Require Maker-Checker sign-off before proceeding.',
        inputValues: ['approval:required'],
        confidence: 1,
      };
    case 'notify_alert':
      return {
        id,
        index,
        timestampMs,
        title: 'Send Notification / Alert',
        appName: 'Echoform Alerts',
        actionType: 'other',
        visualObservation: 'Deliver run summary notification.',
        voiceIntent: 'Alert operator when this step completes.',
        confidence: 1,
      };
  }
}

export function UnderstandingView({
  session,
  connectors = [],
  privacyMode,
  onSessionUpdated,
  onProceedToInterview,
  onBuildAgentDirect,
  onBackToCapture,
  onOpenConnectors,
  onConnectorsChanged,
  onOpenSettings,
  onToast,
}: UnderstandingViewProps) {
  const analysis = session.analysis;

  const videoAsset = useMemo(
    () =>
      session.media.find(
        (m) => m.kind === 'screen_video' || m.kind === 'combined_recording'
      ) ?? null,
    [session.media]
  );

  const voiceAsset = useMemo(
    () => session.media.find((m) => m.kind === 'voice_audio') ?? null,
    [session.media]
  );

  const keyframes = useMemo(
    () =>
      session.media
        .filter((m) => m.kind === 'keyframe')
        .sort((a, b) => (a.timestampMs ?? 0) - (b.timestampMs ?? 0)),
    [session.media]
  );

  const maxTimelineMs = useMemo(() => {
    const candidates = [
      session.durationMs,
      ...keyframes.map((k) => k.timestampMs ?? 0),
      ...session.transcript.map((t) => t.endMs),
      ...(analysis?.steps.map((s) => s.timestampMs) ?? []),
    ];
    return Math.max(1000, ...candidates);
  }, [analysis?.steps, keyframes, session.durationMs, session.transcript]);

  const [preferredMediaViewMode, setPreferredMediaViewMode] = useState<
    'video' | 'keyframes'
  >(videoAsset ? 'video' : 'keyframes');
  const [currentTimeMs, setCurrentTimeMs] = useState<number>(0);

  const mediaViewMode: 'video' | 'keyframes' = !videoAsset
    ? 'keyframes'
    : keyframes.length === 0
    ? 'video'
    : preferredMediaViewMode;

  // Version-keyed draft state so external session/analysis changes reset edits cleanly
  const analysisVersionKey = `${session.id}:${analysis?.updatedAt ?? 'none'}`;
  const [draftState, setDraftState] = useState<{
    key: string;
    steps: ObservedStep[];
    editingStepId: string | null;
    isDirty: boolean;
  } | null>(null);

  const activeDraft =
    draftState && draftState.key === analysisVersionKey ? draftState : null;
  const editableSteps = useMemo(
    () => activeDraft?.steps ?? analysis?.steps ?? [],
    [activeDraft?.steps, analysis?.steps]
  );
  const editingStepId = activeDraft?.editingStepId ?? null;
  const isDirty = activeDraft?.isDirty ?? false;

  const [isSaving, setIsSaving] = useState(false);
  const [isReanalyzing, setIsReanalyzing] = useState(false);
  const [isBuildingDirect, setIsBuildingDirect] = useState(false);
  const [selectedCanvasStepId, setSelectedCanvasStepId] = useState<
    string | undefined
  >(undefined);
  const [canvasFocusTick, setCanvasFocusTick] = useState(0);

  const canvasNodes = useMemo(
    () =>
      editableSteps.map((step, idx) =>
        observedStepToCanvasNode(step, idx, connectors)
      ),
    [connectors, editableSteps]
  );

  const effectiveSelectedCanvasId = useMemo(() => {
    if (
      selectedCanvasStepId &&
      editableSteps.some((s) => s.id === selectedCanvasStepId)
    ) {
      return selectedCanvasStepId;
    }
    const firstAttention = canvasNodes.find(
      (n) =>
        n.readiness === 'needs_outlook' ||
        n.readiness === 'needs_api_url' ||
        n.readiness === 'api_available'
    );
    return firstAttention?.id ?? editableSteps[0]?.id;
  }, [canvasNodes, editableSteps, selectedCanvasStepId]);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);

  const setEditingStepId = (stepId: string | null) => {
    setDraftState({
      key: analysisVersionKey,
      steps: editableSteps,
      editingStepId: stepId,
      isDirty,
    });
  };

  // Determine active keyframe index closest to currentTimeMs
  const activeKeyframeIndex = useMemo(() => {
    if (keyframes.length === 0) return -1;
    let bestIdx = 0;
    let bestDiff = Math.abs((keyframes[0].timestampMs ?? 0) - currentTimeMs);
    for (let i = 1; i < keyframes.length; i += 1) {
      const diff = Math.abs((keyframes[i].timestampMs ?? 0) - currentTimeMs);
      if (diff < bestDiff) {
        bestDiff = diff;
        bestIdx = i;
      }
    }
    return bestIdx;
  }, [currentTimeMs, keyframes]);

  const activeKeyframe =
    activeKeyframeIndex >= 0 ? keyframes[activeKeyframeIndex] : null;

  // Determine nearest observed step to currentTimeMs
  const activeStepId = useMemo(() => {
    if (editableSteps.length === 0) return null;
    let best = editableSteps[0];
    let bestDiff = Math.abs(best.timestampMs - currentTimeMs);
    for (let i = 1; i < editableSteps.length; i += 1) {
      const diff = Math.abs(editableSteps[i].timestampMs - currentTimeMs);
      if (diff < bestDiff) {
        bestDiff = diff;
        best = editableSteps[i];
      }
    }
    return best.id;
  }, [currentTimeMs, editableSteps]);

  const seekToMs = (ms: number) => {
    const clamped = Math.max(0, Math.min(maxTimelineMs, ms));
    setCurrentTimeMs(clamped);
    const sec = clamped / 1000;
    if (videoRef.current && Number.isFinite(sec)) {
      try {
        videoRef.current.currentTime = sec;
      } catch {
        // Ignore seek errors before metadata loads
      }
    }
    if (audioRef.current && Number.isFinite(sec)) {
      try {
        audioRef.current.currentTime = sec;
      } catch {
        // Ignore seek errors
      }
    }
  };

  // Re-run Stage 2 Multimodal Analysis
  const handleReanalyze = async () => {
    if (isReanalyzing) return;
    setIsReanalyzing(true);
    try {
      const { session: refreshed } = await api.analyzeSession(session.id);
      onSessionUpdated(refreshed);
      setDraftState(null);
      onToast('Re-analyzed recording frames and spoken explanation.');
    } catch (err) {
      onToast(
        err instanceof Error ? err.message : 'Failed to re-analyze session.',
        true
      );
    } finally {
      setIsReanalyzing(false);
    }
  };

  // Step Editing Helpers
  const updateStepField = <K extends keyof ObservedStep>(
    stepId: string,
    field: K,
    value: ObservedStep[K]
  ) => {
    const nextSteps = editableSteps.map((step) =>
      step.id === stepId ? { ...step, [field]: value } : step
    );
    setDraftState({
      key: analysisVersionKey,
      steps: nextSteps,
      editingStepId,
      isDirty: true,
    });
  };

  const handleAddStep = () => {
    const nextIndex = editableSteps.length + 1;
    const lastTs =
      editableSteps.length > 0
        ? editableSteps[editableSteps.length - 1].timestampMs + 5000
        : currentTimeMs;
    const newStep: ObservedStep = {
      id: `step-custom-${Date.now()}`,
      index: nextIndex,
      timestampMs: lastTs,
      title: `Step ${nextIndex}: New Workflow Action`,
      appName: analysis?.detectedApps[0]?.name ?? 'Desktop Application',
      actionType: 'other',
      visualObservation: 'Describe what happens on screen during this step.',
      voiceIntent: 'Explain the business rule or purpose behind this step.',
      confidence: 1,
    };
    setDraftState({
      key: analysisVersionKey,
      steps: [...editableSteps, newStep],
      editingStepId: newStep.id,
      isDirty: true,
    });
  };

  const handleDeleteStep = (stepId: string) => {
    const nextSteps = editableSteps
      .filter((s) => s.id !== stepId)
      .map((s, idx) => ({ ...s, index: idx + 1 }));
    setDraftState({
      key: analysisVersionKey,
      steps: nextSteps,
      editingStepId: editingStepId === stepId ? null : editingStepId,
      isDirty: true,
    });
  };

  const handleMoveStep = (index: number, direction: -1 | 1) => {
    const targetIdx = index + direction;
    if (targetIdx < 0 || targetIdx >= editableSteps.length) return;
    const copy = [...editableSteps];
    const [item] = copy.splice(index, 1);
    copy.splice(targetIdx, 0, item);
    setDraftState({
      key: analysisVersionKey,
      steps: copy.map((s, idx) => ({ ...s, index: idx + 1 })),
      editingStepId,
      isDirty: true,
    });
  };

  const handleSaveSteps = async (): Promise<boolean> => {
    if (!analysis || isSaving) return true;
    setIsSaving(true);
    try {
      const normalized = editableSteps.map((s, idx) => ({
        ...s,
        index: idx + 1,
      }));
      const updatedAnalysis = await api.updateAnalysisSteps(session.id, {
        steps: normalized,
      });
      onSessionUpdated({
        ...session,
        analysis: updatedAnalysis,
      });
      setDraftState(null);
      onToast('Saved observed workflow step edits.');
      return true;
    } catch (err) {
      onToast(
        err instanceof Error ? err.message : 'Could not save step edits.',
        true
      );
      return false;
    } finally {
      setIsSaving(false);
    }
  };

  const persistStepsImmediate = async (
    nextSteps: ObservedStep[],
    toastMsg: string
  ) => {
    const normalized = nextSteps.map((s, idx) => ({ ...s, index: idx + 1 }));
    setDraftState({
      key: analysisVersionKey,
      steps: normalized,
      editingStepId,
      isDirty: true,
    });
    if (!analysis) return;
    setIsSaving(true);
    try {
      const updatedAnalysis = await api.updateAnalysisSteps(session.id, {
        steps: normalized,
      });
      onSessionUpdated({
        ...session,
        analysis: updatedAnalysis,
      });
      setDraftState(null);
      onToast(toastMsg);
    } catch (err) {
      onToast(
        err instanceof Error ? err.message : 'Could not persist step change.',
        true
      );
    } finally {
      setIsSaving(false);
    }
  };

  const handleCanvasSelectNode = (nodeId: string, shouldScroll = false) => {
    setSelectedCanvasStepId(nodeId);
    if (shouldScroll) {
      setCanvasFocusTick((t) => t + 1);
    }
    const found = editableSteps.find((s) => s.id === nodeId);
    if (found) {
      seekToMs(found.timestampMs);
    }
  };

  const handleCanvasInsertStep = (
    insertIndex: number,
    templateId: CanvasInsertTemplateId
  ) => {
    const bounded = Math.max(0, Math.min(editableSteps.length, insertIndex));
    const prevTs =
      bounded > 0 ? editableSteps[bounded - 1].timestampMs + 2000 : currentTimeMs;
    const newStep = createObservedStepFromTemplate(
      templateId,
      bounded + 1,
      prevTs
    );
    const copy = [...editableSteps];
    copy.splice(bounded, 0, newStep);
    setSelectedCanvasStepId(newStep.id);
    setCanvasFocusTick((t) => t + 1);
    void persistStepsImmediate(
      copy,
      `Inserted "${newStep.title}" at step ${bounded + 1}.`
    );
  };

  const handleCanvasReorderStep = (fromIndex: number, toIndex: number) => {
    if (
      fromIndex === toIndex ||
      fromIndex < 0 ||
      toIndex < 0 ||
      fromIndex >= editableSteps.length ||
      toIndex >= editableSteps.length
    ) {
      return;
    }
    const copy = [...editableSteps];
    const [moved] = copy.splice(fromIndex, 1);
    copy.splice(toIndex, 0, moved);
    void persistStepsImmediate(
      copy,
      `Moved "${moved.title}" to step ${toIndex + 1}.`
    );
  };

  const handleCanvasDeleteStep = (stepId: string) => {
    if (editableSteps.length <= 1) {
      onToast('At least 1 step is required in the workflow.', true);
      return;
    }
    const target = editableSteps.find((s) => s.id === stepId);
    if (!target) return;
    const remaining = editableSteps.filter((s) => s.id !== stepId);
    setSelectedCanvasStepId(remaining[0]?.id);
    void persistStepsImmediate(remaining, `Removed step "${target.title}".`);
  };

  const handleCanvasApplyPatch = async (
    stepId: string,
    patch: NodeInspectorPatch
  ) => {
    const target = editableSteps.find((s) => s.id === stepId);
    if (!target) return;

    let nextActionType: StepActionType = target.actionType;
    let nextAppName = patch.appName ?? target.appName;
    let nextProcessName = target.processName;
    let nextTargetElement =
      patch.targetElement !== undefined
        ? patch.targetElement
        : target.targetElement;
    const metaUpdates: Record<string, string | undefined> = {};
    let toastMsg = `Updated "${patch.title ?? target.title}".`;

    if (patch.mode === 'outlook_com') {
      nextActionType =
        target.actionType === 'api_call' ? 'click' : target.actionType;
      nextAppName = 'Microsoft Outlook';
      nextProcessName = 'OUTLOOK.EXE · outlook_com';
      metaUpdates['strategy:'] = 'outlook_com';
      metaUpdates['connectorId:'] = undefined;
      metaUpdates['httpTarget:'] = undefined;
      metaUpdates['httpMethod:'] = undefined;
      if (patch.senderQuery !== undefined) {
        metaUpdates['sender:'] = patch.senderQuery || undefined;
      }
      if (patch.targetFolder !== undefined) {
        metaUpdates['folder:'] = patch.targetFolder || undefined;
        if (patch.targetFolder) {
          nextTargetElement = `Folder: ${patch.targetFolder}`;
        }
      }
      if (patch.moveAll !== undefined) {
        metaUpdates['scope:'] = patch.moveAll ? 'all' : 'latest';
      }
      toastMsg = `Bound "${target.title}" to Classic Outlook Desktop (COM).`;
    } else if (patch.mode === 'windows_uia') {
      nextActionType =
        target.actionType === 'api_call' ? 'click' : target.actionType;
      nextProcessName = 'Windows UIA · windows_uia';
      metaUpdates['strategy:'] = 'windows_uia';
      metaUpdates['connectorId:'] = undefined;
      metaUpdates['httpTarget:'] = undefined;
      metaUpdates['httpMethod:'] = undefined;
      toastMsg = `Configured "${target.title}" for Desktop Screen (Windows UIA).`;
    } else if (patch.mode === 'rest_api') {
      nextActionType = 'api_call';
      nextProcessName = patch.boundConnector
        ? `API: ${patch.boundConnector.name}`
        : 'REST API';
      metaUpdates['strategy:'] = 'api_connector';
      metaUpdates['connectorId:'] = patch.connectorId || undefined;
      metaUpdates['httpMethod:'] = (patch.httpMethod || 'POST').toUpperCase();
      metaUpdates['httpTarget:'] = patch.httpTarget || undefined;
      if (patch.httpTarget) {
        nextTargetElement = patch.httpTarget;
      }
      toastMsg = patch.boundConnector
        ? `Bound "${target.title}" to API "${patch.boundConnector.name}".`
        : `Updated REST API settings for "${target.title}".`;
    } else {
      if (patch.senderQuery !== undefined) {
        metaUpdates['sender:'] = patch.senderQuery || undefined;
      }
      if (patch.targetFolder !== undefined) {
        metaUpdates['folder:'] = patch.targetFolder || undefined;
      }
      if (patch.moveAll !== undefined) {
        metaUpdates['scope:'] = patch.moveAll ? 'all' : 'latest';
      }
    }

    if (patch.condition !== undefined) {
      metaUpdates['condition:'] = patch.condition || undefined;
    }
    if (patch.requiresHumanApproval !== undefined) {
      metaUpdates['approval:'] = patch.requiresHumanApproval
        ? 'required'
        : undefined;
    }

    const updatedStep: ObservedStep = {
      ...target,
      title: patch.title !== undefined ? patch.title : target.title,
      voiceIntent:
        patch.subtitle !== undefined ? patch.subtitle : target.voiceIntent,
      appName: nextAppName,
      actionType: nextActionType,
      processName: nextProcessName,
      windowTitle:
        patch.windowTitle !== undefined ? patch.windowTitle : target.windowTitle,
      targetElement: nextTargetElement,
      keyboardShortcut:
        patch.hotkey !== undefined ? patch.hotkey : target.keyboardShortcut,
      inputValues: upsertObservedMeta(target.inputValues, metaUpdates),
    };

    const nextSteps = editableSteps.map((s) =>
      s.id === stepId ? updatedStep : s
    );
    await persistStepsImmediate(nextSteps, toastMsg);
  };

  const handleCopilotEditSession = async (instruction: string) => {
    const res = await api.copilotEditSession(session.id, instruction);
    onSessionUpdated(res.session);
    setDraftState(null);
    if (res.changedStepId) {
      setSelectedCanvasStepId(res.changedStepId);
      setCanvasFocusTick((t) => t + 1);
    }
    onToast(res.summary);
    return {
      summary: res.summary,
      changedStepId: res.changedStepId,
    };
  };

  const handleProceedClick = async () => {
    if (isDirty) {
      const saved = await handleSaveSteps();
      if (!saved) return;
    }
    onProceedToInterview();
  };

  const handleBuildDirectClick = async () => {
    if (isBuildingDirect || isSaving) return;
    if (isDirty) {
      const saved = await handleSaveSteps();
      if (!saved) return;
    }
    if (!onBuildAgentDirect) {
      onProceedToInterview();
      return;
    }
    setIsBuildingDirect(true);
    try {
      await onBuildAgentDirect();
    } finally {
      setIsBuildingDirect(false);
    }
  };

  // Fallback if user navigated here before analysis ran
  if (!analysis) {
    return (
      <div className="panel">
        <div className="empty-state">
          <Sparkles size={28} color="var(--ink-muted)" />
          <h3>This session has not been analyzed yet</h3>
          <p style={{ maxWidth: 460, fontSize: '0.86rem' }}>
            Run multimodal understanding to extract observed steps, cross-app
            transitions, variables, and workflow ambiguities from your screen
            frames and voice narration.
          </p>
          <div style={{ display: 'flex', gap: 10, marginTop: 8 }}>
            <button
              id="btn-back-to-capture"
              type="button"
              className="btn"
              onClick={onBackToCapture}
            >
              <ArrowLeft size={14} />
              Back to Capture
            </button>
            <button
              id="btn-run-initial-analysis"
              type="button"
              className="btn btn-primary"
              disabled={isReanalyzing}
              onClick={() => void handleReanalyze()}
            >
              {isReanalyzing ? (
                <>
                  <span className="spinner" />
                  Analyzing...
                </>
              ) : (
                <>
                  <Sparkles size={14} />
                  Understand Recording &amp; Voice
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    );
  }

  const unresolvedAmbiguities = analysis.ambiguities.filter((a) => !a.resolved);
  const hasRecordedMedia = Boolean(
    videoAsset || keyframes.length > 0 || voiceAsset
  );

  return (
    <div className="understanding-stage">
      {/* Top Hero Card: Goal Summary + 1-Click Build & Open Runner CTA */}
      <section className="panel understanding-top-banner">
        <div className="panel-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span className="tag tag-ready">Workflow Blueprint</span>
            <span className="tag tag-slate">{analysis.detectedPlatform}</span>
            <span className="tag mono">
              <Clock size={11} />~{analysis.estimatedTimeSavedMinutes} min saved / run
            </span>
            <span className="tag mono">
              <Cpu size={11} />
              {analysis.providerUsed}
            </span>
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button
              id="btn-back-to-capture"
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={onBackToCapture}
            >
              <ArrowLeft size={13} />
              Step 1
            </button>
            <button
              id="btn-reanalyze-session"
              type="button"
              className="btn btn-sm"
              disabled={isReanalyzing || isBuildingDirect}
              onClick={() => void handleReanalyze()}
            >
              <RefreshCw
                size={13}
                className={isReanalyzing ? 'spinner' : ''}
              />
              {isReanalyzing ? 'Re-analyzing...' : 'Re-analyze'}
            </button>
          </div>
        </div>

        <div className="panel-body understanding-hero-body">
          <div className="understanding-hero-copy">
            <h1 className="blueprint-goal-title">{analysis.goalStatement}</h1>
            <p className="blueprint-summary-copy">{analysis.summary}</p>
          </div>

          <div className="understanding-hero-actions">
            {onBuildAgentDirect && (
              <button
                id="btn-build-agent-direct"
                type="button"
                className="btn btn-ready btn-lg"
                disabled={isSaving || isBuildingDirect}
                onClick={() => void handleBuildDirectClick()}
              >
                {isBuildingDirect ? (
                  <>
                    <span className="spinner" aria-hidden="true" />
                    <span>Building Automation…</span>
                  </>
                ) : (
                  <>
                    <Rocket size={16} />
                    <span>Build &amp; Open Runner</span>
                    <ArrowRight size={16} />
                  </>
                )}
              </button>
            )}
            <button
              id="btn-refine-with-questions"
              type="button"
              className={onBuildAgentDirect ? 'btn' : 'btn btn-primary btn-lg'}
              disabled={isSaving || isBuildingDirect}
              onClick={() => void handleProceedClick()}
            >
              <Sparkles size={14} />
              <span>Refine with AI Questions</span>
            </button>
          </div>
        </div>
      </section>

      {/* Prominent Full-Width Interactive Horizontal Workflow Studio right at the top of Step 2 */}
      <section
        id="visual-workflow-map-section"
        className="panel wf-map-featured"
        aria-label="Visual workflow map"
      >
        <div className="panel-header">
          <div>
            <div className="panel-title">Interactive Workflow Studio</div>
            <div className="panel-subtitle">
              Review observed steps visually, bind Outlook COM or REST APIs in 1
              click, insert steps on any wire, or edit with Setup Copilot
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <span className="tag mono">{editableSteps.length} steps</span>
            {onOpenConnectors && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={onOpenConnectors}
              >
                <Plug size={12} />
                API Connectors ({connectors.length})
              </button>
            )}
          </div>
        </div>
        <div className="panel-body" style={{ padding: 14 }}>
          <div className="hwf-studio">
            <WorkflowSetupCopilot
              mode="observed"
              nodes={canvasNodes}
              selectedNodeId={effectiveSelectedCanvasId}
              connectors={connectors}
              session={session}
              onFocusNode={(nodeId) => handleCanvasSelectNode(nodeId, true)}
              onApplyNodePatch={handleCanvasApplyPatch}
              onReorderStep={handleCanvasReorderStep}
              onDeleteStep={handleCanvasDeleteStep}
              onCopilotSubmit={handleCopilotEditSession}
              onConnectorsChanged={onConnectorsChanged}
              onToast={onToast}
            />

            <HorizontalWorkflowCanvas
              mode="observed"
              nodes={canvasNodes}
              triggerTitle="Workflow Trigger"
              triggerSubtitle={
                analysis.detectedPlatform === 'desktop'
                  ? 'Desktop Recording & Voice'
                  : `${analysis.detectedPlatform} Workflow`
              }
              completeTitle="Build & Run Live"
              completeSubtitle="Promote to Step 3 Runner"
              selectedNodeId={effectiveSelectedCanvasId}
              focusRequestTick={canvasFocusTick}
              nodeIdPrefix="wf-step-node-"
              actionBtnIdPrefix="btn-wf-configure-"
              onSelectNode={(nodeId) => handleCanvasSelectNode(nodeId, false)}
              onConfigureNode={(nodeId) => handleCanvasSelectNode(nodeId, true)}
              onInsertStep={handleCanvasInsertStep}
              onReorderStep={handleCanvasReorderStep}
            />
          </div>
        </div>
      </section>

      <div
        className={`understanding-view ${
          hasRecordedMedia ? '' : 'is-single-col'
        }`}
      >
        {/* Left Column: Synced Media & Transcript Review (shown when recording media exists) */}
        {hasRecordedMedia && (
          <div className="understanding-media-col">
            <section className="media-stage-box" aria-label="Recorded visual review">
              <div className="media-stage-header">
                <span
                  className="mono"
                  style={{ fontSize: '0.72rem', color: 'var(--ink-on-dark-muted)' }}
                >
                  SYNCED REVIEW · {formatShortTs(currentTimeMs)} /{' '}
                  {formatShortTs(maxTimelineMs)}
                </span>

                {videoAsset && keyframes.length > 0 && (
                  <div className="media-stage-tabs">
                    <button
                      type="button"
                      className={`media-stage-tab ${
                        mediaViewMode === 'video' ? 'is-active' : ''
                      }`}
                      onClick={() => setPreferredMediaViewMode('video')}
                    >
                      Video
                    </button>
                    <button
                      type="button"
                      className={`media-stage-tab ${
                        mediaViewMode === 'keyframes' ? 'is-active' : ''
                      }`}
                      onClick={() => setPreferredMediaViewMode('keyframes')}
                    >
                      Keyframes ({keyframes.length})
                    </button>
                  </div>
                )}
              </div>

              <div className="media-visual-frame">
                {mediaViewMode === 'video' && videoAsset ? (
                  <video
                    ref={videoRef}
                    src={videoAsset.url}
                    controls
                    onTimeUpdate={(e) => {
                      const ms = Math.round(e.currentTarget.currentTime * 1000);
                      setCurrentTimeMs(ms);
                    }}
                  />
                ) : activeKeyframe ? (
                  <img
                    src={activeKeyframe.url}
                    alt={activeKeyframe.label || 'Captured keyframe'}
                  />
                ) : (
                  <div
                    style={{
                      padding: 24,
                      textAlign: 'center',
                      color: 'var(--ink-on-dark-muted)',
                      fontSize: '0.82rem',
                    }}
                  >
                    No visual frames uploaded for this session. Showing voice
                    narration analysis.
                  </div>
                )}
              </div>

              {mediaViewMode === 'keyframes' && activeKeyframe && (
                <div className="media-frame-caption">
                  <div style={{ minWidth: 0 }}>
                    <div
                      style={{
                        fontWeight: 600,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {activeKeyframe.label || `Keyframe ${activeKeyframeIndex + 1}`}
                    </div>
                    <div
                      className="mono"
                      style={{ fontSize: '0.67rem', color: 'var(--ink-on-dark-muted)' }}
                    >
                      Frame {activeKeyframeIndex + 1} of {keyframes.length} ·{' '}
                      {formatShortTs(activeKeyframe.timestampMs ?? 0)}
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button
                      type="button"
                      className="deck-ctrl-btn"
                      disabled={activeKeyframeIndex <= 0}
                      onClick={() => {
                        const prev = keyframes[activeKeyframeIndex - 1];
                        if (prev) seekToMs(prev.timestampMs ?? 0);
                      }}
                      aria-label="Previous keyframe"
                    >
                      <ChevronLeft size={14} />
                    </button>
                    <button
                      type="button"
                      className="deck-ctrl-btn"
                      disabled={activeKeyframeIndex >= keyframes.length - 1}
                      onClick={() => {
                        const next = keyframes[activeKeyframeIndex + 1];
                        if (next) seekToMs(next.timestampMs ?? 0);
                      }}
                      aria-label="Next keyframe"
                    >
                      <ChevronRight size={14} />
                    </button>
                  </div>
                </div>
              )}

              {/* Scrubber + Mini Thumbnail Strip */}
              <div className="media-scrubber-bar">
                <div className="media-scrubber-row">
                  <span
                    className="mono"
                    style={{ fontSize: '0.68rem', color: 'var(--ink-on-dark-muted)' }}
                  >
                    {formatShortTs(currentTimeMs)}
                  </span>
                  <input
                    id="understanding-timeline-scrubber"
                    type="range"
                    min={0}
                    max={maxTimelineMs}
                    step={250}
                    value={currentTimeMs}
                    onChange={(e) => seekToMs(Number(e.target.value))}
                    className="media-range"
                    aria-label="Workflow timeline playhead"
                  />
                  <span
                    className="mono"
                    style={{ fontSize: '0.68rem', color: 'var(--ink-on-dark-muted)' }}
                  >
                    {formatShortTs(maxTimelineMs)}
                  </span>
                </div>

                {keyframes.length > 0 && (
                  <div className="media-mini-strip">
                    {keyframes.map((kf, idx) => (
                      <button
                        key={kf.id}
                        type="button"
                        className={`media-mini-thumb ${
                          idx === activeKeyframeIndex ? 'is-active' : ''
                        }`}
                        onClick={() => {
                          setPreferredMediaViewMode('keyframes');
                          seekToMs(kf.timestampMs ?? 0);
                        }}
                        title={`${formatShortTs(kf.timestampMs ?? 0)} — ${
                          kf.label || 'Frame'
                        }`}
                      >
                        <img src={kf.url} alt={kf.label || `Frame ${idx + 1}`} />
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </section>

            {/* Dedicated Voice Audio Track Player (when recorded/uploaded) */}
            {voiceAsset && (
              <div
                className="voice-player-bar"
                title="Isolated microphone track used for OpenAI Whisper / Gemini transcription"
              >
                <Volume2 size={16} color="var(--ink-secondary)" />
                <span
                  className="mono"
                  style={{ fontSize: '0.68rem', color: 'var(--ink-muted)', flexShrink: 0 }}
                >
                  Voice Track
                </span>
                <audio
                  ref={audioRef}
                  src={voiceAsset.url}
                  controls
                  onTimeUpdate={(e) => {
                    const ms = Math.round(e.currentTarget.currentTime * 1000);
                    setCurrentTimeMs(ms);
                  }}
                />
              </div>
            )}

            {/* Synchronized Clickable Voice Transcript */}
            <section className="panel" aria-label="Synchronized voice transcript">
              <div className="panel-header">
                <div>
                  <div className="panel-title">Spoken Explanation Timeline</div>
                  <div className="panel-subtitle">
                    Click any quote to jump video, keyframe, and observed step
                  </div>
                </div>
                <span className="tag mono">{session.transcript.length}</span>
              </div>

              {session.transcript.length === 0 ? (
                <>
                  {(voiceAsset || videoAsset) &&
                    privacyMode &&
                    privacyMode !== 'standard_cloud' && (
                      <div className="voice-privacy-hint" role="status">
                        <div>
                          <strong>
                            Voice audio was captured, but cloud transcription is paused.
                          </strong>{' '}
                          Privacy Mode is currently{' '}
                          <code className="mono">{privacyMode}</code>, which blocks
                          raw audio from being sent to OpenAI Whisper / Gemini.
                          Switch to <strong>Standard Cloud</strong> in Settings and
                          click <strong>Re-analyze</strong> to transcribe Arabic or
                          English speech.
                        </div>
                        {onOpenSettings && (
                          <div>
                            <button
                              type="button"
                              className="btn btn-sm"
                              onClick={onOpenSettings}
                            >
                              <Settings size={12} />
                              Open AI &amp; Privacy Settings
                            </button>
                          </div>
                        )}
                      </div>
                    )}
                  <div
                    style={{
                      padding: '18px 20px',
                      fontSize: '0.8rem',
                      color: 'var(--ink-muted)',
                    }}
                  >
                    No spoken transcript segments recorded for this session.
                  </div>
                </>
              ) : (
                <div className="synced-transcript-list">
                  {session.transcript.map((seg) => {
                    const isActive =
                      currentTimeMs >= seg.startMs - 500 &&
                      currentTimeMs <= seg.endMs + 1500;
                    return (
                      <button
                        key={seg.id}
                        type="button"
                        className={`synced-transcript-row ${
                          isActive ? 'is-active' : ''
                        }`}
                        onClick={() => seekToMs(seg.startMs)}
                      >
                        <span className="narration-ts">
                          {formatShortTs(seg.startMs)}
                        </span>
                        <span style={{ color: 'var(--ink-primary)' }}>
                          {seg.text}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </section>
          </div>
        )}

        {/* Right Column (or full width when no recording media): Structured Workflow Blueprint Details */}
        <div className="understanding-blueprint-col">

        {/* Detected Multi-Platform Apps Strip */}
        <section className="panel">
          <div className="panel-header">
            <div>
              <div className="panel-title">Detected Multi-Platform Apps & APIs</div>
              <div className="panel-subtitle">
                Apps observed in your recording — connect a REST / Graph / MCP API
                wherever available, or automate via Windows UIA
              </div>
            </div>
            <span className="tag mono">
              {analysis.detectedApps.length} apps
            </span>
          </div>
          <div className="panel-body">
            {analysis.detectedApps.length === 0 ? (
              <div style={{ fontSize: '0.82rem', color: 'var(--ink-muted)' }}>
                No distinct applications identified yet.
              </div>
            ) : (
              <div className="detected-apps-grid">
                {analysis.detectedApps.map((app) => {
                  const Icon = getCategoryIcon(app.category);
                  const strategyLabel = formatAutomationStrategy(
                    app.automationStrategy
                  );
                  const matchingConnector = connectors.find(
                    (c) =>
                      c.capabilities.includes(app.suggestedCapability) ||
                      c.name.toLowerCase().includes(app.name.toLowerCase().split(' ')[0] ?? '')
                  );
                  return (
                    <div
                      key={`${app.name}-${app.suggestedCapability}`}
                      className="detected-app-card"
                    >
                      <div className="detected-app-name">
                        <Icon size={14} color="var(--accent-slate)" />
                        <span>{app.name}</span>
                      </div>
                      <div className="detected-app-meta">
                        <span>{app.platform}</span>
                        <span style={{ color: 'var(--accent-slate)' }}>
                          {app.suggestedCapability}
                        </span>
                      </div>
                      <div className="detected-app-badges">
                        {matchingConnector ? (
                          <span className="tag tag-ready">
                            <Plug size={10} />
                            API: {matchingConnector.name}
                          </span>
                        ) : (
                          onOpenConnectors && (
                            <button
                              type="button"
                              className="btn btn-sm btn-ghost"
                              style={{ padding: '2px 7px', fontSize: '0.66rem' }}
                              onClick={onOpenConnectors}
                            >
                              <Plug size={10} />
                              Connect API
                            </button>
                          )
                        )}
                        {app.isCustomApp && (
                          <span className="tag tag-amber">
                            Custom Desktop App
                          </span>
                        )}
                        {strategyLabel && (
                          <span className="tag tag-slate">
                            {strategyLabel}
                          </span>
                        )}
                        {app.executableHint && (
                          <span className="tag mono">
                            {app.executableHint}
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </section>

        {/* Editable Observed Steps Timeline */}
        <section className="panel">
          <div className="panel-header">
            <div>
              <div className="panel-title">
                Observed Workflow Steps ({editableSteps.length})
              </div>
              <div className="panel-subtitle">
                Verify what Echoform saw on screen and understood from your voice —
                edit, switch any step to an API call, or add missing steps
              </div>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <button
                id="btn-add-step"
                type="button"
                className="btn btn-sm"
                onClick={handleAddStep}
              >
                <Plus size={13} />
                Add Step
              </button>
              {isDirty && (
                <button
                  id="btn-save-steps"
                  type="button"
                  className="btn btn-sm btn-ready"
                  disabled={isSaving}
                  onClick={() => void handleSaveSteps()}
                >
                  <Save size={13} />
                  {isSaving ? 'Saving...' : 'Save Edits'}
                </button>
              )}
            </div>
          </div>

          <div className="panel-body">
            <div className="observed-steps-list">
              {editableSteps.map((step, idx) => {
                const isEditing = editingStepId === step.id;
                const isHighlighted = activeStepId === step.id;

                return (
                  <article
                    key={step.id}
                    className={`observed-step-card ${
                      isHighlighted ? 'is-highlighted' : ''
                    }`}
                  >
                    <div className="observed-step-header">
                      <div className="observed-step-left">
                        <span className="step-index-badge">
                          {String(idx + 1).padStart(2, '0')}
                        </span>
                        <span className="step-title-text">{step.title}</span>
                        <span className="tag tag-slate">{step.appName}</span>
                        <span className="tag mono">
                          {formatCategoryLabel(step.actionType)}
                        </span>
                        {step.windowTitle && (
                          <span
                            className="tag mono"
                            title={`Window Title: ${step.windowTitle}`}
                          >
                            <Monitor size={10} />
                            {step.windowTitle}
                          </span>
                        )}
                        {step.keyboardShortcut && (
                          <span className="tag tag-amber mono">
                            {step.keyboardShortcut}
                          </span>
                        )}
                        {step.excelContext && (
                          <span className="tag tag-ready mono">
                            <FileSpreadsheet size={10} />
                            {step.excelContext}
                          </span>
                        )}
                      </div>

                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 6,
                        }}
                      >
                        <button
                          type="button"
                          className="step-jump-btn"
                          onClick={() => seekToMs(step.timestampMs)}
                          title="Jump synced media player to this step"
                        >
                          <Clock size={11} />
                          {formatShortTs(step.timestampMs)}
                        </button>
                        <span
                          className="mono"
                          style={{
                            fontSize: '0.68rem',
                            color: 'var(--ink-muted)',
                            padding: '0 4px',
                          }}
                          title="Detection confidence"
                        >
                          {Math.round(step.confidence * 100)}%
                        </span>
                        <button
                          type="button"
                          className={`btn btn-sm ${
                            step.actionType === 'api_call' ? 'btn-ready' : 'btn-ghost'
                          }`}
                          style={{ padding: '3px 7px', fontSize: '0.67rem' }}
                          title="Switch this step to execute via direct REST/Graph API instead of UI clicking"
                          onClick={() => {
                            if (step.actionType !== 'api_call') {
                              updateStepField(step.id, 'actionType', 'api_call');
                            }
                            setEditingStepId(step.id);
                          }}
                        >
                          <Webhook size={11} />
                          {step.actionType === 'api_call' ? 'API' : 'Use API'}
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          style={{ padding: '4px 6px' }}
                          disabled={idx === 0}
                          onClick={() => handleMoveStep(idx, -1)}
                          aria-label="Move step up"
                        >
                          <ArrowUp size={13} />
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          style={{ padding: '4px 6px' }}
                          disabled={idx === editableSteps.length - 1}
                          onClick={() => handleMoveStep(idx, 1)}
                          aria-label="Move step down"
                        >
                          <ArrowDown size={13} />
                        </button>
                        <button
                          id={`btn-edit-step-${idx + 1}`}
                          type="button"
                          className="btn btn-ghost btn-sm"
                          style={{ padding: '4px 7px' }}
                          onClick={() =>
                            setEditingStepId(isEditing ? null : step.id)
                          }
                          aria-label="Edit step"
                        >
                          {isEditing ? <Check size={13} /> : <Edit3 size={13} />}
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          style={{ padding: '4px 7px', color: 'var(--accent-signal)' }}
                          onClick={() => handleDeleteStep(step.id)}
                          aria-label="Delete step"
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                    </div>

                    {isEditing ? (
                      <div className="step-edit-form">
                        <div className="step-edit-row">
                          <div className="field">
                            <label className="field-label">Step Title</label>
                            <input
                              className="input"
                              value={step.title}
                              onChange={(e) =>
                                updateStepField(step.id, 'title', e.target.value)
                              }
                            />
                          </div>
                          <div className="field">
                            <label className="field-label">Application</label>
                            <input
                              className="input"
                              value={step.appName}
                              onChange={(e) =>
                                updateStepField(
                                  step.id,
                                  'appName',
                                  e.target.value
                                )
                              }
                            />
                          </div>
                          <div className="field">
                            <label className="field-label">Action Type</label>
                            <select
                              className="select"
                              value={step.actionType}
                              onChange={(e) =>
                                updateStepField(
                                  step.id,
                                  'actionType',
                                  e.target.value as StepActionType
                                )
                              }
                            >
                              {ACTION_TYPES.map((t) => (
                                <option key={t.value} value={t.value}>
                                  {t.label}
                                </option>
                              ))}
                            </select>
                          </div>
                        </div>

                        <div className="field">
                          <label className="field-label">
                            What Was Seen (Visual Observation)
                          </label>
                          <textarea
                            className="textarea"
                            rows={2}
                            value={step.visualObservation}
                            onChange={(e) =>
                              updateStepField(
                                step.id,
                                'visualObservation',
                                e.target.value
                              )
                            }
                          />
                        </div>

                        <div className="field">
                          <label className="field-label">
                            Why It Happened (Spoken Intent)
                          </label>
                          <textarea
                            className="textarea"
                            rows={2}
                            value={step.voiceIntent}
                            onChange={(e) =>
                              updateStepField(
                                step.id,
                                'voiceIntent',
                                e.target.value
                              )
                            }
                          />
                        </div>
                      </div>
                    ) : (
                      <div className="observed-step-body">
                        <div className="evidence-block">
                          <span className="evidence-label">
                            <Eye size={11} /> What Was Seen
                          </span>
                          <p className="evidence-copy">
                            {step.visualObservation}
                          </p>
                        </div>

                        <div className="evidence-block">
                          <span className="evidence-label">
                            <Mic size={11} /> Why (Voice Intent)
                          </span>
                          <p className="evidence-copy">{step.voiceIntent}</p>
                        </div>
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          </div>
        </section>

        {/* Detected Variables Table */}
        <section className="panel">
          <div className="panel-header">
            <div>
              <div className="panel-title">Detected Workflow Variables</div>
              <div className="panel-subtitle">
                Dynamic inputs your AI agent will accept or extract on each run
              </div>
            </div>
            <span className="tag mono">
              {analysis.detectedVariables.length} inputs
            </span>
          </div>

          <div className="panel-body">
            {analysis.detectedVariables.length === 0 ? (
              <div style={{ fontSize: '0.82rem', color: 'var(--ink-muted)' }}>
                No dynamic variables detected yet.
              </div>
            ) : (
              <div className="variables-table-wrap">
                <table className="variables-table">
                  <thead>
                    <tr>
                      <th>Variable</th>
                      <th>Type</th>
                      <th>Description</th>
                      <th>Example</th>
                      <th>Source</th>
                    </tr>
                  </thead>
                  <tbody>
                    {analysis.detectedVariables.map((v) => (
                      <tr key={v.name}>
                        <td>
                          <div className="mono" style={{ fontWeight: 600 }}>
                            {v.name}
                          </div>
                          <div
                            style={{
                              fontSize: '0.72rem',
                              color: 'var(--ink-muted)',
                            }}
                          >
                            {v.label}
                          </div>
                        </td>
                        <td>
                          <span className="tag mono">{v.type}</span>
                        </td>
                        <td style={{ color: 'var(--ink-secondary)' }}>
                          {v.description}
                        </td>
                        <td className="mono" style={{ fontSize: '0.74rem' }}>
                          {v.exampleValue || '—'}
                        </td>
                        <td>
                          <span className="tag">{v.source}</span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </section>

        {/* Ambiguities & Start Clarifying Interview CTA */}
        <section className="panel">
          <div className="panel-header">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <AlertTriangle size={16} color="var(--accent-amber)" />
              <div>
                <div className="panel-title">
                  Ambiguities &amp; Clarifying Questions Needed
                </div>
                <div className="panel-subtitle">
                  Decisions, triggers, edge cases, and approval gates Cloner
                  will confirm before forging your agent
                </div>
              </div>
            </div>
            <span className="tag tag-amber mono">
              {unresolvedAmbiguities.length} open
            </span>
          </div>

          <div className="panel-body">
            {analysis.ambiguities.length === 0 ? (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  fontSize: '0.84rem',
                  color: 'var(--accent-ready)',
                }}
              >
                <CheckCircle2 size={16} />
                All workflow rules look clear. You can still run a quick
                confirmation interview before building the agent.
              </div>
            ) : (
              <div className="ambiguity-list">
                {analysis.ambiguities.map((amb) => (
                  <div
                    key={amb.id}
                    className={`ambiguity-item severity-${amb.severity}`}
                  >
                    <div>
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 6,
                          marginBottom: 4,
                        }}
                      >
                        <span
                          className={`tag ${
                            amb.severity === 'high'
                              ? 'tag-signal'
                              : amb.severity === 'medium'
                              ? 'tag-amber'
                              : 'tag-slate'
                          }`}
                        >
                          {amb.severity.toUpperCase()}
                        </span>
                        <span className="tag mono">
                          {formatCategoryLabel(amb.category)}
                        </span>
                      </div>
                      <p
                        style={{
                          fontSize: '0.83rem',
                          color: 'var(--ink-primary)',
                          lineHeight: 1.45,
                        }}
                      >
                        {amb.summary}
                      </p>
                    </div>
                    {amb.resolved && (
                      <span className="tag tag-ready">Resolved</span>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="interview-cta-bar">
            <div>
              <div style={{ fontWeight: 650, fontSize: '0.88rem' }}>
                Ready to run this workflow?
              </div>
              <div style={{ fontSize: '0.76rem', color: 'var(--ink-muted)' }}>
                Build and open the live runner in 1 click, or optionally refine{' '}
                {Math.max(1, unresolvedAmbiguities.length)} edge-case{' '}
                {unresolvedAmbiguities.length === 1 ? 'question' : 'questions'} with AI.
              </div>
            </div>

            <div className="understanding-cta-actions">
              <button
                id="btn-proceed-to-interview"
                type="button"
                className={onBuildAgentDirect ? 'btn' : 'btn btn-primary btn-lg'}
                disabled={isSaving || isBuildingDirect}
                onClick={() => void handleProceedClick()}
              >
                <Sparkles size={14} />
                <span>Refine with AI Questions</span>
              </button>

              {onBuildAgentDirect && (
                <button
                  id="btn-build-agent-direct-bottom"
                  type="button"
                  className="btn btn-ready btn-lg"
                  disabled={isSaving || isBuildingDirect}
                  onClick={() => void handleBuildDirectClick()}
                >
                  {isBuildingDirect ? (
                    <>
                      <span className="spinner" aria-hidden="true" />
                      <span>Building Automation…</span>
                    </>
                  ) : (
                    <>
                      <Rocket size={16} />
                      <span>Build &amp; Open Runner</span>
                      <ArrowRight size={16} />
                    </>
                  )}
                </button>
              )}
            </div>
          </div>
        </section>
      </div>
      </div>
    </div>
  );
}
