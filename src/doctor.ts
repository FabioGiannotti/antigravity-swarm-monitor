import * as os from 'os';
import * as vscode from 'vscode';
import { Lang, resolveLang } from './i18n';
import { lsCall, lsErrors, lsTokenCount } from './lsClient';
import { SwarmCollector } from './dataCollector';
import { SwarmWatcher } from './watcher';
import { brainDirs, geminiRoot, ideUserDataDirs, listProductDirs, readHubs } from './discovery';
import { getSqliteStatus } from './sqliteBridge';
import { readMembers } from './swarmStore';

export interface DoctorDeps {
  output: vscode.OutputChannel;
  locale: string;
  collector: SwarmCollector;
  watcher: SwarmWatcher | null;
  extensionVersion: string;
  geminiHomeOverride: string | null;
}

const D: Record<Lang, {
  env: string; home: string; hubs: string; ls: string; store: string; watcher: string;
  ok: string; ko: string; none: string; alive: string; dead: string;
  pingOk: string; pingKo: (e: string) => string; tokens: (n: number) => string;
  lastErrors: (n: number) => string; noErrors: string; sqliteOk: (backend: string) => string; sqliteKo: string;
}> = {
  en: {
    env: 'Environment', home: 'Antigravity home', hubs: 'Daemon hubs', ls: 'Language server',
    store: 'Swarm store (on disk)', watcher: 'File watchers', ok: 'OK', ko: 'FAIL', none: 'none found',
    alive: 'alive', dead: 'not running', pingOk: 'reachable (GetStatus)',
    pingKo: (e) => `unreachable: ${e}`, tokens: (n) => `${n} token candidate(s)`,
    lastErrors: (n) => `last ${n} LS errors`, noErrors: 'no LS errors recorded',
    sqliteOk: (b) => b === 'node:sqlite' ? 'available (node:sqlite)' : `available (fallback: ${b})`,
    sqliteKo: 'UNAVAILABLE (no node:sqlite, sqlite3 CLI, or python sqlite3) — "open conversation" and sidecar tokens degraded',
  },
  it: {
    env: 'Ambiente', home: 'Home Antigravity', hubs: 'Hub del daemon', ls: 'Language server',
    store: 'Swarm store (su disco)', watcher: 'File watcher', ok: 'OK', ko: 'KO', none: 'non trovati',
    alive: 'attivo', dead: 'non attivo', pingOk: 'raggiungibile (GetStatus)',
    pingKo: (e) => `non raggiungibile: ${e}`, tokens: (n) => `${n} token candidate`,
    lastErrors: (n) => `ultimi ${n} errori LS`, noErrors: 'nessun errore LS registrato',
    sqliteOk: (b) => b === 'node:sqlite' ? 'disponibile (node:sqlite)' : `disponibile (fallback: ${b})`,
    sqliteKo: 'INDISPONIBILE (mancano node:sqlite, sqlite3 CLI e python sqlite3) — "apri conversazione" e token sidecar degradati',
  },
  es: {
    env: 'Entorno', home: 'Home de Antigravity', hubs: 'Hubs del daemon', ls: 'Language server',
    store: 'Swarm store (en disco)', watcher: 'File watchers', ok: 'OK', ko: 'FALLO', none: 'ninguno encontrado',
    alive: 'activo', dead: 'inactivo', pingOk: 'accesible (GetStatus)',
    pingKo: (e) => `no accesible: ${e}`, tokens: (n) => `${n} token(s) candidato(s)`,
    lastErrors: (n) => `últimos ${n} errores LS`, noErrors: 'sin errores LS registrados',
    sqliteOk: (b) => b === 'node:sqlite' ? 'disponible (node:sqlite)' : `disponible (fallback: ${b})`,
    sqliteKo: 'NO DISPONIBLE (faltan node:sqlite, sqlite3 CLI y python sqlite3) — "abrir conversación" y tokens sidecar degradados',
  },
  fr: {
    env: 'Environnement', home: 'Home Antigravity', hubs: 'Hubs du daemon', ls: 'Language server',
    store: 'Swarm store (sur disque)', watcher: 'File watchers', ok: 'OK', ko: 'KO', none: 'aucun trouvé',
    alive: 'actif', dead: 'inactif', pingOk: 'joignable (GetStatus)',
    pingKo: (e) => `injoignable : ${e}`, tokens: (n) => `${n} token(s) candidat(s)`,
    lastErrors: (n) => `${n} dernières erreurs LS`, noErrors: 'aucune erreur LS enregistrée',
    sqliteOk: (b) => b === 'node:sqlite' ? 'disponible (node:sqlite)' : `disponible (fallback : ${b})`,
    sqliteKo: 'INDISPONIBLE (node:sqlite, sqlite3 CLI et python sqlite3 absents) — "ouvrir conversation" et tokens sidecar dégradés',
  },
  de: {
    env: 'Umgebung', home: 'Antigravity-Home', hubs: 'Daemon-Hubs', ls: 'Language Server',
    store: 'Swarm-Store (auf Festplatte)', watcher: 'File-Watcher', ok: 'OK', ko: 'FEHLER', none: 'keine gefunden',
    alive: 'aktiv', dead: 'nicht aktiv', pingOk: 'erreichbar (GetStatus)',
    pingKo: (e) => `nicht erreichbar: ${e}`, tokens: (n) => `${n} Token-Kandidat(en)`,
    lastErrors: (n) => `letzte ${n} LS-Fehler`, noErrors: 'keine LS-Fehler aufgezeichnet',
    sqliteOk: (b) => b === 'node:sqlite' ? 'verfügbar (node:sqlite)' : `verfügbar (Fallback: ${b})`,
    sqliteKo: 'NICHT VERFÜGBAR (weder node:sqlite, sqlite3 CLI noch python sqlite3) — „Gespräch öffnen“ und Sidecar-Tokens eingeschränkt',
  },
};

