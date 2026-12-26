import type {
  ActiveOperator,
  AgentArchetype,
  AgentArchetypeTemplate,
  AgentChatMessage,
  AgentKnowledgeDoc,
  AgentLifecycleStage,
  AgentMemoryItem,
  AgentRun,
  AgentSpec,
  AuditLogEntry,
  AuditVerificationResult,
  AuthSessionState,
  AuthUser,
  ClarificationQuestion,
  CreateConnectorPayload,
  CreateUserPayload,
  DemoPresetInfo,
  DesktopWorkerJob,
  EnterpriseConnector,
  ExportBundle,
  GovernancePolicy,
  LiveSandboxState,
  McpDiscoveryResult,
  McpToolCallResult,
  MediaAsset,
  MediaKind,
  ObservedStep,
  PendingApprovalItem,
  PlatformType,
  ProductionReadinessReport,
  ProviderSettings,
  RecordingSession,
  RecordingSessionSummary,
  RetentionRunSummary,
  RetentionStatus,
  SchedulerStatus,
  SecurityGovernanceConfig,
  StepMarker,
  TranscriptSegment,
  UpdateConnectorPayload,
  UpdateSettingsPayload,
  UserRole,
  WebhookConfigInfo,
  WorkerTokenSummary,
  WorkflowAnalysis,
} from '@cloner/shared';

const API_BASE = '/api';

/** Default request timeout; uploads and long-running LLM calls get a longer budget. */
const DEFAULT_TIMEOUT_MS = 30_000;
const LONG_TIMEOUT_MS = 5 * 60_000;

export type ClientAuthMode = 'demo_hybrid' | 'enforced' | 'unknown';

/**
 * Auth mode as confirmed by the server (/api/auth/me). Until the server confirms
 * `demo_hybrid`, the client behaves as if auth is enforced: no actor headers,
 * no demo operator switcher, no approver fields.
 */
let confirmedAuthMode: ClientAuthMode = 'unknown';

export function setClientAuthMode(mode: ClientAuthMode): void {
  confirmedAuthMode = mode;
}

export function getClientAuthMode(): ClientAuthMode {
  return confirmedAuthMode;
}

export function isDemoAuthMode(): boolean {
  return confirmedAuthMode === 'demo_hybrid';
}

/** Error carrying the HTTP status and optional server error code (e.g. PASSWORD_CHANGE_REQUIRED). */
export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

type UnauthorizedListener = (path: string) => void;
const unauthorizedListeners = new Set<UnauthorizedListener>();

/** Subscribe to 401 responses (session expired / revoked). Returns an unsubscribe fn. */
export function onUnauthorized(listener: UnauthorizedListener): () => void {
  unauthorizedListeners.add(listener);
  return () => {
    unauthorizedListeners.delete(listener);
  };
}

type PasswordChangeRequiredListener = (path: string) => void;
const passwordChangeRequiredListeners = new Set<PasswordChangeRequiredListener>();

/** Subscribe to 403 PASSWORD_CHANGE_REQUIRED responses. Returns an unsubscribe fn. */
export function onPasswordChangeRequired(
  listener: PasswordChangeRequiredListener
): () => void {
  passwordChangeRequiredListeners.add(listener);
  return () => {
    passwordChangeRequiredListeners.delete(listener);
  };
}

/** Tagged template that URI-encodes every interpolated path segment. */
function p(strings: TemplateStringsArray, ...values: Array<string | number>): string {
  let out = strings[0] ?? '';
  values.forEach((value, idx) => {
    out += encodeURIComponent(String(value)) + (strings[idx + 1] ?? '');
  });
  return out;
}

// Active operator context. In demo_hybrid mode it is sent on governance/approval/audit
// headers so the Four-Eyes demo works end-to-end; in enforced mode identity comes only
// from the signed session cookie and these headers are never sent.
let activeOperatorContext: ActiveOperator = {
  id: 'usr_unauthenticated',
  name: 'Not signed in',
  email: '',
  role: 'auditor',
  title: 'Sign-in required',
  department: '',
};

