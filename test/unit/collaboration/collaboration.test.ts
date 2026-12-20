import { REVIEW_ARTIFACT_A, SOURCE_REPORT_A } from '../../fixtures/review-artifact.js';
import { producerReviewHarness } from '../../fixtures/producer-review.js';
import { reservedCollaborationHarness } from '../../fixtures/reserved-collaboration.js';
import { describe, expect, it } from 'vitest';
import type { Actor, TaskResult } from '../../../src/contracts/index.js';
import { activeReviewScenario, collaborationHarness, messageScenario, noReviewScenario, reviewScenario } from './fakes.js';
import { actor as ownerActor, attempt, member, task } from '../../fixtures/state.js';

const worker: Actor = {
  kind: 'worker', userId: 'fox-agent', projectId: 'project', threadId: 'fox-thread',
  canManage: false, environmentIds: ['environment'], resourceRoots: ['/project'],
};
const artifact = REVIEW_ARTIFACT_A;
const validImplementationResult: TaskResult = {
  outcome: 'succeeded', summary: 'Implemented; private-token=DO-NOT-LEAK',
  evidence: ['private-token=DO-NOT-LEAK'], checks: [{ command: 'pnpm test', status: 'passed' }], artifact,
};
const report = (attemptId: string, result: TaskResult) => ({
  type: 'attempt.report' as const, input: { teamId: 'team', attemptId, result },
});

describe('attempt.report', () => {
  it('accepts the first report from the spawned thread when the reservation snapshot had no thread', async () => {
    const harness = await reservedCollaborationHarness(false, true);
    const before = harness.state();
    const historicalSnapshot = structuredClone(before.attempts[0]!.snapshot);
    expect(historicalSnapshot.member.threadId).toBeNull();
    expect(harness.host.deliveries).toHaveLength(1);
    expect(before.outbox.find(item => item.attemptId === 'attempt')?.deliveryProof).toMatchObject({ kind: 'thread_identity', threadId: worker.threadId });

    const result = await harness.service.execute(report('attempt', validImplementationResult), worker);

    expect(result).toEqual({ taskId: 'implementation', attemptId: 'attempt', idempotent: false });
    expect(harness.state().tasks[0]?.result).toEqual(validImplementationResult);
    expect(harness.state().attempts[0]?.snapshot).toEqual(historicalSnapshot);
    expect(harness.state().attempts[0]?.threadId).toBe(worker.threadId);
  });

  it('accepts a later assignment after the member continues in the same bound thread', async () => {
    const harness = await reservedCollaborationHarness(false);
    await harness.service.execute(report('attempt', validImplementationResult), worker);
    const first = harness.state();
    const previousTask = first.tasks[0]!;
    await harness.settle('attempt');
    const nextTask = task({ id: 'implementation-next' });
    harness.repository.transaction(state => { state.tasks.push(nextTask); });
    await harness.dispatch();
    const nextAttempt = harness.state().attempts.find(item => item.taskId === nextTask.id)!;
    expect(nextAttempt.id).toBe('attempt-next');
    expect(nextAttempt.threadId).toBe(worker.threadId);
    expect(harness.state().attempts.find(item => item.id === 'attempt')!.snapshot).toEqual(first.attempts[0]!.snapshot);

    const result = await harness.service.execute(report('attempt-next', validImplementationResult), worker);

    expect(result).toEqual({ taskId: nextTask.id, attemptId: nextAttempt.id, idempotent: false });
    expect(harness.state().tasks.find(item => item.id === previousTask.id)?.result).toEqual(validImplementationResult);
    expect(harness.state().attempts.find(item => item.id === nextAttempt.id)?.result).toEqual(validImplementationResult);
  });

  it('rejects a non-null snapshot thread that differs from the actual attempt binding', async () => {
    const seed = noReviewScenario();
    seed.attempts[0]!.snapshot.member.threadId = 'foreign-snapshot-thread';
    const harness = collaborationHarness(seed);
    const before = harness.state();

    await expect(harness.service.execute(report('attempt', validImplementationResult), worker))
      .rejects.toMatchObject({ code: 'forbidden' });
    expect(harness.state()).toEqual(before);
  });

  it('pins the exact implementation artifact while keeping the runtime lease until turn end', async () => {
    const harness = await reservedCollaborationHarness();
    const before = harness.state();

    await harness.service.execute(report('attempt', validImplementationResult), worker);

    const state = harness.state();
    const implementation = state.tasks.find(item => item.id === 'implementation')!;
    const attempt = state.attempts.find(item => item.id === 'attempt')!;
    const review = state.tasks.find(item => item.id === 'review-1')!;
    expect(implementation.result).toEqual(validImplementationResult);
    expect(implementation.status).toBe('succeeded');
    expect(implementation.currentAttemptId).toBe('attempt');
    expect(attempt.result).toEqual(validImplementationResult);
    expect(attempt.status).toBe('succeeded');
    expect(attempt.turnEnded).toBe(false);
    expect(state.locks).toContainEqual({ resource: '/project/fox', teamId: 'team', attemptId: 'attempt' });
    expect(state.members.find(item => item.id === 'fox')?.status).toBe('busy');
    expect(state.rounds[0]?.artifact).toEqual(artifact);
    expect(review.inputArtifacts).toEqual([artifact]);
    expect(review.status).toBe('pending');
    expect(review.waitReason).toBeNull();
    expect(state.events.slice(0, before.events.length)).toEqual(before.events);
    expect(state.outbox.slice(0, before.outbox.length)).toEqual(before.outbox);
    expect(state.events).toHaveLength(before.events.length + 1);
    expect(state.outbox).toHaveLength(before.outbox.length + 1);
    const event = state.events[before.events.length]!;
    const notification = state.outbox[before.outbox.length]!;
    expect(notification).toMatchObject({ kind: 'notification', eventId: event.id, attemptId: 'attempt' });
    expect(event.summary).not.toContain('DO-NOT-LEAK');
    expect(notification.text).not.toContain('DO-NOT-LEAK');
    expect(notification.text).toContain('team');
    expect(notification.text).toContain('implementation');
    expect(notification.text).toContain('bb://');
  });

  it('treats an exact duplicate report as idempotent without duplicating review work or notification', async () => {
    const harness = await reservedCollaborationHarness();
    await harness.service.execute(report('attempt', validImplementationResult), worker);
    const before = harness.state();

    const duplicate = await harness.service.execute(report('attempt', structuredClone(validImplementationResult)), worker);

    expect(duplicate).toBeDefined();
    const after = harness.state();
    expect(after.events).toHaveLength(before.events.length);
    expect(after.outbox).toHaveLength(before.outbox.length);
    expect(after.tasks).toHaveLength(before.tasks.length);
    expect(after.rounds).toEqual(before.rounds);
  });

  it('rejects rebinding an artifact already pinned to the current review round', async () => {
    const harness = await reservedCollaborationHarness();
    await harness.service.execute(report('attempt', validImplementationResult), worker);
    const state = harness.state();
    const implementation = state.tasks.find(item => item.id === 'implementation')!;
    const firstAttempt = state.attempts.find(item => item.id === 'attempt')!;
    const fox = state.members.find(item => item.id === 'fox')!;
    firstAttempt.status = 'succeeded';
    firstAttempt.turnEnded = true;
    firstAttempt.finishedAt = 1235;
    implementation.status = 'running';
    implementation.currentAttemptId = 'attempt-late';
    implementation.attemptIds.push('attempt-late');
    fox.status = 'busy';
    state.attempts.push(attempt({
      id: 'attempt-late', taskId: implementation.id, memberId: fox.id, threadId: fox.threadId,
      snapshot: { task: structuredClone(implementation), member: structuredClone(fox), text: 'duplicate run', planVersion: 1 },
    }));
    state.locks = [{ resource: '/project/fox', teamId: 'team', attemptId: 'attempt-late' }];
    harness.replaceState(state);
    const before = harness.state();

    await expect(harness.service.execute(report('attempt-late', validImplementationResult), worker))
      .rejects.toMatchObject({ code: 'conflict' });
    expect(harness.state()).toEqual(before);
  });

  it('rejects changed duplicate payloads and reports from a different thread without mutating state', async () => {
    const harness = await reservedCollaborationHarness();
    await harness.service.execute(report('attempt', validImplementationResult), worker);
    const before = harness.state();

    await expect(harness.service.execute(report('attempt', { ...validImplementationResult, summary: 'changed' }), worker))
      .rejects.toMatchObject({ code: 'conflict' });
    await expect(harness.service.execute(report('attempt', validImplementationResult), { ...worker, threadId: 'foreign-thread' }))
      .rejects.toMatchObject({ code: 'forbidden' });

    expect(harness.state()).toEqual(before);
  });

  it('requires the attempt thread and assigned member to match the trusted team binding', async () => {
    const mismatchedThread = noReviewScenario();
    mismatchedThread.attempts[0]!.threadId = 'spoofed-thread';
    const threadHarness = collaborationHarness(mismatchedThread);
    await expect(threadHarness.service.execute(report('attempt', validImplementationResult), { ...worker, threadId: 'spoofed-thread' }))
      .rejects.toMatchObject({ code: 'forbidden' });

    const mismatchedOwner = noReviewScenario();
    mismatchedOwner.tasks[0]!.memberId = 'diagnostician';
    const ownerHarness = collaborationHarness(mismatchedOwner);
    await expect(ownerHarness.service.execute(report('attempt', validImplementationResult), worker))
      .rejects.toMatchObject({ code: 'forbidden' });
    const mismatchedSnapshot = noReviewScenario();
    mismatchedSnapshot.attempts[0]!.snapshot.task.memberId = 'diagnostician';
    const snapshotHarness = collaborationHarness(mismatchedSnapshot);
    await expect(snapshotHarness.service.execute(report('attempt', validImplementationResult), worker))
      .rejects.toMatchObject({ code: 'forbidden' });
    expect(threadHarness.state().attempts[0]?.result).toBeNull();
    expect(ownerHarness.state().tasks[0]?.result).toBeNull();
    expect(snapshotHarness.state().tasks[0]?.result).toBeNull();
  });

  it('rejects a response from an ended attempt after ownership moves to a successor', async () => {
    const seed = noReviewScenario();
    seed.tasks[0]!.currentAttemptId = 'successor-attempt';
    seed.attempts[0]!.status = 'succeeded';
    seed.attempts[0]!.turnEnded = true;
    const harness = collaborationHarness(seed);
    const before = harness.state();

    await expect(harness.service.execute(report('attempt', validImplementationResult), worker))
      .rejects.toMatchObject({ code: 'conflict' });
    expect(harness.state()).toEqual(before);
  });

  it('routes blocker and error notifications with sanitized summaries', async () => {
    const cases: { outcome: 'blocked' | 'failed'; eventType: string }[] = [
      { outcome: 'blocked', eventType: 'blocker' },
      { outcome: 'failed', eventType: 'error' },
    ];
    for (const item of cases) {
      const harness = await reservedCollaborationHarness(false);
      const before = harness.state();
      const result: TaskResult = { outcome: item.outcome, summary: 'SECRET diagnostic details', evidence: ['SECRET evidence'], checks: [] };
      await harness.service.execute(report('attempt', result), worker);
      const state = harness.state();
      expect(state.events.slice(0, before.events.length)).toEqual(before.events);
      expect(state.outbox.slice(0, before.outbox.length)).toEqual(before.outbox);
      expect(state.events).toHaveLength(before.events.length + 1);
      expect(state.outbox).toHaveLength(before.outbox.length + 1);
      const event = state.events[before.events.length]!;
      expect(event).toMatchObject({ type: item.eventType });
      expect(state.outbox[before.outbox.length]).toMatchObject({
        kind: 'notification', recipientId: 'captain', taskId: null, attemptId: 'attempt',
        eventId: event.id, operationKey: 'notification:' + event.id, threadId: 'captain-thread',
      });
      expect(event.summary).not.toContain('SECRET');
      expect(state.outbox[before.outbox.length]?.text).not.toContain('SECRET');
      expect(state.attempts[0]).toMatchObject({ status: 'failed', turnEnded: false, result });
      expect(state.tasks[0]?.status).toBe(item.outcome);
      expect(state.locks).toHaveLength(1);
    }
  });
});

