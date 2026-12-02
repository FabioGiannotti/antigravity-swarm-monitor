import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * Scopre l'installazione Antigravity attiva leggendo i file hub del daemon
 * (`<home gemini>/antigravity/daemon/hub_<porta>.json`), che contengono
 * pid, porte http/https e il CSRF token usato dal language server.
 *
 * Il language server di Antigravity espone una API gRPC (connect) su HTTPS
 * locale: gli stessi metodi usati dalla UI dell'IDE (GetAllCascadeTrajectories,
 * GetCascadeTrajectory, CancelCascadeInvocation, ...) rispondono in JSON con
 * l'header `x-codeium-csrf-token`.
 */

export interface HubInfo {
  daemonFile: string;
  pid: number;
  httpPort: number;
  httpsPort: number;
  csrfToken: string;
  lsVersion: string;
  mtimeMs: number;
  alive: boolean;
  /** Directory di app data, es. ~/.gemini/antigravity */
  productDir: string;
  /** Nome del prodotto, es. "antigravity", "antigravity-cli" */
  productName: string;
  /** Token "proxy" (sidecar LS): accettato anche se diverso, tenuto per compatibilità */
  extraTokens: string[];
}

export interface ProductDir {
  /** ~/.gemini/<name> */
  dir: string;
  name: string;
}

let geminiHomeOverride: string | null = null;

/** Override della root gemini via setting `swarmMonitor.geminiHome` (priorità massima). */
export function setGeminiHome(p: string | null): void {
  geminiHomeOverride = p && p.trim() ? p.trim() : null;
}

export async function geminiRoot(): Promise<string | null> {
  const candidates = [
    geminiHomeOverride,
    process.env.ANTIGRAVITY_HOME,
    path.join(os.homedir(), '.gemini'),
    process.env.GEMINI_HOME,
  ].filter(Boolean) as string[];
  for (const c of candidates) {
    if (await safeIsDir(c)) return c;
  }
  return null;
}

async function safeIsDir(p: string): Promise<boolean> {
  try {
    return (await fs.promises.stat(p)).isDirectory();
  } catch {
    return false;
  }
}

async function safeExists(p: string): Promise<boolean> {
  try {
    await fs.promises.access(p);
    return true;
  } catch {
    return false;
  }
}

/** Prodotti Antigravity presenti sotto ~/.gemini (antigravity, antigravity-cli, ...). */
export async function listProductDirs(): Promise<ProductDir[]> {
  const root = await geminiRoot();
  if (!root) return [];
  let entries: string[] = [];
  try {
    entries = await fs.promises.readdir(root);
  } catch {
    return [];
  }
  const mapped = entries
    .filter((e) => /^antigravity/i.test(e))
    .map((e) => ({ dir: path.join(root, e), name: e }));
  const isDir = await Promise.all(mapped.map((p) => safeIsDir(p.dir)));
  return mapped.filter((_, i) => isDir[i]);
}

/** Directory `brain` dei prodotti (dove vivono conversazioni e swarm). */
export async function brainDirs(): Promise<Array<{ dir: string; product: ProductDir }>> {
  const out: Array<{ dir: string; product: ProductDir }> = [];
  for (const p of await listProductDirs()) {
    const brain = path.join(p.dir, 'brain');
    if (await safeIsDir(brain)) out.push({ dir: brain, product: p });
  }
  return out;
}

function pidAlive(pid: number): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err && err.code === 'EPERM';
  }
}

/** Legge tutti gli hub file e restituisce quelli con processo ancora vivo, dal più recente. */
export async function readHubs(): Promise<HubInfo[]> {
  const out: HubInfo[] = [];
  for (const product of await listProductDirs()) {
    const daemonDir = path.join(product.dir, 'daemon');
    if (!(await safeIsDir(daemonDir))) continue;
    let files: string[] = [];
    try {
      files = (await fs.promises.readdir(daemonDir)).filter((f) => /^hub_\d+\.json$/.test(f));
    } catch {
      continue;
    }
    for (const f of files) {
      const full = path.join(daemonDir, f);
      try {
        const raw = JSON.parse(await fs.promises.readFile(full, 'utf8'));
        const st = await fs.promises.stat(full);
        const info: HubInfo = {
          daemonFile: full,
          pid: Number(raw.pid) || 0,
          httpPort: Number(raw.httpPort) || 0,
          httpsPort: Number(raw.httpsPort) || 0,
          csrfToken: String(raw.csrfToken || ''),
          lsVersion: String(raw.lsVersion || ''),
          mtimeMs: st.mtimeMs,
          alive: pidAlive(Number(raw.pid) || 0),
          productDir: product.dir,
          productName: product.name,
          extraTokens: [],
        };
        if (info.httpsPort && info.csrfToken) out.push(info);
      } catch {
        // file parziale o non leggibile: ignora
      }
    }
  }
  out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return out;
}

const IDE_VARIANTS = ['Antigravity IDE', 'Antigravity', 'Antigravity - Insiders'];

/**
 * Restituisce le directory `User` dell'IDE su Windows, macOS e Linux.
 */
export async function ideUserDataDirs(variants: string[] = IDE_VARIANTS): Promise<string[]> {
  let baseDir = '';
  if (process.platform === 'win32') {
    baseDir = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  } else if (process.platform === 'darwin') {
    baseDir = path.join(os.homedir(), 'Library', 'Application Support');
  } else {
    baseDir = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  }
  const out: string[] = [];
  for (const v of variants) {
    const userDir = path.join(baseDir, v, 'User');
    if (await safeIsDir(userDir)) out.push(userDir);
  }
  return out;
}

/**
 * Configurazioni IDE (User/globalStorage) da cui leggere i token
 * del sidecar: Antigravity IDE e Antigravity scrivono più state.vscdb.
 */
export async function sidebarStateDbs(): Promise<string[]> {
  const out: string[] = [];
  for (const userDir of await ideUserDataDirs()) {
    const p = path.join(userDir, 'globalStorage', 'state.vscdb');
    if (await safeExists(p)) out.push(p);
  }
  return out;
}

/**
 * Chiavi candidate in state.vscdb che possono contenere un CSRF / token del LS.
 * (Manteniamo la lista permissiva: vengono filtrate le stringhe a forma di token.)
 */
export const TOKEN_KEY_PATTERNS = [
  /csrf/i,
  /extensionServer/i,
  /languageServer/i,
  /antigravity.*token/i,
  /sidecar.*token/i,
];

/** Legge stringhe "token-like" da un database KV SQLite (state.vscdb). */
export function readTokensFromKvDb(dbPath: string): string[] {
  let DatabaseSync: any;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    DatabaseSync = require('node:sqlite').DatabaseSync;
  } catch {
    return [];
  }
  const tokens: string[] = [];
  let db: any;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db.prepare('SELECT key, value FROM ItemTable').all() as Array<{ key: string; value: any }>;
    for (const row of rows) {
      const key = String(row.key || '');
      if (!TOKEN_KEY_PATTERNS.some((re) => re.test(key))) continue;
      let value = row.value;
      if (value && typeof value === 'object' && value.type === 'Buffer' && Array.isArray(value.data)) {
        value = Buffer.from(value.data).toString('utf8');
      }
      if (typeof value !== 'string') continue;
      const matches = value.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi);
      if (matches) tokens.push(...matches);
    }
  } catch {
    // db bloccato o schema diverso
  } finally {
    try {
      db?.close();
    } catch {
      /* noop */
    }
  }
  return [...new Set(tokens)];
}