/** Report diagnostico completo nella Output Channel (comando "Swarm Monitor: Doctor"). */
export async function runDoctor(deps: DoctorDeps): Promise<void> {
  const lang = resolveLang(deps.locale);
  const d = D[lang];
  const L: string[] = [];
  const line = (s = '') => L.push(s);
  const sec = (title: string) => {
    line();
    line(`── ${title} ${'─'.repeat(Math.max(0, 46 - title.length))}`);
  };
  const kv = (k: string, v: string) => L.push(`  ${k.padEnd(24)} ${v}`);

  line('Swarm Monitor — Doctor report');
  line(`generated: ${new Date().toISOString()}`);

  // Ambiente
  sec(d.env);
  kv('platform', `${process.platform} (${process.arch})`);
  kv('node', process.version);
  kv('extension version', deps.extensionVersion);
  const sqliteStatus = getSqliteStatus();
  kv('sqlite', sqliteStatus.available ? d.sqliteOk(sqliteStatus.backend) : d.sqliteKo);

  // Home
  sec(d.home);
  kv('swarmMonitor.geminiHome', deps.geminiHomeOverride || '(auto)');
  kv('ANTIGRAVITY_HOME', process.env.ANTIGRAVITY_HOME || '(not set)');
  kv('GEMINI_HOME', process.env.GEMINI_HOME || '(not set)');
  const root = await geminiRoot();
  kv('resolved root', root || `MISSING (${d.ko})`);
  if (root) {
    const products = await listProductDirs();
    kv('products', products.map((p) => p.name).join(', ') || d.none);
    const brains = await brainDirs();
    kv('brain dirs', brains.length ? brains.map((b) => b.dir).join('\n                 ') : d.none);
  }

  // Hub
  sec(d.hubs);
  const hubs = await readHubs();
  if (!hubs.length) {
    line(`  ${d.none} — is Antigravity running?`);
  }
  for (const hub of hubs) {
    kv(hub.daemonFile, `${hub.alive ? d.alive : d.dead} (pid ${hub.pid || '?'})`);
    kv('  http/https port', `${hub.httpPort}/${hub.httpsPort}`);
    kv('  lsVersion', hub.lsVersion || '?');
    kv('  csrfToken', hub.csrfToken ? `${hub.csrfToken.slice(0, 8)}… (${hub.csrfToken.length} chars)` : d.ko);
  }

  // Language server
  sec(d.ls);
  if (hubs.length) {
    for (const hub of hubs.slice(0, 3)) {
      const label = `: ${hub.lsVersion || '?'} :${hub.httpsPort}`;
      try {
        await lsCall(hub, 'GetStatus', {}, 5000);
        const n = await lsTokenCount(hub);
        kv(`LS${label}`, `${d.ok} — ${d.pingOk} · ${d.tokens(n)}`);
      } catch (err: any) {
        kv(`LS${label}`, `${d.ko} — ${d.pingKo(String(err?.message || err))}`);
      }
    }
    const errs = lsErrors(10);
    line(`  ${d.lastErrors(errs.length)}:`);
    if (!errs.length) line(`    ${d.noErrors}`);
    for (const e of errs.reverse()) line(`    [${e.at}] ${e.method}: ${e.message}`);
  } else {
    line(`  ${d.none}`);
  }

  // IDE user data (sidecar tokens)
  const ideDirs = await ideUserDataDirs();
  if (ideDirs.length) {
    line();
    line(`  state.vscdb candidates: ${ideDirs.map((p) => `${p}\\globalStorage`).join(', ')}`);
  }

  // Swarm store
  sec(d.store);
  const dirs = deps.collector.lastSwarmDirs;
  if (!dirs.length) {
    line(`  ${d.none}`);
  }
  for (const sdir of dirs.slice(0, 15)) {
    const members = await readMembers(sdir);
    const nMembers = Object.keys(members.members || {}).length;
    kv(`${sdir.conversationId.slice(0, 8)}… [${sdir.product}]`, `${nMembers} members`);
    kv('  dir', sdir.swarmDir);
  }
  if (dirs.length > 15) line(`  … and ${dirs.length - 15} more`);

  // Watcher
  sec(d.watcher);
  if (deps.watcher) {
    const w = deps.watcher.stats();
    kv('active watchers', String(w.active));
    kv('last event', w.lastEventAt ? `${new Date(w.lastEventAt).toISOString()} (${w.lastEventLabel || ''})` : d.none);
    if (w.errors.length) {
      line('  watcher errors:');
      for (const e of w.errors.slice(-5)) line(`    ${e}`);
    } else {
      kv('errors', d.noErrors);
    }
  } else {
    line(`  ${d.none}`);
  }

  const text = L.join('\n');
  deps.output.append('\n' + text + '\n');
  deps.output.show(true);
  const ok = hubs.some((h) => h.alive) && !!root;
  vscode.window.showInformationMessage(
    `${vscode.l10n.t('Swarm Monitor: Doctor')} — ${ok ? '✓' : '⚠'} ${d.ls}: ${hubs.length ? d.ok : d.ko} · ${d.store}: ${dirs.length}`,
  );
}
