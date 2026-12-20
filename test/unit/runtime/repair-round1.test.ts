import { describe, expect, it } from 'vitest';
import { notificationOperationKey } from '../../../src/contracts/notifications.js';
import { createRuntime } from '../../../src/runtime/index.js';
import { createDomainService } from '../../../src/domain/index.js';
import type { Reconciliation } from '../../../src/contracts/ports.js';
import { actor, attempt, member, outbox, task } from '../../fixtures/state.js';
import { activeState, FakeHost, makeServices, runningState } from './fakes.js';

async function cancelDuringFailedDeliveryReconcile(result: (row: ReturnType<typeof outbox>) => Reconciliation, observeStarted = false) {
  const state = activeState();
  state.members[0].threadId = observeStarted ? 'fox-thread' : null;
  const { services, repository } = makeServices(state);
  const host = new FakeHost();
  if (observeStarted) host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 9 });
  host.nextFailure = new Error('SDK delivery response was lost');
  let enterReconcile!: () => void;
  const entered = new Promise<void>((resolve) => { enterReconcile = resolve; });
  let resolveReconcile!: (value: Reconciliation) => void;
  const delayed = new Promise<Reconciliation>((resolve) => { resolveReconcile = resolve; });
  host.beforeReconcile = () => { enterReconcile(); return delayed; };
  const runtime = createRuntime(services, host);
  const starting = runtime.start();
  await entered;

  const team = repository.read().teams[0];
  await createDomainService(services).execute({ type: 'task.cancel', input: { requestKey: 'cancel-during-reconcile', teamId: team.id, expectedPlanVersion: team.planVersion, taskId: 'implementation' } }, actor);
  const cancelled = repository.read();
  if (observeStarted) {
    const attempt = repository.read().attempts[0];
    host.emit({ type: 'started', threadId: 'fox-thread', requestId: 'request-1', turnId: 'turn-1', operationKey: attempt.operationKey });
  }
  resolveReconcile(result(repository.read().outbox[0]));
  await starting;
  await runtime.tick();
  const saved = repository.read();
  runtime.dispose();
  return { cancelled, saved, host };
}

