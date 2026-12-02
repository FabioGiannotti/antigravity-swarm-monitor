import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { appendBoardMessage, lastBoardSeq, readBoard } from '../src/swarmStore';
import type { SwarmDirData } from '../src/swarmStore';

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmmon-board-'));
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
    brainDir: path.dirname(path.dirname(path.dirname(swarmDir))),
    boardMtimeMs: 0,
    membersMtimeMs: 0,
    swarmJson: null,
  };
}

test('appendBoardMessage continues the sequence and keeps JSONL valid', async () => {
  await withTempDir(async (base) => {
    const swarmDir = path.join(base, 'swarm');
    fs.mkdirSync(swarmDir, { recursive: true });
    fs.writeFileSync(
      path.join(swarmDir, 'board.jsonl'),
      [
        JSON.stringify({ seq: 1, agent: 'coordinator', text: 'go', time: '2026-01-01 10:00:00', kind: 'brief' }),
        JSON.stringify({ seq: 2, agent: 'worker-1', text: 'ok', time: '2026-01-01 10:01:00' }),
      ].join('\n') + '\n',
    );

    const res = await appendBoardMessage(swarmDir, { agent: 'user', text: '@worker-1 fix the tests first', kind: 'user' });
    assert.equal(res.ok, true);
    assert.equal(res.seq, 3);

    const msgs = await readBoard(swarmOf(swarmDir));
    assert.deepEqual(msgs.map((m) => m.seq), [1, 2, 3]);
    const posted = msgs[2];
    assert.equal(posted.agent, 'user');
    assert.equal(posted.text, '@worker-1 fix the tests first');
    assert.equal(posted.kind, 'user');
    // timestamp ISO nella forma nativa: "YYYY-MM-DD HH:MM:SS"
    assert.match(posted.time!, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  });
});

test('appendBoardMessage works on a file without trailing newline', async () => {
  await withTempDir(async (base) => {
    const swarmDir = path.join(base, 'swarm');
    fs.mkdirSync(swarmDir, { recursive: true });
    fs.writeFileSync(path.join(swarmDir, 'board.jsonl'), JSON.stringify({ seq: 5, agent: 'c', text: 'x' }));

    const res = await appendBoardMessage(swarmDir, { text: 'after' });
    assert.equal(res.ok, true);
    assert.equal(res.seq, 6);

    const raw = fs.readFileSync(path.join(swarmDir, 'board.jsonl'), 'utf8').split(/\r?\n/).filter(Boolean);
    assert.equal(raw.length, 2, 'ogni riga deve restare JSON valido');
    assert.equal(JSON.parse(raw[0]).seq, 5);
    assert.equal(JSON.parse(raw[1]).seq, 6);
  });
});

test('appendBoardMessage creates the board file when missing', async () => {
  await withTempDir(async (base) => {
    const swarmDir = path.join(base, 'swarm');
    fs.mkdirSync(swarmDir, { recursive: true });
    const res = await appendBoardMessage(swarmDir, { text: 'first' });
    assert.equal(res.ok, true);
    assert.equal(res.seq, 1);
    const msgs = await readBoard(swarmOf(swarmDir));
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].text, 'first');
  });
});

test('appendBoardMessage fails cleanly without the swarm dir', async () => {
  await withTempDir(async (base) => {
    const res = await appendBoardMessage(path.join(base, 'missing'), { text: 'nope' });
    assert.equal(res.ok, false);
    assert.ok(res.error);
  });
});

test('lastBoardSeq reads only the tail of a large file', async () => {
  await withTempDir(async (base) => {
    const swarmDir = path.join(base, 'swarm');
    fs.mkdirSync(swarmDir, { recursive: true });
    const lines: string[] = [];
    // ~200KB di messaggi per forzare la lettura a coda (chunk 64KB).
    for (let i = 1; i <= 2000; i++) {
      lines.push(JSON.stringify({ seq: i, agent: 'a', text: 'x'.repeat(90), time: `2026-01-01 10:00:${String(i % 60).padStart(2, '0')}` }));
    }
    fs.writeFileSync(path.join(swarmDir, 'board.jsonl'), lines.join('\n') + '\n');
    assert.equal(await lastBoardSeq(path.join(swarmDir, 'board.jsonl')), 2000);
  });
});

test('lastBoardSeq skips a corrupt trailing line', async () => {
  await withTempDir(async (base) => {
    const swarmDir = path.join(base, 'swarm');
    fs.mkdirSync(swarmDir, { recursive: true });
    fs.writeFileSync(
      path.join(swarmDir, 'board.jsonl'),
      [
        JSON.stringify({ seq: 1, agent: 'a', text: 'one' }),
        JSON.stringify({ seq: 2, agent: 'a', text: 'two' }),
        '{"seq":3,"agent":"a","text":"in write',
      ].join('\n') + '\n',
    );
    assert.equal(await lastBoardSeq(path.join(swarmDir, 'board.jsonl')), 2);
  });
});
