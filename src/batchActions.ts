import type { HistoryItem, MemberView, SwarmView } from './model';

const TERMINATED_STATES = new Set(['killed', 'stopped', 'done']);
const CLEANABLE_WORKER_STATES = new Set(['killed', 'stopped', 'done', 'error']);

function isCoordinator(member: Pick<MemberView, 'name' | 'role'>, coordinatorName?: string): boolean {
  if ((member.role || '').toLowerCase() === 'coordinator') return true;
  if (coordinatorName && member.name.toLowerCase() === coordinatorName.toLowerCase()) return true;
  return false;
}

/** Restituisce i worker attivi (non coordinator) arrestabili di uno swarm. */
export function activeWorkerMembers(swarm: Pick<SwarmView, 'coordinator' | 'members'>): MemberView[] {
  return swarm.members.filter(
    (m) => Boolean(m.conversationId) && !isCoordinator(m, swarm.coordinator) && !TERMINATED_STATES.has(m.state),
  );
}

/** Restituisce i worker non-coordinator terminati (o in errore) ripulibili da disco. */
export function terminatedWorkerMembers(swarm: Pick<SwarmView, 'coordinator' | 'members'>): MemberView[] {
  return swarm.members.filter(
    (m) => Boolean(m.conversationId) && !isCoordinator(m, swarm.coordinator) && CLEANABLE_WORKER_STATES.has(m.state),
  );
}

/** True se lo swarm presenta loop/errori/stalli che giustificano uno stop batch dei worker. */
export function hasProblematicSwarmState(swarm: Pick<SwarmView, 'status' | 'alerts' | 'members'>): boolean {
  return (
    swarm.status === 'error' ||
    swarm.status === 'stalled' ||
    swarm.alerts.length > 0 ||
    swarm.members.some((m) => m.state === 'error' || m.state === 'blocked')
  );
}

/** Restituisce le conversazioni swarm nello storico che non risultano più in esecuzione. */
export function terminatedHistoryConversations(history: HistoryItem[]): HistoryItem[] {
  return history.filter((h) => Boolean(h.swarmId) && !/RUNNING/i.test(h.status || ''));
}