const reviewer: Actor = { ...worker, userId: 'review-agent', threadId: 'review-thread' };
const captainActor: Actor = { ...worker, kind: 'captain', userId: 'captain', threadId: 'captain-thread', canManage: true };
const reviewArtifact = REVIEW_ARTIFACT_A;
const approvedReview: TaskResult = {
  outcome: 'succeeded', summary: 'Approved current snapshot', evidence: [], checks: [], artifact: reviewArtifact, verdict: 'approved',
};
const reviewChanges: TaskResult = {
  outcome: 'succeeded', summary: 'Changes required', evidence: [], checks: [], artifact: reviewArtifact, verdict: 'changes_requested',
  findings: [{ id: 'fix-test', location: 'src/module.ts:12', reason: 'Missing regression coverage', severity: 'high', expectedCheck: 'Add a focused regression test' }],
};

describe('attempt result validation', () => {
  it('rejects blank summaries and malformed checks atomically', async () => {
    const malformedResults = [
      { ...validImplementationResult, summary: '  ' },
      { ...validImplementationResult, checks: [{ command: 'pnpm test', status: 'invalid' }] as never },
    ];
    for (const result of malformedResults) {
      const harness = collaborationHarness(noReviewScenario());
      const before = harness.state();
      await expect(harness.service.execute(report('attempt', result), worker)).rejects.toMatchObject({ code: 'validation' });
      expect(harness.state()).toEqual(before);
    }
  });
});

describe('review input integrity', () => {
  it('rejects a verdict that substitutes the pinned SHA without accepting any state', async () => {
    const harness = await producerReviewHarness(SOURCE_REPORT_A);
    const before = harness.state();
    const substituted = { ...approvedReview, artifact: { ...reviewArtifact, value: '9999aaaa8888bbbb' } };

    await expect(harness.service.execute(report('review-attempt', substituted), reviewer))
      .rejects.toMatchObject({ code: 'conflict' });
    expect(harness.state()).toEqual(before);
  });

  it('rejects a verdict from a round that is no longer current', async () => {
    const seed = activeReviewScenario();
    seed.gates[0]!.currentRoundId = 'superseding-round';
    const harness = collaborationHarness(seed);
    const before = harness.state();

    await expect(harness.service.execute(report('review-attempt', approvedReview), reviewer))
      .rejects.toMatchObject({ code: 'conflict' });
    expect(harness.state()).toEqual(before);
  });

  it('does not reopen an approved gate from a later review attempt', async () => {
    const harness = await producerReviewHarness(SOURCE_REPORT_A);
    await harness.service.execute(report('review-attempt', approvedReview), reviewer);
    const state = harness.state();
    const reviewTask = state.tasks.find(item => item.id === 'review-1')!;
    const reviewerMember = state.members.find(item => item.id === 'reviewer')!;
    reviewTask.status = 'running';
    reviewTask.currentAttemptId = 'review-attempt-late';
    reviewTask.attemptIds.push('review-attempt-late');
    reviewerMember.status = 'busy';
    state.attempts.push(attempt({
      id: 'review-attempt-late', taskId: reviewTask.id, memberId: reviewerMember.id, threadId: reviewerMember.threadId,
      snapshot: { task: structuredClone(reviewTask), member: structuredClone(reviewerMember), text: 'late retry', planVersion: 1 },
    }));
    harness.replaceState(state);
    const before = harness.state();

    await expect(harness.service.execute(report('review-attempt-late', approvedReview), reviewer))
      .rejects.toMatchObject({ code: 'conflict' });
    expect(harness.state()).toEqual(before);
  });

  it('requires a separate read-only reviewer', async () => {
    const writableHarness = await producerReviewHarness(SOURCE_REPORT_A);
    const writableReviewer = writableHarness.state();
    writableReviewer.members.find(item => item.id === 'reviewer')!.permissionMode = 'write';
    writableReviewer.attempts.find(item => item.id === 'review-attempt')!.snapshot.member.permissionMode = 'write';
    writableHarness.replaceState(writableReviewer);
    await expect(writableHarness.service.execute(report('review-attempt', approvedReview), reviewer))
      .rejects.toMatchObject({ code: 'invalid_state' });

    const selfHarness = await producerReviewHarness(SOURCE_REPORT_A);
    const selfReview = selfHarness.state();
    const acceptedA = selfHarness.repository.readWithProofs().proofs.get('report-acceptance', 'attempt');
    // Negative restored corruption of the CURRENT unreported assignment, not a real self-review dispatch.
    selfReview.gates[0]!.reviewerId = 'fox';
    const currentReview = selfReview.tasks.find(item => item.id === 'review-1')!;
    currentReview.memberId = 'fox';
    const currentAttempt = selfReview.attempts.find(item => item.id === 'review-attempt')!;
    currentAttempt.memberId = 'fox';
    currentAttempt.threadId = 'fox-thread';
    currentAttempt.snapshot.task.memberId = 'fox';
    currentAttempt.snapshot.member = structuredClone(selfReview.members.find(item => item.id === 'fox')!);
    selfHarness.replaceState(selfReview);
    const mismatched = selfHarness.state();
    await expect(selfHarness.service.execute(report('review-attempt', approvedReview), worker)).rejects.toMatchObject({ code: 'conflict' });
    expect(selfHarness.state()).toEqual(mismatched);
    // CAP69rev3: recipient-only retarget still leaves the actual reviewer native receipt; W01 rejects that contradiction before semantic self-review.
    selfReview.outbox.find(item => item.kind === 'assignment' && item.attemptId === currentAttempt.id && item.operationKey === currentAttempt.operationKey)!.recipientId = 'fox';
    selfHarness.replaceState(selfReview);
    const before = selfHarness.state();
    const sdkBefore = selfHarness.host.deliverInvocations;
    await expect(selfHarness.service.execute(report('review-attempt', approvedReview), worker))
      .rejects.toMatchObject({ code: 'conflict' });
    expect(selfHarness.state()).toEqual(before);
    expect(selfHarness.repository.readWithProofs().proofs.get('report-acceptance', 'attempt')).toEqual(acceptedA);
    expect(selfHarness.repository.readWithProofs().proofs.get('report-acceptance', 'review-attempt')).toBeNull();
    expect(selfHarness.host.deliverInvocations).toBe(sdkBefore);
  });
});

