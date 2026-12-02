import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { brainDirs, ideUserDataDirs, listProductDirs } from './discovery';

/**
 * Lettura dei dati "su disco" dello swarm nativo di Antigravity:
 *
 *   <gemini>/<prodotto>/brain/<conversationId>/.system_generated/swarm/board.jsonl
 *   <gemini>/<prodotto>/brain/<conversationId>/.system_generated/swarm/members.json
 *   <gemini>/<prodotto>/brain/<conversationId>/.system_generated/swarm/swarm.json
 *   <gemini>/<prodotto>/brain/<conversationId>/.system_generated/logs/transcript.jsonl
 *   <gemini>/<prodotto>/brain/<conversationId>/.system_generated/subagents/<memberConv>.json
 */

export interface BoardMessage {
  seq: number;
  agent: string;
  text: string;
  time?: string;
  kind?: string;
  channel?: string;
  request_id?: string;
}

export interface SwarmMemberRaw {
  conversation_id?: string;
  role?: string;
  desired_state?: string;
  desired_model?: string;
  applied_model?: string;
  model?: string;
  workspace_mode?: string;
  phase?: string;
  workspace?: string;
  wake_mode?: string;
  wait_since?: number;
  last_read_seq?: number;
  last_nudged_seq?: number;
  last_park_blocked_seq?: number;
  killed?: boolean;
}

export interface SwarmMembersFile {
  title?: string;
  members?: Record<string, SwarmMemberRaw>;
}

export interface SwarmDirData {
  swarmDir: string;
  conversationId: string;
  product: string;
  brainDir: string;
  boardMtimeMs: number;
  membersMtimeMs: number;
  swarmJson: { version?: number; backend?: string; swarm_id?: string; created_at?: string } | null;
}

export interface TranscriptStep {
  step_index?: number;
  source?: string;
  type?: string;
  status?: string;
  created_at?: string;
  content?: string;
  thinking?: string;
  model?: string;
  tool_calls?: Array<{ name?: string; args?: unknown; summary?: string }>;
  error?: string;
  [k: string]: unknown;
}

async function readJsonSafe<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await fs.promises.readFile(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

async function statSafe(file: string): Promise<fs.Stats | null> {
  try {
    return await fs.promises.stat(file);
  } catch {
    return null;
  }
}

/** Scansiona tutte le brain dir e restituisce gli swarm trovati. */
export async function findSwarmDirs(): Promise<SwarmDirData[]> {
  const found: SwarmDirData[] = [];
  for (const { dir: brain, product } of await brainDirs()) {
    let conversations: string[] = [];
    try {
      conversations = await fs.promises.readdir(brain);
    } catch {
      continue;
    }
    const results = await Promise.all(
      conversations.map(async (conv): Promise<SwarmDirData | null> => {
        const swarmDir = path.join(brain, conv, '.system_generated', 'swarm');
        const membersStat = await statSafe(path.join(swarmDir, 'members.json'));
        if (!membersStat) return null;
        const boardStat = await statSafe(path.join(swarmDir, 'board.jsonl'));
        return {
          swarmDir,
          conversationId: conv,
          product: product.name,
          brainDir: brain,
          boardMtimeMs: boardStat ? boardStat.mtimeMs : 0,
          membersMtimeMs: membersStat.mtimeMs,
          swarmJson: await readJsonSafe(path.join(swarmDir, 'swarm.json')),
        };
      }),
    );
    for (const r of results) {
      if (r) found.push(r);
    }
  }
  // Più recenti prima.
  found.sort((a, b) => Math.max(b.boardMtimeMs, b.membersMtimeMs) - Math.max(a.boardMtimeMs, a.membersMtimeMs));
  return found;
}

export async function readMembers(swarm: SwarmDirData): Promise<SwarmMembersFile> {
  return (await readJsonSafe<SwarmMembersFile>(path.join(swarm.swarmDir, 'members.json'))) || { members: {} };
}

const boardCache = new Map<string, { mtimeMs: number; size: number; messages: BoardMessage[] }>();

export async function readBoard(swarm: SwarmDirData): Promise<BoardMessage[]> {
  const file = path.join(swarm.swarmDir, 'board.jsonl');
  const st = await statSafe(file);
  if (!st) return [];
  const cached = boardCache.get(file);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.messages;
  const messages: BoardMessage[] = [];
  try {
    const raw = await fs.promises.readFile(file, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as BoardMessage;
        if (typeof parsed.seq === 'number') messages.push(parsed);
      } catch {
        // riga in scrittura: ignora
      }
    }
  } catch {
    return cached ? cached.messages : [];
  }
  messages.sort((a, b) => a.seq - b.seq);
  boardCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, messages });
  return messages;
}

