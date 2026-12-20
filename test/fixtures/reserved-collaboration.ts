import type { PluginState, Services } from '../../src/contracts/index.js';
import { createCollaborationService } from '../../src/collaboration/index.js';
import { createRuntime } from '../../src/runtime/index.js';
import { FakeHost, makeServices } from '../unit/runtime/fakes.js';
import { emptyState, member, task, team } from './state.js';

/** Planned inputs only. Every assignment/origin/receipt/end is produced in this SAME repository. */
export async function reservedCollaborationHarness(gated = true, spawn = false) {
  const planned = emptyState();
  planned.teams = [team()];
  planned.members = [member({ threadId: spawn ? null : 'fox-thread' })];
  planned.tasks = [task({ gateId: gated ? 'gate-1' : null, reviewRoundId: gated ? 'round-1' : null })];
  if (gated) {
    planned.members.push(member({ id: 'reviewer', name: 'Reviewer', role: 'reviewer', permissionMode: 'read', threadId: 'review-thread' }));
    planned.tasks.push(task({ id: 'review-1', kind: 'review', name: 'Review implementation', description: 'Read only review', acceptance: ['Check implementation'], memberId: 'reviewer', writeResource: null, dependencies: [{ kind: 'task', id: 'implementation' }], gateId: 'gate-1', reviewRoundId: 'round-1', status: 'blocked', waitReason: { code: 'review_input', message: 'Waiting for immutable artifact', relatedIds: ['round-1'] } }));
    planned.gates = [{ id: 'gate-1', teamId: 'team', implementationTaskId: 'implementation', originalMemberId: 'fox', reviewerId: 'reviewer', status: 'waiting', currentRoundId: 'round-1', maxRepairRounds: 2 }];
    planned.rounds = [{ id: 'round-1', teamId: 'team', gateId: 'gate-1', number: 1, implementationTaskId: 'implementation', reviewTaskId: 'review-1', repairTaskId: null, artifact: null, verdict: null, findings: [], nextRoundId: null }];
  }
  const context = makeServices(planned);
  let attemptNumber = 0, id = 0;
  const services: Services = { ...context.services, ids: { next(prefix) {
    if (prefix === 'attempt') return ++attemptNumber === 1 ? 'attempt' : attemptNumber === 2 ? 'attempt-next' : 'actual-attempt-' + attemptNumber;
    return 'reserved-' + prefix + '-' + ++id;
  } } };
  const host = new FakeHost();
  if (spawn) host.spawnThreadId = 'fox-thread';
  if (!spawn) host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 0 });
  host.threads.set('review-thread', { id: 'review-thread', projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 0 });
  host.beforeDeliver = request => {
    if (request.threadId) host.threads.set(request.threadId, { id: request.threadId, projectId: request.team.projectId, environmentId: request.member?.environmentId ?? request.team.environmentId, status: 'busy', cursor: request.cursorBefore + 1 });
  };
  const dispatch = async () => {
    const runtime = createRuntime(services, host, { intervalMs: 600_000 });
    try { await runtime.start(); } finally { runtime.dispose(); }
  };
  await dispatch();
  host.spawnThreadId = undefined;
  const current = context.repository.readWithProofs();
  const actual = current.state.attempts.find(item => item.id === 'attempt');
  const own = current.state.outbox.filter(item => item.kind === 'assignment' && item.attemptId === actual?.id);
  if (!actual || own.length !== 1 || own[0]!.text !== actual.snapshot.text || host.deliverInvocations !== 1 || !current.proofs.get('assignment-origin', own[0]!.id)) throw new Error('Actual reservation/SDK association was not produced');
  if (gated) context.repository.transaction(state => {
    state.members.push(member({ id: 'diagnostician', name: 'Диагност', permissionMode: 'read', threadId: null }));
    state.tasks.push(task({ id: 'consumer', name: 'Consumer', memberId: 'diagnostician', status: 'blocked', dependencies: [{ kind: 'task', id: 'implementation' }], writeResource: null, waitReason: { code: 'dependency', message: 'Waiting for implementation', relatedIds: ['implementation'] } }));
    state.tasks.push(task({ id: 'gate-consumer', kind: 'work', name: 'Gate consumer', description: 'Wait for review', acceptance: ['Gate approved'], memberId: 'diagnostician', writeResource: null, dependencies: [{ kind: 'gate', id: 'gate-1' }], status: 'blocked', waitReason: { code: 'dependency', message: 'Waiting for review gate', relatedIds: ['gate-1'] } }));
    state.tasks.push(task({ id: 'independent', kind: 'work', name: 'Independent branch', description: 'Runs separately', memberId: 'diagnostician', writeResource: null, status: 'ready' }));
  });
  const settle = async (attemptId: string) => {
    const runtime = createRuntime(services, host, { intervalMs: 600_000 });
    try {
      await runtime.start();
      const attempt = context.repository.read().attempts.find(item => item.id === attemptId);
      if (!attempt?.threadId || !attempt.requestId || !attempt.turnId) throw new Error('Actual correlated native request/turn required');
      host.threads.set(attempt.threadId, { id: attempt.threadId, projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 9 });
      host.emit({ type: 'ended', threadId: attempt.threadId, requestId: attempt.requestId, turnId: attempt.turnId, outcome: 'completed' });
      await runtime.tick();
    } finally { runtime.dispose(); }
  };
  return { ...context, services, host, dispatch, settle, service: createCollaborationService(services), state: () => context.repository.read(), replaceState: (next: PluginState) => context.repository.transaction(state => Object.assign(state, structuredClone(next))) };
}
