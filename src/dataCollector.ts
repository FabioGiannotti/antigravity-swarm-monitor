import * as fs from 'fs';
import * as path from 'path';
import {
  ActivityEvent,
  DiffLine,
  HistoryItem,
  MemberState,
  MemberView,
  ModelOption,
  ProgressView,
  Snapshot,
  StepDetail,
  SwarmSettings,
  SwarmAlert,
  SwarmStatus,
  SwarmView,
  TaskStatus,
  TaskView,
  TopologyEdge,
  LsInfo,
} from './model';
import { HubInfo, brainDirs, listProductDirs, readHubs } from './discovery';
import { CollectorStrings, collectorStrings, langToLocale, resolveLang } from './i18n';
import { getAllTrajectories, getTrajectorySteps, lsCall, ModelInfo, TrajectoryStep, TrajectorySummary } from './lsClient';
import {
  BoardMessage,
  SidecarStep,
  SwarmDirData,
  findSwarmDirs,
  readBoard,
  readMembers,
  readStepsTail,
  readSubagentDescriptor,
  readTranscriptTail,
  TranscriptStep,
} from './swarmStore';

export interface SnapshotOptions {
  showIdleSwarms?: boolean;
  maxHistoryItems?: number;
  locale?: string;
  settings?: SwarmSettings;
}

/** Estrae un titolo leggibile da un brief (Obiettivo / titolo markdown / prima frase). */
export function briefTitle(brief: string, fallback = '(unspecified goal)'): string {
  const stripped = (brief || '').replace(/^@[a-z0-9_-]+\s*/i, '').trim();
  const candidates = [
    /\*\*(?:Obiettivo|Objective)[^*]*\*\*\s*:?\s*([^\n]+)/i.exec(stripped)?.[1],
    /^#{1,4}\s+(.+)$/m.exec(stripped)?.[1],
    /\*\*([^*]{12,180})\*\*/.exec(stripped)?.[1],
    /^([^\n]+)/.exec(stripped)?.[1],
  ].filter(Boolean) as string[];
  for (const c of candidates) {
    const clean = c.replace(/[*`_]/g, '').replace(/\s+/g, ' ').trim();
    if (!clean || clean.length < 8) continue;
    const words = clean.split(' ');
    if (words.length > 10 && !/[.:]/.test(clean.slice(0, 40))) {
      // Frase troppo lunga e senza punteggiatura iniziale: non è un titolo.
      const cut = clean.slice(0, 120);
      return truncate(cut.slice(0, cut.lastIndexOf('.') > 40 ? cut.lastIndexOf('.') + 1 : 120), 190);
    }
    if (words.length > 30) return truncate(words.slice(0, 22).join(' ') + '…', 190);
    return truncate(clean, 190);
  }
  return truncate(stripped.replace(/[*`_]/g, ' '), 190) || fallback;
}

function truncate(input: unknown, n: number): string {
  if (input === null || input === undefined) return '';
  let s = typeof input === 'string' ? input : typeof input === 'object' ? JSON.stringify(input) : String(input);
  const clean = s.replace(/\s+/g, ' ').trim();
  return clean.length > n ? clean.slice(0, n - 1) + '…' : clean;
}

