import { useMemo, useState } from 'react';
import type {
  AgentBlueprintStep,
  AgentRun,
  AgentSpec,
  AgentTrigger,
  EnterpriseConnector,
  RecordingSession,
} from '@cloner/shared';
import {
  HorizontalWorkflowCanvas,
  type CanvasInsertTemplateId,
  type CanvasNodeItem,
  type NodeCategoryKind,
  type NodeReadinessKind,
} from './HorizontalWorkflowCanvas';
import {
  WorkflowSetupCopilot,
  type CopilotEditResult,
  type NodeInspectorPatch,
} from './WorkflowSetupCopilot';

export interface VisualBlueprintGraphProps {
  agent: AgentSpec;
  session?: RecordingSession | null;
  connectors: EnterpriseConnector[];
  activeRun?: AgentRun | null;
  selectedStepId?: string;
  onSelectStep?: (step: AgentBlueprintStep) => void;
  onConfigureStep?: (step: AgentBlueprintStep) => void;
  onBlueprintChange?: (
    nextBlueprint: AgentBlueprintStep[],
    boundConnector?: EnterpriseConnector,
    toastMessage?: string
  ) => Promise<void> | void;
  onCopilotEdit?: (instruction: string) => Promise<CopilotEditResult>;
  onConnectorsChanged?: () => Promise<void> | void;
  onOpenRunConsole?: (runId: string) => void;
  onToast?: (message: string, isError?: boolean) => void;
}

function getTriggerLabel(trigger: AgentTrigger): {
  title: string;
  subtitle: string;
} {
  switch (trigger.type) {
    case 'email_received':
      return {
        title: 'Email Received',
        subtitle: trigger.description || 'Inbox Rule Monitor',
      };
    case 'schedule':
      return {
        title: 'Scheduled Cron',
        subtitle: trigger.cronExpression || trigger.description || 'Scheduled',
      };
    case 'webhook':
      return {
        title: 'Webhook Event',
        subtitle: trigger.description || 'Signed Inbound Hook',
      };
    case 'app_event':
      return {
        title: 'App Event',
        subtitle: trigger.description || 'Enterprise Event Bus',
      };
    case 'file_watch':
      return {
        title: 'File Watch',
        subtitle: trigger.description || 'Watched Directory',
      };
    case 'manual':
    default:
      return {
        title: 'Manual Trigger',
        subtitle: trigger.description || 'On-Demand Dispatch',
      };
  }
}

function looksLikeOutlookStep(step: AgentBlueprintStep): boolean {
  const params = step.actionParams ?? {};
  if (
    step.capability === 'email.read' ||
    step.capability === 'email.send' ||
    params.automationStrategy === 'outlook_com' ||
    Boolean(params.outlookAction)
  ) {
    return true;
  }
  const haystack = [
    step.title,
    step.description,
    String(params.appName ?? ''),
    String(params.windowTitle ?? ''),
    String(params.url ?? ''),
  ].join(' ');
  return /outlook|email|e-mail|mailitem|inbox|ايميل|إيميل|أوتلوك|اوتلوك|بريد/i.test(
    haystack
  );
}

function resolveExplicitConnector(
  step: AgentBlueprintStep,
  agent: AgentSpec,
  connectors: EnterpriseConnector[]
): EnterpriseConnector | undefined {
  const paramConnId =
    typeof step.actionParams?.connectorId === 'string'
      ? step.actionParams.connectorId
      : undefined;
  const directId = step.connectorId || paramConnId;
  if (directId) {
    const direct = connectors.find(
      (c) => c.id === directId || c.slug === directId
    );
    if (direct) return direct;
  }

  if (step.capability === 'http.request' || step.capability === 'mcp.call') {
    const boundTool = agent.tools.find(
      (t) => t.capability === step.capability && Boolean(t.connectorId)
    );
    if (boundTool?.connectorId) {
      return connectors.find(
        (c) =>
          c.id === boundTool.connectorId || c.slug === boundTool.connectorId
      );
    }
  }

  return undefined;
}

