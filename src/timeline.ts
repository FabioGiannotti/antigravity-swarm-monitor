import type { MemberState, MemberView, SwarmAlert, SwarmView, TaskStatus, TaskView } from './model';

export type TimelineWaitKind = 'waiting' | 'blocked' | 'unread' | 'idle_gap';

export interface TimelineTaskSpan {
  id: string;
  title: string;
  status: TaskStatus;
  startMs: number;
  endMs: number;
  durationMs: number;
  estimated?: boolean;
}

export interface TimelineWaitSegment {
  kind: TimelineWaitKind;
  startMs: number;
  endMs: number;
  durationMs: number;
  reason: string;
}

export interface TimelineLane {
  name: string;
  role: string;
  isCoordinator: boolean;
  state: MemberState;
  model?: string;
  activity: string;
  startMs: number;
  endMs: number;
  durationMs: number;
  tasks: TimelineTaskSpan[];
  waitSegments: TimelineWaitSegment[];
  waitMs: number;
  waitRatio: number;
  unread: number;
  errors: number;
  hasAlert: boolean;
  isBottleneck: boolean;
  bottleneckReason?: string;
}

export interface TimelineSummary {
  totalMs: number;
  laneCount: number;
  activeLaneCount: number;
  bottleneckCount: number;
  totalWaitMs: number;
  maxWaitMs: number;
}

export interface TimelineData {
  swarmId: string;
  minMs: number;
  maxMs: number;
  totalMs: number;
  nowMs: number;
  lanes: TimelineLane[];
  summary: TimelineSummary;
}

const HIGH_WAIT_RATIO_THRESHOLD = 0.5;
const MIN_HIGH_WAIT_MS = 1000;

