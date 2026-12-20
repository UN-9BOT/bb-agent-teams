import { describe, expect, it } from 'vitest';
import { createRuntime } from '../../../src/runtime/index.js';
import { createDomainService } from '../../../src/domain/index.js';
import { createCollaborationService } from '../../../src/collaboration/index.js';
import { actor, NOW, outbox, task } from '../../fixtures/state.js';
import { assignmentFrameDigest } from '../../../src/domain/accepted-report.js';
import { activeState, FakeHost, makeServices, runningState } from './fakes.js';


type RecoveryDeliveryKind = 'assignment' | 'message' | 'notification';

function stateForRecoveryDelivery(kind: RecoveryDeliveryKind): ReturnType<typeof activeState> {
  const state = activeState();
  if (kind === 'assignment') return state;
  if (kind === 'message') {
    state.tasks = [task({ id: 'mail-task', kind: 'message', name: 'Member mail', status: 'running', writeResource: null })];
    state.outbox = [outbox({ id: 'mail-outbox', kind: 'message', recipientId: 'fox', taskId: 'mail-task', attemptId: null, operationKey: 'mail-operation', text: 'Send a note', status: 'pending', threadId: 'fox-thread', queueId: null, requestId: null, leaseToken: null })];
    return state;
  }
  state.tasks = [];
  state.members = [];
  state.attempts = [];
  state.locks = [];
  state.outbox = [outbox({ id: 'notice-outbox', kind: 'notification', recipientId: 'captain', taskId: null, attemptId: null, eventId: 'deadline-event', operationKey: 'bb-agent-teams:notification:deadline-event', text: 'Deadline notification', status: 'pending', threadId: 'captain-thread', queueId: null, requestId: null, leaseToken: null })];
  return state;
}


