import type { MemberView, SwarmView } from './model';

/**
 * Costruisce una bozza compatta per riassegnare tramite `@coordinator` il brief
 * originale di un worker andato in errore o fermato.
 */
export function buildRebriefDraft(swarm: Pick<SwarmView, 'coordinator' | 'members'>, member: Pick<MemberView, 'name' | 'state' | 'briefText' | 'taskTitle' | 'activity'>): string {
  const coord =
    swarm.coordinator ||
    swarm.members.find((m) => (m.role || '').toLowerCase() === 'coordinator')?.name ||
    'coordinator';
  const rawBrief = (member.briefText || '').replace(/^@[a-z0-9_-]+\s*/i, '').trim();
  const fallback = (member.taskTitle || member.activity || member.name).trim();
  const body = (rawBrief || fallback).replace(/\s+/g, ' ').trim();
  const clipped = body.length > 600 ? `${body.slice(0, 597)}...` : body;
  return `@${coord} retry/reassign task from @${member.name} (${member.state}): ${clipped}`;
}