const transcriptCache = new Map<string, { mtimeMs: number; size: number; count: number; tail: TranscriptStep[]; last: TranscriptStep | null }>();

export function transcriptPath(brainDir: string, conversationId: string): string {
  return path.join(brainDir, conversationId, '.system_generated', 'logs', 'transcript.jsonl');
}

export function logsDir(brainDir: string, conversationId: string): string {
  return path.join(brainDir, conversationId, '.system_generated', 'logs');
}

export function stepsDir(brainDir: string, conversationId: string): string {
  return path.join(brainDir, conversationId, '.system_generated', 'steps');
}

/** Ultimo seq presente in board.jsonl (0 se il file non esiste o è vuoto). */
export async function lastBoardSeq(boardPath: string): Promise<number> {
  const st = await statSafe(boardPath);
  if (!st || st.size === 0) return 0;
  // Legge solo la coda del file: il seq utile è nell'ultima riga.
  const fh = await fs.promises.open(boardPath, 'r');
  try {
    const chunkSize = 64 * 1024;
    const buf = Buffer.alloc(Math.min(chunkSize, st.size));
    await fh.read(buf, 0, buf.length, Math.max(0, st.size - buf.length));
    const lines = buf.toString('utf8').split(/\r?\n/).filter((l) => l.trim());
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const seq = Number(JSON.parse(lines[i])?.seq);
        if (Number.isFinite(seq)) return Math.floor(seq);
      } catch {
        // riga in scrittura o parziale: prova la precedente
      }
    }
  } finally {
    await fh.close();
  }
  return 0;
}

export interface BoardPostInput {
  agent?: string;
  text: string;
  kind?: string;
}

export interface BoardPostResult {
  ok: boolean;
  seq?: number;
  error?: string;
}

/**
 * Aggiunge in modo atomico un messaggio alla board: un solo handle in append
 * (lettura del seq + scrittura coerenti), rispetta la sequenza `seq` e usa
 * timestamp ISO nella stessa forma dei messaggi nativi (spazio al posto di T).
 */
export async function appendBoardMessage(swarmDir: string, input: BoardPostInput): Promise<BoardPostResult> {
  const boardPath = path.join(swarmDir, 'board.jsonl');
  try {
    const seq = (await lastBoardSeq(boardPath)) + 1;
    const msg: BoardMessage = {
      seq,
      agent: input.agent || 'user',
      text: input.text,
      time: new Date().toISOString().replace('T', ' ').substring(0, 19),
      kind: input.kind || 'user',
    };
    const fh = await fs.promises.open(boardPath, 'a+');
    try {
      const st = await fh.stat();
      // Verifica se il file termina con newline leggendo l'ultimo byte.
      let needNewline = false;
      if (st.size > 0) {
        const last = Buffer.alloc(1);
        const { bytesRead } = await fh.read(last, 0, 1, st.size - 1);
        needNewline = bytesRead === 1 && last[0] !== 10 && last[0] !== 13;
      }
      await fh.appendFile((needNewline ? '\n' : '') + JSON.stringify(msg) + '\n');
      await fh.sync();
    } finally {
      await fh.close();
    }
    return { ok: true, seq };
  } catch (err: any) {
    return { ok: false, error: String(err?.message || err) };
  }
}

export interface SidecarStep {
  step_index?: number;
  type?: string;
  status?: string;
  created_at?: string;
  /** plannerResponse / runCommand / viewFile / codeAction / generic / errorMessage / userInput ... */
  payload?: any;
  raw?: any;
}