describe('runtime recovery and delivery safety', () => {
  it('U04.01 rolls back a reservation commit failure before making any BB call', async () => {
    const initial = activeState();
    initial.members[0].threadId = null;
    const { services, repository } = makeServices(initial);
    repository.failCommitWhen = (state) => state.tasks.some((item) => item.status === 'dispatching');
    const host = new FakeHost();
    const runtime = createRuntime(services, host);

    await runtime.tick();

    expect(repository.commitFailures).toBe(1);
    expect(repository.read()).toEqual(initial);
    expect(host.deliverInvocations).toBe(0);
    expect(host.deliveries).toHaveLength(0);
    runtime.dispose();
  });

  it('N02 retains a sending assignment when reconciliation has no authenticated match', async () => {
    const state = runningState();
    state.tasks[0].status = 'dispatching';
    state.attempts[0].status = 'sending';
    state.attempts[0].queueId = null; state.attempts[0].requestId = null; state.attempts[0].turnId = null; state.attempts[0].sentAt = null;
    state.outbox[0].status = 'sending'; state.outbox[0].queueId = null; state.outbox[0].requestId = null;
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 12 });
    host.reconciliations.set(state.outbox[0].operationKey, { status: 'unknown', reason: 'No history/queue match while the original send may still be in flight.' });
    const runtime = createRuntime(services, host);

    await runtime.start();

    const saved = repository.read();
    expect(host.deliverInvocations).toBe(0);
    expect(saved.outbox[0]).toMatchObject({ status: 'delivery_unknown', id: state.outbox[0].id });
    expect(saved.attempts).toHaveLength(1);
    expect(saved.attempts[0].status).toBe('delivery_unknown');
    expect(saved.tasks[0].waitReason?.code).toBe('delivery_unknown');
    expect(saved.locks).toHaveLength(1);
    expect(saved.members[0].status).toBe('busy');
    runtime.dispose();
  });

  it('keeps a sending outbox UNKNOWN when the host proof names a different outbox', async () => {
    const state = runningState();
    state.tasks[0].status = 'dispatching';
    state.attempts[0].status = 'sending';
    state.attempts[0].queueId = null; state.attempts[0].requestId = null; state.attempts[0].turnId = null; state.attempts[0].sentAt = null;
    state.attempts[0].leaseToken = 'lease-send';
    state.outbox[0].status = 'sending'; state.outbox[0].queueId = null; state.outbox[0].requestId = null; state.outbox[0].leaseToken = 'lease-send';
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 9 });
    host.reconciliations.set(state.outbox[0].operationKey, { status: 'absent', proof: { kind: 'never_dispatched', source: 'host_verified_absence', outboxId: 'other-outbox', operationKey: state.outbox[0].operationKey } });
    const runtime = createRuntime(services, host);

    await runtime.start();

    const saved = repository.read();
    expect(host.deliverInvocations).toBe(0);
    expect(saved.outbox[0]).toMatchObject({ status: 'delivery_unknown', leaseToken: 'lease-send' });
    expect(saved.attempts[0]).toMatchObject({ status: 'delivery_unknown', leaseToken: 'lease-send' });
    expect(saved.tasks[0].waitReason?.code).toBe('delivery_unknown');
    expect(saved.locks).toHaveLength(1);
    expect(saved.members[0].status).toBe('busy');
    runtime.dispose();
  });

  it('U04.01 replays a committed pending outbox after a crash before the SDK call', async () => {
    const { services, repository } = makeServices(activeState());
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 2 });
    const publish = host.publish.bind(host);
    let faults = 0;
    host.publish = (teamId, cursor) => {
      publish(teamId, cursor);
      if (repository.read().attempts.some(item => item.status === 'reserved')) { faults += 1; throw new Error('External publish failed after actual reservation commit'); }
    };
    const beforeCrash = createRuntime(services, host);
    await beforeCrash.tick();
    beforeCrash.dispose();
    host.publish = publish;
    const committed = repository.readWithProofs();
    expect(faults).toBe(1);
    expect(committed.state.attempts).toHaveLength(1);
    const owner = committed.state.attempts[0]!;
    const operation = committed.state.outbox.find(item => item.kind === 'assignment' && item.attemptId === owner.id)!;
    expect(owner).toMatchObject({ status: 'reserved', leaseToken: null });
    expect(operation).toMatchObject({ status: 'pending', leaseToken: null, operationKey: owner.operationKey });
    expect(committed.state.tasks[0]?.currentAttemptId).toBe(owner.id);
    expect(committed.state.members[0]?.status).toBe('busy');
    expect(committed.state.locks).toEqual([{ resource: '/project/fox', attemptId: owner.id, teamId: 'team' }]);
    const prepared = committed.proofs.latest('assignment-origin', operation.id);
    expect(prepared).toMatchObject({ generation: 0, version: 2 });
    if (!prepared) throw new Error('Actual reservation did not commit its private origin');
    expect(JSON.parse(prepared.body)).toMatchObject({ attemptId: owner.id, outboxId: operation.id, operationKey: owner.operationKey, frameDigest: assignmentFrameDigest(owner), origin: { kind: 'initial' }, phase: { kind: 'prepared' } });
    expect(host.deliverInvocations).toBe(0);
    expect(host.deliveries).toHaveLength(0);
    const restarted = createRuntime(services, host);
    try {
      await restarted.start();
      const saved = repository.readWithProofs();
      expect(host.deliveries).toHaveLength(1);
      expect(host.deliverInvocations).toBe(1);
      expect(saved.state.attempts).toHaveLength(1);
      expect(saved.state.attempts[0]?.id).toBe(owner.id);
      expect(saved.state.attempts[0]?.snapshot).toEqual(owner.snapshot);
      expect(saved.state.tasks[0]?.currentAttemptId).toBe(owner.id);
      expect(saved.state.outbox.find(item => item.id === operation.id)?.status).toBe('delivered');
      const consumed = saved.proofs.latest('assignment-origin', operation.id);
      expect(consumed).toMatchObject({ generation: 0, version: 2 });
      expect(JSON.parse(consumed!.body)).toMatchObject({ frameDigest: assignmentFrameDigest(owner), phase: { kind: 'may-have-sent' } });
      const deliveries = structuredClone(host.deliveries);
      restarted.dispose();
      const repeated = createRuntime(services, host);
      try { await repeated.start(); await repeated.tick(); expect(host.deliveries).toEqual(deliveries); expect(host.deliverInvocations).toBe(1); }
      finally { repeated.dispose(); }
    } finally { restarted.dispose(); }
  });

  it('U04.01 holds legacy pending metadata without an actual operation origin', async () => {
    const state = runningState();
    state.tasks[0].status = 'dispatching';
    state.attempts[0].status = 'reserved';
    state.attempts[0].queueId = null; state.attempts[0].requestId = null; state.attempts[0].turnId = null; state.attempts[0].sentAt = null;
    state.outbox[0].status = 'pending'; state.outbox[0].queueId = null; state.outbox[0].requestId = null;
    delete state.outbox[0].deliveryProof;
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 2 });
    const runtime = createRuntime(services, host);

    await runtime.start();

    expect(host.deliveries).toHaveLength(0);
    expect(repository.read().attempts).toHaveLength(1);
    expect(repository.read().outbox[0].status).toBe('pending');
    expect(repository.read().tasks[0].waitReason?.code).toBe('delivery_unknown');
    runtime.dispose();
  });

  it('U04.02 reconciles an accepted existing-thread send whose response was lost without sending twice', async () => {
    const state = runningState();
    state.members[0].threadId = 'fox-thread';
    state.members[0].status = 'ready';
    state.tasks[0].status = 'ready'; state.tasks[0].currentAttemptId = null; state.tasks[0].attemptIds = [];
    state.attempts = []; state.outbox = []; state.locks = [];
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 9 });
    host.nextFailure = new Error('SDK acknowledgement was lost');
    host.beforeDeliver = (request) => { host.reconciliations.set(request.operationKey, { status: 'delivered', receipt: { threadId: 'fox-thread', queueId: null, requestId: 'recovered-request', turnId: 'recovered-turn', proof: { kind: 'request_sequence', threadId: 'fox-thread', messageSequence: request.cursorBefore + 1, requestId: 'recovered-request', turnId: 'recovered-turn' } } }); };
    const runtime = createRuntime(services, host);

    await runtime.tick();

    expect(host.deliveries).toHaveLength(1);
    expect(repository.read().outbox[0].status).toBe('delivered');
    expect(repository.read().attempts[0].requestId).toBe('recovered-request');
    expect(repository.read().tasks[0].status).toBe('dispatching');
    runtime.dispose();
  });

  it('blocks and retains resources when restart cannot reconcile a sending assignment', async () => {
    const state = runningState();
    state.tasks[0].status = 'dispatching';
    state.attempts[0].status = 'sending';
    state.outbox[0].status = 'sending';
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'busy', cursor: 1 });
    host.reconciliations.set(state.outbox[0].operationKey, { status: 'unknown', reason: 'BB history was incomplete.' });
    const runtime = createRuntime(services, host);

    await runtime.start();

    const saved = repository.read();
    expect(saved.outbox[0].status).toBe('delivery_unknown');
    expect(saved.attempts[0].status).toBe('delivery_unknown');
    expect(saved.tasks[0].waitReason?.code).toBe('delivery_unknown');
    expect(saved.locks).toHaveLength(1);
    expect(saved.members[0].status).toBe('busy');
    expect(host.deliveries).toHaveLength(0);
    runtime.dispose();
  });

  it('N02 does not retry a failed send when history and queue cannot confirm absence', async () => {
    const { services, repository } = makeServices(activeState());
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 0 });
    host.nextFailure = new Error('SDK acknowledgement was lost');
    host.beforeDeliver = (request) => { host.reconciliations.set(request.operationKey, { status: 'unknown', reason: 'No matching history/queue record; delivery may be in flight.' }); };
    const runtime = createRuntime(services, host);

    await runtime.tick();
    const firstOutboxId = repository.read().outbox[0].id;
    expect(repository.read().outbox[0].status).toBe('delivery_unknown');
    await runtime.tick();

    const saved = repository.read();
    expect(host.deliverInvocations).toBe(1);
    expect(host.deliveries).toHaveLength(1);
    expect(saved.outbox[0].id).toBe(firstOutboxId);
    expect(saved.outbox[0].status).toBe('delivery_unknown');
    expect(saved.attempts).toHaveLength(1);
    expect(saved.attempts[0].status).toBe('delivery_unknown');
    expect(saved.locks).toHaveLength(1);
    expect(saved.members[0].status).toBe('busy');
    runtime.dispose();
  });

  it('holds assignment resources when delivery and reconciliation are uncertain', async () => {
    const { services, repository } = makeServices(activeState());
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 0 });
    host.nextFailure = new Error('SDK acknowledgement was lost');
    const runtime = createRuntime(services, host);

    await runtime.tick();

    const state = repository.read();
    expect(host.deliveries).toHaveLength(1);
    expect(state.outbox[0].status).toBe('delivery_unknown');
    expect(state.attempts[0].status).toBe('delivery_unknown');
    expect(state.tasks[0].waitReason?.code).toBe('delivery_unknown');
    expect(state.locks).toHaveLength(1);
    expect(state.members[0].status).toBe('busy');
    runtime.dispose();
  });

  it('blocks a linked message task when restart recovery cannot determine delivery', async () => {
    const state = runningState();
    const message = task({ id: 'mail', kind: 'message', status: 'running', writeResource: null, currentAttemptId: null, attemptIds: [] });
    state.tasks = [message];
    state.attempts = [];
    state.outbox = [outbox({ id: 'mail-outbox', kind: 'message', taskId: 'mail', attemptId: null, operationKey: 'mail-op', status: 'sending', threadId: 'fox-thread' })];
    const { services, repository } = makeServices(state);
    const runtime = createRuntime(services, new FakeHost());

    await runtime.tick();

    expect(repository.read().outbox[0].status).toBe('delivery_unknown');
    expect(repository.read().tasks[0].status).toBe('blocked');
    expect(repository.read().tasks[0].waitReason?.relatedIds).toEqual(['mail-outbox']);
    runtime.dispose();
  });

  it('resumes a committed member-message reservation on its original attempt', async () => {
    const state = runningState();
    const message = state.tasks[0];
    message.id = 'mail-task'; message.kind = 'message'; message.name = 'Member mail'; message.status = 'dispatching'; message.writeResource = null;
    message.currentAttemptId = 'attempt'; message.attemptIds = ['attempt'];
    const originalAttempt = state.attempts[0];
    originalAttempt.taskId = 'mail-task'; originalAttempt.status = 'reserved'; originalAttempt.threadId = 'fox-thread'; originalAttempt.operationKey = 'mail-operation';
    originalAttempt.queueId = null; originalAttempt.requestId = null; originalAttempt.turnId = null; originalAttempt.sentAt = null; originalAttempt.leaseToken = null;
    originalAttempt.snapshot.task = structuredClone(message); originalAttempt.snapshot.member = structuredClone(state.members[0]);
    const row = state.outbox[0];
    row.id = 'mail-outbox'; row.kind = 'message'; row.taskId = 'mail-task'; row.attemptId = 'attempt'; row.operationKey = 'mail-operation';
    row.text = 'Send a note'; row.status = 'pending'; row.threadId = 'fox-thread'; row.queueId = null; row.requestId = null; row.leaseToken = null;
    delete row.deliveryProof;
    state.members[0].status = 'busy';
    state.locks = [];
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 9 });
    const runtime = createRuntime(services, host);

    await runtime.start();

    const saved = repository.read();
    expect(host.deliverInvocations).toBe(1);
    expect(saved.attempts).toHaveLength(1);
    expect(saved.attempts[0]).toMatchObject({ id: 'attempt', operationKey: 'mail-operation', status: 'running' });
    expect(saved.tasks[0]).toMatchObject({ id: 'mail-task', status: 'running', currentAttemptId: 'attempt' });
    expect(saved.outbox[0]).toMatchObject({ id: 'mail-outbox', status: 'delivered', attemptId: 'attempt' });
    runtime.dispose();
  });

  it('keeps a legacy linked message UNKNOWN when a delivered candidate has mismatched native provenance', async () => {
    const state = runningState();
    const message = task({ id: 'mail-task', kind: 'message', name: 'Member mail', status: 'running', writeResource: null, currentAttemptId: null, attemptIds: [] });
    state.tasks = [message]; state.attempts = []; state.locks = [];
    state.outbox = [outbox({ id: 'mail-outbox', kind: 'message', taskId: 'mail-task', attemptId: null, recipientId: 'fox', operationKey: 'mail-operation', status: 'sending', threadId: 'fox-thread', requestId: null, queueId: null, cursorBefore: 9, leaseToken: 'mail-lease' })];
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 9 });
    host.reconciliations.set('mail-operation', { status: 'delivered', receipt: { threadId: 'fox-thread', queueId: null, requestId: 'copied-request', turnId: 'copied-turn', proof: { kind: 'request_sequence', threadId: 'fox-thread', messageSequence: 5, requestId: 'copied-request', turnId: 'copied-turn' } } });
    const runtime = createRuntime(services, host);

    await runtime.start();

    const saved = repository.read();
    expect(host.deliverInvocations).toBe(0);
    expect(saved.outbox[0]).toMatchObject({ status: 'delivery_unknown', leaseToken: 'mail-lease' });
    expect(saved.outbox[0].deliveryProof).toBeUndefined();
    expect(saved.tasks[0]).toMatchObject({ status: 'blocked', waitReason: { code: 'delivery_unknown' } });
    expect(saved.attempts).toHaveLength(0);
    runtime.dispose();
  });

  it('U04.03 never retries or releases resources for delivery_unknown', async () => {
    const state = runningState();
    state.outbox[0].status = 'delivery_unknown';
    state.attempts[0].status = 'delivery_unknown';
    state.tasks[0].status = 'blocked';
    state.tasks[0].waitReason = { code: 'delivery_unknown', message: 'Uncertain delivery', relatedIds: ['attempt'] };
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'busy', cursor: 1 });
    const runtime = createRuntime(services, host);

    await runtime.start();
    await runtime.tick();

    expect(host.deliveries).toHaveLength(0);
    expect(repository.read().outbox[0].status).toBe('delivery_unknown');
    expect(repository.read().attempts[0].status).toBe('delivery_unknown');
    expect(repository.read().tasks[0].waitReason?.code).toBe('delivery_unknown');
    expect(repository.read().tasks[0].nextAttemptOrigin).toBeUndefined();
    expect(repository.read().attempts).toHaveLength(1);
    expect(repository.read().locks).toHaveLength(1);
    expect(repository.read().members[0].status).toBe('busy');
    runtime.dispose();
  });

  it('H02 refuses confirm_absent after a current worker report arrives during reconciliation', async () => {
    const state = runningState();
    state.outbox[0].status = 'delivery_unknown'; state.outbox[0].leaseToken = null;
    state.attempts[0].status = 'delivery_unknown'; state.attempts[0].leaseToken = null;
    state.tasks[0].status = 'blocked';
    state.tasks[0].waitReason = { code: 'delivery_unknown', message: 'Delivery is uncertain.', relatedIds: ['attempt'] };
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    const reportResult = { outcome: 'succeeded' as const, summary: 'Worker result', evidence: [], checks: [] };
    const worker = { kind: 'worker' as const, userId: 'fox-agent', projectId: 'project', threadId: 'fox-thread', canManage: false, environmentIds: ['environment'], resourceRoots: ['/project'] };
    host.beforeReconcile = async () => {
      repository.transaction((current) => { current.tasks[0].status = 'running'; current.attempts[0].status = 'running'; });
      await createCollaborationService(services).execute({ type: 'attempt.report', input: { teamId: 'team', attemptId: 'attempt', result: reportResult } }, worker);
      return { status: 'unknown', reason: 'No history/queue match; delivery may still be in flight.' };
    };
    const runtime = createRuntime(services, host);

    const result = await runtime.reconcile('implementation', { teamId: 'team', taskId: 'implementation', resolution: 'confirm_absent', confirmed: true });

    expect(result).toEqual({ status: 'unknown', reason: 'No history/queue match; delivery may still be in flight.' });
    const saved = repository.read();
    expect(saved.tasks[0]).toMatchObject({ status: 'succeeded', result: reportResult });
    expect(saved.attempts[0]).toMatchObject({ status: 'succeeded', turnEnded: false, result: reportResult });
    expect(saved.outbox.find((item) => item.kind === 'assignment')?.status).toBe('delivery_unknown');
    expect(saved.attempts).toHaveLength(1);
    expect(saved.locks).toHaveLength(1);
    runtime.dispose();
  });

  it('H03 confirmed absence during pause remains dispatchable after public resume', async () => {
    const state = runningState();
    state.teams[0].status = 'paused';
    state.tasks[0].status = 'blocked';
    state.tasks[0].waitReason = { code: 'delivery_unknown', message: 'Delivery is uncertain.', relatedIds: ['attempt'] };
    state.attempts[0].status = 'delivery_unknown';
    state.outbox[0].status = 'delivery_unknown';
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 9 });
    host.reconciliations.set(state.outbox[0].operationKey, { status: 'absent', proof: { kind: 'never_dispatched', source: 'host_verified_absence', outboxId: state.outbox[0].id, operationKey: state.outbox[0].operationKey } });
    const runtime = createRuntime(services, host);
    await runtime.start();

    const result = await runtime.reconcile('implementation', { teamId: 'team', taskId: 'implementation', resolution: 'confirm_absent', confirmed: true });
    expect(result).toEqual({ status: 'confirmed_absent' });
    const afterConfirmation = repository.read();
    expect(afterConfirmation.tasks[0].status).toBe('dispatching');
    expect(afterConfirmation.tasks[0].waitReason?.code).toBe('paused');
    expect(afterConfirmation.attempts).toHaveLength(1);
    expect(afterConfirmation.attempts[0].status).toBe('reserved');
    expect(afterConfirmation.outbox[0].status).toBe('pending');
    expect(afterConfirmation.locks).toHaveLength(1);

    const team = repository.read().teams[0];
    await createDomainService(services).execute({ type: 'team.resume', input: { requestKey: 'resume-after-absence', teamId: team.id, expectedPlanVersion: team.planVersion } }, actor);
    await runtime.tick();

    const saved = repository.read();
    expect(saved.attempts).toHaveLength(1);
    expect(saved.outbox[0].status).toBe('delivered');
    expect(saved.attempts[0].status).toBe('running');
    expect(saved.tasks[0].status).toBe('running');
    expect(saved.tasks[0].waitReason).toBeNull();
    expect(host.deliverInvocations).toBe(1);
    runtime.dispose();
  });

  it('U04.05 retries a delivery-unknown attempt only after explicit absence confirmation', async () => {
    const state = runningState();
    state.outbox[0].status = 'delivery_unknown';
    state.attempts[0].status = 'delivery_unknown';
    state.tasks[0].status = 'blocked';
    state.tasks[0].waitReason = { code: 'delivery_unknown', message: 'Confirmation missing', relatedIds: ['attempt'] };
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.reconciliations.set(state.outbox[0].operationKey, { status: 'absent', proof: { kind: 'never_dispatched', source: 'host_verified_absence', outboxId: state.outbox[0].id, operationKey: state.outbox[0].operationKey } });
    const runtime = createRuntime(services, host);

    const result = await runtime.reconcile('implementation', { teamId: 'team', taskId: 'implementation', resolution: 'confirm_absent', confirmed: true });

    expect(result).toEqual({ status: 'confirmed_absent' });
    expect(host.deliveries).toHaveLength(1);
    expect(repository.read().outbox[0].status).toBe('delivered');
    expect(repository.read().attempts[0].status).toBe('queued');
    expect(repository.read().attempts).toHaveLength(1);
    expect(repository.read().attempts[0].id).toBe(state.attempts[0].id);
    expect(repository.read().tasks[0].nextAttemptOrigin).toBeUndefined();
    runtime.dispose();
  });

  it('U04.05 releases held resources after explicit confirmation of the exact ended turn', async () => {
    const state = runningState();
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.reconciliations.set(state.outbox[0].operationKey, { status: 'delivered', receipt: { threadId: 'fox-thread', queueId: null, requestId: 'request', turnId: 'turn', proof: { kind: 'request_sequence', threadId: 'fox-thread', messageSequence: 1, requestId: 'request', turnId: 'turn' } }, ended: true });
    const runtime = createRuntime(services, host);
    await runtime.start();
    host.reconcile = async (row) => {
      host.emit({ type: 'ended', threadId: 'fox-thread', requestId: 'request', turnId: 'turn', outcome: 'failed', error: 'Provider refused.' });
      return { status: 'delivered', receipt: { threadId: 'fox-thread', queueId: null, requestId: 'request', turnId: 'turn', proof: { kind: 'request_sequence', threadId: 'fox-thread', messageSequence: row.cursorBefore + 1, requestId: 'request', turnId: 'turn' } }, ended: true };
    };

    const result = await runtime.reconcile('implementation', { teamId: 'team', taskId: 'implementation', resolution: 'confirm_ended', confirmed: true });

    expect(result).toEqual({ status: 'confirmed_ended' });
    expect(repository.read().attempts[0].turnEnded).toBe(true);
    expect(repository.read().locks).toHaveLength(0);
    expect(repository.read().members[0].status).toBe('ready');
    runtime.dispose();
  });

  it('U04.05/R11 keeps the exact attempt unresolved when confirm_ended has no admitted terminal event', async () => {
    const state = runningState();
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.reconciliations.set(state.outbox[0].operationKey, { status: 'delivered', receipt: { threadId: 'fox-thread', queueId: null, requestId: 'request', turnId: 'turn', proof: { kind: 'request_sequence', threadId: 'fox-thread', messageSequence: 1, requestId: 'request', turnId: 'turn' } }, ended: true });
    const runtime = createRuntime(services, host);

    const result = await runtime.reconcile('implementation', { teamId: 'team', taskId: 'implementation', resolution: 'confirm_ended', confirmed: true });

    expect(result).toEqual({ status: 'terminal_outcome_unknown' });
    const saved = repository.read();
    expect(saved.tasks[0].status).toBe('blocked');
    expect(saved.attempts[0]).toMatchObject({ status: 'running', turnEnded: false });
    expect(saved.locks).toHaveLength(1);
    expect(saved.events.some((event) => event.type === 'attempt.terminal_outcome_unknown')).toBe(true);
    expect(host.deliveries).toHaveLength(0);
    runtime.dispose();
  });

  it('U04.05 does not resend after an unconfirmed absence result', async () => {
    const state = runningState();
    state.outbox[0].status = 'delivery_unknown';
    state.attempts[0].status = 'delivery_unknown';
    const { services } = makeServices(state);
    const host = new FakeHost();
    host.reconciliations.set(state.outbox[0].operationKey, { status: 'absent', proof: { kind: 'never_dispatched', source: 'host_verified_absence', outboxId: state.outbox[0].id, operationKey: state.outbox[0].operationKey } });
    const runtime = createRuntime(services, host);

    const result = await runtime.reconcile('implementation', { teamId: 'team', taskId: 'implementation', resolution: 'confirm_absent' });

    expect(result).toMatchObject({ status: 'absent' });
    expect(host.deliveries).toHaveLength(0);
    runtime.dispose();
  });

  it('U04.04 releases a recovered active attempt only after the host admits its exact end event', async () => {
    const state = runningState();
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 15 });
    host.reconcile = async (row) => {
      host.emit({ type: 'ended', threadId: 'fox-thread', requestId: 'request', turnId: 'turn', outcome: 'failed', error: 'Provider refused.' });
      return { status: 'delivered', receipt: { threadId: 'fox-thread', queueId: null, requestId: 'request', turnId: 'turn', proof: { kind: 'request_sequence', threadId: 'fox-thread', messageSequence: row.cursorBefore + 1, requestId: 'request', turnId: 'turn' } }, ended: true };
    };
    const runtime = createRuntime(services, host);

    await runtime.start();

    expect(repository.read().attempts[0].turnEnded).toBe(true);
    expect(repository.read().attempts[0].status).toBe('failed');
    expect(repository.read().locks).toHaveLength(0);
    expect(repository.read().members[0].status).toBe('ready');
    expect(host.deliveries).toHaveLength(0);
    runtime.dispose();
  });

  it('recovers an early end after the exact request sequence binds its missing request ID', async () => {
    const state = runningState();
    state.attempts[0].requestId = null;
    state.attempts[0].turnId = null;
    state.outbox[0].requestId = null;
    state.outbox[0].deliveryProof = { kind: 'request_sequence', threadId: 'fox-thread', messageSequence: 1 };
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 15 });
    host.reconcile = async (row) => {
      host.emit({ type: 'started', threadId: 'fox-thread', requestId: 'recovered-request', turnId: 'turn' });
      host.emit({ type: 'ended', threadId: 'fox-thread', requestId: 'recovered-request', turnId: 'turn', outcome: 'failed', error: 'Provider refused.' });
      return { status: 'delivered', receipt: { threadId: 'fox-thread', queueId: null, requestId: 'recovered-request', turnId: 'turn', proof: { kind: 'request_sequence', threadId: 'fox-thread', messageSequence: row.cursorBefore + 1, requestId: 'recovered-request', turnId: 'turn' } }, ended: true };
    };
    const runtime = createRuntime(services, host);

    await runtime.start();

    expect(repository.read().attempts[0].turnEnded).toBe(true);
    expect(repository.read().attempts[0].requestId).toBe('recovered-request');
    expect(repository.read().attempts[0].status).toBe('failed');
    runtime.dispose();
  });

  it('clears a stale cancellation-request error after an exact completed event', async () => {
    const state = runningState();
    state.attempts[0].error = 'cancel_requested';
    state.attempts[0].result = { outcome: 'succeeded', summary: 'typed report', evidence: [], checks: [] };
    state.tasks[0].result = structuredClone(state.attempts[0].result);
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 15 });
    host.reconcile = async (row) => {
      host.emit({ type: 'ended', threadId: 'fox-thread', requestId: 'request', turnId: 'turn', outcome: 'completed' });
      return { status: 'delivered', receipt: { threadId: 'fox-thread', queueId: null, requestId: 'request', turnId: 'turn', proof: { kind: 'request_sequence', threadId: 'fox-thread', messageSequence: row.cursorBefore + 1, requestId: 'request', turnId: 'turn' } }, ended: true };
    };
    const runtime = createRuntime(services, host);

    await runtime.start();

    expect(repository.read().attempts[0].status).toBe('succeeded');
    expect(repository.read().attempts[0].error).toBeNull();
    runtime.dispose();
  });

  it('does not infer success for a legacy message outbox from ended=true without an exact outcome event', async () => {
    const state = runningState();
    const message = task({ id: 'mail', kind: 'message', status: 'running', writeResource: null, currentAttemptId: null, attemptIds: [] });
    state.tasks = [message];
    state.attempts = [];
    state.locks = [];
    state.outbox = [outbox({ id: 'mail-outbox', kind: 'message', taskId: 'mail', attemptId: null, operationKey: 'mail-op', status: 'delivered', threadId: 'fox-thread', queueId: null, requestId: 'mail-request' })];
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'busy', cursor: 15 });
    host.reconciliations.set('mail-op', { status: 'delivered', receipt: { threadId: 'fox-thread', queueId: null, requestId: 'mail-request', turnId: 'mail-turn', proof: { kind: 'request_sequence', threadId: 'fox-thread', messageSequence: 1, requestId: 'mail-request', turnId: 'mail-turn' } }, ended: true });
    const runtime = createRuntime(services, host);

    await runtime.start();

    expect(repository.read().tasks[0].status).toBe('blocked');
    expect(repository.read().tasks[0].waitReason?.code).toBe('delivery_unknown');
    expect(repository.read().tasks[0].waitReason?.message).toContain('terminal outcome');
    expect(repository.read().events.some((event) => event.type === 'message.terminal_outcome_unknown')).toBe(true);
    expect(repository.read().attempts).toHaveLength(0);
    runtime.dispose();
  });

  it('U04.06 serializes concurrent ticks and repeated starts', async () => {
    const state = runningState();
    state.members[0].threadId = null; state.members[0].status = 'ready';
    state.tasks[0].status = 'ready'; state.tasks[0].currentAttemptId = null; state.tasks[0].attemptIds = [];
    state.attempts = []; state.outbox = []; state.locks = [];
    const { services } = makeServices(state);
    const host = new FakeHost();
    let release!: () => void;
    let entered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    host.beforeDeliver = async () => { entered(); await gate; };
    const runtime = createRuntime(services, host, { intervalMs: 60_000 });

    const first = runtime.start();
    await enteredPromise;
    const second = runtime.start();
    const third = runtime.tick();
    expect(host.deliverInvocations).toBe(1);
    release();
    await Promise.all([first, second, third]);
    expect(host.deliverInvocations).toBe(1);
    expect(host.listeners.size).toBe(1);
    runtime.dispose();
    expect(host.listeners.size).toBe(0);
  });

  it('U03.07 holds member and write lock after timeout until matching end is confirmed', async () => {
    const state = runningState();
    state.attempts[0].deadlineAt = NOW + 50;
    const { services, repository, clock } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'busy', cursor: 10 });
    host.threads.set('captain-thread', { id: 'captain-thread', projectId: 'project', environmentId: null, status: 'idle', cursor: 4 });
    const runtime = createRuntime(services, host);
    await runtime.start();

    clock.advance(51);
    await runtime.tick();
    expect(repository.read().attempts[0].status).toBe('timed_out');
    expect(repository.read().attempts).toHaveLength(1);
    expect(repository.read().tasks[0].nextAttemptOrigin).toBeUndefined();
    expect(repository.read().members[0].status).toBe('busy');
    expect(repository.read().locks).toHaveLength(1);
    expect(repository.read().outbox.some((row) => row.kind === 'notification')).toBe(true);

    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 11 });
    host.emit({ type: 'ended', threadId: 'fox-thread', requestId: 'request', turnId: 'turn', outcome: 'failed', error: 'timed out turn ended' });
    await runtime.tick();
    expect(repository.read().attempts[0].turnEnded).toBe(true);
    expect(repository.read().attempts).toHaveLength(1);
    expect(repository.read().tasks[0].nextAttemptOrigin).toBeUndefined();
    expect(repository.read().locks).toHaveLength(0);
    expect(repository.read().members[0].status).toBe('ready');
    runtime.dispose();
  });

  it('U03.08 leaves team stopping and resources held when exact cancellation is unsupported', async () => {
    const state = runningState();
    state.teams[0].status = 'stopping';
    state.tasks[0].status = 'cancelled';
    state.tasks[0].waitReason = { code: 'stopped', message: 'Stop requested', relatedIds: ['team'] };
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.cancelResult = 'unsupported';
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'busy', cursor: 2 });
    const runtime = createRuntime(services, host);

    await runtime.start();
    await runtime.tick();

    expect(host.cancellations).toEqual(['attempt']);
    expect(repository.read().teams[0].status).toBe('stopping');
    expect(repository.read().attempts[0].turnEnded).toBe(false);
    expect(repository.read().locks).toHaveLength(1);
    expect(repository.read().members[0].status).toBe('busy');
    runtime.dispose();
  });

  it('U03.08 cancels a reservation locally before any BB call', async () => {
    const { services, repository } = makeServices(activeState());
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 0 });
    const publish = host.publish.bind(host);
    let faults = 0;
    host.publish = (teamId, cursor) => { publish(teamId, cursor); if (repository.read().attempts.some(item => item.status === 'reserved')) { faults += 1; throw new Error('External publish fault after prepared origin commit'); } };
    const runtime = createRuntime(services, host);
    await runtime.tick();
    host.publish = publish;
    const before = repository.readWithProofs();
    expect(faults).toBe(1);
    expect(before.state.attempts).toHaveLength(1);
    const attempt = before.state.attempts[0]!;
    const operation = before.state.outbox.find(item => item.kind === 'assignment' && item.attemptId === attempt.id)!;
    expect(before.state.tasks[0]?.currentAttemptId).toBe(attempt.id);
    expect(before.state.locks).toHaveLength(1);
    expect(JSON.parse(before.proofs.latest('assignment-origin', operation.id)!.body)).toMatchObject({ attemptId: attempt.id, operationKey: attempt.operationKey, frameDigest: assignmentFrameDigest(attempt), phase: { kind: 'prepared' } });
    expect(host.deliverInvocations).toBe(0);
    await createDomainService(services).execute({ type: 'team.stop', input: { teamId: before.state.teams[0]!.id, expectedPlanVersion: before.state.teams[0]!.planVersion, requestKey: 'stop-actual-prepared-origin' } }, actor);
    try {
      await runtime.start();
      const saved = repository.readWithProofs();
      expect(host.cancellations).toHaveLength(0);
      expect(host.deliveries).toHaveLength(0);
      expect(host.deliverInvocations).toBe(0);
      expect(saved.state.attempts).toHaveLength(1);
      expect(saved.state.attempts[0]).toMatchObject({ id: attempt.id, status: 'cancelled', turnEnded: false, turnId: null, result: null, noTurnSettlement: { kind: 'never_dispatched', source: 'local_pending', outboxId: operation.id, operationKey: operation.operationKey } });
      expect(saved.state.attempts[0]?.snapshot).toEqual(attempt.snapshot);
      expect(saved.state.tasks[0]?.currentAttemptId).toBe(attempt.id);
      expect(saved.state.outbox.find(item => item.id === operation.id)?.status).toBe('cancelled');
      expect(JSON.parse(saved.proofs.latest('assignment-origin', operation.id)!.body)).toMatchObject({ frameDigest: assignmentFrameDigest(attempt), phase: { kind: 'closed-unsent', proof: { source: 'local_pending' } } });
      expect(saved.state.events.some(event => event.type === 'attempt.ended')).toBe(false);
      expect(saved.state.locks).toHaveLength(0);
      expect(saved.state.members[0]?.status).toBe('ready');
    } finally { runtime.dispose(); }
  });  it('does not retain a legacy spawn binding without an SDK receipt', async () => {
    const state = runningState();
    const candidateThreadId = 'copied-metadata-thread';
    state.tasks[0].status = 'blocked';
    state.attempts[0].status = 'delivery_unknown';
    state.attempts[0].threadId = candidateThreadId;
    state.attempts[0].snapshot.member.threadId = null;
    state.attempts[0].queueId = null;
    state.attempts[0].requestId = null;
    state.attempts[0].turnId = null;
    state.outbox[0].status = 'delivery_unknown';
    state.outbox[0].threadId = candidateThreadId;
    state.outbox[0].queueId = null;
    state.outbox[0].requestId = null;
    state.members[0].threadId = candidateThreadId;
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.beforeReconcile = () => ({ status: 'unknown', reason: 'No persisted SDK receipt proves this legacy binding.' });
    const runtime = createRuntime(services, host);

    await runtime.start();

    const saved = repository.read();
    expect(saved.outbox[0].status).toBe('delivery_unknown');
    expect(saved.attempts[0].status).toBe('delivery_unknown');
    expect(saved.outbox[0].threadId).toBeNull();
    expect(saved.attempts[0].threadId).toBeNull();
    expect(saved.members[0].threadId).toBeNull();
    expect(saved.locks).toHaveLength(1);
    expect(host.deliverInvocations).toBe(0);
    runtime.dispose();
  });

  it('N04 settles a verified never-dispatched cancellation without inventing a worker end', async () => {
    const state = runningState();
    state.tasks[0].status = 'cancelled';
    state.attempts[0].status = 'sending';
    state.attempts[0].sentAt = null;
    state.attempts[0].requestId = null;
    state.attempts[0].queueId = null;
    state.attempts[0].turnId = null;
    state.outbox[0].status = 'sending';
    state.outbox[0].requestId = null;
    state.outbox[0].queueId = null;
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 0 });
    host.reconciliations.set(state.outbox[0].operationKey, { status: 'absent', proof: { kind: 'never_dispatched', source: 'host_verified_absence', outboxId: state.outbox[0].id, operationKey: state.outbox[0].operationKey } });
    const runtime = createRuntime(services, host);

    await runtime.start();

    const saved = repository.read();
    expect(saved.outbox[0]).toMatchObject({ status: 'cancelled', error: 'cancelled_before_delivery' });
    expect(saved.attempts[0]).toMatchObject({ status: 'cancelled', turnEnded: false, turnId: null, result: null, noTurnSettlement: { kind: 'never_dispatched', source: 'host_verified_absence', outboxId: state.outbox[0].id, operationKey: state.outbox[0].operationKey } });
    expect(saved.events.some((event) => event.type === 'attempt.ended')).toBe(false);
    expect(saved.events.some((event) => event.type === 'attempt.cancelled_before_delivery')).toBe(true);
    expect(saved.locks).toHaveLength(0);
    expect(saved.members[0].status).toBe('ready');
    expect(host.deliveries).toHaveLength(0);
    runtime.dispose();
  });

  it.each(['assignment', 'message', 'notification'] as const)('N02 preserves a late receipt under its current lease across two dispatchers: %s', async (kind) => {
    const state = stateForRecoveryDelivery(kind);
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    const threadId = kind === 'notification' ? 'captain-thread' : 'fox-thread';
    host.threads.set(threadId, { id: threadId, projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 7 });
    host.beforeReconcile = () => ({ status: 'unknown', reason: 'No match while the original SDK delivery may still be in flight.' });

    let signalDeliveryStarted!: () => void;
    const deliveryStarted = new Promise<void>((resolve) => { signalDeliveryStarted = resolve; });
    let releaseDelivery!: () => void;
    const deliveryBarrier = new Promise<void>((resolve) => { releaseDelivery = resolve; });
    host.beforeDeliver = async () => {
      if (host.deliverInvocations === 1) {
        signalDeliveryStarted();
        await deliveryBarrier;
      }
    };
    const first = createRuntime(services, host);
    const second = createRuntime(services, host);
    let firstFailure: unknown = null;
    const firstStart = first.start().catch((error: unknown) => { firstFailure = error; });
    let recoverySnapshot: ReturnType<typeof repository.read> | null = null;
    let leaseBeforeRecovery: string | null = null;
    let attemptLeaseBeforeRecovery: string | null = null;

    try {
      const started = await Promise.race([deliveryStarted.then(() => 'delivery_started'), firstStart.then(() => 'start_finished')]);
      expect(started).toBe('delivery_started');
      const inFlight = repository.read();
      leaseBeforeRecovery = inFlight.outbox[0].leaseToken;
      attemptLeaseBeforeRecovery = inFlight.attempts.find((attempt) => attempt.id === inFlight.outbox[0].attemptId)?.leaseToken ?? null;
      expect(inFlight.outbox[0].status).toBe('sending');
      expect(leaseBeforeRecovery).not.toBeNull();
      if (kind !== 'notification') expect(attemptLeaseBeforeRecovery).not.toBeNull();

      await second.start();
      const recovered = repository.read();
      recoverySnapshot = recovered;
      expect(host.deliverInvocations).toBe(1);
      expect(recovered.outbox[0].status).toBe('delivery_unknown');
      expect(recovered.attempts.find((attempt) => attempt.id === recovered.outbox[0].attemptId)?.leaseToken ?? null).toBe(attemptLeaseBeforeRecovery);
    } finally {
      releaseDelivery();
      await firstStart;
      first.dispose();
      second.dispose();
    }

    expect(firstFailure).toBeNull();
    expect(host.deliverInvocations).toBe(1);
    expect(host.deliveries).toHaveLength(1);
    expect(recoverySnapshot?.outbox[0].leaseToken).toBe(leaseBeforeRecovery);
    const saved = repository.read();
    expect(saved.outbox[0]).toMatchObject({ status: 'delivered', threadId, requestId: 'request-1', leaseToken: null });
    expect(saved.outbox[0].deliveryProof).toEqual({ kind: 'request_sequence', threadId, messageSequence: saved.outbox[0].cursorBefore + 1, requestId: 'request-1', turnId: 'turn-1' });
    if (kind === 'assignment') {
      expect(saved.attempts[0]).toMatchObject({ status: 'running', turnEnded: false, leaseToken: null });
      expect(saved.tasks[0]).toMatchObject({ status: 'running', currentAttemptId: saved.attempts[0].id });
      expect(saved.members[0].threadId).toBe(threadId);
      expect(saved.locks).toHaveLength(1);
    } else if (kind === 'message') {
      expect(saved.attempts).toHaveLength(1);
      expect(saved.attempts[0]).toMatchObject({ status: 'running', turnEnded: false, leaseToken: null });
      expect(saved.tasks[0]).toMatchObject({ status: 'running', currentAttemptId: saved.attempts[0].id });
      expect(saved.members[0].threadId).toBe(threadId);
    } else {
      expect(saved.attempts).toHaveLength(0);
      expect(saved.tasks).toHaveLength(0);
    }
  });

});
