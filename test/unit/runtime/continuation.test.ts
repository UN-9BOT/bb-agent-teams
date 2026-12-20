import { describe, expect, it } from 'vitest';
import type { Actor, Decision, PluginState, TaskResult } from '../../../src/contracts/model.js';
import { dependencyBlocker, reviewRoundSourceLineageIsValid, waitReason, isCandidate } from '../../../src/runtime/selection.js';
import { createRuntime } from '../../../src/runtime/index.js';
import { actor as ownerActor, artifact, attempt as createAttempt, member, outbox, task } from '../../fixtures/state.js';
import { reviewChainTaskProblem } from '../../../src/domain/review-chain-policy.js';
import { createDomainService } from '../../../src/domain/index.js';
import type { PrivateProofReader } from '../../../src/contracts/private-proofs.js';
import { producerReviewHarness } from '../../fixtures/producer-review.js';
import { SOURCE_REPORT_A } from '../../fixtures/review-artifact.js';
import { activeReviewScenario, collaborationHarness } from '../collaboration/fakes.js';
import { activeState, FakeHost, makeServices, runningState } from './fakes.js';

function answeredDecision(patch: Partial<Decision> = {}): Decision {
  return { id: 'decision-1', teamId: 'team', taskId: 'implementation', memberId: 'fox', requestedBy: 'captain', question: 'Continue?', reason: 'Need a decision', options: ['Continue', 'Stop this review chain'], status: 'answered', answer: 'Continue', answeredBy: 'owner', createdAt: 1_800_000_000_000, answeredAt: 1_800_000_000_100, continuationAttemptId: null, ...patch };
}

function reviewContinuationState(): ReturnType<typeof runningState> {
  const state = runningState();
  const report = { outcome: 'succeeded' as const, summary: 'implementation accepted', evidence: [], checks: [], artifact: artifact() };
  state.tasks = [
    task({ kind: 'implementation', reviewRoundId: 'origin-round', status: 'succeeded', gateId: 'gate', currentAttemptId: 'attempt', attemptIds: ['attempt'], result: structuredClone(report) }),
    task({ id: 'origin-review', kind: 'review', name: 'Old review', memberId: 'reviewer', status: 'ready', writeResource: null, inputArtifacts: [artifact()], gateId: 'gate', reviewRoundId: 'origin-round' }),
    task({ id: 'child-review', kind: 'review', name: 'Current review', memberId: 'reviewer', status: 'ready', writeResource: null, inputArtifacts: [artifact()], gateId: 'gate', reviewRoundId: 'child-round' }),
  ];
  state.attempts[0].status = 'succeeded';
  state.attempts[0].turnEnded = true;
  state.attempts[0].finishedAt = 1_800_000_000_001;
  state.attempts[0].result = structuredClone(report);
  state.attempts[0].snapshot.task.kind = 'implementation';
  state.attempts[0].snapshot.task.gateId = 'gate';
  state.attempts[0].snapshot.task.reviewRoundId = 'origin-round';
  state.members.push(member({ id: 'reviewer', name: 'Reviewer', role: 'reviewer', permissionMode: 'read', threadId: 'review-thread' }));
  state.outbox = [outbox({ status: 'delivered', requestId: 'request' })];
  state.locks = [];
  state.gates = [{ id: 'gate', teamId: 'team', implementationTaskId: 'implementation', originalMemberId: 'fox', reviewerId: 'reviewer', status: 'waiting', currentRoundId: 'child-round', maxRepairRounds: 2 }];
  state.rounds = [
    { id: 'origin-round', teamId: 'team', gateId: 'gate', number: 1, implementationTaskId: 'implementation', reviewTaskId: 'origin-review', repairTaskId: null, artifact: artifact(), verdict: 'needs_decision', findings: [], nextRoundId: 'child-round' },
    { id: 'child-round', teamId: 'team', gateId: 'gate', number: 2, implementationTaskId: 'implementation', reviewTaskId: 'child-review', repairTaskId: null, artifact: artifact(), verdict: null, findings: [], nextRoundId: null },
  ];
  state.decisions = [answeredDecision({ continuationTarget: { kind: 'review_gate', gateId: 'gate', roundId: 'origin-round' } })];
  return state;
}

