/** Modello condiviso tra estensione (host) e webview. */

export type MemberState = 'working' | 'waiting' | 'stopped' | 'killed' | 'done' | 'error' | 'blocked' | 'unknown';
export type SwarmStatus = 'active' | 'stalled' | 'idle' | 'done' | 'error';
export type TaskStatus = 'doing' | 'done' | 'waiting' | 'blocked';

export interface TokenUsage {
  input: number;
  output: number;
  cache: number;
}

export interface MemberView {
  name: string;
  role: string;
  conversationId?: string;
  model?: string;
  modelDisplayName?: string;
  state: MemberState;
  phase?: string;
  /** Frase leggibile: cosa sta facendo adesso. */
  activity: string;
  activityKind: string;
  lastActivityAt?: string;
  steps: number;
  tokens?: TokenUsage;
  unread: number;
  lastReadSeq?: number;
  lastPostSeq?: number;
  lastPostTime?: string;
  workspace?: string;
  branch?: string;
  taskTitle?: string;
  taskStatus?: TaskStatus;
  briefText?: string;
  startedAt?: string;
  elapsedMs?: number;
  trajectoryStatus?: string;
  terminationReason?: string;
  errors: number;
  lastResult?: string;
}

export interface TaskView {
  id: string;
  title: string;
  status: TaskStatus;
  assignee?: string;
  briefSeq?: number;
  doneSeq?: number;
  createdAt?: string;
  doneAt?: string;
  summary?: string;
}

export interface ActivityEvent {
  id: string;
  at?: string;
  kind: 'board' | 'tool' | 'planner' | 'error' | 'system' | 'done' | 'brief' | 'user';
  agent?: string;
  title: string;
  detail?: string;
  seq?: number;
}

/** Riga di un diff a livello di riga (visualizzazione step CODE_ACTION). */
export interface DiffLine {
  sign: '+' | '-' | ' ' | '@';
  text: string;
}

/** Step in formato "dettaglio" per il drawer Live Steps & Output di un agente. */
export interface StepDetail {
  index: number;
  at?: string;
  kind: string;
  status: 'running' | 'done' | 'error' | 'unknown';
  title: string;
  model?: string;
  tokens?: TokenUsage;
  /** CORTEX_STEP_TYPE_RUN_COMMAND */
  command?: string;
  stdout?: string;
  stderr?: string;
  exitCode?: number | null;
  /** CORTEX_STEP_TYPE_CODE_ACTION */
  diffFile?: string;
  diff?: DiffLine[];
  /** Blocco thinking/reasoning completo (planner). */
  thinking?: string;
  /** Testo della risposta del planner. */
  message?: string;
  /** Messaggio di errore (step ERROR_MESSAGE). */
  error?: string;
}

/** Arco della topologia dello swarm derivato dai messaggi della board. */
export interface TopologyEdge {
  from: string;
  to: string;
  kind: 'brief' | 'done' | 'message';
  at?: string;
}

/** Allerta proattiva (loop di comandi, deadlock) computata dall'estensione host. */
export interface SwarmAlert {
  id: string;
  kind: 'command_loop' | 'deadlock';
  member?: string;
  conversationId?: string;
  title: string;
  detail?: string;
  severity: 'warn' | 'error';
}

export interface ProgressView {
  total: number;
  done: number;
  doing: number;
  waiting: number;
  blocked: number;
  percent: number;
}

export interface SwarmView {
  id: string;
  title: string;
  prompt: string;
  product: string;
  backend: string;
  createdAt?: string;
  lastActivity?: string;
  status: SwarmStatus;
  statusReason?: string;
  progress: ProgressView;
  head: number;
  members: MemberView[];
  tasks: TaskView[];
  activity: ActivityEvent[];
  /** Archi recenti (board) per la vista topologica. */
  topology: TopologyEdge[];
  /** Allerte proattive (command loop, deadlock). */
  alerts: SwarmAlert[];
  coordinator?: string;
  workspace?: string;
  branch?: string;
  openBoardUri?: string;
}

export interface HistoryItem {
  conversationId: string;
  title: string;
  kind: 'coordinator' | 'worker' | 'conversation';
  swarmId?: string;
  agentName?: string;
  createdAt?: string;
  lastModified?: string;
  steps: number;
  status?: string;
  terminationReason?: string;
  model?: string;
  workspace?: string;
  branch?: string;
  /** Titolo dello swarm a cui appartiene (solo coordinator) */
  swarmTitle?: string;
}

export interface LsInfo {
  connected: boolean;
  version?: string;
  httpsPort?: number;
  product?: string;
  error?: string;
}

export interface ModelOption {
  id: string;
  displayName: string;
  remainingFraction?: number;
  resetTime?: string;
}

export interface SwarmSettings {
  language: string;
  pollInterval: number;
  showIdleSwarms: boolean;
  maxHistoryItems: number;
  notifyOn: string[];
  geminiHome?: string;
  openConversationCommands?: string[];
}

export interface Snapshot {
  generatedAt: string;
  locale?: string;
  maxHistoryItems?: number;
  ls: LsInfo;
  swarms: SwarmView[];
  history: HistoryItem[];
  models: ModelOption[];
  warnings: string[];
  settings?: SwarmSettings;
}

export type HostMessage =
  | { type: 'snapshot'; snapshot: Snapshot }
  | { type: 'error'; message: string }
  | { type: 'busy'; busy: boolean }
  | { type: 'toast'; level: 'info' | 'warn' | 'error'; message: string }
  | { type: 'steps'; swarmId: string; member: string; conversationId: string; steps: StepDetail[]; fetchedAt: string };

export type WebviewMessage =
  | { type: 'ready' }
  | { type: 'refresh' }
  | { type: 'openPanel' }
  | { type: 'openConversation'; conversationId: string }
  | { type: 'openWorkspace'; path: string }
  | { type: 'cancelAgent'; swarmId: string; conversationId: string; agentName?: string }
  | { type: 'cancelSwarm'; swarmId: string; conversationIds: string[] }
  | { type: 'cancelAllGlobal' }
  | { type: 'deleteConversation'; conversationId: string; title?: string }
  | { type: 'deleteSwarm'; swarmId: string; title?: string }
  | { type: 'deleteAllHistory' }
  | { type: 'copy'; text: string }
  | { type: 'selectSwarm'; swarmId: string | null }
  | { type: 'setFilter'; filter: string }
  | { type: 'loadSteps'; swarmId: string; conversationId: string; member: string }
  | { type: 'postToBoard'; swarmId: string; text: string; target?: string }
  | { type: 'nudgeAgent'; swarmId: string; conversationId: string; agentName: string }
  | { type: 'exportReport'; swarmId: string }
  | { type: 'stopActiveWorkers'; swarmId: string; conversationIds: string[]; agentNames: string[] }
  | { type: 'cleanupTerminatedWorkers'; swarmId: string; conversationIds: string[] }
  | { type: 'cleanupTerminatedGlobal' }
  | { type: 'viewWorkerDiff'; swarmId: string; agentName: string; branch?: string; baseBranch?: string; workspace?: string }
  | { type: 'openFile'; path: string; workspace?: string; line?: number }
  | { type: 'updateConfig'; key: string; value: any }
  | { type: 'runDoctor' };
