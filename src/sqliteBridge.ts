import { execFileSync } from 'child_process';

export type SqliteBackend = 'node:sqlite' | 'sqlite3' | 'python' | 'none';

export interface SqliteProbe {
  backend: SqliteBackend;
  command?: string;
  prefixArgs?: string[];
}

export interface KvRow {
  key: string;
  value: unknown;
}

const PROBE_TIMEOUT_MS = 1500;
const EXEC_TIMEOUT_MS = 5000;

let cachedProbe: SqliteProbe | undefined;

function loadNodeSqlite(): any | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const mod = require('node:sqlite');
    return typeof mod?.DatabaseSync === 'function' ? mod.DatabaseSync : null;
  } catch {
    return null;
  }
}

function canRun(cmd: string, args: string[]): boolean {
  try {
    execFileSync(cmd, args, {
      stdio: 'ignore',
      timeout: PROBE_TIMEOUT_MS,
      windowsHide: true,
    });
    return true;
  } catch {
    return false;
  }
}

/** Rileva il backend SQLite disponibile: `node:sqlite`, CLI `sqlite3` o `python` (`sqlite3` stdlib). */
export function detectSqliteBackend(forceRefresh = false): SqliteProbe {
  if (cachedProbe && !forceRefresh) return cachedProbe;

  if (loadNodeSqlite()) {
    cachedProbe = { backend: 'node:sqlite' };
    return cachedProbe;
  }

  if (canRun('sqlite3', ['--version'])) {
    cachedProbe = { backend: 'sqlite3', command: 'sqlite3', prefixArgs: [] };
    return cachedProbe;
  }

  const pyCandidates: Array<{ cmd: string; prefix: string[] }> = process.platform === 'win32'
    ? [
        { cmd: 'python', prefix: [] },
        { cmd: 'py', prefix: ['-3'] },
        { cmd: 'python3', prefix: [] },
      ]
    : [
        { cmd: 'python3', prefix: [] },
        { cmd: 'python', prefix: [] },
      ];

  for (const cand of pyCandidates) {
    if (canRun(cand.cmd, [...cand.prefix, '-c', 'import sqlite3, json'])) {
      cachedProbe = { backend: 'python', command: cand.cmd, prefixArgs: cand.prefix };
      return cachedProbe;
    }
  }

  cachedProbe = { backend: 'none' };
  return cachedProbe;
}

export function resetSqliteProbeForTests(): void {
  cachedProbe = undefined;
}

export function isSqliteAvailable(): boolean {
  return detectSqliteBackend().backend !== 'none';
}

export function getSqliteStatus(): { available: boolean; backend: SqliteBackend; command?: string } {
  const probe = detectSqliteBackend();
  return {
    available: probe.backend !== 'none',
    backend: probe.backend,
    command: probe.command,
  };
}

function normalizeRowValue(value: unknown): unknown {
  if (value instanceof Uint8Array) {
    return Buffer.from(value).toString('utf8');
  }
  if (value && typeof value === 'object' && (value as any).type === 'Buffer' && Array.isArray((value as any).data)) {
    return Buffer.from((value as any).data).toString('utf8');
  }
  return value;
}

function escapeSqlLiteral(val: string): string {
  if (val.includes('\0')) {
    throw new Error('Invalid NUL byte in SQL string literal');
  }
  return `'${val.replace(/'/g, "''")}'`;
}

function resolveProbeForBackend(override?: Exclude<SqliteBackend, 'none'>): SqliteProbe | null {
  if (!override) return detectSqliteBackend();
  if (override === 'node:sqlite') {
    return loadNodeSqlite() ? { backend: 'node:sqlite' } : null;
  }
  if (override === 'sqlite3') {
    return canRun('sqlite3', ['--version']) ? { backend: 'sqlite3', command: 'sqlite3', prefixArgs: [] } : null;
  }
  const pyCandidates: Array<{ cmd: string; prefix: string[] }> = process.platform === 'win32'
    ? [
        { cmd: 'python', prefix: [] },
        { cmd: 'py', prefix: ['-3'] },
        { cmd: 'python3', prefix: [] },
      ]
    : [
        { cmd: 'python3', prefix: [] },
        { cmd: 'python', prefix: [] },
      ];
  for (const cand of pyCandidates) {
    if (canRun(cand.cmd, [...cand.prefix, '-c', 'import sqlite3, json'])) {
      return { backend: 'python', command: cand.cmd, prefixArgs: cand.prefix };
    }
  }
  return null;
}