describe('review rounds', () => {
  it('queues a ready read-only reviewer whose permanent thread has not spawned yet', async () => {
    const harness = await reservedCollaborationHarness();
    const seed = harness.state();
    const reviewerMember = seed.members.find(item => item.id === 'reviewer')!;
    reviewerMember.threadId = null;
    reviewerMember.status = 'ready';
    harness.replaceState(seed);

    await harness.service.execute(report('attempt', validImplementationResult), worker);

    const state = harness.state();
    const reviewTask = state.tasks.find(item => item.id === 'review-1')!;
    expect(state.gates[0]?.status).toBe('waiting');
    expect(reviewTask).toMatchObject({ status: 'pending', waitReason: null, inputArtifacts: [artifact] });
    expect(state.decisions).toEqual([]);
  });

  it('queues an artifact for a temporarily busy reviewer without opening a decision', async () => {
    const harness = await reservedCollaborationHarness();
    const seed = harness.state();
    const reviewerMember = seed.members.find(item => item.id === 'reviewer')!;
    reviewerMember.threadId = null;
    reviewerMember.status = 'busy';
    harness.replaceState(seed);

    await harness.service.execute(report('attempt', validImplementationResult), worker);

    const state = harness.state();
    expect(state.gates[0]?.status).toBe('waiting');
    expect(state.tasks.find(item => item.id === 'review-1')).toMatchObject({ status: 'pending', inputArtifacts: [artifact] });
    expect(state.decisions).toEqual([]);
  });

  it('keeps missing and retired reviewers blocked behind one visible decision', async () => {
    for (const status of ['missing', 'retired'] as const) {
      const harness = await reservedCollaborationHarness();
    const seed = harness.state();
      const reviewerMember = seed.members.find(item => item.id === 'reviewer')!;
      reviewerMember.threadId = null;
      reviewerMember.status = status;
      harness.replaceState(seed);

      await harness.service.execute(report('attempt', validImplementationResult), worker);

      const state = harness.state();
      expect(state.gates[0]?.status).toBe('waiting_decision');
      expect(state.tasks.find(item => item.id === 'review-1')?.status).toBe('blocked');
      expect(state.decisions).toHaveLength(1);
    }
  });

  it('approves only the current immutable artifact and opens gate-only dependents', async () => {
    const harness = await producerReviewHarness(SOURCE_REPORT_A);
    const before = harness.state();

    await harness.service.execute(report('review-attempt', approvedReview), reviewer);

    const state = harness.state();
    expect(state.gates[0]?.status).toBe('approved');
    expect(state.rounds[0]?.verdict).toBe('approved');
    expect(state.tasks.find(item => item.id === 'gate-consumer')?.status).toBe('ready');
    expect(state.tasks.find(item => item.id === 'consumer')?.status).toBe('blocked');
    expect(state.tasks.find(item => item.id === 'consumer')?.dependencies).toEqual(before.tasks.find(item => item.id === 'consumer')?.dependencies);
    expect(state.tasks.find(item => item.id === 'review-1')?.inputArtifacts).toEqual([reviewArtifact]);
  });

  it('keeps gate dependents blocked while their other dependencies remain unresolved', async () => {
    const harness = await producerReviewHarness(SOURCE_REPORT_A);
    const seed = harness.state();
    const consumer = seed.tasks.find(item => item.id === 'gate-consumer')!;
    consumer.dependencies = [...consumer.dependencies, { kind: 'task', id: 'other-blocker' }];
    consumer.waitReason = { code: 'dependency', message: 'Waiting for two dependencies', relatedIds: ['gate-1', 'other-blocker'] };
    seed.tasks.push(task({ id: 'other-blocker', status: 'blocked', memberId: null, writeResource: null }));
    harness.replaceState(seed);

    await harness.service.execute(report('review-attempt', approvedReview), reviewer);

    const state = harness.state();
    expect(state.gates[0]?.status).toBe('approved');
    expect(state.tasks.find(item => item.id === 'gate-consumer')).toMatchObject({
      status: 'blocked', waitReason: { code: 'dependency', relatedIds: ['other-blocker'] },
    });
    expect(state.tasks.find(item => item.id === 'other-blocker')?.status).toBe('blocked');
  });

  it('pins a repair result SHA into the new independent review task', async () => {
    const harness = await producerReviewHarness(SOURCE_REPORT_A, true, {}, ['attempt', 'review-attempt', 'independent-actual-attempt', 'repair-attempt-new']);
    await harness.dispatch();
    expect(harness.state().attempts.find(item => item.id === 'independent-actual-attempt')?.taskId).toBe('consumer');
    await harness.service.execute(report('review-attempt', reviewChanges), reviewer);
    await harness.settle('review-attempt');
    const state = harness.state();
    const repair = state.tasks.find(item => item.kind === 'repair')!;
    expect(repair.currentAttemptId).toBe('repair-attempt-new');
    expect(state.outbox.filter(item => item.kind === 'assignment' && item.attemptId === repair.currentAttemptId)).toHaveLength(1);
    const repairedArtifact = { kind: 'sha' as const, value: 'fedcba9876543210', resource: '/project/fox' };
    const repairedResult: TaskResult = { ...validImplementationResult, summary: 'Repair applied', artifact: repairedArtifact };

    await harness.service.execute(report('repair-attempt-new', repairedResult), worker);

    const after = harness.state();
    const currentRound = after.rounds.find(item => item.id === after.gates[0]!.currentRoundId)!;
    const currentReview = after.tasks.find(item => item.id === currentRound.reviewTaskId)!;
    expect(after.rounds[0]?.artifact).toEqual(reviewArtifact);
    expect(currentRound.artifact).toEqual(repairedArtifact);
    expect(currentReview.inputArtifacts).toEqual([repairedArtifact]);
    expect(currentReview.status).toBe('pending');
    expect(after.gates[0]?.status).toBe('waiting');
  });

  it('creates exactly one repair and next-review pair without rewriting direct dependencies', async () => {
    const harness = await producerReviewHarness(SOURCE_REPORT_A);
    const before = harness.state();

    await harness.service.execute(report('review-attempt', reviewChanges), reviewer);
    const afterFirst = harness.state();
    await harness.service.execute(report('review-attempt', structuredClone(reviewChanges)), reviewer);
    const state = harness.state();

    expect(state.tasks).toHaveLength(before.tasks.length + 2);
    expect(state.rounds).toHaveLength(2);
    expect(state.gates[0]?.id).toBe('gate-1');
    expect(state.gates[0]?.currentRoundId).toBe(afterFirst.rounds[1]?.id);
    expect(state.rounds[0]?.verdict).toBe('changes_requested');
    const repair = state.tasks.find(item => item.id === state.rounds[0]?.repairTaskId)!;
    const nextReview = state.tasks.find(item => item.id === state.rounds[1]?.reviewTaskId)!;
    expect(repair.kind).toBe('repair');
    expect(repair.memberId).toBe('fox');
    expect(repair.inputArtifacts).toEqual([reviewArtifact]);
    expect(nextReview.kind).toBe('review');
    expect(nextReview.memberId).toBe('reviewer');
    expect(nextReview.inputArtifacts).toEqual([]);
    expect(state.tasks.find(item => item.id === 'consumer')?.dependencies).toEqual(before.tasks.find(item => item.id === 'consumer')?.dependencies);
  });

  it('reuses an existing system decision for the same gate and source task', async () => {
    const harness = await reservedCollaborationHarness();
    const seed = harness.state();
    seed.decisions = [{
      id: 'existing-system-decision', teamId: 'team', taskId: 'implementation', memberId: 'fox', requestedBy: 'system',
      question: 'Review input artifact is missing', reason: 'One open gate decision already exists', options: ['Continue', 'Stop this review chain'],
      status: 'open', answer: null, answeredBy: null, createdAt: 1234, answeredAt: null,
      continuationTarget: { kind: 'review_gate', gateId: 'gate-1', roundId: 'round-1' },
    }];
    harness.replaceState(seed);
    const { artifact: _artifact, ...missingArtifactResult } = validImplementationResult;

    await harness.service.execute(report('attempt', missingArtifactResult), worker);

    const state = harness.state();
    expect(state.decisions).toMatchObject([{ id: 'existing-system-decision', status: 'open', taskId: 'implementation', continuationTarget: { kind: 'review_gate', gateId: 'gate-1', roundId: 'round-1' } }]);
    expect(state.decisions).toHaveLength(1);
    expect(state.gates[0]?.status).toBe('waiting_decision');
  });

  it('turns a missing immutable review input into a visible decision and atomic notification', async () => {
    const harness = await reservedCollaborationHarness();
    const before = harness.state();
    const missingArtifact: TaskResult = { ...validImplementationResult, artifact: undefined };

    await harness.service.execute(report('attempt', missingArtifact), worker);

    const state = harness.state();
    expect(state.gates[0]?.status).toBe('waiting_decision');
    expect(state.tasks.find(item => item.id === 'review-1')?.status).toBe('blocked');
    expect(state.tasks.find(item => item.id === 'review-1')?.waitReason?.code).toBe('review_input');
    expect(state.decisions).toHaveLength(1);
    expect(state.decisions[0]).toMatchObject({ taskId: 'implementation', memberId: 'fox', status: 'open', continuationTarget: { kind: 'review_gate', gateId: 'gate-1', roundId: 'round-1' } });
    expect(state.events.slice(0, before.events.length)).toEqual(before.events);
    expect(state.outbox.slice(0, before.outbox.length)).toEqual(before.outbox);
    expect(state.events.slice(before.events.length).map(item => item.type)).toEqual(['decision', 'result']);
    expect(new Set(state.events.map(item => item.id)).size).toBe(before.events.length + 2);
    expect(state.events).toHaveLength(before.events.length + 2);
    expect(state.outbox).toHaveLength(before.outbox.length + 2);
    expect(state.outbox.filter(item => item.kind === 'notification')).toHaveLength(2);
    expect(state.outbox.every(item => !item.text.includes('DO-NOT-LEAK'))).toBe(true);
  });
});

describe('review rounds', () => {
  it('counts automatic repairs rather than manual review round numbers', async () => {
    const harness = await producerReviewHarness(SOURCE_REPORT_A, false);
    let reviewAttemptId = 'review-attempt';
    for (let manual = 0; manual < 2; manual += 1) {
      await harness.report(reviewAttemptId, { ...approvedReview, verdict: 'needs_decision' });
      await harness.settle(reviewAttemptId);
      const decision = harness.state().decisions.find(item => item.status === 'open');
      if (!decision) throw new Error('Actual manual review did not ask for its current owner decision');
      await harness.service.execute({ type: 'decision.answer', input: { teamId: 'team', decisionId: decision.id, answer: 'Continue', requestKey: 'real-manual-review-' + manual } }, ownerActor);
      await harness.dispatch();
      const current = harness.state();
      const round = current.rounds.find(item => item.id === current.gates[0]!.currentRoundId)!;
      reviewAttemptId = current.tasks.find(item => item.id === round.reviewTaskId)?.currentAttemptId ?? '';
      if (!reviewAttemptId) throw new Error('Actual manual child review was not dispatched');
    }
    expect(harness.state().rounds.find(item => item.id === harness.state().gates[0]!.currentRoundId)?.number).toBe(3);
    expect(harness.state().rounds.find(item => item.id === 'round-1')?.number).toBe(1);
    const priorDecisions = harness.state().decisions;
    await harness.report(reviewAttemptId, reviewChanges);

    const state = harness.state();
    expect(state.tasks.filter(item => item.kind === 'repair')).toHaveLength(1);
    expect(state.decisions).toHaveLength(priorDecisions.length);
    expect(state.decisions.map(item => item.id)).toEqual(priorDecisions.map(item => item.id));
    expect(state.decisions.filter(item => !priorDecisions.some(prior => prior.id === item.id))).toHaveLength(0);
    expect(state.decisions.filter(item => item.status === 'open')).toHaveLength(0);
    for (const prior of priorDecisions) expect(state.decisions.find(item => item.id === prior.id)).toEqual(prior);
    expect(state.gates[0]?.status).toBe('waiting');
  });
});

