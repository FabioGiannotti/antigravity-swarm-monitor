import * as fs from 'fs';
import * as path from 'path';

export interface WatchTarget {
  /** Direttiva da monitorare (board.jsonl, members.json, steps/, logs/ vivono qui). */
  dir: string;
  /** Id stabile per il log (es. conversationId + tipo). */
  label: string;
}

export interface WatcherStats {
  active: number;
  lastEventAt: number | null;
  lastEventLabel: string | null;
  errors: string[];
}

/**
 * Watcher "push" sugli swarm dir di Antigravity: al primo evento di scrittura
 * (nuovo messaggio in board.jsonl, cambio members.json, nuovo step) invoca
 * `onChange` con debounce. Il polling periodico resta solo come heartbeat.
 *
 * Nota: gli swarm vivono fuori dal workspace (~/.gemini), quindi si usa
 * `fs.watch` mirato invece di vscode.workspace.createFileSystemWatcher.
 */
export class SwarmWatcher {
  private watchers = new Map<string, fs.FSWatcher>();
  private errors: string[] = [];
  private lastEventAt: number | null = null;
  private lastEventLabel: string | null = null;
  private timer: NodeJS.Timeout | undefined;
  private disposed = false;
  readonly maxTargets: number;
  private debounceMs: number;
  private onChange: () => void;

  constructor(onChange: () => void, opts: { maxTargets?: number; debounceMs?: number } = {}) {
    this.onChange = onChange;
    this.maxTargets = opts.maxTargets ?? 60;
    this.debounceMs = opts.debounceMs ?? 250;
  }

  /**
   * Allinea il set di directory monitorate all'elenco corrente.
   * Le directory non più presenti vengono rimosse; i nuovi entrati vengono
   * aggiunti finché non si raggiunge `maxTargets` (ordine = priorità).
   */
  sync(targets: WatchTarget[]): void {
    if (this.disposed) return;
    const resolved = targets.map((t) => ({ key: path.resolve(t.dir), label: t.label }));
    const wanted = new Set(resolved.map((r) => r.key));
    // Libera prima gli slot dei target usciti, così eventuali nuovi target entro maxTargets entrano subito.
    for (const key of [...this.watchers.keys()]) {
      if (!wanted.has(key)) this.drop(key);
    }
    for (const { key, label } of resolved) {
      if (!this.watchers.has(key)) {
        if (this.watchers.size >= this.maxTargets) continue;
        try {
          const w = fs.watch(key, (eventType, filename) => {
            // rename di file sostituiti (members.json riscritto) → comunque rilevante.
            this.noteEvent(label);
            this.schedule(eventType || 'change', String(filename || ''));
          });
          w.on('error', (err) => {
            this.pushError(`${label}: ${err.message}`);
            this.drop(key);
          });
          this.watchers.set(key, w);
        } catch (err: any) {
          this.pushError(`${label}: ${err?.message || err}`);
        }
      }
    }
  }

  private drop(key: string): void {
    const w = this.watchers.get(key);
    this.watchers.delete(key);
    if (w) {
      try {
        w.close();
      } catch {
        /* noop */
      }
    }
  }

  private noteEvent(label: string): void {
    this.lastEventAt = Date.now();
    this.lastEventLabel = label;
  }

  private schedule(_eventType: string, _filename: string): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (!this.disposed) this.onChange();
    }, this.debounceMs);
  }

  private pushError(msg: string): void {
    this.errors.push(msg.slice(0, 200));
    if (this.errors.length > 20) this.errors.splice(0, this.errors.length - 20);
  }

  stats(): WatcherStats {
    return { active: this.watchers.size, lastEventAt: this.lastEventAt, lastEventLabel: this.lastEventLabel, errors: [...this.errors] };
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    for (const key of [...this.watchers.keys()]) this.drop(key);
  }
}