export const DEMO_OPERATORS: ActiveOperator[] = [
  {
    id: 'usr_maya_chen',
    name: 'Maya Chen',
    email: 'maya.chen@meridianbank.internal',
    role: 'maker',
    title: 'Senior Wire Operations Analyst',
    department: 'Global Treasury & Settlements',
  },
  {
    id: 'usr_david_alvarez',
    name: 'David Alvarez',
    email: 'david.alvarez@meridianbank.internal',
    role: 'checker',
    title: 'VP, Treasury Operations Control',
    department: 'Operations Risk & Dual Control',
  },
  {
    id: 'usr_nadia_khoury',
    name: 'Nadia Khoury',
    email: 'nadia.khoury@meridianbank.internal',
    role: 'admin',
    title: 'Enterprise Automation & InfoSec Lead',
    department: 'Platform Security & Connectors',
  },
  {
    id: 'usr_robert_patel',
    name: 'Robert Patel',
    email: 'robert.patel@meridianbank.internal',
    role: 'auditor',
    title: 'Internal Audit & Compliance Officer',
    department: 'Enterprise Risk & Audit',
  },
];

export function setActiveOperator(operator: ActiveOperator): void {
  activeOperatorContext = operator;
}

export function getActiveOperator(): ActiveOperator {
  return activeOperatorContext;
}

export interface ChunkedUploadInitResponse {
  uploadId: string;
  chunkSizeBytes: number;
  maxTotalBytes: number;
}

export interface ChunkedUploadPartResponse {
  ok: boolean;
  partNumber: number;
  sizeBytes: number;
  totalBytes?: number;
}

interface ApiRequestOptions extends RequestInit {
  /** Abort the request after this many ms (default 30s). */
  timeoutMs?: number;
}

/** Auth probe/login/password-change endpoints legitimately return 401 (e.g. bad current password) and must not trigger the global session-expired handler. */
const UNAUTHORIZED_EXEMPT_PATHS = [
  '/auth/me',
  '/auth/login',
  '/auth/logout',
  '/auth/change-password',
];

async function apiRequest<T>(
  path: string,
  options?: ApiRequestOptions
): Promise<T> {
  const { timeoutMs = DEFAULT_TIMEOUT_MS, signal: callerSignal, ...init } =
    options ?? {};

  const controller = new AbortController();
  let timedOut = false;
  const timer = window.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onCallerAbort = () => controller.abort();
  if (callerSignal) {
    if (callerSignal.aborted) controller.abort();
    else callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  }

  // Actor headers are a demo-only convenience. Never send them unless the server
  // has explicitly confirmed demo_hybrid mode.
  const actorHeaders: Record<string, string> = isDemoAuthMode()
    ? {
        'X-Echoform-Actor-Id': activeOperatorContext.id,
        'X-Echoform-Actor-Name': activeOperatorContext.name,
        'X-Echoform-Actor-Role': activeOperatorContext.role,
      }
    : {};

  let response: Response;
  try {
    const isBinaryOrFormBody =
      init.body instanceof FormData ||
      (typeof Blob !== 'undefined' && init.body instanceof Blob);
    response = await fetch(`${API_BASE}${path}`, {
      credentials: 'same-origin',
      ...init,
      signal: controller.signal,
      headers: {
        ...(isBinaryOrFormBody ? {} : { 'Content-Type': 'application/json' }),
        ...actorHeaders,
        ...((init.headers as Record<string, string> | undefined) ?? {}),
      },
    });
  } catch (err) {
    if (timedOut) {
      throw new ApiError(
        `Request timed out after ${Math.round(timeoutMs / 1000)}s. Check your connection and try again.`,
        0
      );
    }
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw err;
    }
    throw new ApiError(
      'Network error: the Echoform server could not be reached.',
      0
    );
  } finally {
    window.clearTimeout(timer);
    callerSignal?.removeEventListener('abort', onCallerAbort);
  }

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    let message = `Request failed (${response.status})`;
    let code: string | undefined;
    try {
      const parsed = JSON.parse(text);
      if (parsed?.error) message = String(parsed.error);
      if (typeof parsed?.code === 'string') code = parsed.code;
    } catch {
      // Non-JSON body (e.g. proxy HTML error page): keep it short and readable.
      if (text && !/^\s*</.test(text)) message = text.slice(0, 300);
    }

    if (
      response.status === 401 &&
      !UNAUTHORIZED_EXEMPT_PATHS.some((exempt) => path.startsWith(exempt))
    ) {
      unauthorizedListeners.forEach((listener) => {
        try {
          listener(path);
        } catch {
          // A faulty listener must not mask the original error.
        }
      });
      message = 'Your session has expired. Please sign in again.';
    } else if (response.status === 403 && code === 'PASSWORD_CHANGE_REQUIRED') {
      passwordChangeRequiredListeners.forEach((listener) => {
        try {
          listener(path);
        } catch {
          // A faulty listener must not mask the original error.
        }
      });
    }

    throw new ApiError(message, response.status, code);
  }

  if (response.status === 204) {
    return undefined as T;
  }
  return (await response.json()) as T;
}

