import { resolveLang, WEBVIEW_STRINGS } from '../i18n';
import type {
  ActivityEvent,
  HistoryItem,
  MemberView,
  ModelOption,
  Snapshot,
  StepDetail,
  SwarmView,
  TaskView,
  TopologyEdge,
} from '../model';

declare function acquireVsCodeApi(): {
  postMessage(msg: unknown): void;
  getState(): any;
  setState(state: any): void;
};

const vscode = acquireVsCodeApi();
const root = document.getElementById('main') as HTMLElement;
const badge = document.getElementById('ls-badge') as HTMLElement;

let snapshot: Snapshot | null = null;
let selectedSwarmId: string | null = null;
let activeTab: 'overview' | 'agents' | 'topology' | 'activity' | 'history' | 'models' = 'overview';
let filterText = '';
let boardDraft = '';
const expanded = new Set<string>();
const openDetails = new Set<string>();
const stepDrawers = new Map<string, { fetchedAt: number; steps: StepDetail[] }>();
const openStepDrawers = new Map<string, { swarmId: string; conversationId: string; member: string }>();
const inFlightSteps = new Set<string>();
let lastGeneratedAt = '';

function S() {
  return WEBVIEW_STRINGS[resolveLang(snapshot?.locale || document.documentElement.lang)];
}

function dateLocale(): string {
  return resolveLang(snapshot?.locale || document.documentElement.lang) === 'it' ? 'it-IT' : 'en-US';
}

// ── utilities ────────────────────────────────────────
const ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
function esc(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ESC[c]);
}

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string> = {},
  html?: string,
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') el.className = v;
    else el.setAttribute(k, v);
  }
  if (html !== undefined) el.innerHTML = html;
  return el;
}

function bindDetailsState(details: HTMLDetailsElement, key: string): HTMLDetailsElement {
  if (openDetails.has(key)) details.open = true;
  details.addEventListener('toggle', () => {
    if (details.open) openDetails.add(key);
    else openDetails.delete(key);
  });
  return details;
}

function makeKeyboardClickable(el: HTMLElement, handler: () => void, label?: string): void {
  el.setAttribute('role', 'button');
  el.setAttribute('tabindex', '0');
  if (label) el.setAttribute('aria-label', label);
  el.addEventListener('keydown', (ev: KeyboardEvent) => {
    if (ev.key === 'Enter' || ev.key === ' ') {
      ev.preventDefault();
      handler();
    }
  });
}

