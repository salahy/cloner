export type PlatformType = 'desktop' | 'mobile' | 'web' | 'cross-platform';

export type SessionStage = 'capture' | 'understand' | 'interview' | 'agent';

export type SessionStatus =
  | 'recording'
  | 'captured'
  | 'analyzing'
  | 'analyzed'
  | 'interviewing'
  | 'ready_to_build'
  | 'handed_off'
  | 'agent_built';

export type AIProviderId = 'local' | 'gemini' | 'openai' | 'anthropic';

export type AppMode = 'capture' | 'workforce';

export type UserRole = 'maker' | 'checker' | 'admin' | 'auditor';

export interface ActiveOperator {
  id: string;
  name: string;
  email: string;
  role: UserRole;
  title: string;
  department: string;
}

export type MediaKind =
  | 'screen_video'
  | 'voice_audio'
  | 'keyframe'
  | 'combined_recording';

export interface MediaAsset {
  id: string;
  sessionId: string;
  kind: MediaKind;
  filename: string;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  url: string;
  durationMs?: number;
  timestampMs?: number;
  label?: string;
  createdAt: string;
}

export interface TranscriptSegment {
  id: string;
  sessionId: string;
  startMs: number;
  endMs: number;
  text: string;
  speaker: 'user' | 'system';
  source: 'live_stt' | 'whisper' | 'gemini' | 'manual' | 'demo';
}