describe('decision.request', () => {
  it('rejects empty decision text and invalid option counts without creating state', async () => {
    const harness = collaborationHarness(noReviewScenario());
    const input = {
      teamId: 'team', question: 'Choose', reason: 'Reason', options: ['A', 'B'], requestKey: 'validate-decision',
    };
    await expect(harness.service.execute({ type: 'decision.request', input: { ...input, question: '  ' } }, ownerActor))
      .rejects.toMatchObject({ code: 'validation' });
    await expect(harness.service.execute({ type: 'decision.request', input: { ...input, options: ['A'] } }, ownerActor))
      .rejects.toMatchObject({ code: 'validation' });
    expect(harness.state().decisions).toHaveLength(0);
    expect(harness.state().events).toHaveLength(0);
  });

  it('refuses another decision when a matching open decision already exists', async () => {
    const seed = reviewScenario();
    const decision = (teamId: string, taskId: string, status: 'open' | 'answered', id: string) => ({
      id, teamId, taskId, memberId: 'fox', requestedBy: 'owner', question: 'Choose', reason: 'Existing decision',
      options: ['Continue', 'Stop'], status, answer: status === 'answered' ? 'Continue' : null,
      answeredBy: status === 'answered' ? 'owner' : null, createdAt: 1234, answeredAt: status === 'answered' ? 1235 : null,
    });
    seed.decisions = [
      decision('another-team', 'implementation', 'open', 'other-team'),
      decision('team', 'other-task', 'open', 'other-task'),
      decision('team', 'implementation', 'answered', 'answered'),
      decision('team', 'implementation', 'open', 'already-open'),
    ];
    const harness = collaborationHarness(seed);
    const before = harness.state();
    const command = { type: 'decision.request' as const, input: {
      teamId: 'team', taskId: 'implementation', question: 'Change plan?', reason: 'Need a choice',
      options: ['Keep', 'Change'], requestKey: 'duplicate-open-decision',
    } };

    await expect(harness.service.execute(command, ownerActor)).rejects.toMatchObject({ code: 'conflict' });
    expect(harness.state()).toEqual(before);
  });

  it('pauses a gated task when its owner requests a decision', async () => {
    const harness = collaborationHarness(reviewScenario());
    const before = harness.state();
    const command = { type: 'decision.request' as const, input: {
      teamId: 'team', taskId: 'implementation', question: 'Choose a compatible API', reason: 'Two options conflict',
      options: ['Keep current behavior', 'Adopt new behavior'], requestKey: 'owner-gated-request',
    } };

    const created = await harness.service.execute(command, ownerActor) as { decisionId: string };

    const state = harness.state();
    expect(state.decisions[0]).toMatchObject({ id: created.decisionId, taskId: 'implementation', requestedBy: 'owner', status: 'open' });
    expect(state.tasks.find(item => item.id === 'implementation')).toMatchObject({ status: 'waiting_decision', currentAttemptId: 'attempt' });
    expect(state.gates[0]?.status).toBe('waiting_decision');
    expect(state.attempts.find(item => item.id === 'attempt')?.status).toBe('running');
    expect(state.locks).toEqual(before.locks);
  });

  it('rejects owner decision requests for terminal tasks atomically', async () => {
    const seed = noReviewScenario();
    seed.tasks[0]!.status = 'succeeded';
    seed.tasks[0]!.currentAttemptId = null;
    const harness = collaborationHarness(seed);
    const before = harness.state();
    const command = { type: 'decision.request' as const, input: {
      teamId: 'team', taskId: 'implementation', question: 'Change plan?', reason: 'Task ended',
      options: ['Retry', 'Stop'], requestKey: 'terminal-task-request',
    } };

    await expect(harness.service.execute(command, ownerActor)).rejects.toMatchObject({ code: 'invalid_state' });
    expect(harness.state()).toEqual(before);
  });

  it('pauses only the linked branch, keeps the worker lease and deduplicates the request key', async () => {
    const harness = collaborationHarness(noReviewScenario());
    const command = { type: 'decision.request' as const, input: {
      teamId: 'team', taskId: 'implementation', question: 'Choose a compatible API', reason: 'Two options conflict',
      options: ['Keep current behavior', 'Adopt new behavior'], requestKey: 'decision-request-1',
    } };

    const first = await harness.service.execute(command, worker) as { decisionId: string };
    const before = harness.state();
    const duplicate = await harness.service.execute(command, worker) as { decisionId: string };
    await expect(harness.service.execute({ ...command, input: { ...command.input, requestKey: 'decision-request-2', question: 'A second open question' } }, worker))
      .rejects.toMatchObject({ code: 'conflict' });
    const state = harness.state();

    expect(first.decisionId).toBe(duplicate.decisionId);
    expect(state.decisions).toHaveLength(1);
    expect(state.tasks[0]).toMatchObject({ status: 'waiting_decision', currentAttemptId: 'attempt' });
    expect(state.attempts[0]).toMatchObject({ status: 'running', turnEnded: false, result: null });
    expect(state.members[0]?.status).toBe('busy');
    expect(state.locks).toEqual(before.locks);
    expect(state.events).toHaveLength(1);
    expect(state.events[0]?.type).toBe('decision');
    expect(state.outbox).toHaveLength(1);
    expect(state.outbox[0]).toMatchObject({ kind: 'notification', recipientId: 'captain', eventId: state.events[0]?.id, status: 'pending' });
  });

  it('answers a taskless owner decision without creating a continuation task', async () => {
    const harness = collaborationHarness(noReviewScenario());
    const request = { type: 'decision.request' as const, input: {
      teamId: 'team', question: 'Choose a team-wide convention', reason: 'Two valid approaches exist',
      options: ['A', 'B'], requestKey: 'taskless-owner-decision',
    } };
    const created = await harness.service.execute(request, ownerActor) as { decisionId: string };

    await harness.service.execute({ type: 'decision.answer', input: {
      teamId: 'team', decisionId: created.decisionId, answer: 'A', requestKey: 'taskless-owner-answer',
    } }, ownerActor);

    const state = harness.state();
    expect(state.decisions).toMatchObject([{ taskId: null, memberId: null, status: 'answered', answer: 'A' }]);
    expect(state.tasks).toHaveLength(1);
    expect(state.events.map(item => item.type)).toEqual(['decision', 'decision']);
    expect(state.outbox).toHaveLength(1);
  });

  it('rejects a decision request racing after its review gate is already approved', async () => {
    const seed = reviewScenario();
    seed.gates[0]!.status = 'approved';
    seed.rounds[0]!.artifact = artifact;
    seed.rounds[0]!.verdict = 'approved';
    const harness = collaborationHarness(seed);
    const before = harness.state();
    const command = { type: 'decision.request' as const, input: {
      teamId: 'team', taskId: 'implementation', question: 'Continue?', reason: 'Late request',
      options: ['Continue', 'Stop'], requestKey: 'late-decision-request',
    } };

    await expect(harness.service.execute(command, worker)).rejects.toMatchObject({ code: 'invalid_state' });
    expect(harness.state()).toEqual(before);
  });

  it('accepts one owner answer without releasing the old attempt or creating a no-report turn', async () => {
    const harness = collaborationHarness(noReviewScenario());
    const request = { type: 'decision.request' as const, input: {
      teamId: 'team', taskId: 'implementation', question: 'Choose a compatible API', reason: 'Two options conflict',
      options: ['Keep current behavior', 'Adopt new behavior'], requestKey: 'answer-request',
    } };
    const created = await harness.service.execute(request, worker) as { decisionId: string };
    const answer = { type: 'decision.answer' as const, input: {
      teamId: 'team', decisionId: created.decisionId, answer: 'Adopt new behavior', requestKey: 'answer-1',
    } };

    await harness.service.execute(answer, ownerActor);
    const beforeDuplicate = harness.state();
    await harness.service.execute(answer, ownerActor);
    const state = harness.state();

    expect(state.decisions[0]).toMatchObject({ status: 'answered', answer: 'Adopt new behavior', answeredBy: 'owner' });
    expect(state.decisions[0]?.answeredAt).toBeGreaterThan(0);
    expect(state.tasks[0]).toMatchObject({ status: 'waiting_decision', currentAttemptId: 'attempt' });
    expect(state.attempts[0]).toMatchObject({ status: 'running', turnEnded: false });
    expect(state.members[0]?.status).toBe('busy');
    expect(state.locks).toEqual(beforeDuplicate.locks);
    expect(state.tasks.filter(item => item.kind === 'message')).toHaveLength(0);
    expect(state.events).toHaveLength(beforeDuplicate.events.length);
    expect(state.outbox).toHaveLength(1);
  });

  it('keeps stop-like unselected free text and creates one manual repair successor', async () => {
    const missingArtifact = { ...validImplementationResult, artifact: undefined };
    const harness = await producerReviewHarness(missingArtifact, false);
    const reported = harness.state();
    const decisionId = reported.decisions.find(item => item.status === 'open')!.id;
    const source = reported.tasks.find(item => item.id === 'implementation')!;
    expect(source).toMatchObject({ status: 'succeeded', currentAttemptId: 'attempt' });
    expect(reported.attempts.find(item => item.id === 'attempt')?.turnEnded).toBe(true);
    const operatorAnswer = '  Stop this review chain? Continue with the immutable artifact  ';
    const answer = { type: 'decision.answer' as const, input: {
      teamId: 'team', decisionId, answer: operatorAnswer, requestKey: 'retry-missing-artifact',
    } };

    const accepted = await harness.service.execute(answer, ownerActor);

    const state = harness.state();
    const origin = state.rounds.find(item => item.id === 'round-1')!;
    const gate = state.gates[0]!;
    const child = state.rounds.find(item => item.id === gate.currentRoundId)!;
    const repair = state.tasks.find(item => item.id === child.repairTaskId)!;
    const reviewTask = state.tasks.find(item => item.id === child.reviewTaskId)!;
    expect(accepted).toEqual({ decisionId, answered: true, idempotent: false });
    expect(origin.nextRoundId).toBe(child.id);
    expect(child).toMatchObject({ number: 2, implementationTaskId: repair.id, repairTaskId: repair.id, artifact: null, verdict: null });
    expect(gate).toMatchObject({ status: 'waiting', currentRoundId: child.id });
    expect(repair).toMatchObject({ kind: 'repair', memberId: 'fox', status: 'pending', currentAttemptId: null, nextAttemptOrigin: 'decision', gateId: gate.id, reviewRoundId: child.id, writeResource: '/project/fox', inputArtifacts: [] });
    expect(reviewTask).toMatchObject({ kind: 'review', memberId: 'reviewer', status: 'blocked', reviewRoundId: child.id, dependencies: [{ kind: 'task', id: repair.id }], waitReason: { code: 'review_input' } });
    expect(state.tasks.find(item => item.id === 'implementation')).toMatchObject({ status: 'succeeded', currentAttemptId: 'attempt', reviewRoundId: 'round-1' });
    expect(state.decisions.find(item => item.id === decisionId)).toMatchObject({ status: 'answered', answer: answer.input.answer, continuationTarget: { kind: 'review_gate', gateId: gate.id, roundId: origin.id } });
    expect(state.decisions.find(item => item.id === decisionId)?.continuationAttemptId).toBeUndefined();
    const taskCount = state.tasks.length;
    expect(await harness.service.execute(answer, ownerActor)).toEqual(accepted);
    expect(harness.state().tasks).toHaveLength(taskCount);
    expect(harness.state().rounds).toHaveLength(2);

    await harness.dispatch();
    const reserved = harness.state();
    const candidateRepair = reserved.tasks.find(item => item.id === child.repairTaskId)!;
    const repairAttemptId = candidateRepair.currentAttemptId;
    if (!repairAttemptId) throw new Error('Actual owner repair was not reserved and delivered');
    expect(reserved.attempts.find(item => item.id === repairAttemptId)?.snapshot.continuation).toEqual({ decisionId, answer: answer.input.answer });
    const repairedArtifact = { ...REVIEW_ARTIFACT_A, value: 'b'.repeat(40) };
    await harness.report(repairAttemptId, { ...validImplementationResult, summary: 'Fresh repair result', artifact: repairedArtifact });

    const resumed = harness.state();
    expect(resumed.rounds.find(item => item.id === child.id)?.artifact).toEqual(repairedArtifact);
    expect(resumed.tasks.find(item => item.id === child.reviewTaskId)).toMatchObject({ status: 'pending', inputArtifacts: [repairedArtifact], waitReason: null });
  });

  it('continues a needs-decision review through one direct child review candidate', async () => {
    const harness = await producerReviewHarness(SOURCE_REPORT_A, false, {}, ['attempt', 'review-attempt', 'continuation-review-attempt']);
    const decisionRequest = { ...approvedReview, verdict: 'needs_decision' as const };
    await harness.service.execute(report('review-attempt', decisionRequest), reviewer);
    await harness.settle('review-attempt');
    const reported = harness.state();
    const decisionId = reported.decisions[0]!.id;
    const origin = reported.rounds[0]!;
    const source = reported.tasks.find(item => item.id === 'implementation')!;
    expect(source.currentAttemptId).toBe('attempt');
    const previousReview = reported.tasks.find(item => item.id === origin.reviewTaskId)!;
    const previousAttempt = reported.attempts.find(item => item.id === 'review-attempt')!;
    previousReview.status = 'blocked';
    previousReview.waitReason = { code: 'paused', message: 'Paused after the reviewer submitted its result', relatedIds: ['team'] };
    // Both the accepted result and physical settlement were produced, never seeded.
    expect(previousAttempt.result).toEqual(decisionRequest);
    expect(previousAttempt.turnEnded).toBe(true);
    harness.replaceState(reported);
    const answer = { type: 'decision.answer' as const, input: {
      teamId: 'team', decisionId, answer: 'Continue', requestKey: 'continue-review',
    } };

    const accepted = await harness.service.execute(answer, ownerActor);

    const state = harness.state();
    const gate = state.gates[0]!;
    const currentOrigin = state.rounds.find(item => item.id === origin.id)!;
    const child = state.rounds.find(item => item.id === gate.currentRoundId)!;
    const nextReview = state.tasks.find(item => item.id === child.reviewTaskId)!;
    expect(accepted).toEqual({ decisionId, answered: true, idempotent: false });
    expect(state.rounds).toHaveLength(2);
    expect(currentOrigin.nextRoundId).toBe(child.id);
    expect(gate).toMatchObject({ status: 'waiting', currentRoundId: child.id });
    expect(child).toMatchObject({ number: origin.number + 1, implementationTaskId: source.id, repairTaskId: null, artifact: reviewArtifact, verdict: null });
    expect(nextReview).toMatchObject({ kind: 'review', memberId: 'reviewer', status: 'pending', currentAttemptId: null, nextAttemptOrigin: 'decision', reviewRoundId: child.id, inputArtifacts: [reviewArtifact] });
    expect(state.tasks.find(item => item.id === source.id)).toMatchObject({ status: 'succeeded', currentAttemptId: 'attempt', reviewRoundId: origin.id });
    expect(state.tasks.find(item => item.id === origin.reviewTaskId)).toMatchObject({ status: 'cancelled', currentAttemptId: null });
    expect(state.decisions.find(item => item.id === decisionId)).toMatchObject({
      status: 'answered', continuationTarget: { kind: 'review_gate', gateId: gate.id, roundId: origin.id },
    });
    expect(state.decisions.find(item => item.id === decisionId)?.continuationAttemptId).toBeUndefined();
    const taskCount = state.tasks.length;
    expect(await harness.service.execute(answer, ownerActor)).toEqual(accepted);
    expect(harness.state().tasks).toHaveLength(taskCount);

    await harness.dispatch();
    const reserved = harness.state();
    const candidate = reserved.tasks.find(item => item.id === child.reviewTaskId)!;
    const nextAttemptId = candidate.currentAttemptId!;
    expect(nextAttemptId).toBe('continuation-review-attempt');
    expect(reserved.attempts.find(item => item.id === nextAttemptId)).toMatchObject({ origin: 'decision', snapshot: { continuation: { decisionId, answer: 'Continue' } } });
    expect(reserved.decisions.find(item => item.id === decisionId)?.continuationAttemptId).toBe(nextAttemptId);
    expect(reserved.outbox.filter(item => item.kind === 'assignment' && item.attemptId === nextAttemptId)).toHaveLength(1);
    await harness.service.execute(report(nextAttemptId, approvedReview), reviewer);

    const resumed = harness.state();
    expect(resumed.gates[0]?.status).toBe('approved');
    expect(resumed.rounds.find(item => item.id === child.id)?.verdict).toBe('approved');
    expect(resumed.tasks.find(item => item.id === source.id)).toMatchObject({ status: 'succeeded', reviewRoundId: origin.id });
  });

  it('rejects a foreign owner and conflicting second answer without mutation', async () => {
    const harness = collaborationHarness(noReviewScenario());
    const request = { type: 'decision.request' as const, input: {
      teamId: 'team', taskId: 'implementation', question: 'Choose', reason: 'Reason', options: ['A', 'B'], requestKey: 'owner-answer',
    } };
    const created = await harness.service.execute(request, worker) as { decisionId: string };
    const answer = { type: 'decision.answer' as const, input: {
      teamId: 'team', decisionId: created.decisionId, answer: 'A', requestKey: 'owner-answer-1',
    } };
    await expect(harness.service.execute(answer, { ...ownerActor, userId: 'intruder' }))
      .rejects.toMatchObject({ code: 'forbidden' });
    await harness.service.execute(answer, ownerActor);
    const before = harness.state();
    await expect(harness.service.execute({ ...answer, input: { ...answer.input, answer: 'B', requestKey: 'owner-answer-2' } }, ownerActor))
      .rejects.toMatchObject({ code: 'conflict' });
    expect(harness.state()).toEqual(before);
  });

  it('requires reviewers to use a structured needs-decision verdict rather than redirecting their own task', async () => {
    const harness = await producerReviewHarness(SOURCE_REPORT_A);
    const before = harness.state();
    const command = { type: 'decision.request' as const, input: {
      teamId: 'team', taskId: 'review-1', question: 'Choose a review outcome', reason: 'The result is ambiguous',
      options: ['Continue', 'Stop this review chain'], requestKey: 'reviewer-decision-request',
    } };

    await expect(harness.service.execute(command, reviewer)).rejects.toMatchObject({ code: 'invalid_state' });
    expect(harness.state()).toEqual(before);
  });

  it('does not replay another member’s request receipt before checking its active task', async () => {
    const harness = collaborationHarness(noReviewScenario());
    const command = { type: 'decision.request' as const, input: {
      teamId: 'team', taskId: 'implementation', question: 'Choose', reason: 'Reason', options: ['A', 'B'], requestKey: 'shared-request-key',
    } };
    await harness.service.execute(command, worker);
    const state = harness.state();
    const diagnostician = member({ id: 'diagnostician', name: 'Диагност', threadId: 'diagnostician-thread', status: 'busy', permissionMode: 'read' });
    state.members.push(diagnostician);
    const otherTask = task({ id: 'diagnostician-task', memberId: diagnostician.id, status: 'running', currentAttemptId: 'diagnostician-attempt', attemptIds: ['diagnostician-attempt'], writeResource: null });
    state.tasks.push(otherTask);
    state.attempts.push(attempt({
      id: 'diagnostician-attempt', taskId: otherTask.id, memberId: diagnostician.id, threadId: diagnostician.threadId,
      snapshot: { task: structuredClone(otherTask), member: structuredClone(diagnostician), text: 'other task', planVersion: 1 },
    }));
    harness.replaceState(state);
    const before = harness.state();

    await expect(harness.service.execute(command, { ...worker, userId: 'diagnostician-agent', threadId: 'diagnostician-thread' }))
      .rejects.toMatchObject({ code: 'forbidden' });
    expect(harness.state()).toEqual(before);
  });

  it('rejects a worker trying to request a decision for another task or thread', async () => {
    const harness = collaborationHarness(noReviewScenario());
    const command = { type: 'decision.request' as const, input: {
      teamId: 'team', taskId: 'implementation', question: 'Question', reason: 'Reason', options: ['Continue'], requestKey: 'foreign',
    } };

    await expect(harness.service.execute(command, { ...worker, threadId: 'foreign-thread' }))
      .rejects.toMatchObject({ code: 'forbidden' });
    expect(harness.state().decisions).toHaveLength(0);
  });
});


