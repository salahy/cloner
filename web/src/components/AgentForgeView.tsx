import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  ArrowUpRight,
  Bell,
  BookOpen,
  Bot,
  Check,
  CheckCircle2,
  Clock,
  Code2,
  Copy,
  Cpu,
  Database,
  Download,
  Edit3,
  FileCode2,
  FileText,
  FolderOpen,
  Globe,
  Layers,
  Mail,
  MessageSquare,
  Monitor,
  Network,
  Pause,
  Play,
  Plug,
  RefreshCw,
  Rocket,
  Save,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Table2,
  Terminal,
  UserCheck,
  Webhook,
  Wrench,
  X,
  XCircle,
  Zap,
} from 'lucide-react';
import type {
  ActiveOperator,
  AgentBlueprintStep,
  AgentCapability,
  AgentLifecycleStage,
  AgentRun,
  AgentSpec,
  AgentTrigger,
  DetectedVariable,
  EnterpriseConnector,
  ExportBundle,
  RecordingSession,
  RunArtifact,
  RunStepLog,
} from '@cloner/shared';
import {
  api,
  DEMO_OPERATORS,
  getActiveOperator,
  isDemoAuthMode,
  setActiveOperator,
} from '../api/client';
import { VisualBlueprintGraph } from './VisualBlueprintGraph';
import { AgentChatPanel } from './AgentChatPanel';
import { AgentKnowledgeMemoryPanel } from './AgentKnowledgeMemoryPanel';
import { AgentTriggersPanel } from './AgentTriggersPanel';
import { ErrorBoundary } from './ErrorBoundary';
import { StepApiConfigModal } from './StepApiConfigModal';
import { formatArchetypeLabel } from '../utils/archetypeLabels';
import { normalizeScreenshotSrc } from '../utils/screenshotSecurity';
import '../styles/forge.css';
import '../styles/enterprise.css';

interface DesktopWorkerStatus {
  liveExecutionEnabled: boolean;
  workerPollingActive: boolean;
  platform: string;
  outlookComSupported: boolean;
  emergencyStopActive: boolean;
}

interface DesktopRunnerBridge {
  isDesktop?: boolean;
  platform?: string;
  getWorkerStatus?: () => Promise<DesktopWorkerStatus>;
  getWorkerConfig?: () => Promise<{
    workerMode?: boolean;
    liveDesktopExecution?: boolean;
    platform?: string;
  }>;
  setLiveExecution?: (enabled: boolean) => Promise<unknown>;
  onShortcut?: (cb: (event: { action: string }) => void) => () => void;
}

function getDesktopRunnerBridge(): DesktopRunnerBridge | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as {
    echoformDesktop?: DesktopRunnerBridge;
    clonerDesktop?: DesktopRunnerBridge;
  };
  const bridge = win.echoformDesktop ?? win.clonerDesktop;
  if (!bridge) return null;
  if (
    bridge.getWorkerStatus ||
    bridge.getWorkerConfig ||
    bridge.setLiveExecution ||
    bridge.isDesktop
  ) {
    return bridge;
  }
  return null;
}

const VisualRunReplayStage = lazy(() =>
  import('./VisualRunReplayStage').then((m) => ({
    default: m.VisualRunReplayStage,
  }))
);

export type DossierTab =
  | 'overview'
  | 'chat'
  | 'knowledge'
  | 'triggers'
  | 'console'
  | 'prompt'
  | 'export';

export interface AgentForgeViewProps {
  agent: AgentSpec;
  session?: RecordingSession | null;
  connectors: EnterpriseConnector[];
  activeOperator: ActiveOperator;
  isDemoMode?: boolean;
  initialTab?: DossierTab;
  onAgentUpdated: (agent: AgentSpec) => void;
  onAgentPromoted?: (agent: AgentSpec) => void;
  onSwitchToChecker?: () => void;
  onOpenLiveSystems?: () => void;
  onOpenConnectors?: () => void;
  onConnectorsChanged?: () => Promise<void> | void;
  onRunMutated?: () => Promise<void> | void;
  onBackToInterview?: () => void;
  onToast: (message: string, isError?: boolean) => void;
}

const CAPABILITY_META: Record<
  AgentCapability,
  { label: string; tagClass: string }
> = {
  'desktop.action': { label: 'Desktop Action', tagClass: 'tag-slate' },
  'email.read': { label: 'Email Read', tagClass: 'tag-slate' },
  'email.send': { label: 'Email Send', tagClass: 'tag-amber' },
  'browser.automate': { label: 'Browser Automate', tagClass: 'tag-slate' },
  'spreadsheet.ops': { label: 'Spreadsheet Ops', tagClass: 'tag-ready' },
  'mobile.action': { label: 'Mobile Action', tagClass: 'tag-slate' },
  'http.request': { label: 'HTTP Request', tagClass: 'tag-slate' },
  'fs.read_write': { label: 'File System', tagClass: '' },
  'llm.reason': { label: 'AI Reasoning', tagClass: 'tag-ready' },
  'notify.user': { label: 'Notify User', tagClass: 'tag-amber' },
  'schedule.cron': { label: 'Schedule Cron', tagClass: '' },
  'mcp.call': { label: 'MCP Tool', tagClass: 'tag-slate' },
  'agent.delegate': { label: 'Sub-Agent', tagClass: 'tag-amber' },
  'knowledge.search': { label: 'RAG Search', tagClass: 'tag-ready' },
  'memory.ops': { label: 'Memory', tagClass: 'tag-ready' },
  'code.transform': { label: 'Code / Data', tagClass: 'tag-slate' },
};

const EXPORT_FORMATS: Array<{
  id: ExportBundle['format'];
  title: string;
  subtitle: string;
}> = [
  {
    id: 'node_script',
    title: 'Standalone Node.js Runner',
    subtitle: 'Executable .mjs runner with CLI flags & approval hooks',
  },
  {
    id: 'json',
    title: 'Agent JSON Blueprint',
    subtitle: 'Complete portable AgentSpec schema for version control',
  },
  {
    id: 'mcp_tool',
    title: 'MCP Tool Manifest',
    subtitle: 'Model Context Protocol tool & schema definition',
  },
  {
    id: 'prompt_spec',
    title: 'System Prompt + Tool Spec',
    subtitle: 'Portable LLM system instructions and tool signatures',
  },
  {
    id: 'sop_markdown',
    title: 'Ops SOP & Audit Runbook',
    subtitle: 'Markdown compliance procedure & Maker-Checker guide',
  },
];

const TRIGGER_TYPES: Array<{ value: AgentTrigger['type']; label: string }> = [
  { value: 'manual', label: 'Manual On-Demand' },
  { value: 'schedule', label: 'Scheduled (Cron)' },
  { value: 'email_received', label: 'Email Received' },
  { value: 'webhook', label: 'Webhook / API Event' },
  { value: 'app_event', label: 'Desktop / App Event' },
  { value: 'file_watch', label: 'File / Folder Watch' },
];

function CapabilityIcon({ capability }: { capability: AgentCapability }) {
  switch (capability) {
    case 'desktop.action':
      return <Monitor size={12} />;
    case 'email.read':
    case 'email.send':
      return <Mail size={12} />;
    case 'browser.automate':
    case 'http.request':
      return <Globe size={12} />;
    case 'spreadsheet.ops':
      return <Table2 size={12} />;
    case 'mobile.action':
      return <Smartphone size={12} />;
    case 'fs.read_write':
      return <FolderOpen size={12} />;
    case 'llm.reason':
      return <Cpu size={12} />;
    case 'notify.user':
      return <Bell size={12} />;
    case 'schedule.cron':
      return <Clock size={12} />;
    case 'mcp.call':
      return <Plug size={12} />;
    case 'agent.delegate':
      return <Network size={12} />;
    case 'knowledge.search':
      return <BookOpen size={12} />;
    case 'memory.ops':
      return <Database size={12} />;
    case 'code.transform':
      return <Code2 size={12} />;
  }
}

function formatRunStatus(status: AgentRun['status']): {
  label: string;
  tagClass: string;
} {
  switch (status) {
    case 'completed':
      return { label: 'Completed', tagClass: 'tag-ready' };
    case 'awaiting_approval':
      return { label: 'Awaiting Approval', tagClass: 'tag-amber' };
    case 'running':
      return { label: 'Running', tagClass: 'tag-slate' };
    case 'failed':
      return { label: 'Failed', tagClass: 'tag-signal' };
    case 'cancelled':
      return { label: 'Halted / Rejected', tagClass: 'tag-signal' };
  }
}

function buildDefaultInputs(
  inputs: DetectedVariable[]
): Record<string, string | boolean> {
  const values: Record<string, string | boolean> = {};
  for (const field of inputs) {
    if (field.type === 'boolean') {
      values[field.name] =
        field.exampleValue?.toLowerCase() === 'true' ||
        field.exampleValue === '1';
    } else {
      values[field.name] = field.exampleValue ?? '';
    }
  }
  return values;
}

function parseInputValuesForRun(
  schema: DetectedVariable[],
  formValues: Record<string, string | boolean>
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of schema) {
    const raw = formValues[field.name];
    if (field.type === 'boolean') {
      out[field.name] = Boolean(raw);
    } else if (field.type === 'number') {
      const num = Number(raw);
      out[field.name] = Number.isFinite(num) && String(raw).trim() !== '' ? num : raw;
    } else if (field.type === 'list') {
      const str = String(raw ?? '').trim();
      out[field.name] = str
        ? str
            .split(',')
            .map((item) => item.trim())
            .filter(Boolean)
        : [];
    } else {
      out[field.name] = String(raw ?? '');
    }
  }
  return out;
}

function formatRunDuration(run: AgentRun): string {
  const totalMs = run.steps.reduce((acc, s) => acc + (s.durationMs ?? 0), 0);
  if (totalMs >= 1000) {
    return `${(totalMs / 1000).toFixed(2)}s`;
  }
  return `${totalMs}ms`;
}

function parseTableArtifact(
  content: string
): { columns: string[]; rows: string[][] } | null {
  const trimmed = content.trim();
  if (!trimmed) return null;

  // 1. JSON array of objects OR { columns/headers, rows }
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed) && parsed.length > 0) {
        if (typeof parsed[0] === 'object' && parsed[0] !== null && !Array.isArray(parsed[0])) {
          const colSet = new Set<string>();
          for (const item of parsed) {
            if (item && typeof item === 'object' && !Array.isArray(item)) {
              for (const k of Object.keys(item as Record<string, unknown>)) {
                colSet.add(k);
              }
            }
          }
          const columns = Array.from(colSet);
          const rows = parsed.map((item) => {
            const rec = (item ?? {}) as Record<string, unknown>;
            return columns.map((col) => {
              const val = rec[col];
              if (val === undefined || val === null) return '';
              return typeof val === 'object' ? JSON.stringify(val) : String(val);
            });
          });
          if (columns.length > 0) return { columns, rows };
        }
      } else if (parsed && typeof parsed === 'object') {
        const obj = parsed as Record<string, unknown>;
        const colsRaw = Array.isArray(obj.columns)
          ? obj.columns
          : Array.isArray(obj.headers)
            ? obj.headers
            : null;
        const rowsRaw = Array.isArray(obj.rows) ? obj.rows : null;
        if (colsRaw && rowsRaw) {
          const columns = colsRaw.map((c) => String(c));
          const rows = rowsRaw.map((r) => {
            if (Array.isArray(r)) {
              return columns.map((_, idx) =>
                r[idx] === undefined || r[idx] === null ? '' : String(r[idx])
              );
            }
            if (r && typeof r === 'object') {
              const rec = r as Record<string, unknown>;
              return columns.map((col) =>
                rec[col] === undefined || rec[col] === null
                  ? ''
                  : String(rec[col])
              );
            }
            return [String(r)];
          });
          if (columns.length > 0) return { columns, rows };
        }
      }
    } catch {
      // fall through to markdown / CSV parsers
    }
  }

  // 2. Markdown pipe table
  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length >= 2 && lines[0].includes('|') && lines[1].includes('|')) {
    const splitPipe = (line: string) =>
      line
        .replace(/^\|/, '')
        .replace(/\|$/, '')
        .split('|')
        .map((cell) => cell.trim());
    const columns = splitPipe(lines[0]);
    const isSeparator = /^[\s|:-]+$/.test(lines[1]);
    const dataLines = isSeparator ? lines.slice(2) : lines.slice(1);
    if (columns.length > 1 && dataLines.length > 0) {
      return {
        columns,
        rows: dataLines.map((l) => {
          const cells = splitPipe(l);
          return columns.map((_, idx) => cells[idx] ?? '');
        }),
      };
    }
  }

  // 3. Simple CSV
  if (lines.length >= 2 && lines[0].includes(',')) {
    const columns = lines[0].split(',').map((c) => c.trim().replace(/^"|"$/g, ''));
    if (columns.length > 1) {
      const rows = lines.slice(1).map((line) => {
        const cells = line.split(',').map((c) => c.trim().replace(/^"|"$/g, ''));
        return columns.map((_, idx) => cells[idx] ?? '');
      });
      return { columns, rows };
    }
  }

  return null;
}

