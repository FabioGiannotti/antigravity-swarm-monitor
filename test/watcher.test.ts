import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { SwarmWatcher } from '../src/watcher';

test('SwarmWatcher sync drops stale targets before adding new ones at maxTargets', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmmon-watch-'));
  const d1 = path.join(base, 'd1');
  const d2 = path.join(base, 'd2');
  const d3 = path.join(base, 'd3');
  const d4 = path.join(base, 'd4');
  for (const d of [d1, d2, d3, d4]) fs.mkdirSync(d, { recursive: true });

  let changes = 0;
  const watcher = new SwarmWatcher(() => { changes++; }, { maxTargets: 2, debounceMs: 20 });
  try {
    watcher.sync([
      { dir: d1, label: 'd1' },
      { dir: d2, label: 'd2' },
    ]);
    assert.equal(watcher.stats().active, 2);

    // Replace both targets in one sync call while at maxTargets=2.
    watcher.sync([
      { dir: d3, label: 'd3' },
      { dir: d4, label: 'd4' },
    ]);
    assert.equal(watcher.stats().active, 2);

    // Verify d4 (second new target) is actively watched right away.
    fs.writeFileSync(path.join(d4, 'board.jsonl'), '{"seq":1}\n');
    await new Promise((r) => setTimeout(r, 120));
    assert.ok(changes >= 1);
    assert.equal(watcher.stats().lastEventLabel, 'd4');
  } finally {
    watcher.dispose();
    fs.rmSync(base, { recursive: true, force: true });
  }
});
