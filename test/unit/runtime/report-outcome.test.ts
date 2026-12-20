import { describe, expect, it } from 'vitest';
import type { Actor, PluginState, Reconciliation, TaskResult } from '../../../src/contracts/index.js';
import { createCollaborationService } from '../../../src/collaboration/index.js';
import { createDomainService } from '../../../src/domain/index.js';
import { createRuntime } from '../../../src/runtime/index.js';
import { actor, member, task } from '../../fixtures/state.js';
import { activeState, FakeHost, makeServices, runningState } from './fakes.js';
import { producerReviewHarness } from '../../fixtures/producer-review.js';
import { SOURCE_REPORT_A } from '../../fixtures/review-artifact.js';
import { dependencyBlocker } from '../../../src/runtime/selection.js';

const worker: Actor = { ...actor, kind: 'worker', userId: 'worker', canManage: false, threadId: 'fox-thread' };
const success: TaskResult = { outcome: 'succeeded', summary: 'Explicit finished work', evidence: [], checks: [] };

function harness() {
  const state = runningState();
  state.members.push(member({ id: 'reader', permissionMode: 'read', threadId: 'reader-thread' }));
  state.tasks.push(task({ id: 'dependent', kind: 'work', memberId: 'reader', writeResource: null, dependencies: [{ kind: 'task', id: 'implementation' }] }));
  state.tasks.push(task({ id: 'same-member', kind: 'work', dependencies: [{ kind: 'task', id: 'implementation' }] }));
  const context = makeServices(state);
  const host = new FakeHost();
  host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'busy', cursor: 9 });
  host.threads.set('reader-thread', { id: 'reader-thread', projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 1 });
  const runtime = createRuntime(context.services, host);
  const collaboration = createCollaborationService(context.services);
  const report = (result: TaskResult) => collaboration.execute({ type: 'attempt.report', input: { teamId: 'team', attemptId: 'attempt', result } }, worker);
  return { ...context, host, runtime, report };
}