describe('review handoff decisions', () => {
  it('pauses only the gate for a reviewer decision and keeps unrelated branches available', async () => {
    const harness = await producerReviewHarness(SOURCE_REPORT_A);
    const priorNotifications = harness.state().outbox.filter(item => item.kind === 'notification');
    const needsDecision: TaskResult = { ...approvedReview, verdict: 'needs_decision' };
    await harness.service.execute(report('review-attempt', needsDecision), reviewer);

    const state = harness.state();
    expect(state.gates[0]?.status).toBe('waiting_decision');
    expect(state.decisions[0]).toMatchObject({ taskId: 'implementation', memberId: 'fox', status: 'open' });
    expect(state.decisions[0]?.options).toEqual(['Continue', 'Stop this review chain']);
    expect(state.tasks.filter(item => item.kind === 'repair')).toHaveLength(0);
    expect(state.tasks.find(item => item.id === 'gate-consumer')?.status).toBe('blocked');
    expect(state.tasks.find(item => item.id === 'independent')?.status).toBe('ready');
    const notifications = state.outbox.filter(item => item.kind === 'notification');
    expect(notifications).toHaveLength(priorNotifications.length + 2);
    for (const prior of priorNotifications) expect(notifications.find(item => item.id === prior.id)).toMatchObject({ id: prior.id, teamId: prior.teamId, kind: prior.kind, recipientId: prior.recipientId, taskId: prior.taskId, attemptId: prior.attemptId, eventId: prior.eventId, operationKey: prior.operationKey, text: prior.text, createdAt: prior.createdAt });
    const added = notifications.filter(item => !priorNotifications.some(prior => prior.id === item.id));
    expect(added).toHaveLength(2);
    const links = added.map(row => ({ row, event: state.events.find(event => event.id === row.eventId) }));
    const handoff = links.find(link => link.event?.type === 'decision');
    expect(handoff?.event).toMatchObject({ teamId: 'team', subjectId: 'implementation', memberId: 'fox' });
    expect(handoff?.row).toMatchObject({ taskId: null, attemptId: null, recipientId: 'captain' });
    expect(handoff?.row.text).toContain(state.decisions[0]!.id);
    const result = links.find(link => link.event?.type === 'result');
    expect(result?.event).toMatchObject({ teamId: 'team', subjectId: 'review-1', memberId: 'reviewer' });
    expect(result?.row).toMatchObject({ taskId: null, attemptId: 'review-attempt', recipientId: 'captain' });
  });

  it('turns a failed reviewer attempt into a visible generic decision', async () => {
    const harness = await producerReviewHarness(SOURCE_REPORT_A);
    const failedReview: TaskResult = {
      outcome: 'failed', summary: 'private reviewer exception', evidence: ['secret detail'], checks: [], artifact: reviewArtifact,
    };

    await harness.service.execute(report('review-attempt', failedReview), reviewer);

    const state = harness.state();
    expect(state.gates[0]?.status).toBe('waiting_decision');
    expect(state.decisions).toMatchObject([{ taskId: 'implementation', memberId: 'fox', status: 'open' }]);
    expect(state.rounds[0]?.verdict).toBeNull();
    expect(state.tasks.filter(item => item.kind === 'repair')).toHaveLength(0);
    expect(state.outbox.every(item => !item.text.includes('private reviewer exception') && !item.text.includes('secret detail'))).toBe(true);
  });

  it('asks the owner when the assigned reviewer is no longer read-only', async () => {
    const harness = await reservedCollaborationHarness();
    const seed = harness.state();
    seed.members.find(item => item.id === 'reviewer')!.permissionMode = 'write';
    harness.replaceState(seed);

    await harness.service.execute(report('attempt', validImplementationResult), worker);

    const state = harness.state();
    expect(state.gates[0]?.status).toBe('waiting_decision');
    expect(state.decisions).toMatchObject([{ taskId: 'implementation', memberId: 'fox', status: 'open' }]);
    expect(state.tasks.find(item => item.id === 'review-1')?.status).toBe('blocked');
    expect(state.tasks.find(item => item.id === 'independent')?.status).toBe('ready');
  });

  it('creates a visible owner decision rather than a third automatic repair', async () => {
    const harness = await producerReviewHarness(SOURCE_REPORT_A, false);
    await harness.automaticRepair(reviewChanges, { ...SOURCE_REPORT_A, artifact: { ...REVIEW_ARTIFACT_A, value: 'b'.repeat(40) } });
    const second = harness.state();
    const secondRound = second.rounds.find(item => item.id === second.gates[0]!.currentRoundId)!;
    const secondArtifact = secondRound.artifact;
    if (!secondArtifact) throw new Error('Actual first repair did not produce its immutable B output');
    await harness.automaticRepair({ ...reviewChanges, artifact: secondArtifact }, { ...SOURCE_REPORT_A, artifact: { ...REVIEW_ARTIFACT_A, value: 'c'.repeat(40) } });
    harness.addPlannedBranches();
    const third = harness.state();
    const thirdRound = third.rounds.find(item => item.id === third.gates[0]!.currentRoundId)!;
    const thirdAttemptId = third.tasks.find(item => item.id === thirdRound.reviewTaskId)?.currentAttemptId;
    if (!thirdAttemptId || !thirdRound.artifact) throw new Error('Actual second repair has no third-round reviewer');
    await harness.report(thirdAttemptId, { ...reviewChanges, artifact: thirdRound.artifact });

    const state = harness.state();
    expect(state.tasks.filter(item => item.kind === 'repair')).toHaveLength(2);
    expect(state.decisions).toMatchObject([{ taskId: 'implementation', memberId: 'fox', status: 'open' }]);
    expect(state.gates[0]?.status).toBe('waiting_decision');
    expect(state.tasks.find(item => item.id === 'gate-consumer')?.status).toBe('blocked');
    expect(state.tasks.find(item => item.id === 'independent')?.status).toBe('ready');
  });

  it('continues the current exhausted round with one manual repair despite an older source round id', async () => {
    const harness = await producerReviewHarness(SOURCE_REPORT_A, false);
    await harness.automaticRepair(reviewChanges, { ...SOURCE_REPORT_A, artifact: { ...REVIEW_ARTIFACT_A, value: 'b'.repeat(40) } });
    const afterB = harness.state();
    const roundB = afterB.rounds.find(item => item.id === afterB.gates[0]!.currentRoundId)!;
    await harness.automaticRepair({ ...reviewChanges, artifact: roundB.artifact! }, { ...SOURCE_REPORT_A, artifact: { ...REVIEW_ARTIFACT_A, value: 'c'.repeat(40) } });
    const afterC = harness.state();
    const producer = afterC.rounds.find(item => item.id === afterC.gates[0]!.currentRoundId)!;
    const sourceC = afterC.tasks.find(item => item.id === producer.implementationTaskId)!;
    const sourceCFrame = afterC.attempts.find(item => item.id === sourceC.currentAttemptId)!.snapshot;
    const sourceCReceipt = harness.repository.readWithProofs().proofs.get('report-acceptance', sourceC.currentAttemptId!);
    const review3 = afterC.tasks.find(item => item.id === producer.reviewTaskId)!;
    if (!review3.currentAttemptId || !producer.artifact) throw new Error('Actual current C review is missing');
    await harness.report(review3.currentAttemptId, { ...approvedReview, artifact: producer.artifact, verdict: 'needs_decision' });
    await harness.settle(review3.currentAttemptId);
    const recheckDecision = harness.state().decisions.find(item => item.status === 'open')!;
    await harness.service.execute({ type: 'decision.answer', input: { teamId: 'team', decisionId: recheckDecision.id, answer: 'Continue', requestKey: 'real-recheck-C' } }, ownerActor);
    await harness.dispatch();
    const rechecking = harness.state();
    const round = rechecking.rounds.find(item => item.id === rechecking.gates[0]!.currentRoundId)!;
    const previousReview = rechecking.tasks.find(item => item.id === round.reviewTaskId)!;
    if (!previousReview.currentAttemptId || !round.artifact) throw new Error('Actual re-review4 of C was not dispatched');
    expect(producer.number).toBe(3);
    expect(round.number).toBe(4);
    expect(rechecking.tasks.find(item => item.id === sourceC.id)?.reviewRoundId).toBe(producer.id);
    expect(rechecking.tasks.filter(item => item.kind === 'repair')).toHaveLength(2);
    await harness.report(previousReview.currentAttemptId, { ...reviewChanges, artifact: round.artifact });
    await harness.settle(previousReview.currentAttemptId);
    const reported = harness.state();
    const decisionId = reported.decisions.find(item => item.status === 'open')!.id;
    const baselineRounds = reported.rounds.length;
    expect(baselineRounds).toBe(4);
    expect(reported.gates[0]).toMatchObject({ status: 'waiting_decision', currentRoundId: round.id, maxRepairRounds: 2 });
    expect(reported.tasks.find(item => item.id === 'implementation')?.currentAttemptId).toBe('attempt');
    await harness.service.execute({ type: 'decision.answer', input: { teamId: 'team', decisionId, answer: 'Continue', requestKey: 'continue-after-limit' } }, ownerActor);

    const state = harness.state();
    const gate = state.gates[0]!;
    const origin = state.rounds.find(item => item.id === round.id)!;
    const child = state.rounds.find(item => item.id === gate.currentRoundId)!;
    const repair = state.tasks.find(item => item.id === child.repairTaskId)!;
    const nextReview = state.tasks.find(item => item.id === child.reviewTaskId)!;
    expect(state.rounds).toHaveLength(baselineRounds + 1);
    expect(state.rounds).toHaveLength(5);
    expect(origin.nextRoundId).toBe(child.id);
    expect(child).toMatchObject({ number: 5, implementationTaskId: repair.id, repairTaskId: repair.id, artifact: null });
    expect(child.number).toBe(origin.number + 1);
    expect(gate).toMatchObject({ status: 'waiting', currentRoundId: child.id, maxRepairRounds: 2 });
    expect(repair).toMatchObject({ kind: 'repair', status: 'pending', nextAttemptOrigin: 'decision', inputArtifacts: [producer.artifact], acceptance: ['Add a focused regression test'], dependencies: [{ kind: 'task', id: previousReview.id }] });
    expect(nextReview).toMatchObject({ status: 'blocked', dependencies: [{ kind: 'task', id: repair.id }] });
    expect(state.tasks.filter(item => item.kind === 'repair')).toHaveLength(3);
    expect(state.tasks.find(item => item.id === 'implementation')).toMatchObject({ status: 'succeeded', currentAttemptId: 'attempt', reviewRoundId: 'round-1' });
    expect(state.decisions.find(item => item.id === decisionId)?.continuationTarget).toEqual({ kind: 'review_gate', gateId: gate.id, roundId: origin.id });
    expect(state.tasks.find(item => item.id === sourceC.id)?.reviewRoundId).toBe(producer.id);
    expect(state.attempts.find(item => item.id === sourceC.currentAttemptId)?.snapshot).toEqual(sourceCFrame);
    expect(harness.repository.readWithProofs().proofs.get('report-acceptance', sourceC.currentAttemptId!)).toEqual(sourceCReceipt);
  });

  it('creates a fresh repair successor when a later repair produces no trusted artifact', async () => {
    const harness = await producerReviewHarness(SOURCE_REPORT_A, false);
    const initial = harness.state();
    const gate = initial.gates[0]!;
    const predecessor = initial.rounds[0]!;
    const priorReview = initial.tasks.find(item => item.id === predecessor.reviewTaskId)!;
    await harness.report('review-attempt', reviewChanges);
    await harness.settle('review-attempt');
    const repairState = harness.state();
    const origin = repairState.rounds.find(item => item.id === repairState.gates[0]!.currentRoundId)!;
    const sourceRepair = repairState.tasks.find(item => item.id === origin.repairTaskId)!;
    const sourceAttemptId = sourceRepair.currentAttemptId;
    if (!sourceAttemptId) throw new Error('Actual repair did not reserve and deliver its own frame');
    const missingArtifact: TaskResult = { ...validImplementationResult, artifact: undefined };
    await harness.report(sourceAttemptId, missingArtifact);
    await harness.settle(sourceAttemptId);
    const reported = harness.state();
    const decisionId = reported.decisions.find(item => item.status === 'open')!.id;
    const previousReview = reported.tasks.find(item => item.id === origin.reviewTaskId)!;
    expect(reported.tasks.find(item => item.id === sourceRepair.id)?.currentAttemptId).toBe(sourceAttemptId);
    const answer = { type: 'decision.answer' as const, input: {
      teamId: 'team', decisionId, answer: 'Continue', requestKey: 'continue-after-missing-repair-artifact',
    } };

    await harness.service.execute(answer, ownerActor);

    const state = harness.state();
    const currentGate = state.gates[0]!;
    const currentOrigin = state.rounds.find(item => item.id === origin.id)!;
    const child = state.rounds.find(item => item.id === currentGate.currentRoundId)!;
    const newRepair = state.tasks.find(item => item.id === child.repairTaskId)!;
    const nextReview = state.tasks.find(item => item.id === child.reviewTaskId)!;
    expect(state.rounds).toHaveLength(3);
    expect(state.rounds.find(item => item.id === predecessor.id)).toMatchObject({ implementationTaskId: gate.implementationTaskId, reviewTaskId: priorReview.id, repairTaskId: sourceRepair.id, nextRoundId: origin.id, artifact: reviewArtifact, verdict: 'changes_requested' });
    expect(currentOrigin.nextRoundId).toBe(child.id);
    expect(child).toMatchObject({ number: 3, implementationTaskId: newRepair.id, repairTaskId: newRepair.id, artifact: null });
    expect(newRepair).toMatchObject({ kind: 'repair', memberId: 'fox', status: 'pending', nextAttemptOrigin: 'decision', reviewRoundId: child.id, inputArtifacts: [reviewArtifact] });
    expect(nextReview).toMatchObject({ kind: 'review', status: 'blocked', dependencies: [{ kind: 'task', id: newRepair.id }] });
    expect(state.tasks.find(item => item.id === sourceRepair.id)).toMatchObject({ status: 'succeeded', currentAttemptId: sourceAttemptId, reviewRoundId: origin.id });
    expect(state.tasks.find(item => item.id === previousReview.id)?.status).toBe('cancelled');
    expect(state.decisions.find(item => item.id === decisionId)?.continuationTarget).toEqual({ kind: 'review_gate', gateId: gate.id, roundId: origin.id });
  });

  it('keeps an owner decision when the current original executor is no longer writable', async () => {
    const harness = await producerReviewHarness(SOURCE_REPORT_A);
    const restored = harness.state();
    // Negative current repairability, not a rewrite of the accepted producer's old write profile.
    restored.members.find(item => item.id === 'fox')!.permissionMode = 'read';
    harness.replaceState(restored);
    await harness.report('review-attempt', reviewChanges);
    const state = harness.state();
    expect(state.tasks.filter(item => item.kind === 'repair')).toHaveLength(0);
    expect(state.decisions).toMatchObject([{ status: 'open', memberId: 'fox', continuationTarget: { kind: 'review_gate', gateId: 'gate-1', roundId: 'round-1' } }]);
    expect(state.gates[0]?.status).toBe('waiting_decision');
    const before = harness.state();
    await expect(harness.service.execute({ type: 'decision.answer', input: {
      teamId: 'team', decisionId: state.decisions[0]!.id, answer: 'Continue', requestKey: 'repair-executor-unavailable',
    } }, ownerActor)).rejects.toMatchObject({ code: 'invalid_state' });
    expect(harness.state()).toEqual(before);
  });

  it('rejects a corrupt past source resource before review mutation without recertifying its result', async () => {
    const harness = await producerReviewHarness(SOURCE_REPORT_A);
    const restored = harness.state();
    restored.tasks.find(item => item.id === 'implementation')!.writeResource = null;
    harness.replaceState(restored);
    const before = harness.repository.readWithProofs();
    const originalReceipt = before.proofs.get('report-acceptance', 'attempt');
    await expect(harness.report('review-attempt', reviewChanges)).rejects.toMatchObject({ code: 'conflict' });
    const after = harness.repository.readWithProofs();
    expect(after.state).toEqual(before.state);
    expect(after.proofs.get('report-acceptance', 'attempt')).toEqual(originalReceipt);
    expect(after.proofs.get('report-acceptance', 'review-attempt')).toBeNull();
    expect(after.state.decisions).toHaveLength(0);
    expect(after.state.tasks.filter(item => item.kind === 'repair')).toHaveLength(0);
    expect(after.state.outbox).toEqual(before.state.outbox);
  });

  it('keeps the review decision open when the original executor is missing on Continue', async () => {
    const harness = await producerReviewHarness(SOURCE_REPORT_A);
    const restored = harness.state();
    // Restored negative matching the real missing observer: preserve the known old binding.
    restored.members.find(item => item.id === 'fox')!.status = 'missing';
    harness.replaceState(restored);
    const priorIds = new Set(harness.state().outbox.map(item => item.id));
    await harness.report('review-attempt', reviewChanges);
    const state = harness.state();
    expect(state.gates[0]?.status).toBe('waiting_decision');
    expect(state.decisions[0]).toMatchObject({ memberId: 'fox', status: 'open', continuationTarget: { kind: 'review_gate', gateId: 'gate-1', roundId: 'round-1' } });
    expect(state.tasks.filter(item => item.kind === 'repair')).toHaveLength(0);
    const added = state.outbox.filter(item => !priorIds.has(item.id));
    expect(added).toHaveLength(2);
    const handoff = added.find(row => state.events.some(event => event.id === row.eventId && event.type === 'decision' && event.subjectId === 'implementation'));
    if (!handoff) throw new Error('Actual missing-executor handoff notification was not created');
    expect(handoff.kind).toBe('notification');
    expect(handoff.text).toContain(state.decisions[0]!.id);
    expect(handoff.text).not.toContain('Missing regression coverage');
    expect(state.tasks.find(item => item.id === 'independent')?.status).toBe('ready');
    const before = harness.state();

    await expect(harness.service.execute({ type: 'decision.answer', input: {
      teamId: 'team', decisionId: state.decisions[0]!.id, answer: 'Continue', requestKey: 'continue-with-missing-original',
    } }, ownerActor)).rejects.toMatchObject({ code: 'invalid_state' });
    expect(harness.state()).toEqual(before);
  });
});

