import { describe, expect, it } from 'vitest';
import { createRuntime } from '../../../src/runtime/index.js';
import { activeState, FakeHost, makeServices, runningState } from './fakes.js';
import { NOW, actor, attempt, task } from '../../fixtures/state.js';

import { producerReviewHarness } from '../../fixtures/producer-review.js';

const result = { outcome: 'succeeded' as const, summary: 'Implemented the change', evidence: ['commit'], checks: [{ command: 'pnpm test', status: 'passed' as const }] };

describe('runtime turn lifecycle', () => {
  it('U03.01/U03.03 retains the slot until the exact reported turn ends and reuses the thread', async () => {
    const state = activeState();
    state.members[0].threadId = 'fox-thread';
    state.tasks.push(task({ id: 'follow-up', status: 'pending', createdAt: NOW + 20 }));
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 0 });
    const runtime = createRuntime(services, host);

    await runtime.start();
    const first = repository.read().attempts[0];
    expect(first.origin).toBe('automatic');
    repository.transaction((current) => {
      current.attempts[0].result = result;
      current.tasks[0].result = result;
      current.tasks[0].status = 'succeeded';
    });
    expect(repository.read().members[0].status).toBe('busy');
    expect(repository.read().locks).toHaveLength(1);

    host.emit({ type: 'ended', threadId: first.threadId!, requestId: 'other-request', turnId: 'other-turn', outcome: 'completed' });
    await runtime.tick();
    expect(repository.read().members[0].status).toBe('busy');
    expect(repository.read().locks).toHaveLength(1);

    host.threads.set(first.threadId!, { id: first.threadId!, projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 3 });
    host.emit({ type: 'ended', threadId: first.threadId!, requestId: first.requestId!, turnId: first.turnId, outcome: 'completed' });
    await runtime.tick();
    const saved = repository.read();
    expect(saved.tasks[0].status).toBe('succeeded');
    expect(saved.attempts).toHaveLength(2);
    expect(saved.attempts[1].taskId).toBe('follow-up');
    expect(saved.members[0].status).toBe('busy');
    expect(saved.locks).toHaveLength(1);
    expect(saved.attempts[1].threadId).toBe(first.threadId);
    expect(saved.attempts[1].snapshot.text).not.toBe(first.snapshot.text);
    runtime.dispose();
  });

  it('U02.06 accepts an active result while paused and dispatches waiting work after resume', async () => {
    const state = activeState();
    state.members[0].threadId = 'fox-thread';
    state.tasks.push(task({ id: 'follow-up', status: 'pending', createdAt: NOW + 20 }));
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 0 });
    const runtime = createRuntime(services, host);

    await runtime.start();
    const attempt = repository.read().attempts[0];
    repository.transaction((current) => {
      current.teams[0].status = 'paused';
      current.attempts[0].result = result;
      current.tasks[0].result = result;
      current.tasks[0].status = 'succeeded';
    });
    host.threads.set(attempt.threadId!, { id: attempt.threadId!, projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 3 });
    host.emit({ type: 'ended', threadId: attempt.threadId!, requestId: attempt.requestId!, turnId: attempt.turnId, outcome: 'completed' });
    await runtime.tick();

    expect(repository.read().tasks[0].status).toBe('succeeded');
    expect(repository.read().attempts).toHaveLength(1);
    expect(repository.read().tasks.find((item) => item.id === 'follow-up')?.waitReason?.code).toBe('paused');

    repository.transaction((current) => { current.teams[0].status = 'active'; });
    await runtime.tick();

    expect(repository.read().attempts).toHaveLength(2);
    expect(host.deliveries).toHaveLength(2);
    runtime.dispose();
  });

  it('U03.05 ignores unrelated ends and records missing_result only for a matching completion', async () => {
    const state = activeState();
    state.members[0].threadId = 'fox-thread';
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 0 });
    const runtime = createRuntime(services, host);

    await runtime.start();
    const attempt = repository.read().attempts[0];
    host.emit({ type: 'ended', threadId: attempt.threadId!, requestId: attempt.requestId!, turnId: 'wrong-turn', outcome: 'completed' });
    await runtime.tick();
    expect(repository.read().tasks[0].status).toBe('running');

    host.emit({ type: 'ended', threadId: attempt.threadId!, requestId: attempt.requestId!, turnId: attempt.turnId, outcome: 'completed' });
    await runtime.tick();
    const saved = repository.read();
    expect(saved.attempts[0].error).toBe('missing_result');
    expect(saved.tasks[0].result?.summary).toContain('missing_result');
    expect(saved.locks).toHaveLength(0);
    runtime.dispose();
  });

  it.each(['missing', 'archived'] as const)('U03.09 blocks a %s member thread until explicit replacement', async (status) => {
    const state = activeState();
    state.members[0].threadId = 'orphan-thread';
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('orphan-thread', { id: 'orphan-thread', projectId: 'project', environmentId: 'environment', status, cursor: 1 });
    const runtime = createRuntime(services, host);

    await runtime.tick();

    expect(host.deliveries).toHaveLength(0);
    expect(repository.read().members[0].status).toBe('missing');
    expect(repository.read().tasks[0].waitReason?.code).toBe('thread_missing');
    runtime.dispose();
  });

  it('cancels tasks that were not dispatched when the team stops', async () => {
    const state = activeState();
    state.teams[0].status = 'stopping';
    state.tasks[0].status = 'ready';
    const { services, repository } = makeServices(state);
    const runtime = createRuntime(services, new FakeHost());

    await runtime.tick();

    expect(repository.read().tasks[0].status).toBe('cancelled');
    expect(repository.read().teams[0].status).toBe('stopped');
    expect(repository.read().events.map((event) => event.type)).toContain('team.stopped');
    runtime.dispose();
  });

  it.each([
    { resultOutcome: 'blocked' as const, initialStatus: 'running' as const, expectedStatus: 'blocked' as const },
    { resultOutcome: 'blocked' as const, initialStatus: 'waiting_decision' as const, expectedStatus: 'waiting_decision' as const },
    { resultOutcome: 'failed' as const, initialStatus: 'running' as const, expectedStatus: 'failed' as const },
  ])('applies typed $resultOutcome reports to $initialStatus tasks', async ({ resultOutcome, initialStatus, expectedStatus }) => {
    const state = runningState();
    const report = { outcome: resultOutcome, summary: 'Typed report', evidence: [], checks: [] };
    state.tasks[0].status = initialStatus; state.tasks[0].result = report; state.attempts[0].result = report;
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'busy', cursor: 1 });
    const runtime = createRuntime(services, host);

    await runtime.start();
    host.emit({ type: 'ended', threadId: 'fox-thread', requestId: 'request', turnId: 'turn', outcome: 'completed' });
    await runtime.tick();

    expect(repository.read().tasks[0].status).toBe(expectedStatus);
    expect(repository.read().tasks[0].result?.outcome).toBe(resultOutcome);
    expect(repository.read().attempts[0].status).toBe('failed');
    runtime.dispose();
  });

  it.each([
    { outcome: 'failed' as const, expectedStatus: 'failed', error: 'Worker exited unexpectedly.', summary: 'Worker exited unexpectedly.' },
    { outcome: 'cancelled' as const, expectedStatus: 'cancelled', error: null, summary: 'BB worker turn failed.' },
  ])('records a $outcome work-turn ending without a typed report', async ({ outcome, expectedStatus, error, summary }) => {
    const state = runningState();
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'busy', cursor: 1 });
    const runtime = createRuntime(services, host);

    await runtime.start();
    host.emit({ type: 'ended', threadId: 'fox-thread', requestId: 'request', turnId: 'turn', outcome, ...(error ? { error } : {}) });
    await runtime.tick();

    expect(repository.read().tasks[0].status).toBe(expectedStatus);
    expect(repository.read().tasks[0].result?.summary).toBe(summary);
    expect(repository.read().attempts[0].status).toBe(expectedStatus);
    expect(repository.read().attempts[0].error).toBe(error ?? 'cancelled');
    expect(repository.read().locks).toHaveLength(0);
    runtime.dispose();
  });

  it('creates one automatic retry only after an exact failed turn and resource release', async () => {
    const state = runningState();
    state.teams[0].limits.automaticAttempts = 2;
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'busy', cursor: 1 });
    const runtime = createRuntime(services, host);

    await runtime.start();
    const previous = repository.read().attempts[0];
    repository.transaction((current) => { current.teams[0].status = 'paused'; });
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 2 });
    host.emit({ type: 'ended', threadId: 'fox-thread', requestId: 'request', turnId: 'turn', outcome: 'failed', error: 'provider_error' });
    await runtime.tick();

    const waiting = repository.read();
    expect(waiting.attempts).toHaveLength(1);
    expect(waiting.attempts[0].turnEnded).toBe(true);
    expect(waiting.tasks[0].nextAttemptOrigin).toBe('automatic');
    expect(waiting.tasks[0].waitReason?.code).toBe('paused');
    expect(waiting.members[0].status).toBe('ready');
    expect(waiting.locks).toHaveLength(0);
    expect(host.deliveries).toHaveLength(0);

    repository.transaction((current) => { current.teams[0].status = 'active'; });
    await runtime.tick();

    const retried = repository.read();
    const next = retried.attempts[1];
    expect(retried.attempts).toHaveLength(2);
    expect(next.id).not.toBe(previous.id);
    expect(next.number).toBe(2);
    expect(next.origin).toBe('automatic');
    expect(next.turnEnded).toBe(false);
    expect(next.snapshot.text).not.toBe(previous.snapshot.text);
    expect(next.snapshot.task.nextAttemptOrigin).toBeUndefined();
    expect(retried.tasks[0].nextAttemptOrigin).toBeUndefined();
    expect(retried.tasks[0].result).toBeNull();
    expect(retried.tasks[0].currentAttemptId).toBe(next.id);
    const nextOutbox = retried.outbox.find((row) => row.attemptId === next.id);
    const failedEvent = retried.events.find((event) => event.type === 'attempt.ended' && event.subjectId === retried.tasks[0].id)!;
    const failureNotice = retried.outbox.find((row) => row.kind === 'notification' && row.eventId === failedEvent.id);
    expect(retried.outbox.filter((row) => row.kind === 'assignment')).toHaveLength(2);
    expect(nextOutbox?.attemptId).toBe(next.id);
    expect(failureNotice).toMatchObject({ attemptId: previous.id, eventId: failedEvent.id });
    expect(retried.locks).toEqual([{ resource: '/project/fox', attemptId: next.id, teamId: 'team' }]);
    expect(host.deliveries).toHaveLength(1);
    runtime.dispose();
  });

  it('stops automatic retries at the configured attempt count', async () => {
    const state = runningState();
    state.teams[0].limits.automaticAttempts = 2;
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'busy', cursor: 1 });
    const runtime = createRuntime(services, host);

    await runtime.start();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 2 });
    host.emit({ type: 'ended', threadId: 'fox-thread', requestId: 'request', turnId: 'turn', outcome: 'failed', error: 'first provider failure' });
    await runtime.tick();

    const retry = repository.read().attempts[1];
    expect(retry.origin).toBe('automatic');
    host.threads.set(retry.threadId!, { id: retry.threadId!, projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 3 });
    host.emit({ type: 'ended', threadId: retry.threadId!, requestId: retry.requestId!, turnId: retry.turnId!, outcome: 'failed', error: 'second provider failure' });
    await runtime.tick();

    const exhausted = repository.read();
    expect(exhausted.attempts).toHaveLength(2);
    expect(exhausted.tasks[0].status).toBe('failed');
    expect(exhausted.tasks[0].nextAttemptOrigin).toBeUndefined();
    expect(exhausted.tasks[0].waitReason?.code).toBe('team_limit');
    expect(host.deliveries).toHaveLength(1);
    runtime.dispose();
  });

  it('counts legacy attempts without origin against the automatic retry budget', async () => {
    const state = activeState();
    state.tasks[0] = task({ status: 'pending', currentAttemptId: 'legacy', attemptIds: ['legacy'] });
    const legacy = attempt({ id: 'legacy', status: 'failed', turnEnded: true, finishedAt: NOW });
    delete legacy.origin;
    state.attempts = [legacy];
    state.outbox = [];
    state.locks = [];
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 2 });
    const runtime = createRuntime(services, host);

    await runtime.tick();

    expect(repository.read().attempts).toHaveLength(1);
    expect(repository.read().tasks[0].waitReason?.code).toBe('team_limit');
    expect(host.deliveries).toHaveLength(0);
    runtime.dispose();
  });

  it('consumes manual retry intent and lets it bypass the automatic-attempt budget', async () => {
    const state = activeState();
    state.tasks[0] = task({ status: 'pending', currentAttemptId: 'previous', attemptIds: ['previous'], nextAttemptOrigin: 'manual' });
    state.attempts = [attempt({ id: 'previous', origin: 'automatic', status: 'failed', turnEnded: true, finishedAt: NOW })];
    state.outbox = [];
    state.locks = [];
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 2 });
    const runtime = createRuntime(services, host);

    await runtime.tick();

    const saved = repository.read();
    expect(saved.attempts).toHaveLength(2);
    expect(saved.attempts[1].origin).toBe('manual');
    expect(saved.tasks[0].nextAttemptOrigin).toBeUndefined();
    expect(saved.attempts[1].snapshot.task.nextAttemptOrigin).toBeUndefined();
    expect(host.deliveries).toHaveLength(1);
    runtime.dispose();
  });

  it('records decision origin on the linked repair successor without charging the automatic budget', async () => {
    const h = await producerReviewHarness({ outcome: 'succeeded', summary: 'Actual missing-output parent', evidence: [], checks: [] }, false, { automaticAttempts: 1, repairRounds: 1 });
    const { services, repository, host } = h;
    const requested = repository.readWithProofs();
    expect(requested.state.attempts).toHaveLength(1);
    expect(host.deliveries).toHaveLength(1);
    expect(requested.state.attempts[0]).toMatchObject({ taskId: 'implementation', turnEnded: true });
    const originalReceipt = requested.proofs.get('report-acceptance', h.sourceId);
    expect(originalReceipt).not.toBeNull();
    const decision = requested.state.decisions.find(item => item.status === 'open')!;
    await h.collaboration.execute({ type: 'decision.answer', input: { teamId: 'team', decisionId: decision.id, answer: 'Continue', requestKey: 'actual-lifecycle-recovery-owner' } }, actor);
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
    } finally { runtime.dispose(); }
  });
  it('waits for the previous attempt lock before reserving an automatic retry', async () => {
    const state = activeState();
    state.teams[0].limits.automaticAttempts = 2;
    state.tasks[0] = task({ status: 'failed', currentAttemptId: 'previous', attemptIds: ['previous'], nextAttemptOrigin: 'automatic' });
    state.attempts = [attempt({ id: 'previous', origin: 'automatic', status: 'failed', turnEnded: true, finishedAt: NOW })];
    state.outbox = [];
    state.locks = [{ resource: '/project/fox', attemptId: 'previous', teamId: 'team' }];
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 2 });
    const runtime = createRuntime(services, host);

    await runtime.tick();

    expect(repository.read().attempts).toHaveLength(1);
    expect(repository.read().tasks[0].waitReason?.code).toBe('resource_busy');
    expect(repository.read().locks).toEqual([{ resource: '/project/fox', attemptId: 'previous', teamId: 'team' }]);
    expect(host.deliveries).toHaveLength(0);
    runtime.dispose();
  });

  it.each(['completed', 'cancelled'] as const)('does not auto-retry a correlated %s turn even when budget remains', async (outcome) => {
    const state = runningState();
    state.teams[0].limits.automaticAttempts = 2;
    state.tasks[0].nextAttemptOrigin = 'automatic';
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'busy', cursor: 1 });
    const runtime = createRuntime(services, host);

    await runtime.start();
    host.emit({ type: 'ended', threadId: 'fox-thread', requestId: 'request', turnId: 'turn', outcome });
    await runtime.tick();

    expect(repository.read().attempts).toHaveLength(1);
    expect(repository.read().tasks[0].nextAttemptOrigin).toBeUndefined();
    expect(host.deliveries).toHaveLength(0);
    runtime.dispose();
  });

  it('does not auto-retry an exact failed turn after a typed result was recorded', async () => {
    const state = runningState();
    state.teams[0].limits.automaticAttempts = 2;
    const report = { outcome: 'failed' as const, summary: 'Typed failure', evidence: [], checks: [] };
    state.tasks[0].nextAttemptOrigin = 'manual';
    state.tasks[0].result = report;
    state.attempts[0].result = report;
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'busy', cursor: 1 });
    const runtime = createRuntime(services, host);

    await runtime.start();
    host.emit({ type: 'ended', threadId: 'fox-thread', requestId: 'request', turnId: 'turn', outcome: 'failed', error: 'provider_error' });
    await runtime.tick();

    expect(repository.read().attempts).toHaveLength(1);
    expect(repository.read().tasks[0].nextAttemptOrigin).toBeUndefined();
    expect(host.deliveries).toHaveLength(0);
    runtime.dispose();
  });

  it('clears stale retry intent while preserving an exact waiting-decision task', async () => {
    const state = runningState();
    state.teams[0].limits.automaticAttempts = 2;
    state.tasks[0].status = 'waiting_decision';
    state.tasks[0].nextAttemptOrigin = 'automatic';
    state.tasks[0].result = { outcome: 'blocked', summary: 'Waiting for an owner decision.', evidence: [], checks: [] };
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'busy', cursor: 1 });
    const runtime = createRuntime(services, host);

    await runtime.start();
    host.emit({ type: 'ended', threadId: 'fox-thread', requestId: 'request', turnId: 'turn', outcome: 'completed' });
    await runtime.tick();

    expect(repository.read().tasks[0].status).toBe('waiting_decision');
    expect(repository.read().tasks[0].nextAttemptOrigin).toBeUndefined();
    expect(repository.read().attempts).toHaveLength(1);
    expect(host.deliveries).toHaveLength(0);
    runtime.dispose();
  });

  it('does not auto-retry a failed turn after the team starts stopping', async () => {
    const state = runningState();
    state.teams[0].limits.automaticAttempts = 2;
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'busy', cursor: 1 });
    const runtime = createRuntime(services, host);

    await runtime.start();
    repository.transaction((current) => { current.teams[0].status = 'stopping'; });
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 2 });
    host.emit({ type: 'ended', threadId: 'fox-thread', requestId: 'request', turnId: 'turn', outcome: 'failed', error: 'provider_error' });
    await runtime.tick();

    expect(repository.read().tasks[0].nextAttemptOrigin).toBeUndefined();
    expect(repository.read().attempts).toHaveLength(1);
    expect(repository.read().teams[0].status).toBe('stopped');
    expect(host.deliveries).toHaveLength(0);
    runtime.dispose();
  });

  it('excludes manual and decision attempts from the automatic-attempt count', async () => {
    const state = activeState();
    state.teams[0].limits.automaticAttempts = 2;
    state.tasks[0] = task({ status: 'failed', currentAttemptId: 'decision-attempt', attemptIds: ['auto-attempt', 'manual-attempt', 'decision-attempt'], nextAttemptOrigin: 'automatic' });
    state.attempts = [
      attempt({ id: 'auto-attempt', origin: 'automatic', status: 'failed', turnEnded: true, finishedAt: NOW }),
      attempt({ id: 'manual-attempt', origin: 'manual', status: 'failed', turnEnded: true, finishedAt: NOW }),
      attempt({ id: 'decision-attempt', origin: 'decision', status: 'failed', turnEnded: true, finishedAt: NOW }),
    ];
    state.outbox = [];
    state.locks = [];
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 2 });
    const runtime = createRuntime(services, host);

    await runtime.tick();

    const saved = repository.read();
    expect(saved.attempts).toHaveLength(4);
    expect(saved.attempts[3].origin).toBe('automatic');
    expect(saved.attempts[3].number).toBe(4);
    expect(host.deliveries).toHaveLength(1);
    runtime.dispose();
  });

  it('keeps resources held while exact cancellation is only requested', async () => {
    const state = runningState();
    state.teams[0].status = 'stopping'; state.tasks[0].status = 'ready';
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.cancelResult = 'requested';
    const runtime = createRuntime(services, host);

    await runtime.tick();

    expect(host.cancellations).toEqual(['attempt']);
    expect(repository.read().attempts[0].status).toBe('running');
    expect(repository.read().attempts[0].error).toBe('cancel_requested');
    expect(repository.read().teams[0].status).toBe('stopping');
    expect(repository.read().locks).toHaveLength(1);
    expect(repository.read().tasks[0].status).not.toBe('cancelled');
    runtime.dispose();
  });

  it('releases the exact attempt only after cancellation is confirmed', async () => {
    const state = runningState();
    state.teams[0].status = 'stopping'; state.tasks[0].status = 'ready';
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.cancelResult = 'confirmed';
    const runtime = createRuntime(services, host);

    await runtime.tick();

    expect(repository.read().attempts[0].status).toBe('cancelled');
    expect(repository.read().tasks[0].status).toBe('cancelled');
    expect(repository.read().teams[0].status).toBe('stopped');
    expect(repository.read().locks).toHaveLength(0);
    runtime.dispose();
  });

  it.each([
    { outcome: 'completed' as const, taskStatus: 'succeeded', attemptStatus: 'succeeded', summary: 'Standalone message turn completed.' },
    { outcome: 'failed' as const, taskStatus: 'failed', attemptStatus: 'failed', summary: 'Member message turn failed.' },
    { outcome: 'cancelled' as const, taskStatus: 'cancelled', attemptStatus: 'cancelled', summary: 'Member message turn cancelled.' },
  ])('finishes a message attempt on the exact correlated $outcome turn end', async ({ outcome, taskStatus, attemptStatus, summary }) => {
    const state = runningState();
    state.tasks[0].kind = 'message'; state.tasks[0].writeResource = null;
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'busy', cursor: 1 });
    const runtime = createRuntime(services, host);

    await runtime.start();
    host.emit({ type: 'ended', threadId: 'fox-thread', requestId: 'request', turnId: 'turn', outcome });
    await runtime.tick();

    const saved = repository.read();
    expect(saved.attempts[0].status).toBe(attemptStatus);
    expect(saved.tasks[0].status).toBe(taskStatus);
    expect(saved.tasks[0].result?.summary ?? null).toBe(summary);
    expect(saved.locks).toHaveLength(0);
    runtime.dispose();
  });
});
