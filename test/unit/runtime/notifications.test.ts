import { describe, expect, it } from 'vitest';
import { createRuntime } from '../../../src/runtime/index.js';
import { createCollaborationService } from '../../../src/collaboration/index.js';
import { createDomainService } from '../../../src/domain/index.js';
import { notificationOperationKey } from '../../../src/contracts/index.js';
import { scenario } from '../../fixtures/state.js';
import { messageScenario } from '../collaboration/fakes.js';
import { emptyState, member, outbox, task, team } from '../../fixtures/state.js';
import { FakeHost, makeServices } from './fakes.js';

function stateWithNotifications(steer: boolean) {
  const state = emptyState();
  state.teams = [team({ notifications: { steer } })];
  const makeNotification = (id: string, createdAt: number) => outbox({ id, teamId: 'team', kind: 'notification', recipientId: 'captain', attemptId: null, taskId: null, eventId: 'event-1', operationKey: 'notification:event-1', text: 'Task attempt changed state.', status: 'pending', threadId: 'captain-thread', createdAt, leaseToken: null });
  state.outbox = [makeNotification('notice-1', 1), makeNotification('notice-2', 2)];
  return state;
}

function stateWithMemberMessage() {
  const state = emptyState();
  state.teams = [team()];
  state.members = [member({ status: 'ready' })];
  state.tasks = [task({ id: 'message-task', kind: 'message', status: 'ready', writeResource: null })];
  state.outbox = [outbox({ id: 'message-outbox', teamId: 'team', kind: 'message', recipientId: 'fox', attemptId: null, taskId: 'message-task', eventId: null, operationKey: 'message-op', text: 'Send a note.', status: 'pending', threadId: 'fox-thread', leaseToken: null })];
  return state;
}

describe('runtime captain notifications', () => {
  it('deduplicates the same logical event after a lost BB acknowledgement', async () => {
    const state = stateWithNotifications(false);
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('captain-thread', { id: 'captain-thread', projectId: 'project', environmentId: null, status: 'idle', cursor: 9 });
    host.nextFailure = new Error('ack lost after delivery');
    host.beforeDeliver = (request) => { host.reconciliations.set(request.operationKey, { status: 'delivered', receipt: { threadId: 'captain-thread', queueId: null, requestId: 'notification-request', turnId: 'notification-turn', proof: { kind: 'request_sequence', threadId: 'captain-thread', messageSequence: request.cursorBefore + 1, requestId: 'notification-request', turnId: 'notification-turn' } } }); };
    const runtime = createRuntime(services, host);

    await runtime.tick();

    expect(host.deliveries).toHaveLength(1);
    expect(repository.read().outbox.map((row) => row.status)).toEqual(['delivered', 'cancelled']);
    expect(repository.read().outbox[1].error).toBe('duplicate_event_id');
    runtime.dispose();
  });

  it('returns a notification to pending only when reconciliation proves absence', async () => {
    const state = stateWithNotifications(false);
    state.outbox = [state.outbox[0]];
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('captain-thread', { id: 'captain-thread', projectId: 'project', environmentId: null, status: 'idle', cursor: 9 });
    host.nextFailure = new Error('ack lost');
    const row = state.outbox[0];
    host.reconciliations.set(row.operationKey, { status: 'absent', proof: { kind: 'never_dispatched', source: 'host_verified_absence', outboxId: row.id, operationKey: row.operationKey } });
    const runtime = createRuntime(services, host);

    await runtime.tick();

    expect(repository.read().outbox[0].status).toBe('pending');
    expect(repository.read().outbox[0].error).toBeNull();
    runtime.dispose();
  });

  it('preserves unknown notification delivery after incomplete history', async () => {
    const state = stateWithNotifications(false);
    state.outbox = [state.outbox[0]];
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('captain-thread', { id: 'captain-thread', projectId: 'project', environmentId: null, status: 'idle', cursor: 9 });
    host.nextFailure = new Error('ack lost');
    host.reconciliations.set('notification:event-1', { status: 'unknown', reason: 'Incomplete event history.' });
    const runtime = createRuntime(services, host);

    await runtime.tick();

    expect(repository.read().outbox[0].status).toBe('delivery_unknown');
    expect(repository.read().outbox[0].error).toBe('Incomplete event history.');
    runtime.dispose();
  });

  it('keeps notification delivery unknown when reconciliation itself fails', async () => {
    const state = stateWithNotifications(false);
    state.outbox = [state.outbox[0]];
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('captain-thread', { id: 'captain-thread', projectId: 'project', environmentId: null, status: 'idle', cursor: 9 });
    host.nextFailure = new Error('ack lost');
    host.reconcileFailure = new Error('history unavailable');
    const runtime = createRuntime(services, host);

    await runtime.tick();

    expect(repository.read().outbox[0].status).toBe('delivery_unknown');
    expect(repository.read().outbox[0].error).toBe('BB reconciliation failed.');
    runtime.dispose();
  });

  it('does not send a notification to a missing captain thread', async () => {
    const state = stateWithNotifications(false);
    state.outbox = [state.outbox[0]];
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    const runtime = createRuntime(services, host);

    await runtime.tick();

    expect(host.deliveries).toHaveLength(0);
    expect(repository.read().outbox[0].status).toBe('delivery_unknown');
    expect(repository.read().outbox[0].error).toBe('Captain thread is missing or archived.');
    runtime.dispose();
  });

  it.each([
    { steer: false, status: 'busy' as const, expected: 'enqueue' as const },
    { steer: true, status: 'busy' as const, expected: 'steer' as const },
    { steer: false, status: 'idle' as const, expected: 'steer' as const },
  ])('uses the configured captain delivery mode ($steer, $status)', async ({ steer, status, expected }) => {
    const state = stateWithNotifications(steer);
    state.outbox = [state.outbox[0]];
    const { services } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('captain-thread', { id: 'captain-thread', projectId: 'project', environmentId: null, status, cursor: 9 });
    const runtime = createRuntime(services, host);

    await runtime.tick();

    expect(host.deliveries).toHaveLength(1);
    expect(host.deliveries[0].mode).toBe(expected);
    runtime.dispose();
  });
});