export interface StepMarker {
  id: string;
  sessionId: string;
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

export type StepActionType =
  | 'open_app'
  | 'navigate'
  | 'click'
  | 'type'
  | 'read_data'
  | 'send_email'
  | 'decision'
  | 'copy_paste'
  | 'upload_download'
  | 'api_call'
  | 'other';

export interface ObservedStep {
  id: string;
  index: number;
  timestampMs: number;
  title: string;
  appName: string;
  actionType: StepActionType;
  visualObservation: string;
  voiceIntent: string;
  targetElement?: string;
  windowTitle?: string;
  processName?: string;
  keyboardShortcut?: string;
  excelContext?: string;
  inputValues?: string[];
  confidence: number;
  keyframeUrl?: string;
}

export type VariableType =
  | 'string'
  | 'email'
  | 'url'
  | 'number'
  | 'boolean'
  | 'secret'
  | 'file'
  | 'list';

export interface DetectedVariable {
  name: string;
  label: string;
  type: VariableType;
  description: string;
  exampleValue?: string;
  required: boolean;
  source: 'visual' | 'voice' | 'inferred' | 'interview';
}

export type AppCategory =
  | 'email'
  | 'browser'
  | 'desktop_app'
  | 'mobile_app'
  | 'spreadsheet'
  | 'chat'
  | 'crm'
  | 'files'
  | 'api'
  | 'other';

export type AgentCapability =
  | 'email.read'
  | 'email.send'
  | 'browser.automate'
  | 'spreadsheet.ops'
  | 'http.request'
  | 'fs.read_write'
  | 'desktop.action'
  | 'mobile.action'
  | 'llm.reason'
  | 'notify.user'
  | 'schedule.cron'
  | 'mcp.call'
  | 'agent.delegate'
  | 'knowledge.search'
  | 'memory.ops'
  | 'code.transform';

export interface DetectedApp {
  name: string;
  category: AppCategory;
  platform: PlatformType;
  suggestedCapability: AgentCapability;
  isCustomApp?: boolean;
  executableHint?: string;
  automationStrategy?:
    | 'api_connector'
    | 'excel_com_graph'
    | 'outlook_com'
    | 'windows_uia'
    | 'macos_ax'
    | 'playwright_web'
    | 'vision_rpa';
}

export type AmbiguityCategory =
  | 'trigger'
  | 'decision_rule'
  | 'credentials'
  | 'edge_case'
  | 'approval_gate'
  | 'output_format'
  | 'scope'
  | 'identity';

export interface AmbiguityItem {
  id: string;
  category: AmbiguityCategory;
  summary: string;
  severity: 'high' | 'medium' | 'low';
  resolved: boolean;
}

export interface WorkflowAnalysis {
  id: string;
  sessionId: string;
  summary: string;
  goalStatement: string;
  detectedPlatform: PlatformType;
  providerUsed: AIProviderId;
  steps: ObservedStep[];
  detectedApps: DetectedApp[];
  detectedVariables: DetectedVariable[];
  ambiguities: AmbiguityItem[];
  estimatedTimeSavedMinutes: number;
  automationFeasibility: 'high' | 'medium' | 'assisted';
  createdAt: string;
  updatedAt: string;
}

export interface ClarificationQuestion {
  id: string;
  sessionId: string;
  round: number;
  orderIndex: number;
  category: AmbiguityCategory;
  question: string;
  whyAsking: string;
  suggestedOptions: string[];
  required: boolean;
  answer?: string;
  answerAudioUrl?: string;
  answeredAt?: string;
}

export interface HandoffPackage {
  handedOffAt: string;
  handedOffBy: string;
  handedOffRole: UserRole;
  redactionApplied: boolean;
  redactedFieldCount: number;
  packageDigestSha256: string;
  notes?: string;
}

export interface AgentToolBinding {
  id: string;
  name: string;
  capability: AgentCapability;
  description: string;
  configSchema: Record<string, string>;
  requiresApproval: boolean;
  status: 'ready' | 'needs_config' | 'simulated';
  connectorId?: string;
}

export interface AgentBlueprintStep {
  id: string;
  order: number;
  title: string;
  description: string;
  capability: AgentCapability;
  actionParams: Record<string, unknown>;
  condition?: string;
  requiresHumanApproval: boolean;
  approvalPrompt?: string;
  onError: 'retry' | 'ask_human' | 'skip' | 'abort';
  maxRetries: number;
  connectorId?: string;
}

export interface AgentTrigger {
  type:
    | 'manual'
    | 'schedule'
    | 'email_received'
    | 'webhook'
    | 'app_event'
    | 'file_watch';
  description: string;
  cronExpression?: string;
  enabled: boolean;
}

export interface AgentEdgeCaseRule {
  condition: string;
  action: string;
}

export type AgentLifecycleStage = 'draft' | 'staging' | 'production';

export type AgentArchetype =
  | 'workflow_ops'
  | 'autonomous_react'
  | 'conversational_rag'
  | 'browser_web'
  | 'desktop_rpa'
  | 'data_analyst'
  | 'mcp_specialist'
  | 'multi_agent_supervisor';

export interface AgentSpec {
  id: string;
  sessionId: string;
  name: string;
  codename: string;
  tagline: string;
  description: string;
  archetype?: AgentArchetype;
  avatarColor: string;
  avatarInitials: string;
  version: number;
  status: 'draft' | 'active' | 'paused';
  environment: AgentLifecycleStage;
  createdBy?: string;
  approvedBy?: string;
  targetPlatform: PlatformType;
  persona: {
    role: string;
    tone: string;
    communicationStyle: string;
  };
  systemPrompt: string;
  trigger: AgentTrigger;
  webhookEnabled?: boolean;
  hasWebhookSecret?: boolean;
  inputs: DetectedVariable[];
  tools: AgentToolBinding[];
  blueprint: AgentBlueprintStep[];
  guardrails: string[];
  edgeCaseRules: AgentEdgeCaseRule[];
  successCriteria: string[];
  providerUsed: AIProviderId;
  createdAt: string;
  updatedAt: string;
}

export type RunStepStatus =
  | 'pending'
  | 'running'
  | 'awaiting_approval'
  | 'completed'
  | 'failed'
  | 'skipped'
  | 'rejected';

export interface RunArtifact {
  label: string;
  type: 'email_preview' | 'json' | 'text' | 'script' | 'http_response' | 'screenshot' | 'table';
  content: string;
}

export interface RunStepLog {
  stepId: string;
  order: number;
  title: string;
  capability: AgentCapability;
  connectorName?: string;
  status: RunStepStatus;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  inputSnapshot?: Record<string, unknown>;
  outputSummary?: string;
  artifacts?: RunArtifact[];
  approvalPrompt?: string;
  policyTriggered?: string;
  approvalDecision?: {
    approved: boolean;
    note?: string;
    decidedBy?: string;
    decidedRole?: UserRole;
    signatureHash?: string;
    decidedAt: string;
  };
}

export interface AgentRun {
  id: string;
  agentId: string;
  agentName?: string;
  initiatedBy?: string;
  initiatedRole?: UserRole;
  mode: 'dry_run' | 'live';
  status: 'running' | 'awaiting_approval' | 'completed' | 'failed' | 'cancelled';
  inputs: Record<string, unknown>;
  steps: RunStepLog[];
  summary?: string;
  startedAt: string;
  finishedAt?: string;
}

export interface RecordingSession {
  id: string;
  title: string;
  description: string;
  platform: PlatformType;
  stage: SessionStage;
  status: SessionStatus;
  durationMs: number;
  recordedBy?: string;
  handoff?: HandoffPackage;
  createdAt: string;
  updatedAt: string;
  media: MediaAsset[];
  transcript: TranscriptSegment[];
  markers: StepMarker[];
  analysis?: WorkflowAnalysis;
  questions: ClarificationQuestion[];
  agentId?: string;
}

export interface RecordingSessionSummary {
  id: string;
  title: string;
  description: string;
  platform: PlatformType;
  stage: SessionStage;
  status: SessionStatus;
  durationMs: number;
  recordedBy?: string;
  handedOffAt?: string;
  mediaCount: number;
  transcriptCount: number;
  stepCount: number;
  answeredQuestions: number;
  totalQuestions: number;
  agentId?: string;
  agentName?: string;
  thumbnailUrl?: string;
  createdAt: string;
  updatedAt: string;
}

// ============================================================================
// Enterprise Admin Portal: Connectors, Policies, Vault, Governance & Audit
// ============================================================================

export type ConnectorCategory =
  | 'email'
  | 'core_banking'
  | 'spreadsheet'
  | 'compliance_portal'
  | 'desktop_vdi'
  | 'messaging'
  | 'mcp_custom';

export type ConnectorRiskTier =
  | 'READ_ONLY'
  | 'REVERSIBLE_WRITE'
  | 'HIGH_RISK_APPROVAL';

export type ConnectorAuthType =
  | 'vault_oauth2'
  | 'vault_mtls'
  | 'vault_api_key'
  | 'local_sandbox'
  | 'smtp_basic'
  | 'mcp_bearer';

export interface EnterpriseConnector {
  id: string;
  slug: string;
  name: string;
  vendor: string;
  category: ConnectorCategory;
  description: string;
  capabilities: AgentCapability[];
  riskTier: ConnectorRiskTier;
  authType: ConnectorAuthType;
  endpointUrl: string;
  vaultSecretPath: string;
  allowedDomains: string[];
  rateLimitPerHour: number;
  enabled: boolean;
  status: 'connected' | 'degraded' | 'disconnected' | 'sandbox_live';
  hasSecretConfigured: boolean;
  lastTestedAt?: string;
  lastTestMessage?: string;
  config: Record<string, string>;
  createdAt: string;
  updatedAt: string;
}

export interface CreateConnectorPayload {
  name: string;
  vendor: string;
  category: ConnectorCategory;
  description: string;
  capabilities: AgentCapability[];
  riskTier: ConnectorRiskTier;
  authType: ConnectorAuthType;
  endpointUrl: string;
  vaultSecretPath: string;
  allowedDomains?: string[];
  rateLimitPerHour?: number;
  enabled?: boolean;
  secretValue?: string;
  config?: Record<string, string>;
}

export interface UpdateConnectorPayload {
  name?: string;
  description?: string;
  riskTier?: ConnectorRiskTier;
  authType?: ConnectorAuthType;
  endpointUrl?: string;
  vaultSecretPath?: string;
  allowedDomains?: string[];
  rateLimitPerHour?: number;
  enabled?: boolean;
  secretValue?: string;
  config?: Record<string, string>;
}

export interface GovernancePolicy {
  id: string;
  name: string;
  description: string;
  category: 'maker_checker' | 'egress' | 'privacy' | 'rate_limit' | 'promotion';
  enabled: boolean;
  enforcement: 'block' | 'require_approval' | 'redact' | 'audit_only';
  thresholdAmount?: number;
  allowedDomains?: string[];
  requireFourEyes?: boolean;
  updatedAt: string;
}

export interface SecurityGovernanceConfig {
  ssoProvider: 'entra_id' | 'okta' | 'ping_identity' | 'local_demo';
  ssoTenantDomain: string;
  ssoEnforced: boolean;
  vaultProvider: 'hashicorp_vault' | 'cyberark' | 'azure_key_vault' | 'aws_secrets' | 'local_encrypted';
  vaultAddress: string;
  fourEyesEnforced: boolean;
  piiRedactionEnabled: boolean;
  sensitiveWindowBlocklist: string[];
  rawMediaRetentionDays: number;
  auditRetentionYears: number;
  siemExportTarget: 'none' | 'splunk' | 'microsoft_sentinel' | 'datadog';
  siemEndpoint: string;
  updatedAt: string;
}

export interface AuditLogEntry {
  id: string;
  seq: number;
  timestamp: string;
  actorId: string;
  actorName: string;
  actorRole: UserRole;
  appSource: 'capture' | 'workforce' | 'runtime' | 'admin';
  action: string;
  resourceType: 'session' | 'handoff' | 'agent' | 'run' | 'approval' | 'connector' | 'policy' | 'security' | 'sandbox';
  resourceId: string;
  summary: string;
  outcome: 'success' | 'blocked' | 'rejected' | 'warning';
  metadata: Record<string, unknown>;
  prevHash: string;
  entryHash: string;
}

export interface AuditVerificationResult {
  valid: boolean;
  totalEntries: number;
  checkedEntries: number;
  brokenAtSeq?: number;
  headHash: string;
  verifiedAt: string;
}

export interface PendingApprovalItem {
  runId: string;
  agentId: string;
  agentName: string;
  agentCodename: string;
  mode: 'dry_run' | 'live';
  initiatedBy: string;
  initiatedRole: UserRole;
  stepId: string;
  stepOrder: number;
  stepTitle: string;
  capability: AgentCapability;
  connectorName?: string;
  approvalPrompt: string;
  policyTriggered?: string;
  artifacts: RunArtifact[];
  startedAt: string;
}

// ============================================================================
// Live Stateful Enterprise Bank-Ops Sandbox Systems (Real Scenario Runtime)
// ============================================================================

export interface SandboxMailMessage {
  id: string;
  folder: 'inbox' | 'sent';
  from: string;
  to: string;
  cc?: string;
  subject: string;
  body: string;
  wireRef?: string;
  severity?: 'urgent' | 'normal';
  receivedAt: string;
  read: boolean;
}

export interface SandboxWireRecord {
  wireRef: string;
  accountNumber: string;
  counterparty: string;
  currency: string;
  instructedAmount: number;
  settledAmount: number;
  varianceAmount: number;
  valueDate: string;
  cutoffWindow: string;
  status: 'UNRECONCILED' | 'HOLD_PLACED' | 'RELEASED' | 'RESOLVED';
  holdReference?: string;
  holdPlacedBy?: string;
  holdPlacedAt?: string;
  notes?: string;
}

export interface SandboxReconEntry {
  id: string;
  batchId: string;
  wireRef: string;
  instructedAmount: number;
  settledAmount: number;
  varianceAmount: number;
  thresholdExceeded: boolean;
  reconciledBy: string;
  reconciledAt: string;
  status: 'OPEN_VARIANCE' | 'MATCHED' | 'ESCALATED';
}

export interface SandboxComplianceCase {
  caseId: string;
  wireRef: string;
  counterparty: string;
  varianceAmount: number;
  severity: 'HIGH' | 'MEDIUM' | 'LOW';
  status: 'OPEN_PENDING_REVIEW' | 'UNDER_INVESTIGATION' | 'CLOSED';
  sanctionsScreenResult: 'CLEAR' | 'REVIEW_REQUIRED';
  filedBy: string;
  filedAt: string;
  summary: string;
}

export interface LiveSandboxState {
  mails: SandboxMailMessage[];
  wires: SandboxWireRecord[];
  reconEntries: SandboxReconEntry[];
  complianceCases: SandboxComplianceCase[];
  lastUpdatedAt: string;
}

export interface ProviderSettings {
  activeProvider: AIProviderId;
  privacyMode: 'local_only' | 'redacted_cloud' | 'standard_cloud';
  geminiModel: string;
  openaiModel: string;
  anthropicModel: string;
  hasGeminiKey: boolean;
  hasOpenaiKey: boolean;
  hasAnthropicKey: boolean;
  captureKeyframeIntervalSec: number;
  speechLanguage: string;
  smtpConfigured: boolean;
  smtpHost?: string;
  smtpPort?: number;
  smtpFrom?: string;
}

export interface UpdateSettingsPayload {
  activeProvider?: AIProviderId;
  privacyMode?: 'local_only' | 'redacted_cloud' | 'standard_cloud';
  geminiApiKey?: string;
  openaiApiKey?: string;
  anthropicApiKey?: string;
  geminiModel?: string;
  openaiModel?: string;
  anthropicModel?: string;
  captureKeyframeIntervalSec?: number;
  speechLanguage?: string;
  smtpHost?: string;
  smtpPort?: number;
  smtpUser?: string;
  smtpPass?: string;
  smtpFrom?: string;
}

export interface DemoPresetInfo {
  id: 'bank_wire_ops' | 'custom_desktop_excel_ops' | 'kyc_email_onboarding' | 'mobile_expense_approval';
  title: string;
  subtitle: string;
  platform: PlatformType;
  durationSec: number;
  apps: string[];
  description: string;
}

export interface ExportBundle {
  format: 'json' | 'node_script' | 'mcp_tool' | 'prompt_spec' | 'sop_markdown';
  filename: string;
  mimeType: string;
  content: string;
}

// ============================================================================
// Echoform v3: Production Auth, MCP, RAG Knowledge, Memory, Chat & Triggers
// ============================================================================

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  role: UserRole;
  title: string;
  department: string;
  active: boolean;
  mustChangePassword?: boolean;
  createdAt: string;
  lastLoginAt?: string;
}