function ArtifactViewer({
  artifact,
  onCopy,
}: {
  artifact: RunArtifact;
  onCopy: (text: string, label: string) => void;
}) {
  const parsedTable = useMemo(
    () => (artifact.type === 'table' ? parseTableArtifact(artifact.content) : null),
    [artifact.type, artifact.content]
  );
  const safeScreenshotSrc = useMemo(
    () =>
      artifact.type === 'screenshot'
        ? normalizeScreenshotSrc(artifact.content)
        : null,
    [artifact.type, artifact.content]
  );

  return (
    <div className="artifact-card">
      <div className="artifact-card-head">
        <span>
          {artifact.label}{' '}
          <span className="mono" style={{ fontWeight: 400, opacity: 0.75 }}>
            ({artifact.type})
          </span>
        </span>
        <button
          type="button"
          className="btn btn-sm btn-ghost"
          onClick={() => onCopy(artifact.content, artifact.label)}
        >
          <Copy size={12} />
          Copy
        </button>
      </div>
      {artifact.type === 'screenshot' ? (
        safeScreenshotSrc ? (
          <div className="artifact-screenshot-wrap">
            <img
              src={safeScreenshotSrc}
              alt={artifact.label}
              className="artifact-screenshot-img"
            />
          </div>
        ) : (
          <div className="artifact-screenshot-wrap" role="note">
            <p className="spec-row-desc" style={{ padding: '12px' }}>
              Blocked external or unsupported image source for security. Only
              embedded raster screenshots and local <code>/uploads/</code>{' '}
              captures are displayed.
            </p>
          </div>
        )
      ) : parsedTable ? (
        <div className="artifact-table-wrap">
          <table className="live-table">
            <thead>
              <tr>
                {parsedTable.columns.map((col, idx) => (
                  <th key={`${col}-${idx}`}>{col}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {parsedTable.rows.map((row, rIdx) => (
                <tr key={rIdx}>
                  {row.map((cell, cIdx) => (
                    <td key={cIdx} className="mono">
                      {cell}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <pre className="artifact-card-body">{artifact.content}</pre>
      )}
    </div>
  );
}

export function AgentForgeView({
  agent,
  session,
  connectors,
  activeOperator,
  isDemoMode = false,
  initialTab = 'overview',
  onAgentUpdated,
  onAgentPromoted,
  onSwitchToChecker,
  onOpenLiveSystems,
  onOpenConnectors,
  onConnectorsChanged,
  onRunMutated,
  onBackToInterview,
  onToast,
}: AgentForgeViewProps) {
  const [activeTab, setActiveTab] = useState<DossierTab>(initialTab);
  const [selectedBlueprintStepId, setSelectedBlueprintStepId] = useState<
    string | undefined
  >(undefined);
  const [configuringStepId, setConfiguringStepId] = useState<string | null>(null);
  const [promoting, setPromoting] = useState(false);
  const [promotionError, setPromotionError] = useState<string | null>(null);

  // Identity Editor State
  const [isEditingIdentity, setIsEditingIdentity] = useState(false);
  const [savingIdentity, setSavingIdentity] = useState(false);
  const [editName, setEditName] = useState(agent.name);
  const [editTagline, setEditTagline] = useState(agent.tagline);
  const [editDescription, setEditDescription] = useState(agent.description);
  const [editStatus, setEditStatus] = useState<AgentSpec['status']>(
    agent.status
  );
  const [editTriggerType, setEditTriggerType] = useState<AgentTrigger['type']>(
    agent.trigger.type
  );
  const [editTriggerDesc, setEditTriggerDesc] = useState(
    agent.trigger.description
  );
  const [editCron, setEditCron] = useState(agent.trigger.cronExpression ?? '');
  const [editRole, setEditRole] = useState(agent.persona.role);
  const [editTone, setEditTone] = useState(agent.persona.tone);
  const [editStyle, setEditStyle] = useState(agent.persona.communicationStyle);

  // Prompt Editor State (null means unchanged from agent.systemPrompt)
  const [promptEdit, setPromptEdit] = useState<string | null>(null);
  const promptDraft = promptEdit ?? agent.systemPrompt;
  const [savingPrompt, setSavingPrompt] = useState(false);

  // Live Console State (defaults safely to dry_run; live requires confirmation)
  const [runMode, setRunMode] = useState<'dry_run' | 'live'>('dry_run');
  const [confirmLiveRunOpen, setConfirmLiveRunOpen] = useState(false);
  const [confirmLiveRunSwitchToConsole, setConfirmLiveRunSwitchToConsole] =
    useState(false);

  // Electron Windows Desktop Runner status (Classic Outlook COM + Windows UIA)
  const desktopBridge = getDesktopRunnerBridge();
  const [desktopWorkerStatus, setDesktopWorkerStatus] =
    useState<DesktopWorkerStatus | null>(null);
  const [togglingDesktopRunner, setTogglingDesktopRunner] = useState(false);

  const fetchDesktopWorkerStatus = useCallback(async (): Promise<DesktopWorkerStatus | null> => {
    const bridge = getDesktopRunnerBridge();
    if (!bridge) return null;
    if (bridge.getWorkerStatus) {
      return await bridge.getWorkerStatus();
    }
    if (bridge.getWorkerConfig) {
      const cfg = await bridge.getWorkerConfig();
      const plat = cfg.platform ?? bridge.platform ?? 'desktop';
      const enabled = Boolean(cfg.liveDesktopExecution);
      return {
        liveExecutionEnabled: enabled,
        workerPollingActive: Boolean(enabled && cfg.workerMode),
        platform: plat,
        outlookComSupported: plat === 'win32',
        emergencyStopActive: false,
      };
    }
    const plat = bridge.platform ?? 'desktop';
    return {
      liveExecutionEnabled: false,
      workerPollingActive: false,
      platform: plat,
      outlookComSupported: plat === 'win32',
      emergencyStopActive: false,
    };
  }, []);

  const refreshDesktopWorkerStatus = useCallback(async () => {
    try {
      const status = await fetchDesktopWorkerStatus();
      setDesktopWorkerStatus(status);
    } catch {
      // Keep previous status if IPC probe fails transiently
    }
  }, [fetchDesktopWorkerStatus]);

  useEffect(() => {
    let cancelled = false;
    async function syncStatus() {
      try {
        const status = await fetchDesktopWorkerStatus();
        if (!cancelled) {
          setDesktopWorkerStatus(status);
        }
      } catch {
        // Non-fatal IPC probe failure
      }
    }
    void syncStatus();
    const bridge = getDesktopRunnerBridge();
    const unsubscribe = bridge?.onShortcut?.((ev) => {
      if (ev.action === 'emergency-stop' || ev.action === 'live-execution-changed') {
        void syncStatus();
      }
    });
    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, [fetchDesktopWorkerStatus]);

  const handleToggleDesktopRunner = useCallback(
    async (enable: boolean) => {
      const bridge = getDesktopRunnerBridge();
      if (!bridge?.setLiveExecution || togglingDesktopRunner) return;
      setTogglingDesktopRunner(true);
      try {
        await bridge.setLiveExecution(enable);
        await refreshDesktopWorkerStatus();
        onToast(
          enable
            ? 'Live PC Runner armed — Classic Outlook COM & Windows UIA ready (Ctrl+Shift+X emergency stop).'
            : 'Live PC Runner paused.'
        );
      } catch (err) {
        onToast(
          err instanceof Error
            ? err.message
            : 'Could not update Live PC Runner state.',
          true
        );
      } finally {
        setTogglingDesktopRunner(false);
      }
    },
    [onToast, refreshDesktopWorkerStatus, togglingDesktopRunner]
  );

  const defaultInputs = useMemo(
    () => buildDefaultInputs(agent.inputs),
    [agent.inputs]
  );
  const [inputOverrides, setInputOverrides] = useState<
    Record<string, string | boolean>
  >({});
  const inputValues = useMemo(
    () => ({ ...defaultInputs, ...inputOverrides }),
    [defaultInputs, inputOverrides]
  );
  const [runs, setRuns] = useState<AgentRun[]>([]);
  const [runsLoading, setRunsLoading] = useState(false);
  const [runsError, setRunsError] = useState<string | null>(null);
  const [runsReloadTick, setRunsReloadTick] = useState(0);
  const [runningNow, setRunningNow] = useState(false);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [approvalNote, setApprovalNote] = useState('');
  const [decidingApproval, setDecidingApproval] = useState(false);

  // Export State (keyed by agentId:version:format so agent edits invalidate automatically)
  const [selectedFormat, setSelectedFormat] =
    useState<ExportBundle['format']>('node_script');
  const [exportCache, setExportCache] = useState<Record<string, ExportBundle>>(
    {}
  );
  const [exportLoading, setExportLoading] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const exportCacheKey = `${agent.id}:${agent.version}:${selectedFormat}`;

  function openIdentityEditor() {
    setEditName(agent.name);
    setEditTagline(agent.tagline);
    setEditDescription(agent.description);
    setEditStatus(agent.status);
    setEditTriggerType(agent.trigger.type);
    setEditTriggerDesc(agent.trigger.description);
    setEditCron(agent.trigger.cronExpression ?? '');
    setEditRole(agent.persona.role);
    setEditTone(agent.persona.tone);
    setEditStyle(agent.persona.communicationStyle);
    setActiveTab('overview');
    setIsEditingIdentity(true);
  }

  // Fetch past runs whenever agent.id changes or retry is triggered
  useEffect(() => {
    let cancelled = false;
    async function loadRuns() {
      setRunsLoading(true);
      setRunsError(null);
      try {
        const list = await api.listAgentRuns(agent.id);
        if (!cancelled) {
          setRuns(list);
          setSelectedRunId((prev) =>
            prev && list.some((r) => r.id === prev)
              ? prev
              : (list[0]?.id ?? null)
          );
        }
      } catch (err) {
        if (!cancelled) {
          setRunsError(
            err instanceof Error
              ? err.message
              : 'Failed to load agent execution history.'
          );
        }
      } finally {
        if (!cancelled) setRunsLoading(false);
      }
    }
    void loadRuns();
    return () => {
      cancelled = true;
    };
  }, [agent.id, runsReloadTick]);

  // Fetch export bundle when switching to Export tab or changing format
  useEffect(() => {
    if (activeTab !== 'export') return;
    if (exportCache[exportCacheKey]) return;

    let cancelled = false;
    async function loadExport() {
      setExportLoading(true);
      try {
        const bundle = await api.exportAgent(agent.id, selectedFormat);
        if (!cancelled) {
          setExportCache((prev) => ({ ...prev, [exportCacheKey]: bundle }));
        }
      } catch (err) {
        if (!cancelled) {
          onToast(
            err instanceof Error ? err.message : 'Failed to generate export',
            true
          );
        }
      } finally {
        if (!cancelled) setExportLoading(false);
      }
    }
    void loadExport();
    return () => {
      cancelled = true;
    };
  }, [activeTab, selectedFormat, agent.id, exportCacheKey, exportCache, onToast]);

  const sortedBlueprint = useMemo(
    () => [...agent.blueprint].sort((a, b) => a.order - b.order),
    [agent.blueprint]
  );

  const approvalGateCount = useMemo(
    () => sortedBlueprint.filter((s) => s.requiresHumanApproval).length,
    [sortedBlueprint]
  );

  const activeRun = useMemo(
    () => runs.find((r) => r.id === selectedRunId) ?? runs[0] ?? null,
    [runs, selectedRunId]
  );

  const awaitingStep: RunStepLog | undefined = useMemo(
    () =>
      activeRun?.status === 'awaiting_approval'
        ? activeRun.steps.find((s) => s.status === 'awaiting_approval')
        : undefined,
    [activeRun]
  );

  const activeExportBundle = exportCache[exportCacheKey] ?? null;

  async function copyToClipboard(text: string, label: string, key?: string) {
    try {
      await navigator.clipboard.writeText(text);
      if (key) {
        setCopiedKey(key);
        window.setTimeout(() => setCopiedKey(null), 1800);
      }
      onToast(`Copied ${label} to clipboard.`);
    } catch {
      onToast('Clipboard access failed.', true);
    }
  }

  const configuringStep = useMemo(
    () =>
      configuringStepId
        ? sortedBlueprint.find((s) => s.id === configuringStepId) ?? null
        : null,
    [configuringStepId, sortedBlueprint]
  );

  async function handleSaveStepConfig(
    updatedStep: AgentBlueprintStep,
    boundConnector?: EnterpriseConnector
  ) {
    const nextBlueprint = agent.blueprint.map((s) =>
      s.id === updatedStep.id ? updatedStep : s
    );
    const nextTools = [...agent.tools];
    if (boundConnector) {
      const existingIdx = nextTools.findIndex(
        (t) =>
          t.connectorId === boundConnector.id ||
          (t.capability === updatedStep.capability && !t.connectorId)
      );
      const toolEntry = {
        id: existingIdx >= 0 ? nextTools[existingIdx].id : `tool_${boundConnector.id}`,
        name: boundConnector.name,
        capability: updatedStep.capability,
        description:
          boundConnector.description ||
          `Bound ${updatedStep.capability} API connector (${boundConnector.endpointUrl})`,
        connectorId: boundConnector.id,
        configSchema:
          existingIdx >= 0
            ? nextTools[existingIdx].configSchema
            : {
                endpointUrl: boundConnector.endpointUrl,
                authType: boundConnector.authType,
              },
        status:
          boundConnector.status === 'connected' || boundConnector.status === 'sandbox_live'
            ? ('ready' as const)
            : ('needs_config' as const),
        requiresApproval:
          updatedStep.requiresHumanApproval ||
          boundConnector.riskTier === 'HIGH_RISK_APPROVAL',
      };
      if (existingIdx >= 0) {
        nextTools[existingIdx] = toolEntry;
      } else {
        nextTools.push(toolEntry);
      }
    }

    const updatedAgent = await api.updateAgent(agent.id, {
      blueprint: nextBlueprint,
      tools: nextTools,
    });
    onAgentUpdated(updatedAgent);
    setConfiguringStepId(null);
    onToast(
      boundConnector
        ? `Bound step "${updatedStep.title}" to API "${boundConnector.name}".`
        : `Updated workflow step "${updatedStep.title}".`
    );
  }

  async function handleBlueprintChange(
    nextBlueprint: AgentBlueprintStep[],
    boundConnector?: EnterpriseConnector,
    toastMessage?: string
  ) {
    if (nextBlueprint.length === 0) {
      onToast('At least 1 step is required in the workflow.', true);
      return;
    }
    const normalized = nextBlueprint.map((s, idx) => ({
      ...s,
      order: idx + 1,
    }));
    const nextTools = [...agent.tools];
    if (boundConnector) {
      const boundStep = normalized.find(
        (s) => s.connectorId === boundConnector.id
      );
      const capability = boundStep?.capability ?? 'http.request';
      const existingIdx = nextTools.findIndex(
        (t) =>
          t.connectorId === boundConnector.id ||
          (t.capability === capability && !t.connectorId)
      );
      const toolEntry = {
        id:
          existingIdx >= 0
            ? nextTools[existingIdx].id
            : `tool_${boundConnector.id}`,
        name: boundConnector.name,
        capability,
        description:
          boundConnector.description ||
          `Bound ${capability} API connector (${boundConnector.endpointUrl})`,
        connectorId: boundConnector.id,
        configSchema:
          existingIdx >= 0
            ? nextTools[existingIdx].configSchema
            : {
                endpointUrl: boundConnector.endpointUrl,
                authType: boundConnector.authType,
              },
        status:
          boundConnector.status === 'connected' ||
          boundConnector.status === 'sandbox_live'
            ? ('ready' as const)
            : ('needs_config' as const),
        requiresApproval:
          Boolean(boundStep?.requiresHumanApproval) ||
          boundConnector.riskTier === 'HIGH_RISK_APPROVAL',
      };
      if (existingIdx >= 0) {
        nextTools[existingIdx] = toolEntry;
      } else {
        nextTools.push(toolEntry);
      }
    }

    try {
      const updatedAgent = await api.updateAgent(agent.id, {
        blueprint: normalized,
        ...(boundConnector ? { tools: nextTools } : {}),
      });
      onAgentUpdated(updatedAgent);
      if (toastMessage) {
        onToast(toastMessage);
      }
    } catch (err) {
      onToast(
        err instanceof Error
          ? err.message
          : 'Could not save workflow blueprint changes.',
        true
      );
    }
  }

  async function handleCopilotEditAgent(instruction: string) {
    const res = await api.copilotEditAgent(agent.id, instruction);
    onAgentUpdated(res.agent);
    if (res.changedStepId) {
      setSelectedBlueprintStepId(res.changedStepId);
    }
    onToast(
      res.demotedToDraft
        ? `${res.summary} (Reset to DRAFT for Four-Eyes re-approval.)`
        : res.summary
    );
    return {
      summary: res.summary,
      changedStepId: res.changedStepId,
      demotedToDraft: res.demotedToDraft,
    };
  }

  async function handleQuickStatusToggle(nextStatus: AgentSpec['status']) {
    try {
      const updated = await api.updateAgent(agent.id, { status: nextStatus });
      onAgentUpdated(updated);
      onToast(`Agent status set to ${nextStatus}.`);
    } catch (err) {
      onToast(
        err instanceof Error ? err.message : 'Failed to update status',
        true
      );
    }
  }

  async function handleSaveIdentity() {
    if (!editName.trim()) {
      onToast('Agent name cannot be empty.', true);
      return;
    }
    setSavingIdentity(true);
    try {
      const updated = await api.updateAgent(agent.id, {
        name: editName.trim(),
        tagline: editTagline.trim(),
        description: editDescription.trim(),
        status: editStatus,
        trigger: {
          ...agent.trigger,
          type: editTriggerType,
          description: editTriggerDesc.trim() || agent.trigger.description,
          cronExpression:
            editTriggerType === 'schedule'
              ? editCron.trim() || undefined
              : undefined,
        },
        persona: {
          role: editRole.trim() || agent.persona.role,
          tone: editTone.trim() || agent.persona.tone,
          communicationStyle:
            editStyle.trim() || agent.persona.communicationStyle,
        },
      });
      onAgentUpdated(updated);
      setIsEditingIdentity(false);
      onToast('Agent identity and configuration updated.');
    } catch (err) {
      onToast(
        err instanceof Error ? err.message : 'Failed to save agent identity',
        true
      );
    } finally {
      setSavingIdentity(false);
    }
  }

  async function handleSavePrompt() {
    if (!promptDraft.trim()) {
      onToast('System prompt cannot be empty.', true);
      return;
    }
    setSavingPrompt(true);
    try {
      const updated = await api.updateAgent(agent.id, {
        systemPrompt: promptDraft,
      });
      setPromptEdit(null);
      onAgentUpdated(updated);
      onToast('System prompt saved.');
    } catch (err) {
      onToast(
        err instanceof Error ? err.message : 'Failed to save system prompt',
        true
      );
    } finally {
      setSavingPrompt(false);
    }
  }

  async function handlePromoteAgent(targetEnvironment: AgentLifecycleStage) {
    setPromoting(true);
    setPromotionError(null);
    try {
      const promoted = await api.promoteAgent(agent.id, targetEnvironment);
      onAgentUpdated(promoted);
      onAgentPromoted?.(promoted);
      onToast(
        `Agent "${promoted.name}" promoted to ${targetEnvironment.toUpperCase()}.`
      );
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'Failed to promote agent';
      setPromotionError(msg);
      onToast(msg, true);
    } finally {
      setPromoting(false);
    }
  }

  async function executeAgentRun(
    modeToRun: 'dry_run' | 'live',
    switchToConsoleAfter = false
  ) {
    setRunningNow(true);
    setConfirmLiveRunOpen(false);
    setConfirmLiveRunSwitchToConsole(false);
    setApprovalNote('');
    let restoreOperatorAfterRun: ActiveOperator | null = null;
    try {
      // In local demo_hybrid mode only (NEVER in enforced mode), auto-activate & promote
      // draft/staging agents upon explicit Live Run confirmation using an independent
      // demo Checker/Admin (respecting ID-based Four-Eyes separation) and restore the user's operator.
      if (modeToRun === 'live' && isDemoMode) {
        const needsActivation = agent.status !== 'active';
        const needsPromotion = (agent.environment ?? 'draft') !== 'production';
        if (needsActivation || needsPromotion) {
          const prevOperator = getActiveOperator();
          const eligibleApprovers = DEMO_OPERATORS.filter(
            (op) => op.role === 'checker' || op.role === 'admin'
          );
          const orderedApprovers = [
            ...eligibleApprovers.filter(
              (op) => op.id !== prevOperator.id && op.name !== agent.createdBy
            ),
            ...eligibleApprovers.filter(
              (op) => op.id === prevOperator.id || op.name === agent.createdBy
            ),
          ];

          try {
            const firstApprover = orderedApprovers[0];
            if (firstApprover) {
              setActiveOperator(firstApprover);
              await api.demoSwitchUser(firstApprover.role).catch(() => {});
            }
            if (needsActivation) {
              const activated = await api.updateAgent(agent.id, { status: 'active' });
              onAgentUpdated(activated);
            }
            if (needsPromotion) {
              let promoted: AgentSpec | null = null;
              let lastPromoErr: unknown = null;
              for (const candidate of orderedApprovers) {
                try {
                  setActiveOperator(candidate);
                  await api.demoSwitchUser(candidate.role).catch(() => {});
                  promoted = await api.promoteAgent(agent.id, 'production');
                  break;
                } catch (err) {
                  lastPromoErr = err;
                }
              }
              if (!promoted) {
                throw lastPromoErr ?? new Error('Failed to promote local workflow to production.');
              }
              onAgentUpdated(promoted);
              onAgentPromoted?.(promoted);
            }
            if (prevOperator.role !== 'auditor') {
              setActiveOperator(prevOperator);
              await api.demoSwitchUser(prevOperator.role).catch(() => {});
            } else {
              restoreOperatorAfterRun = prevOperator;
            }
          } catch (promoErr) {
            setActiveOperator(prevOperator);
            if (prevOperator.id !== 'usr_unauthenticated') {
              await api.demoSwitchUser(prevOperator.role).catch(() => {});
            }
            throw promoErr;
          }
        }
      }

      // If running inside Electron Desktop, auto-arm the local PC worker before Live Execution
      if (modeToRun === 'live') {
        const bridge = getDesktopRunnerBridge();
        if (
          bridge?.setLiveExecution &&
          (!desktopWorkerStatus?.liveExecutionEnabled ||
            desktopWorkerStatus.emergencyStopActive)
        ) {
          await bridge.setLiveExecution(true).catch(() => {});
          await refreshDesktopWorkerStatus();
        }
      }

      const parsedInputs = parseInputValuesForRun(agent.inputs, inputValues);
      const run = await api.runAgent(agent.id, {
        mode: modeToRun,
        inputs: parsedInputs,
      });
      setRuns((prev) => [run, ...prev.filter((r) => r.id !== run.id)]);
      setSelectedRunId(run.id);
      if (switchToConsoleAfter) {
        setActiveTab('console');
      }
      await onRunMutated?.();
      if (run.status === 'awaiting_approval') {
        onToast(
          'Execution paused at Maker-Checker Approval Gate — review and countersign below or in the Approval Queue.'
        );
      } else if (run.status === 'completed') {
        onToast(
          modeToRun === 'live'
            ? 'Live execution completed!'
            : 'Safe dry-run completed.'
        );
      } else {
        onToast(`Workflow run finished with status: ${run.status}.`);
      }
    } catch (err) {
      onToast(
        err instanceof Error ? err.message : 'Failed to execute agent',
        true
      );
    } finally {
      if (restoreOperatorAfterRun) {
        setActiveOperator(restoreOperatorAfterRun);
        if (restoreOperatorAfterRun.id !== 'usr_unauthenticated') {
          await api.demoSwitchUser(restoreOperatorAfterRun.role).catch(() => {});
        }
      }
      setRunningNow(false);
    }
  }

  function handleRunAgentClick() {
    if (runningNow) return;
    if (runMode === 'live') {
      setConfirmLiveRunSwitchToConsole(false);
      setConfirmLiveRunOpen(true);
      return;
    }
    void executeAgentRun('dry_run');
  }

  function handleOverviewRunLiveClick() {
    if (runningNow) return;
    setRunMode('live');
    setConfirmLiveRunSwitchToConsole(true);
    setConfirmLiveRunOpen(true);
  }

  function handleOverviewDryRunClick() {
    if (runningNow) return;
    setRunMode('dry_run');
    void executeAgentRun('dry_run', true);
  }

  async function handleApprovalDecision(approved: boolean) {
    if (!activeRun) return;
    setDecidingApproval(true);
    try {
      const note = approvalNote.trim() || undefined;
      const updatedRun = await api.decideApproval(
        agent.id,
        activeRun.id,
        isDemoAuthMode()
          ? {
              approved,
              note,
              approverRole: activeOperator.role,
              approverName: activeOperator.name,
            }
          : { approved, note }
      );
      setRuns((prev) =>
        prev.map((r) => (r.id === updatedRun.id ? updatedRun : r))
      );
      setApprovalNote('');
      await onRunMutated?.();
      if (approved) {
        onToast(
          updatedRun.status === 'awaiting_approval'
            ? 'Countersigned! Execution advanced to the next Maker-Checker gate.'
            : activeRun.mode === 'live'
              ? 'Approved & Released! Live connected systems updated.'
              : 'Approved! Agent resumed and completed execution.'
        );
      } else {
        onToast('Rejected — agent execution halted safely.');
      }
    } catch (err) {
      onToast(
        err instanceof Error ? err.message : 'Failed to record approval decision',
        true
      );
    } finally {
      setDecidingApproval(false);
    }
  }

  function handleDownloadBundle(bundle: ExportBundle) {
    const blob = new Blob([bundle.content], { type: bundle.mimeType });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = bundle.filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    // Delay revocation so browsers have time to initiate the download stream.
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    onToast(`Downloaded ${bundle.filename}`);
  }

  const currentEnv: AgentLifecycleStage = agent.environment ?? 'draft';
  const isMakerOrAuditor =
    activeOperator.role === 'maker' || activeOperator.role === 'auditor';

  const connectorById = useMemo(() => {
    const map = new Map<string, EnterpriseConnector>();
    for (const c of connectors) {
      map.set(c.id, c);
    }
    return map;
  }, [connectors]);

  function handleSelectGraphStep(step: AgentBlueprintStep) {
    setSelectedBlueprintStepId(step.id);
  }

  function handleExternalRunTriggered(run: AgentRun) {
    setRuns((prev) => [run, ...prev.filter((r) => r.id !== run.id)]);
    setSelectedRunId(run.id);
    void onRunMutated?.();
  }

  function handleOpenRunInConsole(runId: string) {
    setSelectedRunId(runId);
    setActiveTab('console');
  }

  function renderDesktopRunnerStrip() {
    if (!desktopBridge) return null;
    const isArmed = Boolean(
      desktopWorkerStatus?.liveExecutionEnabled &&
        !desktopWorkerStatus.emergencyStopActive
    );
    const isEmergencyStopped = Boolean(desktopWorkerStatus?.emergencyStopActive);
    const isWindows =
      desktopWorkerStatus?.outlookComSupported ||
      desktopWorkerStatus?.platform === 'win32' ||
      desktopBridge.platform === 'win32';

    return (
      <section
        id="desktop-runner-status-strip"
        className={`desktop-runner-strip ${
          isEmergencyStopped
            ? 'is-stopped'
            : isArmed
              ? 'is-ready'
              : 'is-paused'
        }`}
        aria-label="Windows Desktop Live Runner status"
      >
        <div className="desktop-runner-strip-left">
          <span
            className={`desktop-runner-led ${
              isEmergencyStopped
                ? 'is-stopped'
                : isArmed
                  ? 'is-ready'
                  : 'is-paused'
            }`}
            aria-hidden="true"
          />
          <Monitor size={15} />
          <div className="desktop-runner-copy">
            <div className="desktop-runner-title-row">
              <strong>Live PC Runner</strong>
              <span
                className={`tag ${
                  isEmergencyStopped
                    ? 'tag-signal'
                    : isArmed
                      ? 'tag-ready'
                      : 'tag-amber'
                }`}
              >
                {isEmergencyStopped
                  ? 'Emergency Stopped'
                  : isArmed
                    ? 'Ready on This PC'
                    : 'Paused'}
              </span>
              {desktopWorkerStatus?.workerPollingActive && isArmed && (
                <span className="tag mono">Polling Active</span>
              )}
            </div>
            <span className="desktop-runner-desc">
              {isWindows
                ? 'Classic Outlook COM + Windows UIA local execution · Kill switch: Ctrl+Shift+X'
                : 'Local Desktop Worker execution · Kill switch: Ctrl+Shift+X'}
            </span>
          </div>
        </div>

        <div className="desktop-runner-actions">
          {isArmed ? (
            <button
              id="btn-pause-desktop-runner"
              type="button"
              className="btn btn-sm"
              disabled={togglingDesktopRunner}
              onClick={() => void handleToggleDesktopRunner(false)}
            >
              {togglingDesktopRunner ? (
                <span className="spinner" />
              ) : (
                <Pause size={13} />
              )}
              <span>Pause PC Runner</span>
            </button>
          ) : (
            <button
              id="btn-enable-desktop-runner"
              type="button"
              className="btn btn-sm btn-ready"
              disabled={togglingDesktopRunner}
              onClick={() => void handleToggleDesktopRunner(true)}
            >
              {togglingDesktopRunner ? (
                <span className="spinner" />
              ) : (
                <Zap size={13} />
              )}
              <span>
                {isEmergencyStopped
                  ? 'Re-Arm Live PC Runner'
                  : 'Enable Live PC Runner'}
              </span>
            </button>
          )}
        </div>
      </section>
    );
  }

  return (
    <div className="forge-stage">
      {/* Executive Agent Dossier Header */}
      <section className="dossier-header" aria-label="AI Agent Dossier">
        <div className="dossier-header-main">
          <div className="dossier-identity">
            <div
              className="agent-monogram"
              style={{ backgroundColor: agent.avatarColor }}
              aria-hidden="true"
            >
              {agent.avatarInitials}
            </div>
            <div className="dossier-title-block">
              <div className="dossier-name-row">
                <h1 className="dossier-name">{agent.name}</h1>
                <span className="dossier-codename">{agent.codename}</span>
                <span className="tag tag-slate">
                  {formatArchetypeLabel(agent.archetype)}
                </span>
                <span className="tag">v{agent.version}</span>
                <span
                  className={`tag mono ${
                    currentEnv === 'production'
                      ? 'tag-ready'
                      : currentEnv === 'staging'
                        ? 'tag-amber'
                        : 'tag-slate'
                  }`}
                >
                  {currentEnv.toUpperCase()}
                </span>
                <select
                  aria-label="Agent status"
                  className="select"
                  style={{
                    width: 'auto',
                    padding: '3px 9px',
                    fontSize: '0.74rem',
                    fontWeight: 600,
                  }}
                  value={agent.status}
                  onChange={(e) =>
                    void handleQuickStatusToggle(
                      e.target.value as AgentSpec['status']
                    )
                  }
                >
                  <option value="active">Active</option>
                  <option value="paused">Paused</option>
                  <option value="draft">Draft</option>
                </select>
              </div>
              <p className="dossier-tagline">{agent.tagline}</p>
              <div className="dossier-meta-strip">
                <span className="tag tag-slate">
                  Platform: {agent.targetPlatform}
                </span>
                <span className="tag">
                  {sortedBlueprint.length} Blueprint Steps
                </span>
                <span className="tag">{agent.tools.length} Tool Bindings</span>
                {approvalGateCount > 0 && (
                  <span className="tag tag-amber">
                    <ShieldAlert size={12} />
                    {approvalGateCount} Maker-Checker Gate
                    {approvalGateCount > 1 ? 's' : ''}
                  </span>
                )}
                {session && (
                  <span className="tag">Source: {session.title}</span>
                )}
              </div>
            </div>
          </div>

          <div className="dossier-header-actions">
            {onBackToInterview && (
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={onBackToInterview}
              >
                <ArrowLeft size={14} />
                AI Questions
              </button>
            )}
            <button
              id="btn-agent-edit-identity"
              type="button"
              className="btn btn-sm"
              onClick={() => {
                if (isEditingIdentity) {
                  setIsEditingIdentity(false);
                } else {
                  openIdentityEditor();
                }
              }}
            >
              <Edit3 size={14} />
              {isEditingIdentity ? 'Close Editor' : 'Edit'}
            </button>
            <button
              id="btn-agent-open-console"
              type="button"
              className="btn btn-sm btn-ready"
              onClick={() => setActiveTab('console')}
            >
              <Play size={14} />
              Run &amp; Replay
            </button>
            <button
              id="btn-agent-open-export"
              type="button"
              className="btn btn-sm btn-primary"
              onClick={() => setActiveTab('export')}
            >
              <Download size={14} />
              Export
            </button>
          </div>
        </div>

        {/* Organized 7 Tabs: Primary Workspace Tabs + Compact Secondary Tools */}
        <div className="dossier-tabs" role="tablist">
          <div className="dossier-tabs-primary">
            <button
              id="agent-tab-overview"
              type="button"
              role="tab"
              aria-selected={activeTab === 'overview'}
              className={`dossier-tab is-primary-tab ${
                activeTab === 'overview' ? 'is-active' : ''
              }`}
              onClick={() => setActiveTab('overview')}
            >
              <Layers size={14} />
              Workflow &amp; Overview
            </button>
            <button
              id="agent-tab-console"
              type="button"
              role="tab"
              aria-selected={activeTab === 'console'}
              className={`dossier-tab is-primary-tab ${
                activeTab === 'console' ? 'is-active' : ''
              }`}
              onClick={() => setActiveTab('console')}
            >
              <Terminal size={14} />
              Run &amp; Live Replay
              {runs.some((r) => r.status === 'awaiting_approval') && (
                <span className="tag tag-amber" style={{ marginLeft: 4 }}>
                  Approval Pending
                </span>
              )}
            </button>
          </div>

          <span className="dossier-tabs-divider" aria-hidden="true" />

          <div className="dossier-tabs-secondary" aria-label="Additional tools">
            <button
              id="agent-tab-chat"
              type="button"
              role="tab"
              aria-selected={activeTab === 'chat'}
              className={`dossier-tab is-secondary-tab ${
                activeTab === 'chat' ? 'is-active' : ''
              }`}
              onClick={() => setActiveTab('chat')}
            >
              <MessageSquare size={13} />
              Chat
            </button>
            <button
              id="agent-tab-triggers"
              type="button"
              role="tab"
              aria-selected={activeTab === 'triggers'}
              className={`dossier-tab is-secondary-tab ${
                activeTab === 'triggers' ? 'is-active' : ''
              }`}
              onClick={() => setActiveTab('triggers')}
            >
              <Webhook size={13} />
              Triggers
            </button>
            <button
              id="agent-tab-knowledge"
              type="button"
              role="tab"
              aria-selected={activeTab === 'knowledge'}
              className={`dossier-tab is-secondary-tab ${
                activeTab === 'knowledge' ? 'is-active' : ''
              }`}
              onClick={() => setActiveTab('knowledge')}
            >
              <BookOpen size={13} />
              Knowledge
            </button>
            <button
              id="agent-tab-prompt"
              type="button"
              role="tab"
              aria-selected={activeTab === 'prompt'}
              className={`dossier-tab is-secondary-tab ${
                activeTab === 'prompt' ? 'is-active' : ''
              }`}
              onClick={() => setActiveTab('prompt')}
            >
              <FileText size={13} />
              Prompt
            </button>
            <button
              id="agent-tab-export"
              type="button"
              role="tab"
              aria-selected={activeTab === 'export'}
              className={`dossier-tab is-secondary-tab ${
                activeTab === 'export' ? 'is-active' : ''
              }`}
              onClick={() => setActiveTab('export')}
            >
              <FileCode2 size={13} />
              Export
            </button>
          </div>
        </div>
      </section>

      {/* TAB: CHAT & COPILOT */}
      {activeTab === 'chat' && (
        <AgentChatPanel
          agent={agent}
          onRunTriggered={handleExternalRunTriggered}
          onOpenRunConsole={handleOpenRunInConsole}
          onToast={onToast}
        />
      )}

      {/* TAB: KNOWLEDGE & MEMORY */}
      {activeTab === 'knowledge' && (
        <AgentKnowledgeMemoryPanel agent={agent} onToast={onToast} />
      )}

      {/* TAB: TRIGGERS & WEBHOOKS */}
      {activeTab === 'triggers' && (
        <AgentTriggersPanel
          key={agent.id}
          agent={agent}
          onAgentUpdated={onAgentUpdated}
          onRunTriggered={handleExternalRunTriggered}
          onOpenRunConsole={handleOpenRunInConsole}
          onToast={onToast}
        />
      )}

      {/* TAB 1: WORKFLOW & OVERVIEW */}
      {activeTab === 'overview' && (
        <>
          {renderDesktopRunnerStrip()}

          {/* Enterprise Lifecycle Promotion Bar */}
          <section
            className="lifecycle-bar"
            aria-label="Agent Lifecycle Promotion"
          >
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div className="lifecycle-track">
                <span
                  className={`lifecycle-node ${
                    currentEnv === 'draft'
                      ? 'is-current'
                      : 'is-passed'
                  }`}
                >
                  {currentEnv !== 'draft' && <Check size={12} />}
                  01 Draft
                </span>
                <span className="lifecycle-sep">→</span>
                <span
                  className={`lifecycle-node ${
                    currentEnv === 'staging'
                      ? 'is-current'
                      : currentEnv === 'production'
                        ? 'is-passed'
                        : ''
                  }`}
                >
                  {currentEnv === 'production' && <Check size={12} />}
                  02 Staging
                </span>
                <span className="lifecycle-sep">→</span>
                <span
                  className={`lifecycle-node ${
                    currentEnv === 'production' ? 'is-current is-prod' : ''
                  }`}
                >
                  {currentEnv === 'production' && <ShieldCheck size={12} />}
                  03 Production
                </span>
              </div>
              <div
                style={{
                  fontSize: 'var(--text-xs)',
                  color: 'var(--ink-muted)',
                  display: 'flex',
                  gap: 10,
                  flexWrap: 'wrap',
                }}
              >
                <span>
                  Operator:{' '}
                  <strong>
                    {activeOperator.name} ({activeOperator.role.toUpperCase()})
                  </strong>
                </span>
                {agent.createdBy && <span>· Forged by {agent.createdBy}</span>}
                {agent.approvedBy && (
                  <span>· Prod Certified by {agent.approvedBy}</span>
                )}
              </div>
              {promotionError && (
                <div
                  style={{
                    fontSize: 'var(--text-xs)',
                    color: 'var(--accent-signal)',
                    fontWeight: 600,
                  }}
                >
                  {promotionError}
                </div>
              )}
            </div>

            <div className="lifecycle-actions">
              {currentEnv === 'draft' && (
                <button
                  id="btn-promote-staging"
                  type="button"
                  className="btn btn-sm btn-primary"
                  disabled={promoting}
                  onClick={() => void handlePromoteAgent('staging')}
                >
                  {promoting ? (
                    <span className="spinner" />
                  ) : (
                    <ArrowUpRight size={14} />
                  )}
                  Promote to Staging
                </button>
              )}

              {currentEnv === 'staging' && (
                <>
                  {isMakerOrAuditor && onSwitchToChecker && (
                    <button
                      id="btn-promote-switch-checker"
                      type="button"
                      className="btn btn-sm"
                      onClick={onSwitchToChecker}
                    >
                      <UserCheck size={13} />
                      Switch to VP Checker
                    </button>
                  )}
                  <button
                    id="btn-promote-production"
                    type="button"
                    className="btn btn-sm btn-ready"
                    disabled={promoting}
                    onClick={() => void handlePromoteAgent('production')}
                  >
                    {promoting ? (
                      <span className="spinner" />
                    ) : (
                      <Rocket size={14} />
                    )}
                    Promote to Production
                  </button>
                </>
              )}

              {currentEnv === 'production' && (
                <span className="tag tag-ready">
                  <ShieldCheck size={13} />
                  Production Certified · Echoform Workforce
                </span>
              )}
            </div>
          </section>

          {isEditingIdentity && (
            <section className="panel" aria-label="Edit agent identity">
              <div className="panel-header">
                <div>
                  <h2 className="panel-title">Edit Agent Identity & Trigger</h2>
                  <p className="panel-subtitle">
                    Updates apply immediately to blueprint exports and live runs.
                  </p>
                </div>
              </div>
              <div className="panel-body">
                <div className="identity-editor-grid">
                  <label className="field">
                    <span className="field-label">Agent Name</span>
                    <input
                      type="text"
                      className="input"
                      value={editName}
                      onChange={(e) => setEditName(e.target.value)}
                    />
                  </label>

                  <label className="field">
                    <span className="field-label">Status</span>
                    <select
                      className="select"
                      value={editStatus}
                      onChange={(e) =>
                        setEditStatus(e.target.value as AgentSpec['status'])
                      }
                    >
                      <option value="active">Active</option>
                      <option value="paused">Paused</option>
                      <option value="draft">Draft</option>
                    </select>
                  </label>

                  <label className="field identity-editor-full">
                    <span className="field-label">Tagline</span>
                    <input
                      type="text"
                      className="input"
                      value={editTagline}
                      onChange={(e) => setEditTagline(e.target.value)}
                    />
                  </label>

                  <label className="field identity-editor-full">
                    <span className="field-label">Executive Description</span>
                    <textarea
                      className="textarea"
                      rows={2}
                      value={editDescription}
                      onChange={(e) => setEditDescription(e.target.value)}
                    />
                  </label>

                  <label className="field">
                    <span className="field-label">Trigger Type</span>
                    <select
                      className="select"
                      value={editTriggerType}
                      onChange={(e) =>
                        setEditTriggerType(
                          e.target.value as AgentTrigger['type']
                        )
                      }
                    >
                      {TRIGGER_TYPES.map((t) => (
                        <option key={t.value} value={t.value}>
                          {t.label}
                        </option>
                      ))}
                    </select>
                  </label>

                  <label className="field">
                    <span className="field-label">
                      Cron Expression{' '}
                      <span style={{ fontWeight: 400 }}>(for schedules)</span>
                    </span>
                    <input
                      type="text"
                      className="input mono"
                      placeholder="e.g. 0 9 * * 1-5"
                      value={editCron}
                      onChange={(e) => setEditCron(e.target.value)}
                      disabled={editTriggerType !== 'schedule'}
                    />
                  </label>

                  <label className="field identity-editor-full">
                    <span className="field-label">Trigger Description</span>
                    <input
                      type="text"
                      className="input"
                      value={editTriggerDesc}
                      onChange={(e) => setEditTriggerDesc(e.target.value)}
                    />
                  </label>

                  <label className="field">
                    <span className="field-label">Persona Role</span>
                    <input
                      type="text"
                      className="input"
                      value={editRole}
                      onChange={(e) => setEditRole(e.target.value)}
                    />
                  </label>

                  <label className="field">
                    <span className="field-label">Persona Tone</span>
                    <input
                      type="text"
                      className="input"
                      value={editTone}
                      onChange={(e) => setEditTone(e.target.value)}
                    />
                  </label>

                  <label className="field identity-editor-full">
                    <span className="field-label">Communication Style</span>
                    <input
                      type="text"
                      className="input"
                      value={editStyle}
                      onChange={(e) => setEditStyle(e.target.value)}
                    />
                  </label>
                </div>

                <div className="identity-editor-actions">
                  <button
                    type="button"
                    className="btn btn-ghost"
                    onClick={() => setIsEditingIdentity(false)}
                    disabled={savingIdentity}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => void handleSaveIdentity()}
                    disabled={savingIdentity}
                  >
                    {savingIdentity ? (
                      <span className="spinner" />
                    ) : (
                      <Save size={14} />
                    )}
                    Save Changes
                  </button>
                </div>
              </div>
            </section>
          )}

          {/* Prominent Full-Width Interactive Horizontal Workflow Studio */}
          <section className="panel" aria-label="Interactive workflow canvas studio">
            <div className="panel-header">
              <div>
                <h2 className="panel-title">Interactive Workflow Studio</h2>
                <p className="panel-subtitle">
                  Connect Outlook COM or REST APIs in 1 click, insert steps on any
                  wire, reorder visually, or ask Setup Copilot to edit the flow.
                </p>
              </div>
              <span className="tag mono">
                {sortedBlueprint.length} ordered steps
              </span>
            </div>
            <div className="panel-body" style={{ padding: 14 }}>
              <VisualBlueprintGraph
                agent={agent}
                session={session}
                connectors={connectors}
                activeRun={activeRun}
                selectedStepId={selectedBlueprintStepId}
                onSelectStep={handleSelectGraphStep}
                onConfigureStep={(step) => setConfiguringStepId(step.id)}
                onBlueprintChange={handleBlueprintChange}
                onCopilotEdit={handleCopilotEditAgent}
                onConnectorsChanged={onConnectorsChanged}
                onOpenRunConsole={handleOpenRunInConsole}
                onToast={onToast}
              />
            </div>
          </section>

          <div className="dossier-overview-grid">
            {/* Left Primary Column: Execution Blueprint Details */}
            <div className="dossier-column">
              <section className="panel">
                <div className="panel-header">
                  <div>
                    <h2 className="panel-title">Execution Blueprint</h2>
                    <p className="panel-subtitle">
                      Deterministic step-by-step plan synthesized from screen
                      observations, voice intent, and interview rules.
                    </p>
                  </div>
                  <span className="tag">
                    {sortedBlueprint.length} ordered steps
                  </span>
                </div>
                <div className="panel-body">
                  {agent.description && (
                    <p
                      style={{
                        fontSize: 'var(--text-sm)',
                        color: 'var(--ink-secondary)',
                        marginBottom: 16,
                        lineHeight: 1.55,
                      }}
                    >
                      {agent.description}
                    </p>
                  )}

                  <div className="blueprint-flow">
                    {sortedBlueprint.map((step) => {
                      const capMeta = CAPABILITY_META[step.capability] ?? {
                        label: step.capability,
                        tagClass: '',
                      };
                      const paramEntries = Object.entries(
                        step.actionParams ?? {}
                      );
                      const isSelected = selectedBlueprintStepId === step.id;
                      const isApiBound =
                        (step.capability === 'http.request' ||
                          step.capability === 'mcp.call') &&
                        Boolean(step.connectorId);

                      return (
                        <article
                          key={step.id}
                          id={`blueprint-step-${step.id}`}
                          className={`blueprint-step ${
                            step.requiresHumanApproval ? 'has-approval' : ''
                          } ${isSelected ? 'is-selected' : ''}`}
                          onClick={() => setSelectedBlueprintStepId(step.id)}
                        >
                          <div className="blueprint-step-num">
                            {String(step.order).padStart(2, '0')}
                          </div>

                          <div className="blueprint-step-body">
                            <div className="blueprint-step-top">
                              <h3 className="blueprint-step-title">
                                {step.title}
                              </h3>
                              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                                <span className={`tag ${capMeta.tagClass}`}>
                                  <CapabilityIcon capability={step.capability} />
                                  {capMeta.label}
                                </span>
                                <button
                                  id={`btn-step-connect-api-${step.id}`}
                                  type="button"
                                  className={`bp-configure-btn ${isApiBound ? 'is-bound' : ''}`}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setConfiguringStepId(step.id);
                                  }}
                                >
                                  <Plug size={11} />
                                  {isApiBound ? 'Edit API' : 'Connect API / Edit'}
                                </button>
                              </div>
                            </div>

                            <p className="blueprint-step-desc">
                              {step.description}
                            </p>

                            <div className="blueprint-meta-row">
                              <span className="mono">{step.capability}</span>
                              <span>·</span>
                              <span>On error: {step.onError}</span>
                              <span>·</span>
                              <span>Max retries: {step.maxRetries}</span>
                              {step.condition && (
                                <span className="tag tag-slate">
                                  If: {step.condition}
                                </span>
                              )}
                            </div>

                            {paramEntries.length > 0 && (
                              <div className="blueprint-params">
                                {paramEntries.map(([k, v]) => (
                                  <span
                                    key={k}
                                    className="param-pill"
                                    title={`${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`}
                                  >
                                    {k}:{' '}
                                    {typeof v === 'string'
                                      ? v
                                      : JSON.stringify(v)}
                                  </span>
                                ))}
                              </div>
                            )}

                            {step.requiresHumanApproval && (
                              <div className="approval-gate-strip">
                                <ShieldAlert
                                  size={16}
                                  style={{ flexShrink: 0, marginTop: 1 }}
                                />
                                <div>
                                  <strong>Maker-Checker Approval Gate</strong>
                                  {step.approvalPrompt ||
                                    'Execution pauses here until a human reviewer inspects the preview artifact and approves.'}
                                </div>
                              </div>
                            )}
                          </div>
                        </article>
                      );
                    })}
                  </div>
                </div>
              </section>

              {/* Edge Case Rules & Success Criteria */}
              {(agent.edgeCaseRules.length > 0 ||
                agent.successCriteria.length > 0) && (
                <section className="panel">
                  <div className="panel-header">
                    <h2 className="panel-title">
                      Edge Case Rules & Success Criteria
                    </h2>
                  </div>
                  <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
                    {agent.edgeCaseRules.length > 0 && (
                      <div>
                        <h3 className="field-label" style={{ marginBottom: 8 }}>
                          Exception & Edge Case Handling
                        </h3>
                        <div className="spec-list">
                          {agent.edgeCaseRules.map((rule, idx) => (
                            <div key={idx} className="edge-rule-item">
                              <span className="edge-rule-if">
                                When: {rule.condition}
                              </span>
                              <span className="edge-rule-then">
                                Action: {rule.action}
                              </span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {agent.successCriteria.length > 0 && (
                      <div>
                        <h3 className="field-label" style={{ marginBottom: 8 }}>
                          Definition of Done / Success Criteria
                        </h3>
                        <ul className="bullet-list">
                          {agent.successCriteria.map((item, idx) => (
                            <li key={idx} className="bullet-item">
                              <CheckCircle2
                                size={15}
                                className="bullet-icon"
                              />
                              <span>{item}</span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </div>
                </section>
              )}
            </div>

            {/* Right Column: Prominent Run Workflow Quick-Action Card + Tools & Details */}
            <div className="dossier-column">
              <section
                id="overview-quick-run-card"
                className="panel quick-run-card"
                aria-label="Run workflow quick actions"
              >
                <div className="panel-header">
                  <div>
                    <h2 className="panel-title">Run Workflow</h2>
                    <p className="panel-subtitle">
                      Execute live on this PC / connected APIs, or preview with a safe dry-run.
                    </p>
                  </div>
                  <span className="tag tag-ready">Step 3</span>
                </div>
                <div className="panel-body">
                  {agent.inputs.length > 0 && (
                    <div className="quick-run-inputs">
                      {agent.inputs.map((inp) => (
                        <div key={inp.name} className="field">
                          <label
                            className="field-label"
                            htmlFor={`overview-input-${inp.name}`}
                          >
                            {inp.label}
                            {inp.required ? ' *' : ''}
                          </label>
                          {inp.type === 'boolean' ? (
                            <label className="checkbox-row">
                              <input
                                id={`overview-input-${inp.name}`}
                                type="checkbox"
                                checked={Boolean(inputValues[inp.name])}
                                onChange={(e) =>
                                  setInputOverrides((prev) => ({
                                    ...prev,
                                    [inp.name]: e.target.checked,
                                  }))
                                }
                              />
                              <span>{inp.description}</span>
                            </label>
                          ) : (
                            <input
                              id={`overview-input-${inp.name}`}
                              type={
                                inp.type === 'number'
                                  ? 'number'
                                  : inp.type === 'secret'
                                    ? 'password'
                                    : 'text'
                              }
                              className="input"
                              placeholder={inp.exampleValue || inp.description}
                              value={String(inputValues[inp.name] ?? '')}
                              onChange={(e) =>
                                setInputOverrides((prev) => ({
                                  ...prev,
                                  [inp.name]: e.target.value,
                                }))
                              }
                            />
                          )}
                        </div>
                      ))}
                    </div>
                  )}

                  <div className="quick-run-actions">
                    <button
                      id="btn-overview-run-live"
                      type="button"
                      className="btn btn-signal btn-lg"
                      style={{ flex: 1 }}
                      disabled={runningNow}
                      onClick={handleOverviewRunLiveClick}
                    >
                      {runningNow && runMode === 'live' ? (
                        <>
                          <span className="spinner" />
                          <span>Running Live…</span>
                        </>
                      ) : (
                        <>
                          <Zap size={15} />
                          <span>Run Live</span>
                        </>
                      )}
                    </button>

                    <button
                      id="btn-overview-run-dry"
                      type="button"
                      className="btn btn-ready"
                      disabled={runningNow}
                      onClick={handleOverviewDryRunClick}
                    >
                      {runningNow && runMode === 'dry_run' ? (
                        <>
                          <span className="spinner" />
                          <span>Testing…</span>
                        </>
                      ) : (
                        <>
                          <Play size={14} />
                          <span>Dry-Run</span>
                        </>
                      )}
                    </button>
                  </div>

                  {runs.length > 0 && (
                    <div className="quick-run-last-row">
                      <span className="quick-run-last-meta">
                        Last run:{' '}
                        <strong>{formatRunStatus(runs[0].status).label}</strong> ·{' '}
                        {runs[0].mode === 'live' ? 'LIVE' : 'DRY-RUN'}
                      </span>
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost"
                        onClick={() => handleOpenRunInConsole(runs[0].id)}
                      >
                        View Live Replay →
                      </button>
                    </div>
                  )}
                </div>
              </section>

              <section className="panel">
                <div className="panel-header">
                  <h2 className="panel-title">Trigger & Persona</h2>
                  <span className="tag">
                    {agent.trigger.enabled ? 'Enabled' : 'Disabled'}
                  </span>
                </div>
                <div className="panel-body">
                  <div className="spec-list">
                    <div className="spec-row">
                      <div className="spec-row-head">
                        <span className="spec-row-title">Trigger</span>
                        <span className="tag tag-slate">
                          {agent.trigger.type}
                        </span>
                      </div>
                      <p className="spec-row-desc">
                        {agent.trigger.description}
                      </p>
                      {agent.trigger.cronExpression && (
                        <code style={{ fontSize: '0.75rem', marginTop: 2 }}>
                          cron: {agent.trigger.cronExpression}
                        </code>
                      )}
                    </div>

                    <div className="spec-row">
                      <span className="spec-row-title">
                        {agent.persona.role}
                      </span>
                      <p className="spec-row-desc">
                        <strong>Tone:</strong> {agent.persona.tone}
                      </p>
                      <p className="spec-row-desc">
                        <strong>Style:</strong>{' '}
                        {agent.persona.communicationStyle}
                      </p>
                    </div>
                  </div>
                </div>
              </section>

              <section className="panel">
                <div className="panel-header">
                  <h2 className="panel-title">Connected Apps & Tools</h2>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <span className="tag">{agent.tools.length}</span>
                    {onOpenConnectors && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={onOpenConnectors}
                      >
                        <Plug size={12} />
                        Manage APIs
                      </button>
                    )}
                  </div>
                </div>
                <div className="panel-body">
                  <div className="spec-list">
                    {agent.tools.map((tool) => {
                      const boundConnector = tool.connectorId
                        ? connectorById.get(tool.connectorId)
                        : undefined;
                      return (
                        <div key={tool.id} className="spec-row">
                          <div className="spec-row-head">
                            <span className="spec-row-title">
                              <Wrench
                                size={12}
                                style={{ marginRight: 6, verticalAlign: -1 }}
                              />
                              {tool.name}
                            </span>
                            {boundConnector ? (
                              <span
                                className={`ent-status-pill is-${boundConnector.status}`}
                              >
                                <span
                                  className={`ent-led is-${boundConnector.status}`}
                                />
                                {boundConnector.status === 'sandbox_live'
                                  ? 'LIVE'
                                  : boundConnector.status}
                              </span>
                            ) : (
                              <span
                                className={`tag ${
                                  tool.status === 'ready'
                                    ? 'tag-ready'
                                    : tool.status === 'needs_config'
                                      ? 'tag-amber'
                                      : ''
                                }`}
                              >
                                {tool.status}
                              </span>
                            )}
                          </div>
                          <p className="spec-row-desc">{tool.description}</p>
                          <div className="blueprint-meta-row">
                            <span className="mono">{tool.capability}</span>
                            {tool.requiresApproval && (
                              <span className="tag tag-amber">
                                Requires Approval
                              </span>
                            )}
                          </div>
                          {boundConnector && (
                            <span
                              className="param-pill"
                              title={boundConnector.vaultSecretPath}
                            >
                              {boundConnector.name} ·{' '}
                              {boundConnector.vaultSecretPath}
                            </span>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              </section>

              <section className="panel">
                <div className="panel-header">
                  <h2 className="panel-title">Typed Inputs</h2>
                  <span className="tag">{agent.inputs.length}</span>
                </div>
                <div className="panel-body">
                  {agent.inputs.length === 0 ? (
                    <p className="spec-row-desc">
                      No external inputs required; runs self-contained.
                    </p>
                  ) : (
                    <div className="spec-list">
                      {agent.inputs.map((inp) => (
                        <div key={inp.name} className="spec-row">
                          <div className="spec-row-head">
                            <span className="spec-row-title">{inp.label}</span>
                            <div style={{ display: 'flex', gap: 5 }}>
                              <span className="tag mono">{inp.type}</span>
                              {inp.required && (
                                <span className="tag tag-amber">Required</span>
                              )}
                            </div>
                          </div>
                          <span className="mono" style={{ fontSize: '0.72rem', color: 'var(--ink-muted)' }}>
                            {inp.name}
                          </span>
                          <p className="spec-row-desc">{inp.description}</p>
                          {inp.exampleValue && (
                            <span className="param-pill">
                              Example: {inp.exampleValue}
                            </span>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </section>

              <section className="panel">
                <div className="panel-header">
                  <h2 className="panel-title">Compliance Guardrails</h2>
                  <ShieldCheck size={16} color="var(--accent-ready)" />
                </div>
                <div className="panel-body">
                  <ul className="bullet-list">
                    {agent.guardrails.map((rule, idx) => (
                      <li key={idx} className="bullet-item">
                        <ShieldCheck
                          size={15}
                          className="bullet-icon bullet-icon-amber"
                        />
                        <span>{rule}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              </section>
            </div>
          </div>
        </>
      )}

      {/* TAB 2: SYSTEM PROMPT & STRUCTURED JSON */}
      {activeTab === 'prompt' && (
        <div className="dossier-column">
          <section className="panel">
            <div className="panel-header">
              <div>
                <h2 className="panel-title">Agent System Prompt</h2>
                <p className="panel-subtitle">
                  Direct LLM instruction set governing persona, execution order,
                  compliance constraints, and Maker-Checker escalations.
                </p>
              </div>
              <div className="stage-actions">
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() =>
                    void copyToClipboard(
                      promptDraft,
                      'system prompt',
                      'prompt'
                    )
                  }
                >
                  {copiedKey === 'prompt' ? (
                    <Check size={13} />
                  ) : (
                    <Copy size={13} />
                  )}
                  Copy Prompt
                </button>
                {promptDraft !== agent.systemPrompt && (
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    onClick={() => setPromptEdit(null)}
                  >
                    Reset
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  disabled={
                    savingPrompt || promptDraft === agent.systemPrompt
                  }
                  onClick={() => void handleSavePrompt()}
                >
                  {savingPrompt ? (
                    <span className="spinner" />
                  ) : (
                    <Save size={13} />
                  )}
                  Save Prompt
                </button>
              </div>
            </div>
            <div className="panel-body">
              <textarea
                className="prompt-editor-textarea"
                value={promptDraft}
                onChange={(e) => setPromptEdit(e.target.value)}
                aria-label="Agent system prompt"
              />
            </div>
          </section>

          <section className="panel">
            <div className="panel-header">
              <div>
                <h2 className="panel-title">Structured AgentSpec JSON</h2>
                <p className="panel-subtitle">
                  Full machine-readable blueprint specification (schema v
                  {agent.version}).
                </p>
              </div>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() =>
                  void copyToClipboard(
                    JSON.stringify(agent, null, 2),
                    'AgentSpec JSON',
                    'spec_json'
                  )
                }
              >
                {copiedKey === 'spec_json' ? (
                  <Check size={13} />
                ) : (
                  <Copy size={13} />
                )}
                Copy JSON
              </button>
            </div>
            <div className="panel-body" style={{ padding: 0 }}>
              <div
                className="code-viewer-shell"
                style={{ borderRadius: '0 0 var(--radius-md) var(--radius-md)', border: 'none' }}
              >
                <pre className="code-viewer-pre">
                  {JSON.stringify(agent, null, 2)}
                </pre>
              </div>
            </div>
          </section>
        </div>
      )}

      {/* TAB 3: RUN & LIVE REPLAY CONSOLE */}
      {activeTab === 'console' && (
        <>
          {renderDesktopRunnerStrip()}
          <div className="console-grid">
          {/* Left Column: Launch Form + Run History */}
          <div className="dossier-column">
            <section className="panel">
              <div className="panel-header">
                <div>
                  <h2 className="panel-title">Execute Agent</h2>
                  <p className="panel-subtitle">
                    Pre-filled with workflow examples for instant 1-click testing.
                  </p>
                </div>
              </div>
              <div className="panel-body">
                <div className="mode-switch" role="group" aria-label="Execution mode">
                  <button
                    id="btn-mode-live"
                    type="button"
                    className={`mode-switch-btn ${
                      runMode === 'live' ? 'is-active' : ''
                    }`}
                    onClick={() => setRunMode('live')}
                  >
                    <strong>Live Execution (Enterprise)</strong>
                    <span>Mutates connected CoreBank, Mail, Recon & Portal</span>
                  </button>
                  <button
                    id="btn-mode-dry-run"
                    type="button"
                    className={`mode-switch-btn ${
                      runMode === 'dry_run' ? 'is-active' : ''
                    }`}
                    onClick={() => setRunMode('dry_run')}
                  >
                    <strong>Safe Dry-Run</strong>
                    <span>Simulates actions & previews outputs</span>
                  </button>
                </div>

                <div className="console-inputs-list">
                  {agent.inputs.length === 0 ? (
                    <p className="spec-row-desc">
                      This agent requires no runtime parameters.
                    </p>
                  ) : (
                    agent.inputs.map((inp) => (
                      <div key={inp.name} className="field">
                        <div className="spec-row-head">
                          <label
                            className="field-label"
                            htmlFor={`run-input-${inp.name}`}
                          >
                            {inp.label}
                            {inp.required ? ' *' : ''}
                          </label>
                          <span className="mono" style={{ fontSize: '0.68rem', color: 'var(--ink-muted)' }}>
                            {inp.type}
                          </span>
                        </div>

                        {inp.type === 'boolean' ? (
                          <label className="checkbox-row">
                            <input
                              id={`run-input-${inp.name}`}
                              type="checkbox"
                              checked={Boolean(inputValues[inp.name])}
                              onChange={(e) =>
                                setInputOverrides((prev) => ({
                                  ...prev,
                                  [inp.name]: e.target.checked,
                                }))
                              }
                            />
                            <span>{inp.description}</span>
                          </label>
                        ) : (
                          <input
                            id={`run-input-${inp.name}`}
                            type={
                              inp.type === 'number'
                                ? 'number'
                                : inp.type === 'secret'
                                  ? 'password'
                                  : 'text'
                            }
                            className="input"
                            placeholder={inp.exampleValue || inp.description}
                            value={String(inputValues[inp.name] ?? '')}
                            onChange={(e) =>
                              setInputOverrides((prev) => ({
                                ...prev,
                                [inp.name]: e.target.value,
                              }))
                            }
                          />
                        )}
                      </div>
                    ))
                  )}
                </div>

                <div style={{ marginTop: 18, display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <button
                    id="btn-execute-agent-run"
                    type="button"
                    className={`btn btn-lg ${
                      runMode === 'live' ? 'btn-signal' : 'btn-ready'
                    }`}
                    style={{ width: '100%' }}
                    disabled={runningNow}
                    onClick={handleRunAgentClick}
                  >
                    {runningNow ? (
                      <>
                        <span className="spinner" />
                        Running Agent…
                      </>
                    ) : (
                      <>
                        <Play size={16} />
                        {runMode === 'live'
                          ? 'Run Live (Connected Enterprise Systems)'
                          : 'Run Safe Dry-Run'}
                      </>
                    )}
                  </button>
                  {onOpenLiveSystems && (
                    <button
                      id="btn-console-sidebar-live-systems"
                      type="button"
                      className="btn btn-sm"
                      style={{ width: '100%' }}
                      onClick={onOpenLiveSystems}
                    >
                      <Activity size={13} />
                      Open Live Systems Monitor
                    </button>
                  )}
                </div>
              </div>
            </section>

            {/* Run History */}
            <section className="panel">
              <div className="panel-header">
                <h2 className="panel-title">Run History</h2>
                <span className="tag">{runs.length}</span>
              </div>
              <div className="panel-body">
                {runsLoading ? (
                  <div className="empty-state" style={{ padding: '24px 12px' }}>
                    <span className="spinner" />
                  </div>
                ) : runsError && runs.length === 0 ? (
                  <div className="ent-banner is-signal" role="alert">
                    <div className="ent-banner-copy">
                      <ShieldAlert size={15} style={{ marginTop: 2, flexShrink: 0 }} />
                      <div>
                        <div className="ent-banner-title">Could not load runs</div>
                        <p className="ent-banner-desc">{runsError}</p>
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => setRunsReloadTick((n) => n + 1)}
                    >
                      Retry
                    </button>
                  </div>
                ) : runs.length === 0 ? (
                  <p className="spec-row-desc">
                    No executions recorded yet. Run a Safe Dry-Run above to
                    preview every step before executing live.
                  </p>
                ) : (
                  <div className="run-history-list">
                    {runs.map((run) => {
                      const st = formatRunStatus(run.status);
                      const completedSteps = run.steps.filter(
                        (s) => s.status === 'completed'
                      ).length;
                      return (
                        <button
                          key={run.id}
                          type="button"
                          className={`run-history-item ${
                            activeRun?.id === run.id ? 'is-selected' : ''
                          }`}
                          onClick={() => setSelectedRunId(run.id)}
                        >
                          <div className="run-history-head">
                            <span className={`tag ${st.tagClass}`}>
                              {st.label}
                            </span>
                            <span
                              className={`tag ${
                                run.mode === 'live' ? 'tag-signal' : ''
                              }`}
                            >
                              {run.mode === 'live' ? 'LIVE' : 'DRY-RUN'}
                            </span>
                          </div>
                          <div className="run-history-head">
                            <span className="run-history-time">
                              {new Date(run.startedAt).toLocaleTimeString()} ·{' '}
                              {completedSteps}/{run.steps.length} steps
                            </span>
                            <span className="run-history-time">
                              {formatRunDuration(run)}
                            </span>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            </section>
          </div>

          {/* Right Column: Live Trace & Interactive Maker-Checker Approval */}
          <div className="dossier-column">
            {!activeRun ? (
              <section className="panel">
                <div className="empty-state">
                  <Bot size={30} />
                  <h3>Ready to Execute {agent.name}</h3>
                  <p>
                    Launch a Live Execution (connected Enterprise Systems) or
                    Safe Dry-Run on the left to inspect real-time step logs,
                    policy guardrails, and Four-Eyes Maker-Checker approvals.
                  </p>
                </div>
              </section>
            ) : (
              <>
                {/* Interactive Maker-Checker Approval Checkpoint */}
                {activeRun.status === 'awaiting_approval' && awaitingStep && (
                  <section
                    className="approval-checkpoint"
                    aria-label="Maker-Checker Human Approval Required"
                  >
                    <div className="approval-checkpoint-head">
                      <div>
                        <div className="approval-checkpoint-title">
                          <ShieldAlert size={20} />
                          Maker-Checker Approval Required — Step{' '}
                          {awaitingStep.order}: {awaitingStep.title}
                        </div>
                        <p
                          style={{
                            fontSize: 'var(--text-xs)',
                            color: 'var(--ink-secondary)',
                            marginTop: 4,
                          }}
                        >
                          Execution is safely paused before executing{' '}
                          <code>{awaitingStep.capability}</code>
                          {awaitingStep.connectorName
                            ? ` via ${awaitingStep.connectorName}`
                            : ''}
                          . Review the generated preview below before
                          authorizing.
                        </p>
                      </div>
                      <span className="tag tag-amber">PAUSED</span>
                    </div>

                    {awaitingStep.policyTriggered && (
                      <div className="approval-policy-strip">
                        <ShieldAlert size={14} />
                        <span>
                          Policy Triggered: {awaitingStep.policyTriggered}
                        </span>
                      </div>
                    )}

                    <div className="approval-checkpoint-prompt">
                      {awaitingStep.approvalPrompt ||
                        awaitingStep.outputSummary ||
                        'Confirm you authorize the agent to execute this high-impact step.'}
                    </div>

                    {awaitingStep.artifacts &&
                      awaitingStep.artifacts.length > 0 && (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                          {awaitingStep.artifacts.map((art, i) => (
                            <ArtifactViewer
                              key={i}
                              artifact={art}
                              onCopy={(txt, lbl) =>
                                void copyToClipboard(txt, lbl)
                              }
                            />
                          ))}
                        </div>
                      )}

                    <label className="field">
                      <span className="field-label">
                        Officer Audit Note{' '}
                        <span style={{ fontWeight: 400 }}>(optional)</span>
                      </span>
                      <input
                        id="console-approval-note"
                        type="text"
                        className="input"
                        placeholder="e.g., Verified IBAN and dual-control threshold — approved for dispatch"
                        value={approvalNote}
                        onChange={(e) => setApprovalNote(e.target.value)}
                        disabled={decidingApproval}
                      />
                    </label>

                    <div className="approval-checkpoint-actions">
                      <span
                        style={{
                          fontSize: 'var(--text-xs)',
                          color: isMakerOrAuditor
                            ? 'var(--accent-amber)'
                            : 'var(--ink-secondary)',
                          fontWeight: isMakerOrAuditor ? 600 : 400,
                        }}
                      >
                        {isMakerOrAuditor
                          ? `Four-Eyes active: ${activeOperator.name} (${activeOperator.role}) cannot self-approve.`
                          : `Signing as ${activeOperator.name} (${activeOperator.role.toUpperCase()}) into SHA-256 audit ledger.`}
                      </span>
                      <div className="stage-actions">
                        {isMakerOrAuditor && onSwitchToChecker && (
                          <button
                            id="btn-switch-checker-console"
                            type="button"
                            className="btn btn-sm"
                            onClick={onSwitchToChecker}
                          >
                            <UserCheck size={14} />
                            Switch to VP Checker
                          </button>
                        )}
                        <button
                          id="btn-console-reject"
                          type="button"
                          className="btn btn-signal"
                          disabled={decidingApproval}
                          onClick={() => void handleApprovalDecision(false)}
                        >
                          <XCircle size={15} />
                          Reject & Halt
                        </button>
                        <button
                          id="btn-console-approve"
                          type="button"
                          className="btn btn-ready"
                          disabled={decidingApproval}
                          onClick={() => void handleApprovalDecision(true)}
                        >
                          {decidingApproval ? (
                            <span className="spinner" />
                          ) : (
                            <CheckCircle2 size={15} />
                          )}
                          Approve & Continue
                        </button>
                      </div>
                    </div>
                  </section>
                )}

                {/* Visual Fast-Cursor & UIA Execution Replay Stage */}
                <ErrorBoundary scope="visual replay" resetKey={activeRun.id}>
                  <Suspense
                    fallback={
                      <div className="panel">
                        <div className="empty-state" style={{ padding: '24px 12px' }}>
                          <span className="spinner" />
                          <p>Loading visual execution replay…</p>
                        </div>
                      </div>
                    }
                  >
                    <VisualRunReplayStage
                      agent={agent}
                      run={activeRun}
                      session={session}
                      isDemoMode={isDemoMode}
                      onToast={onToast}
                    />
                  </Suspense>
                </ErrorBoundary>

                {/* Execution Trace Panel */}
                <section className="panel">
                  <div className="panel-header">
                    <div>
                      <h2 className="panel-title">
                        Execution Trace{' '}
                        <span className="mono" style={{ fontSize: '0.78rem', color: 'var(--ink-muted)', fontWeight: 500 }}>
                          #{activeRun.id.slice(0, 8)}
                        </span>
                      </h2>
                      <p className="panel-subtitle">
                        {activeRun.summary ||
                          `Started ${new Date(activeRun.startedAt).toLocaleString()}`}
                      </p>
                    </div>
                    <div className="stage-actions">
                      {onOpenLiveSystems && (
                        <button
                          id="btn-open-live-systems-from-console"
                          type="button"
                          className="btn btn-sm"
                          onClick={onOpenLiveSystems}
                        >
                          <Activity size={13} />
                          Open Live Bank Systems Monitor
                        </button>
                      )}
                      <span
                        className={`tag ${
                          activeRun.mode === 'live' ? 'tag-signal' : ''
                        }`}
                      >
                        {activeRun.mode === 'live' ? 'LIVE' : 'DRY-RUN'}
                      </span>
                      <span
                        className={`tag ${formatRunStatus(activeRun.status).tagClass}`}
                      >
                        {formatRunStatus(activeRun.status).label}
                      </span>
                    </div>
                  </div>

                  <div className="panel-body">
                    <div className="trace-list">
                      {activeRun.steps.map((step) => {
                        const capMeta = CAPABILITY_META[step.capability] ?? {
                          label: step.capability,
                          tagClass: '',
                        };
                        return (
                          <div
                            key={step.stepId}
                            className={`trace-step status-${step.status}`}
                          >
                            <div className="trace-step-head">
                              <div className="trace-step-left">
                                {step.status === 'completed' ? (
                                  <CheckCircle2
                                    size={16}
                                    color="var(--accent-ready)"
                                  />
                                ) : step.status === 'awaiting_approval' ? (
                                  <ShieldAlert
                                    size={16}
                                    color="var(--accent-amber)"
                                  />
                                ) : step.status === 'failed' ||
                                  step.status === 'rejected' ? (
                                  <AlertTriangle
                                    size={16}
                                    color="var(--accent-signal)"
                                  />
                                ) : (
                                  <Clock size={15} color="var(--ink-muted)" />
                                )}
                                <span className="mono" style={{ fontSize: '0.74rem', color: 'var(--ink-muted)' }}>
                                  {String(step.order).padStart(2, '0')}
                                </span>
                                <span className="trace-step-title">
                                  {step.title}
                                </span>
                              </div>
                              <div className="trace-step-right">
                                <span className={`tag ${capMeta.tagClass}`}>
                                  {capMeta.label}
                                </span>
                                <span className="tag">{step.status}</span>
                                {step.durationMs !== undefined && (
                                  <span className="trace-duration">
                                    {step.durationMs}ms
                                  </span>
                                )}
                              </div>
                            </div>

                            {step.outputSummary && (
                              <p className="trace-summary">
                                {step.outputSummary}
                              </p>
                            )}

                            {step.approvalDecision && (
                              <div className="trace-decision-note">
                                {step.approvalDecision.approved ? (
                                  <CheckCircle2
                                    size={14}
                                    color="var(--accent-ready)"
                                  />
                                ) : (
                                  <XCircle
                                    size={14}
                                    color="var(--accent-signal)"
                                  />
                                )}
                                <span>
                                  <strong>
                                    {step.approvalDecision.approved
                                      ? 'Approved by reviewer'
                                      : 'Rejected by reviewer'}
                                  </strong>
                                  {step.approvalDecision.note
                                    ? ` — "${step.approvalDecision.note}"`
                                    : ''}{' '}
                                  ({new Date(
                                    step.approvalDecision.decidedAt
                                  ).toLocaleTimeString()})
                                </span>
                              </div>
                            )}

                            {step.artifacts && step.artifacts.length > 0 && (
                              <details
                                open={
                                  step.status === 'awaiting_approval' ||
                                  step.artifacts.some(
                                    (a) =>
                                      a.type === 'email_preview' ||
                                      a.type === 'screenshot' ||
                                      a.type === 'table'
                                  )
                                }
                              >
                                <summary
                                  style={{
                                    cursor: 'pointer',
                                    fontSize: 'var(--text-xs)',
                                    fontWeight: 600,
                                    color: 'var(--ink-secondary)',
                                  }}
                                >
                                  Inspect Artifacts ({step.artifacts.length})
                                </summary>
                                <div
                                  style={{
                                    display: 'flex',
                                    flexDirection: 'column',
                                    gap: 8,
                                    marginTop: 8,
                                  }}
                                >
                                  {step.artifacts.map((art, i) => (
                                    <ArtifactViewer
                                      key={i}
                                      artifact={art}
                                      onCopy={(txt, lbl) =>
                                        void copyToClipboard(txt, lbl)
                                      }
                                    />
                                  ))}
                                </div>
                              </details>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </section>
              </>
            )}
          </div>
        </div>
        </>
      )}

      {/* TAB 4: EXPORT & DEPLOY (5 FORMATS) */}
      {activeTab === 'export' && (
        <div className="dossier-column">
          <div className="export-formats-grid" role="tablist" aria-label="Export formats">
            {EXPORT_FORMATS.map((fmt) => (
              <button
                key={fmt.id}
                type="button"
                role="tab"
                aria-selected={selectedFormat === fmt.id}
                className={`export-format-btn ${
                  selectedFormat === fmt.id ? 'is-active' : ''
                }`}
                onClick={() => setSelectedFormat(fmt.id)}
              >
                <Code2 size={15} />
                <strong>{fmt.title}</strong>
                <span>{fmt.subtitle}</span>
              </button>
            ))}
          </div>

          {exportLoading && !activeExportBundle ? (
            <section className="panel">
              <div className="empty-state">
                <span className="spinner" />
                <h3>Generating {selectedFormat} package…</h3>
              </div>
            </section>
          ) : activeExportBundle ? (
            <div className="code-viewer-shell">
              <div className="code-viewer-bar">
                <div className="code-viewer-meta">
                  <span>{activeExportBundle.filename}</span>
                  <span className="code-viewer-mime">
                    {activeExportBundle.mimeType} ·{' '}
                    {activeExportBundle.content.split('\n').length} lines
                  </span>
                </div>
                <div className="code-viewer-actions">
                  <button
                    type="button"
                    className="btn-dark-ghost"
                    onClick={() => {
                      setExportCache((prev) => {
                        const next = { ...prev };
                        delete next[exportCacheKey];
                        return next;
                      });
                    }}
                  >
                    <RefreshCw size={13} />
                    Refresh
                  </button>
                  <button
                    type="button"
                    className="btn-dark-ghost"
                    onClick={() =>
                      void copyToClipboard(
                        activeExportBundle.content,
                        activeExportBundle.filename,
                        `export_${selectedFormat}`
                      )
                    }
                  >
                    {copiedKey === `export_${selectedFormat}` ? (
                      <Check size={13} />
                    ) : (
                      <Copy size={13} />
                    )}
                    {copiedKey === `export_${selectedFormat}`
                      ? 'Copied'
                      : 'Copy'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-ready"
                    onClick={() => handleDownloadBundle(activeExportBundle)}
                  >
                    <Download size={13} />
                    Download File
                  </button>
                </div>
              </div>
              <pre className="code-viewer-pre">
                {activeExportBundle.content}
              </pre>
            </div>
          ) : null}
        </div>
      )}
      {confirmLiveRunOpen && (
        <div
          id="confirm-live-run-modal"
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Confirm Live Agent Execution"
          onClick={() => {
            if (!runningNow) setConfirmLiveRunOpen(false);
          }}
        >
          <div
            className="modal-dialog"
            style={{ maxWidth: 480 }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-header">
              <div>
                <span className="stage-eyebrow" style={{ color: 'var(--accent-signal)' }}>
                  Live Execution Confirmation
                </span>
                <h2 className="panel-title" style={{ marginTop: 2 }}>
                  Run &ldquo;{agent.name}&rdquo; in LIVE Mode?
                </h2>
              </div>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                aria-label="Cancel live run"
                disabled={runningNow}
                onClick={() => setConfirmLiveRunOpen(false)}
              >
                <X size={16} />
              </button>
            </div>
            <div className="modal-body">
              <p className="panel-subtitle">
                Live mode executes against your connected apps, APIs, and local
                desktop workers (environment:{' '}
                <strong className="mono">{currentEnv.toUpperCase()}</strong>).
                High-risk steps still pause at approval gates.
              </p>
              {isDemoMode && (currentEnv !== 'production' || agent.status !== 'active') && (
                <div className="quick-run-modal-note">
                  <CheckCircle2 size={14} color="var(--accent-ready)" />
                  <span>
                    Local Studio mode: confirming will automatically activate this
                    workflow for live execution.
                  </span>
                </div>
              )}
              {desktopBridge?.setLiveExecution &&
                (!desktopWorkerStatus?.liveExecutionEnabled ||
                  desktopWorkerStatus.emergencyStopActive) && (
                  <div className="quick-run-modal-note">
                    <Monitor size={14} color="var(--accent-slate)" />
                    <span>
                      Live PC Runner (Classic Outlook COM &amp; Windows UIA) will be
                      armed automatically. Press <code className="mono">Ctrl+Shift+X</code>{' '}
                      anytime to emergency-stop.
                    </span>
                  </div>
                )}
              <div className="identity-editor-actions" style={{ marginTop: 12 }}>
                <button
                  type="button"
                  className="btn btn-ghost"
                  disabled={runningNow}
                  onClick={() => setConfirmLiveRunOpen(false)}
                >
                  Cancel
                </button>
                <button
                  id="btn-confirm-live-run"
                  type="button"
                  className="btn btn-signal"
                  disabled={runningNow}
                  onClick={() =>
                    void executeAgentRun('live', confirmLiveRunSwitchToConsole)
                  }
                >
                  {runningNow ? <span className="spinner" /> : <Play size={14} />}
                  Confirm Live Execution
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
      {configuringStep && (
        <StepApiConfigModal
          step={configuringStep}
          connectors={connectors}
          agentEnvironment={currentEnv}
          onClose={() => setConfiguringStepId(null)}
          onSave={handleSaveStepConfig}
          onConnectorsChanged={onConnectorsChanged}
          onToast={onToast}
        />
      )}
    </div>
  );
}
