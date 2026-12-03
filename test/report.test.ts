import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SwarmView } from '../src/model';
import {
  defaultReportFilename,
  formatSwarmReportJson,
  formatSwarmReportMarkdown,
} from '../src/report';

function sampleSwarm(): SwarmView {
  return {
    id: 'swarm-1234',
    title: 'Refactor Auth Flow',
    prompt: 'Audit auth and fix token refresh.',
    product: 'antigravity',
    backend: 'hybrid',
    createdAt: '2026-01-01T10:00:00Z',
    lastActivity: '2026-01-01T10:05:00Z',
    status: 'active',
    statusReason: '1 agent running',
    progress: { total: 2, done: 1, doing: 1, waiting: 0, blocked: 0, percent: 50 },
    head: 4,
    members: [
      {
        name: 'coordinator',
        role: 'coordinator',
        state: 'waiting',
        activity: 'waiting on board',
        activityKind: 'wait',
        steps: 12,
        tokens: { input: 1000, output: 200, cache: 500 },
        unread: 0,
        errors: 0,
      },
      {
        name: 'worker-1',
        role: 'worker',
        state: 'working',
        model: 'gemini-2.5-pro',
        activity: 'running npm test',
        activityKind: 'command',
        steps: 8,
        tokens: { input: 500, output: 150, cache: 100 },
        unread: 0,
        errors: 1,
        taskTitle: 'Fix refresh race | pipe',
      },
    ],
    tasks: [
      { id: 't1', title: 'Audit tokens', status: 'done', assignee: 'worker-1', briefSeq: 1, doneSeq: 2, summary: 'Done' },
      { id: 't2', title: 'Fix refresh race', status: 'doing', assignee: 'worker-1', briefSeq: 3 },
    ],
    activity: [
      { id: 'a1', at: '2026-01-01T10:01:00Z', kind: 'brief', agent: 'coordinator', title: 'Briefed worker-1', seq: 1 },
    ],
    topology: [{ from: 'coordinator', to: 'worker-1', kind: 'brief' }],
    alerts: [
      { id: 'al1', kind: 'command_loop', member: 'worker-1', title: 'Command loop', detail: 'npm test x3', severity: 'warn' },
    ],
  };
}

test('defaultReportFilename produces sanitized filename with timestamp', () => {
  const name = defaultReportFilename(sampleSwarm(), 'md', new Date('2026-03-04T05:06:07Z'));
  assert.match(name, /^swarm-report-refactor-auth-flow-\d{8}-\d{6}\.md$/);
});

test('formatSwarmReportJson includes swarm, ls, and memberSteps', () => {
  const json = formatSwarmReportJson(sampleSwarm(), {
    generatedAt: '2026-01-01T10:06:00Z',
    ls: { connected: true, version: '1.2.3', httpsPort: 4444 },
    memberSteps: {
      'worker-1': [{ index: 1, kind: 'CORTEX_STEP_TYPE_RUN_COMMAND', status: 'error', title: 'npm test', command: 'npm test', exitCode: 1 }],
    },
  });
  const parsed = JSON.parse(json);
  assert.equal(parsed.swarm.id, 'swarm-1234');
  assert.equal(parsed.languageServer.httpsPort, 4444);
  assert.equal(parsed.memberSteps['worker-1'][0].exitCode, 1);
});

test('formatSwarmReportMarkdown renders sections and escapes pipes in tables', () => {
  const md = formatSwarmReportMarkdown(sampleSwarm(), {
    generatedAt: '2026-01-01T10:06:00Z',
    memberSteps: {
      'worker-1': [{ index: 3, kind: 'CORTEX_STEP_TYPE_RUN_COMMAND', status: 'error', title: 'npm test', command: 'npm test', exitCode: 1, stderr: 'AssertionError' }],
    },
  });
  assert.match(md, /^# Swarm Report: Refactor Auth Flow/m);
  assert.match(md, /## Proactive Alerts/);
  assert.match(md, /Fix refresh race \\\| pipe/);
  assert.match(md, /### @worker-1 \(1 steps\)/);
  assert.match(md, /Command: `npm test` \(exit 1\)/);
});
