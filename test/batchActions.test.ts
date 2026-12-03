import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  activeWorkerMembers,
  hasProblematicSwarmState,
  terminatedHistoryConversations,
  terminatedWorkerMembers,
} from '../src/batchActions';
import type { HistoryItem, SwarmView } from '../src/model';

const SAMPLE_SWARM: Pick<SwarmView, 'coordinator' | 'status' | 'alerts' | 'members'> = {
  coordinator: 'lead',
  status: 'error',
  alerts: [{ id: 'a1', kind: 'command_loop', member: 'w1', title: 'loop', severity: 'warn' }],
  members: [
    { name: 'lead', role: 'coordinator', conversationId: 'c0', state: 'working', activity: '', activityKind: 'wait', steps: 1, unread: 0, errors: 0 },
    { name: 'w1', role: 'worker', conversationId: 'c1', state: 'working', activity: '', activityKind: 'tool', steps: 2, unread: 0, errors: 1 },
    { name: 'w2', role: 'worker', conversationId: 'c2', state: 'error', activity: '', activityKind: 'error', steps: 3, unread: 0, errors: 1 },
    { name: 'w3', role: 'worker', conversationId: 'c3', state: 'killed', activity: '', activityKind: 'idle', steps: 4, unread: 0, errors: 0 },
    { name: 'w4', role: 'worker', conversationId: 'c4', state: 'done', activity: '', activityKind: 'done', steps: 5, unread: 0, errors: 0 },
    { name: 'w5', role: 'worker', state: 'stopped', activity: '', activityKind: 'idle', steps: 0, unread: 0, errors: 0 },
  ],
};

test('activeWorkerMembers excludes coordinator, terminated, and members without conversationId', () => {
  const active = activeWorkerMembers(SAMPLE_SWARM);
  assert.deepEqual(active.map((m) => m.name), ['w1', 'w2']);
});

test('terminatedWorkerMembers selects non-coordinator terminated/error workers with conversationId', () => {
  const term = terminatedWorkerMembers(SAMPLE_SWARM);
  assert.deepEqual(term.map((m) => m.name), ['w2', 'w3', 'w4']);
});

test('hasProblematicSwarmState detects error/stalled/alerts', () => {
  assert.equal(hasProblematicSwarmState(SAMPLE_SWARM), true);
  assert.equal(
    hasProblematicSwarmState({
      status: 'active',
      alerts: [],
      members: [{ name: 'w1', role: 'worker', state: 'working', activity: '', activityKind: 'tool', steps: 1, unread: 0, errors: 0 }],
    }),
    false,
  );
});

test('terminatedHistoryConversations selects non-running swarm items only', () => {
  const items: HistoryItem[] = [
    { conversationId: '1', title: 'Swarm active', kind: 'worker', swarmId: 's1', steps: 1, status: 'CASCADE_RUN_STATUS_RUNNING' },
    { conversationId: '2', title: 'Swarm idle', kind: 'worker', swarmId: 's1', steps: 2, status: 'CASCADE_RUN_STATUS_IDLE' },
    { conversationId: '3', title: 'Swarm no status', kind: 'coordinator', swarmId: 's1', steps: 3 },
    { conversationId: '4', title: 'Plain chat', kind: 'conversation', steps: 4, status: 'CASCADE_RUN_STATUS_IDLE' },
  ];
  assert.deepEqual(terminatedHistoryConversations(items).map((h) => h.conversationId), ['2', '3']);
});