/** Legge tutte le coppie `(key, value)` da `ItemTable` di un database SQLite KV (`state.vscdb`). */
export function readKvRows(dbPath: string, backendOverride?: Exclude<SqliteBackend, 'none'>): KvRow[] {
  const probe = resolveProbeForBackend(backendOverride);
  if (!probe || probe.backend === 'none') return [];

  if (probe.backend === 'node:sqlite') {
    const DatabaseSync = loadNodeSqlite();
    if (!DatabaseSync) return [];
    let db: any;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      const rows = db.prepare('SELECT key, value FROM ItemTable').all() as Array<{ key: string; value: unknown }>;
      return rows.map((r) => ({ key: String(r.key || ''), value: normalizeRowValue(r.value) }));
    } catch {
      return [];
    } finally {
      try { db?.close(); } catch { /* noop */ }
    }
  }

  if (probe.backend === 'sqlite3' && probe.command) {
    try {
      const stdout = execFileSync(
        probe.command,
        [
          '-readonly',
          '-json',
          '-cmd',
          '.timeout 3000',
          dbPath,
          "SELECT key, typeof(value) AS t, CASE WHEN typeof(value)='blob' THEN hex(value) ELSE value END AS v FROM ItemTable;",
        ],
        { encoding: 'utf8', timeout: EXEC_TIMEOUT_MS, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
      );
      if (!stdout.trim()) return [];
      const rows = JSON.parse(stdout) as Array<{ key: string; t: string; v: unknown }>;
      return rows.map((r) => ({
        key: String(r.key || ''),
        value: r.t === 'blob' && typeof r.v === 'string' ? Buffer.from(r.v, 'hex').toString('utf8') : r.v,
      }));
    } catch {
      return [];
    }
  }

  if (probe.backend === 'python' && probe.command) {
    const pyScript = [
      'import json, sqlite3, sys',
      'db_path = sys.argv[1]',
      'try:',
      '    con = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=3.0)',
      'except Exception:',
      '    con = sqlite3.connect(db_path, timeout=3.0)',
      'try:',
      '    rows = con.execute("SELECT key, value FROM ItemTable").fetchall()',
      '    out = []',
      '    for k, v in rows:',
      '        if isinstance(v, (bytes, bytearray)):',
      '            v = bytes(v).decode("utf-8", errors="replace")',
      '        out.append({"key": str(k) if k is not None else "", "value": v})',
      '    print(json.dumps(out))',
      'finally:',
      '    con.close()',
    ].join('\n');
    try {
      const stdout = execFileSync(
        probe.command,
        [...(probe.prefixArgs ?? []), '-c', pyScript, dbPath],
        { encoding: 'utf8', timeout: EXEC_TIMEOUT_MS, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
      );
      if (!stdout.trim()) return [];
      const rows = JSON.parse(stdout) as Array<{ key: string; value: unknown }>;
      return rows.map((r) => ({ key: String(r.key || ''), value: r.value }));
    } catch {
      return [];
    }
  }

  return [];
}

/**
 * Aggiorna in `ItemTable` le chiavi `antigravity.pendingConversationId` e
 * `google.google-antigravity` per switchare la conversazione attiva in Antigravity.
 */
export function upsertKvConversation(
  dbPath: string,
  conversationId: string,
  backendOverride?: Exclude<SqliteBackend, 'none'>,
): boolean {
  const probe = resolveProbeForBackend(backendOverride);
  if (!probe || probe.backend === 'none') return false;

  if (probe.backend === 'node:sqlite') {
    const DatabaseSync = loadNodeSqlite();
    if (!DatabaseSync) return false;
    let db: any;
    try {
      db = new DatabaseSync(dbPath, { timeout: 3000 });
      db.prepare(`INSERT OR REPLACE INTO ItemTable (key, value) VALUES ('antigravity.pendingConversationId', ?)`).run(conversationId);
      const row = db.prepare(`SELECT value FROM ItemTable WHERE key = 'google.google-antigravity'`).get() as { value: unknown } | undefined;
      let val: Record<string, unknown> = {};
      if (row && row.value != null) {
        try {
          const raw = normalizeRowValue(row.value);
          const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            val = parsed as Record<string, unknown>;
          }
        } catch {
          val = {};
        }
      }
      val.lastConversationId = conversationId;
      db.prepare(`INSERT OR REPLACE INTO ItemTable (key, value) VALUES ('google.google-antigravity', ?)`).run(JSON.stringify(val));
      return true;
    } catch {
      return false;
    } finally {
      try { db?.close(); } catch { /* noop */ }
    }
  }

  if (probe.backend === 'sqlite3' && probe.command) {
    try {
      const rows = readKvRows(dbPath, 'sqlite3');
      const existing = rows.find((r) => r.key === 'google.google-antigravity');
      let val: Record<string, unknown> = {};
      if (existing && typeof existing.value === 'string') {
        try {
          const parsed = JSON.parse(existing.value);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            val = parsed as Record<string, unknown>;
          }
        } catch {
          val = {};
        }
      }
      val.lastConversationId = conversationId;
      const sql = [
        '.timeout 3000',
        'BEGIN IMMEDIATE;',
        `INSERT OR REPLACE INTO ItemTable (key, value) VALUES ('antigravity.pendingConversationId', ${escapeSqlLiteral(conversationId)});`,
        `INSERT OR REPLACE INTO ItemTable (key, value) VALUES ('google.google-antigravity', ${escapeSqlLiteral(JSON.stringify(val))});`,
        'COMMIT;',
      ].join('\n');
      execFileSync(probe.command, [dbPath], {
        input: sql,
        encoding: 'utf8',
        timeout: EXEC_TIMEOUT_MS,
        windowsHide: true,
      });
      return true;
    } catch {
      return false;
    }
  }

  if (probe.backend === 'python' && probe.command) {
    const pyScript = [
      'import json, sqlite3, sys',
      'db_path, conv_id = sys.argv[1], sys.argv[2]',
      'con = sqlite3.connect(db_path, timeout=3.0)',
      'try:',
      '    con.execute("INSERT OR REPLACE INTO ItemTable (key, value) VALUES (\'antigravity.pendingConversationId\', ?)", (conv_id,))',
      '    row = con.execute("SELECT value FROM ItemTable WHERE key = \'google.google-antigravity\'").fetchone()',
      '    val = {}',
      '    if row and row[0] is not None:',
      '        raw = bytes(row[0]).decode("utf-8", errors="replace") if isinstance(row[0], (bytes, bytearray)) else str(row[0])',
      '        try:',
      '            parsed = json.loads(raw)',
      '            if isinstance(parsed, dict):',
      '                val = parsed',
      '        except Exception:',
      '            val = {}',
      '    val["lastConversationId"] = conv_id',
      '    con.execute("INSERT OR REPLACE INTO ItemTable (key, value) VALUES (\'google.google-antigravity\', ?)", (json.dumps(val),))',
      '    con.commit()',
      'finally:',
      '    con.close()',
    ].join('\n');
    try {
      execFileSync(
        probe.command,
        [...(probe.prefixArgs ?? []), '-c', pyScript, dbPath, conversationId],
        { encoding: 'utf8', timeout: EXEC_TIMEOUT_MS, windowsHide: true },
      );
      return true;
    } catch {
      return false;
    }
  }

  return false;
}
