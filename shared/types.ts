export type CadenceMode = "standard" | "quiet" | "off";

export type TabProviderKind = string;

export type ReasoningEffort =
  | "off"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max";

export type ModelSlotRole = "inline" | "editorial";

export interface ModelSlot {
  provider: TabProviderKind;
  model: string;
  thinkingLevel?: ReasoningEffort;
}

export interface ProviderAuthFieldInfo {
  key: string;
  label: string;
  placeholder?: string;
  required?: boolean;
  secret?: boolean;
  help?: string;
}

export interface ProviderAuthMethodInfo {
  id: "api_key" | "oauth" | "local";
  label: string;
  description?: string;
  placeholder?: string;
  flowType?: "browser" | "device_code";
  keyOptional?: boolean;
  fields?: ProviderAuthFieldInfo[];
}

export type ProviderErrorSource = "tab" | "chat" | "cmd-k" | "verify";

export interface ProviderErrorInfo {
  message: string;
  source: ProviderErrorSource;
  at: string;
}

export interface ConnectProviderInfo {
  id: string;
  name: string;
  authMethods: ProviderAuthMethodInfo[];
  connected: boolean;
  hasStoredCredential?: boolean;
  authType?: "api_key" | "oauth" | "env" | "local";
  authSource?: string;
  baseUrl?: string;
  supportsBaseUrl?: boolean;
  defaultModel?: string;
  modelCount: number;
  lastError?: ProviderErrorInfo | null;
}

export type LocalModelStatus =
  | "available"
  | "downloading"
  | "partial"
  | "remote";

export type MlxStartupPhase = "starting" | "downloading" | "loading";

export interface MlxDownloadProgress {
  downloadedBytes: number;
  totalBytes: number | null;
  percent: number | null;
  filesDone?: number;
  filesTotal?: number;
}

export interface ProviderSignInStartResponse {
  url: string;
  instructions: string | null;
  userCode?: string;
  flowType: "browser" | "device_code";
  supportsManualCode: boolean;
}

export interface CatalogModelInfo {
  id: string;
  name: string;
  provider: string;
  providerName: string;
  contextWindow: number;
  maxTokens: number;
  reasoning: boolean;
  supportedThinkingLevels: ReasoningEffort[];
  supportsImages: boolean;
  supportsCache: boolean;
  localStatus?: LocalModelStatus;
  cost: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
  };
}

export interface ChatUsageInfo {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  contextTokens: number;
  totalCostUsd: number;
  contextWindow: number;
  modelId: string;
  provider: string;
}

export type MlxServerState =
  | "stopped"
  | "starting"
  | "running"
  | "error"
  | "missing_runtime";

export interface MlxServerStatus {
  state: MlxServerState;
  managed: boolean;
  baseUrl: string;
  port: number;
  model: string | null;
  loadedModels: string[];
  pid: number | null;
  runtime: string | null;
  logFile: string;
  phase?: MlxStartupPhase | null;
  download?: MlxDownloadProgress | null;
  statusMessage?: string | null;
  error: string | null;
}

export interface ProviderConfig {
  baseUrl: string;
  model: string;
  apiKey?: string;
}

export interface VoiceProfile {
  styleRules: string;
  excerpts: string;
  maxCompletionWords: number;
}

export type McpTransportKind = "http" | "stdio";

export interface McpServerConfig {
  id: string;
  name: string;
  enabled: boolean;
  transport: McpTransportKind;
  // HTTP (Streamable HTTP) fields
  url?: string;
  bearerToken?: string;
  headers?: Record<string, string>;
  // Stdio fields
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}

export interface McpToolInfo {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnly?: boolean;
}

export interface McpResourceInfo {
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
}

export interface McpServerStatus {
  id: string;
  name: string;
  enabled: boolean;
  transport: McpTransportKind;
  connected: boolean;
  tools: McpToolInfo[];
  resources: McpResourceInfo[];
  error?: string;
}

export type WebSearchProvider =
  | "auto"
  | "duckduckgo"
  | "tavily"
  | "exa"
  | "brave"
  | "searxng";

