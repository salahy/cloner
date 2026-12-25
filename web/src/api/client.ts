import type {
  ActiveOperator,
  AgentLifecycleStage,
  AgentRun,
  AgentSpec,
  AuditLogEntry,
  AuditVerificationResult,
  ClarificationQuestion,
  CreateConnectorPayload,
  DemoPresetInfo,
  EnterpriseConnector,
  ExportBundle,
  GovernancePolicy,
  LiveSandboxState,
  MediaAsset,
  MediaKind,
  ObservedStep,
  PendingApprovalItem,
  PlatformType,
  ProviderSettings,
  RecordingSession,
  RecordingSessionSummary,
  SecurityGovernanceConfig,
  StepMarker,
  TranscriptSegment,
  UpdateConnectorPayload,
  UpdateSettingsPayload,
  UserRole,
  WorkflowAnalysis,
} from '@cloner/shared';

const API_BASE = '/api';

// Active operator context (sent on governance/approval/audit headers so Four-Eyes RBAC works end-to-end)
let activeOperatorContext: ActiveOperator = {
  id: 'usr_maya_chen',
  name: 'Maya Chen',
  email: 'maya.chen@meridianbank.internal',
  role: 'maker',
  title: 'Senior Wire Operations Analyst',
  department: 'Global Treasury & Settlements',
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

async function apiRequest<T>(
  path: string,
  options?: RequestInit
): Promise<T> {
  const response = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers: {
      ...(options?.body instanceof FormData
        ? {}
        : { 'Content-Type': 'application/json' }),
      'X-Echoform-Actor-Id': activeOperatorContext.id,
      'X-Echoform-Actor-Name': activeOperatorContext.name,
      'X-Echoform-Actor-Role': activeOperatorContext.role,
      ...(options?.headers ?? {}),
    },
  });

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    let message = `Request failed (${response.status})`;
    try {
      const parsed = JSON.parse(text);
      if (parsed?.error) message = parsed.error;
    } catch {
      if (text) message = text;
    }
    throw new Error(message);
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
    }),

  // Sessions (App 1: Echoform Capture)
  listSessions: () => apiRequest<RecordingSessionSummary[]>('/sessions'),

  getSession: (id: string) => apiRequest<RecordingSession>(`/sessions/${id}`),

  createSession: (payload: {
    title: string;
    description?: string;
    platform: PlatformType;
  }) =>
    apiRequest<RecordingSession>('/sessions', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateSession: (
    id: string,
    payload: Partial<
      Pick<RecordingSession, 'title' | 'description' | 'platform' | 'stage' | 'status' | 'durationMs'>
    >
  ) =>
    apiRequest<RecordingSession>(`/sessions/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  deleteSession: (id: string) =>
    apiRequest<void>(`/sessions/${id}`, { method: 'DELETE' }),

  // Handoff from Echoform Capture (App 1) -> Echoform Workforce (App 2)
  handoffSession: (
    sessionId: string,
    payload?: { redactionApplied?: boolean; notes?: string }
  ) =>
    apiRequest<RecordingSession>(`/sessions/${sessionId}/handoff`, {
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
    return apiRequest<MediaAsset>(`/sessions/${sessionId}/media`, {
      method: 'POST',
      body: formData,
    });
  },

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
    apiRequest<TranscriptSegment[]>(`/sessions/${sessionId}/transcript`, {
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
    apiRequest<TranscriptSegment[]>(`/sessions/${sessionId}/transcript`, {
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
      keyframeUrl?: string;
    }
  ) =>
    apiRequest<StepMarker>(`/sessions/${sessionId}/markers`, {
      method: 'POST',
      body: JSON.stringify(marker),
    }),

  // Stage 2: Multimodal Analysis
  analyzeSession: (sessionId: string) =>
    apiRequest<{ session: RecordingSession; analysis: WorkflowAnalysis }>(
      `/sessions/${sessionId}/analyze`,
      { method: 'POST' }
    ),

  updateAnalysisSteps: (
    sessionId: string,
    payload: {
      summary?: string;
      goalStatement?: string;
      steps?: ObservedStep[];
    }
  ) =>
    apiRequest<WorkflowAnalysis>(`/sessions/${sessionId}/analysis`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  // Stage 3: Clarifying Interview
  generateQuestions: (sessionId: string, options?: { followUp?: boolean }) =>
    apiRequest<{
      questions: ClarificationQuestion[];
      readinessPercent: number;
    }>(`/sessions/${sessionId}/interview/generate`, {
      method: 'POST',
      body: JSON.stringify(options ?? {}),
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
    }>(`/sessions/${sessionId}/interview/${questionId}/answer`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  uploadAnswerAudio: (
    sessionId: string,
    questionId: string,
    audioBlob: Blob,
    transcriptFallback?: string
  ) => {
    const formData = new FormData();
    formData.append('audio', audioBlob, `answer-${questionId}.webm`);
    if (transcriptFallback) {
      formData.append('transcriptFallback', transcriptFallback);
    }
    return apiRequest<{
      question: ClarificationQuestion;
      transcribedText: string;
      readinessPercent: number;
    }>(`/sessions/${sessionId}/interview/${questionId}/voice`, {
      method: 'POST',
      body: formData,
    });
  },

  // Stage 4: AI Agent Synthesis, Lifecycle & Execution (App 2: Echoform Workforce)
  synthesizeAgent: (
    sessionId: string,
    overrides?: { customName?: string; customNotes?: string }
  ) =>
    apiRequest<{ agent: AgentSpec; session: RecordingSession }>(
      `/agents/synthesize/${sessionId}`,
      {
        method: 'POST',
        body: JSON.stringify(overrides ?? {}),
      }
    ),

  listAgents: () => apiRequest<AgentSpec[]>('/agents'),

  getAgent: (agentId: string) => apiRequest<AgentSpec>(`/agents/${agentId}`),

  updateAgent: (agentId: string, payload: Partial<AgentSpec>) =>
    apiRequest<AgentSpec>(`/agents/${agentId}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  promoteAgent: (agentId: string, targetEnvironment: AgentLifecycleStage) =>
    apiRequest<AgentSpec>(`/agents/${agentId}/promote`, {
      method: 'POST',
      body: JSON.stringify({ targetEnvironment }),
    }),

  deleteAgent: (agentId: string) =>
    apiRequest<void>(`/agents/${agentId}`, { method: 'DELETE' }),

  runAgent: (
    agentId: string,
    payload: { mode: 'dry_run' | 'live'; inputs: Record<string, unknown> }
  ) =>
    apiRequest<AgentRun>(`/agents/${agentId}/runs`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  listAgentRuns: (agentId: string) => apiRequest<AgentRun[]>(`/agents/${agentId}/runs`),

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
    apiRequest<AgentRun>(`/agents/${agentId}/runs/${runId}/approve`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  exportAgent: (agentId: string, format: ExportBundle['format']) =>
    apiRequest<ExportBundle>(`/agents/${agentId}/export?format=${format}`),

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
    apiRequest<EnterpriseConnector>(`/admin/connectors/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  deleteConnector: (id: string) =>
    apiRequest<void>(`/admin/connectors/${id}`, { method: 'DELETE' }),

  testConnector: (id: string) =>
    apiRequest<{
      ok: boolean;
      latencyMs: number;
      status: EnterpriseConnector['status'];
      message: string;
      connector: EnterpriseConnector;
    }>(`/admin/connectors/${id}/test`, { method: 'POST' }),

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
    apiRequest<GovernancePolicy>(`/admin/policies/${id}`, {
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
    apiRequest<AuditLogEntry[]>(`/admin/audit?limit=${limit}`),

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
};