function fmtTime(iso?: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleTimeString(dateLocale(), { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function fmtDateTime(iso?: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString(dateLocale(), { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function fmtRelative(iso?: string): string {
  if (!iso) return '';
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return '';
  const sObj = S();
  const diff = Date.now() - t;
  if (diff < 0) return sObj.justNow;
  const sec = Math.round(diff / 1000);
  if (sec < 60) return sObj.agoSec(sec);
  const m = Math.round(sec / 60);
  if (m < 60) return sObj.agoMin(m);
  const hh = Math.round(m / 60);
  if (hh < 24) return sObj.agoHour(hh);
  return sObj.agoDay(Math.round(hh / 24));
}

function fmtDuration(ms?: number): string {
  if (!ms || ms < 0) return '—';
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  if (m < 60) return `${m}m ${sec % 60}s`;
  const hh = Math.floor(m / 60);
  return `${hh}h ${m % 60}m`;
}

function fmtTokens(n?: number): string {
  if (!n) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

function initials(name: string): string {
  const clean = name.replace(/[^a-z0-9]+/gi, ' ').trim();
  if (!clean) return '??';
  const parts = clean.split(/\s+/);
  if (parts.length === 1) return parts[0].slice(0, 2);
  return (parts[0][0] + parts[1][0]).toUpperCase();
}

const TASK_ICON: Record<string, string> = { doing: '◐', done: '✔', waiting: '○', blocked: '⚠' };

// ── views ────────────────────────────────────────────
function currentSwarm(): SwarmView | null {
  if (!snapshot || !snapshot.swarms.length) return null;
  return snapshot.swarms.find((s) => s.id === selectedSwarmId) || snapshot.swarms[0];
}

function kpis(swarm: SwarmView | null): HTMLElement {
  const sObj = S();
  const wrap = h('div', { class: 'kpis' });
  const all = snapshot?.swarms || [];
  const activeSwarms = all.filter((sw) => sw.status === 'active').length;
  const members = all.flatMap((sw) => sw.members);
  const working = members.filter((m) => m.state === 'working').length;
  const waiting = members.filter((m) => m.state === 'waiting').length;
  const errors = members.filter((m) => m.state === 'error' || m.state === 'blocked').length;
  const doneTasks = all.reduce((acc, sw) => acc + sw.progress.done, 0);
  const totalTasks = all.reduce((acc, sw) => acc + sw.progress.total, 0);
  const tokens = members.reduce((acc, m) => acc + (m.tokens?.output || 0), 0);

  const add = (label: string, value: string, sub: string, cls = '', onClick?: () => void) => {
    const el = h(
      'div',
      { class: `kpi ${cls} ${onClick ? 'kpi-clickable' : ''}` },
      `<span class="label">${esc(label)}</span><span class="value">${esc(value)}</span><span class="sub">${esc(sub)}</span>`,
    );
    if (onClick) {
      el.addEventListener('click', onClick);
      makeKeyboardClickable(el, onClick, `${label}: ${sub}`);
    }
    wrap.appendChild(el);
  };
  add(sObj.kpiActiveSwarms, String(activeSwarms), sObj.kpiTotalSub(all.length), 'kpi-accent');
  add(
    sObj.kpiActiveAgents,
    String(working),
    working > 0 ? sObj.kpiClickStopGlobal : sObj.kpiTotalAgents(members.length),
    'kpi-doing',
    working > 0 ? () => post({ type: 'cancelAllGlobal' }) : undefined,
  );
  add(sObj.kpiWaiting, String(waiting), sObj.kpiParked, 'kpi-waiting');
  add(
    sObj.kpiTasks,
    `${doneTasks}/${totalTasks}`,
    swarm ? sObj.kpiPctSelected(swarm.progress.percent) : sObj.kpiCompleted,
    'kpi-done',
  );
  add(sObj.kpiIssues, String(errors), sObj.kpiIssuesSub, 'kpi-blocked');
  add(sObj.kpiTokensOut, fmtTokens(tokens), sObj.kpiLastTurnSub, '');
  return wrap;
}

function progressBar(swarm: SwarmView): HTMLElement {
  const sObj = S();
  const p = swarm.progress;
  const total = Math.max(1, p.total);
  const wrap = h('div', { class: 'progress' });
  const track = h('div', { class: 'progress-track' });
  const segs: Array<[string, number]> = [
    ['seg-done', p.done],
    ['seg-doing', p.doing],
    ['seg-blocked', p.blocked],
  ];
  for (const [cls, n] of segs) {
    if (!n) continue;
    const seg = h('div', { class: `progress-seg ${cls}` });
    seg.style.width = `${(n / total) * 100}%`;
    track.appendChild(seg);
  }
  wrap.appendChild(track);
  const caption = h('div', { class: 'progress-caption' });
  caption.appendChild(h('span', {}, `<b class="pct">${p.percent}%</b> · ${esc(sObj.progressSummary(p.percent, p.done, p.doing, p.waiting, p.blocked).replace(`${p.percent}% · `, ''))}`));
  caption.appendChild(h('span', {}, esc(swarm.title)));
  wrap.appendChild(caption);
  return wrap;
}

function coordinatorCard(swarm: SwarmView): HTMLElement | null {
  const sObj = S();
  const coord = swarm.members.find((m) => m.name === swarm.coordinator) || swarm.members.find((m) => m.role === 'coordinator');
  if (!coord) return null;
  const card = h('div', { class: 'card' });
  const head = h('div', { class: 'card-head' });
  head.appendChild(h('h2', {}, esc(sObj.coordinator)));
  const right = h('div', { class: 'row' });
  right.appendChild(chip(coord.state));
  right.appendChild(h('span', { class: 'steps-pill' }, esc(sObj.stepsCount(coord.steps))));
  head.appendChild(right);
  card.appendChild(head);

  const prompt = h('div', { class: 'prompt' });
  const ph = h('div', { class: 'prompt-head' });
  ph.appendChild(h('span', { class: 'meta' }, `${esc(coord.name)} · ${esc(coord.modelDisplayName || coord.model || sObj.unknownModel)}`));
  ph.appendChild(h('span', { class: 'meta' }, coord.lastActivityAt ? `${fmtRelative(coord.lastActivityAt)}` : ''));
  prompt.appendChild(ph);
  prompt.appendChild(h('div', { class: 'text' }, esc(coord.activity || sObj.noRecentActivity)));
  if (coord.taskTitle) prompt.appendChild(h('div', { class: 'meta' }, esc(sObj.goalPrefix(coord.taskTitle))));
  card.appendChild(prompt);

  const coordActive = coord.state !== 'killed' && coord.state !== 'stopped' && coord.state !== 'done';
  const actions = h('div', { class: 'agent-actions' });
  actions.appendChild(btn(sObj.openConversation, () => post({ type: 'openConversation', conversationId: coord.conversationId })));
  actions.appendChild(
    btn(
      sObj.stop,
      () => post({ type: 'cancelAgent', swarmId: swarm.id, conversationId: coord.conversationId || '', agentName: coord.name }),
      'btn-danger',
      !coordActive,
    ),
  );
  card.appendChild(actions);
  return card;
}

function chip(state: string): HTMLElement {
  const sObj = S();
  return h('span', { class: `status-chip status-${esc(state)}` }, `<span class="dot"></span>${esc(sObj.stateLabel[state] || state)}`);
}

function btn(
  label: string,
  onClick: () => void,
  extra = '',
  disabled = false,
  disabledTitle: string | undefined = S().disabledDefault,
): HTMLButtonElement {
  const b = h('button', { class: `btn ${extra} ${disabled ? 'is-disabled' : ''}`, type: 'button' }, esc(label));
  if (disabled) {
    b.disabled = true;
    b.setAttribute('disabled', 'true');
    b.title = disabledTitle;
  } else {
    b.addEventListener('click', (ev: MouseEvent) => {
      ev.stopPropagation();
      onClick();
    });
  }
  return b;
}

function post(msg: unknown) {
  vscode.postMessage(msg);
}

function agentCard(swarm: SwarmView, m: MemberView): HTMLElement {
  const sObj = S();
  const key = `${swarm.id}:${m.name}`;
  const isOpen = expanded.has(key);
  const cls = ['agent'];
  if (m.state === 'working') cls.push('is-working');
  if (m.state === 'done') cls.push('is-done');
  if (m.state === 'error') cls.push('is-error');
  if (m.state === 'blocked') cls.push('is-blocked');
  const el = h('div', { class: cls.join(' ') });

  const head = h('div', { class: 'agent-head' });
  head.appendChild(h('div', { class: 'avatar' }, esc(initials(m.name))));
  const title = h('div', { class: 'agent-title' });
  const nameRow = h('div', { class: 'agent-name' });
  nameRow.appendChild(h('span', {}, esc(m.name)));
  if (m.role) nameRow.appendChild(h('span', { class: 'role-chip' }, esc(m.role)));
  if (m.taskStatus === 'done') nameRow.appendChild(h('span', { class: 'pill pill-done' }, esc(sObj.taskDone)));
  title.appendChild(nameRow);
  const sub = m.activity ? `${m.activity}` : sObj.noActivity;
  title.appendChild(h('div', { class: 'agent-sub', title: sub }, esc(sub)));
  head.appendChild(title);

  const right = h('div', { class: 'agent-right' });
  if (m.unread > 0) right.appendChild(h('span', { class: 'pill' }, esc(sObj.unreadCount(m.unread))));
  right.appendChild(h('span', { class: 'steps-pill' }, esc(sObj.stepsCount(m.steps))));
  right.appendChild(chip(m.state));
  head.appendChild(right);
  el.appendChild(head);

  const toggleAgent = () => {
    if (expanded.has(key)) expanded.delete(key);
    else expanded.add(key);
    render();
  };
  head.addEventListener('click', toggleAgent);
  makeKeyboardClickable(head, toggleAgent, m.name);
  head.setAttribute('aria-expanded', String(isOpen));

  const body = h('div', { class: 'agent-body' });
  if (!isOpen) body.setAttribute('hidden', '');
  if (m.activity) {
    body.appendChild(
      h('div', { class: 'agent-activity' }, `<span class="kind">${esc(sObj.activityKind[m.activityKind] || m.activityKind)}</span><span>${esc(m.activity)}</span>`),
    );
  }

  const meta = h('div', { class: 'agent-meta' });
  const kv = (k: string, v?: string) => {
    if (!v) return;
    meta.appendChild(h('div', {}, `<span class="k">${esc(k)}</span><span class="v">${esc(v)}</span>`));
  };
  kv(sObj.metaModel, m.modelDisplayName || m.model);
  kv(sObj.metaTask, m.taskTitle);
  kv(sObj.metaRunningFor, m.elapsedMs ? fmtDuration(m.elapsedMs) : '');
  kv(sObj.metaLastActivity, m.lastActivityAt ? `${fmtDateTime(m.lastActivityAt)} (${fmtRelative(m.lastActivityAt)})` : '');
  kv(sObj.metaTokens, m.tokens ? `${fmtTokens(m.tokens.input)} in · ${fmtTokens(m.tokens.output)} out · ${fmtTokens(m.tokens.cache)} cache` : '');
  kv(sObj.metaBranch, m.branch);
  kv(sObj.metaWorkspace, m.workspace ? m.workspace.replace(/^file:\/\/\/?/i, '') : '');
  kv(sObj.metaExecStatus, m.trajectoryStatus ? m.trajectoryStatus.replace('CASCADE_RUN_STATUS_', '') : '');
  kv(sObj.metaTermination, m.terminationReason ? m.terminationReason.replace('EXECUTOR_TERMINATION_REASON_', '') : '');
  kv(sObj.metaErrors, m.errors ? String(m.errors) : '');
  kv(sObj.metaBoard, m.lastReadSeq !== undefined ? sObj.boardReadPost(m.lastReadSeq, m.lastPostSeq) : '');
  if (meta.childElementCount) body.appendChild(meta);

  if (m.lastResult) {
    const details = bindDetailsState(h('details'), `result:${swarm.id}:${m.name}`);
    details.appendChild(h('summary', { class: 'faint' }, esc(sObj.lastModelOutput)));
    details.appendChild(h('div', { class: 'prompt' }, `<div class="text">${esc(m.lastResult)}</div>`));
    body.appendChild(details);
  }

  const actions = h('div', { class: 'agent-actions' });
  const isAlive = m.state !== 'killed' && m.state !== 'stopped' && m.state !== 'done';
  if (m.conversationId) {
    const drawerKey = `${swarm.id}:${m.name}`;
    const drawerOpen = openStepDrawers.has(drawerKey);
    actions.appendChild(
      btn(
        sObj.stepsTitle,
        () => {
          if (drawerOpen) {
            openStepDrawers.delete(drawerKey);
          } else {
            openStepDrawers.set(drawerKey, { swarmId: swarm.id, conversationId: m.conversationId as string, member: m.name });
            const cached = stepDrawers.get(drawerKey);
            if (!cached || Date.now() - cached.fetchedAt > 5000) {
              inFlightSteps.add(drawerKey);
              post({ type: 'loadSteps', swarmId: swarm.id, conversationId: m.conversationId as string, member: m.name });
            }
          }
          render();
        },
        drawerOpen ? 'btn-accent' : '',
      ),
    );
  }
  if (m.conversationId) actions.appendChild(btn(sObj.openConversation, () => post({ type: 'openConversation', conversationId: m.conversationId })));
  if (m.workspace) {
    actions.appendChild(btn(sObj.openWorkspace, () => post({ type: 'openWorkspace', path: m.workspace || '' })));
  }
  if (m.conversationId && isAlive && m.state !== 'working') {
    actions.appendChild(
      btn(sObj.nudge, () => post({ type: 'nudgeAgent', swarmId: swarm.id, conversationId: m.conversationId || '', agentName: m.name })),
    );
  }
  actions.appendChild(
    btn(
      sObj.stopAgent,
      () => post({ type: 'cancelAgent', swarmId: swarm.id, conversationId: m.conversationId || '', agentName: m.name }),
      'btn-danger',
      !isAlive,
    ),
  );
  if (m.conversationId && m.role !== 'coordinator') {
    actions.appendChild(
      btn(sObj.removeAgent, () => post({ type: 'deleteConversation', conversationId: m.conversationId || '', title: m.name }), 'btn-danger'),
    );
  }
  const drawerKey = `${swarm.id}:${m.name}`;
  if (m.conversationId && openStepDrawers.has(drawerKey)) {
    body.appendChild(stepsDrawer(swarm, m));
  }
  body.appendChild(actions);
  el.appendChild(body);
  return el;
}

// ── Live Steps & Output (drawer per agente) ──────────
function stepsDrawer(swarm: SwarmView, m: MemberView): HTMLElement {
  const sObj = S();
  const key = `${swarm.id}:${m.name}`;
  const cached = stepDrawers.get(key);
  const wrap = h('div', { class: 'steps-drawer' });
  if (!cached) {
    wrap.appendChild(h('div', { class: 'faint steps-loading' }, esc(sObj.stepsLoading)));
    return wrap;
  }
  if (!cached.steps.length) {
    wrap.appendChild(h('div', { class: 'faint' }, esc(sObj.stepsEmpty)));
    return wrap;
  }
  const list = h('div', { class: 'steps-list' });
  for (const st of cached.steps) list.appendChild(stepRow(st));
  wrap.appendChild(list);
  return wrap;
}

function stepRow(st: StepDetail): HTMLElement {
  const sObj = S();
  const el = h('div', { class: `step step-${st.status}` });
  const head = h('div', { class: 'step-head' });
  const statusLabel =
    st.status === 'running' ? sObj.stepRunning : st.status === 'done' ? sObj.stepDone : st.status === 'error' ? sObj.stepError : sObj.stepUnknown;
  head.appendChild(h('span', { class: `step-status step-status-${st.status}` }, esc(statusLabel)));
  head.appendChild(h('span', { class: 'step-kind' }, esc(sObj.activityKind[st.kind] || st.kind)));
  head.appendChild(h('span', { class: 'step-title' }, esc(st.title)));
  if (st.at) head.appendChild(h('time', { class: 'faint' }, esc(fmtTime(st.at))));
  el.appendChild(head);

  if (st.command !== undefined) {
    const term = h('div', { class: 'term' });
    term.appendChild(h('div', { class: 'term-cmd' }, esc(`$ ${st.command}`)));
    if (st.stdout) term.appendChild(h('pre', { class: 'term-out' }, esc(st.stdout)));
    if (st.stderr) term.appendChild(h('pre', { class: 'term-err' }, esc(st.stderr)));
    if (st.exitCode !== undefined && st.exitCode !== null) term.appendChild(h('div', { class: 'term-meta' }, esc(sObj.stepsExit(st.exitCode))));
    el.appendChild(term);
  }
  if (st.diff && st.diff.length) {
    const diff = h('div', { class: 'diff' });
    if (st.diffFile) diff.appendChild(h('div', { class: 'diff-file' }, esc(st.diffFile)));
    for (const line of st.diff) {
      diff.appendChild(h('div', { class: `diff-line diff-${line.sign === ' ' ? 'ctx' : line.sign}` }, esc(`${line.sign} ${line.text}`)));
    }
    el.appendChild(diff);
  }
  if (st.message) el.appendChild(h('div', { class: 'step-message' }, esc(st.message)));
  if (st.error) el.appendChild(h('div', { class: 'step-error' }, esc(st.error)));
  if (st.thinking) {
    const det = h('details', { class: 'thinking' });
    det.appendChild(h('summary', { class: 'faint' }, esc(sObj.stepsThinking)));
    det.appendChild(h('pre', { class: 'thinking-body' }, esc(st.thinking)));
    el.appendChild(det);
  }
  return el;
}

function taskList(swarmId: string, tasks: TaskView[]): HTMLElement {
  const sObj = S();
  const wrap = h('div', { class: 'task-list' });
  for (const t of tasks) {
    const el = h('div', { class: `task task-${t.status}` });
    el.appendChild(h('div', { class: 'icon' }, TASK_ICON[t.status] || '○'));
    const main = h('div', { class: 'task-main' });
    main.appendChild(h('div', { class: 'task-title' }, esc(t.title)));
    const sub: string[] = [];
    if (t.assignee) sub.push(`@${t.assignee}`);
    if (t.briefSeq) sub.push(`brief #${t.briefSeq}`);
    if (t.doneSeq) sub.push(`done #${t.doneSeq}`);
    if (t.status === 'done' && t.doneAt) sub.push(fmtRelative(t.doneAt));
    if (sub.length) main.appendChild(h('div', { class: 'task-sub' }, esc(sub.join(' · '))));
    if (t.summary) {
      const d = bindDetailsState(h('details'), `task:${swarmId}:${t.id}`);
      d.appendChild(h('summary', {}, esc(sObj.resultSummary)));
      d.appendChild(h('div', {}, esc(t.summary)));
      main.appendChild(d);
    }
    el.appendChild(main);
    wrap.appendChild(el);
  }
  return wrap;
}

function activityList(events: ActivityEvent[], limit?: number): HTMLElement {
  const sObj = S();
  const max = limit ?? snapshot?.maxHistoryItems ?? 200;
  const wrap = h('div', { class: 'event-list' });
  for (const e of events.slice(0, max)) {
    const el = h('div', { class: `event kind-${esc(e.kind)}` });
    el.appendChild(h('time', {}, esc(fmtTime(e.at))));
    el.appendChild(h('span', { class: 'who', title: e.agent || '' }, esc(e.agent || '—')));
    const what = h('span', { class: 'what' });
    if (e.seq) what.appendChild(h('span', { class: 'seq' }, `#${e.seq}`));
    what.appendChild(document.createTextNode(e.title));
    el.appendChild(what);
    el.title = [e.detail, e.at].filter(Boolean).join(' · ');
    wrap.appendChild(el);
  }
  if (!wrap.childElementCount) wrap.appendChild(h('div', { class: 'empty' }, `<div class="big">⏱</div><div>${esc(sObj.noRecentEvents)}</div>`));
  return wrap;
}

function swarmHeader(swarm: SwarmView): HTMLElement {
  const sObj = S();
  const card = h('div', { class: 'card' });
  const head = h('div', { class: 'card-head' });
  const titleWrap = h('div', { class: 'stack stack-tight' });
  titleWrap.appendChild(h('h2', {}, esc(sObj.selectedSwarm)));
  const statusRow = h('div', { class: 'row' });
  statusRow.appendChild(h('span', { class: `status-chip swarm-status-${swarm.status}` }, `<span class="dot"></span>${esc(sObj.swarmLabel[swarm.status] || swarm.status)}`));
  statusRow.appendChild(h('span', { class: 'faint' }, esc(sObj.agentsMeta(swarm.members.length, swarm.head, swarm.backend))));
  if (swarm.statusReason) statusRow.appendChild(h('span', { class: 'faint' }, `· ${esc(swarm.statusReason)}`));
  titleWrap.appendChild(statusRow);
  head.appendChild(titleWrap);
  card.appendChild(head);

  const promptBox = h('div', { class: 'prompt' });
  promptBox.appendChild(h('div', { class: 'text prompt-title' }, esc(swarm.title)));
  const metaParts = [
    swarm.branch,
    swarm.workspace ? swarm.workspace.replace(/^file:\/\/\/?/i, '') : '',
    swarm.createdAt ? sObj.createdAt(fmtDateTime(swarm.createdAt)) : '',
    swarm.lastActivity ? sObj.lastActivityAt(fmtRelative(swarm.lastActivity)) : '',
  ].filter(Boolean);
  promptBox.appendChild(h('div', { class: 'meta' }, esc(metaParts.join(' · '))));
  if (swarm.prompt) {
    const det = bindDetailsState(h('details'), `prompt:${swarm.id}`);
    det.appendChild(h('summary', { class: 'meta' }, esc(sObj.showUserPrompt)));
    det.appendChild(h('div', { class: 'text prompt-body' }, esc(swarm.prompt)));
    promptBox.appendChild(det);
  }
  card.appendChild(promptBox);

  card.appendChild(progressBar(swarm));

  const activeCount = swarm.members.filter((m) => m.state !== 'killed' && m.state !== 'stopped' && m.state !== 'done' && m.conversationId).length;
  const actions = h('div', { class: 'agent-actions' });
  actions.appendChild(
    btn(
      sObj.stopAllSwarmAgents(activeCount),
      () => {
        const ids = swarm.members.filter((m) => m.state !== 'killed' && m.state !== 'stopped' && m.conversationId).map((m) => m.conversationId as string);
        if (ids.length) {
          post({ type: 'cancelSwarm', swarmId: swarm.id, conversationIds: ids });
        } else {
          toast(sObj.noActiveAgentsSwarm);
        }
      },
      'btn-danger',
      activeCount === 0,
      sObj.noActiveAgentsSwarm,
    ),
  );
  actions.appendChild(
    btn(
      sObj.deleteSwarm,
      () => post({ type: 'deleteSwarm', swarmId: swarm.id, title: swarm.title }),
      'btn-danger',
    ),
  );
  actions.appendChild(
    btn(sObj.copyBoardLink, () => {
      post({ type: 'copy', text: swarm.openBoardUri || '' });
      toast(sObj.boardLinkCopied);
    }),
  );
  actions.appendChild(
    btn(sObj.copyConvId, () => {
      post({ type: 'copy', text: swarm.id });
      toast(sObj.convIdCopied(swarm.id.slice(0, 8)));
    }),
  );
  card.appendChild(actions);
  card.appendChild(boardPostBox(swarm));
  return card;
}

// ── Post to board (interazione diretta) ──────────────
function boardPostBox(swarm: SwarmView): HTMLElement {
  const sObj = S();
  const wrap = h('div', { class: 'board-post' });
  const dl = h('datalist', { id: `board-members-${swarm.id}` });
  for (const m of swarm.members) {
    const opt = document.createElement('option');
    opt.value = `@${m.name}`;
    dl.appendChild(opt);
  }
  const input = h('input', {
    class: 'input board-post-input',
    placeholder: sObj.postToBoardPlaceholder,
    'aria-label': sObj.postToBoardTitle,
    list: dl.id,
  }) as HTMLInputElement;
  input.value = boardDraft;
  input.addEventListener('input', () => {
    boardDraft = input.value;
  });
  const send = () => {
    const text = input.value.trim();
    if (!text) return;
    post({ type: 'postToBoard', swarmId: swarm.id, text });
    boardDraft = '';
    input.value = '';
  };
  input.addEventListener('keydown', (ev: KeyboardEvent) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      send();
    }
  });
  wrap.appendChild(input);
  wrap.appendChild(btn(sObj.postToBoardSend, send, 'btn-accent'));
  wrap.appendChild(dl);
  return wrap;
}

// ── Allerte proattive (loop comandi, deadlock) ───────
function alertsBanner(swarm: SwarmView): HTMLElement | null {
  if (!swarm.alerts.length) return null;
  const sObj = S();
  const wrap = h('div', { class: 'alerts' });
  const head = h('div', { class: 'alerts-head' }, `⚠ ${esc(sObj.alertsTitle)}`);
  wrap.appendChild(head);
  for (const a of swarm.alerts) {
    const row = h('div', { class: `alert alert-${a.severity}` });
    const text = h('div', { class: 'alert-text' });
    text.appendChild(h('div', { class: 'alert-title' }, esc(a.title)));
    if (a.detail) text.appendChild(h('div', { class: 'alert-detail' }, esc(a.detail)));
    row.appendChild(text);
    if (a.kind === 'command_loop' && a.member && a.conversationId) {
      row.appendChild(
        btn(sObj.alertStopAgent, () => post({ type: 'cancelAgent', swarmId: swarm.id, conversationId: a.conversationId as string, agentName: a.member })),
      );
    }
    if (a.kind === 'deadlock') {
      const coord = swarm.members.find((m) => m.name === swarm.coordinator) || swarm.members.find((m) => m.role === 'coordinator');
      if (coord?.conversationId) {
        row.appendChild(
          btn(sObj.alertNudgeCoordinator, () => post({ type: 'nudgeAgent', swarmId: swarm.id, conversationId: coord.conversationId as string, agentName: coord.name })),
        );
      }
    }
    wrap.appendChild(row);
  }
  return wrap;
}

function swarmSelector(): HTMLElement | null {
  const sObj = S();
  const swarms = snapshot?.swarms || [];
  if (swarms.length < 2) return null;
  const card = h('div', { class: 'card' });
  const sel = h('select', { class: 'swarm-select', 'aria-label': sObj.selectedSwarm }) as HTMLSelectElement;
  for (const s of swarms) {
    const opt = document.createElement('option');
    opt.value = s.id;
    opt.textContent = `${sObj.swarmLabel[s.status] || s.status} · ${s.title} (${s.progress.done}/${s.progress.total})`;
    if (currentSwarm()?.id === s.id) opt.selected = true;
    sel.appendChild(opt);
  }
  sel.addEventListener('change', () => {
    selectedSwarmId = sel.value;
    vscode.setState({ selectedSwarmId, activeTab });
    render();
  });
  card.appendChild(sel);
  return card;
}

function globalActions(): HTMLElement {
  const sObj = S();
  const wrap = h('div', { class: 'global-actions' });
  const allMembers = (snapshot?.swarms || []).flatMap((s) => s.members);
  const alive = allMembers.filter((m) => m.conversationId && m.state !== 'killed' && m.state !== 'stopped' && m.state !== 'done');
  const historyCount = snapshot?.history.length || 0;
  wrap.appendChild(
    btn(
      sObj.stopAllGlobalBtn(alive.length),
      () => post({ type: 'cancelAllGlobal' }),
      'btn-danger',
      alive.length === 0,
      sObj.noActiveAgentsGlobal,
    ),
  );
  wrap.appendChild(
    btn(
      sObj.clearAllHistoryBtn(historyCount),
      () => post({ type: 'deleteAllHistory' }),
      'btn-danger',
      historyCount === 0,
      sObj.historyEmpty,
    ),
  );
  return wrap;
}

function tabsBar(): HTMLElement {
  const sObj = S();
  const tabs: Array<[typeof activeTab, string, number | null]> = [
    ['overview', sObj.tabOverview, null],
    ['agents', sObj.tabAgents, currentSwarm()?.members.length ?? 0],
    ['topology', sObj.tabTopology, currentSwarm()?.topology?.length ?? null],
    ['activity', sObj.tabActivity, currentSwarm()?.activity.length ?? 0],
    ['history', sObj.tabHistory, snapshot?.history.length ?? 0],
    ['models', sObj.tabModels, snapshot?.models.length ?? 0],
  ];
  const bar = h('div', { class: 'tabbar', role: 'tablist' });
  for (const [id, label, count] of tabs) {
    const b = h('button', {
      class: `tab ${activeTab === id ? 'active' : ''}`,
      title: label,
      type: 'button',
      role: 'tab',
      'aria-selected': String(activeTab === id),
    });
    b.innerHTML = `<span>${esc(label)}</span>${count !== null ? `<span class="count">${count}</span>` : ''}`;
    b.addEventListener('click', () => {
      activeTab = id;
      vscode.setState({ selectedSwarmId, activeTab });
      render();
    });
    bar.appendChild(b);
  }
  return bar;
}

function populateHistoryList(list: HTMLElement): void {
  const sObj = S();
  const maxItems = snapshot?.maxHistoryItems ?? 200;
  const items = (snapshot?.history || []).filter((it) => {
    if (!filterText) return true;
    const q = filterText.toLowerCase();
    return (it.title || '').toLowerCase().includes(q) || (it.agentName || '').toLowerCase().includes(q) || (it.branch || '').toLowerCase().includes(q);
  });
  list.innerHTML = '';
  for (const it of items.slice(0, maxItems)) {
    list.appendChild(historyRow(it));
  }
  if (!items.length) list.appendChild(h('div', { class: 'empty' }, `<div class="big">🗂</div><div>${esc(sObj.noConversationsFound)}</div>`));
}

function historyView(): HTMLElement {
  const sObj = S();
  const wrap = h('div', { class: 'stack' });
  const toolbar = h('div', { class: 'toolbar' });
  const input = h('input', {
    id: 'history-filter',
    class: 'input',
    placeholder: sObj.filterPlaceholder,
    'aria-label': sObj.filterPlaceholder,
  }) as HTMLInputElement;
  input.value = filterText;
  const list = h('div', { class: 'history-list' });
  input.addEventListener('input', () => {
    filterText = input.value;
    populateHistoryList(list);
  });
  toolbar.appendChild(input);

  if (snapshot?.history && snapshot.history.length > 0) {
    const clearAllBtn = btn(sObj.clearHistoryToolbar, () => post({ type: 'deleteAllHistory' }), 'btn-danger');
    toolbar.appendChild(clearAllBtn);
  }

  wrap.appendChild(toolbar);
  populateHistoryList(list);
  wrap.appendChild(list);
  return wrap;
}

function historyRow(it: HistoryItem): HTMLElement {
  const sObj = S();
  const el = h('div', { class: 'history-item' });
  const top = h('div', { class: 'history-top' });
  top.appendChild(h('span', { class: `kind-chip kind-${it.kind}` }, esc(it.kind)));
  top.appendChild(h('span', { class: 'history-title', title: it.title }, esc(it.title)));
  const st = it.status ? it.status.replace('CASCADE_RUN_STATUS_', '').toLowerCase() : '';
  const isErr = (it.terminationReason && /ERROR/i.test(it.terminationReason)) || st === 'error';
  const chipCls = isErr ? 'status-error' : st === 'running' ? 'status-working' : st === 'idle' ? 'status-waiting' : 'status-unknown';
  const chipLabel = isErr ? sObj.historyErr : st === 'running' ? sObj.historyActive : st === 'idle' ? sObj.historyIdle : (st || '—');
  top.appendChild(h('span', { class: `status-chip ${chipCls}` }, `<span class="dot"></span>${esc(chipLabel)}`));

  const delBtn = h('button', {
    class: 'icon-btn-danger',
    type: 'button',
    title: sObj.deleteActivityTitle,
    'aria-label': sObj.deleteActivityTitle,
  }, '✕');
  delBtn.addEventListener('click', (ev: MouseEvent) => {
    ev.stopPropagation();
    post({ type: 'deleteConversation', conversationId: it.conversationId, title: it.title });
  });
  top.appendChild(delBtn);

  el.appendChild(top);
  const sub: string[] = [];
  if (it.agentName) sub.push(`@${it.agentName}`);
  sub.push(sObj.stepsCount(it.steps));
  if (it.swarmTitle) sub.push(it.swarmTitle);
  if (it.branch) sub.push(it.branch);
  if (it.terminationReason) {
    const termClean = it.terminationReason
      .replace('EXECUTOR_TERMINATION_REASON_', '')
      .replace(/_/g, ' ')
      .toLowerCase();
    sub.push(termClean);
  }
  if (it.lastModified) sub.push(fmtRelative(it.lastModified));
  el.appendChild(h('div', { class: 'history-sub' }, esc(sub.filter(Boolean).join(' · '))));
  const open = () => post({ type: 'openConversation', conversationId: it.conversationId });
  el.addEventListener('click', open);
  makeKeyboardClickable(el, open, it.title);
  return el;
}

function modelsView(): HTMLElement {
  const sObj = S();
  const models: ModelOption[] = snapshot?.models || [];
  const card = h('div', { class: 'card' });
  const head = h('div', { class: 'card-head' });
  head.appendChild(h('h2', {}, esc(sObj.modelQuotaTitle)));
  head.appendChild(h('span', { class: 'faint' }, esc(sObj.modelQuotaCount(models.length))));
  card.appendChild(head);

  const list = h('div', { class: 'model-list' });
  for (const m of models) {
    const pct = m.remainingFraction === undefined ? null : Math.round(m.remainingFraction * 100);
    const row = h('div', { class: 'model-row' });
    row.appendChild(h('span', { class: 'name', title: m.displayName }, esc(m.displayName)));
    const bar = h('div', { class: 'model-bar' });
    const fill = h('div');
    const safePct = pct ?? 0;
    fill.style.width = `${safePct}%`;
    if (pct !== null && pct < 15) {
      fill.style.background = 'var(--st-error)';
    } else if (pct !== null && pct < 40) {
      fill.style.background = 'var(--st-blocked)';
    } else {
      fill.style.background = 'var(--st-done)';
    }
    bar.appendChild(fill);
    row.appendChild(bar);
    row.appendChild(h('span', { class: 'q' }, pct === null ? '—' : `${pct}%`));
    list.appendChild(row);
  }
  if (!models.length) list.appendChild(h('div', { class: 'empty' }, `<div>${esc(sObj.modelQuotaUnavailable)}</div>`));
  card.appendChild(list);
  return card;
}

function overviewView(swarm: SwarmView | null): HTMLElement {
  const sObj = S();
  const wrap = h('div', { class: 'stack' });
  if (!swarm) return wrap;

  const columns = h('div', { class: 'columns' });
  const left = h('div', { class: 'stack' });
  const right = h('div', { class: 'stack' });

  const coord = coordinatorCard(swarm);
  if (coord) left.appendChild(coord);

  const tasksCard = h('div', { class: 'card' });
  const th = h('div', { class: 'card-head' });
  th.appendChild(h('h2', {}, esc(sObj.swarmTasksTitle)));
  th.appendChild(h('span', { class: 'faint' }, `${swarm.progress.done}/${swarm.progress.total}`));
  tasksCard.appendChild(th);
  tasksCard.appendChild(taskList(swarm.id, swarm.tasks));
  left.appendChild(tasksCard);

  const actCard = h('div', { class: 'card' });
  const ah = h('div', { class: 'card-head' });
  ah.appendChild(h('h2', {}, esc(sObj.recentActivityTitle)));
  ah.appendChild(h('span', { class: 'faint' }, esc(sObj.eventsCount(swarm.activity.length))));
  actCard.appendChild(ah);
  actCard.appendChild(activityList(swarm.activity, 25));
  right.appendChild(actCard);

  const agentsCard = h('div', { class: 'card' });
  agentsCard.appendChild(h('div', { class: 'card-head' }, `<h2>${esc(sObj.agentsTitle)}</h2>`));
  const list = h('div', { class: 'agent-list' });
  for (const m of swarm.members) list.appendChild(agentCard(swarm, m));
  agentsCard.appendChild(list);
  right.appendChild(agentsCard);

  columns.appendChild(left);
  columns.appendChild(right);
  wrap.appendChild(columns);
  return wrap;
}

function agentsView(swarm: SwarmView | null): HTMLElement {
  const wrap = h('div', { class: 'stack' });
  if (!swarm) return wrap;
  const list = h('div', { class: 'agent-list' });
  const order: Record<string, number> = { working: 0, error: 1, blocked: 1, waiting: 2, done: 3, stopped: 4, killed: 5, unknown: 6 };
  const members = [...swarm.members].sort((a, b) => (order[a.state] ?? 9) - (order[b.state] ?? 9) || a.name.localeCompare(b.name));
  for (const m of members) list.appendChild(agentCard(swarm, m));
  wrap.appendChild(list);
  return wrap;
}

// ── Topologia dello swarm (SVG) ──────────────────────
interface TopoNode {
  name: string;
  member: MemberView | null;
  x: number;
  y: number;
  r: number;
  ghost: boolean;
}

function aggregateTopologyEdges(swarm: SwarmView): Array<{ from: string; to: string; count: number; kinds: Set<string> }> {
  const map = new Map<string, { from: string; to: string; count: number; kinds: Set<string> }>();
  for (const e of swarm.topology || []) {
    const key = `${e.from}>${e.to}`;
    const agg = map.get(key) || { from: e.from, to: e.to, count: 0, kinds: new Set<string>() };
    agg.count++;
    agg.kinds.add(e.kind);
    map.set(key, agg);
  }
  return [...map.values()];
}

function buildTopologySvg(swarm: SwarmView): SVGSVGElement {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 760 240');
  svg.setAttribute('class', 'topo-svg');
  svg.setAttribute('role', 'img');

  const byName = new Map<string, MemberView>();
  for (const m of swarm.members) byName.set(m.name.toLowerCase(), m);

  const coord = swarm.members.find((m) => m.name === swarm.coordinator) || swarm.members.find((m) => m.role === 'coordinator');
  const workers = swarm.members.filter((m) => m !== coord);

  // Nodi fantasma per i mittenti/destinatari della board non nel roster (es. "user").
  const ghosts = new Set<string>();
  for (const e of swarm.topology || []) {
    for (const who of [e.from, e.to]) {
      if (!byName.has(who) && who !== 'coordinator') ghosts.add(who);
    }
  }

  const lower = (name: string | undefined) => (name || '').toLowerCase();
  const coordKey = coord ? lower(coord.name) : 'coordinator';
  const rowNames: string[] = [];
  for (const w of workers) rowNames.push(lower(w.name));
  for (const g of [...ghosts].sort()) rowNames.push(g);

  const n = rowNames.length;
  const spacing = n > 1 ? Math.min(96, 620 / (n - 1)) : 0;
  const x0 = 380 - (spacing * (n - 1)) / 2;
  const coordNode: TopoNode = {
    name: coordKey,
    member: coord || null,
    x: 380,
    y: 48,
    r: 24,
    ghost: !coord,
  };
  const nodes: TopoNode[] = [coordNode];
  rowNames.forEach((name, i) => {
    const member = byName.get(name) || null;
    nodes.push({ name, member, x: n === 1 ? 380 : x0 + i * spacing, y: 176, r: member ? 22 : 16, ghost: !member });
  });
  const nodeAt = (name: string): TopoNode | undefined => nodes.find((nd) => nd.name === name);

  const defs = document.createElementNS(NS, 'defs');
  for (const kind of ['brief', 'done', 'message'] as const) {
    const marker = document.createElementNS(NS, 'marker');
    marker.setAttribute('id', `topo-arrow-${kind}`);
    marker.setAttribute('viewBox', '0 0 10 10');
    marker.setAttribute('refX', '8');
    marker.setAttribute('refY', '5');
    marker.setAttribute('markerWidth', '7');
    marker.setAttribute('markerHeight', '7');
    marker.setAttribute('orient', 'auto-start-reverse');
    const p = document.createElementNS(NS, 'path');
    p.setAttribute('d', 'M 0 0 L 10 5 L 0 10 z');
    p.setAttribute('class', `topo-arrow-${kind}`);
    marker.appendChild(p);
    defs.appendChild(marker);
  }
  svg.appendChild(defs);

  // Archi base (coordinatore → worker), tratteggiati.
  for (const nd of nodes) {
    if (nd === coordNode) continue;
    const line = document.createElementNS(NS, 'line');
    line.setAttribute('x1', String(coordNode.x));
    line.setAttribute('y1', String(coordNode.y + coordNode.r));
    line.setAttribute('x2', String(nd.x));
    line.setAttribute('y2', String(nd.y - nd.r - 4));
    line.setAttribute('class', 'topo-base');
    svg.appendChild(line);
  }

  // Archi dai messaggi recenti della board (aggregati per coppia).
  const edges = aggregateTopologyEdges(swarm);
  const pairCount = new Map<string, number>();
  edges.forEach((e) => {
    const a = nodeAt(e.from);
    const b = nodeAt(e.to);
    if (!a || !b) return;
    const kind = e.kinds.has('brief') ? 'brief' : e.kinds.has('done') ? 'done' : 'message';
    const pairKey = `${a.name}>${b.name}`;
    const offsetIdx = pairCount.get(pairKey) || 0;
    pairCount.set(pairKey, offsetIdx + 1);
    const bow = 14 + offsetIdx * 14;
    const bothRow = a === coordNode ? false : true;
    let d: string;
    if (a === coordNode || b === coordNode) {
      const [sx, sy, ex, ey] = a === coordNode ? [a.x, a.y + a.r, b.x, b.y - b.r - 4] : [b.x, b.y - b.r - 4, a.x, a.y + a.r];
      const mx = (sx + ex) / 2 + (sx < ex ? bow : -bow) * 0.35;
      const my = (sy + ey) / 2;
      d = `M ${sx} ${sy} Q ${mx} ${my} ${ex} ${ey}`;
    } else if (bothRow) {
      const sx = a.x, sy = a.y - a.r - 2, ex = b.x, ey = b.y - b.r - 2;
      const mx = (sx + ex) / 2;
      const my = Math.min(sy, ey) - 26 - bow;
      d = `M ${sx} ${sy} Q ${mx} ${my} ${ex} ${ey}`;
    } else {
      d = `M ${a.x} ${a.y} L ${b.x} ${b.y}`;
    }
    const path = document.createElementNS(NS, 'path');
    path.setAttribute('d', d);
    path.setAttribute('class', `topo-edge edge-${kind}`);
    path.setAttribute('marker-end', `url(#topo-arrow-${kind})`);
    svg.appendChild(path);
    if (e.count > 1) {
      const mid = document.createElementNS(NS, 'text');
      const t0 = a === coordNode ? a : b;
      const t1 = a === coordNode ? b : a;
      mid.setAttribute('x', String((t0.x + t1.x) / 2));
      mid.setAttribute('y', String((Math.min(t0.y, t1.y) + Math.max(t0.y, t1.y)) / 2 + (a === coordNode || b === coordNode ? 0 : -30 - bow)));
      mid.setAttribute('class', 'topo-edge-count');
      mid.textContent = `×${e.count}`;
      svg.appendChild(mid);
    }
  });
  if (!edges.length) {
    const sObj = S();
    const t = document.createElementNS(NS, 'text');
    t.setAttribute('x', '380');
    t.setAttribute('y', '120');
    t.setAttribute('class', 'topo-empty');
    t.setAttribute('text-anchor', 'middle');
    t.textContent = sObj.topologyNoEdges;
    svg.appendChild(t);
  }

  // Nodi (dopo gli archi, sopra).
  for (const nd of nodes) {
    const state = nd.member ? nd.member.state : 'unknown';
    const g = document.createElementNS(NS, 'g');
    g.setAttribute('transform', `translate(${nd.x}, ${nd.y})`);
    g.setAttribute('class', `topo-node state-${state}${nd.ghost ? ' ghost' : ''}`);
    if (state === 'working') {
      const ring = document.createElementNS(NS, 'circle');
      ring.setAttribute('class', 'pulse-ring');
      ring.setAttribute('r', String(nd.r));
      g.appendChild(ring);
    }
    const c = document.createElementNS(NS, 'circle');
    c.setAttribute('class', 'node-circle');
    c.setAttribute('r', String(nd.r));
    g.appendChild(c);
    const init = document.createElementNS(NS, 'text');
    init.setAttribute('class', 'node-initials');
    init.setAttribute('text-anchor', 'middle');
    init.setAttribute('dy', '0.35em');
    init.textContent = nd.ghost ? '·' : initials(nd.member!.name);
    g.appendChild(init);
    const label = document.createElementNS(NS, 'text');
    label.setAttribute('class', 'node-label');
    label.setAttribute('text-anchor', 'middle');
    label.setAttribute('y', String(nd.r + 14));
    label.textContent = nd.ghost ? nd.name : nd.member!.name;
    g.appendChild(label);
    if (nd.member) {
      const m = nd.member;
      g.style.cursor = 'pointer';
      const open = () => {
        activeTab = 'agents';
        expanded.add(`${swarm.id}:${m.name}`);
        vscode.setState({ selectedSwarmId, activeTab });
        render();
      };
      g.addEventListener('click', open);
    }
    svg.appendChild(g);
  }
  return svg;
}

function topologyView(swarm: SwarmView): HTMLElement {
  const sObj = S();
  const card = h('div', { class: 'card topo-card' });
  const head = h('div', { class: 'card-head' });
  head.appendChild(h('h2', {}, esc(sObj.topologyTitle)));
  head.appendChild(h('span', { class: 'faint' }, esc(sObj.topologyHint)));
  card.appendChild(head);
  card.appendChild(buildTopologySvg(swarm));
  const legend = h('div', { class: 'topo-legend' });
  for (const [cls, label] of [
    ['swatch-brief', sObj.topologyLegendBrief],
    ['swatch-done', sObj.topologyLegendDone],
    ['swatch-message', sObj.topologyLegendMessage],
  ] as Array<[string, string]>) {
    legend.appendChild(h('span', { class: 'topo-legend-item' }, `<span class="swatch ${cls}"></span>${esc(label)}`));
  }
  card.appendChild(legend);
  return card;
}

// ── render ───────────────────────────────────────────
function render() {
  const sObj = S();
  if (!snapshot) {
    root.innerHTML = `<div class="loading">${esc(sObj.loading)}</div>`;
    return;
  }

  const scrollY = window.scrollY;
  const activeEl = document.activeElement as HTMLInputElement | null;
  const wasFiltering = activeEl?.id === 'history-filter';
  const selStart = wasFiltering ? activeEl?.selectionStart : null;
  const selEnd = wasFiltering ? activeEl?.selectionEnd : null;

  const swarm = currentSwarm();
  root.innerHTML = '';

  if (snapshot.warnings.length) {
    const warn = h('div', { class: 'warnings' });
    for (const w of snapshot.warnings) warn.appendChild(h('div', {}, `⚠ ${esc(w)}`));
    root.appendChild(warn);
  }

  root.appendChild(kpis(swarm));
  const selector = swarmSelector();
  if (selector) root.appendChild(selector);
  root.appendChild(globalActions());
  root.appendChild(tabsBar());

  if (activeTab === 'history') {
    root.appendChild(historyView());
    if (wasFiltering) {
      const nextInput = document.getElementById('history-filter') as HTMLInputElement | null;
      if (nextInput) {
        nextInput.focus();
        if (selStart !== null && selEnd !== null) nextInput.setSelectionRange(selStart, selEnd);
      }
    }
    window.scrollTo(0, scrollY);
    return;
  }
  if (activeTab === 'models') {
    root.appendChild(modelsView());
    window.scrollTo(0, scrollY);
    return;
  }

  if (!swarm) {
    const empty = h('div', { class: 'empty' });
    empty.innerHTML = `<div class="big">🛰</div>
      <div><b>${esc(sObj.noSwarmTitle)}</b></div>
      <div class="hint">${sObj.noSwarmHint}</div>`;
    root.appendChild(empty);
    if (snapshot.ls.connected) {
      root.appendChild(
        h(
          'div',
          { class: 'card' },
          `<div class="card-head"><h2>${esc(sObj.lsTitle)}</h2></div>
          <div class="faint">${esc(sObj.lsConnectedMeta(String(snapshot.ls.httpsPort), snapshot.ls.version || '?', snapshot.ls.product || ''))}</div>`,
        ),
      );
    }
    window.scrollTo(0, scrollY);
    return;
  }

  const alerts = alertsBanner(swarm);
  if (alerts) root.appendChild(alerts);

  if (activeTab === 'overview') {
    root.appendChild(swarmHeader(swarm));
    root.appendChild(overviewView(swarm));
  } else if (activeTab === 'agents') {
    root.appendChild(swarmHeader(swarm));
    root.appendChild(agentsView(swarm));
  } else if (activeTab === 'topology') {
    root.appendChild(swarmHeader(swarm));
    root.appendChild(topologyView(swarm));
  } else if (activeTab === 'activity') {
    root.appendChild(swarmHeader(swarm));
    const card = h('div', { class: 'card' });
    card.appendChild(h('div', { class: 'card-head' }, `<h2>${esc(sObj.activityTitle(swarm.title))}</h2>`));
    card.appendChild(activityList(swarm.activity));
    root.appendChild(card);
  }
  window.scrollTo(0, scrollY);
}

function updateBadge() {
  if (!snapshot) return;
  const sObj = S();
  if (snapshot.ls.connected) {
    badge.className = 'badge badge-ok';
    badge.textContent = `LS ${snapshot.ls.version || ''} · :${snapshot.ls.httpsPort || '?'}`;
    badge.title = sObj.lsConnectedTitle(snapshot.ls.product || '');
  } else {
    badge.className = 'badge badge-warn';
    badge.textContent = sObj.lsDisconnectedBadge;
    badge.title = snapshot.ls.error || sObj.lsDisconnectedTitle;
  }
}

function updateHeaderTitles() {
  const sObj = S();
  const refreshBtn = document.getElementById('btn-refresh');
  if (refreshBtn) {
    refreshBtn.title = sObj.refreshTitle;
    refreshBtn.setAttribute('aria-label', sObj.refreshTitle);
  }
  const panelBtn = document.getElementById('btn-panel');
  if (panelBtn) {
    panelBtn.title = sObj.openPanelTitle;
    panelBtn.setAttribute('aria-label', sObj.openPanelTitle);
  }
}

// ── host messages ────────────────────────────────────
window.addEventListener('message', (ev: MessageEvent) => {
  const msg = ev.data;
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'snapshot') {
    snapshot = msg.snapshot as Snapshot;
    if (snapshot.generatedAt !== lastGeneratedAt) lastGeneratedAt = snapshot.generatedAt;
    if (selectedSwarmId && !snapshot.swarms.some((s) => s.id === selectedSwarmId)) selectedSwarmId = null;
    // Rifresca throttled (5s) dei drawer step lasciati aperti dall'utente.
    for (const [key, ref] of [...openStepDrawers]) {
      if (inFlightSteps.has(key)) continue;
      const cached = stepDrawers.get(key);
      if (cached && Date.now() - cached.fetchedAt < 5000) continue;
      const member = snapshot.swarms.find((s) => s.id === ref.swarmId)?.members.find((m) => m.name === ref.member);
      if (!member || !member.conversationId) {
        openStepDrawers.delete(key);
        continue;
      }
      ref.conversationId = member.conversationId;
      inFlightSteps.add(key);
      post({ type: 'loadSteps', swarmId: ref.swarmId, conversationId: member.conversationId, member: ref.member });
    }
    updateHeaderTitles();
    updateBadge();
    render();
  } else if (msg.type === 'steps') {
    const m = msg as { swarmId: string; member: string; conversationId: string; steps: StepDetail[]; fetchedAt: string };
    stepDrawers.set(`${m.swarmId}:${m.member}`, { fetchedAt: Date.now(), steps: m.steps });
    inFlightSteps.delete(`${m.swarmId}:${m.member}`);
    render();
  } else if (msg.type === 'toast') {
    toast(String(msg.message || ''), msg.level === 'error' ? 'error' : msg.level === 'warn' ? 'warn' : '');
  } else if (msg.type === 'error') {
    toast(String(msg.message || 'error'), 'error');
  }
});

function toast(text: string, cls = '') {
  const el = h('div', { class: `toast ${cls}` }, esc(text));
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 4000);
}

document.getElementById('btn-refresh')?.addEventListener('click', () => post({ type: 'refresh' }));
document.getElementById('btn-panel')?.addEventListener('click', () => post({ type: 'openPanel' }));

const saved = vscode.getState();
if (saved && typeof saved === 'object') {
  if (saved.selectedSwarmId) selectedSwarmId = saved.selectedSwarmId;
  if (saved.activeTab) activeTab = saved.activeTab;
}

post({ type: 'ready' });
render();