export type WebSearchSecretProvider = "tavily" | "exa" | "brave";

export interface WebSearchSettings {
  provider: WebSearchProvider;
  tavilyApiKey?: string;
  exaApiKey?: string;
  braveApiKey?: string;
  searxngUrl?: string;
}

export interface WorkspaceSettings {
  activeProvider: TabProviderKind;
  inlineModel: ModelSlot;
  editorialModel: ModelSlot;
  providerConfigs: Record<string, ProviderConfig>;
  customEndpoints?: Record<string, { baseUrl: string; model?: string }>;
  coreTabPrompt: string;
  voiceProfile: VoiceProfile;
  mcpServers: McpServerConfig[];
  webSearch?: WebSearchSettings;
}

export interface SecretStatus {
  backend: "keychain" | "memory" | "file";
  providers: Record<string, boolean>;
  mcpServers: Record<string, boolean>;
  webSearch?: Partial<Record<WebSearchSecretProvider, boolean>>;
}

export interface SettingsEnvelope {
  settings: WorkspaceSettings;
  secretStatus: SecretStatus;
}

export interface ClearSecretsInput {
  providers?: TabProviderKind[];
  mcpServers?: string[];
  webSearch?: WebSearchSecretProvider[];
}

export const INBOX_PROJECT_ID = "inbox";

export interface ProjectMeta {
  id: string;
  slug: string;
  name: string;
  description?: string;
  isDefault?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ResearchNoteMeta {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  source?: string;
  estimatedTokens?: number;
}

export interface ResearchNote extends ResearchNoteMeta {
  markdown: string;
}

export interface ChatThreadMeta {
  id: string;
  projectId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  originPostId?: string;
  hidden?: boolean;
  movedTo?: string;
  homeMacId?: string;
  homeMacName?: string;
  reachable?: boolean;
  isRemote?: boolean;
}

export interface ExportedChatEntry {
  sourceId: string;
  line: number;
  kind: string;
  model?: unknown;
  data?: unknown;
  headSourceId?: string;
}

export interface MovedChatPayload {
  projectId: string;
  threadId: string;
  meta: ChatThreadMeta;
  messages: ChatMessage[];
  entries: ExportedChatEntry[];
  attachments: string[];
}

export interface ChatThreadBundle {
  meta: ChatThreadMeta;
  messages: ChatMessage[];
}

export interface ChatAttachment {
  id: string;
  kind: "image" | "text";
  filename: string;
  mimeType: string;
  sizeBytes: number;
  url?: string;
  storedFilename?: string;
  textPreview?: string;
}

export interface ChatAttachmentInput {
  kind: "image" | "text";
  filename: string;
  mimeType: string;
  base64?: string;
  textContent?: string;
}

export type ChatActiveDocumentContext =
  | { kind: "post"; postId: string; title: string }
  | { kind: "research"; noteId: string; title: string }
  | { kind: "empty-project" };

export interface ProjectBundle {
  meta: ProjectMeta;
  researchNotes: ResearchNoteMeta[];
  chatThreads: ChatThreadMeta[];
}

export type ResearchUpdateAction =
  | "create_note"
  | "append_note"
  | "replace_note";

export interface ProposedResearchUpdate {
  id: string;
  projectId?: string;
  action: ResearchUpdateAction;
  noteId?: string;
  title: string;
  content: string;
  rationale: string;
  status?: "pending" | "applied" | "dismissed";
  appliedTarget?: { projectId: string; noteId?: string };
}

export interface ProposedToolCall {
  id: string;
  serverId: string;
  serverName: string;
  toolName: string;
  arguments: Record<string, unknown>;
  summary: string;
  status?: "pending" | "approved" | "rejected";
  resultPreview?: string;
  isError?: boolean;
}

export interface PostMeta {
  id: string;
  slug: string;
  title: string;
  projectId?: string;
  tabResearchNoteIds?: string[];
  createdAt: string;
  updatedAt: string;
}

export interface TabResearchNote {
  id?: string;
  title: string;
  markdown: string;
}

export interface SnapshotMeta {
  id: string;
  name: string;
  createdAt: string;
}

export interface ProposedEdit {
  id: string;
  targetText: string;
  replacementText: string;
  rationale: string;
  postId?: string;
  postTitle?: string;
  projectId?: string;
  projectName?: string;
  status?: "pending" | "accepted" | "rejected";
}

export interface ProposedPostCreation {
  id: string;
  projectId: string;
  projectName?: string;
  title: string;
  markdown: string;
  rationale: string;
  status?: "pending" | "created" | "dismissed";
  createdPostId?: string;
}

export interface AppliedResearchWrite {
  id: string;
  projectId: string;
  projectName?: string;
  action: "create_note" | "append_note" | "replace_note";
  noteId: string;
  title: string;
  rationale: string;
  previousState: { title: string; markdown: string; updatedAt: string } | null;
  writtenUpdatedAt: string;
  status: "applied" | "undone";
}

export interface ChatToolTrace {
  id?: string;
  serverId?: string;
  tool: string;
  summary: string;
  status?: "running" | "done" | "error";
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  createdAt: string;
  kind?: "compaction";
  attachments?: ChatAttachment[];
  thinking?: string;
  model?: string;
  usage?: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    costUsd?: number;
  };
  proposedEdits?: ProposedEdit[];
  proposedPostCreations?: ProposedPostCreation[];
  proposedResearchUpdates?: ProposedResearchUpdate[];
  appliedResearchWrites?: AppliedResearchWrite[];
  proposedToolCalls?: ProposedToolCall[];
  toolTraces?: ChatToolTrace[];
}