function getCategoryForBlueprintStep(
  step: AgentBlueprintStep,
  isOutlook: boolean
): NodeCategoryKind {
  if (step.capability === 'http.request') return 'rest_api';
  if (step.capability === 'mcp.call') return 'mcp';
  if (isOutlook) return 'outlook';
  if (step.capability === 'spreadsheet.ops') return 'spreadsheet';
  if (step.capability === 'browser.automate') return 'browser';
  if (step.capability === 'desktop.action') return 'desktop';
  if (step.capability === 'notify.user') return 'notify';
  if (step.capability === 'llm.reason') return 'llm';
  return 'other';
}

function blueprintStepToCanvasNode(
  step: AgentBlueprintStep,
  index: number,
  agent: AgentSpec,
  connectors: EnterpriseConnector[]
): CanvasNodeItem {
  const params = step.actionParams ?? {};
  const explicitConnector = resolveExplicitConnector(step, agent, connectors);
  const isApiStep =
    step.capability === 'http.request' || step.capability === 'mcp.call';
  const isOutlook = looksLikeOutlookStep(step);
  const strategy =
    typeof params.automationStrategy === 'string'
      ? params.automationStrategy
      : undefined;

  const httpMethod =
    typeof params.method === 'string' ? params.method.toUpperCase() : undefined;
  const httpTarget =
    typeof params.path === 'string' && params.path.trim()
      ? params.path.trim()
      : typeof params.url === 'string' && params.url.trim()
        ? params.url.trim()
        : undefined;

  let readiness: NodeReadinessKind = 'ready';
  let readinessLabel = 'Connected / Ready';
  let strategyBadge: string | undefined;

  if (isApiStep) {
    const hasEndpoint =
      Boolean(explicitConnector) ||
      Boolean(httpTarget) ||
      (step.capability === 'mcp.call' &&
        typeof params.toolName === 'string' &&
        params.toolName.trim().length > 0);
    if (hasEndpoint) {
      readiness = 'ready';
      readinessLabel = 'Connected / Ready';
      strategyBadge = step.capability === 'mcp.call' ? 'MCP Tool' : 'REST API';
    } else {
      readiness = 'needs_api_url';
      readinessLabel = 'Needs API URL';
      strategyBadge = 'REST API';
    }
  } else if (isOutlook) {
    if (strategy === 'outlook_com') {
      readiness = 'ready';
      readinessLabel = 'Connected / Ready';
      strategyBadge = 'Classic Outlook COM';
    } else if (explicitConnector) {
      readiness = 'ready';
      readinessLabel = 'Connected / Ready';
      strategyBadge = 'Mail API';
    } else {
      readiness = 'needs_outlook';
      readinessLabel = 'Needs Outlook / API';
    }
  } else if (
    step.capability === 'desktop.action' ||
    step.capability === 'spreadsheet.ops' ||
    step.capability === 'browser.automate'
  ) {
    if (explicitConnector) {
      readiness = 'ready';
      readinessLabel = 'Connected / Ready';
      strategyBadge = 'API Bound';
    } else if (
      strategy === 'windows_uia' ||
      strategy === 'excel_com_graph' ||
      strategy === 'playwright_web' ||
      strategy === 'macos_ax'
    ) {
      readiness = 'ready';
      readinessLabel = 'Connected / Ready';
      strategyBadge =
        strategy === 'windows_uia'
          ? 'Windows UIA'
          : strategy === 'playwright_web'
            ? 'Playwright'
            : 'Desktop Native';
    } else {
      readiness = 'api_available';
      readinessLabel = 'API available?';
    }
  }

  return {
    id: step.id,
    order: step.order || index + 1,
    title: step.title,
    subtitle: step.description,
    appOrCapabilityLabel:
      typeof params.appName === 'string' && params.appName.trim()
        ? params.appName.trim()
        : step.capability,
    category: getCategoryForBlueprintStep(step, isOutlook),
    readiness,
    readinessLabel,
    strategyBadge,
    connectorId: explicitConnector?.id ?? step.connectorId,
    connectorName: explicitConnector?.name,
    connectorStatus: explicitConnector?.status,
    isApiStep,
    isOutlookStep: isOutlook,
    requiresHumanApproval: step.requiresHumanApproval,
    approvalPrompt: step.approvalPrompt,
    condition: step.condition,
    senderQuery:
      typeof params.senderQuery === 'string' ? params.senderQuery : undefined,
    targetFolder:
      typeof params.targetFolder === 'string' ? params.targetFolder : undefined,
    moveAll: Boolean(params.moveAll),
    httpMethod,
    httpTarget,
    appName: typeof params.appName === 'string' ? params.appName : undefined,
    windowTitle:
      typeof params.windowTitle === 'string' ? params.windowTitle : undefined,
    targetElement:
      typeof params.targetElement === 'string'
        ? params.targetElement
        : undefined,
    hotkey: typeof params.hotkey === 'string' ? params.hotkey : undefined,
  };
}