function parseIsoMs(value?: string): number | undefined {
  if (!value) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

function clamp(value: number, min: number, max: number): number {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

function isActiveOrBlockingState(state: MemberState): boolean {
  return state === 'working' || state === 'waiting' || state === 'blocked';
}

function isCoordinatorMember(member: MemberView, swarm: SwarmView): boolean {
  if (swarm.coordinator && member.name === swarm.coordinator) return true;
  if (member.role.toLowerCase() === 'coordinator') return true;
  return member.name.toLowerCase() === 'coordinator';
}

interface Interval {
  startMs: number;
  endMs: number;
}

function mergeIntervals(intervals: Interval[]): Interval[] {
  if (intervals.length === 0) return [];
  const sorted = intervals
    .filter((iv) => iv.endMs > iv.startMs)
    .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  if (sorted.length === 0) return [];

  const merged: Interval[] = [{ startMs: sorted[0].startMs, endMs: sorted[0].endMs }];
  for (let i = 1; i < sorted.length; i++) {
    const prev = merged[merged.length - 1];
    const curr = sorted[i];
    if (curr.startMs <= prev.endMs) {
      prev.endMs = Math.max(prev.endMs, curr.endMs);
    } else {
      merged.push({ startMs: curr.startMs, endMs: curr.endMs });
    }
  }
  return merged;
}

function sumMergedDuration(intervals: Interval[]): number {
  let total = 0;
  for (const iv of mergeIntervals(intervals)) {
    total += iv.endMs - iv.startMs;
  }
  return total;
}

function resolveMemberSpan(
  member: MemberView,
  memberTasks: TaskView[],
  swarmCreatedMs: number | undefined,
  nowMs: number,
): { startMs: number; endMs: number } {
  const parsedStart = parseIsoMs(member.startedAt);
  const parsedLastActivity = parseIsoMs(member.lastActivityAt);
  const parsedLastPost = parseIsoMs(member.lastPostTime);
  const hasElapsed =
    typeof member.elapsedMs === 'number' && Number.isFinite(member.elapsedMs) && member.elapsedMs >= 0;

  let earliestTaskStart: number | undefined;
  let latestTaskEnd: number | undefined;
  for (const t of memberTasks) {
    const ts = parseIsoMs(t.createdAt);
    if (ts !== undefined) {
      earliestTaskStart = earliestTaskStart === undefined ? ts : Math.min(earliestTaskStart, ts);
    }
    const te = parseIsoMs(t.doneAt);
    if (te !== undefined) {
      latestTaskEnd = latestTaskEnd === undefined ? te : Math.max(latestTaskEnd, te);
    }
  }

  let startMs = parsedStart ?? earliestTaskStart ?? swarmCreatedMs ?? nowMs;
  let endMs: number;

  if (hasElapsed) {
    endMs = startMs + (member.elapsedMs as number);
  } else if (isActiveOrBlockingState(member.state)) {
    endMs = Math.max(startMs, nowMs);
  } else {
    endMs = Math.max(startMs, parsedLastActivity ?? parsedLastPost ?? latestTaskEnd ?? startMs);
  }

  if (latestTaskEnd !== undefined && latestTaskEnd > endMs) {
    endMs = latestTaskEnd;
  }
  if (earliestTaskStart !== undefined && parsedStart === undefined && earliestTaskStart < startMs) {
    startMs = earliestTaskStart;
  }

  return { startMs, endMs: Math.max(startMs, endMs) };
}

function buildTaskSpans(
  tasks: TaskView[],
  laneStartMs: number,
  laneEndMs: number,
  nowMs: number,
): TimelineTaskSpan[] {
  const spans: TimelineTaskSpan[] = [];
  for (const task of tasks) {
    const parsedCreated = parseIsoMs(task.createdAt);
    const parsedDone = parseIsoMs(task.doneAt);
    const startMs = parsedCreated ?? laneStartMs;
    let endMs: number;
    let estimated = parsedCreated === undefined;

    if (parsedDone !== undefined) {
      endMs = Math.max(startMs, parsedDone);
    } else if (task.status === 'done') {
      endMs = Math.max(startMs, laneEndMs);
      estimated = true;
    } else {
      endMs = Math.max(startMs, nowMs);
      estimated = true;
    }

    spans.push({
      id: task.id,
      title: task.title,
      status: task.status,
      startMs,
      endMs,
      durationMs: Math.max(0, endMs - startMs),
      estimated: estimated || undefined,
    });
  }

  spans.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs || a.title.localeCompare(b.title));
  return spans;
}

function buildWaitSegments(
  member: MemberView,
  laneStartMs: number,
  laneEndMs: number,
  taskSpans: TimelineTaskSpan[],
): TimelineWaitSegment[] {
  const segments: TimelineWaitSegment[] = [];
  const lastPostMs = parseIsoMs(member.lastPostTime);
  const lastActivityMs = parseIsoMs(member.lastActivityAt);

  // 1. Gaps between assigned tasks
  if (taskSpans.length >= 2) {
    const mergedTasks = mergeIntervals(taskSpans);
    for (let i = 1; i < mergedTasks.length; i++) {
      const gapStart = clamp(mergedTasks[i - 1].endMs, laneStartMs, laneEndMs);
      const gapEnd = clamp(mergedTasks[i].startMs, laneStartMs, laneEndMs);
      if (gapEnd > gapStart) {
        segments.push({
          kind: 'idle_gap',
          startMs: gapStart,
          endMs: gapEnd,
          durationMs: gapEnd - gapStart,
          reason: 'Idle gap between assigned tasks',
        });
      }
    }
  }

  // 2. Waiting or blocked state segment
  if (member.state === 'waiting' || member.state === 'blocked') {
    const latestTaskEnd = taskSpans.length > 0 ? Math.max(...taskSpans.map((t) => t.endMs)) : undefined;
    const rawStart =
      lastPostMs ??
      lastActivityMs ??
      (latestTaskEnd !== undefined && latestTaskEnd < laneEndMs ? latestTaskEnd : laneStartMs);
    const waitStart = clamp(rawStart, laneStartMs, laneEndMs);
    if (laneEndMs > waitStart) {
      segments.push({
        kind: member.state,
        startMs: waitStart,
        endMs: laneEndMs,
        durationMs: laneEndMs - waitStart,
        reason: member.state === 'blocked' ? 'Blocked waiting on dependency or board' : 'Waiting on board messages',
      });
    }
  }

  // 3. Unread board messages segment
  if (member.unread > 0) {
    const rawUnreadStart = lastPostMs ?? lastActivityMs ?? laneStartMs;
    const unreadStart = clamp(rawUnreadStart, laneStartMs, laneEndMs);
    if (laneEndMs > unreadStart) {
      segments.push({
        kind: 'unread',
        startMs: unreadStart,
        endMs: laneEndMs,
        durationMs: laneEndMs - unreadStart,
        reason: `${member.unread} unread board message(s)`,
      });
    }
  }

  segments.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  return segments;
}

function findMemberAlerts(member: MemberView, alerts: SwarmAlert[]): SwarmAlert[] {
  return alerts.filter(
    (a) =>
      (a.member && a.member === member.name) ||
      (member.conversationId && a.conversationId && a.conversationId === member.conversationId),
  );
}

/**
 * Pure computation of Gantt/timeline data for a SwarmView.
 * Zero Node-only imports so it can run in both extension host and webview.
 */
export function buildTimelineData(swarm: SwarmView, nowMs?: number): TimelineData {
  const now = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
  const swarmCreatedMs = parseIsoMs(swarm.createdAt);

  const tasksByAssignee = new Map<string, TaskView[]>();
  for (const task of swarm.tasks) {
    if (!task.assignee) continue;
    const list = tasksByAssignee.get(task.assignee);
    if (list) {
      list.push(task);
    } else {
      tasksByAssignee.set(task.assignee, [task]);
    }
  }

  const lanes: TimelineLane[] = swarm.members.map((member) => {
    const memberTasks = tasksByAssignee.get(member.name) ?? [];
    const { startMs, endMs } = resolveMemberSpan(member, memberTasks, swarmCreatedMs, now);
    const durationMs = Math.max(0, endMs - startMs);
    const tasks = buildTaskSpans(memberTasks, startMs, endMs, now);
    const waitSegments = buildWaitSegments(member, startMs, endMs, tasks);
    const waitMs = Math.min(durationMs, sumMergedDuration(waitSegments));
    const waitRatio = durationMs > 0 ? Math.min(1, waitMs / durationMs) : 0;
    const memberAlerts = findMemberAlerts(member, swarm.alerts ?? []);

    let isBottleneck = false;
    let bottleneckReason: string | undefined;

    if (member.state === 'error' || member.errors > 0) {
      isBottleneck = true;
      bottleneckReason = member.state === 'error' ? 'Agent in error state' : `${member.errors} error(s) recorded`;
    } else if (member.state === 'blocked') {
      isBottleneck = true;
      bottleneckReason = 'Agent blocked';
    } else if (memberAlerts.length > 0) {
      isBottleneck = true;
      bottleneckReason = memberAlerts[0].title;
    } else if (durationMs > 0 && waitRatio >= HIGH_WAIT_RATIO_THRESHOLD && waitMs >= MIN_HIGH_WAIT_MS) {
      isBottleneck = true;
      bottleneckReason = `High board-wait ratio (${Math.round(waitRatio * 100)}%)`;
    }

    return {
      name: member.name,
      role: member.role,
      isCoordinator: isCoordinatorMember(member, swarm),
      state: member.state,
      model: member.modelDisplayName ?? member.model,
      activity: member.activity,
      startMs,
      endMs,
      durationMs,
      tasks,
      waitSegments,
      waitMs,
      waitRatio,
      unread: member.unread,
      errors: member.errors,
      hasAlert: memberAlerts.length > 0,
      isBottleneck,
      bottleneckReason,
    };
  });

  // Sort: coordinator first, then by startMs ascending, then by name ascending
  lanes.sort((a, b) => {
    if (a.isCoordinator !== b.isCoordinator) {
      return a.isCoordinator ? -1 : 1;
    }
    if (a.startMs !== b.startMs) {
      return a.startMs - b.startMs;
    }
    return a.name.localeCompare(b.name);
  });

  // Detect longest active/blocking lane when it strictly leads other lanes
  const activeBlockingLanes = lanes
    .filter((l) => isActiveOrBlockingState(l.state) && l.durationMs > 0)
    .sort((a, b) => b.durationMs - a.durationMs);

  if (activeBlockingLanes.length >= 1 && lanes.length >= 2) {
    const longest = activeBlockingLanes[0];
    const secondDuration = activeBlockingLanes.length >= 2 ? activeBlockingLanes[1].durationMs : 0;
    const strictlyLongest =
      activeBlockingLanes.length >= 2
        ? longest.durationMs > secondDuration
        : lanes.some((l) => l !== longest && !isActiveOrBlockingState(l.state));

    if (strictlyLongest && !longest.isBottleneck) {
      longest.isBottleneck = true;
      longest.bottleneckReason = 'Longest active/blocking lane';
    }
  }

  let minMs = 0;
  let maxMs = 0;
  let hasBounds = false;

  for (const lane of lanes) {
    if (!hasBounds) {
      minMs = lane.startMs;
      maxMs = lane.endMs;
      hasBounds = true;
    } else {
      if (lane.startMs < minMs) minMs = lane.startMs;
      if (lane.endMs > maxMs) maxMs = lane.endMs;
    }
    for (const task of lane.tasks) {
      if (task.startMs < minMs) minMs = task.startMs;
      if (task.endMs > maxMs) maxMs = task.endMs;
    }
  }

  const totalMs = Math.max(0, maxMs - minMs);
  let activeLaneCount = 0;
  let bottleneckCount = 0;
  let totalWaitMs = 0;
  let maxWaitMs = 0;

  for (const lane of lanes) {
    if (isActiveOrBlockingState(lane.state)) activeLaneCount++;
    if (lane.isBottleneck) bottleneckCount++;
    totalWaitMs += lane.waitMs;
    if (lane.waitMs > maxWaitMs) maxWaitMs = lane.waitMs;
  }

  return {
    swarmId: swarm.id,
    minMs,
    maxMs,
    totalMs,
    nowMs: now,
    lanes,
    summary: {
      totalMs,
      laneCount: lanes.length,
      activeLaneCount,
      bottleneckCount,
      totalWaitMs,
      maxWaitMs,
    },
  };
}
