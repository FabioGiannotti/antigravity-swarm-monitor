import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildLineDiff,
  detectCommandLoop,
  detectSwarmAlerts,
  parseUnifiedDiff,
  toStepDetail,
} from '../src/dataCollector';
import { collectorStrings } from '../src/i18n';
import type { TrajectoryStep } from '../src/lsClient';
import type { MemberView, TaskView } from '../src/model';

const en = collectorStrings('en');
let t = 1_700_000_000_000;
function at(): string {
  t += 1000;
  return new Date(t).toISOString();
}

function cmdStep(cmd: string, failed = false): TrajectoryStep {
  return {
    type: 'CORTEX_STEP_TYPE_RUN_COMMAND',
    status: failed ? 'CORTEX_STEP_STATUS_ERROR' : 'CORTEX_STEP_STATUS_DONE',
    runCommand: { commandLine: cmd, exitCode: failed ? 1 : 0 },
    metadata: { createdAt: at() },
  };
}

function planStep(thinking?: string): TrajectoryStep {
  return {
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    plannerResponse: { response: 'planner', ...(thinking ? { thinking } : {}) },
    metadata: { createdAt: at() },
  };
}

function errStep(text: string): TrajectoryStep {
  return {
    type: 'CORTEX_STEP_TYPE_ERROR_MESSAGE',
    status: 'CORTEX_STEP_STATUS_DONE',
    errorMessage: { userErrorMessage: text },
    metadata: { createdAt: at() },
  };
}

test('detectCommandLoop finds 3 consecutive identical failing commands', () => {
  const steps = [
    cmdStep('npm test'),
    cmdStep('npm test', true),
    planStep(),
    cmdStep('npm test', true),
    cmdStep('npm test', true),
  ];
  const loop = detectCommandLoop(steps);
  assert.ok(loop);
  assert.equal(loop!.command, 'npm test');
  assert.equal(loop!.count, 3);
});

test('detectCommandLoop ignores different commands', () => {
  const steps = [cmdStep('npm test', true), cmdStep('npm build', true), cmdStep('npm test', true)];
  assert.equal(detectCommandLoop(steps), null);
});

test('detectCommandLoop needs the threshold (2 is not enough)', () => {
  const steps = [cmdStep('npm test', true), cmdStep('npm test', true)];
  assert.equal(detectCommandLoop(steps), null);
});

test('detectCommandLoop ignores successful repetitions', () => {
  const steps = [cmdStep('npm test'), cmdStep('npm test'), cmdStep('npm test')];
  assert.equal(detectCommandLoop(steps), null);
});

test('detectCommandLoop treats a trailing error step as failure', () => {
  const steps = [cmdStep('npm test'), planStep(), cmdStep('npm test'), planStep(), cmdStep('npm test'), errStep('boom')];
  // gli ultimi 3 runCommand: successi tranne l'ultimo, fallito via errStep
  const loop = detectCommandLoop(steps);
  assert.equal(loop, null, 'solo l\'ultimo comando è fallito: non è un loop di 3');
});

test('detectCommandLoop returns null without run commands', () => {
  assert.equal(detectCommandLoop([planStep(), planStep(), planStep()]), null);
  assert.equal(detectCommandLoop([]), null);
});

function member(partial: Partial<MemberView>): MemberView {
  return {
    name: 'worker-1',
    role: 'worker',
    state: 'working',
    activity: '',
    activityKind: 'idle',
    steps: 0,
    errors: 0,
    unread: 0,
    ...partial,
  };
}

