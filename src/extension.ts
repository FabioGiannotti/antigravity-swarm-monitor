import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { terminatedHistoryConversations } from './batchActions';
import { SwarmCollector } from './dataCollector';
import { runDoctor } from './doctor';
import { HubInfo, listProductDirs, setGeminiHome } from './discovery';
import { normalizeWorkspacePath, readGitFileAtRef, resolveBranchDiffPlan, resolveStepFilePath } from './gitDiff';
import { resolveLang, WEBVIEW_STRINGS } from './i18n';
import { cancelCascadeInvocation, deleteCascadeTrajectory } from './lsClient';
import { Snapshot, StepDetail, WebviewMessage } from './model';
import { defaultReportFilename, formatSwarmReportJson, formatSwarmReportMarkdown } from './report';
import { getSqliteStatus } from './sqliteBridge';
import {
  appendBoardMessage,
  BoardPostResult,
  deleteConversationFromDisk,
  findSwarmDirsForId,
  logsDir,
  markMemberKilledOnDisk,
  stepsDir,
  SwarmDirData,
  switchAntigravityActiveConversation,
} from './swarmStore';
import { SwarmWatcher, WatchTarget } from './watcher';

let panel: vscode.WebviewPanel | undefined;
let view: vscode.WebviewView | undefined;
let timer: NodeJS.Timeout | undefined;
let busy = false;
let pendingForce = false;
let lastSnapshot: Snapshot | undefined;
let lastSnapshotHash: string | undefined;
let stablePolls = 0;
const MAX_POLL_INTERVAL = 30_000;
const output = vscode.window.createOutputChannel('Swarm Monitor');

