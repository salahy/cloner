import type {
  AgentRun,
  AgentSpec,
  ClarificationQuestion,
  DemoPresetInfo,
  ExportBundle,
  MediaAsset,
  MediaKind,
  ObservedStep,
  PlatformType,
  ProviderSettings,
  RecordingSession,
  RecordingSessionSummary,
  StepMarker,
  TranscriptSegment,
  UpdateSettingsPayload,
  WorkflowAnalysis,
} from '@cloner/shared';

const API_BASE = '/api';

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
      version: string;
      activeProvider: string;
      sessionCount: number;
      agentCount: number;
    }>('/health'),

  listDemoPresets: () => apiRequest<DemoPresetInfo[]>('/sessions/demos/presets'),

  createDemoSession: (presetId: DemoPresetInfo['id']) =>
    apiRequest<RecordingSession>('/sessions/demos', {
      method: 'POST',
      body: JSON.stringify({ presetId }),
    }),

  // Sessions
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

  // Stage 4: AI Agent Synthesis, Management & Execution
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

  listAgentRuns: (agentId: string) =>
    apiRequest<AgentRun[]>(`/agents/${agentId}/runs`),

  decideApproval: (
    agentId: string,
    runId: string,
    payload: { approved: boolean; note?: string }
  ) =>
    apiRequest<AgentRun>(`/agents/${agentId}/runs/${runId}/approve`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  exportAgent: (agentId: string, format: ExportBundle['format']) =>
    apiRequest<ExportBundle>(`/agents/${agentId}/export?format=${format}`),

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