export interface AuthSessionState {
  authenticated: boolean;
  authMode: 'demo_hybrid' | 'enforced';
  encryptionAtRest: boolean;
  user: AuthUser;
}

export interface CreateUserPayload {
  email: string;
  name: string;
  password: string;
  role: UserRole;
  title?: string;
  department?: string;
}

export interface AgentKnowledgeDoc {
  id: string;
  agentId: string;
  title: string;
  sourceType: 'sop' | 'policy' | 'csv' | 'markdown' | 'notes';
  content: string;
  chunkCount: number;
  sizeBytes: number;
  createdBy: string;
  createdAt: string;
}

export interface AgentMemoryItem {
  id: string;
  agentId: string;
  key: string;
  value: string;
  kind: 'fact' | 'preference' | 'episodic' | 'rule';
  updatedBy: string;
  updatedAt: string;
}

export interface AgentChatCitation {
  docId: string;
  docTitle: string;
  excerpt: string;
  score: number;
}

export interface AgentChatMessage {
  id: string;
  agentId: string;
  role: 'user' | 'assistant';
  content: string;
  citations?: AgentChatCitation[];
  triggeredRunId?: string;
  memoryUpdates?: string[];
  createdAt: string;
}

export interface McpToolDescriptor {
  name: string;
  description: string;
  inputSchema?: Record<string, unknown>;
}

