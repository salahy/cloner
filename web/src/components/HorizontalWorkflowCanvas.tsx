import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type MouseEvent,
} from 'react';
import type {
  AgentRun,
  EnterpriseConnector,
  RunStepLog,
  RunStepStatus,
} from '@cloner/shared';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Bell,
  CheckCircle2,
  Clock,
  Cpu,
  GitBranch,
  Globe,
  Mail,
  Monitor,
  PlayCircle,
  Plug,
  Plus,
  ShieldCheck,
  Table2,
  UserCheck,
  Webhook,
  X,
  XCircle,
  Zap,
} from 'lucide-react';
import '../styles/workflow-canvas.css';

export type CanvasInsertTemplateId =
  | 'rest_api'
  | 'outlook_action'
  | 'desktop_ui'
  | 'condition_branch'
  | 'approval_gate'
  | 'notify_alert';

export type NodeReadinessKind =
  | 'needs_outlook'
  | 'needs_api_url'
  | 'api_available'
  | 'ready';

export type NodeCategoryKind =
  | 'outlook'
  | 'rest_api'
  | 'mcp'
  | 'desktop'
  | 'spreadsheet'
  | 'browser'
  | 'notify'
  | 'llm'
  | 'other';

export interface CanvasNodeItem {
  id: string;
  order: number;
  title: string;
  subtitle: string;
  appOrCapabilityLabel: string;
  category: NodeCategoryKind;
  readiness: NodeReadinessKind;
  readinessLabel: string;
  strategyBadge?: string;
  connectorId?: string;
  connectorName?: string;
  connectorStatus?: EnterpriseConnector['status'];
  isApiStep: boolean;
  isOutlookStep: boolean;
  requiresHumanApproval?: boolean;
  approvalPrompt?: string;
  condition?: string;
  timestampMs?: number;
  senderQuery?: string;
  targetFolder?: string;
  moveAll?: boolean;
  httpMethod?: string;
  httpTarget?: string;
  appName?: string;
  windowTitle?: string;
  targetElement?: string;
  hotkey?: string;
  runStatus?: RunStepStatus;
  runDurationMs?: number;
  runOutputSummary?: string;
}

export interface HorizontalWorkflowCanvasProps {
  mode: 'observed' | 'blueprint';
  nodes: CanvasNodeItem[];
  triggerTitle: string;
  triggerSubtitle: string;
  completeTitle?: string;
  completeSubtitle?: string;
  selectedNodeId?: string;
  focusRequestTick?: number;
  activeRun?: AgentRun | null;
  nodeIdPrefix?: string;
  actionBtnIdPrefix?: string;
  onSelectNode?: (nodeId: string) => void;
  onConfigureNode?: (nodeId: string) => void;
  onInsertStep?: (insertIndex: number, templateId: CanvasInsertTemplateId) => void;
  onReorderStep?: (fromIndex: number, toIndex: number) => void;
  onOpenRunConsole?: (runId: string) => void;
}

const PAD_X = 28;
const TOP_Y = 38;
const TRIGGER_W = 152;
const TRIGGER_H = 94;
const NODE_W = 244;
const NODE_H = 158;
const COMPLETE_W = 166;
const COMPLETE_H = 94;
const WIRE_GAP = 72;
const MAIN_CENTER_Y = TOP_Y + NODE_H / 2;
const BRANCH_W = 224;
const BRANCH_H = 92;
const BRANCH_Y = TOP_Y + NODE_H + 54;

type ZoomPreset = 0.75 | 1 | 1.15 | 'fit';

const INSERT_MENU_ITEMS: Array<{
  id: CanvasInsertTemplateId;
  label: string;
  hint: string;
  Icon: typeof Plug;
}> = [
  {
    id: 'rest_api',
    label: 'Call REST API',
    hint: 'HTTP request with encrypted connector',
    Icon: Webhook,
  },
  {
    id: 'outlook_action',
    label: 'Outlook Action',
    hint: 'Classic Outlook COM or Graph mail',
    Icon: Mail,
  },
  {
    id: 'desktop_ui',
    label: 'Desktop UI Action',
    hint: 'Windows UIA click, type, or hotkey',
    Icon: Monitor,
  },
  {
    id: 'condition_branch',
    label: 'Condition Branch',
    hint: 'Evaluate rule & split fallback path',
    Icon: GitBranch,
  },
  {
    id: 'approval_gate',
    label: 'Approval Gate',
    hint: 'Pause for Maker-Checker sign-off',
    Icon: UserCheck,
  },
  {
    id: 'notify_alert',
    label: 'Notify / Alert',
    hint: 'Send summary or operator alert',
    Icon: Bell,
  },
];

