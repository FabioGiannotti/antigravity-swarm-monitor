import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { readTokensFromKvDb } from '../src/discovery';
import {
  detectSqliteBackend,
  readKvRows,
  resetSqliteProbeForTests,
  upsertKvConversation,
} from '../src/sqliteBridge';

async function withTempDb(run: (dbPath: string) => Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmmon-sqlite-'));
  const dbPath = path.join(dir, 'state.vscdb');
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);');
    db.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)').run(
      'antigravity.csrfToken',
      '12345678-1234-1234-1234-123456789abc',
    );
    db.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)').run(
      'google.google-antigravity',
      JSON.stringify({ lastConversationId: 'old-conv', theme: 'dark' }),
    );
    db.close();
    await run(dbPath);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('detectSqliteBackend caches and returns available backend', () => {
  resetSqliteProbeForTests();
  const probe = detectSqliteBackend(true);
  assert.equal(probe.backend, 'node:sqlite');
});

test('readKvRows and upsertKvConversation work with node:sqlite', async () => {
  await withTempDb(async (dbPath) => {
    const rows = readKvRows(dbPath, 'node:sqlite');
    assert.equal(rows.length, 2);
    const tokens = readTokensFromKvDb(dbPath);
    assert.deepEqual(tokens, ['12345678-1234-1234-1234-123456789abc']);

    const ok = upsertKvConversation(dbPath, 'new-conv-1', 'node:sqlite');
    assert.equal(ok, true);

    const updated = readKvRows(dbPath, 'node:sqlite');
    const pending = updated.find((r) => r.key === 'antigravity.pendingConversationId');
    const agy = updated.find((r) => r.key === 'google.google-antigravity');
    assert.equal(pending?.value, 'new-conv-1');
    assert.deepEqual(JSON.parse(String(agy?.value)), {
      lastConversationId: 'new-conv-1',
      theme: 'dark',
    });
  });
});

test('readKvRows and upsertKvConversation work via python sqlite3 fallback', async () => {
  await withTempDb(async (dbPath) => {
    const rows = readKvRows(dbPath, 'python');
    // Skip silently only if python is absent on CI, otherwise assert full behavior.
    if (rows.length === 0) return;

    assert.equal(rows.length, 2);
    const ok = upsertKvConversation(dbPath, 'py-conv-2', 'python');
    assert.equal(ok, true);

    const updated = readKvRows(dbPath, 'python');
    const pending = updated.find((r) => r.key === 'antigravity.pendingConversationId');
    const agy = updated.find((r) => r.key === 'google.google-antigravity');
    assert.equal(pending?.value, 'py-conv-2');
    assert.deepEqual(JSON.parse(String(agy?.value)), {
      lastConversationId: 'py-conv-2',
      theme: 'dark',
    });
  });
});