/**
 * Gli step completi sono persistiti come `<steps>/<step_index>/<step_index>.json`, ciascuno con
 * una singola chiave corrispondente al tipo di step (es. `plannerResponse`).
 */
async function readSidecarStep(dir: string): Promise<SidecarStep | null> {
  let files: string[] = [];
  try {
    files = (await fs.promises.readdir(dir)).filter((f) => f.endsWith('.json'));
  } catch {
    return null;
  }
  if (!files.length) return null;
  const file = path.join(dir, files[0]);
  const raw = await readJsonSafe<any>(file);
  if (!raw) return null;
  const typeKey = Object.keys(raw).find((k) => k !== 'metadata') || '';
  return {
    step_index: Number(files[0].replace(/\.json$/, '')) || 0,
    type: typeKey,
    status: raw.status,
    created_at: raw.metadata?.createdAt,
    payload: raw[typeKey],
    raw,
  };
}

/** Ultimi `n` step persistiti (dalla cartella steps) per una conversazione. */
export async function readStepsTail(brainDir: string, conversationId: string, n = 6): Promise<SidecarStep[]> {
  const dir = stepsDir(brainDir, conversationId);
  let entries: string[] = [];
  try {
    entries = await fs.promises.readdir(dir);
  } catch {
    return [];
  }
  const indexes = entries
    .map((e) => Number.parseInt(e, 10))
    .filter((x) => Number.isFinite(x))
    .sort((a, b) => a - b)
    .slice(-n);
  const loaded = await Promise.all(indexes.map((idx) => readSidecarStep(path.join(dir, String(idx)))));
  return loaded.filter((s): s is SidecarStep => s !== null);
}

/** Ritaglia la parte utile dei campi potenzialmente enormi di uno step. */
export function slimTrajectorySteps(steps: any[]): any[] {
  return steps.map((s) => {
    const clone: any = { ...s };
    if (clone.codeAction?.diff) delete clone.codeAction.diff;
    if (clone.plannerResponse?.modifiedResponse && clone.plannerResponse.modifiedResponse.length > 6000) {
      clone.plannerResponse.modifiedResponse = clone.plannerResponse.modifiedResponse.slice(0, 6000);
    }
    return clone;
  });
}

/**
 * Legge la coda del transcript di una conversazione (ultimi `tailSize` step)
 * più il numero totale di step. Cache su mtime/size.
 */
export async function readTranscriptTail(
  brainDir: string,
  conversationId: string,
  tailSize = 6,
): Promise<{ count: number; tail: TranscriptStep[]; last: TranscriptStep | null; mtimeMs: number }> {
  const file = transcriptPath(brainDir, conversationId);
  const st = await statSafe(file);
  if (!st) return { count: 0, tail: [], last: null, mtimeMs: 0 };
  const cached = transcriptCache.get(file);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return { count: cached.count, tail: cached.tail, last: cached.last, mtimeMs: cached.mtimeMs };
  }
  let lines: string[] = [];
  try {
    const raw = await fs.promises.readFile(file, 'utf8');
    lines = raw.split(/\r?\n/).filter((l) => l.trim());
  } catch {
    return cached ? { count: cached.count, tail: cached.tail, last: cached.last, mtimeMs: cached.mtimeMs } : { count: 0, tail: [], last: null, mtimeMs: 0 };
  }
  const steps: TranscriptStep[] = [];
  for (const l of lines) {
    try {
      steps.push(JSON.parse(l));
    } catch {
      /* ignora */
    }
  }
  const tail = steps.slice(Math.max(0, steps.length - tailSize));
  const last = steps.length ? steps[steps.length - 1] : null;
  const entry = { mtimeMs: st.mtimeMs, size: st.size, count: steps.length, tail, last };
  transcriptCache.set(file, entry);
  return { count: steps.length, tail, last, mtimeMs: st.mtimeMs };
}

export async function readSubagentDescriptor(
  brainDir: string,
  coordinatorConv: string,
  memberConv: string,
): Promise<{ state?: string; role?: string; workspaceUris?: string[] } | null> {
  return readJsonSafe(path.join(brainDir, coordinatorConv, '.system_generated', 'subagents', `${memberConv}.json`));
}