function getCategoryIcon(category: NodeCategoryKind) {
  switch (category) {
    case 'outlook':
      return Mail;
    case 'rest_api':
      return Webhook;
    case 'mcp':
      return Plug;
    case 'desktop':
      return Monitor;
    case 'spreadsheet':
      return Table2;
    case 'browser':
      return Globe;
    case 'notify':
      return Bell;
    case 'llm':
      return Cpu;
    default:
      return Zap;
  }
}

function formatRunStepBadge(status: RunStepStatus): {
  label: string;
  calloutClass: string;
  nodeClass: string;
} {
  switch (status) {
    case 'running':
      return {
        label: 'Running…',
        calloutClass: 'is-signal',
        nodeClass: 'is-run-running',
      };
    case 'awaiting_approval':
      return {
        label: 'Waiting Approval',
        calloutClass: 'is-amber',
        nodeClass: 'is-run-awaiting',
      };
    case 'completed':
      return {
        label: '✓ Done',
        calloutClass: 'is-ready',
        nodeClass: 'is-run-completed',
      };
    case 'failed':
    case 'rejected':
      return {
        label: '✗ Failed',
        calloutClass: 'is-signal',
        nodeClass: 'is-run-failed',
      };
    case 'skipped':
      return {
        label: 'Skipped',
        calloutClass: 'is-slate',
        nodeClass: '',
      };
    case 'pending':
    default:
      return {
        label: 'Queued',
        calloutClass: 'is-slate',
        nodeClass: '',
      };
  }
}

function formatReadinessCallout(node: CanvasNodeItem): {
  text: string;
  calloutClass: string;
  nodeClass: string;
} {
  if (node.runStatus) {
    const live = formatRunStepBadge(node.runStatus);
    return {
      text: live.label,
      calloutClass: live.calloutClass,
      nodeClass: live.nodeClass,
    };
  }
  switch (node.readiness) {
    case 'needs_outlook':
      return {
        text: `⚡ ${node.readinessLabel}`,
        calloutClass: 'is-amber',
        nodeClass: 'is-needs-setup',
      };
    case 'needs_api_url':
      return {
        text: `⚠ ${node.readinessLabel}`,
        calloutClass: 'is-amber',
        nodeClass: 'is-needs-setup',
      };
    case 'api_available':
      return {
        text: `🔌 ${node.readinessLabel}`,
        calloutClass: 'is-slate',
        nodeClass: '',
      };
    case 'ready':
    default:
      return {
        text: `✓ ${node.readinessLabel}`,
        calloutClass: 'is-ready',
        nodeClass: 'is-ready',
      };
  }
}

