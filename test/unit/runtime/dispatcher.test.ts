import { describe, expect, it } from 'vitest';
import { parseCommand } from '../../../src/interfaces/validation.js';
import { createRuntime } from '../../../src/runtime/index.js';
import { renderAssignment } from '../../../src/runtime/selection.js';
import { activeState, FakeHost, makeServices, runningState } from './fakes.js';
import { artifact, member, task } from '../../fixtures/state.js';

describe('runtime dispatch', () => {
  it.each(['work', 'implementation', 'repair'] as const)('guides %s towards a text conclusion even when the member role is reviewer', (kind) => {
    const prompt = renderAssignment({ task: task({ kind }), member: member({ role: 'reviewer' }), attemptId: 'attempt-1', operationKey: 'operation-1' });
    const input = prompt.match(/^Input: (.+)$/m)?.[1] ?? '';

    expect(prompt).toContain('Task kind: ' + kind);
    expect(prompt).toContain('Put any review conclusion in summary or evidence. Omit verdict and findings.');
    expect(prompt).toContain('Evidence is an array of strings');
    expect(prompt).not.toContain('include a verdict');
    expect(parseCommand({ type: 'attempt.report', input: JSON.parse(input) })).toEqual({
      type: 'attempt.report',
      input: { teamId: 'team', attemptId: 'attempt-1', result: { outcome: 'succeeded', summary: 'Describe the result', evidence: ['Command and observed result'], checks: [] } },
    });
    if (kind !== 'work') expect(prompt).toContain('full commit SHA');
  });

  it('shows a parser-valid formal review example with the pinned input artifact', () => {
    const pinned = artifact();
    const prompt = renderAssignment({ task: task({ kind: 'review', inputArtifacts: [pinned] }), member: member({ permissionMode: 'read' }), attemptId: 'attempt-1', operationKey: 'operation-1' });
    const input = prompt.match(/^Input: (.+)$/m)?.[1] ?? '';

    expect(prompt).toContain('Task kind: review');
    expect(prompt).toContain('A successful review must include a verdict');
    expect(prompt).toContain('Include findings for changes_requested');
    expect(prompt).toContain('Evidence is an array of strings');
    expect(parseCommand({ type: 'attempt.report', input: JSON.parse(input) })).toMatchObject({
      input: { result: { outcome: 'succeeded', verdict: 'approved', artifact: pinned, evidence: ['Command and observed result'] } },
    });
  });

  it('keeps standalone messages free of structured report instructions', () => {
    const prompt = renderAssignment({ task: task({ kind: 'message' }), member: member(), attemptId: 'attempt-1', operationKey: 'operation-1' });

    expect(prompt).toContain('Task kind: message');
    expect(prompt).toContain('This is a standalone message turn; no structured task report is required.');
    expect(prompt).not.toContain('attempt.report');
  });

  it('renders the pinned path only when the immutable artifact provides one', () => {
    const pinned = artifact({ resource: '/workspace/repo', path: 'src/main.ts' });
    const pathless = artifact({ resource: '/workspace/repo' });
    delete pathless.path;
    const render = (inputArtifact: typeof pinned) => renderAssignment({ task: task({ kind: 'review', inputArtifacts: [inputArtifact] }), member: member({ permissionMode: 'read' }), attemptId: 'attempt-1', operationKey: 'operation-1' });

    expect(render(pinned)).toContain('/workspace/repo; path: src/main.ts');
    expect(render(pathless)).toContain('/workspace/repo)');
    expect(render(pathless)).not.toContain('; path:');
  });

  it('uses typed retry intent rather than event text to classify a reservation', async () => {
    const state = activeState();
    state.members[0].threadId = null;
    state.tasks[0].nextAttemptOrigin = 'manual';
    const retryReason = 'Review requested a deterministic regression case before retrying.';
    state.events.push({ id: 'retry-event', sequence: 1, teamId: 'team', subjectId: 'implementation', memberId: 'fox', type: 'task.retry_requested', summary: retryReason, createdAt: 1 });
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    const runtime = createRuntime(services, host);

    await runtime.tick();

    const saved = repository.read();
    expect(saved.attempts[0].origin).toBe('manual');
    expect(saved.tasks[0].nextAttemptOrigin).toBeUndefined();
    expect(saved.attempts[0].snapshot.task.nextAttemptOrigin).toBeUndefined();
    expect(saved.attempts[0].snapshot.text).not.toContain('Retry context: ' + retryReason);
    expect(host.deliveries).toHaveLength(1);
    runtime.dispose();
  });

  it('U02.01 durably reserves a first-spawn assignment and keeps its thread-only receipt UNKNOWN', async () => {
    const state = activeState();
    state.members[0].threadId = null;
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.beforeDeliver = (request) => {
      const persisted = repository.read();
      expect(persisted.attempts).toHaveLength(1);
      expect(persisted.tasks[0].status).toBe('dispatching');
      expect(persisted.members[0].status).toBe('busy');
      expect(persisted.outbox[0].status).toBe('sending');
      expect(request.operationKey).toBe(persisted.attempts[0].operationKey);
    };

    const runtime = createRuntime(services, host);
    await runtime.tick();

    const persisted = repository.read();
    expect(host.deliveries).toHaveLength(1);
    expect(persisted.tasks[0]).toMatchObject({ status: 'dispatching', waitReason: { code: 'awaiting_start' } });
    expect(persisted.attempts[0]).toMatchObject({ status: 'delivery_unknown', requestId: null, turnId: null, turnEnded: false });
    expect(persisted.attempts[0].snapshot.task).toEqual(state.tasks[0]);
    expect(persisted.attempts[0].snapshot.member).toEqual(state.members[0]);
    expect(persisted.attempts[0].snapshot.text).toContain('Implement the change');
    expect(persisted.attempts[0].snapshot.text).toContain('Unit tests pass');
    expect(persisted.attempts[0].snapshot.text).toContain(persisted.attempts[0].id);
    expect(persisted.outbox[0]).toMatchObject({ status: 'delivery_unknown', requestId: null, deliveryProof: { kind: 'thread_identity', threadId: 'new-thread-1' } });
    expect(persisted.members[0]).toMatchObject({ status: 'busy', threadId: 'new-thread-1' });
    expect(persisted.locks).toEqual([{ resource: '/project/fox', attemptId: persisted.attempts[0].id, teamId: 'team' }]);
    runtime.dispose();
  });

  it('U03.06 gives an explicit retry a fresh attempt and preserves its predecessor', async () => {
    const state = runningState();
    state.tasks[0].status = 'pending'; state.tasks[0].currentAttemptId = null; state.tasks[0].nextAttemptOrigin = 'manual';
    state.tasks[0].result = { outcome: 'failed', summary: 'The prior attempt failed.', evidence: [], checks: [] };
    state.attempts[0].status = 'failed'; state.attempts[0].turnEnded = true; state.attempts[0].result = structuredClone(state.tasks[0].result);
    state.outbox[0].status = 'delivered'; state.locks = []; state.members[0].status = 'ready';
    state.events.push({ id: 'retry-event', sequence: 10, teamId: 'team', subjectId: 'implementation', memberId: 'fox', type: 'task.retry_requested', summary: 'Retry after the typed fix.', createdAt: 10 });
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 9 });
    const runtime = createRuntime(services, host);

    await runtime.tick();

    const saved = repository.read();
    expect(saved.attempts).toHaveLength(2);
    expect(saved.attempts[0].id).toBe(state.attempts[0].id);
    expect(saved.attempts[1].id).not.toBe(saved.attempts[0].id);
    expect(saved.attempts[0].result?.summary).toBe('The prior attempt failed.');
    expect(saved.attempts[1].origin).toBe('manual');
    expect(saved.tasks[0].nextAttemptOrigin).toBeUndefined();
    expect(saved.attempts[1].snapshot.task.nextAttemptOrigin).toBeUndefined();
    expect(saved.outbox).toHaveLength(2);
    expect(host.deliveries).toHaveLength(1);
    runtime.dispose();
  });
});
