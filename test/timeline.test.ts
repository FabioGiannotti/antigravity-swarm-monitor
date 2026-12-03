import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildTimelineData } from '../src/timeline';
import type { MemberView, SwarmView, TaskView } from '../src/model';

function makeMember(overrides: Partial<MemberView> & { name: string }): MemberView {
  return {
    role: 'worker',
    state: 'working',
    activity: 'working',
    activityKind: 'tool',
    steps: 1,
    unread: 0,
    errors: 0,
    ...overrides,
  };
}

function makeSwarm(overrides: Partial<SwarmView> = {}): SwarmView {
  return {
    id: 'swarm-1',
    title: 'Test Swarm',
    prompt: 'Build timeline',
    product: 'antigravity',
    backend: 'local',
    status: 'active',
    progress: { total: 0, done: 0, doing: 0, waiting: 0, blocked: 0, percent: 0 },
    head: 1,
    members: [],
    tasks: [],
    activity: [],
    topology: [],
    alerts: [],
    ...overrides,
  };
}

test('buildTimelineData handles empty swarm', () => {
  const nowMs = Date.parse('2026-12-03T01:00:00.000Z');
  const data = buildTimelineData(makeSwarm(), nowMs);

  assert.equal(data.swarmId, 'swarm-1');
  assert.equal(data.minMs, 0);
  assert.equal(data.maxMs, 0);
  assert.equal(data.totalMs, 0);
  assert.equal(data.nowMs, nowMs);
  assert.deepEqual(data.lanes, []);
  assert.deepEqual(data.summary, {
    totalMs: 0,
    laneCount: 0,
    activeLaneCount: 0,
    bottleneckCount: 0,
    totalWaitMs: 0,
    maxWaitMs: 0,
  });
});

test('buildTimelineData sorts coordinator first, then workers by startedAt and name', () => {
  const t0 = Date.parse('2026-12-03T00:00:00.000Z');
  const nowMs = t0 + 60_000;

  const swarm = makeSwarm({
    coordinator: 'lead',
    members: [
      makeMember({ name: 'worker-b', startedAt: new Date(t0 + 10_000).toISOString(), elapsedMs: 20_000, state: 'done' }),
      makeMember({ name: 'worker-a', startedAt: new Date(t0 + 10_000).toISOString(), elapsedMs: 20_000, state: 'done' }),
      makeMember({ name: 'lead', role: 'coordinator', startedAt: new Date(t0 + 5_000).toISOString(), state: 'working' }),
      makeMember({ name: 'worker-early', startedAt: new Date(t0).toISOString(), elapsedMs: 15_000, state: 'done' }),
    ],
  });

  const data = buildTimelineData(swarm, nowMs);
  assert.deepEqual(
    data.lanes.map((l) => l.name),
    ['lead', 'worker-early', 'worker-a', 'worker-b'],
  );
  assert.equal(data.lanes[0].isCoordinator, true);
  assert.equal(data.minMs, t0);
  assert.equal(data.maxMs, nowMs);
  assert.equal(data.totalMs, 60_000);
  assert.equal(data.summary.laneCount, 4);
  assert.equal(data.summary.activeLaneCount, 1);
});

test('buildTimelineData computes task spans including open tasks up to nowMs', () => {
  const t0 = Date.parse('2026-12-03T00:00:00.000Z');
  const nowMs = t0 + 50_000;

  const tasks: TaskView[] = [
    {
      id: 't1',
      title: 'Done task',
      status: 'done',
      assignee: 'worker-1',
      createdAt: new Date(t0 + 5_000).toISOString(),
      doneAt: new Date(t0 + 20_000).toISOString(),
    },
    {
      id: 't2',
      title: 'Open task',
      status: 'doing',
      assignee: 'worker-1',
      createdAt: new Date(t0 + 30_000).toISOString(),
    },
  ];

  const swarm = makeSwarm({
    members: [
      makeMember({
        name: 'worker-1',
        startedAt: new Date(t0).toISOString(),
        state: 'working',
      }),
    ],
    tasks,
  });

  const data = buildTimelineData(swarm, nowMs);
  const lane = data.lanes[0];
  assert.equal(lane.tasks.length, 2);
  assert.equal(lane.tasks[0].durationMs, 15_000);
  assert.equal(lane.tasks[1].startMs, t0 + 30_000);
  assert.equal(lane.tasks[1].endMs, nowMs);
  assert.equal(lane.tasks[1].durationMs, 20_000);
  assert.equal(lane.tasks[1].estimated, true);
});