describe('decision continuation target', () => {
  it('rejects an open system decision bound to a different round', async () => {
    const seed = reviewScenario();
    seed.decisions = [{
      id: 'stale-system-decision', teamId: 'team', taskId: 'implementation', memberId: 'fox', requestedBy: 'system',
      question: 'Review input artifact is missing', reason: 'Stale round', options: ['Continue', 'Stop this review chain'],
      status: 'open', answer: null, answeredBy: null, createdAt: 1234, answeredAt: null,
      continuationTarget: { kind: 'review_gate', gateId: 'gate-1', roundId: 'stale-round' },
    }];
    const harness = collaborationHarness(seed);
    const before = harness.state();

    await expect(harness.service.execute(report('attempt', { ...validImplementationResult, artifact: undefined }), worker))
      .rejects.toMatchObject({ code: 'conflict' });
    expect(harness.state()).toEqual(before);
  });

  it('continues a reported needs-decision review before physical settlement', async () => {
    const harness = await producerReviewHarness(SOURCE_REPORT_A);
    await harness.service.execute(report('review-attempt', { ...approvedReview, verdict: 'needs_decision' }), reviewer);
    const before = harness.state();
    const decisionId = before.decisions[0]!.id;

    await harness.service.execute({ type: 'decision.answer', input: {
      teamId: 'team', decisionId, answer: 'Continue', requestKey: 'continue-before-review-end',
    } }, ownerActor);
    expect(harness.state().decisions[0]?.status).toBe('answered');
    expect(harness.state().rounds).toHaveLength(2);
    expect(harness.state().attempts.find(item => item.id === 'review-attempt')?.turnEnded).toBe(false);
  });

  it('creates a repair from a missing-artifact report before physical settlement', async () => {
    const harness = await reservedCollaborationHarness();
    await harness.service.execute(report('attempt', { ...validImplementationResult, artifact: undefined }), worker);
    const before = harness.state();
    const decisionId = before.decisions[0]!.id;

    await harness.service.execute({ type: 'decision.answer', input: {
      teamId: 'team', decisionId, answer: 'Continue', requestKey: 'continue-before-source-end',
    } }, ownerActor);
    expect(harness.state().decisions[0]?.status).toBe('answered');
    expect(harness.state().tasks.filter(item => item.kind === 'repair')).toHaveLength(1);
    expect(harness.state().attempts.find(item => item.id === 'attempt')?.turnEnded).toBe(false);
  });

  it('rejects Continue when the target round is no longer the gate current round', async () => {
    const harness = await reservedCollaborationHarness();
    const seed = harness.state();
    harness.replaceState(seed);
    await harness.service.execute(report('attempt', { ...validImplementationResult, artifact: undefined }), worker);
    const state = harness.state();
    const decision = state.decisions[0]!;
    decision.continuationTarget = { kind: 'review_gate', gateId: 'gate-1', roundId: 'round-1' };
    const nextReview = task({
      id: 'review-2', kind: 'review', memberId: 'reviewer', gateId: 'gate-1', reviewRoundId: 'round-2',
      status: 'blocked', currentAttemptId: null, attemptIds: [], writeResource: null,
      waitReason: { code: 'review_input', message: 'Waiting for immutable artifact', relatedIds: ['round-2'] },
    });
    state.tasks.push(nextReview);
    state.rounds.push({
      ...structuredClone(state.rounds[0]!), id: 'round-2', number: 2, reviewTaskId: nextReview.id,
      repairTaskId: null, artifact: null, verdict: null, findings: [], nextRoundId: null,
    });
    state.gates[0]!.currentRoundId = 'round-2';
    harness.replaceState(state);
    const before = harness.state();

    await expect(harness.service.execute({ type: 'decision.answer', input: {
      teamId: 'team', decisionId: decision.id, answer: 'Continue', requestKey: 'stale-review-round',
    } }, ownerActor)).rejects.toMatchObject({ code: 'conflict' });
    expect(harness.state()).toEqual(before);
  });

  it('keeps unavailable-reviewer decisions open until a ready reviewer can receive one child review', async () => {
    const harness = await reservedCollaborationHarness();
    const seed = harness.state();
    const reviewerMember = seed.members.find(item => item.id === 'reviewer')!;
    reviewerMember.threadId = null;
    reviewerMember.status = 'missing';
    harness.replaceState(seed);
    await harness.service.execute(report('attempt', validImplementationResult), worker);
    const reported = harness.state();
    const decisionId = reported.decisions[0]!.id;
    await harness.settle('attempt');
    expect(harness.state().attempts.find(item => item.id === 'attempt')?.turnEnded).toBe(true);
    expect(harness.state().tasks.find(item => item.id === 'implementation')?.currentAttemptId).toBe('attempt');
    const continueWhileMissing = { type: 'decision.answer' as const, input: {
      teamId: 'team', decisionId, answer: 'Continue', requestKey: 'continue-reviewer-missing',
    } };
    const before = harness.state();

    await expect(harness.service.execute(continueWhileMissing, ownerActor)).rejects.toMatchObject({ code: 'invalid_state' });
    expect(harness.state()).toEqual(before);

    const recovered = harness.state();
    recovered.members.find(item => item.id === 'reviewer')!.status = 'ready';
    harness.replaceState(recovered);
    const continueAfterRecovery = { ...continueWhileMissing, input: { ...continueWhileMissing.input, requestKey: 'continue-reviewer-ready' } };
    await harness.service.execute(continueAfterRecovery, ownerActor);

    const state = harness.state();
    const origin = state.rounds.find(item => item.id === 'round-1')!;
    const child = state.rounds.find(item => item.id === state.gates[0]!.currentRoundId)!;
    const nextReview = state.tasks.find(item => item.id === child.reviewTaskId)!;
    expect(origin.nextRoundId).toBe(child.id);
    expect(child.repairTaskId).toBeNull();
    expect(child.artifact).toEqual(artifact);
    expect(state.gates[0]?.status).toBe('waiting');
    expect(nextReview).toMatchObject({ kind: 'review', status: 'pending', nextAttemptOrigin: 'decision', memberId: 'reviewer', inputArtifacts: [artifact] });
    expect(state.tasks.find(item => item.id === 'review-1')?.status).toBe('cancelled');
    expect(state.decisions.find(item => item.id === decisionId)).toMatchObject({
      status: 'answered', continuationTarget: { kind: 'review_gate', gateId: 'gate-1', roundId: 'round-1' },
    });
  });

  it('allows Stop while an unsettled reviewer reservation remains owned', async () => {
    const harness = await producerReviewHarness(SOURCE_REPORT_A);
    await harness.service.execute(report('review-attempt', { ...approvedReview, verdict: 'needs_decision' }), reviewer);
    const before = harness.state();
    const decisionId = before.decisions[0]!.id;
    const reviewTask = before.tasks.find(item => item.id === before.rounds[0]!.reviewTaskId)!;
    reviewTask.status = 'blocked';
    reviewTask.waitReason = { code: 'paused', message: 'Paused while reviewer turn is active', relatedIds: ['team'] };
    harness.replaceState(before);

    await harness.service.execute({ type: 'decision.answer', input: {
      teamId: 'team', decisionId, answer: 'Stop this review chain', requestKey: 'stop-during-review-turn',
    } }, ownerActor);

    const state = harness.state();
    expect(state.gates[0]?.status).toBe('abandoned');
    expect(state.rounds).toHaveLength(1);
    expect(state.tasks.find(item => item.id === reviewTask.id)).toMatchObject({ status: 'blocked', currentAttemptId: 'review-attempt' });
    expect(state.attempts.find(item => item.id === 'review-attempt')).toMatchObject({ status: 'succeeded', turnEnded: false });
    expect(state.decisions.find(item => item.id === decisionId)?.status).toBe('answered');
  });

  it('allows Stop when the reviewer is missing without creating a continuation', async () => {
    const harness = await reservedCollaborationHarness();
    const seed = harness.state();
    const reviewerMember = seed.members.find(item => item.id === 'reviewer')!;
    reviewerMember.threadId = null;
    reviewerMember.status = 'retired';
    harness.replaceState(seed);
    await harness.service.execute(report('attempt', validImplementationResult), worker);
    const decisionId = harness.state().decisions[0]!.id;

    await harness.service.execute({ type: 'decision.answer', input: {
      teamId: 'team', decisionId, answer: 'Stop this review chain', requestKey: 'stop-with-reviewer-retired',
    } }, ownerActor);

    const state = harness.state();
    expect(state.gates[0]?.status).toBe('abandoned');
    expect(state.rounds).toHaveLength(1);
    expect(state.tasks.find(item => item.id === 'review-1')?.status).toBe('cancelled');
    expect(state.tasks.filter(item => item.kind === 'repair')).toHaveLength(0);
    expect(state.tasks.filter(item => item.kind === 'review')).toHaveLength(1);
    expect(state.decisions.find(item => item.id === decisionId)?.status).toBe('answered');
  });

  it('does not continue a legacy gate decision that has no typed target', async () => {
    const harness = await reservedCollaborationHarness();
    await harness.service.execute(report('attempt', { ...validImplementationResult, artifact: undefined }), worker);
    const state = harness.state();
    const decision = state.decisions[0]!;
    delete decision.continuationTarget;
    harness.replaceState(state);

    await harness.service.execute({ type: 'decision.answer', input: {
      teamId: 'team', decisionId: decision.id, answer: 'Continue', requestKey: 'legacy-gate-decision',
    } }, ownerActor);

    const after = harness.state();
    expect(after.rounds).toHaveLength(1);
    expect(after.gates[0]).toMatchObject({ status: 'waiting_decision', currentRoundId: 'round-1' });
    expect(after.tasks.find(item => item.id === 'implementation')?.reviewRoundId).toBe('round-1');
    expect(after.decisions.find(item => item.id === decision.id)?.status).toBe('answered');
  });
});