function parseDate(s?: string): number | null {
  if (!s) return null;
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

function isoOf(s?: string): string | undefined {
  const t = parseDate(s);
  return t ? new Date(t).toISOString() : undefined;
}

function shortPath(p?: string): string {
  if (!p) return '';
  const clean = p.replace(/^file:\/\/\/?/i, '').replace(/\//g, path.sep);
  const parts = clean.split(/[\\/]/).filter(Boolean);
  return parts.slice(-2).join('/');
}

/** Nome della chiave payload per un tipo di step (es. CORTEX_STEP_TYPE_RUN_COMMAND -> runCommand). */
const PAYLOAD_KEYS: Record<string, string> = {
  CORTEX_STEP_TYPE_RUN_COMMAND: 'runCommand',
  CORTEX_STEP_TYPE_VIEW_FILE: 'viewFile',
  CORTEX_STEP_TYPE_CODE_ACTION: 'codeAction',
  CORTEX_STEP_TYPE_GENERIC: 'generic',
  CORTEX_STEP_TYPE_ERROR_MESSAGE: 'errorMessage',
  CORTEX_STEP_TYPE_PLANNER_RESPONSE: 'plannerResponse',
  CORTEX_STEP_TYPE_USER_INPUT: 'userInput',
  CORTEX_STEP_TYPE_SYSTEM_MESSAGE: 'systemMessage',
  CORTEX_STEP_TYPE_CHECKPOINT: 'checkPoint' as string,
};

export function stepKey(type?: string): string {
  if (!type) return '';
  if (PAYLOAD_KEYS[type]) return PAYLOAD_KEYS[type];
  const parts = type.replace('CORTEX_STEP_TYPE_', '').toLowerCase().split('_');
  return parts[0] + parts.slice(1).map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join('');
}

export function toolDescription(step: TrajectoryStep, s: CollectorStrings): { kind: string; text: string } {
  if (!step || !step.type) return { kind: 'info', text: '' };
  const tool = step.metadata?.toolCall;
  let args: any = {};
  if (tool?.argumentsJson) {
    try {
      args = JSON.parse(tool.argumentsJson);
    } catch {
      args = {};
    }
  }
  const name = tool?.name || '';
  const payload = (step as any)[stepKey(step.type)] || {};
  const payloadArgs = payload.args || {};
  switch (step.type) {
    case 'CORTEX_STEP_TYPE_RUN_COMMAND':
      return {
        kind: 'command',
        text: truncate(step.runCommand?.commandLine || args.CommandLine || payload.commandLine || payloadArgs.CommandLine || s.execCommand, 160),
      };
    case 'CORTEX_STEP_TYPE_VIEW_FILE':
      return { kind: 'read', text: s.reading(shortPath(step.viewFile?.absoluteUri || args.Path || payload.absoluteUri || payloadArgs.Path || '')) };
    case 'CORTEX_STEP_TYPE_CODE_ACTION': {
      const target = shortPath(step.codeAction?.filePath || args.Path || payload.filePath || payloadArgs.Path || '');
      const isCreate = name === 'write_file' || name === 'create_file';
      return { kind: 'edit', text: isCreate ? s.creating(target) : s.editing(target) };
    }
    case 'CORTEX_STEP_TYPE_GENERIC': {
      const toolName = name || payload.toolName || (payload.toolCall && payload.toolCall.name) || '';
      const gargs = { ...payloadArgs, ...(payload.toolArgs || {}) };
      if (toolName === 'swarm') {
        return { kind: 'swarm', text: s.managingSwarm(gargs.action || 'status') };
      }
      if (toolName === 'read_board') return { kind: 'board', text: s.readingBoard };
      if (toolName === 'post_message') return { kind: 'board', text: s.writingBoard };
      if (toolName === 'swarm_wait') return { kind: 'wait', text: s.waitingBoard };
      if (toolName === 'schedule') return { kind: 'schedule', text: s.schedulingTask };
      if (toolName === 'manage_task') return { kind: 'schedule', text: s.managingTask(gargs.Action || gargs.action || '') };
      if (toolName) return { kind: 'tool', text: s.usingTool(toolName) };
      return { kind: 'tool', text: s.usingGenericTool };
    }
    case 'CORTEX_STEP_TYPE_ERROR_MESSAGE':
      return { kind: 'error', text: truncate(errorDetail(step), 200) || s.errorLabel };
    case 'CORTEX_STEP_TYPE_USER_INPUT':
      return { kind: 'user', text: truncate(stepMessage(step), 200) };
    case 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE':
      return { kind: 'system', text: truncate(stepMessage(step), 200) };
    case 'CORTEX_STEP_TYPE_PLANNER_RESPONSE':
      return { kind: 'message', text: truncate(plannerText(step), 220) };
    case 'CORTEX_STEP_TYPE_CHECKPOINT':
      return { kind: 'checkpoint', text: s.creatingCheckpoint };
    default:
      return { kind: (step.type || 'step').replace('CORTEX_STEP_TYPE_', '').toLowerCase(), text: s.workingLabel };
  }
}

function plannerText(step: TrajectoryStep): string {
  const pr = step.plannerResponse || {};
  const raw = pr.modifiedResponse || pr.response || pr.content || '';
  if (typeof raw === 'string' && raw.trim()) return raw.trim();
  const text = pr.text || pr.message || pr.answer;
  if (typeof text === 'string' && text.trim()) return text.trim();
  return '';
}

/** Messaggio utente / system di uno step (per il "cosa è stato chiesto"). */
function stepMessage(step: TrajectoryStep): string {
  const ui = step.userInput || step.systemMessage;
  if (!ui) return '';
  const items = Array.isArray(ui.items) ? ui.items : [];
  const parts: string[] = [];
  for (const it of items) {
    const v = it?.item || it;
    if (typeof v === 'string') parts.push(v);
    else if (v?.text) parts.push(v.text);
  else if (v?.content) parts.push(typeof v.content === 'string' ? v.content : truncate(v.content, 600));
  else if (v?.prompt) parts.push(String(v.prompt));
  }
  return parts.join('\n');
}

function errorDetail(step: TrajectoryStep): string {
  const em: any = step.errorMessage;
  if (!em) return '';
  if (typeof em === 'string') return em;
  const e: any = em.error || em;
  const value =
    e.userErrorMessage ||
    e.modelErrorMessage ||
    e.shortError ||
    e.message ||
    e.errorMessage ||
    (e.error && (e.error.message || e.error.userErrorMessage)) ||
    '';
  return typeof value === 'string' ? value : truncate(value, 400);
}

function lastBoardPostAt(messages: BoardMessage[]): number | null {
  const last = messages[messages.length - 1];
  if (!last || !last.time) return null;
  const t = Date.parse(String(last.time).replace(' ', 'T'));
  return Number.isFinite(t) ? t : null;
}

function tokensOf(usage?: { inputTokens?: string; outputTokens?: string; cacheReadTokens?: string }) {
  if (!usage) return undefined;
  return {
    input: Number(usage.inputTokens || 0),
    output: Number(usage.outputTokens || 0),
    cache: Number(usage.cacheReadTokens || 0),
  };
}

// ─────────────────────────────────────────────
// Step in formato "dettaglio" (drawer Live Steps & Output)
// ─────────────────────────────────────────────

/** Diff a righe con contesto: rimuove prefisso/suffisso comuni e segna il blocco cambiato. */
export function buildLineDiff(oldText: string, newText: string, context = 3): DiffLine[] {
  const a = String(oldText || '').replace(/\n+$/, '').split('\n');
  const b = String(newText || '').replace(/\n+$/, '').split('\n');
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  if (start >= endA && start >= endB) return [];
  const lines: DiffLine[] = [];
  const ctxBefore = Math.max(0, start - context);
  if (ctxBefore > 0) lines.push({ sign: '@', text: `… ${ctxBefore} lines omitted` });
  for (let i = ctxBefore; i < start; i++) lines.push({ sign: ' ', text: a[i] });
  lines.push({ sign: '@', text: `@@ line ${start + 1} @@` });
  for (let i = start; i < endA; i++) lines.push({ sign: '-', text: a[i] });
  for (let i = start; i < endB; i++) lines.push({ sign: '+', text: b[i] });
  const ctxAfter = Math.min(context, Math.min(a.length, b.length) - endA);
  for (let i = endA; i < endA + ctxAfter; i++) lines.push({ sign: ' ', text: a[i] });
  if (endA + ctxAfter < a.length) lines.push({ sign: '@', text: `… ${a.length - (endA + ctxAfter)} lines omitted` });
  return lines;
}

/** Converte un unified diff testuale in righe tipizzate (ignora header e metadata pre-hunk). */
export function parseUnifiedDiff(text: string): DiffLine[] {
  const out: DiffLine[] = [];
  let inHunks = false;
  for (const line of String(text || '').split(/\r?\n/)) {
    if (/^@@/.test(line)) {
      inHunks = true;
      out.push({ sign: '@', text: line });
      continue;
    }
    if (!inHunks) continue; // "diff --git", "--- a/x", "+++ b/x"
    if (line.startsWith('+')) out.push({ sign: '+', text: line.slice(1) });
    else if (line.startsWith('-')) out.push({ sign: '-', text: line.slice(1) });
    else if (line.startsWith(' ')) out.push({ sign: ' ', text: line.slice(1) });
  }
  return out;
}

/** Converte uno step grezzo (LS o sidecar) nel formato "dettaglio" per il drawer. */
export function toStepDetail(step: TrajectoryStep, index: number, s: CollectorStrings): StepDetail {
  const statusRaw = step.status || '';
  const status: StepDetail['status'] = /RUNNING|PENDING|IN_PROGRESS/.test(statusRaw)
    ? 'running'
    : /ERROR|FAILED/.test(statusRaw)
      ? 'error'
      : /DONE|SUCCESS|COMPLETED|FINISHED/.test(statusRaw)
        ? 'done'
        : 'unknown';
  const dt = toolDescription(step, s);
  const pr: any = step.plannerResponse || {};
  const thinking = [pr.thinking, pr.reasoning, pr.thoughts].map((v) => (typeof v === 'string' ? v : '')).find((v) => v.trim());
  const out: StepDetail = {
    index,
    at: isoOf(step.metadata?.completedAt || step.metadata?.createdAt),
    kind: dt.kind,
    status,
    title: dt.text || s.workingLabel,
    model: step.metadata?.generatorModel,
    tokens: tokensOf(step.metadata?.modelUsage),
  };
  if (step.type === 'CORTEX_STEP_TYPE_RUN_COMMAND') {
    const rc: any = step.runCommand || {};
    const cmd = rc.commandLine || rc.CommandLine || '';
    out.command = truncate(cmd, 2000) || out.title;
    const so = rc.stdout ?? rc.output ?? rc.standardOutput;
    if (typeof so === 'string' && so.trim()) out.stdout = truncate(so, 8000);
    else if (Array.isArray(so) && so.length) out.stdout = truncate(so.join('\n'), 8000);
    const se = rc.stderr ?? rc.errorOutput ?? rc.standardError;
    if (typeof se === 'string' && se.trim()) out.stderr = truncate(se, 8000);
    else if (Array.isArray(se) && se.length) out.stderr = truncate(se.join('\n'), 8000);
    const ec = rc.exitCode ?? rc.ExitCode ?? rc.returnCode ?? rc.exit_code;
    if (ec !== undefined && ec !== null && Number.isFinite(Number(ec))) out.exitCode = Number(ec);
  } else if (step.type === 'CORTEX_STEP_TYPE_CODE_ACTION') {
    const ca: any = step.codeAction || {};
    out.diffFile = String(ca.filePath || ca.absoluteUri || '').replace(/^file:\/\/\/?/i, '');
    if (typeof ca.diff === 'string' && ca.diff.trim()) {
      const parsed = parseUnifiedDiff(ca.diff);
      out.diff = parsed.length ? parsed : [{ sign: ' ', text: truncate(ca.diff, 8000) }];
    } else {
      const pick = (keys: string[]) => keys.map((k) => (typeof ca[k] === 'string' ? ca[k] : '')).find((v) => v.length);
      const oldText = pick(['oldContent', 'originalContent', 'before', 'oldText']);
      const newText = pick(['newContent', 'modifiedContent', 'after', 'newText']);
      if (oldText !== undefined || newText !== undefined) out.diff = buildLineDiff(oldText || '', newText || '');
    }
  }
  if (step.type === 'CORTEX_STEP_TYPE_PLANNER_RESPONSE') out.message = truncate(plannerText(step), 12000);
  if (step.type === 'CORTEX_STEP_TYPE_ERROR_MESSAGE') out.error = truncate(errorDetail(step), 4000);
  if (thinking) out.thinking = truncate(thinking, 20000);
  return out;
}

// ─────────────────────────────────────────────
// Rilevamento proattivo: loop di comandi e deadlock
// ─────────────────────────────────────────────

function normalizedCommand(step: TrajectoryStep): string {
  const rc: any = step.runCommand || {};
  const cmd = rc.commandLine || rc.CommandLine || '';
  return String(cmd).replace(/\s+/g, ' ').trim().slice(0, 200);
}

function isRunCommandFailed(step: TrajectoryStep, later: TrajectoryStep[]): boolean {
  if (/ERROR|FAILED/.test(step.status || '')) return true;
  const rc: any = step.runCommand || {};
  const ec = rc.exitCode ?? rc.ExitCode ?? rc.returnCode ?? rc.exit_code;
  if (ec !== undefined && ec !== null && Number(ec) !== 0) return true;
  // Un errore subito dopo (prima del prossimo comando) indica un comando fallito.
  for (const nxt of later) {
    if (nxt.type === 'CORTEX_STEP_TYPE_RUN_COMMAND') break;
    if (nxt.type === 'CORTEX_STEP_TYPE_ERROR_MESSAGE') return true;
  }
  return false;
}

export interface CommandLoop {
  command: string;
  count: number;
}

/**
 * Rileva se gli ultimi step terminano con lo stesso comando shell fallito
 * ripetuto `threshold` o più volte consecutive (tra runCommand adiacenti).
 */
export function detectCommandLoop(steps: TrajectoryStep[], threshold = 3): CommandLoop | null {
  const window = steps.slice(-14);
  const cmds: Array<{ command: string; failed: boolean }> = [];
  for (let i = 0; i < window.length; i++) {
    const st = window[i];
    if (st.type !== 'CORTEX_STEP_TYPE_RUN_COMMAND') continue;
    const command = normalizedCommand(st);
    if (!command) continue;
    cmds.push({ command, failed: isRunCommandFailed(st, window.slice(i + 1)) });
  }
  if (cmds.length < threshold) return null;
  let count = 1;
  for (let i = cmds.length - 1; i > 0; i--) {
    if (cmds[i].command === cmds[i - 1].command && cmds[i].failed && cmds[i - 1].failed) count++;
    else break;
  }
  if (count < threshold) return null;
  return { command: cmds[cmds.length - 1].command, count };
}

export interface SwarmAlertsInput {
  members: MemberView[];
  tasks: TaskView[];
  stepsByConv: Map<string, TrajectoryStep[]>;
  coordinatorName?: string;
  s: CollectorStrings;
}

/** Allerte proattive: loop di comandi falliti e attesa reciproca (deadlock). */
export function detectSwarmAlerts(input: SwarmAlertsInput): SwarmAlert[] {
  const alerts: SwarmAlert[] = [];
  for (const m of input.members) {
    if (!m.conversationId) continue;
    if (m.state === 'killed' || m.state === 'stopped' || m.state === 'done') continue;
    const loop = detectCommandLoop(input.stepsByConv.get(m.conversationId) || []);
    if (loop) {
      alerts.push({
        id: `loop:${m.name}:${loop.command.slice(0, 48)}`,
        kind: 'command_loop',
        member: m.name,
        conversationId: m.conversationId,
        title: input.s.alertCommandLoop(m.name),
        detail: input.s.alertCommandLoopDetail(loop.command, loop.count),
        severity: 'error',
      });
    }
  }
  const coordinator =
    input.members.find((m) => m.name === input.coordinatorName) ||
    input.members.find((m) => (m.role || '').toLowerCase() === 'coordinator');
  const workers = input.members.filter((m) => (m.role || '').toLowerCase() !== 'coordinator');
  const waiting = workers.filter((m) => m.state === 'waiting' || (m.state === 'unknown' && m.activityKind === 'wait'));
  const coordActive = !!coordinator && coordinator.state === 'working';
  const doingTask = input.tasks.some((t) => t.status === 'doing');
  if (waiting.length >= 2 && !coordActive && !doingTask) {
    const names = waiting.map((w) => w.name).sort();
    alerts.push({
      id: `deadlock:${names.join(',')}`,
      kind: 'deadlock',
      title: input.s.alertDeadlock(),
      detail: input.s.alertDeadlockDetail(names.join(', ')),
      severity: 'warn',
    });
  }
  return alerts;
}

/** Estrae la "flotta" di task/worker dalla board (brief @nome presenti nella board). */
export function extractTasks(messages: BoardMessage[], fallbackTitle = '(unspecified goal)'): { tasks: TaskView[]; briefs: Map<string, { seq: number; brief: string; at?: string }> } {
  const briefs = new Map<string, { seq: number; brief: string; at?: string }>();
  for (const m of messages) {
    if (m.kind === 'brief') {
      const match = /^@([a-z0-9_-]+)/i.exec(m.text || '');
      const name = (match ? match[1] : '').toLowerCase();
      if (name) briefs.set(name, { seq: m.seq, brief: m.text, at: m.time });
    }
  }
  const tasks: TaskView[] = [];
  const doneSeqBy = new Map<string, { seq: number; text: string; at?: string }>();
  for (const m of messages) {
    const text = m.text || '';
    const doneMatch = /\[(done|completed|fatto)\]/i.exec(text);
    if (doneMatch) {
      const mentions = [...text.matchAll(/@([a-z0-9_-]+)/gi)].map((x) => x[1].toLowerCase());
      const target = m.agent ? m.agent.toLowerCase() : mentions[0];
      if (target) doneSeqBy.set(target, { seq: m.seq, text, at: m.time });
    }
  }
  for (const [agent, b] of briefs) {
    const title = briefTitle(b.brief || '', fallbackTitle);
    tasks.push({
      id: `${agent}`,
      title: title || agent,
      status: 'waiting',
      assignee: agent,
      briefSeq: b.seq,
      createdAt: b.at,
    });
  }
  for (const t of tasks) {
    const done = doneSeqBy.get(t.assignee || '');
    if (done) {
      t.status = 'done';
      t.doneSeq = done.seq;
      t.doneAt = done.at;
      t.summary = truncate((done.text || '').replace(/\[(done|completed|fatto)\]/i, '').replace(/^@[a-z0-9_-]+\s*/i, ''), 400);
    }
  }
  return { tasks, briefs };
}

export function mapModelId(model?: string, models?: Record<string, ModelInfo>): string | undefined {
  if (!model) return undefined;
  if (models && models[model]?.displayName) return models[model].displayName;
  const direct = model
    .toLowerCase()
    .replace(/^gemini-4-hydrogen-/, 'Gemini 4 Hydrogen (')
    .replace(/^gemini-4-argon-/, 'Gemini 4 Argon (')
    .replace(/^gemini-3\.8-flash-/, 'Gemini 3.8 Flash (')
    .replace(/^gemini-4-carbon-/, 'Gemini 4 Carbon (')
    .replace(/^claude-/, 'Claude ')
    .replace(/^gemini-/, 'Gemini ');
  return direct === model ? model : direct + (direct.includes('(') ? ')' : '');
}

const CANCELABLE_TRAJ = new Set(['CASCADE_RUN_STATUS_RUNNING', 'CASCADE_RUN_STATUS_QUEUED', 'CASCADE_RUN_STATUS_WAITING']);

/**
 * Un worker è "in esecuzione" se ha fatto una mossa dopo la sua ultima lettura della board
 * (ha finito di leggere un brief o di postare un messaggio e sta lavorando al task).
 */
function workerIsDoing(raw: { phase?: string; last_read_seq?: number; lastPostSeq?: number }, head: number): boolean {
  if (raw.phase !== 'RUNNING') return false;
  const lastRead = raw.last_read_seq ?? 0;
  const lastPost = raw.lastPostSeq ?? 0;
  const seen = Math.max(lastRead, lastPost);
  return head > seen;
}

interface MemberBuildInput {
  summary?: TrajectorySummary;
  steps?: TrajectoryStep[];
  transcriptCount?: number;
  lastTranscript?: TranscriptStep | null;
  postedLast?: { seq: number; time?: string };
}

/** Converte uno step persistito su disco nella forma usata dal collector. */
export function sidecarToTrajectoryStep(s: SidecarStep): TrajectoryStep {
  const typeMap: Record<string, string> = {
    plannerResponse: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    runCommand: 'CORTEX_STEP_TYPE_RUN_COMMAND',
    viewFile: 'CORTEX_STEP_TYPE_VIEW_FILE',
    codeAction: 'CORTEX_STEP_TYPE_CODE_ACTION',
    generic: 'CORTEX_STEP_TYPE_GENERIC',
    errorMessage: 'CORTEX_STEP_TYPE_ERROR_MESSAGE',
    userInput: 'CORTEX_STEP_TYPE_USER_INPUT',
    systemMessage: 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE',
    checkpoint: 'CORTEX_STEP_TYPE_CHECKPOINT',
  };
  const out: any = { status: s.status, metadata: s.raw?.metadata || {} };
  const key = s.type || '';
  out.type = typeMap[key] || `CORTEX_STEP_TYPE_${key.toUpperCase()}`;
  if (key) out[key] = s.payload;
  return out as TrajectoryStep;
}

function buildMember(
  name: string,
  raw: { role?: string; conversationId?: string; model?: string; phase?: string; workspace?: string; killed?: boolean; lastReadSeq?: number; lastPostSeq?: number; lastPostTime?: string },
  input: MemberBuildInput,
  head: number,
  models: Record<string, ModelInfo>,
  now: number,
  s: CollectorStrings,
): MemberView {
  const steps = input.steps || [];
  const lastStep = steps.length ? steps[steps.length - 1] : undefined;
  const lastPlanner = [...steps].reverse().find((st) => st.type === 'CORTEX_STEP_TYPE_PLANNER_RESPONSE');
  const trajStatus = input.summary?.status;
  const termination = input.summary?.latestExecutorTerminationReason;
  const killed = raw.killed || input.summary?.killed;
  const running = trajStatus ? CANCELABLE_TRAJ.has(trajStatus) : false;

  const toolCalls = lastPlanner?.plannerResponse?.toolCalls || [];
  const lastStepOpen = !!lastStep && lastStep.status === 'CORTEX_STEP_STATUS_RUNNING';
  const thinking = lastPlanner?.plannerResponse?.thinking;
  const messageText = plannerText(lastPlanner || {});
  const pending = toolCalls.map((t: any) => {
    let args: any = {};
    try {
      args = JSON.parse(t.argumentsJson || '{}');
    } catch {
      /* noop */
    }
    const n = String(t.name || '');
    if (n === 'swarm_wait') return s.waitingBoard;
    if (n === 'read_board') return s.readingBoard;
    if (n === 'post_message') return s.writingBoard;
    if (n === 'run_command') return s.runningCommand(truncate(args.CommandLine || '', 90));
    if (n === 'read_file') return s.reading(shortPath(args.Path));
    if (n === 'edit_file' || n === 'write_file') return s.editing(shortPath(args.Path));
    if (n === 'swarm') return s.managingSwarm(args.action || '');
    if (n === 'schedule') return s.schedulingTask;
    if (n === 'grep' || n === 'search_file_content') return s.searching(truncate(args.query || args.Query || '', 60));
    return n ? s.usingTool(n) : '';
  }).filter(Boolean);

  let activity = '';
  let activityKind = 'idle';
  // Se l'ultimo step è un errore di quota/API, quello è il motivo vero.
  const lastError = [...steps].reverse().find((st) => st.type === 'CORTEX_STEP_TYPE_ERROR_MESSAGE');
  const lastErrorText = lastError ? errorDetail(lastError) : '';
  const errorIsLatest = !!lastErrorText && (!lastPlanner || (lastError?.metadata?.createdAt || '') > (lastPlanner?.metadata?.createdAt || ''));
  const stale = (() => {
    if (!running) return false;
    const t = parseDate(input.summary?.lastModifiedTime) || (steps.length ? parseDate(steps[steps.length - 1].metadata?.createdAt || steps[steps.length - 1].metadata?.completedAt) : null);
    if (!t) return false;
    return now - t > 15 * 60 * 1000;
  })();
  const working = (running || lastStepOpen) && !stale && !errorIsLatest;

  if (errorIsLatest && !working) {
    activity = truncate(lastErrorText, 220);
    activityKind = 'error';
  } else if (lastStepOpen) {
    const dt = toolDescription(lastStep as TrajectoryStep, s);
    activity = dt.text;
    activityKind = dt.kind;
  } else if (errorIsLatest) {
    activity = truncate(lastErrorText, 220);
    activityKind = 'error';
  } else if (running) {
    if (pending.length) {
      activity = pending.join(' · ');
      activityKind = 'tool';
    } else if (typeof thinking === 'string' && thinking.trim()) {
      activity = s.thinking;
      activityKind = 'thinking';
    } else if (messageText) {
      activity = truncate(messageText.replace(/[#*`>]/g, ' '), 220);
      activityKind = 'writing';
    } else {
      activity = s.processing;
      activityKind = 'thinking';
    }
  } else if (messageText) {
    activity = truncate(messageText.replace(/[#*`>]/g, ' '), 220);
    activityKind = 'message';
  } else if (typeof thinking === 'string' && thinking.trim()) {
    activity = truncate(thinking.replace(/[#*`>]/g, ' '), 220);
    activityKind = 'thinking';
  } else if (lastStep) {
    const dt = toolDescription(lastStep, s);
    activity = dt.text;
    activityKind = dt.kind;
  }

  let state: MemberState = 'unknown';
  if (killed) state = 'killed';
  else if (working) state = 'working';
  else if (errorIsLatest) {
    state = /quota|RESOURCE_EXHAUSTED|429/i.test(lastErrorText) ? 'error' : 'blocked';
  } else if (termination && /ERROR/i.test(termination)) state = 'error';
  else if (input.postedLast) state = 'done';
  else if (raw.phase === 'RUNNING' || trajStatus === 'CASCADE_RUN_STATUS_IDLE') state = 'waiting';
  else if (trajStatus === 'CASCADE_RUN_STATUS_STOPPED') state = 'stopped';
  if (stale && state === 'waiting') state = 'stopped';

  const tokens = tokensOf(lastPlanner?.metadata?.modelUsage);
  const stepsCount = input.summary?.stepCount || input.transcriptCount || steps.length;
  const lastActivityAt =
    lastStep?.metadata?.completedAt || lastStep?.metadata?.createdAt || isoOf(input.summary?.lastModifiedTime) || isoOf(input.postedLast?.time);
  const modelId = raw.model;
  const errors = steps.filter((st) => st.type === 'CORTEX_STEP_TYPE_ERROR_MESSAGE').length;

  return {
    name,
    role: raw.role || (input.summary?.trajectoryMetadata?.subagentSpec?.role ? 'worker' : 'agent'),
    conversationId: raw.conversationId,
    model: modelId,
    modelDisplayName: mapModelId(modelId, models),
    state,
    phase: raw.phase,
    activity,
    activityKind,
    lastActivityAt,
    steps: stepsCount,
    tokens,
    unread: Math.max(0, head - (raw.lastReadSeq ?? head)),
    lastReadSeq: raw.lastReadSeq,
    lastPostSeq: raw.lastPostSeq,
    lastPostTime: raw.lastPostTime,
    workspace: raw.workspace,
    branch: input.summary?.workspaces?.[0]?.branchName,
    taskStatus: undefined,
    startedAt: isoOf(input.summary?.createdTime),
    elapsedMs: parseDate(input.summary?.createdTime) ? Math.max(0, now - (parseDate(input.summary?.createdTime) as number)) : undefined,
    trajectoryStatus: trajStatus,
    terminationReason: termination,
    errors,
    lastResult: lastPlanner && !running ? truncate(plannerText(lastPlanner).replace(/[#*`>]/g, ' '), 300) : undefined,
  };
}

export function computeProgress(tasks: TaskView[], members: MemberView[]): ProgressView {
  const total = Math.max(tasks.length, members.filter((m) => m.role !== 'coordinator').length);
  const done = tasks.filter((t) => t.status === 'done').length;
  const doing = tasks.filter((t) => t.status === 'doing').length;
  const blocked = tasks.filter((t) => t.status === 'blocked').length;
  const waiting = Math.max(0, total - done - doing - blocked);
  return { total, done, doing, waiting, blocked, percent: total ? Math.round((done / total) * 100) : 0 };
}

async function mapWithConcurrency<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let idx = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (idx < items.length) {
      const current = idx++;
      results[current] = await fn(items[current]);
    }
  });
  await Promise.all(workers);
  return results;
}

export class SwarmCollector {
  private hub: HubInfo | null = null;
  private modelsCache: { at: number; data: Record<string, ModelInfo> } | null = null;
  private historyCache: { at: number; lang: string; data: HistoryItem[] } | null = null;
  private stepsCache = new Map<string, { modifiedAt: string; steps: TrajectoryStep[] }>();
  /** Cache breve degli step completi per il drawer dettaglio (non confluisce con stepsCache). */
  private detailStepsCache = new Map<string, { at: number; steps: TrajectoryStep[] }>();
  private lastSwarmDirsValue: SwarmDirData[] = [];
  readonly warnings: string[] = [];

  /** Directory swarm trovate nell'ultimo snapshot (usate da watcher, doctor, step detail). */
  get lastSwarmDirs(): SwarmDirData[] {
    return this.lastSwarmDirsValue;
  }

  async ensureHub(force = false): Promise<HubInfo | null> {
    if (!force && this.hub && this.hub.alive) return this.hub;
    const hubs = (await readHubs()).filter((h) => h.alive);
    if (!hubs.length) {
      this.hub = null;
      return null;
    }
    for (const h of hubs) {
      try {
        await lsCall(h, 'GetStatus', {}, 4000);
        this.hub = h;
        return h;
      } catch {
        /* prova il prossimo */
      }
    }
    this.hub = hubs[0];
    return this.hub;
  }

  async models(): Promise<Record<string, ModelInfo>> {
    const hub = await this.ensureHub();
    if (!hub) return this.modelsCache?.data || {};
    return this.loadModels(hub);
  }

  private async loadModels(hub: HubInfo): Promise<Record<string, ModelInfo>> {
    if (this.modelsCache && Date.now() - this.modelsCache.at < 120_000) return this.modelsCache.data;
    try {
      const res = await lsCall<any>(hub, 'GetAvailableModels', {}, 10_000);
      const data: Record<string, ModelInfo> = (res && res.response && res.response.models) || {};
      this.modelsCache = { at: Date.now(), data };
      return data;
    } catch {
      return this.modelsCache?.data || {};
    }
  }

  private async summaries(hub: HubInfo): Promise<Record<string, TrajectorySummary>> {
    const res = await lsCall<any>(hub, 'GetAllCascadeTrajectories', {}, 20_000);
    return (res && res.trajectorySummaries) || {};
  }

  /** Panoramica completa per la dashboard. */
  async snapshot(options: SnapshotOptions = {}): Promise<Snapshot> {
    this.warnings.length = 0;
    const now = Date.now();
    const lang = resolveLang(options.locale);
    const s = collectorStrings(lang);
    const showIdleSwarms = options.showIdleSwarms ?? true;
    const maxHistoryItems = Math.max(10, Math.min(2000, Number(options.maxHistoryItems) || 200));

    const hub = await this.ensureHub(true);
    let ls: LsInfo = { connected: false };
    let summaries: Record<string, TrajectorySummary> = {};
    let models: Record<string, ModelInfo> = {};
    if (hub) {
      try {
        summaries = await this.summaries(hub);
        models = await this.loadModels(hub);
        ls = { connected: true, version: hub.lsVersion, httpsPort: hub.httpsPort, product: hub.productName };
      } catch (err: any) {
        ls = { connected: false, version: hub.lsVersion, httpsPort: hub.httpsPort, product: hub.productName, error: err?.message };
        this.warnings.push(s.lsUnreachable(String(err?.message || err)));
      }
    } else {
      ls = { connected: false, error: s.noActiveHub };
      this.warnings.push(ls.error as string);
    }

    const swarmDirs = await findSwarmDirs();
    this.lastSwarmDirsValue = swarmDirs;
    // Swarm costruiti in parallelo (concurrency limitata): ogni buildSwarm fa già fan-out sui membri.
    const built = await mapWithConcurrency(swarmDirs, 3, async (dir) => {
      try {
        return await this.buildSwarm(dir, summaries, models, now, s, lang, maxHistoryItems);
      } catch (err: any) {
        this.warnings.push(s.swarmReadError(dir.conversationId, String(err?.message || err)));
        return null;
      }
    });
    const allSwarms = built.filter((x): x is SwarmView => x !== null);

    const swarms = showIdleSwarms
      ? allSwarms
      : allSwarms.filter((sw) => sw.status === 'active' || sw.status === 'stalled' || sw.status === 'error');

    const history = (await this.buildHistory(summaries, swarmDirs, s, lang)).slice(0, maxHistoryItems);
    const modelOptions: ModelOption[] = Object.entries(models)
      .filter(([, m]) => (m as any).displayName)
      .map(([id, m]) => ({
        id,
        displayName: m.displayName || id,
        remainingFraction: m.quotaInfo?.remainingFraction,
        resetTime: m.quotaInfo?.resetTime,
      }))
      .sort((a, b) => a.displayName.localeCompare(b.displayName));

    return {
      generatedAt: new Date(now).toISOString(),
      locale: lang,
      maxHistoryItems,
      ls,
      swarms,
      history,
      models: modelOptions,
      warnings: [...this.warnings],
      settings: options.settings,
    };
  }

  private async buildSwarm(
    dir: SwarmDirData,
    summaries: Record<string, TrajectorySummary>,
    models: Record<string, ModelInfo>,
    now: number,
    s: CollectorStrings,
    lang: string,
    maxActivityItems: number,
  ): Promise<SwarmView> {
    const membersFile = await readMembers(dir);
    const messages = await readBoard(dir);
    const head = messages.length ? Math.max(...messages.map((m) => m.seq)) : 0;
    const { tasks, briefs } = extractTasks(messages, s.unspecifiedGoal);

    const memberNames = Object.keys(membersFile.members || {});
    const byConv = new Map<string, string>();
    for (const name of memberNames) {
      const conv = membersFile.members?.[name]?.conversation_id;
      if (conv) byConv.set(conv, name);
    }
    // Aggiunge eventuali worker presenti in LS ma non nel roster.
    for (const [convId, sum] of Object.entries(summaries)) {
      const meta = sum.trajectoryMetadata;
      if (!meta) continue;
      if (meta.rootConversationId !== dir.conversationId && meta.parentConversationId !== dir.conversationId) continue;
      if (!byConv.has(convId)) {
        const name = meta.subagentSpec?.share || meta.agentScript?.name || meta.subagentSpec?.role || convId.slice(0, 8);
        byConv.set(convId, String(name).replace(/^swarm-/, '').replace(/-[0-9a-f]{8}$/, ''));
        if (!membersFile.members) membersFile.members = {};
        if (!membersFile.members[byConv.get(convId) as string]) {
          membersFile.members[byConv.get(convId) as string] = { conversation_id: convId, role: 'worker' };
        }
      }
    }

    const lastPostBy = new Map<string, { seq: number; time?: string }>();
    for (const m of messages) {
      const prev = lastPostBy.get(m.agent);
      if (!prev || m.seq > prev.seq) lastPostBy.set(m.agent, { seq: m.seq, time: m.time });
    }

    // Stato aggregato dello swarm.
    const convIds = [...byConv.keys()];
    const statuses = convIds.map((c) => summaries[c]?.status || '');
    const runningSwarms = statuses.some((st) => CANCELABLE_TRAJ.has(st));
    const swarmClock = lastBoardPostAt(messages) || parseDate(summaries[dir.conversationId]?.lastModifiedTime) || 0;
    const isStaleMember = (raw: { phase?: string; killed?: boolean }, convId: string): boolean => {
      if (raw.killed) return false;
      const trajStatus = summaries[convId]?.status || '';
      if (CANCELABLE_TRAJ.has(trajStatus)) return false;
      const lastTs = parseDate(summaries[convId]?.lastModifiedTime);
      if (lastTs && swarmClock && lastTs <= swarmClock) return true;
      if (lastTs) return now - lastTs > 60 * 60 * 1000;
      return false;
    };
    const activity: ActivityEvent[] = [];
    const swarmStartedMs = parseDate(dir.swarmJson?.created_at || summaries[dir.conversationId]?.createdTime);
    const swarmStartedText = swarmStartedMs ? new Date(swarmStartedMs).toLocaleString(langToLocale(lang)) : s.unknownStart;

    const hubHub = this.hub;
    const convEntries = [...byConv.entries()];
    const stepsByConv = new Map<string, TrajectoryStep[]>();

    if (hubHub) {
      await mapWithConcurrency(convEntries, 5, async ([convId, name]) => {
        const raw = membersFile.members?.[name] || {};
        const summary = summaries[convId];
        const modKey = `${summary?.lastModifiedTime || ''}:${summary?.stepCount || 0}`;
        const cached = this.stepsCache.get(convId);
        if (cached && cached.modifiedAt === modKey) {
          stepsByConv.set(convId, cached.steps);
          return;
        }
        const isLive = summary?.status ? CANCELABLE_TRAJ.has(summary.status) : !raw.killed;
        const diskTail = (await readStepsTail(dir.brainDir, convId, 6)).map(sidecarToTrajectoryStep);
        if (!isLive && diskTail.length > 0) {
          stepsByConv.set(convId, diskTail);
          return;
        }
        try {
          const res = await getTrajectorySteps(hubHub, convId);
          const fetched: TrajectoryStep[] = (res as any).steps || (res && res.trajectory && res.trajectory.steps) || [];
          if (fetched.length) {
            this.stepsCache.set(convId, { modifiedAt: modKey, steps: fetched });
            stepsByConv.set(convId, fetched);
          }
        } catch {
          // rimosso o non accessibile: fallback su disco
        }
      });
    }

    const members: MemberView[] = [];
    for (const [convId, name] of convEntries) {
      const raw = membersFile.members?.[name] || {};
      const summary = summaries[convId];
      const transcript = await readTranscriptTail(dir.brainDir, convId, 4);
      let steps: TrajectoryStep[] = stepsByConv.get(convId) || [];
      if (!steps.length) {
        steps = (await readStepsTail(dir.brainDir, convId, 6)).map(sidecarToTrajectoryStep);
      }
      const descriptor = await readSubagentDescriptor(dir.brainDir, dir.conversationId, convId);
      const lastPost = lastPostBy.get(name);
      const lastMsg = lastPost ? messages.find((m) => m.seq === lastPost.seq) : undefined;
      const postedLast = lastPost && lastMsg && /\[(done|completed|fatto)\]/i.test(lastMsg.text || '') ? lastPost : undefined;
      const doing = (raw.role || descriptor?.role) !== 'coordinator' && workerIsDoing({ phase: raw.phase, last_read_seq: raw.last_read_seq, lastPostSeq: lastPost?.seq }, head);
      const lastActivityMs = summary?.lastModifiedTime ? Date.parse(summary.lastModifiedTime) : NaN;
      const killedNow = !!raw.killed;
      const staleNow = isStaleMember({ phase: raw.phase, killed: raw.killed }, convId) && !postedLast;
      let idleLong = killedNow || staleNow || (Number.isFinite(lastActivityMs) && now - lastActivityMs > 20 * 60 * 1000);
      const lastDiskTs = (() => {
        const t = parseDate(summary?.lastModifiedTime);
        if (!t) return null;
        const ms = steps.length ? parseDate(steps[steps.length - 1].metadata?.createdAt || steps[steps.length - 1].metadata?.completedAt) : null;
        return ms || t;
      })();
      if (lastDiskTs && swarmClock && swarmClock - lastDiskTs > 10 * 60 * 1000) idleLong = true;
      const member = buildMember(
        name,
        {
          role: raw.role || descriptor?.role,
          conversationId: convId,
          model: raw.applied_model || raw.model || raw.desired_model,
          phase: raw.phase,
          workspace: raw.workspace || descriptor?.workspaceUris?.[0],
          killed: raw.killed,
          lastReadSeq: raw.last_read_seq,
          lastPostSeq: lastPost?.seq,
          lastPostTime: lastPost?.time,
        },
        { summary, steps, transcriptCount: transcript.count, lastTranscript: transcript.last, postedLast },
        head,
        models,
        now,
        s,
      );
      if (doing && !idleLong && member.state !== 'error' && member.state !== 'blocked' && member.state !== 'killed' && member.state !== 'working') {
        member.state = 'working';
        if (!member.activity || member.activityKind === 'message') {
          member.activity = member.taskTitle ? s.workingTask(member.taskTitle) : s.workingAssignedTask;
          member.activityKind = 'tool';
        }
      }
      if (!member.activity && member.lastResult) {
        member.activity = member.lastResult;
        member.activityKind = 'message';
      }
      if (postedLast) {
        const msg = messages.find((m) => m.seq === postedLast.seq);
        member.lastResult = truncate((msg?.text || '').replace(/\[(done|completed|fatto)\]/i, '').replace(/^@[a-z0-9_-]+\s*/i, ''), 400);
        if (!member.activity || member.activityKind === 'message') {
          member.activity = s.publishedResult;
          member.activityKind = 'done';
        }
      }
      if (staleNow && !postedLast && member.state !== 'error') {
        member.state = raw.killed ? 'killed' : 'stopped';
      }
      if (idleLong && member.state === 'working') {
        member.state = raw.killed ? 'killed' : 'waiting';
      }
      members.push(member);

      const recentSteps = steps.slice(-4);
      for (let idx = 0; idx < recentSteps.length; idx++) {
        const step = recentSteps[idx];
        const dt = toolDescription(step, s);
        const isPlanner = step.type === 'CORTEX_STEP_TYPE_PLANNER_RESPONSE';
        const title = isPlanner ? truncate(plannerText(step) || dt.text, 200) : dt.text;
        if (!title) continue;
        const stepId = step.metadata?.sourceTrajectoryStepInfo?.stepIndex ?? idx;
        activity.push({
          id: `${convId}-${stepId}`,
          at: isoOf(step.metadata?.completedAt || step.metadata?.createdAt),
          kind: step.type === 'CORTEX_STEP_TYPE_ERROR_MESSAGE' ? 'error' : isPlanner ? 'planner' : step.type === 'CORTEX_STEP_TYPE_USER_INPUT' ? 'user' : step.type === 'CORTEX_STEP_TYPE_RUN_COMMAND' || step.type === 'CORTEX_STEP_TYPE_CODE_ACTION' || step.type === 'CORTEX_STEP_TYPE_VIEW_FILE' || step.type === 'CORTEX_STEP_TYPE_GENERIC' ? 'tool' : 'system',
          agent: name,
          title,
          detail: dt.kind,
        });
      }
    }

    for (const m of messages) {
      const isBrief = m.kind === 'brief';
      const isDone = /\[done\]|\[completed\]/i.test(m.text || '');
      const at = m.time;
      const parsed = at ? Date.parse(at.replace(' ', 'T')) : NaN;
      activity.push({
        id: `board-${m.seq}`,
        at: Number.isFinite(parsed) ? new Date(parsed).toISOString() : at,
        kind: isBrief ? 'brief' : isDone ? 'done' : 'board',
        agent: m.agent,
        title: truncate((m.text || '').replace(/[*`>#]/g, '').replace(/\s+/g, ' '), 220),
        seq: m.seq,
        detail: isBrief ? s.boardBriefDetail : isDone ? s.boardResultDetail : s.boardMsgDetail,
      });
    }

    activity.push({
      id: `swarm-start-${dir.conversationId}`,
      at: isoOf(dir.swarmJson?.created_at || summaries[dir.conversationId]?.createdTime),
      kind: 'system',
      agent: 'swarm',
      title: s.swarmCreated(memberNames.length),
      detail: s.startDetail(swarmStartedText),
    });

    // Prompt iniziale dell'utente (dal coordinatore): aiuta a capire di cosa parla lo swarm.
    let prompt = '';
    const coordConv = membersFile.members?.coordinator?.conversation_id || dir.conversationId;
    let coordSteps = stepsByConv.get(coordConv) || [];
    if (!coordSteps.length && this.hub) {
      try {
        const res = await getTrajectorySteps(this.hub, coordConv);
        coordSteps = (res as any).steps || (res && res.trajectory && res.trajectory.steps) || [];
      } catch {
        /* nessun prompt disponibile */
      }
    }
    const firstUser = coordSteps.find((st) => st.type === 'CORTEX_STEP_TYPE_USER_INPUT');
    if (firstUser) {
      prompt = truncate(stepMessage(firstUser).replace(/[#*`>]/g, ' '), 1200);
      activity.push({
        id: `user-${coordConv}`,
        at: isoOf(firstUser.metadata?.createdAt),
        kind: 'user',
        agent: s.userAgent,
        title: truncate(stepMessage(firstUser).replace(/[#*`>]/g, ' '), 220),
        detail: s.initialPrompt,
      });
    }
    activity.sort((a, b) => (parseDate(b.at) || 0) - (parseDate(a.at) || 0));

    // Stato dei task in base allo stato dei worker.
    const boardLastTs = lastBoardPostAt(messages);
    const quiet = boardLastTs ? now - boardLastTs : 0;
    const quietWorking = members.filter((m) => m.state === 'working' && m.role !== 'coordinator' && quiet > 90 * 1000).length;
    const quickDone = quietWorking >= 2 && tasks.length > 0 && tasks.every((t) => t.status !== 'done') && quiet < 30 * 60 * 1000;
    const memberByName = new Map(members.map((m) => [m.name.toLowerCase(), m]));
    for (const m of members) {
      const b = briefs.get(m.name.toLowerCase());
      if (b?.brief) m.briefText = b.brief;
    }
    for (const t of tasks) {
      const m = memberByName.get((t.assignee || '').toLowerCase());
      if (!m) continue;
      m.taskTitle = t.title;
      if (quickDone && m.state === 'working') {
        t.status = 'done';
        m.taskStatus = 'done';
      } else if (t.status === 'done') {
        m.taskStatus = 'done';
        t.status = 'done';
      } else if (m.state === 'working') {
        t.status = 'doing';
        m.taskStatus = 'doing';
      } else if (m.state === 'error' || m.state === 'killed' || m.state === 'blocked') {
        t.status = 'blocked';
        m.taskStatus = 'blocked';
      } else {
        t.status = 'waiting';
        m.taskStatus = 'waiting';
      }
    }

    const coordinator = members.find((m) => (m.role || '').toLowerCase() === 'coordinator') || members.find((m) => m.conversationId === dir.conversationId);
    const tasksWithCoordinator: TaskView[] = [];
    if (coordinator) {
      const coordStatus: TaskStatus = coordinator.state === 'working' ? 'doing' : coordinator.state === 'error' ? 'blocked' : coordinator.state === 'done' ? 'done' : 'waiting';
      tasksWithCoordinator.push({
        id: 'coordinator',
        title: truncate(prompt || membersFile.title || s.coordTaskDefault, 400),
        status: coordStatus,
        assignee: coordinator.name,
        createdAt: coordinator.startedAt,
      });
    }
    tasksWithCoordinator.push(...tasks);

    const progress = computeProgress(tasksWithCoordinator, members.filter((m) => m.role !== 'coordinator'));

    const rootSummary = summaries[dir.conversationId];
    let status: SwarmStatus = 'idle';
    let statusReason = '';
    const errorMembers = members.filter((m) => m.state === 'error');
    const activeMembers = members.filter((m) => m.state === 'working').length;
    const lastPostTs = lastBoardPostAt(messages);
    if (activeMembers > 0 || runningSwarms) {
      status = 'active';
      statusReason = s.agentsRunningReason(activeMembers || 1);
    } else if (errorMembers.length) {
      status = 'error';
      statusReason = s.agentsErrorReason(errorMembers.length);
    } else if (progress.total > 0 && progress.done >= progress.total) {
      status = 'done';
    } else if (members.length) {
      if (lastPostTs && now - lastPostTs > 10 * 60 * 1000) {
        status = 'stalled';
        statusReason = s.noMessageSince(Math.round((now - lastPostTs) / 60000));
      } else {
        status = 'idle';
        statusReason = s.waitingEventReason;
      }
    }

    const workspace = rootSummary?.workspaces?.[0]?.workspaceFolderAbsoluteUri || membersFile.members?.[memberNames[0] || '']?.workspace;
    const promptClean = prompt.replace(/```[\s\S]*?```/g, ' ').replace(/[#*`>|]/g, ' ').replace(/\s+/g, ' ').trim();
    const title =
      membersFile.title ||
      briefTitle(promptClean, '') ||
      truncate(promptClean, 140) ||
      rootSummary?.summary ||
      `Swarm ${dir.conversationId.slice(0, 8)}`;

    // Archi della topologia dai messaggi recenti della board (ultima finestra di 50).
    const topology: TopologyEdge[] = [];
    const TOPO_MSG_WINDOW = 50;
    for (const m of messages.slice(-TOPO_MSG_WINDOW)) {
      const from = (m.agent || '').toLowerCase();
      if (!from) continue;
      const isDone = /\[(done|completed|fatto)\]/i.test(m.text || '');
      const kind: TopologyEdge['kind'] = m.kind === 'brief' ? 'brief' : isDone ? 'done' : 'message';
      const mentions = [...(m.text || '').matchAll(/@([a-z0-9_-]+)/gi)].map((x) => x[1].toLowerCase());
      // Messaggio senza destinatario esplicito: i worker scrivono al coordinatore.
      const targets = mentions.length ? mentions : ['coordinator'];
      for (const t of targets) {
        if (!t || t === from || topology.length >= 150) continue;
        const atMs = m.time ? Date.parse(String(m.time).replace(' ', 'T')) : NaN;
        topology.push({ from, to: t, kind, at: Number.isFinite(atMs) ? new Date(atMs).toISOString() : undefined });
      }
    }

    const alerts = detectSwarmAlerts({
      members,
      tasks: tasksWithCoordinator,
      stepsByConv,
      coordinatorName: coordinator?.name,
      s,
    });

    return {
      id: dir.conversationId,
      title,
      prompt,
      product: dir.product,
      backend: dir.swarmJson?.backend || 'local',
      createdAt: isoOf(dir.swarmJson?.created_at || rootSummary?.createdTime),
      lastActivity: isoOf(rootSummary?.lastModifiedTime) || activity[0]?.at,
      status,
      statusReason,
      progress,
      head,
      members: members.sort((a, b) => {
        const rank = (m: MemberView) => ((m.role || '').toLowerCase() === 'coordinator' ? 0 : m.state === 'working' ? 1 : m.state === 'waiting' ? 2 : 3);
        return rank(a) - rank(b) || a.name.localeCompare(b.name);
      }),
      tasks: tasksWithCoordinator,
      activity: activity.slice(0, maxActivityItems),
      topology,
      alerts,
      coordinator: coordinator?.name,
      workspace,
      branch: rootSummary?.workspaces?.[0]?.branchName,
      openBoardUri: `sidecar://swarm/swarm_board/?auto_change=false&cascade_id=${dir.conversationId}`,
    };
  }

  private async buildHistory(summaries: Record<string, TrajectorySummary>, swarmDirs: SwarmDirData[], s: CollectorStrings, lang: string): Promise<HistoryItem[]> {
    if (this.historyCache && this.historyCache.lang === lang && Date.now() - this.historyCache.at < 30_000) return this.historyCache.data;
    const swarmByConv = new Map(swarmDirs.map((d) => [d.conversationId, d]));
    const items: HistoryItem[] = [];
    for (const [convId, sum] of Object.entries(summaries)) {
      const meta = sum.trajectoryMetadata || {};
      const swarmDir = swarmByConv.get(convId) || (meta.rootConversationId ? swarmByConv.get(meta.rootConversationId) : undefined);
      const isWorker = !!meta.parentConversationId;
      let title = sum.summary || '';
      if (!title) {
        if (isWorker) {
          const rawName = meta.agentScript?.name || meta.subagentSpec?.share || convId.slice(0, 8);
          title = String(rawName).replace(/^swarm-/, '').replace(/-[0-9a-f]{8}$/, '');
        } else {
          title = s.conversationPrefix(convId.slice(0, 8));
        }
      }
      // Rimuove prefissi ridondanti come "Worker Worker ..."
      title = title.replace(/^worker\s+worker\s+/i, 'Worker ').replace(/^worker\s+/i, '');

      items.push({
        conversationId: convId,
        title,
        kind: isWorker ? 'worker' : swarmDir ? 'coordinator' : 'conversation',
        swarmId: swarmDir?.conversationId || meta.rootConversationId,
        agentName: meta.agentScript?.name || undefined,
        createdAt: isoOf(sum.createdTime),
        lastModified: isoOf(sum.lastModifiedTime),
        steps: sum.stepCount || 0,
        status: sum.status,
        terminationReason: sum.latestExecutorTerminationReason,
        workspace: sum.workspaces?.[0]?.workspaceFolderAbsoluteUri,
        branch: sum.workspaces?.[0]?.branchName,
        swarmTitle: swarmDir ? (await readMembers(swarmDir)).title : undefined,
      });
    }
    items.sort((a, b) => (parseDate(b.lastModified) || 0) - (parseDate(a.lastModified) || 0));
    this.historyCache = { at: Date.now(), lang, data: items };
    return items;
  }

  /**
   * Ultimi step di un membro in formato "dettaglio" (comandi con output, diff,
   * thinking) per il drawer Live Steps & Output. payload non ritagliati:
   * qui servono diff e stdout completi.
   */
  async memberSteps(
    swarmId: string,
    conversationId: string,
    opts: { limit?: number; locale?: string } = {},
  ): Promise<StepDetail[]> {
    const limit = Math.max(5, Math.min(100, Number(opts.limit) || 40));
    const s = collectorStrings(resolveLang(opts.locale));
    const dir =
      this.lastSwarmDirsValue.find((d) => d.conversationId === swarmId) ||
      (await findSwarmDirs()).find((d) => d.conversationId === swarmId);
    if (!dir) return [];
    let steps: TrajectoryStep[] = [];
    const cached = this.stepsCache.get(conversationId);
    if (cached && cached.steps.length) {
      steps = cached.steps.slice(-limit);
    } else {
      const detailCached = this.detailStepsCache.get(conversationId);
      if (detailCached && Date.now() - detailCached.at < 5000) {
        steps = detailCached.steps.slice(-limit);
      } else {
        if (this.hub) {
          try {
            const res = await getTrajectorySteps(this.hub, conversationId);
            const fetched: TrajectoryStep[] = (res as any).steps || (res && (res as any).trajectory && (res as any).trajectory.steps) || [];
            if (fetched.length) {
              this.detailStepsCache.set(conversationId, { at: Date.now(), steps: fetched });
              steps = fetched.slice(-limit);
            }
          } catch {
            // fallback su disco
          }
        }
        if (!steps.length) {
          steps = (await readStepsTail(dir.brainDir, conversationId, limit)).map(sidecarToTrajectoryStep);
        }
      }
    }
    return steps
      .map((st, i) => toStepDetail(st, st.metadata?.sourceTrajectoryStepInfo?.stepIndex ?? i, s))
      .sort((a, b) => a.index - b.index);
  }

  public clearCaches(): void {
    this.historyCache = null;
    this.modelsCache = null;
    this.stepsCache.clear();
    this.detailStepsCache.clear();
  }
}

export async function productSummary(): Promise<string> {
  return (await listProductDirs()).map((p) => p.name).join(', ') || 'nessun prodotto';
}

export async function brainSummary(): Promise<string> {
  return (await brainDirs()).map((b) => b.dir).join('\n');
}

export function fsExists(p: string): boolean {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}