describe('runtime mandatory notifications', () => {
  it.each([
    { outcome: 'failed' as const, error: 'Provider refused.', summary: 'Provider refused.' },
    { outcome: 'completed' as const, error: undefined, summary: 'missing_result: no typed report was recorded before the correlated BB turn ended.' },
  ])('R19 creates one durable captain notification for an unreported $outcome turn', async ({ outcome, error, summary }) => {
    const state = scenario();
    state.tasks = [state.tasks.find((item) => item.id === 'implementation')!];
    state.members = [state.members.find((item) => item.id === 'fox')!];
    state.attempts = [state.attempts.find((item) => item.id === 'attempt')!];
    state.gates = []; state.rounds = []; state.decisions = []; state.events = []; state.sequence = 0; state.locks = [];
    state.outbox = [outbox({ id: 'worker-outbox', kind: 'assignment', recipientId: 'fox', taskId: 'implementation', attemptId: 'attempt', status: 'delivered', threadId: 'fox-thread', requestId: 'request-1', deliveryProof: { kind: 'request_sequence', threadId: 'fox-thread', messageSequence: 1, requestId: 'request-1', turnId: 'turn-1' }, leaseToken: null })];
    state.tasks[0].status = 'running'; state.tasks[0].currentAttemptId = 'attempt'; state.tasks[0].attemptIds = ['attempt']; state.tasks[0].result = null;
    state.attempts[0].queueId = null; // Declared direct request_sequence, not an inherited queue-effect descriptor.
    state.attempts[0].status = 'running'; state.attempts[0].threadId = 'fox-thread'; state.attempts[0].requestId = 'request-1'; state.attempts[0].turnId = 'turn-1'; state.attempts[0].result = null; state.attempts[0].error = null;
    state.members[0].status = 'busy'; state.members[0].threadId = 'fox-thread';
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'busy', cursor: 9 });
    host.threads.set('captain-thread', { id: 'captain-thread', projectId: 'project', environmentId: null, status: 'idle', cursor: 12 });
    const runtime = createRuntime(services, host);
    await runtime.start();

    host.emit({ type: 'ended', threadId: 'fox-thread', requestId: 'request-1', turnId: 'turn-1', requestSequence: 1, outcome, ...(error ? { error } : {}) });
    await runtime.tick();

    const saved = repository.read();
    const ended = saved.events.find((event) => event.type === 'attempt.ended')!;
    const notification = saved.outbox.find((row) => row.kind === 'notification')!;
    expect(host.deliveries).toHaveLength(1);
    expect(host.deliveries[0]).toMatchObject({ threadId: 'captain-thread', member: null });
    expect(notification).toMatchObject({ recipientId: 'captain', attemptId: 'attempt', taskId: null, eventId: ended.id, operationKey: notificationOperationKey(ended.id), status: 'delivered' });
    expect(saved.attempts[0]).toMatchObject({ status: 'failed', turnEnded: true, requestId: 'request-1', turnId: 'turn-1' });
    expect(saved.tasks[0].result?.summary).toBe(summary);
    runtime.dispose();
  });

  it('R19 creates a durable captain notification from the team.completed domain event', async () => {
    const { services, repository } = makeServices({ ...emptyState(), teams: [team()] });
    const owner = { kind: 'user' as const, userId: 'owner', projectId: 'project', threadId: null, canManage: true, environmentIds: ['environment'], resourceRoots: ['/project'] };
    await createDomainService(services).execute({ type: 'team.complete', input: { teamId: 'team', requestKey: 'complete-team', expectedPlanVersion: 1 } }, owner);
    const host = new FakeHost();
    host.threads.set('captain-thread', { id: 'captain-thread', projectId: 'project', environmentId: null, status: 'idle', cursor: 12 });
    const runtime = createRuntime(services, host);

    await runtime.tick();

    const saved = repository.read();
    const completed = saved.events.find((event) => event.type === 'team.completed')!;
    const notification = saved.outbox.find((row) => row.kind === 'notification')!;
    expect(host.deliveries).toHaveLength(1);
    expect(host.deliveries[0]).toMatchObject({ threadId: 'captain-thread', member: null });
    expect(notification).toMatchObject({ recipientId: 'captain', eventId: completed.id, operationKey: notificationOperationKey(completed.id), status: 'delivered' });
    expect(notification.text).toContain('Fox team');
    expect(saved.attempts).toHaveLength(0);
    runtime.dispose();
  });
});