describe('decision refusal', () => {
  it('abandons only the review gate without resuming the source task', async () => {
    const harness = await producerReviewHarness(SOURCE_REPORT_A);
    const baselineOutbox = harness.state().outbox;
    const needsDecision: TaskResult = { ...approvedReview, verdict: 'needs_decision' };
    await harness.service.execute(report('review-attempt', needsDecision), reviewer);
    const decisionId = harness.state().decisions[0]!.id;
    const sourceBefore = harness.state().tasks.find(item => item.id === 'implementation')!;
    const assignmentsBeforeStop = harness.state().outbox.filter(item => item.kind === 'assignment').map(item => item.id);

    const stopAnswer = '  sToP this review chain  ';
    await harness.service.execute({ type: 'decision.answer', input: {
      teamId: 'team', decisionId, answer: stopAnswer, requestKey: 'stop-review-chain',
    } }, ownerActor);

    const state = harness.state();
    expect(state.gates[0]?.status).toBe('abandoned');
    expect(state.decisions.find(item => item.id === decisionId)?.answer).toBe(stopAnswer);
    expect(state.tasks.find(item => item.id === 'gate-consumer')?.status).toBe('blocked');
    expect(state.tasks.find(item => item.id === 'independent')?.status).toBe('ready');
    expect(state.tasks.filter(item => item.kind === 'review')).toHaveLength(1);
    expect(state.tasks.find(item => item.id === 'implementation')?.currentAttemptId).toBe(sourceBefore.currentAttemptId);
    expect(state.outbox).toHaveLength(baselineOutbox.length + 2);
    expect(state.outbox.filter(item => item.kind === 'assignment').map(item => item.id)).toEqual(assignmentsBeforeStop);
    for (const prior of baselineOutbox) {
      const retained = state.outbox.find(item => item.id === prior.id);
      expect(retained).toMatchObject({ id: prior.id, teamId: prior.teamId, kind: prior.kind, recipientId: prior.recipientId, attemptId: prior.attemptId, eventId: prior.eventId, operationKey: prior.operationKey, text: prior.text, createdAt: prior.createdAt });
      expect(retained?.taskId).toBe(prior.taskId);
    }
  });
});