/** Restituisce tutte le directory swarm esistenti per una conversazione su tutti i prodotti Antigravity. */
export async function findSwarmDirsForId(conversationId: string): Promise<string[]> {
  const dirs: string[] = [];
  for (const { dir: brain } of await brainDirs()) {
    const sdir = path.join(brain, conversationId, '.system_generated', 'swarm');
    if ((await statSafe(sdir))?.isDirectory()) dirs.push(sdir);
  }
  return dirs;
}

/** Le conversazioni SQLite sono l'unica fonte "ufficiale" per titoli/date: presenza check. */
export async function conversationDbPath(productName: string, conversationId: string): Promise<string | null> {
  for (const p of await listProductDirs()) {
    if (p.name !== productName) continue;
    const file = path.join(p.dir, 'conversations', `${conversationId}.db`);
    if (await statSafe(file)) return file;
  }
  return null;
}

export function homedir(): string {
  return os.homedir();
}

/**
 * Imposta killed: true e phase: "STOPPED" nel file members.json per un subagente
 * oppure per l'intero swarm, e aggiunge un messaggio [done]/[stopped] in board.jsonl.
 */
export async function markMemberKilledOnDisk(swarmDir: string, memberConversationId: string, memberName?: string): Promise<boolean> {
  const membersPath = path.join(swarmDir, 'members.json');
  if (!(await statSafe(membersPath))) return false;
  try {
    const raw = JSON.parse(await fs.promises.readFile(membersPath, 'utf8'));
    let changed = false;
    let foundName = memberName;
    for (const [name, m] of Object.entries(raw.members || {})) {
      const mem = m as any;
      if (mem.conversation_id === memberConversationId || name === memberName) {
        mem.killed = true;
        mem.phase = 'STOPPED';
        mem.desired_state = 'STOPPED';
        foundName = name;
        changed = true;
      }
    }
    if (changed) {
      // Write atomic (tmp + rename): Antigravity non vede mai un members.json parzialmente scritto.
      const tmpPath = `${membersPath}.${process.pid}.tmp`;
      await fs.promises.writeFile(tmpPath, JSON.stringify(raw, null, 2), 'utf8');
      await fs.promises.rename(tmpPath, membersPath);
      // Append stop marker to board: un solo handle in append (lettura + scrittura coerenti).
      const boardPath = path.join(swarmDir, 'board.jsonl');
      if (await statSafe(boardPath)) {
        const fh = await fs.promises.open(boardPath, 'a+');
        try {
          const st = await fh.stat();
          const buf = Buffer.alloc(st.size);
          const { bytesRead } = await fh.read(buf, 0, st.size, 0);
          const content = buf.subarray(0, bytesRead).toString('utf8');
          let nextSeq = 1;
          const lastLine = content.trim().split('\n').pop() || '';
          if (lastLine) {
            try {
              nextSeq = (JSON.parse(lastLine).seq || 0) + 1;
            } catch {}
          }
          const stopMsg = {
            seq: nextSeq,
            agent: foundName || 'system',
            text: `[stopped] Execution manually stopped by user.`,
            time: new Date().toISOString().replace('T', ' ').substring(0, 19),
            kind: 'system',
          };
          const prefix = content.length > 0 && !content.endsWith('\n') ? '\n' : '';
          await fh.appendFile(prefix + JSON.stringify(stopMsg) + '\n');
          await fh.sync();
        } finally {
          await fh.close();
        }
      }
      return true;
    }
  } catch (err) {
    console.warn(`markMemberKilledOnDisk error:`, err);
  }
  return false;
}

/**
 * Rimuove completamente una conversazione/swarm dal filesystem:
 * - Cartella <brain>/<conversationId>
 * - Database SQLite <product>/conversations/<conversationId>.db (e .db-shm, .db-wal)
 * - Eventuali worktree dedicati dello swarm
 */