function createBlueprintStepFromTemplate(
  templateId: CanvasInsertTemplateId,
  order: number
): AgentBlueprintStep {
  const id = `step_${templateId}_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
  switch (templateId) {
    case 'rest_api':
      return {
        id,
        order,
        title: 'Call REST API',
        description: 'Send an authenticated REST / Graph API request.',
        capability: 'http.request',
        actionParams: { method: 'POST', path: '' },
        requiresHumanApproval: false,
        onError: 'retry',
        maxRetries: 2,
      };
    case 'outlook_action':
      return {
        id,
        order,
        title: 'Process Outlook Email',
        description: 'Find and organize matching email in Outlook.',
        capability: 'desktop.action',
        actionParams: {
          appName: 'Microsoft Outlook',
          outlookAction: 'move_email',
          sourceFolder: 'Inbox',
          targetFolder: 'Payments',
          senderQuery: '',
        },
        requiresHumanApproval: false,
        onError: 'ask_human',
        maxRetries: 1,
      };
    case 'desktop_ui':
      return {
        id,
        order,
        title: 'Desktop UI Action',
        description: 'Interact with a Windows desktop window or control.',
        capability: 'desktop.action',
        actionParams: {
          appName: 'Desktop Application',
          targetElement: '',
        },
        requiresHumanApproval: false,
        onError: 'ask_human',
        maxRetries: 1,
      };
    case 'condition_branch':
      return {
        id,
        order,
        title: 'Evaluate Condition Branch',
        description: 'Check business rule before continuing workflow.',
        capability: 'llm.reason',
        condition: "status == 'approved'",
        actionParams: { rule: 'Evaluate condition rule' },
        requiresHumanApproval: false,
        onError: 'abort',
        maxRetries: 0,
      };
    case 'approval_gate':
      return {
        id,
        order,
        title: 'Maker-Checker Approval Gate',
        description: 'Pause execution for human reviewer sign-off.',
        capability: 'notify.user',
        requiresHumanApproval: true,
        approvalPrompt: 'Review payload and approve before proceeding.',
        actionParams: { channel: 'approval_queue' },
        onError: 'abort',
        maxRetries: 0,
      };
    case 'notify_alert':
      return {
        id,
        order,
        title: 'Send Notification / Alert',
        description: 'Notify operator with execution summary.',
        capability: 'notify.user',
        actionParams: {
          channel: 'in_app',
          message: 'Workflow step completed.',
        },
        requiresHumanApproval: false,
        onError: 'skip',
        maxRetries: 1,
      };
  }
}

export function VisualBlueprintGraph({
  agent,
  session,
  connectors,
  activeRun,
  selectedStepId,
  onSelectStep,
  onConfigureStep,
  onBlueprintChange,
  onCopilotEdit,
  onConnectorsChanged,
  onOpenRunConsole,
  onToast,
}: VisualBlueprintGraphProps) {
  const [internalSelectedId, setInternalSelectedId] = useState<
    string | undefined
  >(undefined);
  const [focusTick, setFocusTick] = useState(0);

  const sortedSteps = useMemo(
    () => [...agent.blueprint].sort((a, b) => a.order - b.order),
    [agent.blueprint]
  );

  const canvasNodes = useMemo(
    () =>
      sortedSteps.map((step, idx) =>
        blueprintStepToCanvasNode(step, idx, agent, connectors)
      ),
    [agent, connectors, sortedSteps]
  );

  const effectiveSelectedId = useMemo(() => {
    const candidate = selectedStepId ?? internalSelectedId;
    if (candidate && sortedSteps.some((s) => s.id === candidate)) {
      return candidate;
    }
    const firstAttention = canvasNodes.find(
      (n) =>
        n.readiness === 'needs_outlook' ||
        n.readiness === 'needs_api_url' ||
        n.readiness === 'api_available'
    );
    return firstAttention?.id ?? sortedSteps[0]?.id;
  }, [canvasNodes, internalSelectedId, selectedStepId, sortedSteps]);

  const triggerMeta = getTriggerLabel(agent.trigger);

  const handleSelectNodeId = (nodeId: string, shouldScroll = false) => {
    setInternalSelectedId(nodeId);
    if (shouldScroll) {
      setFocusTick((t) => t + 1);
    }
    const step = sortedSteps.find((s) => s.id === nodeId);
    if (step) {
      onSelectStep?.(step);
    }
  };

  const handleConfigureNodeId = (nodeId: string) => {
    setInternalSelectedId(nodeId);
    const step = sortedSteps.find((s) => s.id === nodeId);
    if (step) {
      onConfigureStep?.(step);
    }
  };

  const commitBlueprintChange = (
    nextBlueprint: AgentBlueprintStep[],
    boundConnector?: EnterpriseConnector,
    toastMessage?: string
  ) => {
    if (!onBlueprintChange) return;
    void Promise.resolve(
      onBlueprintChange(nextBlueprint, boundConnector, toastMessage)
    ).catch((err) => {
      onToast?.(
        err instanceof Error
          ? err.message
          : 'Could not update workflow blueprint.',
        true
      );
    });
  };

  const handleInsertStep = (
    insertIndex: number,
    templateId: CanvasInsertTemplateId
  ) => {
    const newStep = createBlueprintStepFromTemplate(
      templateId,
      insertIndex + 1
    );
    const copy = [...sortedSteps];
    const bounded = Math.max(0, Math.min(copy.length, insertIndex));
    copy.splice(bounded, 0, newStep);
    const normalized = copy.map((s, idx) => ({ ...s, order: idx + 1 }));
    setInternalSelectedId(newStep.id);
    setFocusTick((t) => t + 1);
    commitBlueprintChange(
      normalized,
      undefined,
      `Inserted "${newStep.title}" at step ${bounded + 1}.`
    );
  };

  const handleReorderStep = (fromIndex: number, toIndex: number) => {
    if (
      fromIndex === toIndex ||
      fromIndex < 0 ||
      toIndex < 0 ||
      fromIndex >= sortedSteps.length ||
      toIndex >= sortedSteps.length
    ) {
      return;
    }
    const copy = [...sortedSteps];
    const [moved] = copy.splice(fromIndex, 1);
    copy.splice(toIndex, 0, moved);
    const normalized = copy.map((s, idx) => ({ ...s, order: idx + 1 }));
    commitBlueprintChange(
      normalized,
      undefined,
      `Moved "${moved.title}" to position ${toIndex + 1}.`
    );
  };

  const handleDeleteStep = (nodeId: string) => {
    if (sortedSteps.length <= 1) {
      onToast?.('At least 1 step is required in the workflow.', true);
      return;
    }
    const target = sortedSteps.find((s) => s.id === nodeId);
    if (!target) return;
    const remaining = sortedSteps
      .filter((s) => s.id !== nodeId)
      .map((s, idx) => ({ ...s, order: idx + 1 }));
    setInternalSelectedId(remaining[0]?.id);
    commitBlueprintChange(
      remaining,
      undefined,
      `Removed step "${target.title}".`
    );
  };

  const handleApplyNodePatch = async (
    nodeId: string,
    patch: NodeInspectorPatch
  ) => {
    const target = sortedSteps.find((s) => s.id === nodeId);
    if (!target) return;

    const prevParams = { ...(target.actionParams ?? {}) };
    let nextCapability = target.capability;
    let nextConnectorId = target.connectorId;
    let nextParams: Record<string, unknown> = { ...prevParams };
    let toastMessage = `Updated step "${patch.title ?? target.title}".`;

    if (patch.mode === 'outlook_com') {
      nextCapability = 'desktop.action';
      nextConnectorId = undefined;
      delete nextParams.method;
      delete nextParams.url;
      delete nextParams.path;
      delete nextParams.connectorId;
      nextParams = {
        ...nextParams,
        appName: 'Microsoft Outlook',
        automationStrategy: 'outlook_com',
        outlookAction:
          typeof prevParams.outlookAction === 'string' &&
          prevParams.outlookAction
            ? prevParams.outlookAction
            : 'move_email',
        sourceFolder:
          typeof prevParams.sourceFolder === 'string' && prevParams.sourceFolder
            ? prevParams.sourceFolder
            : 'Inbox',
        senderQuery:
          patch.senderQuery !== undefined
            ? patch.senderQuery
            : String(prevParams.senderQuery ?? ''),
        targetFolder:
          patch.targetFolder !== undefined
            ? patch.targetFolder
            : String(prevParams.targetFolder ?? 'Payments'),
        moveAll:
          patch.moveAll !== undefined
            ? patch.moveAll
            : Boolean(prevParams.moveAll),
        createFolderIfMissing: true,
      };
      toastMessage = `Bound "${target.title}" to Classic Outlook Desktop (COM).`;
    } else if (patch.mode === 'windows_uia') {
      nextCapability = 'desktop.action';
      nextConnectorId = undefined;
      delete nextParams.method;
      delete nextParams.url;
      delete nextParams.path;
      delete nextParams.connectorId;
      nextParams = {
        ...nextParams,
        automationStrategy: 'windows_uia',
        appName:
          patch.appName ?? String(prevParams.appName ?? 'Desktop Application'),
        ...(patch.windowTitle ? { windowTitle: patch.windowTitle } : {}),
        ...(patch.targetElement ? { targetElement: patch.targetElement } : {}),
        ...(patch.hotkey ? { hotkey: patch.hotkey } : {}),
      };
      toastMessage = `Configured "${target.title}" for Desktop Screen (Windows UIA).`;
    } else if (patch.mode === 'rest_api') {
      nextCapability = 'http.request';
      nextConnectorId = patch.connectorId || undefined;
      const targetEndpoint = (patch.httpTarget ?? '').trim();
      const isFullUrl =
        /^https?:\/\//i.test(targetEndpoint) ||
        targetEndpoint.startsWith('sandbox://');
      nextParams = {
        method: (patch.httpMethod || 'POST').toUpperCase(),
        ...(isFullUrl
          ? { url: targetEndpoint }
          : targetEndpoint
            ? { path: targetEndpoint }
            : {}),
        ...(nextConnectorId ? { connectorId: nextConnectorId } : {}),
      };
      toastMessage = patch.boundConnector
        ? `Bound "${target.title}" to API "${patch.boundConnector.name}".`
        : `Updated REST API settings for "${target.title}".`;
    } else {
      if (patch.senderQuery !== undefined) {
        nextParams.senderQuery = patch.senderQuery;
      }
      if (patch.targetFolder !== undefined) {
        nextParams.targetFolder = patch.targetFolder;
      }
      if (patch.moveAll !== undefined) {
        nextParams.moveAll = patch.moveAll;
      }
      if (patch.appName !== undefined) {
        nextParams.appName = patch.appName;
      }
      if (patch.windowTitle !== undefined) {
        nextParams.windowTitle = patch.windowTitle;
      }
      if (patch.targetElement !== undefined) {
        nextParams.targetElement = patch.targetElement;
      }
      if (patch.hotkey !== undefined) {
        nextParams.hotkey = patch.hotkey;
      }
    }

    const updatedStep: AgentBlueprintStep = {
      ...target,
      title: patch.title !== undefined ? patch.title : target.title,
      description:
        patch.subtitle !== undefined ? patch.subtitle : target.description,
      capability: nextCapability,
      connectorId: nextConnectorId,
      actionParams: nextParams,
      condition:
        patch.condition !== undefined
          ? patch.condition || undefined
          : target.condition,
      requiresHumanApproval:
        patch.requiresHumanApproval !== undefined
          ? patch.requiresHumanApproval
          : target.requiresHumanApproval,
      approvalPrompt:
        patch.requiresHumanApproval === true
          ? target.approvalPrompt ||
            `Approve execution of "${patch.title ?? target.title}" before proceeding.`
          : patch.requiresHumanApproval === false
            ? undefined
            : target.approvalPrompt,
    };

    const nextBlueprint = sortedSteps.map((s) =>
      s.id === nodeId ? updatedStep : s
    );
    await onBlueprintChange?.(
      nextBlueprint,
      patch.boundConnector,
      toastMessage
    );
  };

  return (
    <div
      id={`visual-blueprint-graph-${agent.id}`}
      className="hwf-studio-wrapper"
      aria-label={`Interactive horizontal workflow blueprint for ${agent.name}`}
    >
      <div className="hwf-studio">
        <WorkflowSetupCopilot
          mode="blueprint"
          nodes={canvasNodes}
          selectedNodeId={effectiveSelectedId}
          connectors={connectors}
          session={session}
          onFocusNode={(nodeId) => handleSelectNodeId(nodeId, true)}
          onApplyNodePatch={handleApplyNodePatch}
          onReorderStep={onBlueprintChange ? handleReorderStep : undefined}
          onDeleteStep={onBlueprintChange ? handleDeleteStep : undefined}
          onOpenFullConfigModal={
            onConfigureStep ? handleConfigureNodeId : undefined
          }
          onCopilotSubmit={onCopilotEdit}
          onConnectorsChanged={onConnectorsChanged}
          onToast={onToast}
        />

        <HorizontalWorkflowCanvas
          mode="blueprint"
          nodes={canvasNodes}
          triggerTitle={triggerMeta.title}
          triggerSubtitle={triggerMeta.subtitle}
          completeTitle="Complete & Audit"
          completeSubtitle={`Env: ${agent.environment.toUpperCase()} · SHA-256`}
          selectedNodeId={effectiveSelectedId}
          focusRequestTick={focusTick}
          activeRun={activeRun}
          nodeIdPrefix="bp-step-node-"
          actionBtnIdPrefix="btn-bp-connect-api-"
          onSelectNode={(nodeId) => handleSelectNodeId(nodeId, false)}
          onConfigureNode={onConfigureStep ? handleConfigureNodeId : undefined}
          onInsertStep={onBlueprintChange ? handleInsertStep : undefined}
          onReorderStep={onBlueprintChange ? handleReorderStep : undefined}
          onOpenRunConsole={onOpenRunConsole}
        />
      </div>
    </div>
  );
}