function formatDurationShort(ms?: number): string {
  if (ms === undefined || ms === null) return '';
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.round(ms)}ms`;
}

function formatOverallRunStatus(status: AgentRun['status']): {
  label: string;
  cls: string;
} {
  switch (status) {
    case 'completed':
      return { label: 'Completed', cls: 'is-completed' };
    case 'awaiting_approval':
      return { label: 'Waiting Approval', cls: 'is-awaiting' };
    case 'running':
      return { label: 'Running…', cls: '' };
    case 'failed':
      return { label: 'Failed', cls: 'is-failed' };
    case 'cancelled':
      return { label: 'Halted', cls: 'is-failed' };
  }
}

export function HorizontalWorkflowCanvas({
  mode,
  nodes,
  triggerTitle,
  triggerSubtitle,
  completeTitle = mode === 'blueprint' ? 'Complete & Audit' : 'Ready to Build',
  completeSubtitle = mode === 'blueprint'
    ? 'SHA-256 WORM Log'
    : 'Promote to Step 3 Runner',
  selectedNodeId,
  focusRequestTick = 0,
  activeRun,
  nodeIdPrefix = mode === 'blueprint' ? 'bp-step-node-' : 'wf-step-node-',
  actionBtnIdPrefix = mode === 'blueprint'
    ? 'btn-bp-connect-api-'
    : 'btn-wf-configure-',
  onSelectNode,
  onConfigureNode,
  onInsertStep,
  onReorderStep,
  onOpenRunConsole,
}: HorizontalWorkflowCanvasProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [zoomPreset, setZoomPreset] = useState<ZoomPreset>(1);
  const [fitScale, setFitScale] = useState<number>(1);
  const [openInsertIdx, setOpenInsertIdx] = useState<number | null>(null);
  const [isPanning, setIsPanning] = useState(false);
  const panStartRef = useRef<{
    x: number;
    y: number;
    scrollLeft: number;
    scrollTop: number;
  } | null>(null);

  const [dragFromIdx, setDragFromIdx] = useState<number | null>(null);
  const [dragOverIdx, setDragOverIdx] = useState<number | null>(null);

  // Merge activeRun per-step status onto nodes when provided
  const enrichedNodes = useMemo(() => {
    if (!activeRun || activeRun.steps.length === 0) return nodes;
    const byId = new Map<string, RunStepLog>();
    const byOrder = new Map<number, RunStepLog>();
    for (const s of activeRun.steps) {
      byId.set(s.stepId, s);
      byOrder.set(s.order, s);
    }
    return nodes.map((node, idx) => {
      const log = byId.get(node.id) ?? byOrder.get(node.order || idx + 1);
      if (!log) return node;
      return {
        ...node,
        runStatus: log.status,
        runDurationMs: log.durationMs,
        runOutputSummary: log.outputSummary,
      };
    });
  }, [activeRun, nodes]);

  // Deterministic horizontal layout geometry
  const layout = useMemo(() => {
    const triggerX = PAD_X;
    const triggerY = MAIN_CENTER_Y - TRIGGER_H / 2;

    const nodePositions = enrichedNodes.map((node, idx) => {
      const x = PAD_X + TRIGGER_W + WIRE_GAP + idx * (NODE_W + WIRE_GAP);
      const y = TOP_Y;
      const hasCondition = Boolean(node.condition?.trim());
      return {
        node,
        idx,
        x,
        y,
        hasCondition,
        branchX: x + 46,
        branchY: BRANCH_Y,
      };
    });

    const completeX =
      PAD_X +
      TRIGGER_W +
      WIRE_GAP +
      enrichedNodes.length * (NODE_W + WIRE_GAP);
    const completeY = MAIN_CENTER_Y - COMPLETE_H / 2;

    const hasAnyBranch = nodePositions.some((p) => p.hasCondition);
    const stageWidth = completeX + COMPLETE_W + PAD_X;
    const stageHeight = hasAnyBranch
      ? BRANCH_Y + BRANCH_H + 34
      : TOP_Y + NODE_H + 66;

    // Wires: index 0 connects Trigger -> Node 0 (or Complete),
    // index i (1..N-1) connects Node i-1 -> Node i,
    // index N connects Node N-1 -> Complete.
    const wires: Array<{
      insertIndex: number;
      x1: number;
      y1: number;
      x2: number;
      y2: number;
      midX: number;
      midY: number;
      pathD: string;
      statusClass: string;
    }> = [];

    const wireCount = enrichedNodes.length + 1;
    for (let i = 0; i < wireCount; i += 1) {
      const x1 =
        i === 0
          ? triggerX + TRIGGER_W
          : nodePositions[i - 1].x + NODE_W;
      const x2 =
        i === enrichedNodes.length
          ? completeX
          : nodePositions[i].x;
      const y1 = MAIN_CENTER_Y;
      const y2 = MAIN_CENTER_Y;
      const ctrlOffset = Math.round((x2 - x1) * 0.42);
      const arch = i % 2 === 0 ? -6 : 6;
      const pathD = `M ${x1} ${y1} C ${x1 + ctrlOffset} ${y1 + arch}, ${x2 - ctrlOffset} ${y2 - arch}, ${x2} ${y2}`;

      const prevNode = i > 0 ? enrichedNodes[i - 1] : null;
      const nextNode = i < enrichedNodes.length ? enrichedNodes[i] : null;

      let statusClass = '';
      if (nextNode?.runStatus === 'running') {
        statusClass = 'is-running';
      } else if (nextNode?.runStatus === 'awaiting_approval') {
        statusClass = 'is-run-awaiting';
      } else if (
        prevNode?.runStatus === 'failed' ||
        prevNode?.runStatus === 'rejected'
      ) {
        statusClass = 'is-run-failed';
      } else if (prevNode?.runStatus === 'completed') {
        statusClass = 'is-run-passed';
      } else if (
        (!prevNode || prevNode.readiness === 'ready') &&
        (!nextNode || nextNode.readiness === 'ready')
      ) {
        statusClass = 'is-ready';
      }

      wires.push({
        insertIndex: i,
        x1,
        y1,
        x2,
        y2,
        midX: (x1 + x2) / 2,
        midY: MAIN_CENTER_Y,
        pathD,
        statusClass,
      });
    }

    return {
      triggerX,
      triggerY,
      nodePositions,
      completeX,
      completeY,
      stageWidth,
      stageHeight,
      hasAnyBranch,
      wires,
    };
  }, [enrichedNodes]);

  const effectiveZoom = zoomPreset === 'fit' ? fitScale : zoomPreset;

  const handleSelectZoom = (preset: ZoomPreset) => {
    setZoomPreset(preset);
    if (preset === 'fit' && scrollRef.current) {
      const avail = Math.max(320, scrollRef.current.clientWidth - 24);
      const computed = Math.max(
        0.58,
        Math.min(1.05, Number((avail / layout.stageWidth).toFixed(2)))
      );
      setFitScale(computed);
    }
  };

  // Close insert popover on Escape
  useEffect(() => {
    if (openInsertIdx === null) return;
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') setOpenInsertIdx(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [openInsertIdx]);

  // Smoothly scroll focused/selected node into view when triggered from Copilot or telemetry
  useEffect(() => {
    if (!selectedNodeId || focusRequestTick === 0 || !scrollRef.current) return;
    const match = layout.nodePositions.find(
      (p) => p.node.id === selectedNodeId
    );
    if (!match) return;
    const container = scrollRef.current;
    const targetCenterX = (match.x + NODE_W / 2) * effectiveZoom;
    const nextLeft = Math.max(0, targetCenterX - container.clientWidth / 2);
    if (typeof container.scrollTo === 'function') {
      container.scrollTo({ left: nextLeft, behavior: 'smooth' });
    } else {
      container.scrollLeft = nextLeft;
    }
  }, [effectiveZoom, focusRequestTick, layout.nodePositions, selectedNodeId]);

  // Canvas background drag-to-pan
  const handleCanvasMouseDown = (e: MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    if (
      target?.closest(
        'button, input, select, textarea, .hwf-node, .hwf-insert-popover, .hwf-endpoint-node, .hwf-branch-node'
      )
    ) {
      return;
    }
    if (openInsertIdx !== null) {
      setOpenInsertIdx(null);
    }
    if (!scrollRef.current) return;
    setIsPanning(true);
    panStartRef.current = {
      x: e.clientX,
      y: e.clientY,
      scrollLeft: scrollRef.current.scrollLeft,
      scrollTop: scrollRef.current.scrollTop,
    };
  };

  const handleCanvasMouseMove = (e: MouseEvent<HTMLDivElement>) => {
    if (!isPanning || !panStartRef.current || !scrollRef.current) return;
    const dx = e.clientX - panStartRef.current.x;
    const dy = e.clientY - panStartRef.current.y;
    scrollRef.current.scrollLeft = panStartRef.current.scrollLeft - dx;
    scrollRef.current.scrollTop = panStartRef.current.scrollTop - dy;
  };

  const endPanning = () => {
    setIsPanning(false);
    panStartRef.current = null;
  };

  // Drag-and-drop horizontal node reordering
  const handleNodeDragStart = (idx: number, e: DragEvent<HTMLDivElement>) => {
    if (!onReorderStep) return;
    setDragFromIdx(idx);
    e.dataTransfer.effectAllowed = 'move';
    try {
      e.dataTransfer.setData('text/plain', String(idx));
    } catch {
      // Ignore restricted dataTransfer in headless/jsdom
    }
  };

  const handleNodeDragOver = (idx: number, e: DragEvent<HTMLDivElement>) => {
    if (!onReorderStep || dragFromIdx === null || dragFromIdx === idx) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    if (dragOverIdx !== idx) setDragOverIdx(idx);
  };

  const handleNodeDrop = (toIdx: number, e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    if (!onReorderStep) return;
    const from = dragFromIdx;
    setDragFromIdx(null);
    setDragOverIdx(null);
    if (from !== null && from !== toIdx) {
      onReorderStep(from, toIdx);
    }
  };

  const readyCount = enrichedNodes.filter((n) => n.readiness === 'ready').length;
  const attentionCount = enrichedNodes.filter(
    (n) => n.readiness === 'needs_outlook' || n.readiness === 'needs_api_url'
  ).length;
  const branchCount = enrichedNodes.filter((n) =>
    Boolean(n.condition?.trim())
  ).length;
  const approvalCount = enrichedNodes.filter(
    (n) => n.requiresHumanApproval
  ).length;

  const totalRunMs = useMemo(
    () =>
      activeRun
        ? activeRun.steps.reduce((acc, s) => acc + (s.durationMs ?? 0), 0)
        : 0,
    [activeRun]
  );

  return (
    <div className="hwf-canvas-pane" aria-label="Interactive horizontal workflow canvas">
      {/* Top Canvas Toolbar */}
      <div className="hwf-canvas-toolbar">
        <div className="hwf-canvas-meta">
          <span className="hwf-canvas-kicker">HORIZONTAL FLOW CANVAS</span>
          <span className="tag mono">
            {enrichedNodes.length}{' '}
            {enrichedNodes.length === 1 ? 'step' : 'steps'}
          </span>
          <span className="tag tag-ready mono">
            {readyCount}/{enrichedNodes.length} ready
          </span>
          {attentionCount > 0 && (
            <span className="tag tag-amber mono">
              {attentionCount} needs setup
            </span>
          )}
          {branchCount > 0 && (
            <span className="tag tag-slate mono">
              <GitBranch size={10} />
              {branchCount} {branchCount === 1 ? 'branch' : 'branches'}
            </span>
          )}
          {approvalCount > 0 && (
            <span className="tag tag-amber mono">
              <UserCheck size={10} />
              {approvalCount} {approvalCount === 1 ? 'gate' : 'gates'}
            </span>
          )}
          <span className="hwf-pan-hint">
            Drag canvas to pan · Click + on any wire to insert
          </span>
        </div>

        <div className="hwf-zoom-group" role="group" aria-label="Canvas zoom">
          {(
            [
              { key: 0.75, label: '75%' },
              { key: 1, label: '100%' },
              { key: 1.15, label: '115%' },
              { key: 'fit', label: 'Fit' },
            ] as Array<{ key: ZoomPreset; label: string }>
          ).map((item) => (
            <button
              key={String(item.key)}
              type="button"
              className={`hwf-zoom-btn ${zoomPreset === item.key ? 'is-active' : ''}`}
              aria-pressed={zoomPreset === item.key}
              onClick={() => handleSelectZoom(item.key)}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>

      {/* Interactive Dotted Horizontal Canvas */}
      <div
        ref={scrollRef}
        className={`hwf-dot-canvas ${isPanning ? 'is-panning' : ''}`}
        onMouseDown={handleCanvasMouseDown}
        onMouseMove={handleCanvasMouseMove}
        onMouseUp={endPanning}
        onMouseLeave={endPanning}
      >
        <div
          className="hwf-canvas-zoom-box"
          style={{
            width: Math.ceil(layout.stageWidth * effectiveZoom),
            height: Math.ceil(layout.stageHeight * effectiveZoom),
          }}
        >
          <div
            className="hwf-canvas-stage"
            style={{
              width: layout.stageWidth,
              height: layout.stageHeight,
              transform: `scale(${effectiveZoom})`,
            }}
          >
            {/* Curved SVG Bezier Wire Layer */}
            <svg
              className="hwf-wires-svg"
              width={layout.stageWidth}
              height={layout.stageHeight}
              viewBox={`0 0 ${layout.stageWidth} ${layout.stageHeight}`}
              aria-hidden="true"
            >
              <defs>
                <marker
                  id="hwf-arrow-default"
                  viewBox="0 0 10 10"
                  refX="8"
                  refY="5"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto-start-reverse"
                >
                  <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="#8C897E" />
                </marker>
                <marker
                  id="hwf-arrow-ready"
                  viewBox="0 0 10 10"
                  refX="8"
                  refY="5"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto-start-reverse"
                >
                  <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="#1D6F52" />
                </marker>
                <marker
                  id="hwf-arrow-signal"
                  viewBox="0 0 10 10"
                  refX="8"
                  refY="5"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto-start-reverse"
                >
                  <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="#D9381E" />
                </marker>
                <marker
                  id="hwf-arrow-branch"
                  viewBox="0 0 10 10"
                  refX="8"
                  refY="5"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto-start-reverse"
                >
                  <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="#2C4A6E" />
                </marker>
              </defs>

              {layout.wires.map((wire) => {
                const markerEnd =
                  wire.statusClass === 'is-running' ||
                  wire.statusClass === 'is-run-failed'
                    ? 'url(#hwf-arrow-signal)'
                    : wire.statusClass === 'is-ready' ||
                        wire.statusClass === 'is-run-passed'
                      ? 'url(#hwf-arrow-ready)'
                      : 'url(#hwf-arrow-default)';
                return (
                  <path
                    key={`wire-${wire.insertIndex}`}
                    data-wire-index={wire.insertIndex}
                    className={`hwf-wire ${wire.statusClass}`}
                    d={wire.pathD}
                    markerEnd={markerEnd}
                  />
                );
              })}

              {/* Curved Branch Fork Wires for conditional steps */}
              {layout.nodePositions
                .filter((p) => p.hasCondition)
                .map((p) => {
                  const startX = p.x + NODE_W / 2;
                  const startY = p.y + NODE_H;
                  const endX = p.branchX + BRANCH_W / 2;
                  const endY = p.branchY;
                  const forkD = `M ${startX} ${startY} C ${startX} ${startY + 32}, ${endX} ${endY - 26}, ${endX} ${endY}`;
                  return (
                    <path
                      key={`branch-wire-${p.node.id}`}
                      data-branch-wire={p.node.id}
                      className="hwf-wire is-branch"
                      d={forkD}
                      markerEnd="url(#hwf-arrow-branch)"
                    />
                  );
                })}
            </svg>

            {/* Left Start Trigger Pill Node */}
            <div
              className="hwf-endpoint-node is-trigger"
              style={{
                left: layout.triggerX,
                top: layout.triggerY,
                width: TRIGGER_W,
                height: TRIGGER_H,
              }}
            >
              <span className="hwf-endpoint-kicker">
                <PlayCircle size={11} />
                TRIGGER
              </span>
              <div className="hwf-endpoint-title">{triggerTitle}</div>
              <div className="hwf-endpoint-sub" title={triggerSubtitle}>
                {triggerSubtitle}
              </div>
            </div>

            {/* Wire Midpoint + Insertion Buttons & Popovers */}
            {onInsertStep &&
              layout.wires.map((wire) => {
                const isOpen = openInsertIdx === wire.insertIndex;
                return (
                  <div
                    key={`wire-mid-${wire.insertIndex}`}
                    className="hwf-wire-mid-anchor"
                    style={{
                      left: wire.midX,
                      top: wire.midY,
                    }}
                  >
                    <button
                      type="button"
                      className={`hwf-wire-plus ${isOpen ? 'is-open' : ''}`}
                      aria-label={`Insert step at position ${wire.insertIndex + 1}`}
                      aria-expanded={isOpen}
                      title="Insert step here"
                      onClick={(e) => {
                        e.stopPropagation();
                        setOpenInsertIdx(isOpen ? null : wire.insertIndex);
                      }}
                    >
                      <Plus size={14} strokeWidth={2.4} />
                    </button>

                    {isOpen && (
                      <div
                        className="hwf-insert-popover"
                        role="menu"
                        aria-label="Insert workflow step"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <div className="hwf-insert-popover-head">
                          <span>Insert Step</span>
                          <button
                            type="button"
                            className="hwf-reorder-btn"
                            aria-label="Close insert menu"
                            onClick={() => setOpenInsertIdx(null)}
                          >
                            <X size={12} />
                          </button>
                        </div>
                        {INSERT_MENU_ITEMS.map((item) => {
                          const Icon = item.Icon;
                          return (
                            <button
                              key={item.id}
                              type="button"
                              role="menuitem"
                              className="hwf-insert-option"
                              onClick={() => {
                                setOpenInsertIdx(null);
                                onInsertStep(wire.insertIndex, item.id);
                              }}
                            >
                              <span
                                className="hwf-insert-option-icon"
                                aria-hidden="true"
                              >
                                <Icon size={13} />
                              </span>
                              <span>{item.label}</span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}

            {/* Ordered Horizontal Step Node Cards */}
            {layout.nodePositions.map(({ node, idx, x, y, hasCondition, branchX, branchY }) => {
              const Icon = getCategoryIcon(node.category);
              const isSelected = selectedNodeId === node.id;
              const callout = formatReadinessCallout(node);
              const isDragOver = dragOverIdx === idx;
              const iconColorClass =
                node.readiness === 'ready'
                  ? 'is-ready'
                  : node.isOutlookStep
                    ? 'is-outlook'
                    : node.isApiStep
                      ? 'is-api'
                      : '';
              const actionLabel =
                mode === 'blueprint'
                  ? node.isApiStep && node.connectorName
                    ? 'Edit API'
                    : 'Connect API'
                  : node.isApiStep
                    ? 'Edit API'
                    : 'Configure / API';

              return (
                <div key={node.id}>
                  <div
                    id={`${nodeIdPrefix}${node.id}`}
                    role="button"
                    tabIndex={0}
                    aria-pressed={isSelected}
                    draggable={Boolean(onReorderStep)}
                    onDragStart={(e) => handleNodeDragStart(idx, e)}
                    onDragOver={(e) => handleNodeDragOver(idx, e)}
                    onDragLeave={() => {
                      if (dragOverIdx === idx) setDragOverIdx(null);
                    }}
                    onDrop={(e) => handleNodeDrop(idx, e)}
                    onDragEnd={() => {
                      setDragFromIdx(null);
                      setDragOverIdx(null);
                    }}
                    className={[
                      'hwf-node',
                      callout.nodeClass,
                      isSelected ? 'is-selected' : '',
                      isDragOver ? 'is-drag-over' : '',
                    ]
                      .filter(Boolean)
                      .join(' ')}
                    style={{ left: x, top: y }}
                    onClick={() => {
                      setOpenInsertIdx(null);
                      onSelectNode?.(node.id);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onSelectNode?.(node.id);
                      }
                    }}
                  >
                    {/* Floating Top-Right Status Callout Pill */}
                    <button
                      type="button"
                      className={`hwf-node-callout ${callout.calloutClass}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        onSelectNode?.(node.id);
                      }}
                    >
                      {callout.text}
                    </button>

                    {/* Top Row: Step Number + Category Icon + Quick Reorder Arrows */}
                    <div className="hwf-node-top">
                      <div className="hwf-node-top-left">
                        <span className="hwf-step-num-chip">
                          {String(node.order || idx + 1).padStart(2, '0')}
                        </span>
                        <span
                          className={`hwf-node-cat-icon ${iconColorClass}`}
                          aria-hidden="true"
                        >
                          <Icon size={13} />
                        </span>
                        {node.strategyBadge && (
                          <span className="hwf-mini-pill is-slate">
                            {node.strategyBadge}
                          </span>
                        )}
                      </div>

                      {onReorderStep && (
                        <div className="hwf-node-reorder">
                          <button
                            type="button"
                            className="hwf-reorder-btn"
                            disabled={idx === 0}
                            aria-label={`Move step ${idx + 1} left`}
                            title="Move left"
                            onClick={(e) => {
                              e.stopPropagation();
                              onReorderStep(idx, idx - 1);
                            }}
                          >
                            <ArrowLeft size={12} />
                          </button>
                          <button
                            type="button"
                            className="hwf-reorder-btn"
                            disabled={idx === enrichedNodes.length - 1}
                            aria-label={`Move step ${idx + 1} right`}
                            title="Move right"
                            onClick={(e) => {
                              e.stopPropagation();
                              onReorderStep(idx, idx + 1);
                            }}
                          >
                            <ArrowRight size={12} />
                          </button>
                        </div>
                      )}
                    </div>

                    {/* Step Title & Compact Detail */}
                    <div className="hwf-node-title" dir="auto">
                      {node.title}
                    </div>
                    <div className="hwf-node-desc" dir="auto">
                      {node.runOutputSummary || node.subtitle}
                    </div>

                    {/* Context Chips (Outlook folder/sender, HTTP method, Approval gate) */}
                    {(node.requiresHumanApproval ||
                      node.senderQuery ||
                      node.targetFolder ||
                      node.httpTarget) && (
                      <div className="hwf-node-tags">
                        {node.requiresHumanApproval && (
                          <span className="hwf-mini-pill is-amber">
                            <UserCheck size={10} />
                            Approval Gate
                          </span>
                        )}
                        {node.senderQuery && (
                          <span className="hwf-mini-pill" dir="auto">
                            From: {node.senderQuery}
                          </span>
                        )}
                        {node.targetFolder && (
                          <span className="hwf-mini-pill is-ready" dir="auto">
                            → {node.targetFolder}
                          </span>
                        )}
                        {node.httpTarget && (
                          <span className="hwf-mini-pill is-slate">
                            {node.httpMethod || 'POST'} {node.httpTarget}
                          </span>
                        )}
                      </div>
                    )}

                    {/* Node Footer: App/Connector Label + Direct Connect API Button */}
                    <div className="hwf-node-foot">
                      <span
                        className="hwf-node-app-label"
                        title={node.connectorName || node.appOrCapabilityLabel}
                      >
                        {node.connectorName || node.appOrCapabilityLabel}
                      </span>

                      {onConfigureNode && (
                        <button
                          id={`${actionBtnIdPrefix}${node.id}`}
                          type="button"
                          className={`hwf-node-action-btn ${
                            node.isApiStep && node.connectorName ? 'is-bound' : ''
                          }`}
                          onClick={(e) => {
                            e.stopPropagation();
                            onConfigureNode(node.id);
                          }}
                        >
                          <Plug size={10} />
                          <span>{actionLabel}</span>
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Alternate Branch Fork Card below the wire when step has a condition */}
                  {hasCondition && (
                    <div
                      className="hwf-branch-node"
                      style={{ left: branchX, top: branchY }}
                      aria-label={`Condition branch for step ${node.order || idx + 1}`}
                    >
                      <span className="hwf-branch-kicker">
                        <GitBranch size={10} />
                        IF CONDITION · ELSE SKIP
                      </span>
                      <code className="hwf-branch-expr" title={node.condition}>
                        {node.condition}
                      </code>
                      <span className="hwf-branch-fallback">
                        Else: bypass &amp; log disposition to audit trail
                      </span>
                    </div>
                  )}
                </div>
              );
            })}

            {/* Right Complete / Audit Pill Node */}
            <div
              className="hwf-endpoint-node is-complete"
              style={{
                left: layout.completeX,
                top: layout.completeY,
                width: COMPLETE_W,
                height: COMPLETE_H,
              }}
            >
              <span className="hwf-endpoint-kicker">
                <ShieldCheck size={11} />
                COMPLETE
              </span>
              <div className="hwf-endpoint-title">{completeTitle}</div>
              <div className="hwf-endpoint-sub">{completeSubtitle}</div>
            </div>
          </div>
        </div>
      </div>

      {/* Warm-Ink #171715 Live Execution Telemetry Strip (Step 3 activeRun) */}
      {activeRun && (
        <div
          className="hwf-telemetry-strip"
          role="region"
          aria-label="Live execution telemetry"
        >
          <div className="hwf-telemetry-summary">
            <span
              className={`hwf-telemetry-mode-pill ${
                activeRun.mode === 'live' ? 'is-live' : ''
              }`}
            >
              {activeRun.mode === 'live' ? 'LIVE RUN' : 'DRY-RUN'}
            </span>
            <span
              className={`hwf-telemetry-status ${
                formatOverallRunStatus(activeRun.status).cls
              }`}
            >
              {formatOverallRunStatus(activeRun.status).label}
            </span>
            <span className="mono" style={{ fontSize: '0.68rem', color: '#B6B3A8' }}>
              <Clock size={11} style={{ verticalAlign: -2, marginRight: 3 }} />
              {formatDurationShort(totalRunMs) || '0ms'}
            </span>
          </div>

          <div className="hwf-telemetry-steps">
            {activeRun.steps.map((s) => {
              const pillClass =
                s.status === 'completed'
                  ? 'is-completed'
                  : s.status === 'running'
                    ? 'is-running'
                    : s.status === 'awaiting_approval'
                      ? 'is-awaiting'
                      : s.status === 'failed' || s.status === 'rejected'
                        ? 'is-failed'
                        : '';
              return (
                <button
                  key={`${s.stepId}-${s.order}`}
                  type="button"
                  className={`hwf-telemetry-step-pill ${pillClass}`}
                  onClick={() => onSelectNode?.(s.stepId)}
                  title={s.outputSummary || s.title}
                >
                  {s.status === 'completed' ? (
                    <CheckCircle2 size={11} />
                  ) : s.status === 'failed' || s.status === 'rejected' ? (
                    <XCircle size={11} />
                  ) : s.status === 'awaiting_approval' ? (
                    <AlertTriangle size={11} />
                  ) : (
                    <Zap size={11} />
                  )}
                  <span>
                    {String(s.order).padStart(2, '0')} · {s.title.slice(0, 18)}
                  </span>
                  {s.durationMs !== undefined && (
                    <span style={{ opacity: 0.78 }}>
                      {formatDurationShort(s.durationMs)}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          {onOpenRunConsole && (
            <button
              type="button"
              className="hwf-telemetry-replay-btn"
              onClick={() => onOpenRunConsole(activeRun.id)}
            >
              Live Replay →
            </button>
          )}
        </div>
      )}
    </div>
  );
}