export async function deleteConversationFromDisk(conversationId: string): Promise<{ brainDeleted: boolean; dbDeleted: boolean; errors: string[] }> {
  const errors: string[] = [];
  let brainDeleted = false;
  let dbDeleted = false;

  // 1. Elimina cartella in brain
  for (const { dir: brain } of await brainDirs()) {
    const convDir = path.join(brain, conversationId);
    if (await statSafe(convDir)) {
      try {
        await fs.promises.rm(convDir, { recursive: true, force: true });
        brainDeleted = true;
      } catch (err: any) {
        errors.push(`Errore eliminazione brain ${convDir}: ${err?.message || err}`);
      }
    }
  }

  // 2. Elimina file database sqlite
  for (const p of await listProductDirs()) {
    const convDb = path.join(p.dir, 'conversations', `${conversationId}.db`);
    for (const ext of ['', '-shm', '-wal', '-journal']) {
      const f = convDb + ext;
      if (await statSafe(f)) {
        try {
          await fs.promises.rm(f, { force: true });
          dbDeleted = true;
        } catch (err: any) {
          errors.push(`Errore eliminazione DB ${f}: ${err?.message || err}`);
        }
      }
    }

    // 3. Elimina worktree se presenti
    const worktreesDir = path.join(p.dir, 'worktrees', conversationId);
    if (await statSafe(worktreesDir)) {
      try {
        await fs.promises.rm(worktreesDir, { recursive: true, force: true });
      } catch (err: any) {
        errors.push(`Errore eliminazione worktrees: ${err?.message || err}`);
      }
    }
  }

  // Pulisci le cache in memoria
  boardCache.clear();
  transcriptCache.clear();

  return { brainDeleted, dbDeleted, errors };
}

/**
 * Switcha la conversazione visualizzata nell'agent chat nativo di Antigravity
 * aggiornando i database SQLite dello state (state.vscdb) di workspace e globalStorage
 * con le chiavi attese da Antigravity:
 * - key: 'antigravity.pendingConversationId', value: target_id
 * - key: 'google.google-antigravity', value: JSON with { lastConversationId: target_id }
 */
export async function switchAntigravityActiveConversation(conversationId: string): Promise<boolean> {
  let DatabaseSync: any;
  try {
    DatabaseSync = require('node:sqlite').DatabaseSync;
  } catch {
    return false;
  }

  const candidateDbs: string[] = [];

  for (const userDir of await ideUserDataDirs()) {
    const gs = path.join(userDir, 'globalStorage', 'state.vscdb');
    if (fs.existsSync(gs)) candidateDbs.push(gs);

    const wsBase = path.join(userDir, 'workspaceStorage');
    if (fs.existsSync(wsBase)) {
      try {
        const sub = fs.readdirSync(wsBase);
        for (const s of sub) {
          const dbPath = path.join(wsBase, s, 'state.vscdb');
          if (fs.existsSync(dbPath)) candidateDbs.push(dbPath);
        }
      } catch {}
    }
  }

  let updated = 0;
  for (const dbPath of new Set(candidateDbs)) {
    let db: any;
    try {
      db = new DatabaseSync(dbPath, { timeout: 3000 });
      // Update pendingConversationId
      db.prepare(`INSERT OR REPLACE INTO ItemTable (key, value) VALUES ('antigravity.pendingConversationId', ?)`).run(conversationId);

      // Update google.google-antigravity se presente o workspace attivo
      const row = db.prepare(`SELECT value FROM ItemTable WHERE key = 'google.google-antigravity'`).get() as { value: any };
      if (row && row.value) {
        try {
          const val = JSON.parse(row.value);
          val.lastConversationId = conversationId;
          db.prepare(`UPDATE ItemTable SET value = ? WHERE key = 'google.google-antigravity'`).run(JSON.stringify(val));
        } catch {}
      } else {
        const val = { lastConversationId: conversationId };
        db.prepare(`INSERT OR REPLACE INTO ItemTable (key, value) VALUES ('google.google-antigravity', ?)`).run(JSON.stringify(val));
      }
      updated++;
    } catch {
      // file bloccato o non accessibile in questo istante
    } finally {
      try { db?.close(); } catch {}
    }
  }

  return updated > 0;
}