export function activate(context: vscode.ExtensionContext) {
  const collector = new SwarmCollector();

  // node:sqlite esiste solo sui runtime recenti (>= 22.5, senza flag da 23.4):
  // usa fallback CLI (sqlite3 / python sqlite3) se assente; avvisa solo se nessun backend è disponibile.
  const sqliteStatus = getSqliteStatus();
  if (!sqliteStatus.available) {
    output.appendLine('[warn] No SQLite backend available (node:sqlite, sqlite3 CLI, python sqlite3): "open conversation" and sidecar token fallback are degraded.');
    vscode.window.showWarningMessage(
      vscode.l10n.t('Swarm Monitor: no SQLite backend available (node:sqlite, sqlite3, or python); opening conversations and sidecar tokens are degraded.'),
    );
  } else if (sqliteStatus.backend !== 'node:sqlite') {
    output.appendLine(`[info] node:sqlite unavailable; using ${sqliteStatus.backend} fallback for SQLite access.`);
  }

  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider('swarm-git', {
      provideTextDocumentContent(uri) {
        const params = new URLSearchParams(uri.query);
        const repo = params.get('repo') || '';
        const ref = params.get('ref') || '';
        const rel = params.get('path') || uri.path.replace(/^\/+/, '');
        if (!repo || !ref || !rel) return '';
        return readGitFileAtRef(repo, ref, rel);
      },
    }),
  );

  const webviewUris = (webview: vscode.Webview) => {
    const root = vscode.Uri.joinPath(context.extensionUri, 'out', 'webview');
    return {
      script: webview.asWebviewUri(vscode.Uri.joinPath(root, 'main.js')),
      style: webview.asWebviewUri(vscode.Uri.joinPath(root, 'styles.css')),
    };
  };

  const readConfig = () => {
    const cfg = vscode.workspace.getConfiguration('swarmMonitor');
    const language = String(cfg.get('language') || 'auto');
    const locale = language === 'auto' ? vscode.env.language : language;
    const pollInterval = Math.max(1500, Number(cfg.get('pollInterval')) || 3000);
    const showIdleSwarms = cfg.get<boolean>('showIdleSwarms', true);
    const maxHistoryItems = Math.max(10, Number(cfg.get('maxHistoryItems')) || 200);
    const notifyOn = (cfg.get<string[]>('notifyOn') ?? []).filter(Boolean);
    const geminiHome = cfg.get<string>('geminiHome') || '';
    const openConversationCommands = (cfg.get<string[]>('openConversationCommands') ?? []).filter(Boolean);
    return {
      language,
      pollInterval,
      showIdleSwarms,
      maxHistoryItems,
      notifyOn,
      geminiHome,
      openConversationCommands,
      locale,
    };
  };

  const html = (webview: vscode.Webview, kind: 'sidebar' | 'panel') => {
    const { script, style } = webviewUris(webview);
    const nonce = randomNonce();
    const lang = resolveLang(readConfig().locale);
    const s = WEBVIEW_STRINGS[lang];
    return `<!DOCTYPE html>
<html lang="${lang}">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data:; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; font-src ${webview.cspSource};" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link href="${style}" rel="stylesheet" />
  <title>Swarm Monitor</title>
</head>
<body data-kind="${kind}">
  <div id="app">
    <header class="app-header">
      <div class="brand"><span class="dot"></span><h1>Swarm Monitor</h1></div>
      <div class="header-actions">
        <span id="ls-badge" class="badge badge-muted">${s.connecting}</span>
        <button id="btn-refresh" class="icon-btn" title="${s.refreshTitle}" aria-label="${s.refreshTitle}">⟳</button>
        <button id="btn-panel" class="icon-btn" title="${s.openPanelTitle}" aria-label="${s.openPanelTitle}">⤢</button>
      </div>
    </header>
    <main id="main">
      <div class="loading">${s.loading}</div>
    </main>
  </div>
  <script nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
  };

  const snapshotHash = (snapshot: Snapshot): string => {
    let hash = 5381;
    const { generatedAt: _, ...rest } = snapshot;
    const data = JSON.stringify(rest);
    for (let i = 0; i < data.length; i++) {
      hash = ((hash << 5) + hash + data.charCodeAt(i)) | 0;
    }
    return String(hash);
  };

  // Notifica una transizione di stato dello swarm (solo se lo stato nuovo è in `notifyOn`).
  const lastSwarmStatus = new Map<string, string>();
  const notifyOnStatusChange = (snapshot: Snapshot, notifyOn: string[]) => {
    if (!notifyOn.length) return;
    const wanted = new Set(notifyOn);
    const seen = new Set<string>();
    for (const s of snapshot.swarms) {
      seen.add(s.id);
      const prev = lastSwarmStatus.get(s.id);
      lastSwarmStatus.set(s.id, s.status);
      if (prev === undefined || prev === s.status || !wanted.has(s.status)) continue;
      const openLabel = vscode.l10n.t('Open dashboard');
      void vscode.window
        .showInformationMessage(vscode.l10n.t('Swarm "{0}": {1}', s.title, s.status), openLabel)
        .then((choice) => {
          if (choice === openLabel) void vscode.commands.executeCommand('swarmMonitor.openPanel');
        });
    }
    for (const id of [...lastSwarmStatus.keys()]) {
      if (!seen.has(id)) lastSwarmStatus.delete(id);
    }
  };

  // Notifica le allerte proattive appena compaiono (loop comandi, deadlock).
  const lastAlertIds = new Map<string, Set<string>>();
  const notifyOnNewAlerts = (snapshot: Snapshot) => {
    const seen = new Set<string>();
    for (const s of snapshot.swarms) {
      seen.add(s.id);
      const ids = new Set(s.alerts.map((a) => a.id));
      const prev = lastAlertIds.get(s.id);
      lastAlertIds.set(s.id, ids);
      if (!prev) continue; // prima osservazione: solo registrazione
      for (const a of s.alerts) {
        if (prev.has(a.id)) continue;
        const openLabel = vscode.l10n.t('Open dashboard');
        void vscode.window
          .showWarningMessage(`${a.title}${a.detail ? ` — ${a.detail}` : ''}`, openLabel)
          .then((choice) => {
            if (choice === openLabel) void vscode.commands.executeCommand('swarmMonitor.openPanel');
          });
      }
    }
    for (const id of [...lastAlertIds.keys()]) {
      if (!seen.has(id)) lastAlertIds.delete(id);
    }
  };

  const render = async (force = false): Promise<boolean> => {
    const targets = [panel?.webview, view?.webview].filter(Boolean) as vscode.Webview[];
    if (!targets.length) return false;
    if (busy) {
      pendingForce = pendingForce || force;
      return false;
    }
    busy = true;
    try {
      const opts = readConfig();
      const snapshot = await collector.snapshot({
        showIdleSwarms: opts.showIdleSwarms,
        maxHistoryItems: opts.maxHistoryItems,
        locale: opts.locale,
        settings: {
          language: opts.language,
          pollInterval: opts.pollInterval,
          showIdleSwarms: opts.showIdleSwarms,
          maxHistoryItems: opts.maxHistoryItems,
          notifyOn: opts.notifyOn,
          geminiHome: opts.geminiHome,
          openConversationCommands: opts.openConversationCommands,
        },
      });
      lastSnapshot = snapshot;
      notifyOnStatusChange(snapshot, opts.notifyOn);
      notifyOnNewAlerts(snapshot);
      void syncWatcher();
      const hash = snapshotHash(snapshot);
      const changed = hash !== lastSnapshotHash;
      lastSnapshotHash = hash;
      if (changed) {
        for (const t of targets) t.postMessage({ type: 'snapshot', snapshot });
      }
      updateBadge(snapshot);
      return changed;
    } catch (err: any) {
      output.appendLine(`[snapshot] error: ${err?.stack || err}`);
      for (const t of targets) {
        if (lastSnapshot) t.postMessage({ type: 'snapshot', snapshot: lastSnapshot });
        t.postMessage({ type: 'error', message: String(err?.message || err) });
      }
      return false;
    } finally {
      busy = false;
      if (pendingForce) {
        pendingForce = false;
        void render(true);
      }
    }
  };

  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  statusBar.command = 'swarmMonitor.openPanel';
  statusBar.show();
  context.subscriptions.push(statusBar, output);

  const updateBadge = (snapshot: Snapshot) => {
    const active = snapshot.swarms.filter((s) => s.status === 'active');
    const working = snapshot.swarms.reduce((acc, s) => acc + s.members.filter((m) => m.state === 'working').length, 0);
    const icon = snapshot.ls.connected ? '$(pulse)' : '$(debug-disconnect)';
    statusBar.text = vscode.l10n.t('{0} {1} swarm · {2} active', icon, active.length, working);
    const lsState = snapshot.ls.connected ? vscode.l10n.t('connected') : vscode.l10n.t('disconnected');
    statusBar.tooltip = vscode.l10n.t(
      'Swarm Monitor\n{0} tracked swarms\nLanguage server: {1}\nClick to open dashboard',
      snapshot.swarms.length,
      lsState,
    );
    statusBar.backgroundColor = !snapshot.ls.connected ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
  };

  // Watcher push: scende a zero la latenza percepita su scritte in board/members/steps.
  // Il polling resta heartbeat + sync con il language server.
  const watcher = new SwarmWatcher(() => {
    stablePolls = 0;
    void render(true);
  });
  context.subscriptions.push({ dispose: () => watcher.dispose() });

  const syncWatcher = async () => {
    try {
      const targets: WatchTarget[] = [];
      const swarmMap = new Map<string, SwarmDirData>();
      for (const d of collector.lastSwarmDirs) {
        swarmMap.set(d.conversationId, d);
        const short = d.conversationId.slice(0, 8);
        targets.push({ dir: d.swarmDir, label: `swarm:${short}` });
        const sDir = stepsDir(d.brainDir, d.conversationId);
        if (fs.existsSync(sDir)) targets.push({ dir: sDir, label: `steps:${short}` });
        const lDir = logsDir(d.brainDir, d.conversationId);
        if (fs.existsSync(lDir)) targets.push({ dir: lDir, label: `logs:${short}` });
      }
      if (lastSnapshot) {
        for (const s of lastSnapshot.swarms) {
          const d = swarmMap.get(s.id);
          if (!d) continue;
          for (const m of s.members) {
            if (m.conversationId && m.conversationId !== s.id) {
              const shortW = m.conversationId.slice(0, 8);
              const workerSteps = stepsDir(d.brainDir, m.conversationId);
              if (fs.existsSync(workerSteps)) {
                targets.push({ dir: workerSteps, label: `steps:${m.name}:${shortW}` });
              }
              const workerLogs = logsDir(d.brainDir, m.conversationId);
              if (fs.existsSync(workerLogs)) {
                targets.push({ dir: workerLogs, label: `logs:${m.name}:${shortW}` });
              }
            }
          }
        }
      }
      for (const p of await listProductDirs()) {
        const daemon = path.join(p.dir, 'daemon');
        try {
          if ((await fs.promises.stat(daemon)).isDirectory()) targets.push({ dir: daemon, label: `daemon:${p.name}` });
        } catch {
          /* daemon dir non ancora creata */
        }
      }
      watcher.sync(targets);
    } catch (err: any) {
      output.appendLine(`[watcher] sync error: ${err?.message || err}`);
    }
  };

  // Polling adattivo: con snapshot invariati l'intervallo raddoppia (fino a 30s);
  // al primo cambiamento torna all'intervallo base delle impostazioni.
  const startPolling = () => {
    stopPolling();
    const tick = () => {
      timer = undefined;
      const visible = !!(panel && panel.visible) || !!(view && view.visible);
      if (visible) {
        void render().then((changed) => {
          stablePolls = changed ? 0 : stablePolls + 1;
        });
      }
      const { pollInterval } = readConfig();
      const interval = Math.min(pollInterval * 2 ** Math.min(stablePolls, 10), MAX_POLL_INTERVAL);
      timer = setTimeout(tick, interval);
    };
    timer = setTimeout(tick, readConfig().pollInterval);
  };

  const stopPolling = () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
  };

  const sendToast = (level: 'info' | 'warn' | 'error', message: string) => {
    for (const t of [panel?.webview, view?.webview].filter(Boolean) as vscode.Webview[]) {
      t.postMessage({ type: 'toast', level, message });
    }
  };

  /** Posta un messaggio sulla board dello swarm (append atomico, seq coerente). */
  const boardPost = async (swarmId: string, text: string): Promise<BoardPostResult> => {
    const dirs = await findSwarmDirsForId(swarmId);
    if (!dirs.length) return { ok: false, error: 'swarm directory not found' };
    let last: BoardPostResult = { ok: false, error: 'no swarm directory' };
    for (const d of dirs) last = await appendBoardMessage(d, { agent: 'user', text, kind: 'user' });
    if (last.ok) {
      collector.clearCaches();
      void render(true);
    } else {
      output.appendLine(`[postToBoard] ${swarmId}: ${last.error}`);
    }
    return last;
  };

  const purgeConversations = async (uniqueIds: string[], logTag: string): Promise<void> => {
    const hub = await collector.ensureHub();
    for (const id of uniqueIds) {
      if (hub) {
        try {
          await cancelCascadeInvocation(hub as HubInfo, id);
        } catch {
          /* ignore if already stopped */
        }
        await deleteCascadeTrajectory(hub as HubInfo, id);
      }
      const res = await deleteConversationFromDisk(id);
      if (res.errors.length) {
        output.appendLine(`[${logTag}] ${id}: ${res.errors.join('; ')}`);
      }
    }
  };

  const stopConversations = async (swarmId: string, ids: string[], names?: string[]): Promise<void> => {
    if (swarmId) {
      for (const sdir of await findSwarmDirsForId(swarmId)) {
        for (let i = 0; i < ids.length; i++) {
          await markMemberKilledOnDisk(sdir, ids[i], names?.[i]);
        }
      }
    }
    const hub = await collector.ensureHub();
    for (const id of ids) {
      if (hub) {
        try {
          await cancelCascadeInvocation(hub as HubInfo, id);
        } catch (err: any) {
          output.appendLine(`[cancel LS] ${id}: ${err?.message || err}`);
        }
      }
    }
  };

  const handleMessage = async (msg: WebviewMessage) => {
    try {
      switch (msg.type) {
        case 'ready':
        case 'refresh':
          await render(true);
          break;
        case 'openPanel':
          await vscode.commands.executeCommand('swarmMonitor.openPanel');
          break;
        case 'openConversation': {
          // 1. Update Antigravity local state to focus target conversation
          await switchAntigravityActiveConversation(msg.conversationId);

          // 2. Open/focus native Antigravity Agent view without custom URL handler prompt
          const cmd = await openNativeAgentView(msg.conversationId);
          const short = msg.conversationId.slice(0, 8);
          if (cmd) {
            output.appendLine(`[openConversation] conversation ${short} -> command: ${cmd}`);
            vscode.window.showInformationMessage(vscode.l10n.t('Conversation {0} opened in Antigravity Agent.', short));
          } else {
            output.appendLine(`[openConversation] no native Antigravity command found for ${short}`);
            vscode.window.showInformationMessage(
              vscode.l10n.t('No native Agent view command found: conversation {0} set as active in local state.', short),
            );
          }
          break;
        }
        case 'openWorkspace': {
          if (msg.path) {
            const p = msg.path.replace(/^file:\/\/\/?/i, '');
            await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(p), { forceNewWindow: true });
          }
          break;
        }
        case 'cancelAgent':
        case 'cancelSwarm': {
          const ids = (msg.type === 'cancelAgent' ? [msg.conversationId] : msg.conversationIds).filter(Boolean);
          if (!ids.length) return;
          const stopLabel = vscode.l10n.t('Stop');
          const confirm = await vscode.window.showWarningMessage(
            ids.length === 1
              ? vscode.l10n.t('Stop execution of 1 agent?')
              : vscode.l10n.t('Stop execution of {0} agents?', ids.length),
            { modal: true },
            stopLabel,
          );
          if (confirm !== stopLabel) return;

          await stopConversations(msg.swarmId, ids, msg.type === 'cancelAgent' && msg.agentName ? [msg.agentName] : undefined);

          collector.clearCaches();
          vscode.window.showInformationMessage(
            ids.length === 1 ? vscode.l10n.t('Agent stopped successfully.') : vscode.l10n.t('Agents stopped successfully.'),
          );
          await render(true);
          break;
        }
        case 'stopActiveWorkers': {
          const ids = msg.conversationIds.filter(Boolean);
          if (!ids.length) return;
          const stopLabel = vscode.l10n.t('Stop workers');
          const confirm = await vscode.window.showWarningMessage(
            vscode.l10n.t('Stop {0} active worker(s) in this swarm? The coordinator will stay active.', ids.length),
            { modal: true },
            stopLabel,
          );
          if (confirm !== stopLabel) return;

          await stopConversations(msg.swarmId, ids, msg.agentNames);
          collector.clearCaches();
          vscode.window.showInformationMessage(vscode.l10n.t('{0} active worker(s) stopped.', ids.length));
          await render(true);
          break;
        }
        case 'cancelAllGlobal': {
          const snapshot = lastSnapshot || (await collector.snapshot(readConfig()));
          const allMemberIds: Array<{ id: string; name: string; swarmId: string }> = [];
          for (const s of snapshot.swarms) {
            for (const m of s.members) {
              if (m.conversationId && m.state !== 'killed' && m.state !== 'stopped' && m.state !== 'done') {
                allMemberIds.push({ id: m.conversationId, name: m.name, swarmId: s.id });
              }
            }
          }

          if (allMemberIds.length === 0) {
            vscode.window.showInformationMessage(vscode.l10n.t('No active agents found to stop.'));
            return;
          }

          const stopAllLabel = vscode.l10n.t('STOP ALL');
          const confirm = await vscode.window.showWarningMessage(
            vscode.l10n.t(
              'Immediately STOP ALL active agents ({0} agents across {1} swarms)?',
              allMemberIds.length,
              snapshot.swarms.length,
            ),
            { modal: true },
            stopAllLabel,
          );
          if (confirm !== stopAllLabel) return;

          for (const item of allMemberIds) {
            for (const sdir of await findSwarmDirsForId(item.swarmId)) {
              await markMemberKilledOnDisk(sdir, item.id, item.name);
            }
          }

          const hub = await collector.ensureHub();
          for (const item of allMemberIds) {
            if (hub) {
              try {
                await cancelCascadeInvocation(hub as HubInfo, item.id);
              } catch (err: any) {
                output.appendLine(`[cancel global] ${item.id}: ${err?.message || err}`);
              }
            }
          }

          collector.clearCaches();
          vscode.window.showInformationMessage(vscode.l10n.t('All active agents ({0}) have been stopped.', allMemberIds.length));
          await render(true);
          break;
        }
        case 'deleteConversation': {
          if (!msg.conversationId) return;
          const deleteLabel = vscode.l10n.t('Delete');
          const label = msg.title || msg.conversationId.slice(0, 8);
          const confirm = await vscode.window.showWarningMessage(
            vscode.l10n.t('Permanently delete "{0}" from disk and database? This action is irreversible.', label),
            { modal: true },
            deleteLabel,
          );
          if (confirm !== deleteLabel) return;

          const hub = await collector.ensureHub();
          if (hub) {
            try {
              await cancelCascadeInvocation(hub as HubInfo, msg.conversationId);
            } catch {
              /* ignore if already stopped */
            }
            await deleteCascadeTrajectory(hub as HubInfo, msg.conversationId);
          }

          const res = await deleteConversationFromDisk(msg.conversationId);
          if (res.errors.length) {
            output.appendLine(`[deleteConversation] ${msg.conversationId}: ${res.errors.join('; ')}`);
          }
          collector.clearCaches();
          vscode.window.showInformationMessage(vscode.l10n.t('"{0}" deleted successfully.', label));
          await render(true);
          break;
        }
        case 'deleteSwarm': {
          if (!msg.swarmId) return;
          const deleteSwarmLabel = vscode.l10n.t('Delete Swarm');
          const label = msg.title || msg.swarmId.slice(0, 8);
          const snapshot = lastSnapshot || (await collector.snapshot(readConfig()));
          const targetSwarm = snapshot.swarms.find((s) => s.id === msg.swarmId);
          const ids = new Set<string>([msg.swarmId]);
          if (targetSwarm) {
            for (const m of targetSwarm.members) {
              if (m.conversationId) ids.add(m.conversationId);
            }
          }

          const confirm = await vscode.window.showWarningMessage(
            vscode.l10n.t(
              'Permanently delete swarm "{0}" and its {1} conversation(s) from disk and database? This action is irreversible.',
              label,
              ids.size,
            ),
            { modal: true },
            deleteSwarmLabel,
          );
          if (confirm !== deleteSwarmLabel) return;

          const hub = await collector.ensureHub();
          for (const id of ids) {
            if (hub) {
              try {
                await cancelCascadeInvocation(hub as HubInfo, id);
              } catch {
                /* ignore if already stopped */
              }
              await deleteCascadeTrajectory(hub as HubInfo, id);
            }
            const res = await deleteConversationFromDisk(id);
            if (res.errors.length) {
              output.appendLine(`[deleteSwarm] ${id}: ${res.errors.join('; ')}`);
            }
          }

          collector.clearCaches();
          vscode.window.showInformationMessage(vscode.l10n.t('Swarm "{0}" deleted successfully.', label));
          await render(true);
          break;
        }
        case 'deleteAllHistory': {
          const snapshot = lastSnapshot || (await collector.snapshot(readConfig()));
          // Scope: only swarm conversations (coordinators + workers), never plain IDE chats.
          const swarmHistory = snapshot.history.filter((h) => h.swarmId);
          const totalItems = swarmHistory.length;
          if (totalItems === 0) {
            vscode.window.showInformationMessage(vscode.l10n.t('No swarm items found in history.'));
            return;
          }

          const clearAllLabel = vscode.l10n.t('DELETE ALL SWARM HISTORY');
          const confirm = await vscode.window.showWarningMessage(
            vscode.l10n.t(
              'Are you sure you want to PERMANENTLY DELETE all swarm history ({0} swarm conversations, coordinators and workers) from disk and database? Regular conversations are NOT touched. This action is irreversible.',
              totalItems,
            ),
            { modal: true },
            clearAllLabel,
          );
          if (confirm !== clearAllLabel) return;

          const hub = await collector.ensureHub();
          const uniqueIds = Array.from(new Set(swarmHistory.map((h) => h.conversationId)));

          if (hub) {
            for (const id of uniqueIds) {
              await deleteCascadeTrajectory(hub as HubInfo, id);
            }
          }

          for (const id of uniqueIds) {
            await deleteConversationFromDisk(id);
          }

          collector.clearCaches();
          vscode.window.showInformationMessage(vscode.l10n.t('All swarm history ({0} items) deleted successfully.', uniqueIds.length));
          await render(true);
          break;
        }
        case 'copy':
          await vscode.env.clipboard.writeText(msg.text);
          break;
        case 'loadSteps': {
          const steps = await collector.memberSteps(msg.swarmId, msg.conversationId, { limit: 40, locale: readConfig().locale });
          const targets = [panel?.webview, view?.webview].filter(Boolean) as vscode.Webview[];
          for (const t of targets) {
            t.postMessage({
              type: 'steps',
              swarmId: msg.swarmId,
              member: msg.member,
              conversationId: msg.conversationId,
              steps,
              fetchedAt: new Date().toISOString(),
            });
          }
          break;
        }
        case 'postToBoard': {
          if (!msg.text.trim()) return;
          const res = await boardPost(msg.swarmId, msg.text.trim());
          const toastMsg = res.ok
            ? vscode.l10n.t('Posted to board (#{0}).', res.seq ?? '?')
            : vscode.l10n.t('Failed to post to board: {0}', res.error || 'unknown error');
          sendToast(res.ok ? 'info' : 'error', toastMsg);
          break;
        }
        case 'nudgeAgent': {
          const text = vscode.l10n.t(
            '@{0} ping from the user (Swarm Monitor): please provide a status update or the next step.',
            msg.agentName,
          );
          const res = await boardPost(msg.swarmId, text);
          const toastMsg = res.ok
            ? vscode.l10n.t('Nudge sent to {0}.', msg.agentName)
            : vscode.l10n.t('Failed to nudge {0}: {1}', msg.agentName, res.error || 'unknown error');
          sendToast(res.ok ? 'info' : 'error', toastMsg);
          break;
        }
        case 'cleanupTerminatedWorkers': {
          const uniqueIds = Array.from(new Set(msg.conversationIds.filter(Boolean)));
          if (!uniqueIds.length) return;
          const cleanLabel = vscode.l10n.t('Clean up');
          const confirm = await vscode.window.showWarningMessage(
            vscode.l10n.t(
              'Permanently delete {0} terminated worker conversation(s) from disk and database? This action is irreversible.',
              uniqueIds.length,
            ),
            { modal: true },
            cleanLabel,
          );
          if (confirm !== cleanLabel) return;

          await purgeConversations(uniqueIds, 'cleanupTerminatedWorkers');
          collector.clearCaches();
          vscode.window.showInformationMessage(
            vscode.l10n.t('Cleaned up {0} terminated worker conversation(s).', uniqueIds.length),
          );
          await render(true);
          break;
        }
        case 'cleanupTerminatedGlobal': {
          const snapshot = lastSnapshot || (await collector.snapshot(readConfig()));
          const terminated = terminatedHistoryConversations(snapshot.history);
          const uniqueIds = Array.from(new Set(terminated.map((h) => h.conversationId).filter(Boolean)));
          if (!uniqueIds.length) {
            vscode.window.showInformationMessage(vscode.l10n.t('No terminated swarm conversations found to clean up.'));
            return;
          }
          const cleanLabel = vscode.l10n.t('Clean up terminated');
          const confirm = await vscode.window.showWarningMessage(
            vscode.l10n.t(
              'Permanently delete {0} terminated swarm conversation(s) from disk and database? Active conversations are NOT touched.',
              uniqueIds.length,
            ),
            { modal: true },
            cleanLabel,
          );
          if (confirm !== cleanLabel) return;

          await purgeConversations(uniqueIds, 'cleanupTerminatedGlobal');
          collector.clearCaches();
          vscode.window.showInformationMessage(
            vscode.l10n.t('Cleaned up {0} terminated swarm conversation(s).', uniqueIds.length),
          );
          await render(true);
          break;
        }
        case 'exportReport':
          await exportSwarmReport(msg.swarmId);
          break;
        case 'viewWorkerDiff': {
          const repoDir = normalizeWorkspacePath(msg.workspace) || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || '';
          if (!repoDir) {
            sendToast('warn', vscode.l10n.t('No workspace directory found for {0}.', msg.agentName));
            return;
          }
          try {
            const plan = await resolveBranchDiffPlan(repoDir, {
              workerBranch: msg.branch,
              baseBranch: msg.baseBranch,
            });
            if (!plan.files.length) {
              vscode.window.showInformationMessage(
                vscode.l10n.t('No Git differences found between {0} and {1}.', plan.baseLabel, plan.workerLabel),
              );
              return;
            }
            const openFileDiff = async (f: (typeof plan.files)[number]) => {
              const posix = f.path.replace(/\\/g, '/');
              const leftUri = vscode.Uri.from({
                scheme: 'swarm-git',
                path: `/${posix}`,
                query: new URLSearchParams({
                  repo: plan.repoRoot,
                  ref: plan.basePoint,
                  path: f.oldPath || f.path,
                }).toString(),
              });
              const diskPath = path.join(plan.repoRoot, f.path);
              const rightUri =
                plan.compareWorkingTree && f.status !== 'D' && fs.existsSync(diskPath)
                  ? vscode.Uri.file(diskPath)
                  : vscode.Uri.from({
                      scheme: 'swarm-git',
                      path: `/${posix}`,
                      query: new URLSearchParams({
                        repo: plan.repoRoot,
                        ref: plan.workerRef,
                        path: f.path,
                      }).toString(),
                    });
              const title = `${f.path} (${plan.baseLabel} ↔ ${plan.workerLabel})`;
              await vscode.commands.executeCommand('vscode.diff', leftUri, rightUri, title);
            };

            if (plan.files.length === 1) {
              await openFileDiff(plan.files[0]);
              return;
            }
            const openAllItem = {
              label: vscode.l10n.t('$(diff) Open all ({0} files)', plan.files.length),
              description: `${plan.baseLabel} ↔ ${plan.workerLabel}`,
              file: null as (typeof plan.files)[number] | null,
            };
            const pick = await vscode.window.showQuickPick(
              [
                openAllItem,
                ...plan.files.map((f) => ({
                  label: `[${f.status}] ${f.path}`,
                  description: f.oldPath ? `from ${f.oldPath}` : `${plan.baseLabel} ↔ ${plan.workerLabel}`,
                  file: f,
                })),
              ],
              { placeHolder: vscode.l10n.t('{0}: select file diff to open ({1} ↔ {2})', msg.agentName, plan.baseLabel, plan.workerLabel) },
            );
            if (!pick) return;
            if (!pick.file) {
              for (const f of plan.files.slice(0, 15)) {
                await openFileDiff(f);
              }
            } else {
              await openFileDiff(pick.file);
            }
          } catch (err: any) {
            sendToast('error', vscode.l10n.t('Git diff failed: {0}', err?.message || String(err)));
          }
          break;
        }
        case 'openFile': {
          const fallbackRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
          const resolved = resolveStepFilePath(msg.path, msg.workspace, fallbackRoot);
          if (!resolved || !fs.existsSync(resolved)) {
            sendToast('warn', vscode.l10n.t('File not found: {0}', msg.path));
            return;
          }
          const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(resolved));
          const line = msg.line && msg.line > 0 ? msg.line - 1 : 0;
          await vscode.window.showTextDocument(doc, msg.line && msg.line > 0 ? { selection: new vscode.Range(line, 0, line, 0) } : undefined);
          break;
        }
        case 'updateConfig': {
          const allowed = new Set([
            'language',
            'pollInterval',
            'showIdleSwarms',
            'maxHistoryItems',
            'notifyOn',
            'geminiHome',
            'openConversationCommands',
          ]);
          if (!allowed.has(msg.key)) return;
          const cfg = vscode.workspace.getConfiguration('swarmMonitor');
          await cfg.update(msg.key, msg.value, vscode.ConfigurationTarget.Global);
          if (msg.key === 'geminiHome') {
            applyGeminiHome();
            collector.clearCaches();
          } else if (msg.key === 'language') {
            collector.clearCaches();
          }
          sendToast('info', vscode.l10n.t('Setting "{0}" updated.', msg.key));
          await render(true);
          break;
        }
        case 'runDoctor': {
          const cfg = vscode.workspace.getConfiguration('swarmMonitor');
          await runDoctor({
            output,
            locale: readConfig().locale,
            collector,
            watcher,
            extensionVersion: (context.extension?.packageJSON?.version as string) || 'dev',
            geminiHomeOverride: cfg.get<string>('geminiHome') || null,
          });
          break;
        }
        default:
          break;
      }
    } catch (err: any) {
      output.appendLine(`[message] ${msg.type}: ${err?.stack || err}`);
    }
  };

  const wireWebview = (webview: vscode.Webview): vscode.Disposable => {
    return webview.onDidReceiveMessage(handleMessage);
  };

  // Sidebar view
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      'swarmMonitor.dashboard',
      {
        resolveWebviewView(webviewView) {
          view = webviewView;
          webviewView.webview.options = {
            enableScripts: true,
            localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'out', 'webview')],
          };
          webviewView.webview.html = html(webviewView.webview, 'sidebar');
          const msgSub = wireWebview(webviewView.webview);
          const visSub = webviewView.onDidChangeVisibility(() => {
            if (webviewView.visible) void render(true);
          });
          webviewView.onDidDispose(() => {
            msgSub.dispose();
            visSub.dispose();
            if (view === webviewView) view = undefined;
          });
          void render(true);
        },
      },
      { webviewOptions: { retainContextWhenHidden: true } },
    ),
  );

  // Editor panel
  context.subscriptions.push(
    vscode.commands.registerCommand('swarmMonitor.openPanel', () => {
      if (panel) {
        panel.reveal(vscode.ViewColumn.Active);
        void render(true);
        return;
      }
      panel = vscode.window.createWebviewPanel('swarmMonitor.panel', 'Swarm Monitor', vscode.ViewColumn.Active, {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'out', 'webview')],
      });
      panel.webview.html = html(panel.webview, 'panel');
      const msgSub = wireWebview(panel.webview);
      const visSub = panel.onDidChangeViewState(() => {
        if (panel?.visible) void render(true);
      });
      panel.onDidDispose(() => {
        msgSub.dispose();
        visSub.dispose();
        panel = undefined;
      });
      void render(true);
    }),
    vscode.commands.registerCommand('swarmMonitor.refresh', () => render(true)),
    vscode.commands.registerCommand('swarmMonitor.doctor', () => {
      const cfg = vscode.workspace.getConfiguration('swarmMonitor');
      void runDoctor({
        output,
        locale: readConfig().locale,
        collector,
        watcher,
        extensionVersion: (context.extension?.packageJSON?.version as string) || 'dev',
        geminiHomeOverride: cfg.get<string>('geminiHome') || null,
      });
    }),
    vscode.commands.registerCommand('swarmMonitor.openBoard', async () => {
      const snapshot = lastSnapshot || (await collector.snapshot(readConfig()));
      if (!snapshot.swarms.length) {
        vscode.window.showInformationMessage(vscode.l10n.t('No swarms found.'));
        return;
      }
      const pick = await vscode.window.showQuickPick(
        snapshot.swarms.map((s) => ({
          label: s.title,
          description: vscode.l10n.t('{0} agents · head #{1}', s.members.length, s.head),
          swarm: s,
        })),
        { placeHolder: vscode.l10n.t('Select a swarm') },
      );
      if (!pick) return;
      await vscode.env.clipboard.writeText(pick.swarm.openBoardUri || '');
      vscode.window.showInformationMessage(
        vscode.l10n.t('Board link copied: paste it in Antigravity chat (Open the Swarm UI).'),
      );
    }),
    vscode.commands.registerCommand('swarmMonitor.exportReport', () => exportSwarmReport()),
  );

  async function exportSwarmReport(targetSwarmId?: string): Promise<void> {
    const snapshot = lastSnapshot || (await collector.snapshot(readConfig()));
    if (!snapshot.swarms.length) {
      vscode.window.showInformationMessage(vscode.l10n.t('No swarms found.'));
      return;
    }
    let swarm = targetSwarmId ? snapshot.swarms.find((s) => s.id === targetSwarmId) : undefined;
    if (!swarm) {
      if (snapshot.swarms.length === 1) {
        swarm = snapshot.swarms[0];
      } else {
        const pick = await vscode.window.showQuickPick(
          snapshot.swarms.map((s) => ({
            label: s.title,
            description: vscode.l10n.t('{0} · {1} agents · {2}%', s.status, s.members.length, s.progress.percent),
            swarm: s,
          })),
          { placeHolder: vscode.l10n.t('Select a swarm to export') },
        );
        if (!pick) return;
        swarm = pick.swarm;
      }
    }

    const fmtPick = await vscode.window.showQuickPick(
      [
        { label: 'Markdown (.md)', ext: 'md' as const, description: vscode.l10n.t('Readable post-mortem summary') },
        { label: 'JSON (.json)', ext: 'json' as const, description: vscode.l10n.t('Full structured snapshot & steps') },
      ],
      { placeHolder: vscode.l10n.t('Select report format') },
    );
    if (!fmtPick) return;

    const baseDir = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || os.homedir();
    const defaultUri = vscode.Uri.file(path.join(baseDir, defaultReportFilename(swarm, fmtPick.ext)));
    const saveUri = await vscode.window.showSaveDialog({
      defaultUri,
      filters: fmtPick.ext === 'md' ? { Markdown: ['md'] } : { JSON: ['json'] },
      saveLabel: vscode.l10n.t('Export Report'),
    });
    if (!saveUri) return;

    const memberSteps: Record<string, StepDetail[]> = {};
    const membersWithConv = swarm.members.filter((m) => m.conversationId);
    const stepResults = await Promise.allSettled(
      membersWithConv.map(async (m) => {
        const steps = await collector.memberSteps(swarm!.id, m.conversationId!, {
          limit: 40,
          locale: readConfig().locale,
        });
        return { name: m.name, steps };
      }),
    );
    for (const r of stepResults) {
      if (r.status === 'fulfilled' && r.value.steps.length) {
        memberSteps[r.value.name] = r.value.steps;
      }
    }

    const opts = { generatedAt: snapshot.generatedAt, ls: snapshot.ls, memberSteps };
    const content = fmtPick.ext === 'md' ? formatSwarmReportMarkdown(swarm, opts) : formatSwarmReportJson(swarm, opts);
    await fs.promises.writeFile(saveUri.fsPath, content, 'utf8');

    const openLabel = vscode.l10n.t('Open');
    const chosen = await vscode.window.showInformationMessage(
      vscode.l10n.t('Swarm report exported to {0}', path.basename(saveUri.fsPath)),
      openLabel,
    );
    if (chosen === openLabel) {
      await vscode.window.showTextDocument(saveUri);
    }
  }

  const applyGeminiHome = () => {
    setGeminiHome(vscode.workspace.getConfiguration('swarmMonitor').get<string>('geminiHome') || null);
  };
  applyGeminiHome();

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('swarmMonitor.pollInterval')) startPolling();
      if (e.affectsConfiguration('swarmMonitor.geminiHome')) {
        applyGeminiHome();
        collector.clearCaches();
        void render(true);
      }
      if (e.affectsConfiguration('swarmMonitor.language')) {
        collector.clearCaches();
        void render(true);
      }
      if (
        e.affectsConfiguration('swarmMonitor.showIdleSwarms') ||
        e.affectsConfiguration('swarmMonitor.maxHistoryItems') ||
        e.affectsConfiguration('swarmMonitor.notifyOn') ||
        e.affectsConfiguration('swarmMonitor.openConversationCommands')
      ) {
        void render(true);
      }
    }),
  );

  startPolling();
  void render(true);
  output.appendLine('Swarm Monitor active.');
}

export function deactivate() {
  if (timer) clearTimeout(timer);
}

function randomNonce(): string {
  return crypto.randomBytes(16).toString('hex');
}

const AGENT_OPEN_VERB = /^(open|focus|show|reveal|view|toggle)/i;
const AGENT_BAD_HINTS = /settings|config|install|update|upgrade|delete|remove|reset|clear|sign|login|logout|account|quota|feedback|about|diagnostic/i;

/** Numero massimo di candidati auto-ritrovati da provare (limita l'esecuzione "a tiro"). */
const AUTO_CANDIDATE_LIMIT = 5;

/**
 * Opens the native Antigravity Agent view for a conversation.
 * Command sources, in order of priority:
 * 1. `swarmMonitor.openConversationCommands` (explicit allowlist, tried in order).
 * 2. Auto-detection (scored heuristic), limited to the top candidates.
 * Each candidate is first tried with the conversationId argument, then without.
 */
async function openNativeAgentView(conversationId: string): Promise<string | null> {
  const allow = (vscode.workspace.getConfiguration('swarmMonitor').get<string[]>('openConversationCommands') ?? []).filter(Boolean);
  const candidates: string[] = allow.length ? allow : (await detectAgentCommands()).map((c) => c.cmd);
  if (!candidates.length) return null;

  for (const cmd of candidates) {
    try {
      await vscode.commands.executeCommand(cmd, conversationId);
      return cmd;
    } catch (err) {
      output.appendLine(`[openConversation] command ${cmd} (with id) failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  // Fallback senza argomenti: tutta l'allowlist se esplicita, solo il top candidato in auto.
  const noArg = allow.length ? candidates : candidates.slice(0, 1);
  for (const cmd of noArg) {
    try {
      await vscode.commands.executeCommand(cmd);
      return cmd;
    } catch {
      /* next candidate */
    }
  }
  return null;
}

