import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);
const EMPTY_TREE_HASH = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

export interface GitChangedFile {
  status: string;
  path: string;
  oldPath?: string;
}

export interface GitDiffPlan {
  repoRoot: string;
  baseLabel: string;
  workerLabel: string;
  basePoint: string;
  workerRef: string;
  compareWorkingTree: boolean;
  files: GitChangedFile[];
}

export function normalizeWorkspacePath(raw?: string): string {
  if (!raw) return '';
  const trimmed = raw.trim();
  if (/^file:\/\//i.test(trimmed)) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      return decodeURIComponent(trimmed.replace(/^file:\/\/\/?/i, ''));
    }
  }
  return trimmed;
}

export function parseGitNameStatus(stdout: string): GitChangedFile[] {
  const out: GitChangedFile[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line) continue;
    const parts = line.split('\t');
    const statusRaw = parts[0] || '';
    const status = statusRaw[0] || 'M';
    if ((status === 'R' || status === 'C') && parts.length >= 3) {
      out.push({ status, oldPath: parts[1], path: parts[2] });
    } else if (parts.length >= 2) {
      out.push({ status, path: parts[1] });
    }
  }
  return out;
}

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: 8000,
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
  });
  return stdout;
}

async function gitVerify(cwd: string, ref: string): Promise<string | null> {
  if (!ref) return null;
  try {
    const out = await runGit(cwd, ['rev-parse', '--verify', '--quiet', ref]);
    return out.trim() || null;
  } catch {
    return null;
  }
}

/**
 * Calcola il piano di diff Git tra il branch base e il branch/worktree di un worker.
 */
export async function resolveBranchDiffPlan(
  cwd: string,
  opts: { workerBranch?: string; baseBranch?: string },
): Promise<GitDiffPlan> {
  const repoRoot = path.resolve((await runGit(cwd, ['rev-parse', '--show-toplevel'])).trim());
  let currentBranch = '';
  try {
    currentBranch = (await runGit(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
  } catch {
    currentBranch = 'HEAD';
  }

  const workerBranchOk = opts.workerBranch ? await gitVerify(repoRoot, opts.workerBranch) : null;
  const workerRef = workerBranchOk ? (opts.workerBranch as string) : 'HEAD';
  const compareWorkingTree = workerRef === 'HEAD' || (Boolean(currentBranch) && workerRef === currentBranch);

  const candidates = [opts.baseBranch, 'origin/HEAD', 'main', 'master', currentBranch]
    .filter((c): c is string => Boolean(c && c !== 'HEAD' && c !== workerRef));
  let baseLabel = '';
  for (const cand of candidates) {
    if (await gitVerify(repoRoot, cand)) {
      baseLabel = cand;
      break;
    }
  }

  let basePoint = '';
  if (baseLabel) {
    try {
      basePoint = (await runGit(repoRoot, ['merge-base', baseLabel, workerRef])).trim();
    } catch {
      basePoint = baseLabel;
    }
  } else {
    const parent = await gitVerify(repoRoot, `${workerRef}~1`);
    basePoint = parent || EMPTY_TREE_HASH;
    baseLabel = parent ? `${workerRef}~1` : 'empty';
  }

  const diffArgs = compareWorkingTree
    ? ['diff', '--name-status', basePoint]
    : ['diff', '--name-status', basePoint, workerRef];
  const files = parseGitNameStatus(await runGit(repoRoot, diffArgs));

  if (compareWorkingTree) {
    try {
      const untracked = await runGit(repoRoot, ['ls-files', '--others', '--exclude-standard']);
      const seen = new Set(files.map((f) => f.path));
      for (const line of untracked.split(/\r?\n/)) {
        const rel = line.trim();
        if (rel && !seen.has(rel)) {
          files.push({ status: 'A', path: rel });
          seen.add(rel);
        }
      }
    } catch {
      /* ignore untracked errors */
    }
  }

  return {
    repoRoot,
    baseLabel,
    workerLabel: workerRef === 'HEAD' && currentBranch ? currentBranch : workerRef,
    basePoint,
    workerRef,
    compareWorkingTree,
    files,
  };
}

/** Legge il contenuto di un file da una specifica ref Git; restituisce stringa vuota se assente. */
export async function readGitFileAtRef(repoRoot: string, ref: string, relPath: string): Promise<string> {
  if (!ref || ref === EMPTY_TREE_HASH) return '';
  const posixRel = relPath.replace(/\\/g, '/');
  try {
    return await runGit(repoRoot, ['show', `${ref}:${posixRel}`]);
  } catch {
    return '';
  }
}

/** Risolve un path proveniente da `StepDetail.diffFile` rispetto al workspace del worker/IDE. */
export function resolveStepFilePath(rawPath: string, workspace?: string, fallbackRoot?: string): string | null {
  const clean = normalizeWorkspacePath(rawPath);
  if (!clean) return null;
  if (path.isAbsolute(clean) && fs.existsSync(clean)) return clean;
  if (process.platform !== 'win32' && !path.isAbsolute(clean)) {
    const rooted = `/${clean.replace(/^\/+/, '')}`;
    if (fs.existsSync(rooted)) return rooted;
  }
  for (const base of [normalizeWorkspacePath(workspace), normalizeWorkspacePath(fallbackRoot)]) {
    if (!base) continue;
    const candidate = path.resolve(base, clean);
    if (fs.existsSync(candidate)) return candidate;
  }
  return path.isAbsolute(clean) ? clean : null;
}