export const api = {
  // Health & Presets
  health: () =>
    apiRequest<{
      ok: boolean;
      brand: string;
      version: string;
      activeProvider: string;
      sessionCount: number;
      agentCount: number;
      connectorCount: number;
      pendingApprovalCount: number;
    }>('/health'),

  listDemoPresets: () => apiRequest<DemoPresetInfo[]>('/sessions/demos/presets'),

  createDemoSession: (presetId: DemoPresetInfo['id']) =>
    apiRequest<RecordingSession>('/sessions/demos', {
      method: 'POST',
      body: JSON.stringify({ presetId }),
      timeoutMs: LONG_TIMEOUT_MS,
    }),

  // Sessions (App 1: Echoform Capture)
  listSessions: () => apiRequest<RecordingSessionSummary[]>('/sessions'),

  getSession: (id: string) => apiRequest<RecordingSession>(p`/sessions/${id}`),

  createSession: (payload: {
    title: string;
    description?: string;
    platform: PlatformType;
  }) =>
    apiRequest<RecordingSession>('/sessions', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  quickDescribeSession: (payload: {
    description: string;
    title?: string;
    autoBuildAgent?: boolean;
  }) =>
    apiRequest<{
      session: RecordingSession;
      analysis: WorkflowAnalysis;
      agent?: AgentSpec;
    }>('/sessions/quick-describe', {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: LONG_TIMEOUT_MS,
    }),

  updateSession: (
    id: string,
    payload: Partial<
      Pick<RecordingSession, 'title' | 'description' | 'platform' | 'stage' | 'status' | 'durationMs'>
    >
  ) =>
    apiRequest<RecordingSession>(p`/sessions/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  deleteSession: (id: string) =>
    apiRequest<void>(p`/sessions/${id}`, { method: 'DELETE' }),

  // Handoff from Echoform Capture (App 1) -> Echoform Workforce (App 2)
  handoffSession: (
    sessionId: string,
    payload?: { redactionApplied?: boolean; notes?: string }
  ) =>
    apiRequest<RecordingSession>(p`/sessions/${sessionId}/handoff`, {
      method: 'POST',
      body: JSON.stringify(payload ?? {}),
    }),

  // Media Upload (screen video, voice audio, keyframes)
  uploadMedia: (
    sessionId: string,
    file: Blob,
    filename: string,
    meta: {
      kind: MediaKind;
      durationMs?: number;
      timestampMs?: number;
      label?: string;
    }
  ) => {
    const formData = new FormData();
    formData.append('file', file, filename);
    formData.append('kind', meta.kind);
    if (meta.durationMs !== undefined) {
      formData.append('durationMs', String(Math.round(meta.durationMs)));
    }
    if (meta.timestampMs !== undefined) {
      formData.append('timestampMs', String(Math.round(meta.timestampMs)));
    }
    if (meta.label) {
      formData.append('label', meta.label);
    }
    return apiRequest<MediaAsset>(p`/sessions/${sessionId}/media`, {
      method: 'POST',
      body: formData,
      timeoutMs: LONG_TIMEOUT_MS,
    });
  },

  // Chunked Streaming Media Upload (for large recordings/files > 4 MB)
  initChunkedMediaUpload: (
    sessionId: string,
    payload: {
      kind: MediaKind;
      filename: string;
      mimeType: string;
      durationMs?: number;
      capturedAtMs?: number;
    }
  ) =>
    apiRequest<ChunkedUploadInitResponse>(
      p`/sessions/${sessionId}/media/chunks/init`,
      {
        method: 'POST',
        body: JSON.stringify({
          kind: payload.kind,
          filename: payload.filename,
          mimeType: payload.mimeType,
          ...(payload.durationMs !== undefined
            ? { durationMs: Math.round(payload.durationMs) }
            : {}),
          ...(payload.capturedAtMs !== undefined
            ? { capturedAtMs: Math.round(payload.capturedAtMs) }
            : {}),
        }),
      }
    ),

  uploadMediaChunk: (
    sessionId: string,
    uploadId: string,
    partNumber: number,
    chunk: Blob,
    options?: { signal?: AbortSignal }
  ) =>
    apiRequest<ChunkedUploadPartResponse>(
      p`/sessions/${sessionId}/media/chunks/${uploadId}/${partNumber}`,
      {
        method: 'PUT',
        body: chunk,
        headers: { 'Content-Type': 'application/octet-stream' },
        timeoutMs: LONG_TIMEOUT_MS,
        signal: options?.signal,
      }
    ),

  completeChunkedMediaUpload: (
    sessionId: string,
    uploadId: string,
    payload: { totalParts: number; durationMs?: number }
  ) =>
    apiRequest<{ asset: MediaAsset }>(
      p`/sessions/${sessionId}/media/chunks/${uploadId}/complete`,
      {
        method: 'POST',
        body: JSON.stringify({
          totalParts: payload.totalParts,
          ...(payload.durationMs !== undefined
            ? { durationMs: Math.round(payload.durationMs) }
            : {}),
        }),
        timeoutMs: LONG_TIMEOUT_MS,
      }
    ),

  abortChunkedMediaUpload: (sessionId: string, uploadId: string) =>
    apiRequest<void>(p`/sessions/${sessionId}/media/chunks/${uploadId}`, {
      method: 'DELETE',
    }),

  // Transcript & Markers
  addTranscriptSegments: (
    sessionId: string,
    segments: Array<{
      startMs: number;
      endMs: number;
      text: string;
      source?: TranscriptSegment['source'];
    }>
  ) =>
    apiRequest<TranscriptSegment[]>(p`/sessions/${sessionId}/transcript`, {
      method: 'POST',
      body: JSON.stringify({ segments }),
    }),

  replaceTranscript: (
    sessionId: string,
    segments: Array<{
      startMs: number;
      endMs: number;
      text: string;
      source?: TranscriptSegment['source'];
    }>
  ) =>
    apiRequest<TranscriptSegment[]>(p`/sessions/${sessionId}/transcript`, {
      method: 'PUT',
      body: JSON.stringify({ segments }),
    }),

  addStepMarker: (
    sessionId: string,
    marker: {
      timestampMs: number;
      label: string;
      note?: string;
      appContext?: string;
      windowTitle?: string;
      processName?: string;
      uiControl?: string;
      hotkey?: string;
      keyframeUrl?: string;
    }
  ) =>
    apiRequest<StepMarker>(p`/sessions/${sessionId}/markers`, {
      method: 'POST',
      body: JSON.stringify(marker),
    }),

  // Stage 2: Multimodal Analysis
  analyzeSession: (sessionId: string) =>
    apiRequest<{ session: RecordingSession; analysis: WorkflowAnalysis }>(
      p`/sessions/${sessionId}/analyze`,
      { method: 'POST', timeoutMs: LONG_TIMEOUT_MS }
    ),

  updateAnalysisSteps: (
    sessionId: string,
    payload: {
      summary?: string;
      goalStatement?: string;
      steps?: ObservedStep[];
    }
  ) =>
    apiRequest<WorkflowAnalysis>(p`/sessions/${sessionId}/analysis`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  copilotEditSession: (sessionId: string, instruction: string) =>
    apiRequest<{
      session: RecordingSession;
      analysis: WorkflowAnalysis;
      summary: string;
      changedStepId?: string;
    }>(p`/sessions/${sessionId}/copilot-edit`, {
      method: 'POST',
      body: JSON.stringify({ instruction }),
      timeoutMs: LONG_TIMEOUT_MS,
    }),

  // Stage 3: Clarifying Interview
  generateQuestions: (sessionId: string, options?: { followUp?: boolean }) =>
    apiRequest<{
      questions: ClarificationQuestion[];
      readinessPercent: number;
    }>(p`/sessions/${sessionId}/interview/generate`, {
      method: 'POST',
      body: JSON.stringify(options ?? {}),
      timeoutMs: LONG_TIMEOUT_MS,
    }),

  answerQuestion: (
    sessionId: string,
    questionId: string,
    payload: { answer: string; answerAudioUrl?: string }
  ) =>
    apiRequest<{
      question: ClarificationQuestion;
      readinessPercent: number;
      session: RecordingSession;
    }>(p`/sessions/${sessionId}/interview/${questionId}/answer`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  uploadAnswerAudio: (
    sessionId: string,
    questionId: string,
    audioBlob: Blob,
    transcriptFallback?: string
  ) => {
    const mime = (audioBlob.type || '').toLowerCase();
    const ext = mime.includes('mp4') || mime.includes('m4a')
      ? 'm4a'
      : mime.includes('ogg')
        ? 'ogg'
        : mime.includes('wav')
          ? 'wav'
          : mime.includes('mpeg') || mime.includes('mp3')
            ? 'mp3'
            : mime.includes('aac')
              ? 'aac'
              : 'webm';
    const formData = new FormData();
    formData.append('audio', audioBlob, `answer-${questionId}.${ext}`);
    if (transcriptFallback) {
      formData.append('transcriptFallback', transcriptFallback);
    }
    return apiRequest<{
      question: ClarificationQuestion;
      transcribedText: string;
      readinessPercent: number;
    }>(p`/sessions/${sessionId}/interview/${questionId}/voice`, {
      method: 'POST',
      body: formData,
      timeoutMs: LONG_TIMEOUT_MS,
    });
  },

  // Stage 4: AI Agent Synthesis, Lifecycle & Execution (App 2: Echoform Workforce)
  synthesizeAgent: (
    sessionId: string,
    overrides?: { customName?: string; customNotes?: string }
  ) =>
    apiRequest<{ agent: AgentSpec; session: RecordingSession }>(
      p`/agents/synthesize/${sessionId}`,
      {
        method: 'POST',
        body: JSON.stringify(overrides ?? {}),
        timeoutMs: LONG_TIMEOUT_MS,
      }
    ),

  listAgents: () => apiRequest<AgentSpec[]>('/agents'),

  getAgent: (agentId: string) => apiRequest<AgentSpec>(p`/agents/${agentId}`),

  updateAgent: (agentId: string, payload: Partial<AgentSpec>) =>
    apiRequest<AgentSpec>(p`/agents/${agentId}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  copilotEditAgent: (agentId: string, instruction: string) =>
    apiRequest<{
      agent: AgentSpec;
      summary: string;
      changedStepId?: string;
      demotedToDraft?: boolean;
    }>(p`/agents/${agentId}/copilot-edit`, {
      method: 'POST',
      body: JSON.stringify({ instruction }),
      timeoutMs: LONG_TIMEOUT_MS,
    }),

  promoteAgent: (agentId: string, targetEnvironment: AgentLifecycleStage) =>
    apiRequest<AgentSpec>(p`/agents/${agentId}/promote`, {
      method: 'POST',
      body: JSON.stringify({ targetEnvironment }),
    }),

  deleteAgent: (agentId: string) =>
    apiRequest<void>(p`/agents/${agentId}`, { method: 'DELETE' }),

  runAgent: (
    agentId: string,
    payload: { mode: 'dry_run' | 'live'; inputs: Record<string, unknown> }
  ) =>
    apiRequest<AgentRun>(p`/agents/${agentId}/runs`, {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: LONG_TIMEOUT_MS,
    }),

  listAgentRuns: (agentId: string) => apiRequest<AgentRun[]>(p`/agents/${agentId}/runs`),

  listPendingApprovals: () =>
    apiRequest<PendingApprovalItem[]>('/agents/approvals/pending'),

  decideApproval: (
    agentId: string,
    runId: string,
    payload: {
      approved: boolean;
      note?: string;
      approverRole?: UserRole;
      approverName?: string;
    }
  ) =>
    apiRequest<AgentRun>(p`/agents/${agentId}/runs/${runId}/approve`, {
      method: 'POST',
      // The approver identity comes from the signed session. approverRole/approverName are
      // only forwarded in server-confirmed demo_hybrid mode (operator switcher demo).
      body: JSON.stringify(
        isDemoAuthMode()
          ? payload
          : { approved: payload.approved, note: payload.note }
      ),
      timeoutMs: LONG_TIMEOUT_MS,
    }),

  exportAgent: (agentId: string, format: ExportBundle['format']) =>
    apiRequest<ExportBundle>(p`/agents/${agentId}/export?format=${format}`),

  // =========================================================================
  // Enterprise Admin Portal: Connectors, Policies, Security & Immutable Audit
  // =========================================================================
  listConnectors: () => apiRequest<EnterpriseConnector[]>('/admin/connectors'),

  createConnector: (payload: CreateConnectorPayload) =>
    apiRequest<EnterpriseConnector>('/admin/connectors', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateConnector: (id: string, payload: UpdateConnectorPayload) =>
    apiRequest<EnterpriseConnector>(p`/admin/connectors/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  deleteConnector: (id: string) =>
    apiRequest<void>(p`/admin/connectors/${id}`, { method: 'DELETE' }),

  testConnector: (id: string) =>
    apiRequest<{
      ok: boolean;
      latencyMs: number;
      status: EnterpriseConnector['status'];
      message: string;
      connector: EnterpriseConnector;
    }>(p`/admin/connectors/${id}/test`, { method: 'POST' }),

  listPolicies: () => apiRequest<GovernancePolicy[]>('/admin/policies'),

  updatePolicy: (
    id: string,
    payload: Partial<
      Pick<
        GovernancePolicy,
        'enabled' | 'enforcement' | 'thresholdAmount' | 'allowedDomains' | 'requireFourEyes'
      >
    >
  ) =>
    apiRequest<GovernancePolicy>(p`/admin/policies/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  getSecurityConfig: () =>
    apiRequest<SecurityGovernanceConfig>('/admin/security'),

  updateSecurityConfig: (payload: Partial<SecurityGovernanceConfig>) =>
    apiRequest<SecurityGovernanceConfig>('/admin/security', {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  listAuditLogs: (limit = 100) =>
    apiRequest<AuditLogEntry[]>(p`/admin/audit?limit=${limit}`),

  verifyAuditChain: () =>
    apiRequest<AuditVerificationResult>('/admin/audit/verify'),

  // =========================================================================
  // Live Stateful Enterprise Bank-Ops Sandbox Systems (Real Scenario)
  // =========================================================================
  getLiveSandboxState: () =>
    apiRequest<LiveSandboxState>('/sandbox-systems/state'),

  resetLiveSandbox: () =>
    apiRequest<LiveSandboxState>('/sandbox-systems/reset', {
      method: 'POST',
    }),

  // Settings
  getSettings: () => apiRequest<ProviderSettings>('/settings'),

  updateSettings: (payload: UpdateSettingsPayload) =>
    apiRequest<ProviderSettings>('/settings', {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  testProviderConnection: () =>
    apiRequest<{
      ok: boolean;
      provider: string;
      message: string;
    }>('/settings/test-provider', { method: 'POST' }),

  // =========================================================================
  // Echoform v3: Real Auth, Users, Production Readiness, Universal Agents,
  // Knowledge/RAG, Memory, Chat, Live MCP Discovery, Webhooks, Cron & Workers
  // =========================================================================
  getAuthMe: () => apiRequest<AuthSessionState>('/auth/me'),

  login: (payload: { email: string; password: string }) =>
    apiRequest<AuthSessionState>('/auth/login', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  changePassword: (currentPassword: string, newPassword: string) =>
    apiRequest<AuthSessionState>('/auth/change-password', {
      method: 'POST',
      body: JSON.stringify({ currentPassword, newPassword }),
    }),

  demoSwitchUser: (role: UserRole) =>
    apiRequest<AuthSessionState>('/auth/demo-switch', {
      method: 'POST',
      body: JSON.stringify({ role }),
    }),

  logout: () => apiRequest<{ ok: boolean }>('/auth/logout', { method: 'POST' }),

  listUsers: () => apiRequest<AuthUser[]>('/admin/users'),

  createUser: (payload: CreateUserPayload) =>
    apiRequest<AuthUser>('/admin/users', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  getReadinessReport: () =>
    apiRequest<ProductionReadinessReport>('/admin/readiness'),

  // Universal Agent Archetypes & Direct Creation
  listAgentTemplates: () =>
    apiRequest<AgentArchetypeTemplate[]>('/agents/templates/catalog'),

  createAgentFromTemplate: (payload: {
    archetype: AgentArchetype;
    name?: string;
    description?: string;
    targetPlatform?: PlatformType;
    delegateAgentId?: string;
  }) =>
    apiRequest<AgentSpec>('/agents/create-universal', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  // Agent Knowledge Base (RAG)
  listKnowledgeDocs: (agentId: string) =>
    apiRequest<AgentKnowledgeDoc[]>(p`/agents/${agentId}/knowledge`),

  addKnowledgeDoc: (
    agentId: string,
    payload: {
      title: string;
      sourceType: AgentKnowledgeDoc['sourceType'];
      content: string;
    }
  ) =>
    apiRequest<AgentKnowledgeDoc>(p`/agents/${agentId}/knowledge`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  deleteKnowledgeDoc: (agentId: string, docId: string) =>
    apiRequest<void>(p`/agents/${agentId}/knowledge/${docId}`, {
      method: 'DELETE',
    }),

  // Agent Long-Term Memory
  listAgentMemories: (agentId: string) =>
    apiRequest<AgentMemoryItem[]>(p`/agents/${agentId}/memory`),

  upsertAgentMemory: (
    agentId: string,
    payload: {
      key: string;
      value: string;
      kind: AgentMemoryItem['kind'];
    }
  ) =>
    apiRequest<AgentMemoryItem>(p`/agents/${agentId}/memory`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  deleteAgentMemory: (agentId: string, memoryId: string) =>
    apiRequest<void>(p`/agents/${agentId}/memory/${memoryId}`, {
      method: 'DELETE',
    }),

  // Interactive Conversational Agent Chat (RAG + Memory + Tool Triggering)
  listChatMessages: (agentId: string) =>
    apiRequest<AgentChatMessage[]>(p`/agents/${agentId}/chat`),

  sendChatMessage: (
    agentId: string,
    payload: { message: string; allowRunTrigger?: boolean }
  ) =>
    apiRequest<{
      userMessage: AgentChatMessage;
      assistantMessage: AgentChatMessage;
      triggeredRun?: AgentRun;
    }>(p`/agents/${agentId}/chat`, {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: LONG_TIMEOUT_MS,
    }),

  clearChatHistory: (agentId: string) =>
    apiRequest<void>(p`/agents/${agentId}/chat`, { method: 'DELETE' }),

  // Real MCP JSON-RPC Discovery & Live Tool Test
  discoverMcpTools: (connectorId: string) =>
    apiRequest<McpDiscoveryResult>(p`/admin/connectors/${connectorId}/mcp-discover`, {
      method: 'POST',
    }),

  invokeMcpTool: (
    connectorId: string,
    payload: { toolName: string; args: Record<string, unknown> }
  ) =>
    apiRequest<McpToolCallResult>(p`/admin/connectors/${connectorId}/mcp-call`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  // Real Webhooks & Cron Scheduler
  getWebhookConfig: (agentId: string) =>
    apiRequest<WebhookConfigInfo>(p`/agents/${agentId}/webhook`),

  configureWebhook: (
    agentId: string,
    payload: { enabled?: boolean; rotateSecret?: boolean }
  ) =>
    apiRequest<WebhookConfigInfo & { plainSecret?: string }>(
      p`/agents/${agentId}/webhook`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    ),

  fireTestWebhook: (
    agentId: string,
    payload: { mode?: 'dry_run' | 'live'; body: Record<string, unknown> }
  ) =>
    apiRequest<{ run: AgentRun; verifiedSignature: string }>(
      p`/agents/${agentId}/webhook/test`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    ),

  getSchedulerStatus: () =>
    apiRequest<SchedulerStatus>('/admin/scheduler'),

  fireScheduledAgentNow: (agentId: string) =>
    apiRequest<AgentRun>(p`/agents/${agentId}/trigger-now`, {
      method: 'POST',
    }),

  // Desktop / VDI Worker Queue
  listWorkerJobs: (runId?: string) =>
    apiRequest<DesktopWorkerJob[]>(
      runId ? `/worker/jobs?runId=${encodeURIComponent(runId)}` : '/worker/jobs'
    ),

  // Dedicated Desktop Worker API Tokens (Admin / Auditor)
  listWorkerTokens: async (): Promise<WorkerTokenSummary[]> => {
    const res = await apiRequest<
      { tokens: WorkerTokenSummary[] } | WorkerTokenSummary[]
    >('/admin/worker-tokens');
    return Array.isArray(res) ? res : (res.tokens ?? []);
  },

  createWorkerToken: (payload: {
    name: string;
    workerIdPrefix?: string;
    expiresInDays?: number;
  }) =>
    apiRequest<{ token: WorkerTokenSummary; plaintextToken: string }>(
      '/admin/worker-tokens',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    ),

  revokeWorkerToken: (id: string) =>
    apiRequest<{ ok: boolean; token: WorkerTokenSummary }>(
      p`/admin/worker-tokens/${id}`,
      { method: 'DELETE' }
    ),

  // Scheduled Data Retention & Cold Archive
  getRetentionStatus: async (): Promise<RetentionStatus> => {
    const res = await apiRequest<RetentionStatus | { status: RetentionStatus }>(
      '/admin/retention/status'
    );
    return 'status' in res && res.status
      ? res.status
      : (res as RetentionStatus);
  },

  runDataRetention: async (): Promise<RetentionRunSummary> => {
    const res = await apiRequest<
      | RetentionRunSummary
      | { summary: RetentionRunSummary }
      | { result: RetentionRunSummary }
    >('/admin/retention/run', {
      method: 'POST',
      timeoutMs: LONG_TIMEOUT_MS,
    });
    if ('summary' in res && res.summary) return res.summary;
    if ('result' in res && res.result) return res.result;
    return res as RetentionRunSummary;
  },
};