describe('runtime decisions and member mail', () => {
  it('does not infer a review continuation from source taskId without a typed round target', async () => {
    const state = runningState();
    state.tasks[0].status = 'waiting_decision';
    state.tasks[0].gateId = 'gate';
    state.tasks[0].waitReason = { code: 'decision', message: 'Waiting for captain', relatedIds: ['decision-1'] };
    state.decisions = [answeredDecision({ continuationTarget: undefined })];
    state.gates = [{ id: 'gate', teamId: 'team', implementationTaskId: 'implementation', originalMemberId: 'fox', reviewerId: 'reviewer', status: 'waiting_decision', currentRoundId: 'round-1', maxRepairRounds: 2 }];
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'busy', cursor: 9 });
    const runtime = createRuntime(services, host);
    await runtime.start();

    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 10 });
    host.emit({ type: 'ended', threadId: 'fox-thread', requestId: 'request', turnId: 'turn', outcome: 'completed' });
    await runtime.tick();
    const saved = repository.read();
    expect(saved.attempts).toHaveLength(1);
    expect(saved.attempts[0].turnEnded).toBe(true);
    expect(saved.tasks[0].status).toBe('waiting_decision');
    expect(saved.decisions[0].continuationAttemptId).toBeNull();
    expect(host.deliveries).toHaveLength(0);
    runtime.dispose();
  });

  it('R06 reserves only the exact current successor candidate and never revives source or stale-round tasks', async () => {
    const h = await producerReviewHarness(SOURCE_REPORT_A, false);
    const current = await h.continueReview({ ...SOURCE_REPORT_A, verdict: 'needs_decision' });
    const { services, repository, host } = h;
    const prior = repository.read();
    const priorDeliveries = structuredClone(host.deliveries);
    expect(prior.attempts).toHaveLength(2);
    expect(priorDeliveries).toHaveLength(2);
    expect(prior.decisions.find(item => item.id === current.decisionId)?.continuationAttemptId ?? null).toBeNull();
    const runtime = createRuntime(services, host);
    await runtime.start();
    const saved = repository.read();
    const added = saved.attempts.filter(item => !prior.attempts.some(previous => previous.id === item.id));
    expect(saved.attempts).toHaveLength(3);
    expect(added).toHaveLength(1);
    const next = added[0]!;
    expect(saved.decisions.find(item => item.id === current.decisionId)?.continuationAttemptId).toBe(next.id);
    expect(next).toMatchObject({ taskId: current.childId, memberId: 'reviewer', origin: 'decision' });
    expect(next.snapshot.continuation).toEqual({ decisionId: current.decisionId, answer: 'Continue' });
    expect(saved.tasks.find(item => item.id === 'implementation')).toMatchObject({ currentAttemptId: 'attempt', status: 'succeeded' });
    expect(prior.tasks.find(item => item.id === current.originReviewId)).toMatchObject({ status: 'succeeded', currentAttemptId: 'review-attempt' });
    expect(saved.tasks.find(item => item.id === current.originReviewId)).toMatchObject({ status: 'succeeded', currentAttemptId: 'review-attempt' });
    expect(added.filter(item => ['implementation', current.originReviewId].includes(item.taskId))).toHaveLength(0);
    expect(saved.outbox.filter(row => row.kind === 'assignment' && row.attemptId === next.id)).toHaveLength(1);
    for (const previous of prior.attempts) expect(saved.attempts.find(item => item.id === previous.id)).toEqual(previous);
    expect(host.deliveries).toHaveLength(3);
    expect(host.deliveries.slice(0, 2)).toEqual(priorDeliveries);
    expect(host.deliveries[2]?.member?.id).toBe('reviewer');
    await runtime.tick();
    expect(repository.read().attempts).toHaveLength(3);
    expect(host.deliveries).toHaveLength(3);
    runtime.dispose();
    const reloaded = createRuntime(services, host);
    await reloaded.start();
    await reloaded.tick();
    expect(repository.read().attempts).toHaveLength(3);
    expect(repository.read().decisions.find(item => item.id === current.decisionId)?.continuationAttemptId).toBe(next.id);
    expect(host.deliveries).toHaveLength(3);
    expect(host.deliveries.slice(0, 2)).toEqual(priorDeliveries);
    reloaded.dispose();
  });

  it('R06 rejects an explicitly restored READY old-origin projection by stale role, not missing proof or spent budget', async () => {
    const h = await producerReviewHarness(SOURCE_REPORT_A, false, { automaticAttempts: 2 });
    const current = await h.continueReview({ ...SOURCE_REPORT_A, verdict: 'needs_decision' });
    const original = h.repository.readWithProofs();
    const sourceReceipt = original.proofs.get('report-acceptance', 'attempt');
    const reviewReceipt = original.proofs.get('report-acceptance', 'review-attempt');
    expect(sourceReceipt).not.toBeNull();
    expect(reviewReceipt).not.toBeNull();
    h.repository.transaction(state => {
      // Intentional restored projection corruption only; actual old frames/results/receipts stay intact.
      const oldOrigin = state.tasks.find(item => item.id === current.originReviewId)!;
      oldOrigin.status = 'ready';
      oldOrigin.currentAttemptId = null;
      oldOrigin.result = null;
    });
    const before = h.repository.readWithProofs();
    const oldOrigin = before.state.tasks.find(item => item.id === current.originReviewId)!;
    const reviewer = before.state.members.find(item => item.id === 'reviewer')!;
    expect(isCandidate(oldOrigin)).toBe(true);
    expect(reviewer.status).toBe('ready');
    expect(before.state.teams[0]!.limits.automaticAttempts).toBe(2);
    expect(before.state.attempts.filter(item => item.taskId === oldOrigin.id && item.origin === 'automatic')).toHaveLength(1);
    expect(waitReason(before.state, oldOrigin, before.state.teams[0]!, reviewer, before.proofs)).toMatchObject({ code: 'review_input', message: 'Task targets a stale or completed review round.' });
    const priorDeliveries = structuredClone(h.host.deliveries);
    const runtime = createRuntime(h.services, h.host);
    try {
      await runtime.start();
      const after = h.repository.readWithProofs();
      const added = after.state.attempts.filter(item => !before.state.attempts.some(prior => prior.id === item.id));
      expect(added).toHaveLength(1);
      expect(added[0]?.taskId).toBe(current.childId);
      expect(added.filter(item => ['implementation', current.originReviewId].includes(item.taskId))).toHaveLength(0);
      const stillStale = after.state.tasks.find(item => item.id === current.originReviewId)!;
      expect(isCandidate(stillStale)).toBe(true);
      // dispatchReadyCandidates rejects stale roles in its policy prefilter without emitting a wait event.
      expect(reviewChainTaskProblem(after.state, stillStale, after.proofs)).toBe('Task targets a stale or completed review round.');
      expect(after.proofs.get('report-acceptance', 'attempt')).toEqual(sourceReceipt);
      expect(after.proofs.get('report-acceptance', 'review-attempt')).toEqual(reviewReceipt);
      for (const prior of before.state.attempts) expect(after.state.attempts.find(item => item.id === prior.id)?.snapshot).toEqual(prior.snapshot);
      expect(h.host.deliveries).toHaveLength(3);
      expect(h.host.deliveries.slice(0, 2)).toEqual(priorDeliveries);
    } finally { runtime.dispose(); }
  });

  it('R06 persists a team pause that wins during successor artifact proof', async () => {
    const h = await producerReviewHarness(SOURCE_REPORT_A, false);
    const current = await h.continueReview({ ...SOURCE_REPORT_A, verdict: 'needs_decision' });
    const { services, repository, host } = h;
    const prior = repository.read();
    const deliveries = structuredClone(host.deliveries);
    expect(prior.attempts).toHaveLength(2);
    expect(deliveries).toHaveLength(2);
    host.artifactVerifier = async () => { repository.transaction(state => { state.teams[0]!.status = 'paused'; }); return true; };
    const runtime = createRuntime(services, host);
    await runtime.start();
    const saved = repository.read();
    expect(saved.teams[0]!.status).toBe('paused');
    expect(saved.tasks.find(item => item.id === current.childId)).toMatchObject({ status: 'blocked', currentAttemptId: null, waitReason: { code: 'paused' } });
    expect(saved.attempts).toHaveLength(2);
    expect(saved.attempts).toEqual(prior.attempts);
    expect(saved.decisions.find(item => item.id === current.decisionId)?.continuationAttemptId ?? null).toBeNull();
    expect(host.deliveries).toEqual(deliveries);
    runtime.dispose();
  });

  it('R06 admits one linked repair successor as a decision attempt without increasing repair limits', async () => {
    const h = await producerReviewHarness({ outcome: 'succeeded', summary: 'Actual missing-output parent', evidence: [], checks: [] }, false, { automaticAttempts: 1, repairRounds: 1 });
    const { services, repository, host } = h;
    const requested = repository.readWithProofs();
    expect(requested.state.attempts).toHaveLength(1);
    expect(host.deliveries).toHaveLength(1);
    expect(requested.state.attempts[0]).toMatchObject({ taskId: 'implementation', turnEnded: true });
    const originalReceipt = requested.proofs.get('report-acceptance', h.sourceId);
    expect(originalReceipt).not.toBeNull();
    const decision = requested.state.decisions.find(item => item.status === 'open')!;
    await h.collaboration.execute({ type: 'decision.answer', input: { teamId: 'team', decisionId: decision.id, answer: 'Continue', requestKey: 'actual-r06-recovery-owner' } }, ownerActor);
    const before = repository.read();
    const gate = before.gates[0]!;
    const child = before.rounds.find(item => item.id === gate.currentRoundId)!;
    const repair = before.tasks.find(item => item.id === child.implementationTaskId)!;
    const prefix = structuredClone(host.deliveries);
    expect(before.attempts).toHaveLength(1);
    expect(prefix).toHaveLength(1);
    expect(repair).toMatchObject({ kind: 'repair', memberId: 'fox', currentAttemptId: null, nextAttemptOrigin: 'decision' });
    const runtime = createRuntime(services, host);
    try {
      await runtime.start();
      const saved = repository.readWithProofs();
      const added = saved.state.attempts.filter(item => !before.attempts.some(prior => prior.id === item.id));
      expect(saved.state.attempts).toHaveLength(2);
      expect(added).toHaveLength(1);
      const next = added[0]!;
      expect(next).toMatchObject({ taskId: repair.id, memberId: 'fox', origin: 'decision' });
      expect(next.snapshot.continuation).toEqual({ decisionId: decision.id, answer: 'Continue' });
      expect(saved.state.decisions.find(item => item.id === decision.id)?.continuationAttemptId).toBe(next.id);
      for (const prior of before.attempts) expect(saved.state.attempts.find(item => item.id === prior.id)).toEqual(prior);
      expect(saved.state.tasks.find(item => item.id === 'implementation')).toMatchObject({ status: 'succeeded', currentAttemptId: h.sourceId });
      expect(saved.proofs.get('report-acceptance', h.sourceId)).toEqual(originalReceipt);
      expect(saved.state.gates[0]?.maxRepairRounds).toBe(1);
      expect(saved.state.teams[0]?.limits.automaticAttempts).toBe(1);
      expect(host.deliveries).toHaveLength(2);
      expect(host.deliveries.slice(0, 1)).toEqual(prefix);
      expect(host.deliveries[1]?.member?.id).toBe('fox');
      expect(saved.state.tasks.find(item => item.id === child.reviewTaskId)?.currentAttemptId).toBeNull();
      expect(added.filter(item => item.taskId === child.reviewTaskId)).toHaveLength(0);
      expect(host.deliveries.filter(item => item.member?.id === 'reviewer')).toHaveLength(0);
    } finally { runtime.dispose(); }
  });
  it('R06 leaves a missing reviewer successor pending without reserving or sending', async () => {
    const h = await producerReviewHarness(SOURCE_REPORT_A, false);
    const current = await h.continueReview({ ...SOURCE_REPORT_A, verdict: 'needs_decision' });
    const { services, repository, host } = h;
    const prior = repository.read();
    const deliveries = structuredClone(host.deliveries);
    expect(prior.attempts).toHaveLength(2);
    expect(deliveries).toHaveLength(2);
    host.threads.set('review-thread', { id: 'review-thread', projectId: 'project', environmentId: 'environment', status: 'missing', cursor: 0 });
    const runtime = createRuntime(services, host);
    await runtime.start();
    const saved = repository.read();
    expect(saved.attempts).toHaveLength(2);
    expect(saved.attempts).toEqual(prior.attempts);
    expect(saved.decisions.find(item => item.id === current.decisionId)?.continuationAttemptId ?? null).toBeNull();
    expect(saved.tasks.find(item => item.id === current.childId)?.waitReason?.code).toBe('thread_missing');
    expect(host.deliveries).toEqual(deliveries);
    runtime.dispose();
  });

  it('R06 rejects an answered origin target once the gate advances beyond its direct child', async () => {
    const state = runningState();
    const report = { outcome: 'succeeded' as const, summary: 'implementation accepted', evidence: [], checks: [] };
    state.tasks = [
      task({ status: 'succeeded', gateId: 'gate', currentAttemptId: 'attempt', attemptIds: ['attempt'], result: structuredClone(report) }),
      task({ id: 'origin-review', kind: 'review', memberId: 'reviewer', status: 'ready', writeResource: null, inputArtifacts: [artifact()], gateId: 'gate', reviewRoundId: 'origin-round' }),
      task({ id: 'child-review', kind: 'review', memberId: 'reviewer', status: 'ready', writeResource: null, inputArtifacts: [artifact()], gateId: 'gate', reviewRoundId: 'child-round' }),
      task({ id: 'grandchild-review', kind: 'review', memberId: 'reviewer', status: 'waiting_decision', writeResource: null, inputArtifacts: [artifact()], gateId: 'gate', reviewRoundId: 'grandchild-round' }),
    ];
    state.attempts[0].status = 'succeeded'; state.attempts[0].turnEnded = true; state.attempts[0].result = structuredClone(report);
    state.members.push(member({ id: 'reviewer', role: 'reviewer', permissionMode: 'read', threadId: 'review-thread' }));
    state.outbox = [outbox({ status: 'delivered', requestId: 'request' })];
    state.locks = [];
    state.gates = [{ id: 'gate', teamId: 'team', implementationTaskId: 'implementation', originalMemberId: 'fox', reviewerId: 'reviewer', status: 'waiting', currentRoundId: 'grandchild-round', maxRepairRounds: 2 }];
    state.rounds = [
      { id: 'origin-round', teamId: 'team', gateId: 'gate', number: 1, implementationTaskId: 'implementation', reviewTaskId: 'origin-review', repairTaskId: null, artifact: artifact(), verdict: 'needs_decision', findings: [], nextRoundId: 'child-round' },
      { id: 'child-round', teamId: 'team', gateId: 'gate', number: 2, implementationTaskId: 'implementation', reviewTaskId: 'child-review', repairTaskId: null, artifact: artifact(), verdict: null, findings: [], nextRoundId: 'grandchild-round' },
      { id: 'grandchild-round', teamId: 'team', gateId: 'gate', number: 3, implementationTaskId: 'implementation', reviewTaskId: 'grandchild-review', repairTaskId: null, artifact: artifact(), verdict: null, findings: [], nextRoundId: null },
    ];
    state.decisions = [answeredDecision({ continuationTarget: { kind: 'review_gate', gateId: 'gate', roundId: 'origin-round' } })];
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 9 });
    host.threads.set('review-thread', { id: 'review-thread', projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 4 });
    const runtime = createRuntime(services, host);

    await runtime.start();

    expect(repository.read().attempts).toHaveLength(1);
    expect(repository.read().decisions[0].continuationAttemptId).toBeNull();
    expect(host.deliveries).toHaveLength(0);
    runtime.dispose();
  });

  it('does not continue when an answered gate was explicitly abandoned', async () => {
    const state = runningState();
    state.tasks[0].status = 'waiting_decision'; state.tasks[0].gateId = 'gate';
    state.decisions = [answeredDecision({ answer: 'Stop this review chain' })];
    state.gates = [{ id: 'gate', teamId: 'team', implementationTaskId: 'implementation', originalMemberId: 'fox', reviewerId: 'reviewer', status: 'abandoned', currentRoundId: 'round-1', maxRepairRounds: 2 }];
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 9 });
    const runtime = createRuntime(services, host);
    await runtime.start();
    host.emit({ type: 'ended', threadId: 'fox-thread', requestId: 'request', turnId: 'turn', outcome: 'completed' });
    await runtime.tick();

    expect(repository.read().attempts).toHaveLength(1);
    expect(repository.read().tasks[0].status).toBe('waiting_decision');
    expect(repository.read().decisions[0].continuationAttemptId).toBeNull();
    expect(repository.read().gates[0].status).toBe('abandoned');
    expect(repository.read().locks).toHaveLength(0);
    runtime.dispose();
  });

  it('U03.10/R07 defers a linked message on a busy thread and tracks it when the thread is idle', async () => {
    const state = activeState();
    state.tasks[0] = task({ kind: 'message', writeResource: null, status: 'ready' });
    state.outbox = [outbox({ id: 'mail-outbox', kind: 'message', recipientId: 'fox', taskId: 'implementation', attemptId: null, eventId: 'mail-event', operationKey: 'mail-1', text: 'Please inspect the artifact.', status: 'pending', threadId: 'fox-thread', error: null })];
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'busy', cursor: 6 });
    const runtime = createRuntime(services, host);
    await runtime.start();

    const waiting = repository.read();
    expect(host.deliveries).toHaveLength(0);
    expect(waiting.tasks[0]).toMatchObject({ status: 'blocked', currentAttemptId: null, waitReason: { code: 'member_busy' } });
    expect(waiting.outbox[0].status).toBe('pending');
    expect(waiting.attempts).toHaveLength(0);

    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 7 });
    await runtime.tick();
    const dispatched = repository.read();
    const attempt = dispatched.attempts[0];
    expect(host.deliveries).toHaveLength(1);
    expect(host.deliveries[0].mode).toBe('steer');
    expect(dispatched.outbox[0]).toMatchObject({ kind: 'message', status: 'delivered', attemptId: attempt.id });
    expect(dispatched.tasks[0]).toMatchObject({ status: 'running', currentAttemptId: attempt.id });
    expect(attempt).toMatchObject({ taskId: 'implementation', status: 'running', threadId: 'fox-thread' });

    host.emit({ type: 'ended', threadId: 'fox-thread', requestId: attempt.requestId!, turnId: attempt.turnId!, outcome: 'completed' });
    await runtime.tick();
    expect(repository.read().tasks[0].status).toBe('succeeded');
    expect(repository.read().tasks[0].result?.summary).toContain('Standalone message');
    runtime.dispose();
  });

  it('U03.10/R07 retains a reserved linked message while the exact recipient thread is busy', async () => {
    const state = runningState();
    state.tasks[0] = task({ kind: 'message', writeResource: null, status: 'dispatching', currentAttemptId: 'attempt', attemptIds: ['attempt'] });
    state.attempts[0].status = 'reserved';
    state.attempts[0].turnEnded = false;
    state.attempts[0].threadId = 'fox-thread';
    state.attempts[0].requestId = null;
    state.attempts[0].turnId = null;
    state.attempts[0].sentAt = null;
    state.attempts[0].leaseToken = null;
    state.outbox = [outbox({ id: 'reserved-mail', kind: 'message', recipientId: 'fox', taskId: 'implementation', attemptId: 'attempt', operationKey: 'reserved-mail-op', status: 'pending', threadId: 'fox-thread', requestId: null, queueId: null, leaseToken: null })];
    state.locks = [];
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'busy', cursor: 9 });
    const runtime = createRuntime(services, host);

    await runtime.start();

    const saved = repository.read();
    expect(saved.tasks[0]).toMatchObject({ status: 'dispatching', currentAttemptId: 'attempt', waitReason: { code: 'member_busy' } });
    expect(saved.attempts[0]).toMatchObject({ id: 'attempt', status: 'reserved', turnEnded: false });
    expect(saved.outbox[0]).toMatchObject({ id: 'reserved-mail', status: 'pending', attemptId: 'attempt' });
    expect(host.deliveries).toHaveLength(0);
    runtime.dispose();
  });

  it('correlates a legacy linked-message end by its exact thread and request without inventing an Attempt', async () => {
    const state = activeState();
    state.tasks[0] = task({ kind: 'message', writeResource: null, status: 'running' });
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 9 });
    const runtime = createRuntime(services, host);
    await runtime.start();
    repository.transaction((current) => {
      current.outbox.push(outbox({ id: 'legacy-mail', kind: 'message', recipientId: 'fox', taskId: 'implementation', attemptId: null, eventId: null, operationKey: 'legacy-message', text: 'Legacy message', status: 'delivered', threadId: 'fox-thread', requestId: 'legacy-request', queueId: null, cursorBefore: 9, deliveryProof: { kind: 'request_sequence', threadId: 'fox-thread', messageSequence: 10, requestId: 'legacy-request', turnId: 'legacy-turn' } }));
    });

    host.emit({ type: 'ended', threadId: 'fox-thread', requestId: 'legacy-request', turnId: 'legacy-turn', outcome: 'completed' });
    await runtime.tick();

    const saved = repository.read();
    expect(saved.tasks[0]).toMatchObject({ status: 'succeeded', currentAttemptId: null });
    expect(saved.tasks[0].result?.summary).toBe('Standalone message turn completed.');
    expect(saved.outbox[0]).toMatchObject({ id: 'legacy-mail', status: 'delivered', attemptId: null });
    expect(saved.attempts).toHaveLength(0);
    expect(saved.events.some((event) => event.type === 'message.ended')).toBe(true);
    runtime.dispose();
  });
});