/** Rileva i comandi della vista Agent di Antigravity, ordinati per plausibilità (con limite). */
async function detectAgentCommands(): Promise<Array<{ cmd: string; score: number }>> {
  const all = await vscode.commands.getCommands(true);
  return all
    .filter((c) => !c.startsWith('swarmMonitor.'))
    .filter((c) => /antigravity/i.test(c))
    .filter((c) => !AGENT_BAD_HINTS.test(c))
    .filter((c) => c.split('.').some((seg) => AGENT_OPEN_VERB.test(seg)))
    .map((c) => {
      const lc = c.toLowerCase();
      let score = 0;
      if (/(open|focus|show|reveal)(chat|conversation|agent|panel|view|cascade)/.test(lc)) score += 60;
      else if (/^workbench\.view\./.test(lc)) score += 50;
      else if (/\.(focus|show|reveal|toggle)$/.test(lc)) score += 45;
      else score += 30;
      if (/chat|agent|conversation|cascade|panel/.test(lc)) score += 15;
      if (/google-antigravity/.test(lc)) score += 5;
      return { cmd: c, score };
    })
    .filter((x) => x.score >= 35)
    .sort((a, b) => b.score - a.score || a.cmd.localeCompare(b.cmd))
    .slice(0, AUTO_CANDIDATE_LIMIT);
}