test('buildTimelineData builds waitSegments from waiting/blocked, unread, and idle gaps without double-counting', () => {
  const t0 = Date.parse('2026-12-03T00:00:00.000Z');
  const nowMs = t0 + 100_000;

  const swarm = makeSwarm({
    members: [
      makeMember({
        name: 'worker-wait',
        startedAt: new Date(t0).toISOString(),
        lastPostTime: new Date(t0 + 60_000).toISOString(),
        state: 'waiting',
        unread: 2,
      }),
    ],
    tasks: [
      {
        id: 't1',
        title: 'Task 1',
        status: 'done',
        assignee: 'worker-wait',
        createdAt: new Date(t0 + 5_000).toISOString(),
        doneAt: new Date(t0 + 20_000).toISOString(),
      },
      {
        id: 't2',
        title: 'Task 2',
        status: 'done',
        assignee: 'worker-wait',
        createdAt: new Date(t0 + 40_000).toISOString(),
        doneAt: new Date(t0 + 55_000).toISOString(),
      },
    ],
  });

  const data = buildTimelineData(swarm, nowMs);
  const lane = data.lanes[0];

  const kinds = lane.waitSegments.map((s) => s.kind);
  assert.ok(kinds.includes('idle_gap'));
  assert.ok(kinds.includes('waiting'));
  assert.ok(kinds.includes('unread'));

  // Idle gap [20s..40s] = 20s, waiting+unread [60s..100s] = 40s (merged, not 80s)
  assert.equal(lane.waitMs, 60_000);
  assert.equal(lane.waitRatio, 0.6);
  assert.equal(lane.isBottleneck, true);
  assert.match(lane.bottleneckReason ?? '', /wait ratio/i);
  assert.equal(data.summary.totalWaitMs, 60_000);
  assert.equal(data.summary.maxWaitMs, 60_000);
});

test('buildTimelineData detects bottlenecks for error, blocked, alerts, and strictly longest active lane', () => {
  const t0 = Date.parse('2026-12-03T00:00:00.000Z');
  const nowMs = t0 + 100_000;

  const swarm = makeSwarm({
    coordinator: 'coordinator',
    members: [
      makeMember({ name: 'coordinator', role: 'coordinator', startedAt: new Date(t0 + 10_000).toISOString(), state: 'waiting', lastPostTime: new Date(t0 + 90_000).toISOString() }),
      makeMember({ name: 'w-err', startedAt: new Date(t0).toISOString(), elapsedMs: 10_000, state: 'error', errors: 1 }),
      makeMember({ name: 'w-blk', startedAt: new Date(t0).toISOString(), elapsedMs: 15_000, state: 'blocked' }),
      makeMember({ name: 'w-alert', startedAt: new Date(t0 + 20_000).toISOString(), elapsedMs: 25_000, state: 'done' }),
      makeMember({ name: 'w-long', startedAt: new Date(t0).toISOString(), state: 'working' }),
    ],
    alerts: [
      {
        id: 'a1',
        kind: 'command_loop',
        member: 'w-alert',
        title: 'Repeated failing command',
        severity: 'warn',
      },
    ],
  });

  const data = buildTimelineData(swarm, nowMs);
  const byName = new Map(data.lanes.map((l) => [l.name, l]));

  assert.equal(byName.get('w-err')?.isBottleneck, true);
  assert.match(byName.get('w-err')?.bottleneckReason ?? '', /error/i);

  assert.equal(byName.get('w-blk')?.isBottleneck, true);
  assert.match(byName.get('w-blk')?.bottleneckReason ?? '', /blocked/i);

  assert.equal(byName.get('w-alert')?.isBottleneck, true);
  assert.equal(byName.get('w-alert')?.bottleneckReason, 'Repeated failing command');

  assert.equal(byName.get('w-long')?.isBottleneck, true);
  assert.match(byName.get('w-long')?.bottleneckReason ?? '', /longest/i);

  assert.equal(byName.get('coordinator')?.isBottleneck, false);
  assert.equal(data.summary.bottleneckCount, 4);
});

test('buildTimelineData does not flag balanced parallel active lanes as longest-active bottleneck', () => {
  const t0 = Date.parse('2026-12-03T00:00:00.000Z');
  const nowMs = t0 + 40_000;

  const swarm = makeSwarm({
    members: [
      makeMember({ name: 'w1', startedAt: new Date(t0).toISOString(), state: 'working' }),
      makeMember({ name: 'w2', startedAt: new Date(t0).toISOString(), state: 'working' }),
    ],
  });

  const data = buildTimelineData(swarm, nowMs);
  assert.equal(data.lanes[0].isBottleneck, false);
  assert.equal(data.lanes[1].isBottleneck, false);
  assert.equal(data.summary.bottleneckCount, 0);
});