describe('R2 current repair review gate selection', () => {
  const workerActor: Actor = {
    kind: 'worker', userId: 'fox-agent', projectId: 'project', threadId: 'fox-thread',
    canManage: false, environmentIds: ['environment'], resourceRoots: ['/project'],
  };
  const reviewerActor: Actor = { ...workerActor, userId: 'review-agent', threadId: 'review-thread' };
  const w3Report = (attemptId: string, result: TaskResult) => ({
    type: 'attempt.report' as const, input: { teamId: 'team', attemptId, result },
  });

  async function createW3DecisionRepairReviewState(repairReports: TaskResult[] = [{ outcome: 'succeeded', summary: 'Decision-linked repair produced the latest artifact', evidence: [], checks: [], artifact: artifact({ value: 'b'.repeat(40) }) }]): Promise<{
    state: PluginState; proofs: PrivateProofReader; gateId: string; originRoundId: string; repairTaskId: string; repairAttemptId: string; reviewTaskId: string; reviewAttemptId: string; sourceArtifact: ReturnType<typeof artifact>; repairArtifact: ReturnType<typeof artifact>;
  }> {
    const harness = await producerReviewHarness(SOURCE_REPORT_A, false, { repairRounds: 0 });
    const sourceArtifact = artifact();
    const repairArtifact = artifact({ value: 'b'.repeat(40) });
    const changesRequested: TaskResult = { outcome: 'succeeded', summary: 'The current review requests one repair', evidence: [], checks: [], artifact: sourceArtifact, verdict: 'changes_requested', findings: [{ id: 'review-finding', location: 'src/index.ts:1', reason: 'One expected behavior is missing', severity: 'medium', expectedCheck: 'Add the missing behavior check' }] };
    await harness.report('review-attempt', changesRequested);
    await harness.settle('review-attempt');
    const requested = harness.state();
    const decision = requested.decisions.find(item => item.status === 'open');
    if (!decision?.continuationTarget) throw new Error('Actual current review did not ask for its repair decision');
    const gateId = decision.continuationTarget.gateId;
    const originRoundId = decision.continuationTarget.roundId;
    await harness.service.execute({ type: 'decision.answer', input: { teamId: 'team', decisionId: decision.id, answer: 'Continue', requestKey: 'r2-continue-repair-source' } }, ownerActor);
    await harness.dispatch();
    const granted = harness.state();
    const child = granted.rounds.find(item => item.id === granted.gates[0]!.currentRoundId)!;
    const repair = granted.tasks.find(item => item.id === child.implementationTaskId)!;
    const repairAttemptId = repair.currentAttemptId;
    if (!repairAttemptId) throw new Error('Actual decision repair was not reserved and delivered');
    for (let index = 0; index < repairReports.length; index += 1) {
      const currentAttemptId = harness.state().tasks.find(item => item.id === repair.id)?.currentAttemptId;
      if (!currentAttemptId) throw new Error('Actual repair report lacks its assigned current native owner');
      await harness.report(currentAttemptId, repairReports[index]!);
      // Queue explicit manual intent before the genuine end, instead of allowing an automatic retry.
      if (index + 1 < repairReports.length) {
        const current = harness.state();
        createDomainService(harness.services).execute({ type: 'task.retry', input: { teamId: 'team', taskId: repair.id, reason: 'Retry the same real failed grant', requestKey: 'real-manual-retry-' + index, expectedPlanVersion: current.teams[0]!.planVersion } }, ownerActor);
      }
      await harness.settle(currentAttemptId);
      if (index + 1 < repairReports.length) await harness.dispatch();
    }
    const beforeReview = harness.state();
    const reviewTask = beforeReview.tasks.find(item => item.id === child.reviewTaskId)!;
    const reviewAttemptId = reviewTask.currentAttemptId;
    if (!reviewAttemptId) throw new Error('Actual repair output did not dispatch its fresh readonly review');
    await harness.report(reviewAttemptId, { outcome: 'succeeded', summary: 'Fresh current repair review approved', evidence: [], checks: [], artifact: repairArtifact, verdict: 'approved', findings: [] });
    await harness.settle(reviewAttemptId);
    const snapshot = harness.repository.readWithProofs();
    return { ...snapshot, gateId, originRoundId, repairTaskId: repair.id, repairAttemptId, reviewTaskId: reviewTask.id, reviewAttemptId, sourceArtifact, repairArtifact };
  }

  it('pure selection fixture accepts the exact current decision-repair lineage and rejects stale round, source, artifact, and pre-end states', async () => {
    const produced = await createW3DecisionRepairReviewState();
    const valid = produced.state;
    const gate = valid.gates.find(item => item.id === produced.gateId)!;
    const currentRound = valid.rounds.find(item => item.id === gate.currentRoundId)!;
    const decision = valid.decisions.find(item => item.continuationAttemptId === produced.repairAttemptId)!;
    const dependency = [{ kind: 'gate' as const, id: produced.gateId }];

    const repairSource = valid.tasks.find(item => item.id === produced.repairTaskId)!;
    const repairAttempt = valid.attempts.find(item => item.id === produced.repairAttemptId)!;
    const currentReview = valid.tasks.find(item => item.id === currentRound.reviewTaskId)!;
    const currentReviewAttempt = valid.attempts.find(item => item.id === produced.reviewAttemptId)!;
    expect(gate.implementationTaskId).not.toBe(produced.repairTaskId);
    expect(gate.status).toBe('approved');
    expect(currentRound).toMatchObject({ implementationTaskId: produced.repairTaskId, repairTaskId: produced.repairTaskId, verdict: 'approved', nextRoundId: null, artifact: produced.repairArtifact });
    expect(repairSource).toMatchObject({ kind: 'repair', status: 'succeeded', reviewRoundId: currentRound.id, result: { outcome: 'succeeded', artifact: produced.repairArtifact } });
    expect(repairAttempt).toMatchObject({ origin: 'decision', status: 'succeeded', turnEnded: true, result: { outcome: 'succeeded', artifact: produced.repairArtifact }, snapshot: { continuation: { decisionId: decision.id, answer: 'Continue' } } });
    expect(currentReview).toMatchObject({ kind: 'review', status: 'succeeded', reviewRoundId: currentRound.id, inputArtifacts: [produced.repairArtifact], result: { outcome: 'succeeded', verdict: 'approved', artifact: produced.repairArtifact } });
    expect(currentReviewAttempt).toMatchObject({ status: 'succeeded', turnEnded: true, result: { outcome: 'succeeded', verdict: 'approved', artifact: produced.repairArtifact }, snapshot: { task: { inputArtifacts: [produced.repairArtifact], reviewRoundId: currentRound.id } } });
    expect(decision.continuationTarget).toEqual({ kind: 'review_gate', gateId: produced.gateId, roundId: produced.originRoundId });
    expect(dependencyBlocker(valid, dependency, produced.proofs)).toBeNull();

    const staleRound = structuredClone(valid);
    const staleGate = staleRound.gates.find(item => item.id === produced.gateId)!;
    staleGate.status = 'approved';
    staleGate.currentRoundId = produced.originRoundId;
    const oldRound = staleRound.rounds.find(item => item.id === produced.originRoundId)!;
    oldRound.verdict = 'approved';
    const initialSource = staleRound.tasks.find(item => item.id === staleGate.implementationTaskId)!;
    initialSource.currentAttemptId = 'attempt';
    initialSource.attemptIds = ['attempt'];
    const oldReview = staleRound.tasks.find(item => item.id === oldRound.reviewTaskId)!;
    const oldApproved: TaskResult = { outcome: 'succeeded', summary: 'Old source only', evidence: [], checks: [], artifact: produced.sourceArtifact, verdict: 'approved' };
    oldReview.status = 'succeeded';
    oldReview.currentAttemptId = 'review-attempt';
    oldReview.result = structuredClone(oldApproved);
    const oldReviewAttempt = staleRound.attempts.find(item => item.id === 'review-attempt')!;
    oldReviewAttempt.status = 'succeeded';
    oldReviewAttempt.turnEnded = true;
    oldReviewAttempt.result = structuredClone(oldApproved);
    expect(dependencyBlocker(staleRound, dependency, produced.proofs)).not.toBeNull();

    const unlinkedSource = structuredClone(valid);
    const unlinkedRound = unlinkedSource.rounds.find(item => item.id === gate.currentRoundId)!;
    const unlinkedId = 'unlinked-repair-source';
    const unlinkedResult: TaskResult = { outcome: 'succeeded', summary: 'Unlinked source', evidence: [], checks: [], artifact: produced.repairArtifact };
    const unlinkedTask = task({ id: unlinkedId, teamId: gate.teamId, kind: 'repair', name: 'Unlinked repair', status: 'succeeded', currentAttemptId: 'unlinked-source-attempt', attemptIds: ['unlinked-source-attempt'], result: unlinkedResult, gateId: gate.id, reviewRoundId: unlinkedRound.id });
    const unlinkedMember = unlinkedSource.members.find(item => item.id === gate.originalMemberId)!;
    unlinkedSource.tasks.push(unlinkedTask);
    unlinkedSource.attempts.push(createAttempt({
      id: 'unlinked-source-attempt', teamId: gate.teamId, taskId: unlinkedId, memberId: unlinkedMember.id, origin: 'automatic', status: 'succeeded', turnEnded: true, result: unlinkedResult, threadId: unlinkedMember.threadId,
      snapshot: { task: structuredClone(unlinkedTask), member: structuredClone(unlinkedMember), text: 'Unlinked source', planVersion: 1 },
    }));
    unlinkedRound.implementationTaskId = unlinkedId;
    unlinkedRound.repairTaskId = unlinkedId;
    expect(dependencyBlocker(unlinkedSource, dependency, produced.proofs)).not.toBeNull();

    const staleArtifact = structuredClone(valid);
    staleArtifact.rounds.find(item => item.id === gate.currentRoundId)!.artifact = produced.sourceArtifact;
    expect(dependencyBlocker(staleArtifact, dependency, produced.proofs)).not.toBeNull();

    const beforeEnd = structuredClone(valid);
    const currentAttempt = beforeEnd.attempts.find(item => item.id === produced.reviewAttemptId)!;
    currentAttempt.status = 'running';
    currentAttempt.turnEnded = false;
    expect(dependencyBlocker(beforeEnd, dependency, produced.proofs)).not.toBeNull();
  });

  it('pure selection keeps a failed decision grant historical while accepting the latest exact manual retry', async () => {
    const initialFailure: TaskResult = { outcome: 'failed', summary: 'The first decision attempt failed', evidence: [], checks: [] };
    const produced = await createW3DecisionRepairReviewState([initialFailure, { outcome: 'succeeded', summary: 'The actual manual retry succeeded', evidence: [], checks: [], artifact: artifact({ value: 'b'.repeat(40) }) }]);
    const state = produced.state;
    const gate = state.gates.find(item => item.id === produced.gateId)!;
    const decision = state.decisions.find(item => item.continuationAttemptId === produced.repairAttemptId)!;
    const repair = state.tasks.find(item => item.id === produced.repairTaskId)!;
    const grant = state.attempts.find(item => item.id === produced.repairAttemptId)!;
    const manualAttemptId = repair.currentAttemptId!;
    const dependency = [{ kind: 'gate' as const, id: produced.gateId }];

    expect(decision.continuationAttemptId).toBe(grant.id);
    expect(grant).toMatchObject({ origin: 'decision', status: 'failed', turnEnded: true });
    expect(repair.currentAttemptId).toBe(manualAttemptId);
    expect(state.attempts.find(item => item.id === manualAttemptId)).toMatchObject({ origin: 'manual', status: 'succeeded', turnEnded: true });
    expect(dependencyBlocker(state, dependency, produced.proofs)).toBeNull();

    const automaticSuccess = structuredClone(state);
    automaticSuccess.attempts.find(item => item.id === manualAttemptId)!.origin = 'automatic';
    expect(dependencyBlocker(automaticSuccess, dependency, produced.proofs)).toBeNull();

    const stalePointer = structuredClone(state);
    stalePointer.tasks.find(item => item.id === produced.repairTaskId)!.currentAttemptId = produced.repairAttemptId;
    expect(dependencyBlocker(stalePointer, dependency, produced.proofs)).not.toBeNull();

    const foreignAnswer = structuredClone(state);
    foreignAnswer.decisions.find(item => item.continuationAttemptId === grant.id)!.answeredBy = 'foreign-manager';
    expect(dependencyBlocker(foreignAnswer, dependency, produced.proofs)).not.toBeNull();

    const foreignGrant = structuredClone(state);
    foreignGrant.attempts.find(item => item.id === produced.repairAttemptId)!.taskId = 'unrelated-successor';
    expect(dependencyBlocker(foreignGrant, dependency, produced.proofs)).not.toBeNull();

    const substitutedArtifact = structuredClone(state);
    const substitutedAttempt = substitutedArtifact.attempts.find(item => item.id === manualAttemptId)!;
    if (substitutedAttempt.result === null) throw new Error('manual retry fixture needs its successful artifact');
    substitutedAttempt.result.artifact = structuredClone(produced.sourceArtifact);
    expect(dependencyBlocker(substitutedArtifact, dependency, produced.proofs)).not.toBeNull();

    const preEnd = structuredClone(state);
    preEnd.attempts.find(item => item.id === manualAttemptId)!.turnEnded = false;
    expect(dependencyBlocker(preEnd, dependency, produced.proofs)).toBeNull();
  });
});

