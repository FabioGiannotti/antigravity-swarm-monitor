import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  briefTitle,
  computeProgress,
  extractTasks,
  mapModelId,
  sidecarToTrajectoryStep,
  stepKey,
  toolDescription,
} from '../src/dataCollector';
import { collectorStrings, langToLocale, resolveLang } from '../src/i18n';
import type { TaskView } from '../src/model';
import type { BoardMessage } from '../src/swarmStore';

const en = collectorStrings('en');

test('resolveLang maps locales to it/en/es/fr/de', () => {
  assert.equal(resolveLang('it-IT'), 'it');
  assert.equal(resolveLang('italiano'), 'it');
  assert.equal(resolveLang('es-ES'), 'es');
  assert.equal(resolveLang('fr-FR'), 'fr');
  assert.equal(resolveLang('de-DE'), 'de');
  assert.equal(resolveLang('en-US'), 'en');
  assert.equal(resolveLang('pt-BR'), 'en');
  assert.equal(resolveLang(undefined), 'en');
});

test('langToLocale returns BCP 47 tag for all 5 languages', () => {
  assert.equal(langToLocale('it'), 'it-IT');
  assert.equal(langToLocale('es-MX'), 'es-ES');
  assert.equal(langToLocale('fr'), 'fr-FR');
  assert.equal(langToLocale('de-AT'), 'de-DE');
  assert.equal(langToLocale('en'), 'en-US');
  assert.equal(langToLocale(undefined), 'en-US');
});

test('collectorStrings returns localized strings for all 5 languages', () => {
  for (const lang of ['en', 'it', 'es', 'fr', 'de'] as const) {
    const s = collectorStrings(lang);
    assert.ok(s.unspecifiedGoal.length > 0);
    assert.ok(s.reading('foo.ts').includes('foo.ts'));
  }
});

test('briefTitle extracts the Obiettivo label', () => {
  assert.equal(briefTitle('@worker\n**Obiettivo**: Fix the login bug'), 'Fix the login bug');
});

test('briefTitle extracts a markdown heading', () => {
  assert.equal(briefTitle('Some intro\n## Build the parser v2\nMore text'), 'Build the parser v2');
});

test('briefTitle falls back when nothing usable is present', () => {
  assert.equal(briefTitle('', 'fallback'), 'fallback');
  assert.equal(briefTitle('   ', 'fb'), 'fb');
});

test('briefTitle cuts wordy sentences to 120 chars', () => {
  const long = Array.from({ length: 25 }, (_, i) => `word${i}`).join(' ');
  assert.equal(briefTitle(long).length, 120);
});

test('extractTasks maps briefs to tasks and [done] posts', () => {
  const messages: BoardMessage[] = [
    { seq: 1, agent: 'coordinator', text: '@alpha Fix the parser', kind: 'brief' },
    { seq: 2, agent: 'coordinator', text: '@beta Write the tests', kind: 'brief' },
    { seq: 3, agent: 'alpha', text: '@coordinator [done] parser fixed' },
  ];
  const { tasks } = extractTasks(messages);
  assert.equal(tasks.length, 2);
  const alpha = tasks.find((t) => t.assignee === 'alpha');
  const beta = tasks.find((t) => t.assignee === 'beta');
  assert.ok(alpha && beta);
  assert.equal(alpha.title, 'Fix the parser');
  assert.equal(alpha.status, 'done');
  assert.equal(alpha.doneSeq, 3);
  assert.equal(alpha.summary, 'parser fixed');
  assert.equal(beta.status, 'waiting');
});

test('extractTasks returns nothing without briefs', () => {
  const { tasks } = extractTasks([
    { seq: 1, agent: 'coordinator', text: 'hello' },
  ]);
  assert.equal(tasks.length, 0);
});

test('computeProgress aggregates task states', () => {
  const tasks: TaskView[] = [
    { id: '1', title: 'a', status: 'done' },
    { id: '2', title: 'b', status: 'doing' },
    { id: '3', title: 'c', status: 'waiting' },
    { id: '4', title: 'd', status: 'blocked' },
  ];
  const p = computeProgress(tasks, []);
  assert.deepEqual(p, { total: 4, done: 1, doing: 1, waiting: 1, blocked: 1, percent: 25 });
});

test('computeProgress falls back to member count', () => {
  const members = [
    { name: 'coordinator', role: 'coordinator' },
    { name: 'a', role: 'worker' },
    { name: 'b', role: 'worker' },
  ] as any[];
  assert.equal(computeProgress([], members).total, 2);
});