export interface PostBundle {
  meta: PostMeta;
  markdown: string;
  chatMessages: ChatMessage[];
  snapshots: SnapshotMeta[];
}

export interface EditDiffEntry {
  timestamp: string;
  before: string;
  after: string;
  blockIndex?: number;
}

export interface TabCompletionRequest {
  postId: string;
  postTitle?: string;
  docMarkdown: string;
  prefix: string;
  suffix: string;
  cursorOffset: number;
  editableRegionBefore?: string;
  projectName?: string;
  researchNoteIds?: string[] | null;
  researchNotes?: TabResearchNote[];
  recentEdits: EditDiffEntry[];
  cadence: CadenceMode;
}

export interface TabCompletionResponse {
  suggestion: string;
  provider: TabProviderKind;
  model: string;
  latencyMs: number;
  cachedInputTokens?: number;
  skippedReason?: string;
}

export interface DocumentBlock {
  blockIndex: number;
  type: string;
  text: string;
  from: number;
  to: number;
}

export interface NextEditRequest {
  postId: string;
  postTitle?: string;
  blocks: Array<{ blockIndex: number; type: string; text: string }>;
  activeBlockIndex: number;
  recentEdits: EditDiffEntry[];
  projectName?: string;
  researchNoteIds?: string[] | null;
  researchNotes?: TabResearchNote[];
}

export interface NextEditSuggestion {
  blockIndex: number;
  originalText: string;
  proposedText: string;
  reason: string;
}

export interface NextEditResponse {
  suggestion: NextEditSuggestion | null;
  provider: TabProviderKind;
  model: string;
  latencyMs: number;
  skippedReason?: string;
}

export interface CmdKRequest {
  postId: string;
  postTitle?: string;
  instruction: string;
  selectedText: string;
  docMarkdown: string;
  projectName?: string;
  researchNoteIds?: string[] | null;
  researchNotes?: TabResearchNote[];
}

export interface CmdKResponse {
  replacementText: string;
  summary: string;
  provider: TabProviderKind;
  model: string;
  latencyMs: number;
  error?: string;
}

export type TrajectoryKind = "tab" | "next_edit" | "cmd_k" | "chat";

export interface TabTelemetryStats {
  totalEvents: number;
  acceptedFull: number;
  acceptedPartial: number;
  rejectedExplicit: number;
  typedOver: number;
  acceptRate: number;
  avgLatencyMs: number;
  byKind: Record<TrajectoryKind, number>;
}

export type TrajectoryOutcome =
  | "accepted_full"
  | "accepted_partial"
  | "rejected_explicit"
  | "typed_over";