describe('runtime member-message delivery', () => {
  it('R07 holds a member message until the recipient current turn ends, then creates a tracked attempt', async () => {
    const state = messageScenario('busy');
    state.tasks = state.tasks.filter((item) => item.id === 'implementation' || item.id === 'diagnostician-work');
    state.members = state.members.filter((item) => item.id === 'fox' || item.id === 'diagnostician');
    state.attempts = state.attempts.filter((item) => item.id === 'attempt' || item.id === 'diagnostician-attempt');
    state.outbox = []; state.events = []; state.sequence = 0; state.locks = [];
    const recipientAttempt = state.attempts.find((item) => item.id === 'diagnostician-attempt')!;
    recipientAttempt.queueId = null; // This declared receipt is direct, not queue_effect.
    state.outbox = [outbox({ id: 'diagnostician-outbox', kind: 'assignment', recipientId: 'diagnostician', taskId: 'diagnostician-work', attemptId: recipientAttempt.id, operationKey: recipientAttempt.operationKey, text: 'busy work', status: 'delivered', threadId: 'diagnostician-thread', requestId: 'request', deliveryProof: { kind: 'request_sequence', threadId: 'diagnostician-thread', messageSequence: 1, requestId: 'request', turnId: 'turn' }, leaseToken: null })];
    const accepted = { outcome: 'succeeded' as const, summary: 'Recipient work complete', evidence: [], checks: [] };
    state.tasks.find((item) => item.id === 'diagnostician-work')!.result = structuredClone(accepted);
    state.attempts.find((item) => item.id === 'diagnostician-attempt')!.result = structuredClone(accepted);
    const { services, repository } = makeServices(state);
    const sender = { kind: 'worker' as const, userId: 'fox-agent', projectId: 'project', threadId: 'fox-thread', canManage: false, environmentIds: ['environment'], resourceRoots: ['/project'] };
    const sent = await createCollaborationService(services).execute({ type: 'message.send', input: { teamId: 'team', to: 'diagnostician', text: 'Wait until your current turn ends', requestKey: 'message-busy' } }, sender) as { taskId: string };
    const host = new FakeHost();
    host.threads.set('diagnostician-thread', { id: 'diagnostician-thread', projectId: 'project', environmentId: 'environment', status: 'busy', cursor: 9 });
    const runtime = createRuntime(services, host);
    await runtime.start();

    const waiting = repository.read();
    const messageTask = waiting.tasks.find((item) => item.id === sent.taskId)!;
    const messageOutbox = waiting.outbox.find((item) => item.taskId === sent.taskId)!;
    expect(host.deliveries).toHaveLength(0);
    expect(messageTask).toMatchObject({ status: 'blocked', currentAttemptId: null, waitReason: { code: 'member_busy' } });
    expect(messageOutbox.status).toBe('pending');
    expect(waiting.attempts).toHaveLength(2);

    host.threads.set('diagnostician-thread', { id: 'diagnostician-thread', projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 10 });
    host.emit({ type: 'ended', threadId: 'diagnostician-thread', requestId: 'request', turnId: 'turn', requestSequence: 1, outcome: 'completed' });
    await runtime.tick();

    const saved = repository.read();
    const dispatchedTask = saved.tasks.find((item) => item.id === sent.taskId)!;
    const dispatchedOutbox = saved.outbox.find((item) => item.taskId === sent.taskId)!;
    const messageAttempt = saved.attempts.find((item) => item.id === dispatchedTask.currentAttemptId)!;
    expect(host.deliveries).toHaveLength(1);
    expect(host.deliveries[0]).toMatchObject({ threadId: 'diagnostician-thread', operationKey: dispatchedOutbox.operationKey, mode: 'steer' });
    expect(dispatchedOutbox.attemptId).toBe(messageAttempt.id);
    expect(dispatchedOutbox.status).toBe('delivered');
    expect(dispatchedTask.status).toBe('running');
    expect(messageAttempt).toMatchObject({ taskId: dispatchedTask.id, memberId: 'diagnostician', threadId: 'diagnostician-thread', status: 'running', turnEnded: false });
    expect(saved.members.find((item) => item.id === 'diagnostician')?.status).toBe('busy');
    runtime.dispose();
  });

  it('R07 honors team pause and parallel capacity before dispatching a member message', async () => {
    const state = messageScenario();
    state.tasks = [state.tasks.find((item) => item.id === 'implementation')!];
    state.members = state.members.filter((item) => item.id === 'fox' || item.id === 'diagnostician');
    state.attempts = [state.attempts.find((item) => item.id === 'attempt')!];
    state.events = []; state.sequence = 0; state.locks = [];
    const senderAttempt = state.attempts[0];
    senderAttempt.queueId = null; // This declared receipt is direct, not queue_effect.
    state.outbox = [outbox({ id: 'sender-outbox', kind: 'assignment', recipientId: 'fox', taskId: 'implementation', attemptId: 'attempt', operationKey: senderAttempt.operationKey, status: 'delivered', threadId: 'fox-thread', requestId: 'request', deliveryProof: { kind: 'request_sequence', threadId: 'fox-thread', messageSequence: 1, requestId: 'request', turnId: 'turn' }, leaseToken: null })];
    state.teams[0].limits.parallel = 1;
    const accepted = { outcome: 'succeeded' as const, summary: 'Sender turn complete', evidence: [], checks: [] };
    state.tasks[0].result = structuredClone(accepted);
    state.attempts[0].result = structuredClone(accepted);
    const { services, repository } = makeServices(state);
    const sender = { kind: 'worker' as const, userId: 'fox-agent', projectId: 'project', threadId: 'fox-thread', canManage: false, environmentIds: ['environment'], resourceRoots: ['/project'] };
    const owner = { kind: 'user' as const, userId: 'owner', projectId: 'project', threadId: null, canManage: true, environmentIds: ['environment'], resourceRoots: ['/project'] };
    const sent = await createCollaborationService(services).execute({ type: 'message.send', input: { teamId: 'team', to: 'diagnostician', text: 'Wait for a free turn', requestKey: 'message-capacity' } }, sender) as { taskId: string };
    const domain = createDomainService(services);
    await domain.execute({ type: 'team.pause', input: { teamId: 'team', requestKey: 'pause-message', expectedPlanVersion: 1 } }, owner);
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'busy', cursor: 9 });
    host.threads.set('diagnostician-thread', { id: 'diagnostician-thread', projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 9 });
    const runtime = createRuntime(services, host);
    await runtime.start();

    let saved = repository.read();
    expect(host.deliveries).toHaveLength(0);
    expect(saved.tasks.find((item) => item.id === sent.taskId)).toMatchObject({ status: 'blocked', currentAttemptId: null, waitReason: { code: 'paused' } });
    await domain.execute({ type: 'team.resume', input: { teamId: 'team', requestKey: 'resume-message', expectedPlanVersion: 1 } }, owner);
    await runtime.tick();
    saved = repository.read();
    expect(host.deliveries).toHaveLength(0);
    expect(saved.tasks.find((item) => item.id === sent.taskId)?.waitReason?.code).toBe('team_limit');

    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 10 });
    const current = saved.attempts[0];
    host.emit({ type: 'ended', threadId: 'fox-thread', requestId: current.requestId!, turnId: current.turnId!, requestSequence: 1, outcome: 'completed' });
    await runtime.tick();

    saved = repository.read();
    const message = saved.tasks.find((item) => item.id === sent.taskId)!;
    const messageOutbox = saved.outbox.find((item) => item.taskId === sent.taskId)!;
    expect(host.deliveries).toHaveLength(1);
    expect(messageOutbox.status).toBe('delivered');
    expect(messageOutbox.attemptId).toBe(message.currentAttemptId);
    expect(saved.attempts).toHaveLength(2);
    expect(message.status).toBe('running');
    runtime.dispose();
  });

  it('R07 makes team.stop await the exact end of a queued member-message Attempt', async () => {
    const state = messageScenario();
    state.tasks = []; state.members = state.members.filter((item) => item.id === 'fox' || item.id === 'diagnostician');
    state.members.forEach((item) => { item.status = 'ready'; });
    state.attempts = []; state.outbox = []; state.events = []; state.sequence = 0; state.locks = [];
    const { services, repository } = makeServices(state);
    const sender = { kind: 'worker' as const, userId: 'fox-agent', projectId: 'project', threadId: 'fox-thread', canManage: false, environmentIds: ['environment'], resourceRoots: ['/project'] };
    const owner = { kind: 'user' as const, userId: 'owner', projectId: 'project', threadId: null, canManage: true, environmentIds: ['environment'], resourceRoots: ['/project'] };
    const sent = await createCollaborationService(services).execute({ type: 'message.send', input: { teamId: 'team', to: 'diagnostician', text: 'Complete this turn before stopping', requestKey: 'message-stop' } }, sender) as { taskId: string };
    const host = new FakeHost();
    host.threads.set('diagnostician-thread', { id: 'diagnostician-thread', projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 9 });
    const runtime = createRuntime(services, host);
    await runtime.start();
    const admitted = repository.read();
    const messageTask = admitted.tasks.find((item) => item.id === sent.taskId)!;
    const messageAttempt = admitted.attempts.find((item) => item.id === messageTask.currentAttemptId)!;
    expect(host.deliveries).toHaveLength(1);
    expect(messageAttempt.status).toBe('running');

    await createDomainService(services).execute({ type: 'team.stop', input: { teamId: 'team', requestKey: 'stop-with-message', expectedPlanVersion: 1 } }, owner);

    const stopping = repository.read();
    expect(stopping.teams[0].status).toBe('stopping');
    expect(stopping.tasks.find((item) => item.id === sent.taskId)).toMatchObject({ status: 'cancelled', currentAttemptId: messageAttempt.id, waitReason: { code: 'stopped' } });
    expect(stopping.attempts.find((item) => item.id === messageAttempt.id)).toMatchObject({ status: 'running', turnEnded: false });
    expect(stopping.outbox.find((item) => item.taskId === sent.taskId)?.status).toBe('delivered');

    host.emit({ type: 'ended', threadId: 'diagnostician-thread', requestId: messageAttempt.requestId!, turnId: messageAttempt.turnId!, outcome: 'cancelled' });
    await runtime.tick();
    const stopped = repository.read();
    expect(stopped.teams[0].status).toBe('stopped');
    expect(stopped.tasks.find((item) => item.id === sent.taskId)).toMatchObject({ status: 'cancelled', currentAttemptId: messageAttempt.id });
    expect(stopped.attempts.find((item) => item.id === messageAttempt.id)).toMatchObject({ status: 'cancelled', turnEnded: true });
    runtime.dispose();
  });

  it('R08 sends a worker-to-captain message to the origin thread without creating a worker turn', async () => {
    const state = messageScenario();
    const { services, repository } = makeServices(state);
    const sender = { kind: 'worker' as const, userId: 'fox-agent', projectId: 'project', threadId: 'fox-thread', canManage: false, environmentIds: ['environment'], resourceRoots: ['/project'] };
    await createCollaborationService(services).execute({ type: 'message.send', input: { teamId: 'team', to: 'captain', text: 'Need a decision on the plan', requestKey: 'message-captain-runtime' } }, sender);
    const host = new FakeHost();
    host.threads.set('captain-thread', { id: 'captain-thread', projectId: 'project', environmentId: null, status: 'idle', cursor: 9 });
    const runtime = createRuntime(services, host);

    await runtime.tick();

    const saved = repository.read();
    expect(host.deliveries).toHaveLength(1);
    expect(host.deliveries[0]).toMatchObject({ threadId: 'captain-thread', member: null, mode: 'steer', text: 'Need a decision on the plan' });
    expect(saved.outbox[0]).toMatchObject({ recipientId: 'captain', taskId: null, attemptId: null, status: 'delivered' });
    expect(saved.tasks.filter((item) => item.kind === 'message')).toHaveLength(0);
    runtime.dispose();
  });

  it('sends a pending member message to its explicitly selected thread', async () => {
    const { services, repository } = makeServices(stateWithMemberMessage());
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 9 });
    const runtime = createRuntime(services, host);

    await runtime.start();

    expect(host.deliveries).toHaveLength(1);
    expect(host.deliveries[0]).toMatchObject({ operationKey: 'message-op', threadId: 'fox-thread', mode: 'steer' });
    expect(repository.read().outbox[0].status).toBe('delivered');
    expect(repository.read().tasks[0].status).toBe('running');
    runtime.dispose();
  });

  it('does not reopen a terminal linked-message task when its delivery receipt arrives', async () => {
    const { services, repository } = makeServices(stateWithMemberMessage());
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 9 });
    host.beforeDeliver = () => repository.transaction((state) => { state.tasks[0].status = 'succeeded'; });
    const runtime = createRuntime(services, host);

    await runtime.tick();

    expect(repository.read().outbox[0].status).toBe('delivered');
    expect(repository.read().tasks[0].status).toBe('succeeded');
    expect(host.deliveries).toHaveLength(1);
    runtime.dispose();
  });

  it.each([
    { outcome: 'completed' as const, expectedStatus: 'succeeded', resultOutcome: 'succeeded', error: null, summary: 'Standalone message turn completed.' },
    { outcome: 'failed' as const, expectedStatus: 'failed', resultOutcome: 'failed', error: 'Provider refused.', summary: 'Provider refused.' },
    { outcome: 'cancelled' as const, expectedStatus: 'cancelled', resultOutcome: 'blocked', error: null, summary: 'Member message turn cancelled.' },
  ])('records linked-message $outcome outcomes', async ({ outcome, expectedStatus, resultOutcome, error, summary }) => {
    const { services, repository } = makeServices(stateWithMemberMessage());
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 9 });
    const runtime = createRuntime(services, host);

    await runtime.start();
    host.emit({ type: 'ended', threadId: 'fox-thread', requestId: 'request-1', turnId: 'turn-1', requestSequence: 10, outcome, ...(error ? { error } : {}) });
    await runtime.tick();

    expect(repository.read().tasks[0].status).toBe(expectedStatus);
    expect(repository.read().tasks[0].result?.outcome).toBe(resultOutcome);
    expect(repository.read().tasks[0].result?.summary).toBe(summary);
    runtime.dispose();
  });

  it('does not retry a member message when reconciliation has no authenticated match', async () => {
    const { services, repository } = makeServices(stateWithMemberMessage());
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 9 });
    host.nextFailure = new Error('acknowledgement lost');
    host.beforeDeliver = (request) => { host.reconciliations.set(request.operationKey, { status: 'unknown', reason: 'No matching history/queue record; delivery may still be in flight.' }); };
    const runtime = createRuntime(services, host);

    await runtime.tick();
    const unknown = repository.read();
    const attemptId = unknown.tasks[0].currentAttemptId;
    expect(unknown.outbox[0].status).toBe('delivery_unknown');
    expect(unknown.tasks[0].status).toBe('blocked');
    expect(unknown.tasks[0].waitReason?.code).toBe('delivery_unknown');
    expect(unknown.outbox[0].attemptId).toBe(attemptId);
    expect(unknown.attempts).toHaveLength(1);
    expect(unknown.attempts[0].status).toBe('delivery_unknown');

    await runtime.tick();
    const saved = repository.read();
    expect(host.deliverInvocations).toBe(1);
    expect(host.deliveries).toHaveLength(1);
    expect(saved.outbox[0].status).toBe('delivery_unknown');
    expect(saved.outbox[0].attemptId).toBe(attemptId);
    expect(saved.attempts[0].status).toBe('delivery_unknown');
    runtime.dispose();
  });

  it('preserves uncertainty after a lost member-message acknowledgement', async () => {
    const { services, repository } = makeServices(stateWithMemberMessage());
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 9 });
    host.nextFailure = new Error('acknowledgement lost');
    const runtime = createRuntime(services, host);

    await runtime.tick();

    expect(host.deliveries).toHaveLength(1);
    expect(repository.read().outbox[0].status).toBe('delivery_unknown');
    expect(repository.read().tasks[0].waitReason?.code).toBe('delivery_unknown');
    runtime.dispose();
  });
});
