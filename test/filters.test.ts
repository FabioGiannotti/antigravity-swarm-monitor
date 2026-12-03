import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractFirstDiffLine, filterActivity, filterSteps } from '../src/filters';
import type { ActivityEvent, StepDetail } from '../src/model';

const SAMPLE_STEPS: StepDetail[] = [
  { index: 1, kind: 'command', status: 'done', title: 'npm test', command: 'npm test', stdout: 'ok', exitCode: 0 },
  { index: 2, kind: 'edit', status: 'done', title: 'Edit src/app.ts', diffFile: 'src/app.ts' },
  { index: 3, kind: 'command', status: 'error', title: 'npm run build', command: 'npm run build', stderr: 'TS2304', exitCode: 2 },
  { index: 4, kind: 'message', status: 'done', title: 'Done summary', message: 'All fixed' },
];

const SAMPLE_EVENTS: ActivityEvent[] = [
  { id: '1', kind: 'brief', agent: 'coordinator', title: 'Brief @worker-1', detail: 'Run tests', seq: 1 },
  { id: '2', kind: 'tool', agent: 'worker-1', title: 'running npm test', detail: 'src/app.ts' },
  { id: '3', kind: 'planner', agent: 'worker-1', title: 'Analyzing failure' },
  { id: '4', kind: 'error', agent: 'worker-1', title: 'Exit code 2', detail: 'TS2304' },
  { id: '5', kind: 'done', agent: 'worker-1', title: '[done] fixed build', seq: 2 },
];

test('filterSteps filters by kind and error status', () => {
  assert.equal(filterSteps(SAMPLE_STEPS, 'all', '').length, 4);
  assert.deepEqual(filterSteps(SAMPLE_STEPS, 'command', '').map((s) => s.index), [1, 3]);
  assert.deepEqual(filterSteps(SAMPLE_STEPS, 'edit', '').map((s) => s.index), [2]);
  assert.deepEqual(filterSteps(SAMPLE_STEPS, 'error', '').map((s) => s.index), [3]);
});

test('filterSteps matches text query across command, diffFile, stderr and message', () => {
  assert.deepEqual(filterSteps(SAMPLE_STEPS, 'all', 'ts2304').map((s) => s.index), [3]);
  assert.deepEqual(filterSteps(SAMPLE_STEPS, 'edit', 'app.ts').map((s) => s.index), [2]);
  assert.deepEqual(filterSteps(SAMPLE_STEPS, 'command', 'all fixed').map((s) => s.index), []);
});

test('filterActivity filters by category and text query', () => {
  assert.equal(filterActivity(SAMPLE_EVENTS, 'all', '').length, 5);
  assert.deepEqual(filterActivity(SAMPLE_EVENTS, 'board', '').map((e) => e.id), ['1', '5']);
  assert.deepEqual(filterActivity(SAMPLE_EVENTS, 'tool', '').map((e) => e.id), ['2']);
  assert.deepEqual(filterActivity(SAMPLE_EVENTS, 'planner', '').map((e) => e.id), ['3']);
  assert.deepEqual(filterActivity(SAMPLE_EVENTS, 'error', '').map((e) => e.id), ['4']);
  assert.deepEqual(filterActivity(SAMPLE_EVENTS, 'all', '#2').map((e) => e.id), ['5']);
  assert.deepEqual(filterActivity(SAMPLE_EVENTS, 'all', 'ts2304').map((e) => e.id), ['4']);
});

test('extractFirstDiffLine extracts target hunk start line', () => {
  assert.equal(extractFirstDiffLine([{ sign: '@', text: '@@ -10,3 +42,7 @@' }, { sign: '+', text: 'x' }]), 42);
  assert.equal(extractFirstDiffLine([{ sign: '+', text: 'x' }]), undefined);
});