describe('explicit report logical outcome and physical occupancy', () => {
  it('opens the current review gate on the authorized approval report without an SDK end', async () => {
    const context = await producerReviewHarness(SOURCE_REPORT_A);
    const collaboration = createCollaborationService(context.services);
    const inputArtifact = context.repository.read().rounds[0]?.artifact;
    if (!inputArtifact) throw new Error('Review precondition needs an artifact');
    await collaboration.execute({ type: 'attempt.report', input: { teamId: 'team', attemptId: 'review-attempt', result: { ...success, artifact: inputArtifact, verdict: 'approved' } } }, { ...worker, threadId: 'review-thread' });
    const { state: saved, proofs } = context.repository.readWithProofs();
    expect(saved.attempts.find(item => item.id === 'review-attempt')?.turnEnded).toBe(false);
    expect(dependencyBlocker(saved, [{ kind: 'gate', id: 'gate-1' }], proofs)).toBeNull();
    expect(saved.members.find(item => item.id === 'reviewer')?.status).toBe('busy');
  });

  it('accepts a continuation answer after a review report while the reviewer is still busy', async () => {
    const context = await producerReviewHarness(SOURCE_REPORT_A);
    const collaboration = createCollaborationService(context.services);
    const inputArtifact = context.repository.read().rounds[0]?.artifact;
    if (!inputArtifact) throw new Error('Review precondition needs an artifact');
    await collaboration.execute({ type: 'attempt.report', input: { teamId: 'team', attemptId: 'review-attempt', result: { ...success, artifact: inputArtifact, verdict: 'needs_decision' } } }, { ...worker, threadId: 'review-thread' });
    const decision = context.repository.read().decisions[0];
    if (!decision) throw new Error('Review report must create its decision');
    await collaboration.execute({ type: 'decision.answer', input: { teamId: 'team', decisionId: decision.id, answer: ' Please inspect the same artifact again. ', requestKey: 'answer-before-physical-end' } }, actor);
    const saved = context.repository.read();
    expect(saved.rounds).toHaveLength(2);
    expect(saved.decisions[0]?.answer).toBe(' Please inspect the same artifact again. ');
    expect(saved.attempts.find(item => item.id === 'review-attempt')?.turnEnded).toBe(false);
  });

  it('accepts a current bound worker report without requiring a request or turn binding', async () => {
    const h = harness();
    h.repository.transaction(state => {
      state.attempts[0]!.status = 'delivery_unknown';
      state.attempts[0]!.requestId = null;
      state.attempts[0]!.turnId = null;
      state.tasks[0]!.status = 'blocked';
      state.tasks[0]!.waitReason = { code: 'delivery_unknown', message: 'No native request join', relatedIds: ['attempt'] };
      state.outbox[0]!.status = 'delivery_unknown';
      state.outbox[0]!.requestId = null;
      state.outbox[0]!.deliveryProof = { kind: 'thread_identity', threadId: 'fox-thread' };
    });
    await h.report(success);
    const saved = h.repository.read();
    expect(saved.tasks[0]).toMatchObject({ status: 'succeeded', result: success });
    expect(saved.attempts[0]).toMatchObject({ status: 'succeeded', turnEnded: false, turnId: null, requestId: null });
    expect(saved.outbox[0]?.status).toBe('delivery_unknown');
    expect(saved.members[0]?.status).toBe('busy');
  });

  it('rejects a first report before trusted member/attempt thread binding', async () => {
    const h = harness();
    h.repository.transaction(state => { state.members[0]!.threadId = null; state.attempts[0]!.threadId = null; });
    const before = h.repository.read();
    await expect(h.report(success)).rejects.toMatchObject({ code: 'forbidden' });
    expect(h.repository.read()).toEqual(before);
  });

  it('dispatches a different member dependency before SDK end while keeping the reporter and write lock busy', async () => {
    const h = harness();
    try {
      await h.runtime.start();
      await h.report(success);
      await h.runtime.tick();
      const saved = h.repository.read();
      expect(saved.tasks.find(item => item.id === 'dependent')?.currentAttemptId).not.toBeNull();
      expect(saved.tasks.find(item => item.id === 'same-member')?.waitReason?.code).toBe('member_busy');
      expect(saved.attempts.find(item => item.id === 'attempt')).toMatchObject({ status: 'succeeded', turnEnded: false });
      expect(saved.members.find(item => item.id === 'fox')?.status).toBe('busy');
      expect(saved.locks).toContainEqual({ teamId: 'team', resource: '/project/fox', attemptId: 'attempt' });
    } finally { h.runtime.dispose(); }
  });

  it('a late failed SDK end releases occupancy but cannot overturn an accepted successful report', async () => {
    const h = harness();
    try {
      await h.runtime.start();
      await h.report(success);
      h.clock.advance(700_000);
      await h.runtime.tick();
      expect(h.repository.read().attempts[0]?.status).toBe('succeeded');
      h.host.emit({ type: 'ended', threadId: 'fox-thread', requestId: 'request', turnId: 'foreign-turn', outcome: 'failed' });
      expect(h.repository.read().attempts[0]?.turnEnded).toBe(false);
      h.host.emit({ type: 'ended', threadId: 'fox-thread', requestId: 'request', turnId: 'turn', outcome: 'failed' });
      await h.runtime.tick();
      const saved = h.repository.read();
      expect(saved.tasks[0]).toMatchObject({ status: 'succeeded', result: success });
      expect(saved.attempts[0]).toMatchObject({ status: 'succeeded', turnEnded: true, result: success });
      expect(saved.locks.some(item => item.attemptId === 'attempt')).toBe(false);
    } finally { h.runtime.dispose(); }
  });

  it('releases reported occupancy on a fresh current idle observation without fabricating turnEnded', async () => {
    const h = harness();
    try {
      await h.runtime.start();
      await h.report(success);
      const available = { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'idle' as const, cursor: 10, pendingDelivery: false };
      h.host.threads.set('fox-thread', available);
      await h.runtime.tick();
      const saved = h.repository.read();
      expect(saved.attempts[0]).toMatchObject({ status: 'succeeded', turnEnded: false, result: success });
      expect(saved.locks.some(item => item.attemptId === 'attempt')).toBe(false);
      expect(saved.tasks.find(item => item.id === 'same-member')?.currentAttemptId).not.toBeNull();
      expect(saved.attempts.filter(item => item.memberId === 'fox')).toHaveLength(2);
      h.host.emit({ type: 'ended', threadId: 'fox-thread', requestId: 'request', turnId: 'turn', outcome: 'failed' });
      expect(h.repository.read().members.find(item => item.id === 'fox')?.status).toBe('busy');
      expect(h.repository.read().attempts[1]?.turnEnded).toBe(false);
    } finally { h.runtime.dispose(); }
  });

  it.each<{ name: string; mutate: (state: PluginState) => void }>([
    { name: 'replaced current attempt', mutate: state => { state.tasks[0]!.currentAttemptId = 'new-attempt'; } },
    { name: 'changed member session generation', mutate: state => { state.members[0]!.sessionHistory.push({ threadId: 'old', role: 'implementer', model: 'model', replacedAt: 1 }); } },
    { name: 'changed outbound lease', mutate: state => { state.outbox[0]!.leaseToken = 'new-lease'; } },
    { name: 'changed native request proof', mutate: state => { state.outbox[0]!.deliveryProof = { kind: 'request_sequence', threadId: 'fox-thread', messageSequence: 20, requestId: 'new-request', turnId: 'new-turn' }; } },
  ])('does not apply an idle observation across $name', async scenario => {
    const h = harness();
    try {
      await h.runtime.start();
      await h.report(success);
      const originalInspect = h.host.inspectThread.bind(h.host);
      let changed = false;
      h.host.inspectThread = async id => {
        if (id !== 'fox-thread') return originalInspect(id);
        if (!changed) { changed = true; h.repository.transaction(scenario.mutate); }
        return { id, projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 10, pendingDelivery: false };
      };
      await h.runtime.tick();
      expect(h.repository.read().locks.some(item => item.attemptId === 'attempt')).toBe(true);
      expect(h.repository.read().attempts[0]?.turnEnded).toBe(false);
    } finally { h.runtime.dispose(); }
  });

  it('holds a real in-flight SDK call even if the known member reports and an overlapping runtime observes idle', async () => {
    const context = makeServices(activeState());
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 1, pendingDelivery: false });
    const collaboration = createCollaborationService(context.services);
    const runtime = createRuntime(context.services, host);
    let inspected = false;
    host.beforeDeliver = async request => {
      if (!request.member) return;
      const current = context.repository.read().tasks[0]?.currentAttemptId;
      if (!current) throw new Error('SDK send must have a reserved current attempt');
      await collaboration.execute({ type: 'attempt.report', input: { teamId: 'team', attemptId: current, result: success } }, worker);
      const overlapping = createRuntime(context.services, host);
      try {
        await overlapping.start();
        inspected = true;
        expect(context.repository.read().locks).toHaveLength(1);
        expect(context.repository.read().members[0]?.status).toBe('busy');
      } finally { overlapping.dispose(); }
    };
    try {
      await runtime.start();
      expect(inspected).toBe(true);
      expect(context.repository.read().tasks[0]?.status).toBe('succeeded');
      await runtime.tick();
      expect(context.repository.read().members[0]?.status).toBe('ready');
      expect(context.repository.read().attempts[0]?.turnEnded).toBe(false);
    } finally { runtime.dispose(); }
  });

  it('a delayed receipt cannot rebusy a released generation or release the next assignment', async () => {
    const h = harness();
    let resolve!: (value: Reconciliation) => void;
    const response = new Promise<Reconciliation>(done => { resolve = done; });
    try {
      await h.runtime.start();
      await h.report(success);
      const proof = h.repository.read().outbox[0]?.deliveryProof;
      if (!proof) throw new Error('The saved delivery needs native receipt evidence');
      h.host.beforeReconcile = async () => response;
      const reconciliation = h.runtime.reconcile('implementation');
      h.host.beforeReconcile = undefined;
      h.host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 10, pendingDelivery: false });
      await h.runtime.tick();
      const newAttemptId = h.repository.read().tasks.find(item => item.id === 'same-member')?.currentAttemptId;
      expect(newAttemptId).toBeTruthy();
      resolve({ status: 'delivered', receipt: { threadId: 'fox-thread', queueId: null, requestId: 'request', turnId: 'turn', proof } });
      expect(await reconciliation).toEqual({ status: 'stale' });
      expect(h.repository.read().tasks[0]).toMatchObject({ status: 'succeeded', result: success });
      expect(h.repository.read().members[0]?.status).toBe('busy');
      expect(h.repository.read().attempts.find(item => item.id === newAttemptId)?.turnEnded).toBe(false);
      expect(h.repository.read().locks.some(item => item.attemptId === newAttemptId)).toBe(true);
    } finally { h.runtime.dispose(); }
  });

  it('rejects a stable idle observation for a member session different from the assignment snapshot', async () => {
    const h = harness();
    try {
      await h.runtime.start();
      await h.report(success);
      h.repository.transaction(state => { state.members[0]!.sessionHistory.push({ threadId: 'old', role: 'implementer', model: 'model', replacedAt: 1 }); });
      h.host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 10, pendingDelivery: false });
      await h.runtime.tick();
      expect(h.repository.read().locks.some(item => item.attemptId === 'attempt')).toBe(true);
    } finally { h.runtime.dispose(); }
  });

  it('does not release reported occupancy while the SDK still has a pending delivery', async () => {
    const h = harness();
    try {
      await h.runtime.start();
      await h.report(success);
      const pending = { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'idle' as const, cursor: 10, pendingDelivery: true };
      h.host.threads.set('fox-thread', pending);
      await h.runtime.tick();
      expect(h.repository.read().locks.some(item => item.attemptId === 'attempt')).toBe(true);
      expect(h.repository.read().tasks.find(item => item.id === 'same-member')?.currentAttemptId).toBeNull();
    } finally { h.runtime.dispose(); }
  });

  it('keeps an explicit blocker visible without silently spending automatic retry budget', async () => {
    const h = harness();
    h.repository.transaction(state => { state.teams[0]!.limits.automaticAttempts = 3; });
    try {
      await h.runtime.start();
      await h.report({ ...success, outcome: 'blocked', summary: 'Needs operator input' });
      h.host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 10 });
      h.host.emit({ type: 'ended', threadId: 'fox-thread', requestId: 'request', turnId: 'turn', outcome: 'completed' });
      await h.runtime.tick();
      const saved = h.repository.read();
      expect(saved.tasks[0]).toMatchObject({ status: 'blocked', result: { outcome: 'blocked' } });
      expect(saved.attempts.filter(item => item.taskId === 'implementation')).toHaveLength(1);
      expect(saved.tasks[0]?.nextAttemptOrigin).toBeUndefined();
    } finally { h.runtime.dispose(); }
  });

  it('team stop cancels physical occupancy without changing an accepted report outcome', async () => {
    const h = harness();
    try {
      await h.runtime.start();
      await h.report(success);
      await createDomainService(h.services).execute({ type: 'team.stop', input: { teamId: 'team', expectedPlanVersion: 1, requestKey: 'stop-reported-work' } }, actor);
      expect(h.repository.read().teams[0]?.status).toBe('stopping');
      h.host.cancelResult = 'confirmed';
      await h.runtime.tick();
      const saved = h.repository.read();
      expect(saved.tasks[0]).toMatchObject({ status: 'succeeded', result: success });
      expect(saved.attempts[0]).toMatchObject({ status: 'succeeded', result: success, turnEnded: true });
      expect(saved.members[0]?.status).toBe('ready');
      expect(saved.teams[0]?.status).toBe('stopped');
    } finally { h.runtime.dispose(); }
  });

  it('queues a manual retry on an explicit failure before end and preserves it across restart and late end', async () => {
    const h = harness();
    const failure: TaskResult = { ...success, outcome: 'failed', summary: 'Explicit failed work' };
    try {
      await h.runtime.start();
      await h.report(failure);
      await createDomainService(h.services).execute({ type: 'task.retry', input: { teamId: 'team', taskId: 'implementation', reason: 'Retry explicit report', requestKey: 'report-retry', expectedPlanVersion: 1 } }, actor);
      await h.runtime.tick();
      expect(h.repository.read().tasks[0]).toMatchObject({ status: 'blocked', nextAttemptOrigin: 'manual', result: null });
      expect(h.repository.read().attempts).toHaveLength(1);
      h.runtime.dispose();
      const resumed = createRuntime(h.services, h.host);
      try {
        await resumed.start();
        expect(h.repository.read().attempts).toHaveLength(1);
        h.host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 10 });
        h.host.emit({ type: 'ended', threadId: 'fox-thread', requestId: 'request', turnId: 'turn', outcome: 'completed' });
        await resumed.tick();
        const saved = h.repository.read();
        expect(saved.attempts[0]).toMatchObject({ status: 'failed', turnEnded: true, result: failure });
        expect(saved.attempts.find(item => item.taskId === 'implementation' && item.id !== 'attempt')).toMatchObject({ origin: 'manual' });
        expect(saved.tasks[0]?.result).toBeNull();
      } finally { resumed.dispose(); }
    } finally { h.runtime.dispose(); }
  });
});