export interface TrajectoryEventInput {
  id: string;
  postId: string;
  kind: TrajectoryKind;
  timestamp: string;
  docSnapshot: string;
  researchNoteIds?: string[];
  recentEdits: EditDiffEntry[];
  editableRegionBefore: string;
  cursorOffset: number;
  prediction: string;
  provider: TabProviderKind;
  model: string;
  latencyMs: number;
  outcome: TrajectoryOutcome;
  acceptedText?: string;
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  costUsd?: number;
}

export interface TrajectorySettleInput {
  id: string;
  postId: string;
  editableRegionAfter: string;
  settledAt: string;
}

export interface TrajectoryLogEntry {
  type: "event";
  id: string;
  postId: string;
  kind: TrajectoryKind;
  timestamp: string;
  contextRef: string;
  recentEdits: EditDiffEntry[];
  editableRegionBefore: string;
  cursorOffset: number;
  prediction: string;
  provider: TabProviderKind;
  model: string;
  latencyMs: number;
  outcome: TrajectoryOutcome;
  acceptedText?: string;
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  costUsd?: number;
}

export interface TrajectorySettleEntry {
  type: "settle";
  id: string;
  postId: string;
  editableRegionAfter: string;
  settledAt: string;
}

export interface OutlineHeading {
  level: number;
  text: string;
  pos: number;
}

// ---------------------------------------------------------------------------
// Multi-Mac Tailscale Peering (Phase 1)
// ---------------------------------------------------------------------------

export interface TailnetDevice {
  name: string;
  address: string;
  ip: string | null;
  os: string;
  online: boolean;
}

export interface TailscaleStatus {
  installed: boolean;
  running: boolean;
  ip: string | null;
  dnsName: string | null;
  devices: TailnetDevice[];
  error: string | null;
}

export interface PeerIdentity {
  macId: string;
  name: string;
}

export interface PeerHello extends PeerIdentity {
  host: string;
  protocol: number;
}

export interface PeerSummary {
  macId: string;
  name: string;
  host: string;
  pairedAt: string;
  lastSeenAt: string;
  outdated: boolean;
  reachable: boolean;
}

export interface PairingCodeInfo {
  code: string;
  expiresAt: string;
  host: string;
  port: number;
}

export interface PeersStatusResponse {
  self: PeerIdentity & {
    host: string | null;
    port: number;
  };
  tailscale: TailscaleStatus;
  peers: PeerSummary[];
  activeCode: PairingCodeInfo | null;
  listening: boolean;
  peerError: string | null;
}

// ---------------------------------------------------------------------------
// Multi-Mac Document, Asset & Settings Sync (Phase 2)
// ---------------------------------------------------------------------------

export interface SyncConflict {
  id: string;
  path: string;
  entityKind: "post" | "research" | "project" | "other";
  postId?: string;
  projectId?: string;
  noteId?: string;
  title: string;
  fromMacId: string;
  fromMacName: string;
  createdAt: string;
  localContent: string;
  remoteContent: string;
}

export interface AssetManifestEntry {
  scope: "post" | "project";
  ownerId: string;
  filename: string;
  sizeBytes: number;
}

export type WorkspaceEvent =
  | {
      type: "workspace_changed";
      reason: "sync" | "local";
      docs?: boolean;
      assets?: boolean;
      settings?: boolean;
      chats?: boolean;
      conflicts?: number;
    }
  | {
      type: "peers_changed";
    };

// ---------------------------------------------------------------------------
// Global Search (⌘K)
// ---------------------------------------------------------------------------

export type SearchResultKind = "post" | "research" | "project" | "chat";

export interface SearchResultItem {
  kind: SearchResultKind;
  id: string;
  title: string;
  projectId: string;
  projectName: string;
  updatedAt: string;
  snippet?: string;
  matchedIn: "title" | "body" | "both";
  score: number;
  isRemote?: boolean;
  homeMacName?: string;
  reachable?: boolean;
  messageCount?: number;
  description?: string;
  isDefault?: boolean;
  source?: string;
}

export interface SearchResponse {
  query: string;
  results: SearchResultItem[];
  total: number;
}