describe('decision-created review successor retry lineage', () => {
  it('accepts a failed historical decision grant plus the latest exact manual review success', () => {
    const state = reviewContinuationState();
    const gate = state.gates[0]!;
    const parent = state.rounds.find(item => item.id === 'origin-round')!;
    const child = state.rounds.find(item => item.id === 'child-round')!;
    const review = state.tasks.find(item => item.id === child.reviewTaskId)!;
    const reviewer = state.members.find(item => item.id === 'reviewer');
    if (!reviewer) throw new Error('review successor needs its bound reviewer');
    const grantId = 'decision-review-grant';
    const manualId = 'manual-review-retry';
    const approved: TaskResult = {
      outcome: 'succeeded', summary: 'The manual retry approved the same review source', evidence: ['reviewed the pinned artifact'], checks: [],
      artifact: structuredClone(child.artifact!), verdict: 'approved',
    };
    const operatorAnswer = 'Please inspect the exact artifact rationale from the owner';
    const failed: TaskResult = { outcome: 'failed', summary: 'The first decision review attempt failed', evidence: [], checks: [] };
    const grantSnapshotTask = structuredClone(review);
    grantSnapshotTask.status = 'ready';
    grantSnapshotTask.currentAttemptId = null;
    grantSnapshotTask.attemptIds = [];
    grantSnapshotTask.result = null;
    delete grantSnapshotTask.nextAttemptOrigin;
    review.status = 'succeeded';
    review.currentAttemptId = manualId;
    review.attemptIds = [grantId, manualId];
    review.result = structuredClone(approved);
    child.verdict = 'approved';
    state.decisions = [answeredDecision({ answer: operatorAnswer, continuationAttemptId: grantId, continuationTarget: { kind: 'review_gate', gateId: gate.id, roundId: parent.id } })];
    state.attempts.push(createAttempt({
      id: grantId, teamId: gate.teamId, taskId: review.id, memberId: reviewer.id, number: 1,
      origin: 'decision', status: 'failed', turnEnded: true, result: structuredClone(failed),
      threadId: reviewer.threadId, operationKey: 'decision-review-operation', requestId: 'decision-review-request', turnId: 'decision-review-turn',
      createdAt: 1_800_000_000_200, sentAt: 1_800_000_000_200, finishedAt: 1_800_000_000_201,
      snapshot: { task: grantSnapshotTask, member: structuredClone(reviewer), text: 'Decision review grant', planVersion: 1, continuation: { decisionId: 'decision-1', answer: operatorAnswer } },
    }));
    const retrySnapshotTask = structuredClone(grantSnapshotTask);
    retrySnapshotTask.status = 'pending';
    retrySnapshotTask.attemptIds = [grantId];
    state.attempts.push(createAttempt({
      id: manualId, teamId: gate.teamId, taskId: review.id, memberId: reviewer.id, number: 2,
      origin: 'manual', status: 'succeeded', turnEnded: true, result: structuredClone(approved),
      threadId: reviewer.threadId, operationKey: 'manual-review-operation', requestId: 'manual-review-request', turnId: 'manual-review-turn',
      createdAt: 1_800_000_000_202, sentAt: 1_800_000_000_202, finishedAt: 1_800_000_000_203,
      snapshot: { task: retrySnapshotTask, member: structuredClone(reviewer), text: 'Retry the same review', planVersion: 1, continuation: { decisionId: 'decision-1', answer: operatorAnswer } },
    }));

    expect(state.decisions[0]!.answer).toBe(operatorAnswer);
    expect(state.decisions[0]!.continuationAttemptId).toBe(grantId);
    expect(reviewRoundSourceLineageIsValid(state, gate, child)).toBe(true);

    const stalePointer = structuredClone(state);
    stalePointer.tasks.find(item => item.id === review.id)!.currentAttemptId = grantId;
    expect(reviewRoundSourceLineageIsValid(stalePointer, stalePointer.gates[0]!, stalePointer.rounds.find(item => item.id === child.id)!)).toBe(false);
  });
});
