import * as http2 from 'http2';
import { HubInfo, readTokensFromKvDb, sidebarStateDbs } from './discovery';

/**
 * Client JSON per il language server di Antigravity (protocollo connect su HTTPS/2).
 * Non è richiesta alcuna firma: basta l'header `x-codeium-csrf-token` con il token
 * dell'hub del daemon.
 */

const SERVICE = 'exa.language_server_pb.LanguageServerService';

export class LsCallError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly method: string,
  ) {
    super(message);
    this.name = 'LsCallError';
  }
}

let workingHub: { hub: HubInfo; token: string; checkedAt: number } | null = null;
let cachedSidecarTokens: { tokens: string[]; at: number } | null = null;

/** Ultimi errori LS (ring buffer) per il comando diagnostic. */
export interface LsErrorEntry {
  at: string;
  method: string;
  message: string;
}

const lsErrorLog: LsErrorEntry[] = [];
const LS_ERROR_LOG_MAX = 50;

function recordLsError(method: string, message: string): void {
  lsErrorLog.push({ at: new Date().toISOString(), method, message: message.slice(0, 300) });
  if (lsErrorLog.length > LS_ERROR_LOG_MAX) lsErrorLog.splice(0, lsErrorLog.length - LS_ERROR_LOG_MAX);
}

export function lsErrors(limit = 10): LsErrorEntry[] {
  return lsErrorLog.slice(-limit);
}

async function sidecarTokens(): Promise<string[]> {
  if (cachedSidecarTokens && Date.now() - cachedSidecarTokens.at < 60_000) return cachedSidecarTokens.tokens;
  const tokens: string[] = [];
  for (const db of await sidebarStateDbs()) {
    tokens.push(...readTokensFromKvDb(db));
  }
  cachedSidecarTokens = { tokens, at: Date.now() };
  return tokens;
}

async function tokenCandidates(hub: HubInfo): Promise<string[]> {
  const list = [hub.csrfToken, ...hub.extraTokens];
  const side = await sidecarTokens();
  if (side.length) list.push(...side);
  return [...new Set(list.filter(Boolean))];
}

function rawCall(hub: HubInfo, token: string, method: string, body: unknown, timeoutMs: number): Promise<any> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const client = http2.connect(`https://127.0.0.1:${hub.httpsPort}`, { rejectUnauthorized: false });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        client.close();
      } catch {
        /* noop */
      }
      const tErr = new LsCallError(`timeout dopo ${timeoutMs}ms su ${method}`, 0, method);
      recordLsError(method, tErr.message);
      reject(tErr);
    }, timeoutMs);
    client.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const cErr = new LsCallError(`connessione LS fallita: ${err.message}`, 0, method);
      recordLsError(method, cErr.message);
      reject(cErr);
    });
    let req: http2.ClientHttp2Stream;
    try {
      req = client.request({
        ':method': 'POST',
        ':path': `/${SERVICE}/${method}`,
        'content-type': 'application/json',
        'connect-protocol-version': '1',
        'x-codeium-csrf-token': token,
      });
    } catch (err: any) {
      clearTimeout(timer);
      settled = true;
      client.close();
      const rErr = new LsCallError(`richiesta non creata: ${err.message}`, 0, method);
      recordLsError(method, rErr.message);
      reject(rErr);
      return;
    }
    let statusCode = 0;
    let data = '';
    req.setEncoding('utf8');
    req.on('response', (headers) => {
      statusCode = Number(headers[':status']) || 0;
    });
    req.on('data', (chunk) => {
      data += chunk;
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client.close();
      if (statusCode >= 200 && statusCode < 300) {
        if (!data || !data.trim()) return resolve({});
        try {
          resolve(JSON.parse(data));
        } catch {
          resolve({ raw: data });
        }
        return;
      }
      let message = data;
      try {
        const parsed = JSON.parse(data);
        message = parsed.message || parsed.error || data;
      } catch {
        /* testo semplice */
      }
      const httpErr = new LsCallError(String(message || `HTTP ${statusCode}`), statusCode, method);
      // I 401 singoli sono attesi durante il probing dei token: li registra il fallback di lsCall.
      if (statusCode !== 401) recordLsError(method, `HTTP ${statusCode}: ${httpErr.message}`);
      reject(httpErr);
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client.close();
      const qErr = new LsCallError(err.message, 0, method);
      recordLsError(method, qErr.message);
      reject(qErr);
    });
    req.end(JSON.stringify(body ?? {}));
  });
}

/** Chiamata RPC sul primo token valido del hub indicato. */
export async function lsCall<T = any>(hub: HubInfo, method: string, body: unknown = {}, timeoutMs = 20_000): Promise<T> {
  if (workingHub && workingHub.hub.httpsPort === hub.httpsPort && Date.now() - workingHub.checkedAt < 120_000) {
    try {
      const res = await rawCall(hub, workingHub.token, method, body, timeoutMs);
      workingHub.checkedAt = Date.now();
      return res as T;
    } catch (err) {
      if (!(err instanceof LsCallError) || err.status !== 401) throw err;
      workingHub = null;
    }
  }
  let lastErr: unknown = null;
  for (const token of await tokenCandidates(hub)) {
    try {
      const res = await rawCall(hub, token, method, body, timeoutMs);
      workingHub = { hub, token, checkedAt: Date.now() };
      return res as T;
    } catch (err) {
      lastErr = err;
    }
  }
  const noToken = new LsCallError(lastErr instanceof Error ? lastErr.message : 'nessun token valido', 401, method);
  recordLsError(method, noToken.message);
  throw noToken;
}