export interface McpDiscoveryResult {
  connectorId: string;
  connectorName: string;
  endpointUrl: string;
  protocolVersion: string;
  serverName: string;
  tools: McpToolDescriptor[];
  latencyMs: number;
  discoveredAt: string;
}

export interface McpToolCallResult {
  ok: boolean;
  toolName: string;
  latencyMs: number;
  output: unknown;
  error?: string;
}

export interface WebhookConfigInfo {
  agentId: string;
  enabled: boolean;
  webhookPath: string;
  hasSecret: boolean;
  secretPreview?: string;
  lastTriggeredAt?: string;
  triggerCount: number;
}

export interface SchedulerStatus {
  running: boolean;
  tickIntervalMs: number;
  lastTickAt?: string;
  scheduledAgents: Array<{
    agentId: string;
    agentName: string;
    cronExpression: string;
    enabled: boolean;
    lastFiredAt?: string;
  }>;
}

export interface DesktopWorkerJob {
  id: string;
  agentId: string;
  runId: string;
  stepId: string;
  platform: PlatformType;
  targetApp: string;
  actionScript: string;
  status: 'queued' | 'claimed' | 'completed' | 'failed';
  workerId?: string;
  output?: string;
  createdAt: string;
  completedAt?: string;
}

export interface AgentArchetypeTemplate {
  id: string;
  archetype: AgentArchetype;
  name: string;
  tagline: string;
  description: string;
  platform: PlatformType;
  capabilities: AgentCapability[];
  sampleTrigger: string;
  highlights: string[];
}

export interface ReadinessCheckItem {
  id: string;
  category: 'security' | 'runtime' | 'governance' | 'observability';
  label: string;
  status: 'pass' | 'warn' | 'fail';
  detail: string;
}

export interface ProductionReadinessReport {
  scorePercent: number;
  environment: string;
  encryptionAlgorithm: string;
  authMode: 'demo_hybrid' | 'enforced';
  checks: ReadinessCheckItem[];
  generatedAt: string;
}

export interface WorkerTokenSummary {
  id: string;
  name: string;
  workerIdPrefix?: string;
  tokenPrefix: string;
  scopes: string[];
  createdBy: string;
  createdAt: string;
  lastUsedAt?: string;
  expiresAt?: string;
  revokedAt?: string;
}

export interface RetentionRunSummary {
  archivedRuns: number;
  prunedRuns: number;
  archivedJobs: number;
  prunedJobs: number;
  archivedAuditRows: number;
  archivePath: string | null;
  ranAt: string;
}

export interface RetentionStatus {
  runsRetentionDays: number;
  jobsRetentionDays: number;
  auditArchiveDays: number;
  archiveDir: string;
  lastRun: RetentionRunSummary | null;
}
