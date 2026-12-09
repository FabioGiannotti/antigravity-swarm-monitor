import {
  activeWorkerMembers,
  hasProblematicSwarmState,
  terminatedHistoryConversations,
  terminatedWorkerMembers,
} from '../batchActions';
import { buildRebriefDraft } from '../boardDraft';
import { extractFirstDiffLine, filterActivity, filterSteps, type ActivityFilterKind, type StepFilterKind } from '../filters';
import { langToLocale, resolveLang, WEBVIEW_STRINGS } from '../i18n';
import { buildTimelineData, type TimelineData } from '../timeline';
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
let activeTab: 'overview' | 'agents' | 'topology' | 'timeline' | 'activity' | 'history' | 'models' | 'settings' = 'overview';
let filterText = '';
let boardDraft = '';
const stepFilters = new Map<string, { kind: StepFilterKind; query: string }>();
let activityFilterKind: ActivityFilterKind = 'all';
let activityFilterQuery = '';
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
  return langToLocale(snapshot?.locale || document.documentElement.lang);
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
  if (m.role !== 'coordinator' && (m.branch || m.workspace)) {
    actions.appendChild(
      btn(sObj.viewDiff, () =>
        post({
          type: 'viewWorkerDiff',
          swarmId: swarm.id,
          agentName: m.name,
          branch: m.branch,
          baseBranch: swarm.branch,
          workspace: m.workspace || swarm.workspace,
        }),
      ),
    );
  }
  if (m.conversationId && isAlive && m.state !== 'working') {
    actions.appendChild(
      btn(sObj.nudge, () => post({ type: 'nudgeAgent', swarmId: swarm.id, conversationId: m.conversationId || '', agentName: m.name })),
    );
  }
  if (m.role !== 'coordinator' && (m.state === 'error' || m.state === 'stopped')) {
    actions.appendChild(
      btn(
        sObj.retryRebrief,
        () => {
          boardDraft = buildRebriefDraft(swarm, m);
          render();
          const inp = document.getElementById('board-post-input') as HTMLInputElement | null;
          if (inp) {
            inp.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
            inp.focus();
            inp.setSelectionRange(inp.value.length, inp.value.length);
          }
          toast(sObj.rebriefDraftReady(m.name));
        },
        'btn-accent',
      ),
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
function populateStepsList(list: HTMLElement, steps: StepDetail[], key: string, workspace?: string): void {
  const sObj = S();
  const state = stepFilters.get(key) || { kind: 'all' as StepFilterKind, query: '' };
  const filtered = filterSteps(steps, state.kind, state.query);
  list.innerHTML = '';
  if (!filtered.length) {
    list.appendChild(h('div', { class: 'faint' }, esc(sObj.noFilteredMatches)));
    return;
  }
  for (const st of filtered) list.appendChild(stepRow(st, workspace));
}

function stepsDrawer(swarm: SwarmView, m: MemberView): HTMLElement {
  const sObj = S();
  const key = `${swarm.id}:${m.name}`;
  const workspace = m.workspace || swarm.workspace;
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

  const state = stepFilters.get(key) || { kind: 'all' as StepFilterKind, query: '' };
  const bar = h('div', { class: 'filter-bar' });
  const chips = h('div', { class: 'filter-chips' });
  const kinds: Array<[StepFilterKind, string]> = [
    ['all', sObj.filterAll],
    ['command', sObj.filterCommands],
    ['edit', sObj.filterEdits],
    ['error', sObj.filterErrors],
  ];
  const list = h('div', { class: 'steps-list' });
  const countEl = h('span', { class: 'faint filter-count' });
  const updateCount = () => {
    const cur = stepFilters.get(key) || { kind: 'all' as StepFilterKind, query: '' };
    const n = filterSteps(cached.steps, cur.kind, cur.query).length;
    countEl.textContent = `${n}/${cached.steps.length}`;
  };

  for (const [k, label] of kinds) {
    const b = h('button', {
      type: 'button',
      class: `filter-chip ${state.kind === k ? 'active' : ''}`,
    }, esc(label));
    b.addEventListener('click', (ev: MouseEvent) => {
      ev.stopPropagation();
      const cur = stepFilters.get(key) || { kind: 'all' as StepFilterKind, query: '' };
      stepFilters.set(key, { kind: k, query: cur.query });
      for (const child of Array.from(chips.children)) child.classList.remove('active');
      b.classList.add('active');
      populateStepsList(list, cached.steps, key, workspace);
      updateCount();
    });
    chips.appendChild(b);
  }

  const input = h('input', {
    class: 'input filter-input-sm',
    'data-step-filter': key,
    placeholder: sObj.stepsFilterPlaceholder,
    'aria-label': sObj.stepsFilterPlaceholder,
  }) as HTMLInputElement;
  input.value = state.query;
  input.addEventListener('input', () => {
    const cur = stepFilters.get(key) || { kind: 'all' as StepFilterKind, query: '' };
    stepFilters.set(key, { kind: cur.kind, query: input.value });
    populateStepsList(list, cached.steps, key, workspace);
    updateCount();
  });

  bar.appendChild(chips);
  bar.appendChild(input);
  bar.appendChild(countEl);
  wrap.appendChild(bar);

  updateCount();
  populateStepsList(list, cached.steps, key, workspace);
  wrap.appendChild(list);
  return wrap;
}

function stepRow(st: StepDetail, workspace?: string): HTMLElement {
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
    if (st.diffFile) {
      const fileBtn = h(
        'button',
        {
          type: 'button',
          class: 'diff-file diff-file-link',
          title: sObj.openFileTitle(st.diffFile),
        },
        esc(st.diffFile),
      );
      const line = extractFirstDiffLine(st.diff);
      fileBtn.addEventListener('click', (ev: MouseEvent) => {
        ev.stopPropagation();
        post({ type: 'openFile', path: st.diffFile as string, workspace, line });
      });
      diff.appendChild(fileBtn);
    }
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

function activityList(events: ActivityEvent[], limit?: number, emptyMsg?: string): HTMLElement {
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
  if (!wrap.childElementCount) wrap.appendChild(h('div', { class: 'empty' }, `<div class="big">⏱</div><div>${esc(emptyMsg || sObj.noRecentEvents)}</div>`));
  return wrap;
}

function activityView(swarm: SwarmView): HTMLElement {
  const sObj = S();
  const card = h('div', { class: 'card' });
  const head = h('div', { class: 'card-head' });
  head.appendChild(h('h2', {}, esc(sObj.activityTitle(swarm.title))));
  const countEl = h('span', { class: 'faint' });
  head.appendChild(countEl);
  card.appendChild(head);

  const bar = h('div', { class: 'filter-bar' });
  const chips = h('div', { class: 'filter-chips' });
  const kinds: Array<[ActivityFilterKind, string]> = [
    ['all', sObj.filterAll],
    ['board', sObj.filterBoard],
    ['tool', sObj.filterTools],
    ['planner', sObj.filterPlanner],
    ['error', sObj.filterErrors],
  ];
  const host = h('div');
  const renderList = () => {
    const filtered = filterActivity(swarm.activity, activityFilterKind, activityFilterQuery);
    countEl.textContent = `${filtered.length}/${swarm.activity.length}`;
    host.innerHTML = '';
    const emptyMsg = swarm.activity.length ? sObj.noFilteredMatches : sObj.noRecentEvents;
    host.appendChild(activityList(filtered, undefined, emptyMsg));
  };

  for (const [k, label] of kinds) {
    const b = h('button', {
      type: 'button',
      class: `filter-chip ${activityFilterKind === k ? 'active' : ''}`,
    }, esc(label));
    b.addEventListener('click', () => {
      activityFilterKind = k;
      for (const child of Array.from(chips.children)) child.classList.remove('active');
      b.classList.add('active');
      renderList();
    });
    chips.appendChild(b);
  }

  const input = h('input', {
    id: 'activity-filter',
    class: 'input filter-input-sm',
    placeholder: sObj.activityFilterPlaceholder,
    'aria-label': sObj.activityFilterPlaceholder,
  }) as HTMLInputElement;
  input.value = activityFilterQuery;
  input.addEventListener('input', () => {
    activityFilterQuery = input.value;
    renderList();
  });

  bar.appendChild(chips);
  bar.appendChild(input);
  card.appendChild(bar);
  renderList();
  card.appendChild(host);
  return card;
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

  const activeIds = swarm.members
    .filter((m) => m.state !== 'killed' && m.state !== 'stopped' && m.state !== 'done' && m.conversationId)
    .map((m) => m.conversationId as string);
  const activeCount = activeIds.length;
  const activeWorkers = activeWorkerMembers(swarm);
  const terminatedWorkers = terminatedWorkerMembers(swarm);
  const actions = h('div', { class: 'agent-actions' });
  actions.appendChild(
    btn(
      sObj.stopActiveWorkersBtn(activeWorkers.length),
      () => {
        if (activeWorkers.length) {
          post({
            type: 'stopActiveWorkers',
            swarmId: swarm.id,
            conversationIds: activeWorkers.map((m) => m.conversationId as string),
            agentNames: activeWorkers.map((m) => m.name),
          });
        } else {
          toast(sObj.noActiveWorkersSwarm);
        }
      },
      hasProblematicSwarmState(swarm) ? 'btn-danger' : '',
      activeWorkers.length === 0,
      sObj.noActiveWorkersSwarm,
    ),
  );
  actions.appendChild(
    btn(
      sObj.stopAllSwarmAgents(activeCount),
      () => {
        if (activeIds.length) {
          post({ type: 'cancelSwarm', swarmId: swarm.id, conversationIds: activeIds });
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
      sObj.cleanupTerminatedWorkersBtn(terminatedWorkers.length),
      () => {
        if (terminatedWorkers.length) {
          post({
            type: 'cleanupTerminatedWorkers',
            swarmId: swarm.id,
            conversationIds: terminatedWorkers.map((m) => m.conversationId as string),
          });
        } else {
          toast(sObj.noTerminatedWorkersSwarm);
        }
      },
      'btn-danger',
      terminatedWorkers.length === 0,
      sObj.noTerminatedWorkersSwarm,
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
  actions.appendChild(
    btn(sObj.exportReport, () => post({ type: 'exportReport', swarmId: swarm.id })),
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
    id: 'board-post-input',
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
  const head = h('div', { class: 'alerts-head' });
  head.appendChild(h('span', {}, `⚠ ${esc(sObj.alertsTitle)}`));
  const activeWorkers = activeWorkerMembers(swarm);
  if (activeWorkers.length > 1) {
    head.appendChild(
      btn(
        sObj.stopActiveWorkersBtn(activeWorkers.length),
        () =>
          post({
            type: 'stopActiveWorkers',
            swarmId: swarm.id,
            conversationIds: activeWorkers.map((m) => m.conversationId as string),
            agentNames: activeWorkers.map((m) => m.name),
          }),
        'btn-danger',
      ),
    );
  }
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
  const terminatedGlobal = terminatedHistoryConversations(snapshot?.history || []);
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
      sObj.cleanupTerminatedGlobalBtn(terminatedGlobal.length),
      () => post({ type: 'cleanupTerminatedGlobal' }),
      'btn-danger',
      terminatedGlobal.length === 0,
      sObj.noTerminatedGlobal,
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
    ['timeline', sObj.tabTimeline, currentSwarm()?.members.length ?? null],
    ['activity', sObj.tabActivity, currentSwarm()?.activity.length ?? 0],
    ['history', sObj.tabHistory, snapshot?.history.length ?? 0],
    ['models', sObj.tabModels, snapshot?.models.length ?? 0],
    ['settings', sObj.tabSettings, null],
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

function settingsView(): HTMLElement {
  const sObj = S();
  const cfg = snapshot?.settings || {
    language: 'auto',
    pollInterval: 3000,
    showIdleSwarms: true,
    maxHistoryItems: 200,
    notifyOn: ['error', 'stalled'],
    geminiHome: '',
    openConversationCommands: [],
  };

  const card = h('div', { class: 'card' });
  const head = h('div', { class: 'card-head' });
  head.appendChild(h('h2', {}, esc(sObj.settingsTitle)));
  head.appendChild(h('span', { class: 'faint' }, esc(sObj.settingsHint)));
  card.appendChild(head);

  const form = h('div', { class: 'settings-form' });

  const makeRow = (label: string, control: HTMLElement, sub?: string) => {
    const row = h('div', { class: 'settings-row' });
    const left = h('div', { class: 'settings-label' });
    left.appendChild(h('div', { class: 'settings-label-text' }, esc(label)));
    if (sub) left.appendChild(h('div', { class: 'faint settings-sub' }, esc(sub)));
    row.appendChild(left);
    const right = h('div', { class: 'settings-control' });
    right.appendChild(control);
    row.appendChild(right);
    form.appendChild(row);
  };

  // Language
  const langSelect = h('select', { class: 'input settings-input', 'aria-label': sObj.settingsLanguage }) as HTMLSelectElement;
  const langOptions: Array<[string, string]> = [
    ['auto', sObj.settingsLanguageAuto],
    ['it', 'Italiano'],
    ['en', 'English'],
    ['es', 'Español'],
    ['fr', 'Français'],
    ['de', 'Deutsch'],
  ];
  for (const [val, text] of langOptions) {
    const opt = document.createElement('option');
    opt.value = val;
    opt.textContent = text;
    if ((cfg.language || 'auto') === val) opt.selected = true;
    langSelect.appendChild(opt);
  }
  langSelect.addEventListener('change', () => {
    post({ type: 'updateConfig', key: 'language', value: langSelect.value });
  });
  makeRow(sObj.settingsLanguage, langSelect, sObj.settingsEffectiveLanguage(resolveLang(snapshot?.locale)));

  // Poll interval
  const pollInput = h('input', {
    type: 'number',
    class: 'input settings-input',
    min: '1500',
    step: '500',
    'aria-label': sObj.settingsPollInterval,
  }) as HTMLInputElement;
  pollInput.value = String(cfg.pollInterval ?? 3000);
  pollInput.addEventListener('change', () => {
    const val = Math.max(1500, Number(pollInput.value) || 3000);
    pollInput.value = String(val);
    post({ type: 'updateConfig', key: 'pollInterval', value: val });
  });
  makeRow(sObj.settingsPollInterval, pollInput);

  // Show idle swarms
  const idleCheck = h('input', {
    type: 'checkbox',
    class: 'settings-checkbox',
    'aria-label': sObj.settingsShowIdleSwarms,
  }) as HTMLInputElement;
  idleCheck.checked = cfg.showIdleSwarms !== false;
  idleCheck.addEventListener('change', () => {
    post({ type: 'updateConfig', key: 'showIdleSwarms', value: idleCheck.checked });
  });
  makeRow(sObj.settingsShowIdleSwarms, idleCheck);

  // Max history items
  const histInput = h('input', {
    type: 'number',
    class: 'input settings-input',
    min: '10',
    max: '2000',
    step: '10',
    'aria-label': sObj.settingsMaxHistoryItems,
  }) as HTMLInputElement;
  histInput.value = String(cfg.maxHistoryItems ?? 200);
  histInput.addEventListener('change', () => {
    const val = Math.max(10, Math.min(2000, Number(histInput.value) || 200));
    histInput.value = String(val);
    post({ type: 'updateConfig', key: 'maxHistoryItems', value: val });
  });
  makeRow(sObj.settingsMaxHistoryItems, histInput);

  // Notify on
  const notifyWrap = h('div', { class: 'settings-checks' });
  const notifyChoices: Array<[string, string]> = [
    ['error', sObj.settingsNotifyError],
    ['stalled', sObj.settingsNotifyStalled],
    ['done', sObj.settingsNotifyDone],
  ];
  const currentNotify = new Set(cfg.notifyOn || []);
  const notifyBoxes: Array<{ key: string; el: HTMLInputElement }> = [];
  for (const [key, label] of notifyChoices) {
    const lbl = h('label', { class: 'settings-check-item' });
    const cb = h('input', { type: 'checkbox' }) as HTMLInputElement;
    cb.checked = currentNotify.has(key);
    cb.addEventListener('change', () => {
      const next = notifyBoxes.filter((b) => b.el.checked).map((b) => b.key);
      post({ type: 'updateConfig', key: 'notifyOn', value: next });
    });
    notifyBoxes.push({ key, el: cb });
    lbl.appendChild(cb);
    lbl.appendChild(document.createTextNode(label));
    notifyWrap.appendChild(lbl);
  }
  makeRow(sObj.settingsNotifyOn, notifyWrap);

  // Gemini home
  const homeInput = h('input', {
    type: 'text',
    class: 'input settings-input',
    placeholder: sObj.settingsGeminiHomePlaceholder,
    'aria-label': sObj.settingsGeminiHome,
  }) as HTMLInputElement;
  homeInput.value = cfg.geminiHome || '';
  homeInput.addEventListener('change', () => {
    post({ type: 'updateConfig', key: 'geminiHome', value: homeInput.value.trim() });
  });
  makeRow(sObj.settingsGeminiHome, homeInput);

  // Open conversation commands
  const cmdsInput = h('input', {
    type: 'text',
    class: 'input settings-input',
    placeholder: sObj.settingsOpenConversationCommandsPlaceholder,
    'aria-label': sObj.settingsOpenConversationCommands,
  }) as HTMLInputElement;
  cmdsInput.value = (cfg.openConversationCommands || []).join(', ');
  cmdsInput.addEventListener('change', () => {
    const next = cmdsInput.value
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean);
    post({ type: 'updateConfig', key: 'openConversationCommands', value: next });
  });
  makeRow(sObj.settingsOpenConversationCommands, cmdsInput);

  card.appendChild(form);

  const actions = h('div', { class: 'settings-actions' });
  actions.appendChild(btn(sObj.settingsRunDoctor, () => post({ type: 'runDoctor' })));
  card.appendChild(actions);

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
  const maxCols = 6;
  const numRows = n > maxCols ? Math.ceil(n / maxCols) : 1;
  const perRow = numRows > 1 ? Math.ceil(n / numRows) : n;
  const firstRowY = 172;
  const rowGap = 92;
  const svgHeight = Math.max(250, firstRowY + (numRows - 1) * rowGap + 74);
  svg.setAttribute('viewBox', `0 0 760 ${svgHeight}`);

  const coordNode: TopoNode = {
    name: coordKey,
    member: coord || null,
    x: 380,
    y: 52,
    r: 24,
    ghost: !coord,
  };
  const nodes: TopoNode[] = [coordNode];

  for (let rowIdx = 0; rowIdx < numRows; rowIdx++) {
    const start = rowIdx * perRow;
    const slice = rowNames.slice(start, start + perRow);
    const count = slice.length;
    const spacing = count > 1 ? Math.min(110, 620 / (count - 1)) : 0;
    const stagger = numRows > 1 && rowIdx % 2 === 1 && count === perRow ? Math.min(26, spacing * 0.25) : 0;
    const x0 = 380 - (spacing * (count - 1)) / 2 + stagger;
    const y = firstRowY + rowIdx * rowGap;
    slice.forEach((name, i) => {
      const member = byName.get(name) || null;
      nodes.push({
        name,
        member,
        x: count === 1 ? 380 + stagger : x0 + i * spacing,
        y,
        r: member ? 22 : 16,
        ghost: !member,
      });
    });
  }

  const nodeAt = (name: string): TopoNode | undefined => nodes.find((nd) => nd.name === name);

  const defs = document.createElementNS(NS, 'defs');
  const shadow = document.createElementNS(NS, 'filter');
  shadow.setAttribute('id', 'topo-node-shadow');
  shadow.setAttribute('x', '-30%');
  shadow.setAttribute('y', '-30%');
  shadow.setAttribute('width', '160%');
  shadow.setAttribute('height', '160%');
  const feDrop = document.createElementNS(NS, 'feDropShadow');
  feDrop.setAttribute('dx', '0');
  feDrop.setAttribute('dy', '2');
  feDrop.setAttribute('stdDeviation', '2.5');
  feDrop.setAttribute('flood-color', '#000');
  feDrop.setAttribute('flood-opacity', '0.32');
  shadow.appendChild(feDrop);
  defs.appendChild(shadow);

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
    const dx = nd.x - coordNode.x;
    const dy = nd.y - coordNode.y;
    const dist = Math.hypot(dx, dy) || 1;
    const ux = dx / dist;
    const uy = dy / dist;
    const line = document.createElementNS(NS, 'line');
    line.setAttribute('x1', String(coordNode.x + ux * (coordNode.r + 4)));
    line.setAttribute('y1', String(coordNode.y + uy * (coordNode.r + 4)));
    line.setAttribute('x2', String(nd.x - ux * (nd.r + 4)));
    line.setAttribute('y2', String(nd.y - uy * (nd.r + 4)));
    line.setAttribute('class', 'topo-base');
    svg.appendChild(line);
  }

  // Archi dai messaggi recenti della board (aggregati per coppia).
  const edges = aggregateTopologyEdges(swarm);
  const edgeDirSet = new Set(edges.map((e) => `${e.from}>${e.to}`));
  const pairCount = new Map<string, number>();
  edges.forEach((e) => {
    const a = nodeAt(e.from);
    const b = nodeAt(e.to);
    if (!a || !b || a === b) return;
    const kind = e.kinds.has('brief') ? 'brief' : e.kinds.has('done') ? 'done' : 'message';
    const pairKey = `${a.name}>${b.name}`;
    const offsetIdx = pairCount.get(pairKey) || 0;
    pairCount.set(pairKey, offsetIdx + 1);
    const hasReverse = edgeDirSet.has(`${b.name}>${a.name}`);

    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const dist = Math.hypot(dx, dy) || 1;
    const ux = dx / dist;
    const uy = dy / dist;
    const nx = -uy;
    const ny = ux;

    const sx = a.x + ux * (a.r + 3);
    const sy = a.y + uy * (a.r + 3);
    const ex = b.x - ux * (b.r + 6);
    const ey = b.y - uy * (b.r + 6);

    const sameRow = Math.abs(a.y - b.y) < 4;
    let curve = (hasReverse ? 28 : 14) + offsetIdx * 14;
    if (sameRow) {
      curve = (hasReverse ? 34 : 30) + offsetIdx * 14;
      // Single-direction same-row edges arch upward clear of labels below nodes.
      if (!hasReverse && ny > 0) curve = -curve;
    }

    const cx = (sx + ex) / 2 + nx * curve;
    const cy = (sy + ey) / 2 + ny * curve;
    const d = `M ${sx.toFixed(1)} ${sy.toFixed(1)} Q ${cx.toFixed(1)} ${cy.toFixed(1)} ${ex.toFixed(1)} ${ey.toFixed(1)}`;

    const isFlowing =
      kind === 'brief' &&
      (coordNode.member?.state === 'working' || b.member?.state === 'working' || a.member?.state === 'working');

    const path = document.createElementNS(NS, 'path');
    path.setAttribute('d', d);
    path.setAttribute('class', `topo-edge edge-${kind}${isFlowing ? ' edge-flowing' : ''}`);
    path.setAttribute('marker-end', `url(#topo-arrow-${kind})`);
    const edgeTitle = document.createElementNS(NS, 'title');
    edgeTitle.textContent = `${e.from} → ${e.to} (${e.count}× ${[...e.kinds].join(', ')})`;
    path.appendChild(edgeTitle);
    svg.appendChild(path);

    if (e.count > 1) {
      // True quadratic Bezier midpoint: B(0.5) = 0.25*P0 + 0.5*P1 + 0.25*P2
      const bx = 0.25 * sx + 0.5 * cx + 0.25 * ex;
      const by = 0.25 * sy + 0.5 * cy + 0.25 * ey;
      const labelText = `×${e.count}`;
      const pillW = Math.max(20, labelText.length * 6.5 + 8);

      const badgeG = document.createElementNS(NS, 'g');
      badgeG.setAttribute('class', 'topo-edge-badge');

      const pill = document.createElementNS(NS, 'rect');
      pill.setAttribute('class', `topo-edge-pill edge-pill-${kind}`);
      pill.setAttribute('x', (bx - pillW / 2).toFixed(1));
      pill.setAttribute('y', (by - 8).toFixed(1));
      pill.setAttribute('width', pillW.toFixed(1));
      pill.setAttribute('height', '16');
      pill.setAttribute('rx', '8');
      badgeG.appendChild(pill);

      const mid = document.createElementNS(NS, 'text');
      mid.setAttribute('x', bx.toFixed(1));
      mid.setAttribute('y', by.toFixed(1));
      mid.setAttribute('dy', '0.35em');
      mid.setAttribute('class', 'topo-edge-count');
      mid.textContent = labelText;
      badgeG.appendChild(mid);

      svg.appendChild(badgeG);
    }
  });
  if (!edges.length) {
    const sObj = S();
    const t = document.createElementNS(NS, 'text');
    t.setAttribute('x', '380');
    t.setAttribute('y', String(Math.round(svgHeight / 2)));
    t.setAttribute('class', 'topo-empty');
    t.setAttribute('text-anchor', 'middle');
    t.textContent = sObj.topologyNoEdges;
    svg.appendChild(t);
  }

  // Nodi (dopo gli archi, sopra).
  for (const nd of nodes) {
    const state = nd.member ? nd.member.state : 'unknown';
    const isCoord = nd === coordNode;
    const g = document.createElementNS(NS, 'g');
    g.setAttribute('transform', `translate(${nd.x}, ${nd.y})`);
    g.setAttribute('class', `topo-node state-${state}${nd.ghost ? ' ghost' : ''}${isCoord ? ' is-coord' : ''}`);

    const tip = document.createElementNS(NS, 'title');
    if (nd.member) {
      const m = nd.member;
      const lines = [`${m.name} (${m.role})`, `State: ${m.state}`];
      if (m.activity) lines.push(`Activity: ${m.activity}`);
      if (m.elapsedMs && m.elapsedMs > 0) lines.push(`Elapsed: ${fmtDuration(m.elapsedMs)}`);
      if (m.tokens) lines.push(`Tokens: ${fmtTokens(m.tokens.input + m.tokens.output)}`);
      if (m.taskTitle) lines.push(`Task: ${m.taskTitle}`);
      if (m.unread > 0) lines.push(`Unread: ${m.unread}`);
      tip.textContent = lines.join('\n');
    } else {
      tip.textContent = `${nd.name} (external)`;
    }
    g.appendChild(tip);

    if (state === 'working') {
      const ring = document.createElementNS(NS, 'circle');
      ring.setAttribute('class', 'pulse-ring');
      ring.setAttribute('r', String(nd.r));
      g.appendChild(ring);
    }
    if (isCoord) {
      const outer = document.createElementNS(NS, 'circle');
      outer.setAttribute('class', 'coord-ring');
      outer.setAttribute('r', String(nd.r + 5));
      g.appendChild(outer);

      const crown = document.createElementNS(NS, 'path');
      crown.setAttribute('class', 'coord-crown');
      crown.setAttribute('d', `M -7 ${-nd.r - 8} L -9 ${-nd.r - 15} L -3 ${-nd.r - 11} L 0 ${-nd.r - 16} L 3 ${-nd.r - 11} L 9 ${-nd.r - 15} L 7 ${-nd.r - 8} Z`);
      g.appendChild(crown);
    }

    const c = document.createElementNS(NS, 'circle');
    c.setAttribute('class', 'node-circle');
    c.setAttribute('r', String(nd.r));
    c.setAttribute('filter', 'url(#topo-node-shadow)');
    g.appendChild(c);

    const init = document.createElementNS(NS, 'text');
    init.setAttribute('class', 'node-initials');
    init.setAttribute('text-anchor', 'middle');
    init.setAttribute('dy', '0.35em');
    init.textContent = nd.ghost ? '·' : initials(nd.member!.name);
    g.appendChild(init);

    if (nd.member && nd.member.unread > 0) {
      const bx = nd.r * 0.72;
      const by = -nd.r * 0.72;
      const unreadText = nd.member.unread > 99 ? '99+' : String(nd.member.unread);
      const bw = Math.max(15, unreadText.length * 6 + 7);
      const badge = document.createElementNS(NS, 'rect');
      badge.setAttribute('class', 'topo-unread-bg');
      badge.setAttribute('x', (bx - bw / 2).toFixed(1));
      badge.setAttribute('y', (by - 7.5).toFixed(1));
      badge.setAttribute('width', bw.toFixed(1));
      badge.setAttribute('height', '15');
      badge.setAttribute('rx', '7.5');
      g.appendChild(badge);

      const bText = document.createElementNS(NS, 'text');
      bText.setAttribute('class', 'topo-unread-text');
      bText.setAttribute('x', bx.toFixed(1));
      bText.setAttribute('y', by.toFixed(1));
      bText.setAttribute('dy', '0.35em');
      bText.textContent = unreadText;
      g.appendChild(bText);
    }

    const label = document.createElementNS(NS, 'text');
    label.setAttribute('class', 'node-label');
    label.setAttribute('text-anchor', 'middle');
    label.setAttribute('y', String(nd.r + 14));
    label.textContent = nd.ghost ? nd.name : nd.member!.name;
    g.appendChild(label);

    const sublabel = document.createElementNS(NS, 'text');
    sublabel.setAttribute('class', 'node-sublabel');
    sublabel.setAttribute('text-anchor', 'middle');
    sublabel.setAttribute('y', String(nd.r + 26));
    if (nd.member) {
      const m = nd.member;
      sublabel.textContent = m.elapsedMs && m.elapsedMs > 0 ? `${m.state} · ${fmtDuration(m.elapsedMs)}` : m.state;
    } else {
      sublabel.textContent = 'external';
    }
    g.appendChild(sublabel);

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

function fmtAxisOffset(ms: number): string {
  if (ms <= 0) return '0s';
  return `+${fmtDuration(ms)}`;
}

function buildTimelineSvg(swarm: SwarmView, data: TimelineData): SVGSVGElement {
  const NS = 'http://www.w3.org/2000/svg';
  const sObj = S();
  const width = 760;
  const labelW = 150;
  const plotX = 156;
  const plotW = 580;
  const topPad = 34;
  const laneH = 36;
  const height = Math.max(120, topPad + data.lanes.length * laneH + 14);

  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  svg.setAttribute('class', 'tl-svg');
  svg.setAttribute('role', 'img');

  if (data.lanes.length === 0) {
    const empty = document.createElementNS(NS, 'text');
    empty.setAttribute('x', String(width / 2));
    empty.setAttribute('y', String(height / 2));
    empty.setAttribute('class', 'tl-empty');
    empty.setAttribute('text-anchor', 'middle');
    empty.textContent = sObj.timelineEmpty;
    svg.appendChild(empty);
    return svg;
  }

  const spanMs = Math.max(1, data.totalMs);
  const toX = (ms: number): number => plotX + ((ms - data.minMs) / spanMs) * plotW;

  // Time axis + gridlines
  const axisY = 24;
  const axisLine = document.createElementNS(NS, 'line');
  axisLine.setAttribute('x1', String(plotX));
  axisLine.setAttribute('y1', String(axisY));
  axisLine.setAttribute('x2', String(plotX + plotW));
  axisLine.setAttribute('y2', String(axisY));
  axisLine.setAttribute('class', 'tl-axis-line');
  svg.appendChild(axisLine);

  const tickCount = 5;
  for (let i = 0; i < tickCount; i++) {
    const frac = i / (tickCount - 1);
    const x = plotX + frac * plotW;
    const offsetMs = Math.round(frac * data.totalMs);

    const grid = document.createElementNS(NS, 'line');
    grid.setAttribute('x1', String(x));
    grid.setAttribute('y1', String(axisY));
    grid.setAttribute('x2', String(x));
    grid.setAttribute('y2', String(height - 8));
    grid.setAttribute('class', 'tl-grid-line');
    svg.appendChild(grid);

    const tickText = document.createElementNS(NS, 'text');
    tickText.setAttribute('x', String(x));
    tickText.setAttribute('y', '15');
    tickText.setAttribute('class', 'tl-axis-label');
    tickText.setAttribute('text-anchor', i === 0 ? 'start' : i === tickCount - 1 ? 'end' : 'middle');
    tickText.textContent = fmtAxisOffset(offsetMs);
    svg.appendChild(tickText);
  }

  // Lanes
  data.lanes.forEach((lane, idx) => {
    const y = topPad + idx * laneH;
    const g = document.createElementNS(NS, 'g');
    g.setAttribute('class', `tl-lane state-${lane.state}${lane.isBottleneck ? ' is-bottleneck' : ''}`);
    g.style.cursor = 'pointer';

    const title = document.createElementNS(NS, 'title');
    const waitPct = Math.round(lane.waitRatio * 100);
    const parts = [
      `${lane.name} (${lane.state})`,
      `Duration: ${fmtDuration(lane.durationMs)}`,
      `${sObj.timelineWaitLabel}: ${fmtDuration(lane.waitMs)} (${waitPct}%)`,
      `${sObj.timelineTasksLabel}: ${lane.tasks.length}`,
    ];
    if (lane.bottleneckReason) parts.push(`⚠ ${lane.bottleneckReason}`);
    title.textContent = parts.join(' · ');
    g.appendChild(title);

    const bg = document.createElementNS(NS, 'rect');
    bg.setAttribute('x', '4');
    bg.setAttribute('y', String(y + 1));
    bg.setAttribute('width', String(width - 8));
    bg.setAttribute('height', String(laneH - 4));
    bg.setAttribute('rx', '5');
    bg.setAttribute('class', `tl-lane-bg${idx % 2 === 1 ? ' alt' : ''}`);
    g.appendChild(bg);

    const displayName = lane.name.length > 17 ? `${lane.name.slice(0, 16)}…` : lane.name;
    const nameEl = document.createElementNS(NS, 'text');
    nameEl.setAttribute('x', '10');
    nameEl.setAttribute('y', String(y + 15));
    nameEl.setAttribute('class', 'tl-lane-name');
    nameEl.textContent = displayName;
    g.appendChild(nameEl);

    const subEl = document.createElementNS(NS, 'text');
    subEl.setAttribute('x', '10');
    subEl.setAttribute('y', String(y + 27));
    subEl.setAttribute('class', `tl-lane-sub${lane.isBottleneck ? ' bottleneck' : ''}`);
    if (lane.isBottleneck) {
      subEl.textContent = `⚠ ${sObj.timelineBottleneckBadge}`;
    } else if (lane.isCoordinator) {
      subEl.textContent = `${sObj.timelineCoordTag} · ${fmtDuration(lane.durationMs)}`;
    } else {
      subEl.textContent = `${lane.state} · ${fmtDuration(lane.durationMs)}`;
    }
    g.appendChild(subEl);

    // Clip/bound bar within plot area
    const barX = Math.max(plotX, Math.min(plotX + plotW - 4, toX(lane.startMs)));
    const barEndX = Math.max(barX + 4, Math.min(plotX + plotW, toX(lane.endMs)));
    const barW = Math.max(4, barEndX - barX);

    const execBar = document.createElementNS(NS, 'rect');
    execBar.setAttribute('x', String(barX));
    execBar.setAttribute('y', String(y + 6));
    execBar.setAttribute('width', String(barW));
    execBar.setAttribute('height', '15');
    execBar.setAttribute('rx', '4');
    execBar.setAttribute('class', `tl-exec-bar state-${lane.state}`);
    g.appendChild(execBar);

    // Board-wait / idle segments
    for (const seg of lane.waitSegments) {
      const sx = Math.max(plotX, Math.min(plotX + plotW - 2, toX(seg.startMs)));
      const ex = Math.max(sx + 2, Math.min(plotX + plotW, toX(seg.endMs)));
      const sw = Math.max(2, ex - sx);
      const waitRect = document.createElementNS(NS, 'rect');
      waitRect.setAttribute('x', String(sx));
      waitRect.setAttribute('y', String(y + 6));
      waitRect.setAttribute('width', String(sw));
      waitRect.setAttribute('height', '15');
      waitRect.setAttribute('rx', '2');
      waitRect.setAttribute('class', `tl-wait-seg kind-${seg.kind}`);
      const segTitle = document.createElementNS(NS, 'title');
      segTitle.textContent = `${seg.kind}: ${fmtDuration(seg.durationMs)}${seg.reason ? ` (${seg.reason})` : ''}`;
      waitRect.appendChild(segTitle);
      g.appendChild(waitRect);
    }

    // Task spans along bottom of lane
    for (const t of lane.tasks) {
      const tx = Math.max(plotX, Math.min(plotX + plotW - 3, toX(t.startMs)));
      const tex = Math.max(tx + 3, Math.min(plotX + plotW, toX(t.endMs)));
      const tw = Math.max(3, tex - tx);
      const taskRect = document.createElementNS(NS, 'rect');
      taskRect.setAttribute('x', String(tx));
      taskRect.setAttribute('y', String(y + 24));
      taskRect.setAttribute('width', String(tw));
      taskRect.setAttribute('height', '4');
      taskRect.setAttribute('rx', '2');
      taskRect.setAttribute('class', `tl-task-bar status-${t.status}`);
      const taskTitle = document.createElementNS(NS, 'title');
      taskTitle.textContent = `${t.title} (${t.status} · ${fmtDuration(t.durationMs)})`;
      taskRect.appendChild(taskTitle);
      g.appendChild(taskRect);
    }

    // Bottleneck highlight border on execution bar
    if (lane.isBottleneck) {
      const bnBorder = document.createElementNS(NS, 'rect');
      bnBorder.setAttribute('x', String(barX - 1));
      bnBorder.setAttribute('y', String(y + 5));
      bnBorder.setAttribute('width', String(barW + 2));
      bnBorder.setAttribute('height', '17');
      bnBorder.setAttribute('rx', '5');
      bnBorder.setAttribute('class', 'tl-bottleneck-ring');
      g.appendChild(bnBorder);
    }

    // Suppress unused variable warning for labelW by keeping layout explicit
    void labelW;

    g.addEventListener('click', () => {
      activeTab = 'agents';
      expanded.add(`${swarm.id}:${lane.name}`);
      vscode.setState({ selectedSwarmId, activeTab });
      render();
    });

    svg.appendChild(g);
  });

  return svg;
}

function timelineView(swarm: SwarmView): HTMLElement {
  const sObj = S();
  const data = buildTimelineData(swarm);
  const card = h('div', { class: 'card tl-card' });
  const head = h('div', { class: 'card-head' });
  head.appendChild(h('h2', {}, esc(sObj.timelineTitle)));
  head.appendChild(h('span', { class: 'faint' }, esc(sObj.timelineHint)));
  card.appendChild(head);

  const summary = h(
    'div',
    { class: 'tl-summary' },
    esc(
      sObj.timelineSummary(
        fmtDuration(data.summary.totalMs),
        fmtDuration(data.summary.totalWaitMs),
        data.summary.bottleneckCount,
      ),
    ),
  );
  card.appendChild(summary);
  card.appendChild(buildTimelineSvg(swarm, data));

  const legend = h('div', { class: 'topo-legend tl-legend' });
  for (const [cls, label] of [
    ['swatch-tl-working', sObj.timelineLegendWorking],
    ['swatch-tl-done', sObj.timelineLegendDone],
    ['swatch-tl-wait', sObj.timelineLegendWait],
    ['swatch-tl-task', sObj.timelineLegendTask],
    ['swatch-tl-bottleneck', sObj.timelineLegendBottleneck],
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
  const activeId = activeEl?.id || '';
  const activeStepFilter = activeEl?.getAttribute?.('data-step-filter') || '';
  const selStart = activeEl && 'selectionStart' in activeEl ? activeEl.selectionStart : null;
  const selEnd = activeEl && 'selectionEnd' in activeEl ? activeEl.selectionEnd : null;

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
    if (activeId === 'history-filter') {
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
  if (activeTab === 'settings') {
    root.appendChild(settingsView());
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
  } else if (activeTab === 'timeline') {
    root.appendChild(swarmHeader(swarm));
    root.appendChild(timelineView(swarm));
  } else if (activeTab === 'activity') {
    root.appendChild(swarmHeader(swarm));
    root.appendChild(activityView(swarm));
  }
  if (activeId === 'activity-filter') {
    const nextAct = document.getElementById('activity-filter') as HTMLInputElement | null;
    if (nextAct) {
      nextAct.focus();
      if (selStart !== null && selEnd !== null) nextAct.setSelectionRange(selStart, selEnd);
    }
  } else if (activeStepFilter) {
    const escAttr = activeStepFilter.replace(/"/g, '\\"');
    const nextStep = root.querySelector(`[data-step-filter="${escAttr}"]`) as HTMLInputElement | null;
    if (nextStep) {
      nextStep.focus();
      if (selStart !== null && selEnd !== null) nextStep.setSelectionRange(selStart, selEnd);
    }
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
    if (snapshot.locale) document.documentElement.lang = resolveLang(snapshot.locale);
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