test('mapModelId prefers the LS displayName', () => {
  assert.equal(mapModelId('gemini-3-flash', { 'gemini-3-flash': { displayName: 'Gemini 3 Flash (Fast)' } }), 'Gemini 3 Flash (Fast)');
});

test('mapModelId maps known model families', () => {
  assert.equal(mapModelId('claude-sonnet-4-6'), 'Claude sonnet-4-6');
  assert.equal(mapModelId('gemini-4-hydrogen-high'), 'Gemini 4 Hydrogen (high)');
  assert.equal(mapModelId('gemini-3.8-flash-lite'), 'Gemini 3.8 Flash (lite)');
});

test('mapModelId passes unknown models through', () => {
  assert.equal(mapModelId('my-unknown-model'), 'my-unknown-model');
  assert.equal(mapModelId(undefined), undefined);
});

test('stepKey maps step types to payload keys', () => {
  assert.equal(stepKey('CORTEX_STEP_TYPE_RUN_COMMAND'), 'runCommand');
  assert.equal(stepKey('CORTEX_STEP_TYPE_CHECKPOINT'), 'checkPoint');
  assert.equal(stepKey('CORTEX_STEP_TYPE_MY_TOOL'), 'myTool');
  assert.equal(stepKey(undefined), '');
});

test('sidecarToTrajectoryStep maps disk steps to LS steps', () => {
  const out = sidecarToTrajectoryStep({
    step_index: 5,
    type: 'runCommand',
    status: 'CORTEX_STEP_STATUS_DONE',
    payload: { commandLine: 'npm test' },
    raw: { metadata: { createdAt: '2026-01-01T00:00:00Z' } },
  });
  assert.equal(out.type, 'CORTEX_STEP_TYPE_RUN_COMMAND');
  assert.equal(out.status, 'CORTEX_STEP_STATUS_DONE');
  assert.deepEqual(out.runCommand, { commandLine: 'npm test' });
  assert.deepEqual(out.metadata, { createdAt: '2026-01-01T00:00:00Z' });
});

test('sidecarToTrajectoryStep maps the checkpoint key', () => {
  assert.equal(sidecarToTrajectoryStep({ type: 'checkpoint', payload: {} }).type, 'CORTEX_STEP_TYPE_CHECKPOINT');
});

test('toolDescription describes a run command', () => {
  const d = toolDescription({ type: 'CORTEX_STEP_TYPE_RUN_COMMAND', runCommand: { commandLine: 'npm test' } } as any, en);
  assert.equal(d.kind, 'command');
  assert.equal(d.text, 'npm test');
});

test('toolDescription describes a file read with a short path', () => {
  const d = toolDescription({ type: 'CORTEX_STEP_TYPE_VIEW_FILE', viewFile: { absoluteUri: 'file:///C:/a/b/c.txt' } } as any, en);
  assert.equal(d.kind, 'read');
  assert.equal(d.text, 'reading b/c.txt');
});

test('toolDescription distinguishes create from edit', () => {
  const base = {
    type: 'CORTEX_STEP_TYPE_CODE_ACTION',
    codeAction: { filePath: 'file:///x/y/new.ts' },
    metadata: { toolCall: { name: 'write_file', argumentsJson: '' } },
  };
  assert.equal(toolDescription(base as any, en).text, 'creating y/new.ts');
  const edit = { ...base, metadata: { toolCall: { name: 'edit_file', argumentsJson: '' } } };
  assert.equal(toolDescription(edit as any, en).text, 'editing y/new.ts');
});

test('toolDescription handles swarm board tools', () => {
  const generic = (toolName: string) => toolDescription({ type: 'CORTEX_STEP_TYPE_GENERIC', generic: { toolName } } as any, en);
  assert.equal(generic('read_board').text, 'reading board');
  assert.equal(generic('post_message').text, 'posting to board');
  assert.equal(generic('swarm_wait').kind, 'wait');
});

test('toolDescription surfaces error details', () => {
  const d = toolDescription({ type: 'CORTEX_STEP_TYPE_ERROR_MESSAGE', errorMessage: { userErrorMessage: 'quota exceeded' } } as any, en);
  assert.equal(d.kind, 'error');
  assert.equal(d.text, 'quota exceeded');
});

test('toolDescription falls back to the working label', () => {
  const d = toolDescription({ type: 'CORTEX_STEP_TYPE_SOMETHING_NEW' } as any, en);
  assert.equal(d.kind, 'something_new');
  assert.equal(d.text, 'working');
});