test('detectSwarmAlerts flags a command loop for the offending member', () => {
  const steps = [cmdStep('npm test', true), cmdStep('npm test', true), cmdStep('npm test', true)];
  const m = member({ name: 'worker-1', state: 'working', conversationId: 'conv-1' });
  const alerts = detectSwarmAlerts({
    members: [member({ name: 'coordinator', role: 'coordinator', state: 'working', conversationId: 'conv-0' }), m],
    tasks: [],
    stepsByConv: new Map([['conv-1', steps]]),
    coordinatorName: 'coordinator',
    s: en,
  });
  const loop = alerts.find((a) => a.kind === 'command_loop');
  assert.ok(loop);
  assert.equal(loop!.member, 'worker-1');
  assert.equal(loop!.severity, 'error');
  assert.match(loop!.title, /worker-1/);
});

test('detectSwarmAlerts skips killed members', () => {
  const steps = [cmdStep('npm test', true), cmdStep('npm test', true), cmdStep('npm test', true)];
  const alerts = detectSwarmAlerts({
    members: [member({ name: 'worker-1', state: 'killed', conversationId: 'conv-1' })],
    tasks: [],
    stepsByConv: new Map([['conv-1', steps]]),
    s: en,
  });
  assert.equal(alerts.length, 0);
});

test('detectSwarmAlerts flags mutual waiting (deadlock)', () => {
  const waiting = (name: string, conv: string) => member({ name, state: 'waiting', activityKind: 'wait', conversationId: conv });
  const alerts = detectSwarmAlerts({
    members: [
      member({ name: 'coordinator', role: 'coordinator', state: 'waiting', conversationId: 'conv-0' }),
      waiting('worker-1', 'conv-1'),
      waiting('worker-2', 'conv-2'),
    ],
    tasks: [{ id: 'coordinator', title: 'coord', status: 'waiting', assignee: 'coordinator' }],
    stepsByConv: new Map(),
    coordinatorName: 'coordinator',
    s: en,
  });
  const dead = alerts.find((a) => a.kind === 'deadlock');
  assert.ok(dead);
  assert.match(dead!.detail!, /worker-1/);
});

test('detectSwarmAlerts no deadlock while the coordinator is working', () => {
  const waiting = (name: string, conv: string) => member({ name, state: 'waiting', activityKind: 'wait', conversationId: conv });
  const alerts = detectSwarmAlerts({
    members: [
      member({ name: 'coordinator', role: 'coordinator', state: 'working', conversationId: 'conv-0' }),
      waiting('worker-1', 'conv-1'),
      waiting('worker-2', 'conv-2'),
    ],
    tasks: [],
    stepsByConv: new Map(),
    coordinatorName: 'coordinator',
    s: en,
  });
  assert.equal(alerts.find((a) => a.kind === 'deadlock'), undefined);
});

test('detectSwarmAlerts no deadlock with a single waiting worker', () => {
  const alerts = detectSwarmAlerts({
    members: [
      member({ name: 'coordinator', role: 'coordinator', state: 'waiting', conversationId: 'conv-0' }),
      member({ name: 'worker-1', state: 'waiting', activityKind: 'wait', conversationId: 'conv-1' }),
    ],
    tasks: [],
    stepsByConv: new Map(),
    coordinatorName: 'coordinator',
    s: en,
  });
  assert.equal(alerts.find((a) => a.kind === 'deadlock'), undefined);
});

test('detectSwarmAlerts no deadlock with a task in progress', () => {
  const tasks: TaskView[] = [{ id: 't1', title: 'x', status: 'doing', assignee: 'worker-1' }];
  const alerts = detectSwarmAlerts({
    members: [
      member({ name: 'coordinator', role: 'coordinator', state: 'waiting', conversationId: 'conv-0' }),
      member({ name: 'worker-1', state: 'waiting', activityKind: 'wait', conversationId: 'conv-1' }),
      member({ name: 'worker-2', state: 'waiting', activityKind: 'wait', conversationId: 'conv-2' }),
    ],
    tasks,
    stepsByConv: new Map(),
    coordinatorName: 'coordinator',
    s: en,
  });
  assert.equal(alerts.find((a) => a.kind === 'deadlock'), undefined);
});

test('buildLineDiff returns empty for identical inputs', () => {
  assert.deepEqual(buildLineDiff('a\nb\nc', 'a\nb\nc'), []);
});

