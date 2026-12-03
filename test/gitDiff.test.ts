import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { normalizeWorkspacePath, parseGitNameStatus, readGitFileAtRef, resolveBranchDiffPlan, resolveStepFilePath } from '../src/gitDiff';

test('normalizeWorkspacePath converts file URIs and keeps plain paths', () => {
  assert.equal(normalizeWorkspacePath('C:\\repo\\app'), 'C:\\repo\\app');
  if (process.platform === 'win32') {
    assert.equal(normalizeWorkspacePath('file:///C:/repo/my%20app').toLowerCase(), 'c:\\repo\\my app');
  } else {
    assert.equal(normalizeWorkspacePath('file:///tmp/my%20app'), '/tmp/my app');
  }
});

test('parseGitNameStatus handles modified, added, deleted and renamed entries', () => {
  const parsed = parseGitNameStatus('M\tsrc/a.ts\nA\tsrc/b.ts\nD\tsrc/c.ts\nR100\told.ts\tnew.ts\n');
  assert.deepEqual(parsed, [
    { status: 'M', path: 'src/a.ts' },
    { status: 'A', path: 'src/b.ts' },
    { status: 'D', path: 'src/c.ts' },
    { status: 'R', oldPath: 'old.ts', path: 'new.ts' },
  ]);
});

test('resolveBranchDiffPlan resolves base vs worker branch and reads file contents', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmmon-git-'));
  const git = (args: string[]) =>
    execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

  try {
    git(['init', '-b', 'main']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test']);

    fs.writeFileSync(path.join(repo, 'app.txt'), 'v1\n');
    git(['add', 'app.txt']);
    git(['commit', '-m', 'init']);

    git(['checkout', '-b', 'worker-1']);
    fs.writeFileSync(path.join(repo, 'app.txt'), 'v2\n');
    fs.writeFileSync(path.join(repo, 'extra.txt'), 'new\n');
    git(['add', 'app.txt', 'extra.txt']);
    git(['commit', '-m', 'worker changes']);

    git(['checkout', 'main']);

    const plan = await resolveBranchDiffPlan(repo, { workerBranch: 'worker-1', baseBranch: 'main' });
    assert.equal(plan.baseLabel, 'main');
    assert.equal(plan.workerLabel, 'worker-1');
    assert.equal(plan.compareWorkingTree, false);
    assert.deepEqual(plan.files, [
      { status: 'M', path: 'app.txt' },
      { status: 'A', path: 'extra.txt' },
    ]);

    const oldContent = await readGitFileAtRef(plan.repoRoot, plan.basePoint, 'app.txt');
    const newContent = await readGitFileAtRef(plan.repoRoot, plan.workerRef, 'app.txt');
    assert.equal(oldContent.trim(), 'v1');
    assert.equal(newContent.trim(), 'v2');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('resolveStepFilePath resolves relative and absolute paths against workspace', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmmon-file-'));
  const sub = path.join(dir, 'src');
  fs.mkdirSync(sub, { recursive: true });
  const target = path.join(sub, 'index.ts');
  fs.writeFileSync(target, 'export {};\n');
  try {
    assert.equal(resolveStepFilePath('src/index.ts', dir), target);
    assert.equal(resolveStepFilePath(target), target);
    assert.equal(resolveStepFilePath('missing/file.ts', dir), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
