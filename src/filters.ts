import type { ActivityEvent, DiffLine, StepDetail } from './model';

export type StepFilterKind = 'all' | 'command' | 'edit' | 'error';
export type ActivityFilterKind = 'all' | 'board' | 'tool' | 'planner' | 'error';

export function isStepError(st: StepDetail): boolean {
  return (
    st.status === 'error' ||
    st.kind === 'error' ||
    Boolean(st.error) ||
    Boolean(st.stderr && st.stderr.trim()) ||
    (st.exitCode !== undefined && st.exitCode !== null && st.exitCode !== 0)
  );
}

/** Filtra gli step del drawer Live Steps & Output per tipo/stato e query testuale. */
export function filterSteps(steps: StepDetail[], kind: StepFilterKind, query: string): StepDetail[] {
  const q = query.trim().toLowerCase();
  return steps.filter((st) => {
    if (kind === 'command' && st.kind !== 'command') return false;
    if (kind === 'edit' && st.kind !== 'edit') return false;
    if (kind === 'error' && !isStepError(st)) return false;

    if (!q) return true;
    const hay = [
      st.title,
      st.kind,
      st.command,
      st.stdout,
      st.stderr,
      st.diffFile,
      st.message,
      st.error,
      st.thinking,
    ]
      .filter(Boolean)
      .join('\n')
      .toLowerCase();
    return hay.includes(q);
  });
}

/** Filtra gli eventi dell'Activity feed per categoria e query testuale. */
export function filterActivity(events: ActivityEvent[], kind: ActivityFilterKind, query: string): ActivityEvent[] {
  const q = query.trim().toLowerCase();
  return events.filter((e) => {
    if (kind === 'board' && e.kind !== 'board' && e.kind !== 'brief' && e.kind !== 'done' && e.kind !== 'user') {
      return false;
    }
    if (kind === 'tool' && e.kind !== 'tool') return false;
    if (kind === 'planner' && e.kind !== 'planner') return false;
    if (kind === 'error' && e.kind !== 'error') return false;

    if (!q) return true;
    const hay = [
      e.agent,
      e.title,
      e.detail,
      e.kind,
      e.seq !== undefined ? `#${e.seq}` : '',
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    return hay.includes(q);
  });
}

/** Estrae il primo numero di riga target (`+<line>`) dall'header hunk di un diff. */
export function extractFirstDiffLine(diff?: DiffLine[]): number | undefined {
  if (!diff) return undefined;
  for (const line of diff) {
    if (line.sign === '@') {
      const m = /\+(\d+)/.exec(line.text);
      if (m) {
        const n = Number(m[1]);
        if (Number.isFinite(n) && n > 0) return n;
      }
    }
  }
  return undefined;
}