test('buildLineDiff marks changed middle block with context', () => {
  const lines = buildLineDiff('l1\nl2\nl3\nl4\nl5\nl6', 'l1\nl2\nX\nY\nl5\nl6');
  const minus = lines.filter((l) => l.sign === '-');
  const plus = lines.filter((l) => l.sign === '+');
  const ctx = lines.filter((l) => l.sign === ' ');
  assert.deepEqual(minus.map((l) => l.text), ['l3', 'l4']);
  assert.deepEqual(plus.map((l) => l.text), ['X', 'Y']);
  assert.ok(ctx.some((l) => l.text === 'l2'));
  assert.ok(ctx.some((l) => l.text === 'l5'));
});

test('buildLineDiff handles create and delete', () => {
  const created = buildLineDiff('', 'new line');
  assert.ok(created.some((l) => l.sign === '+' && l.text === 'new line'));
  const removed = buildLineDiff('old line', '');
  assert.ok(removed.some((l) => l.sign === '-' && l.text === 'old line'));
});

test('parseUnifiedDiff maps signs and ignores file headers', () => {
  const out = parseUnifiedDiff('--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n keep\n-old\n+new\n');
  assert.deepEqual(out.map((l) => l.sign), ['@', ' ', '-', '+']);
  assert.equal(out.find((l) => l.sign === '-')?.text, 'old');
  assert.equal(out.find((l) => l.sign === '+')?.text, 'new');
});

test('toStepDetail extracts command, output and exit code', () => {
  const step = {
    type: 'CORTEX_STEP_TYPE_RUN_COMMAND',
    status: 'CORTEX_STEP_STATUS_ERROR',
    runCommand: { commandLine: 'npm test', stdout: 'ok so far', stderr: 'FAIL: 2 tests', exitCode: 1 },
    metadata: { createdAt: '2026-01-01T00:00:00Z' },
  } as any;
  const d = toStepDetail(step, 7, en);
  assert.equal(d.index, 7);
  assert.equal(d.status, 'error');
  assert.equal(d.command, 'npm test');
  assert.equal(d.stdout, 'ok so far');
  assert.equal(d.stderr, 'FAIL: 2 tests');
  assert.equal(d.exitCode, 1);
});

test('toStepDetail extracts thinking and planner message', () => {
  const step = {
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    plannerResponse: { response: 'final answer', thinking: 'deep reasoning here' },
    metadata: { generatorModel: 'gemini-x', modelUsage: { inputTokens: '10', outputTokens: '5' } },
  } as any;
  const d = toStepDetail(step, 3, en);
  assert.equal(d.thinking, 'deep reasoning here');
  assert.equal(d.message, 'final answer');
  assert.equal(d.model, 'gemini-x');
  assert.deepEqual(d.tokens, { input: 10, output: 5, cache: 0 });
});

test('toStepDetail extracts error detail', () => {
  const d = toStepDetail(errStep('quota exceeded') as TrajectoryStep, 1, en);
  assert.equal(d.kind, 'error');
  assert.equal(d.error, 'quota exceeded');
});

test('toStepDetail renders codeAction diff from old/new content', () => {
  const step = {
    type: 'CORTEX_STEP_TYPE_CODE_ACTION',
    status: 'CORTEX_STEP_STATUS_DONE',
    codeAction: { filePath: 'file:///x/y.ts', oldContent: 'a\nb\nc', newContent: 'a\nB\nc' },
    metadata: { toolCall: { name: 'edit_file', argumentsJson: '' } },
  } as any;
  const d = toStepDetail(step, 2, en);
  assert.equal(d.diffFile, 'x/y.ts');
  assert.ok(d.diff);
  assert.ok(d.diff!.some((l) => l.sign === '-' && l.text === 'b'));
  assert.ok(d.diff!.some((l) => l.sign === '+' && l.text === 'B'));
});