describe('W2 round-one lifecycle repairs', () => {
  it('R01/R02 keeps fresh-spawn thread identity distinct from worker request proof after notification', async () => {
    const state = activeState();
    state.members[0].threadId = null;
    state.members[0].status = 'ready';
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('captain-thread', { id: 'captain-thread', projectId: 'project', environmentId: null, status: 'idle', cursor: 0 });
    const runtime = createRuntime(services, host);

    await runtime.tick();
    const first = repository.read().attempts[0];
    expect(first.threadId).toBe('new-thread-1');
    expect(first.snapshot.member.threadId).toBeNull();

    repository.transaction((saved) => {
      saved.outbox.push(outbox({
        id: 'notification-1', kind: 'notification', recipientId: 'captain', attemptId: first.id, taskId: null,
        eventId: 'worker-result', operationKey: 'notification:worker-result', text: 'Task finished.', status: 'pending',
        threadId: 'captain-thread', leaseToken: null,
      }));
    });
    await runtime.tick();

    const saved = repository.read();
    expect(saved.outbox[0].status).toBe('delivery_unknown');
    expect(saved.outbox[1].status).toBe('delivered');
    expect(host.deliveries[1].member).toBeNull();
    expect(saved.attempts[0]).toMatchObject({ threadId: 'new-thread-1', requestId: null, turnId: null, status: 'delivery_unknown' });
    expect(saved.tasks[0]).toMatchObject({ status: 'dispatching', waitReason: { code: 'awaiting_start' } });
    expect(saved.attempts[0].snapshot.member.threadId).toBeNull();
    expect(saved.members[0].threadId).toBe('new-thread-1');
    expect(saved.locks).toHaveLength(1);
    runtime.dispose();
  });

  it('R04 dispatches an explicitly replaced ready member with null thread despite preserved session history', async () => {
    const state = activeState();
    state.members[0].threadId = null;
    state.members[0].status = 'ready';
    state.members[0].sessionHistory = [{ threadId: 'old-thread', role: 'implementer', model: 'old-model', replacedAt: 1 }];
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    const runtime = createRuntime(services, host);

    await runtime.tick();

    expect(host.deliveries).toHaveLength(1);
    expect(repository.read().members[0].threadId).toBe('new-thread-1');
    expect(repository.read().members[0].sessionHistory).toEqual(state.members[0].sessionHistory);
    runtime.dispose();
  });

  it('R09 does not redeliver a proven-absent assignment while the team is paused', async () => {
    const state = runningState();
    state.teams[0].status = 'paused';
    state.tasks[0].status = 'dispatching';
    state.attempts[0].status = 'sending';
    state.attempts[0].leaseToken = 'lease-1';
    state.outbox[0].status = 'sending';
    state.outbox[0].leaseToken = 'lease-1';
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.reconciliations.set(state.outbox[0].operationKey, { status: 'absent', proof: { kind: 'never_dispatched', source: 'host_verified_absence', outboxId: state.outbox[0].id, operationKey: state.outbox[0].operationKey } });
    const runtime = createRuntime(services, host);

    await runtime.tick();

    const saved = repository.read();
    expect(host.deliveries).toHaveLength(0);
    expect(saved.outbox[0].status).toBe('pending');
    expect(saved.attempts[0].status).toBe('reserved');
    expect(saved.tasks[0].status).toBe('dispatching');
    expect(saved.locks).toHaveLength(1);
    runtime.dispose();
  });

  it('R10 preserves cancellation across late started and ended events while exact end releases resources', async () => {
    const state = runningState();
    state.tasks[0].status = 'cancelled';
    state.tasks[0].waitReason = { code: 'stopped', message: 'Cancellation was requested.', relatedIds: ['attempt'] };
    const cancellationReason = structuredClone(state.tasks[0].waitReason);
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.cancelResult = 'unsupported';
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'busy', cursor: 9 });
    const runtime = createRuntime(services, host);

    await runtime.start();
    host.emit({ type: 'started', threadId: 'fox-thread', requestId: 'request', turnId: 'turn' });
    await runtime.tick();
    expect(repository.read().tasks[0].status).toBe('cancelled');
    expect(repository.read().tasks[0].waitReason).toEqual(cancellationReason);

    host.emit({ type: 'ended', threadId: 'fox-thread', requestId: 'request', turnId: 'turn', outcome: 'completed' });
    await runtime.tick();

    const saved = repository.read();
    expect(saved.tasks[0].status).toBe('cancelled');
    expect(saved.tasks[0].waitReason).toEqual(cancellationReason);
    expect(saved.attempts[0].status).toBe('cancelled');
    expect(saved.attempts[0].turnEnded).toBe(true);
    expect(saved.locks).toHaveLength(0);
    expect(saved.members[0].status).toBe('ready');
    expect(saved.tasks[0].nextAttemptOrigin).toBeUndefined();
    runtime.dispose();
  });

  it('R11 makes terminal task reconciliation read-only instead of reopening the prior attempt', async () => {
    const state = runningState();
    const result = { outcome: 'succeeded' as const, summary: 'accepted report', evidence: [], checks: [] };
    state.tasks[0].status = 'succeeded';
    state.tasks[0].result = structuredClone(result);
    state.attempts[0].status = 'succeeded';
    state.attempts[0].turnEnded = true;
    state.attempts[0].result = structuredClone(result);
    state.attempts[0].finishedAt = 2;
    state.members[0].status = 'ready';
    state.locks = [];
    state.outbox[0].status = 'delivered';
    state.outbox[0].leaseToken = null;
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    let reconcileCalls = 0;
    host.reconcile = async () => {
      reconcileCalls += 1;
      return { status: 'unknown', reason: 'Target attempt is already settled.' };
    };
    const runtime = createRuntime(services, host);
    const before = repository.read();

    const outcome = await runtime.reconcile('implementation', { teamId: 'team', taskId: 'implementation' });

    expect(outcome).toEqual({ status: 'settled' });
    expect(reconcileCalls).toBe(0);
    expect(repository.read()).toEqual(before);
    runtime.dispose();
  });

  it('R11 ignores a reconciliation receipt that returns after the exact attempt has already ended', async () => {
    const state = runningState();
    state.tasks[0].status = 'blocked';
    state.tasks[0].waitReason = { code: 'delivery_unknown', message: 'Delivery is uncertain.', relatedIds: ['attempt'] };
    state.attempts[0].status = 'delivery_unknown';
    state.outbox[0].status = 'delivery_unknown';
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'busy', cursor: 9 });
    const runtime = createRuntime(services, host);
    await runtime.start();

    let resolveReconcile!: (value: Reconciliation) => void;
    const delayedReceipt = new Promise<Reconciliation>((resolve) => { resolveReconcile = resolve; });
    host.reconcile = () => delayedReceipt;
    const reconciliation = runtime.reconcile('implementation', { teamId: 'team', taskId: 'implementation' });

    host.emit({ type: 'ended', threadId: 'fox-thread', requestId: 'request', turnId: 'turn', outcome: 'failed', error: 'Provider refused.' });
    await runtime.tick();
    const settled = repository.read();
    expect(settled.tasks[0].status).toBe('failed');
    expect(settled.attempts[0].turnEnded).toBe(true);
    expect(settled.locks).toHaveLength(0);

    resolveReconcile({ status: 'delivered', receipt: { threadId: 'fox-thread', queueId: null, requestId: 'request', turnId: 'turn', proof: { kind: 'request_sequence', threadId: 'fox-thread', messageSequence: 1, requestId: 'request', turnId: 'turn' } } });
    await reconciliation;

    const saved = repository.read();
    expect(saved.tasks[0].status).toBe('failed');
    expect(saved.attempts[0].status).toBe('failed');
    expect(saved.attempts[0].turnEnded).toBe(true);
    expect(saved.locks).toHaveLength(0);
    expect(saved.members[0].status).toBe('ready');
    runtime.dispose();
  });

  it('R11 ignores a delayed unknown recovery result after another runtime settles the exact turn', async () => {
    const state = runningState();
    const result = { outcome: 'succeeded' as const, summary: 'typed report accepted', evidence: [], checks: [] };
    state.tasks[0].status = 'succeeded'; state.tasks[0].result = structuredClone(result);
    state.attempts[0].status = 'delivery_unknown'; state.attempts[0].result = structuredClone(result);
    state.outbox[0].status = 'delivery_unknown';
    state.locks = [{ resource: '/project/fox', attemptId: 'attempt', teamId: 'team' }];
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'busy', cursor: 9 });
    const runtimeB = createRuntime(services, host);
    await runtimeB.start();

    let enterReconcile!: () => void;
    const entered = new Promise<void>((resolve) => { enterReconcile = resolve; });
    let resolveReconcile!: (value: { status: 'unknown'; reason: string }) => void;
    const delayedUnknown = new Promise<{ status: 'unknown'; reason: string }>((resolve) => { resolveReconcile = resolve; });
    host.beforeReconcile = () => { enterReconcile(); return delayedUnknown; };
    const runtimeA = createRuntime(services, host);
    const recovery = runtimeA.tick();
    await entered;

    host.emit({ type: 'ended', threadId: 'fox-thread', requestId: 'request', turnId: 'turn', outcome: 'completed' });
    await runtimeB.tick();
    const settled = repository.read();
    expect(settled.outbox[0].status).toBe('delivered');
    expect(settled.attempts[0].status).toBe('succeeded');
    expect(settled.attempts[0].turnEnded).toBe(true);
    expect(settled.tasks[0].status).toBe('succeeded');
    expect(settled.members[0].status).toBe('ready');
    expect(settled.locks).toHaveLength(0);

    resolveReconcile({ status: 'unknown', reason: 'stale reconciliation snapshot' });
    await recovery;

    const saved = repository.read();
    expect(saved.outbox[0].status).toBe('delivered');
    expect(saved.attempts[0].status).toBe('succeeded');
    expect(saved.attempts[0].turnEnded).toBe(true);
    expect(saved.tasks[0].status).toBe('succeeded');
    expect(saved.tasks[0].waitReason).toBeNull();
    expect(saved.members[0].status).toBe('ready');
    expect(saved.locks).toHaveLength(0);
    runtimeA.dispose(); runtimeB.dispose();
  });

  it('R11 ignores a delayed delivered recovery receipt after exact settlement without rebusying the member', async () => {
    const state = runningState();
    const result = { outcome: 'succeeded' as const, summary: 'typed report accepted', evidence: [], checks: [] };
    state.tasks[0].status = 'succeeded'; state.tasks[0].result = structuredClone(result);
    state.attempts[0].status = 'delivery_unknown'; state.attempts[0].result = structuredClone(result);
    state.outbox[0].status = 'delivery_unknown';
    state.locks = [{ resource: '/project/fox', attemptId: 'attempt', teamId: 'team' }];
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'busy', cursor: 9 });
    const runtimeB = createRuntime(services, host);
    await runtimeB.start();

    let enterReconcile!: () => void;
    const entered = new Promise<void>((resolve) => { enterReconcile = resolve; });
    let resolveReconcile!: (value: Reconciliation) => void;
    const delayedReceipt = new Promise<Reconciliation>((resolve) => { resolveReconcile = resolve; });
    host.beforeReconcile = () => { enterReconcile(); return delayedReceipt; };
    const runtimeA = createRuntime(services, host);
    const recovery = runtimeA.tick();
    await entered;

    host.emit({ type: 'ended', threadId: 'fox-thread', requestId: 'request', turnId: 'turn', outcome: 'completed' });
    await runtimeB.tick();
    const settled = repository.read();
    expect(settled.attempts[0].turnEnded).toBe(true);
    expect(settled.members[0].status).toBe('ready');
    expect(settled.locks).toHaveLength(0);

    resolveReconcile({ status: 'delivered', receipt: { threadId: 'fox-thread', queueId: null, requestId: 'request', turnId: 'turn', proof: { kind: 'request_sequence', threadId: 'fox-thread', messageSequence: 1, requestId: 'request', turnId: 'turn' } } });
    await recovery;

    const saved = repository.read();
    expect(saved.outbox[0].status).toBe('delivered');
    expect(saved.attempts[0].status).toBe('succeeded');
    expect(saved.attempts[0].threadId).toBe('fox-thread');
    expect(saved.attempts[0].requestId).toBe('request');
    expect(saved.attempts[0].turnId).toBe('turn');
    expect(saved.attempts[0].turnEnded).toBe(true);
    expect(saved.tasks[0].status).toBe('succeeded');
    expect(saved.tasks[0].result?.summary).toBe('typed report accepted');
    expect(saved.members[0].status).toBe('ready');
    expect(saved.locks).toHaveLength(0);
    runtimeA.dispose(); runtimeB.dispose();
  });

  it('R11 ignores an old recovery result after the task has a new current attempt', async () => {
    const state = runningState();
    state.tasks[0].status = 'dispatching'; state.tasks[0].waitReason = null;
    state.attempts[0].status = 'sending'; state.attempts[0].leaseToken = 'old-lease';
    state.outbox[0].status = 'sending'; state.outbox[0].leaseToken = 'old-lease';
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'busy', cursor: 9 });
    let enterReconcile!: () => void;
    const entered = new Promise<void>((resolve) => { enterReconcile = resolve; });
    let resolveReconcile!: (value: { status: 'unknown'; reason: string }) => void;
    const delayedUnknown = new Promise<{ status: 'unknown'; reason: string }>((resolve) => { resolveReconcile = resolve; });
    host.beforeReconcile = () => { enterReconcile(); return delayedUnknown; };
    const runtimeA = createRuntime(services, host);
    const recovery = runtimeA.tick();
    await entered;

    repository.transaction((saved) => {
      const previous = saved.attempts[0];
      previous.status = 'succeeded'; previous.turnEnded = true; previous.finishedAt = 1_800_000_000_001;
      const fresh = attempt({ id: 'new-attempt', taskId: 'implementation', number: 2, status: 'sending', threadId: 'fox-thread', requestId: 'new-request', turnId: null, operationKey: 'new-operation', leaseToken: 'new-lease' });
      saved.attempts.push(fresh);
      saved.tasks[0].currentAttemptId = fresh.id; saved.tasks[0].attemptIds.push(fresh.id); saved.tasks[0].status = 'dispatching'; saved.tasks[0].waitReason = null;
      saved.outbox.push(outbox({ id: 'new-outbox', attemptId: fresh.id, operationKey: 'new-operation', status: 'sending', threadId: 'fox-thread', requestId: 'new-request', leaseToken: 'new-lease' }));
      saved.locks = [{ resource: '/project/fox', attemptId: fresh.id, teamId: 'team' }];
      saved.members[0].status = 'busy';
    });

    resolveReconcile({ status: 'unknown', reason: 'stale old-attempt result' });
    await recovery;

    const saved = repository.read();
    expect(saved.tasks[0].currentAttemptId).toBe('new-attempt');
    expect(saved.tasks[0].status).toBe('dispatching');
    expect(saved.attempts[0].status).toBe('succeeded');
    expect(saved.attempts[0].turnEnded).toBe(true);
    expect(saved.attempts[1].status).toBe('sending');
    expect(saved.attempts[1].requestId).toBe('new-request');
    expect(saved.outbox[0].status).toBe('sending');
    expect(saved.outbox[1].status).toBe('sending');
    expect(saved.members[0].status).toBe('busy');
    expect(saved.locks).toEqual([{ resource: '/project/fox', attemptId: 'new-attempt', teamId: 'team' }]);
    runtimeA.dispose();
  });

  it('R12 buffers an early direct-send end until the exact sequence receipt arrives', async () => {
    const state = activeState();
    state.members[0].threadId = 'fox-thread';
    state.members[0].status = 'ready';
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 9 });
    host.beforeDeliver = (request) => {
      host.emit({ type: 'ended', threadId: 'fox-thread', requestId: 'request-1', turnId: 'turn-1', requestSequence: request.cursorBefore + 1, outcome: 'failed', error: 'Provider refused.' });
    };
    const runtime = createRuntime(services, host);

    await runtime.start();

    const saved = repository.read();
    expect(saved.attempts[0].threadId).toBe('fox-thread');
    expect(saved.attempts[0].requestId).toBe('request-1');
    expect(saved.attempts[0].turnId).toBe('turn-1');
    expect(saved.attempts[0].turnEnded).toBe(true);
    expect(saved.attempts[0].status).toBe('failed');
    expect(saved.tasks[0].status).toBe('failed');
    expect(saved.tasks[0].result?.summary).toBe('Provider refused.');
    expect(saved.locks).toHaveLength(0);
    expect(saved.members[0].status).toBe('ready');
    expect(saved.attempts[0].snapshot.member.threadId).toBe('fox-thread');
    runtime.dispose();
  });

  it('R12 marks an exact active attempt unresolved when the bounded early-event buffer overflows', async () => {
    const state = activeState();
    state.teams[0].status = 'paused';
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    const runtime = createRuntime(services, host);
    await runtime.start();
    repository.transaction((current) => {
      current.teams[0].status = 'active';
      current.members[0].status = 'busy';
      current.members[0].threadId = null;
      current.tasks[0].status = 'running';
      current.tasks[0].currentAttemptId = 'overflow-attempt';
      current.tasks[0].attemptIds = ['overflow-attempt'];
      current.attempts = [attempt({ id: 'overflow-attempt', taskId: 'implementation', memberId: 'fox', status: 'running', threadId: null, requestId: null, turnId: null, operationKey: 'overflow-operation' })];
      current.outbox = [outbox({ id: 'overflow-outbox', kind: 'assignment', taskId: 'implementation', attemptId: 'overflow-attempt', recipientId: 'fox', operationKey: 'overflow-operation', status: 'delivered', threadId: null, requestId: null, queueId: null, leaseToken: null })];
      current.locks = [{ resource: '/project/fox', attemptId: 'overflow-attempt', teamId: 'team' }];
    });

    for (let index = 0; index < 257; index += 1) {
      host.emit({ type: 'ended', threadId: 'early-thread-' + index, requestId: 'early-request-' + index, turnId: 'early-turn-' + index, outcome: 'completed' });
    }
    await runtime.tick();
    await runtime.tick();

    const saved = repository.read();
    expect(saved.tasks[0]).toMatchObject({ status: 'running', currentAttemptId: 'overflow-attempt', waitReason: { code: 'delivery_unknown' } });
    expect(saved.attempts[0]).toMatchObject({ status: 'running', turnEnded: false, error: 'early_event_buffer_overflow' });
    expect(saved.locks).toEqual([{ resource: '/project/fox', attemptId: 'overflow-attempt', teamId: 'team' }]);
    expect(saved.events.filter((event) => event.type === 'attempt.event_buffer_overflow')).toHaveLength(1);
    runtime.dispose();
  });

  it('R11 keeps an active attempt visibly unresolved when recovery has ended=true but no exact terminal event', async () => {
    const state = runningState();
    const report = { outcome: 'succeeded' as const, summary: 'typed report exists', evidence: [], checks: [] };
    state.tasks[0].result = structuredClone(report);
    state.attempts[0].result = structuredClone(report);
    state.outbox[0].status = 'delivered';
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'busy', cursor: 9 });
    host.reconciliations.set(state.outbox[0].operationKey, { status: 'delivered', receipt: { threadId: 'fox-thread', queueId: null, requestId: 'request', turnId: 'turn', proof: { kind: 'request_sequence', threadId: 'fox-thread', messageSequence: 1, requestId: 'request', turnId: 'turn' } }, ended: true });
    const runtime = createRuntime(services, host);

    await runtime.start();

    const saved = repository.read();
    expect(saved.tasks[0].status).not.toBe('succeeded');
    expect(saved.tasks[0].waitReason?.code).toBe('delivery_unknown');
    expect(saved.tasks[0].waitReason?.message).toContain('terminal outcome');
    expect(saved.attempts[0].turnEnded).toBe(false);
    expect(saved.locks).toHaveLength(1);
    expect(saved.members[0].status).toBe('busy');
    expect(saved.events.some((event) => event.type === 'attempt.terminal_outcome_unknown')).toBe(true);
    runtime.dispose();
  });

  it('R11 keeps a message turn unresolved when restart knows only that its request ended', async () => {
    const state = runningState();
    const message = task({ id: 'mail', kind: 'message', status: 'running', writeResource: null, currentAttemptId: null, attemptIds: [] });
    state.tasks = [message];
    state.attempts = [];
    state.locks = [];
    state.outbox = [outbox({ id: 'mail-outbox', kind: 'message', taskId: 'mail', attemptId: null, operationKey: 'mail-op', status: 'delivered', threadId: 'fox-thread', requestId: 'mail-request' })];
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'busy', cursor: 9 });
    host.reconciliations.set('mail-op', { status: 'delivered', receipt: { threadId: 'fox-thread', queueId: null, requestId: 'mail-request', turnId: 'mail-turn', proof: { kind: 'request_sequence', threadId: 'fox-thread', messageSequence: 1, requestId: 'mail-request', turnId: 'mail-turn' } }, ended: true });
    const runtime = createRuntime(services, host);

    await runtime.start();

    const saved = repository.read();
    expect(saved.tasks[0].status).not.toBe('succeeded');
    expect(saved.tasks[0].waitReason?.code).toBe('delivery_unknown');
    expect(saved.tasks[0].waitReason?.message).toContain('terminal outcome');
    expect(saved.events.some((event) => event.type === 'message.terminal_outcome_unknown')).toBe(true);
    runtime.dispose();
  });

  it('H02 preserves cancellation and does not resend when failed-delivery reconciliation proves absence', async () => {
    const { cancelled, saved, host } = await cancelDuringFailedDeliveryReconcile((row) => ({ status: 'absent', proof: { kind: 'never_dispatched', source: 'host_verified_absence', outboxId: row.id, operationKey: row.operationKey } }));

    expect(cancelled.tasks[0].status).toBe('cancelled');
    expect(saved.tasks[0].status).toBe('cancelled');
    expect(saved.tasks[0].waitReason?.code).toBe('stopped');
    expect(saved.outbox[0].status).toBe('cancelled');
    expect(saved.attempts[0]).toMatchObject({ status: 'cancelled', turnEnded: false, noTurnSettlement: { kind: 'never_dispatched', source: 'host_verified_absence', outboxId: saved.outbox[0].id, operationKey: saved.outbox[0].operationKey } });
    expect(saved.members[0].status).toBe('ready');
    expect(saved.locks).toHaveLength(0);
    expect(host.deliverInvocations).toBe(1);
  });

  it('H02 preserves cancellation and held resources when failed-delivery reconciliation remains unknown', async () => {
    const { cancelled, saved, host } = await cancelDuringFailedDeliveryReconcile(() => ({ status: 'unknown', reason: 'BB cannot confirm the request' }));

    expect(cancelled.tasks[0].status).toBe('cancelled');
    expect(saved.tasks[0].status).toBe('cancelled');
    expect(saved.tasks[0].waitReason?.code).toBe('stopped');
    expect(saved.outbox[0].status).toBe('delivery_unknown');
    expect(saved.attempts[0].status).toBe('delivery_unknown');
    expect(saved.attempts[0].turnEnded).toBe(false);
    expect(saved.members[0].status).toBe('busy');
    expect(saved.locks).toHaveLength(1);
    expect(host.deliverInvocations).toBe(1);
  });

  it('H02 does not let an uncorrelated same-thread start override exact host absence', async () => {
    const { saved, host } = await cancelDuringFailedDeliveryReconcile((row) => ({ status: 'absent', proof: { kind: 'never_dispatched', source: 'host_verified_absence', outboxId: row.id, operationKey: row.operationKey } }), true);

    expect(saved.tasks[0].status).toBe('cancelled');
    expect(saved.tasks[0].waitReason?.code).toBe('stopped');
    expect(saved.outbox[0].status).toBe('cancelled');
    expect(saved.attempts[0]).toMatchObject({ status: 'cancelled', turnEnded: false, requestId: null, turnId: null, noTurnSettlement: { kind: 'never_dispatched', source: 'host_verified_absence' } });
    expect(saved.members[0].status).toBe('ready');
    expect(saved.locks).toHaveLength(0);
    expect(host.deliverInvocations).toBe(1);
  });

  it('H02 keeps a late thread-only spawn receipt UNKNOWN without reopening a cancelled task', async () => {
    const { cancelled, saved, host } = await cancelDuringFailedDeliveryReconcile(() => ({ status: 'delivered', receipt: { threadId: 'new-thread-1', queueId: null, requestId: null, turnId: null, proof: { kind: 'thread_identity', threadId: 'new-thread-1' } } }));

    expect(cancelled.tasks[0].status).toBe('cancelled');
    expect(saved.tasks[0].status).toBe('cancelled');
    expect(saved.tasks[0].waitReason?.code).toBe('stopped');
    expect(saved.outbox[0].status).toBe('delivery_unknown');
    expect(saved.attempts[0]).toMatchObject({ status: 'delivery_unknown', threadId: 'new-thread-1', requestId: null, turnId: null, turnEnded: false });
    expect(saved.members[0].status).toBe('busy');
    expect(saved.locks).toHaveLength(1);
    expect(host.deliverInvocations).toBe(1);
  });

  it('H06 keeps same-thread marker events untrusted after thread-only spawn reconciliation', async () => {
    const state = runningState();
    state.tasks[0].status = 'dispatching'; state.tasks[0].waitReason = null;
    state.attempts[0].status = 'sending'; state.attempts[0].threadId = null; state.attempts[0].requestId = null; state.attempts[0].turnId = null; state.attempts[0].leaseToken = 'spawn-lease';
    state.members[0].threadId = null; state.members[0].status = 'busy';
    state.outbox[0].status = 'sending'; state.outbox[0].threadId = null; state.outbox[0].requestId = null; state.outbox[0].leaseToken = 'spawn-lease';
    delete state.outbox[0].deliveryProof;
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'busy', cursor: 9 });
    const runtimeA = createRuntime(services, host);
    await runtimeA.start();

    const earlyEnd = { type: 'ended' as const, threadId: 'fox-thread', requestId: 'request-1', turnId: 'turn-1', outcome: 'completed' as const };
    host.emit(earlyEnd);
    await runtimeA.tick();
    expect(repository.read().attempts[0].threadId).toBeNull();
    expect(repository.read().attempts[0].turnEnded).toBe(false);
    expect(repository.read().locks).toHaveLength(1);

    host.reconciliations.set(state.outbox[0].operationKey, { status: 'delivered', receipt: { threadId: 'fox-thread', queueId: null, requestId: null, turnId: null, proof: { kind: 'thread_identity', threadId: 'fox-thread' } } });
    const runtimeB = createRuntime(services, host);
    await runtimeB.start();
    expect(repository.read().attempts[0].threadId).toBe('fox-thread');
    expect(repository.read().attempts[0].turnEnded).toBe(false);

    host.emit(earlyEnd);
    await runtimeA.tick(); await runtimeB.tick();
    expect(repository.read().attempts[0].turnEnded).toBe(false);
    host.emit({ type: 'started', threadId: 'fox-thread', requestId: 'request-1', turnId: 'turn-1', operationKey: state.attempts[0].operationKey });
    await runtimeA.tick(); await runtimeB.tick();

    const saved = repository.read();
    expect(saved.attempts[0]).toMatchObject({ requestId: null, turnId: null, turnEnded: false, status: 'delivery_unknown' });
    expect(saved.tasks[0]).toMatchObject({ status: 'blocked', waitReason: { code: 'delivery_unknown' }, result: null });
    expect(saved.outbox[0].status).toBe('delivery_unknown');
    expect(saved.members[0].status).toBe('busy');
    expect(saved.locks).toHaveLength(1);
    runtimeA.dispose(); runtimeB.dispose();
  });

  it('R10 does not retry or reopen a cancelled task when absence arrives after an await', async () => {
    const state = runningState();
    state.tasks[0].status = 'blocked';
    state.tasks[0].waitReason = { code: 'delivery_unknown', message: 'Delivery is uncertain.', relatedIds: ['attempt'] };
    state.attempts[0].status = 'delivery_unknown';
    state.outbox[0].status = 'delivery_unknown';
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'busy', cursor: 9 });
    const runtime = createRuntime(services, host);
    await runtime.start();

    let resolveReconcile!: (value: Reconciliation) => void;
    const delayedAbsence = new Promise<Reconciliation>((resolve) => { resolveReconcile = resolve; });
    host.reconcile = () => delayedAbsence;
    const reconciliation = runtime.reconcile('implementation', { teamId: 'team', taskId: 'implementation', resolution: 'confirm_absent', confirmed: true });
    const cancellationReason = { code: 'stopped' as const, message: 'Cancelled while reconciling.', relatedIds: ['attempt'] };
    repository.transaction((saved) => { saved.tasks[0].status = 'cancelled'; saved.tasks[0].waitReason = structuredClone(cancellationReason); });

    resolveReconcile({ status: 'absent', proof: { kind: 'never_dispatched', source: 'host_verified_absence', outboxId: state.outbox[0].id, operationKey: state.outbox[0].operationKey } });
    await reconciliation;

    const saved = repository.read();
    expect(host.deliveries).toHaveLength(0);
    expect(saved.tasks[0].status).toBe('cancelled');
    expect(saved.tasks[0].waitReason).toEqual(cancellationReason);
    expect(saved.attempts[0].status).toBe('delivery_unknown');
    expect(saved.outbox[0].status).toBe('delivery_unknown');
    expect(saved.locks).toHaveLength(1);
    runtime.dispose();
  });

  it('R01 records a binding conflict when a valid native receipt names a different thread', async () => {
    const state = runningState();
    state.tasks[0].status = 'blocked';
    state.tasks[0].waitReason = { code: 'delivery_unknown', message: 'Delivery is uncertain.', relatedIds: ['attempt'] };
    state.attempts[0].status = 'delivery_unknown';
    state.outbox[0].status = 'delivery_unknown';
    delete state.outbox[0].deliveryProof;
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.reconciliations.set(state.outbox[0].operationKey, { status: 'delivered', receipt: { threadId: 'other-thread', queueId: null, requestId: 'request', turnId: 'turn', proof: { kind: 'request_sequence', threadId: 'other-thread', messageSequence: 1, requestId: 'request', turnId: 'turn' } } });
    const runtime = createRuntime(services, host);

    await runtime.reconcile('implementation', { teamId: 'team', taskId: 'implementation' });

    const saved = repository.read();
    expect(saved.attempts[0].threadId).toBe('fox-thread');
    expect(saved.attempts[0].requestId).toBe('request');
    expect(saved.attempts[0].turnId).toBe('turn');
    expect(saved.attempts[0].snapshot.member.threadId).toBe('fox-thread');
    expect(saved.members[0].threadId).toBe('fox-thread');
    expect(saved.tasks[0]).toMatchObject({ status: 'blocked', waitReason: { code: 'delivery_unknown' } });
    expect(saved.outbox[0]).toMatchObject({ status: 'delivery_unknown', error: 'receipt_binding_conflict' });
    expect(saved.attempts[0].error).toBe('receipt_binding_conflict');
    expect(saved.events.some((event) => event.type === 'delivery.receipt_binding_conflict')).toBe(true);
    expect(saved.locks).toHaveLength(1);
    runtime.dispose();
  });

  it('keeps resources and records an absence conflict when a terminal task still has exact execution evidence', async () => {
    const state = runningState();
    state.tasks[0].status = 'cancelled';
    state.attempts[0].status = 'running';
    state.attempts[0].turnEnded = false;
    state.outbox[0].status = 'sending';
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'busy', cursor: 9 });
    const row = state.outbox[0];
    host.reconciliations.set(row.operationKey, { status: 'absent', proof: { kind: 'never_dispatched', source: 'host_verified_absence', outboxId: row.id, operationKey: row.operationKey } });
    const runtime = createRuntime(services, host);

    await runtime.start();

    const saved = repository.read();
    expect(saved.tasks[0]).toMatchObject({ status: 'cancelled', currentAttemptId: 'attempt' });
    expect(saved.attempts[0]).toMatchObject({ status: 'running', turnEnded: false });
    expect(saved.outbox[0].status).toBe('delivery_unknown');
    expect(saved.locks).toHaveLength(1);
    expect(saved.events.some((event) => event.type === 'delivery.absence_conflict')).toBe(true);
    runtime.dispose();
  });

  it('R01/R02 preserves the reported worker through notification ack and unlocks dependents only after exact end', async () => {
    const state = runningState();
    const result = { outcome: 'succeeded' as const, summary: 'typed report accepted', evidence: [], checks: [] };
    state.tasks[0].status = 'succeeded';
    state.tasks[0].result = structuredClone(result);
    state.attempts[0].result = structuredClone(result);
    state.attempts[0].status = 'running';
    state.attempts[0].turnEnded = false;
    state.outbox[0].status = 'delivered';
    const dependent = task({ id: 'dependent', name: 'Dependent', memberId: 'bear', status: 'ready', dependencies: [{ kind: 'task', id: 'implementation' }], writeResource: '/project/bear' });
    state.tasks.push(dependent);
    state.members.push(member({ id: 'bear', name: 'Bear', threadId: 'bear-thread', status: 'ready' }));
    state.outbox.push(outbox({
      id: 'report-notification', kind: 'notification', recipientId: 'captain', attemptId: state.attempts[0].id, taskId: null,
      eventId: 'report-event', operationKey: notificationOperationKey('report-event'), text: 'Task report accepted.', status: 'pending', threadId: 'captain-thread', leaseToken: null,
    }));
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'busy', cursor: 9 });
    host.threads.set('bear-thread', { id: 'bear-thread', projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 3 });
    host.threads.set('captain-thread', { id: 'captain-thread', projectId: 'project', environmentId: null, status: 'idle', cursor: 0 });
    const runtime = createRuntime(services, host);
    const before = repository.read().attempts[0];

    await runtime.start();

    const acknowledged = repository.read();
    expect(acknowledged.outbox[1].status).toBe('delivered');
    expect(host.deliveries.some((delivery) => delivery.member === null)).toBe(true);
    expect(acknowledged.attempts[0].threadId).toBe(before.threadId);
    expect(acknowledged.attempts[0].requestId).toBe(before.requestId);
    expect(acknowledged.attempts[0].turnId).toBe(before.turnId);
    expect(acknowledged.attempts[0].status).toBe('running');
    expect(acknowledged.tasks[0].status).toBe('succeeded');
    expect(acknowledged.members[0].threadId).toBe('fox-thread');
    expect(acknowledged.members[0].status).toBe('busy');
    expect(host.deliveries).toHaveLength(1);

    host.emit({ type: 'ended', threadId: 'fox-thread', requestId: 'request', turnId: 'turn', outcome: 'completed' });
    await runtime.tick();

    const settled = repository.read();
    expect(settled.attempts[0].turnEnded).toBe(true);
    expect(settled.locks.some((lock) => lock.attemptId === before.id)).toBe(false);
    expect(settled.locks.some((lock) => lock.resource === '/project/bear')).toBe(true);
    expect(settled.members[0].status).toBe('ready');
    expect(host.deliveries).toHaveLength(2);
    expect(host.deliveries[1].member?.id).toBe('bear');
    runtime.dispose();
  });

  it('does not settle an unsequenced failure callback using a stale marker-bound requestId', async () => {
    const state = runningState();
    state.attempts[0].requestId = 'foreign-old';
    state.attempts[0].turnId = 'foreign-turn';
    state.outbox[0].requestId = 'foreign-old';
    state.outbox[0].deliveryProof = { kind: 'request_sequence', threadId: 'fox-thread', messageSequence: 20 };
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    const runtime = createRuntime(services, host);

    await runtime.start();
    host.emit({ type: 'ended', threadId: 'fox-thread', requestId: 'foreign-old', turnId: 'foreign-turn', outcome: 'failed' });
    await runtime.tick();

    const held = repository.read();
    expect(held.attempts[0].turnEnded).toBe(false);
    expect(held.tasks[0].status).toBe('running');
    expect(held.locks).toHaveLength(1);

    host.emit({ type: 'ended', threadId: 'fox-thread', requestId: 'current-request', turnId: 'current-turn', requestSequence: 20, outcome: 'failed' });
    await runtime.tick();

    const settled = repository.read();
    expect(settled.attempts[0]).toMatchObject({ requestId: 'current-request', turnId: 'current-turn', turnEnded: true, status: 'failed' });
    expect(settled.tasks[0].status).toBe('failed');
    expect(settled.locks).toHaveLength(0);
    runtime.dispose();
  });
});
