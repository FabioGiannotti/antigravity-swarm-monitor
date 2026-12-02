import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { markMemberKilledOnDisk, readBoard, readStepsTail, readTranscriptTail, type SwarmDirData } from '../src/swarmStore';

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmmon-test-'));
  try {
    await run(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function swarmOf(swarmDir: string): SwarmDirData {
  return {
    swarmDir,
    conversationId: 'conv1',
    product: 'antigravity',
    brainDir: dir(swarmDir, 3),
    boardMtimeMs: 0,
    membersMtimeMs: 0,
    swarmJson: null,
  };
}

function dir(p: string, levels: number): string {
  let out = p;
  for (let i = 0; i < levels; i++) out = path.dirname(out);
  return out;
}

test('readBoard parses, sorts by seq and skips corrupt lines', async () => {
  await withTempDir(async (base) => {
    const swarmDir = path.join(base, 'swarm');
    fs.mkdirSync(swarmDir, { recursive: true });
    const lines = [
      JSON.stringify({ seq: 3, agent: 'c', text: 'third', time: '2026-01-01 10:03:00' }),
      'not-json{',
      JSON.stringify({ seq: 1, agent: 'c', text: 'first', time: '2026-01-01 10:01:00' }),
      JSON.stringify({ seq: 2, agent: 'a', text: 'second', time: '2026-01-01 10:02:00' }),
    ];
    fs.writeFileSync(path.join(swarmDir, 'board.jsonl'), lines.join('\n'));
    const msgs = await readBoard(swarmOf(swarmDir));
    assert.deepEqual(msgs.map((m) => m.seq), [1, 2, 3]);
    assert.equal(msgs[2].text, 'third');
  });
});

test('markMemberKilledOnDisk marks the member and appends a stop marker', async () => {
  await withTempDir(async (base) => {
    const swarmDir = path.join(base, 'swarm');
    fs.mkdirSync(swarmDir, { recursive: true });
    fs.writeFileSync(
      path.join(swarmDir, 'members.json'),
      JSON.stringify({
        title: 't',
        members: {
          alpha: { conversation_id: 'convA', role: 'worker', phase: 'RUNNING' },
          beta: { conversation_id: 'convB', role: 'worker' },
        },
      }),
    );
    fs.writeFileSync(
      path.join(swarmDir, 'board.jsonl'),
      [
        JSON.stringify({ seq: 1, agent: 'coordinator', text: 'go' }),
        JSON.stringify({ seq: 2, agent: 'alpha', text: 'ok' }),
      ].join('\n'),
    );

    const ok = await markMemberKilledOnDisk(swarmDir, 'convA');
    assert.equal(ok, true);

    const members = JSON.parse(fs.readFileSync(path.join(swarmDir, 'members.json'), 'utf8'));
    assert.equal(members.members.alpha.killed, true);
    assert.equal(members.members.alpha.phase, 'STOPPED');
    assert.equal(members.members.alpha.desired_state, 'STOPPED');
    assert.equal(members.members.beta.killed, undefined);

    const boardLines = fs
      .readFileSync(path.join(swarmDir, 'board.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.equal(boardLines.length, 3);
    const stop = boardLines[2];
    assert.equal(stop.seq, 3);
    assert.equal(stop.agent, 'alpha');
    assert.equal(stop.kind, 'system');
    assert.ok(stop.text.includes('[stopped]'));

    const leftovers = fs.readdirSync(swarmDir).filter((f) => f.endsWith('.tmp'));
    assert.deepEqual(leftovers, []);
  });
});

test('markMemberKilledOnDisk returns false for unknown members', async () => {
  await withTempDir(async (base) => {
    const swarmDir = path.join(base, 'swarm');
    fs.mkdirSync(swarmDir, { recursive: true });
    fs.writeFileSync(path.join(swarmDir, 'members.json'), JSON.stringify({ members: {} }));
    assert.equal(await markMemberKilledOnDisk(swarmDir, 'nobody'), false);
  });
});

test('readStepsTail returns the last n steps in order', async () => {
  await withTempDir(async (base) => {
    const stepsRoot = path.join(base, 'conv1', '.system_generated', 'steps');
    for (let i = 1; i <= 5; i++) {
      const stepDir = path.join(stepsRoot, String(i));
      fs.mkdirSync(stepDir, { recursive: true });
      fs.writeFileSync(
        path.join(stepDir, `${i}.json`),
        JSON.stringify({
          metadata: { createdAt: `2026-01-01T00:00:0${i}Z` },
          generic: { toolName: `tool${i}` },
        }),
      );
    }
    const steps = await readStepsTail(base, 'conv1', 2);
    assert.equal(steps.length, 2);
    assert.deepEqual(steps.map((s) => s.step_index), [4, 5]);
    assert.equal(steps[1].type, 'generic');
    assert.equal(steps[1].payload.toolName, 'tool5');
  });
});

test('readTranscriptTail counts all steps and keeps the tail', async () => {
  await withTempDir(async (base) => {
    const logs = path.join(base, 'conv1', '.system_generated', 'logs');
    fs.mkdirSync(logs, { recursive: true });
    const lines = Array.from({ length: 5 }, (_, i) => JSON.stringify({ step_index: i, content: `step ${i}` }));
    fs.writeFileSync(path.join(logs, 'transcript.jsonl'), lines.join('\n'));
    const res = await readTranscriptTail(base, 'conv1', 2);
    assert.equal(res.count, 5);
    assert.equal(res.tail.length, 2);
    assert.equal(res.last?.content, 'step 4');
  });
});