describe('message.send', () => {
  it('creates a linked no-report task and canonical outbox for a free member exactly once', async () => {
    const harness = collaborationHarness(messageScenario());
    const command = { type: 'message.send' as const, input: { teamId: 'team', to: 'diagnostician', text: 'Please inspect the independent branch', requestKey: 'message-free' } };

    const first = await harness.service.execute(command, worker) as { messageId: string; taskId: string };
    await harness.service.execute(command, worker);
    await expect(harness.service.execute({ ...command, input: { ...command.input, text: 'Conflicting retry payload' } }, worker))
      .rejects.toMatchObject({ code: 'conflict' });
    const state = harness.state();
    const message = state.messages.find(item => item.id === first.messageId)!;
    const messageTask = state.tasks.find(item => item.id === first.taskId)!;
    const outbox = state.outbox.find(item => item.id === message.outboxId)!;

    expect(message).toMatchObject({ from: 'fox', to: 'diagnostician', text: command.input.text });
    expect(messageTask).toMatchObject({ kind: 'message', memberId: 'diagnostician', status: 'pending', currentAttemptId: null, writeResource: null });
    expect(messageTask.attemptIds).toEqual([]);
    expect((outbox as unknown as { taskId: string | null }).taskId).toBe(messageTask.id);
    expect(outbox).toMatchObject({ kind: 'message', recipientId: 'diagnostician', attemptId: null, eventId: state.events[0]?.id, status: 'pending' });
    expect(state.messages).toHaveLength(1);
    expect(state.tasks.filter(item => item.kind === 'message')).toHaveLength(1);
    expect(state.events).toHaveLength(1);
    expect(state.outbox).toHaveLength(1);
  });

  it('routes owner and captain messages through the same member-task boundary', async () => {
    for (const sender of [ownerActor, captainActor]) {
      const harness = collaborationHarness(messageScenario());
      await harness.service.execute({ type: 'message.send', input: {
        teamId: 'team', to: 'diagnostician', text: 'Check the independent branch', requestKey: 'captain-to-member',
      } }, sender);
      const state = harness.state();
      expect(state.messages[0]).toMatchObject({ from: 'captain', to: 'diagnostician', text: 'Check the independent branch' });
      expect(state.tasks.filter(item => item.kind === 'message')).toHaveLength(1);
      expect(state.outbox[0]).toMatchObject({ kind: 'message', recipientId: 'diagnostician', threadId: 'diagnostician-thread' });
    }
  });

  it('rejects a captain actor outside the team origin thread', async () => {
    const harness = collaborationHarness(messageScenario());
    const before = harness.state();
    const command = { type: 'message.send' as const, input: { teamId: 'team', to: 'captain', text: 'Unauthorized', requestKey: 'bad-captain' } };
    await expect(harness.service.execute(command, { ...captainActor, threadId: 'foreign-thread' }))
      .rejects.toMatchObject({ code: 'forbidden' });
    expect(harness.state()).toEqual(before);
  });

  it('queues a first message for a ready member before the permanent thread exists', async () => {
    const seed = messageScenario();
    const recipient = seed.members.find(item => item.id === 'diagnostician')!;
    recipient.threadId = null;
    const harness = collaborationHarness(seed);
    const sent = await harness.service.execute({ type: 'message.send', input: {
      teamId: 'team', to: recipient.id, text: 'Start with this independent check', requestKey: 'message-first-thread',
    } }, worker) as { messageId: string; taskId: string };

    const state = harness.state();
    const task = state.tasks.find(item => item.id === sent.taskId)!;
    const outbox = state.outbox.find(item => item.id === state.messages.find(item => item.id === sent.messageId)?.outboxId)!;
    expect(task).toMatchObject({ kind: 'message', memberId: recipient.id, status: 'pending', currentAttemptId: null });
    expect(outbox).toMatchObject({ kind: 'message', recipientId: recipient.id, taskId: task.id, attemptId: null, threadId: null });
    expect(state.decisions).toEqual([]);
  });

  it('queues a busy member message without touching its active attempt or resource lock', async () => {
    const harness = collaborationHarness(messageScenario('busy'));
    const before = harness.state();
    const command = { type: 'message.send' as const, input: { teamId: 'team', to: 'diagnostician', text: 'Wait until your current turn ends', requestKey: 'message-busy' } };

    const sent = await harness.service.execute(command, worker) as { taskId: string };
    const state = harness.state();
    const active = state.attempts.find(item => item.id === 'diagnostician-attempt')!;
    expect(active).toEqual(before.attempts.find(item => item.id === 'diagnostician-attempt'));
    expect(state.locks).toEqual(before.locks);
    expect(state.members.find(item => item.id === 'diagnostician')?.status).toBe('busy');
    expect(state.tasks.find(item => item.id === 'diagnostician-work')?.currentAttemptId).toBe('diagnostician-attempt');
    expect(state.tasks.find(item => item.id === sent.taskId)).toMatchObject({ kind: 'message', status: 'pending', currentAttemptId: null });
    expect(state.outbox).toHaveLength(1);
  });

  it('routes captain messages to the origin thread without creating a worker task', async () => {
    const harness = collaborationHarness(messageScenario());
    const command = { type: 'message.send' as const, input: { teamId: 'team', to: 'captain', text: 'Need a decision on the plan', requestKey: 'message-captain' } };

    await harness.service.execute(command, worker);

    const state = harness.state();
    expect(state.messages).toEqual([expect.objectContaining({ from: 'fox', to: 'captain', text: command.input.text })]);
    expect(state.tasks.filter(item => item.kind === 'message')).toHaveLength(0);
    expect(state.outbox[0]).toMatchObject({
      kind: 'message', recipientId: 'captain', taskId: null, attemptId: null,
      eventId: state.events[0]?.id, threadId: 'captain-thread', status: 'pending',
    });
  });

  it('rejects recipients outside the current team without side effects', async () => {
    const harness = collaborationHarness(messageScenario());
    const before = harness.state();
    const command = { type: 'message.send' as const, input: { teamId: 'team', to: 'other-team-member', text: 'No external route', requestKey: 'message-invalid' } };

    await expect(harness.service.execute(command, worker)).rejects.toMatchObject({ code: 'not_found' });
    expect(harness.state()).toEqual(before);
  });

  it('keeps message turns out of structured attempt reports', async () => {
    const harness = collaborationHarness(messageScenario());
    const sent = await harness.service.execute({ type: 'message.send', input: {
      teamId: 'team', to: 'diagnostician', text: 'Please inspect', requestKey: 'message-no-report',
    } }, worker) as { taskId: string };
    const state = harness.state();
    const messageTask = state.tasks.find(item => item.id === sent.taskId)!;
    const diagnostician = state.members.find(item => item.id === 'diagnostician')!;
    messageTask.status = 'running';
    messageTask.currentAttemptId = 'message-attempt';
    messageTask.attemptIds.push('message-attempt');
    diagnostician.status = 'busy';
    state.attempts.push(attempt({
      id: 'message-attempt', taskId: messageTask.id, memberId: diagnostician.id, threadId: diagnostician.threadId,
      snapshot: { task: structuredClone(messageTask), member: structuredClone(diagnostician), text: 'message turn', planVersion: 1 },
    }));
    harness.replaceState(state);
    const before = harness.state();

    await expect(harness.service.execute(report('message-attempt', validImplementationResult), { ...worker, userId: 'diagnostician-agent', threadId: 'diagnostician-thread' }))
      .rejects.toMatchObject({ code: 'invalid_state' });
    expect(harness.state()).toEqual(before);
  });
});
