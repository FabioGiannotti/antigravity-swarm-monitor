import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildRebriefDraft } from '../src/boardDraft';

test('buildRebriefDraft targets coordinator and strips original @worker mention', () => {
  const draft = buildRebriefDraft(
    {
      coordinator: 'lead',
      members: [
        { name: 'lead', role: 'coordinator' } as any,
        { name: 'worker-1', role: 'worker' } as any,
      ],
    },
    {
      name: 'worker-1',
      state: 'error',
      briefText: '@worker-1 **Obiettivo:**\nFix failing tests in auth.ts',
      taskTitle: 'Fix failing tests',
      activity: 'npm test failed',
    },
  );
  assert.equal(draft, '@lead retry/reassign task from @worker-1 (error): **Obiettivo:** Fix failing tests in auth.ts');
});

test('buildRebriefDraft falls back to taskTitle or activity when briefText is missing', () => {
  const draft = buildRebriefDraft(
    {
      members: [{ name: 'coord-main', role: 'coordinator' } as any],
    },
    {
      name: 'worker-2',
      state: 'stopped',
      taskTitle: 'Implement export command',
      activity: 'idle',
    },
  );
  assert.equal(draft, '@coord-main retry/reassign task from @worker-2 (stopped): Implement export command');
});