/** Verifica che il language server risponda. */
export async function pingLs(hub: HubInfo): Promise<boolean> {
  try {
    await lsCall(hub, 'GetStatus', {}, 5000);
    return true;
  } catch {
    return false;
  }
}

/** Numero di token candidate disponibili per il hub (csrf + extra + sidecar). */
export async function lsTokenCount(hub: HubInfo): Promise<number> {
  try {
    return (await tokenCandidates(hub)).length;
  } catch {
    return hub.csrfToken ? 1 : 0;
  }
}

// ─────────────────────────────────────────────
// Tipi (sottoinsieme dei payload restituiti dal LS)
// ─────────────────────────────────────────────

export interface TrajectorySummary {
  summary?: string;
  stepCount?: number;
  lastModifiedTime?: string;
  trajectoryId?: string;
  status?: string;
  createdTime?: string;
  workspaces?: WorkspaceRef[];
  lastUserInputTime?: string;
  lastUserInputStepIndex?: number;
  trajectoryMetadata?: TrajectoryMetadata;
  trajectoryType?: string;
  killed?: boolean;
  latestExecutorTerminationReason?: string;
}

export interface WorkspaceRef {
  workspaceFolderAbsoluteUri?: string;
  gitRootAbsoluteUri?: string;
  repository?: { computedName?: string; gitOriginUrl?: string };
  branchName?: string;
}

export interface TrajectoryMetadata {
  workspaces?: WorkspaceRef[];
  createdAt?: string;
  initializationStateId?: string;
  parentConversationId?: string;
  rootConversationId?: string;
  workspaceUris?: string[];
  subagentSpec?: { typeName?: string; role?: string; share?: string };
  agentScript?: { name?: string };
  projectId?: string;
  nestingDepth?: number;
}

export interface TrajectoryStep {
  type?: string;
  status?: string;
  metadata?: StepMetadata;
  plannerResponse?: any;
  userInput?: any;
  runCommand?: any;
  viewFile?: any;
  codeAction?: any;
  generic?: any;
  errorMessage?: any;
  systemMessage?: any;
  checkpoint?: any;
}

export interface StepMetadata {
  createdAt?: string;
  viewableAt?: string;
  startedAt?: string;
  completedAt?: string;
  finishedGeneratingAt?: string;
  source?: string;
  toolCall?: { id?: string; name?: string; argumentsJson?: string };
  generatorModel?: string;
  modelUsage?: { model?: string; inputTokens?: string; outputTokens?: string; cacheReadTokens?: string };
  internalMetadata?: { statusTransitions?: Array<{ updatedStatus?: string; timestamp?: string }> };
  sourceTrajectoryStepInfo?: { trajectoryId?: string; stepIndex?: number; cascadeId?: string };
}

export async function getAllTrajectories(hub: HubInfo): Promise<Record<string, TrajectorySummary>> {
  const res = await lsCall(hub, 'GetAllCascadeTrajectories', {}, 20_000);
  return (res && res.trajectorySummaries) || {};
}

export interface TrajectoryResponse {
  trajectory?: { trajectoryId?: string; cascadeId?: string; steps?: TrajectoryStep[] };
  status?: string;
  numTotalSteps?: number;
}

export async function getTrajectorySteps(hub: HubInfo, cascadeId: string): Promise<TrajectoryResponse> {
  return lsCall<TrajectoryResponse>(hub, 'GetCascadeTrajectorySteps', { cascadeId }, 30_000);
}

export async function getTrajectory(hub: HubInfo, cascadeId: string): Promise<TrajectoryResponse> {
  return lsCall<TrajectoryResponse>(hub, 'GetCascadeTrajectory', { cascadeId }, 45_000);
}

export async function cancelCascadeInvocation(hub: HubInfo, cascadeId: string): Promise<void> {
  // 1. Prova ForceStopCascadeTree (interrompe l'intero albero della conversazione/subagente)
  let stopped = false;
  try {
    await lsCall(hub, 'ForceStopCascadeTree', { conversation_id: cascadeId }, 15_000);
    stopped = true;
  } catch (err: any) {
    // Prova variante camelCase se fallisce
    try {
      await lsCall(hub, 'ForceStopCascadeTree', { conversationId: cascadeId }, 15_000);
      stopped = true;
    } catch {
      /* fallback su CancelCascadeInvocation */
    }
  }

  // 2. Chiamata a CancelCascadeInvocation con parametri completi
  try {
    await lsCall(
      hub,
      'CancelCascadeInvocation',
      {
        cascade_id: cascadeId,
        cascadeId: cascadeId,
        kill_background_tasks: true,
        killBackgroundTasks: true,
        notify_parent: true,
        notifyParent: true,
      },
      15_000,
    );
  } catch (err: any) {
    if (!stopped) throw err;
  }
}

export async function deleteCascadeTrajectory(hub: HubInfo, cascadeId: string): Promise<void> {
  try {
    await lsCall(hub, 'DeleteCascadeTrajectory', { cascade_id: cascadeId, cascadeId }, 15_000);
  } catch {
    // Già cancellata o non trovata nel LS: prosegui silenziosamente
  }
}

export interface ModelInfo {
  displayName?: string;
  supportsThinking?: boolean;
  recommended?: boolean;
  quotaInfo?: { remainingFraction?: number; resetTime?: string };
  [k: string]: unknown;
}

export async function getAvailableModels(hub: HubInfo): Promise<Record<string, ModelInfo>> {
  const res = await lsCall<any>(hub, 'GetAvailableModels', {}, 15_000);
  return (res && res.response && res.response.models) || {};
}
