import type { Actor, Services, TaskResult, Team } from '../../src/contracts/index.js';
import { createCollaborationService } from '../../src/collaboration/index.js';
import { createRuntime } from '../../src/runtime/index.js';
import { FakeHost, makeServices } from '../unit/runtime/fakes.js';
import { actor, emptyState, member, task, team } from './state.js';

/** Unit fixture only: these are existing pre-bound prior native profiles, never fresh-spawn evidence. */
export async function producerReviewHarness(output: TaskResult, includePlannedBranches = true, plannedLimits: Partial<Team['limits']> = {}, plannedAttemptIds: readonly string[] = []) {
  const state = emptyState();
  const plannedTeam = team();
  plannedTeam.limits = { ...plannedTeam.limits, ...plannedLimits };
  state.teams = [plannedTeam];
  state.members = [member(), member({ id: 'reviewer', name: 'Reviewer', role: 'reviewer', permissionMode: 'read', threadId: 'review-thread' }), member({ id: 'diagnostician', name: 'Диагност', permissionMode: 'read', threadId: null })];
  state.tasks = [task({ gateId: 'gate-1', reviewRoundId: 'round-1' }), task({ id: 'review-1', kind: 'review', name: 'Review implementation', description: 'Read only review', acceptance: ['Check implementation'], memberId: 'reviewer', writeResource: null, dependencies: [{ kind: 'task', id: 'implementation' }], gateId: 'gate-1', reviewRoundId: 'round-1', status: 'blocked', waitReason: { code: 'review_input', message: 'Waiting for immutable artifact', relatedIds: ['round-1'] } })];
  state.gates = [{ id: 'gate-1', teamId: 'team', implementationTaskId: 'implementation', originalMemberId: 'fox', reviewerId: 'reviewer', status: 'waiting', currentRoundId: 'round-1', maxRepairRounds: plannedTeam.limits.repairRounds }];
  state.rounds = [{ id: 'round-1', teamId: 'team', gateId: 'gate-1', number: 1, implementationTaskId: 'implementation', reviewTaskId: 'review-1', repairTaskId: null, artifact: null, verdict: null, findings: [], nextRoundId: null }];
  const context = makeServices(state);
  let attemptNumber = 0;
  let id = 0;
  const services: Services = { ...context.services, ids: { next(prefix) {
    if (prefix === 'attempt') { attemptNumber += 1; if (plannedAttemptIds[attemptNumber - 1]) return plannedAttemptIds[attemptNumber - 1]!; return attemptNumber === 1 ? 'attempt' : attemptNumber === 2 ? 'review-attempt' : 'produced-attempt-' + attemptNumber; }
    return 'produced-' + prefix + '-' + ++id;
  } } };
  const host = new FakeHost();
  host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 0, pendingDelivery: false });
  host.threads.set('review-thread', { id: 'review-thread', projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 0, pendingDelivery: false });
  host.beforeDeliver = request => {
    if (request.threadId) host.threads.set(request.threadId, { id: request.threadId, projectId: request.team.projectId, environmentId: request.member?.environmentId ?? null, status: 'busy', cursor: request.cursorBefore + 1, pendingDelivery: false });
  };
  const runtime = createRuntime(services, host, { intervalMs: 600_000 });
  const collaboration = createCollaborationService(services);
  try {
    await runtime.start();
    const source = context.repository.read().attempts.find(attempt => attempt.id === 'attempt');
    if (!source?.threadId || !source.requestId || !source.turnId) throw new Error('Actual producer runtime did not return its pre-bound request receipt');
    const sourceActor: Actor = { ...actor, kind: 'worker', canManage: false, threadId: source.threadId };
    await collaboration.execute({ type: 'attempt.report', input: { teamId: 'team', attemptId: source.id, result: output } }, sourceActor);
    host.threads.set(source.threadId, { id: source.threadId, projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 3, pendingDelivery: false });
    host.emit({ type: 'ended', threadId: source.threadId, requestId: source.requestId, turnId: source.turnId, outcome: 'completed' });
    await runtime.tick();
    const produced = context.repository.read();
    const review = produced.tasks.find(task => task.id === 'review-1');
    if (output.outcome === 'succeeded' && output.artifact !== undefined) {
      if (review?.currentAttemptId !== 'review-attempt') throw new Error('Actual readonly review dispatch did not follow the real source report');
    } else if (review?.currentAttemptId !== null) throw new Error('Unproduced output must not dispatch a readonly review');
    const report = (attemptId: string, result: TaskResult) => {
      const attempt = context.repository.read().attempts.find(item => item.id === attemptId);
      if (!attempt?.threadId) throw new Error('Produced report target lacks its real native binding');
      const worker: Actor = { ...actor, kind: 'worker', canManage: false, threadId: attempt.threadId };
      return collaboration.execute({ type: 'attempt.report', input: { teamId: 'team', attemptId, result } }, worker);
    };
    // Remaining tasks are planned inputs, added only after the actual source/reviewer history exists.
    const addPlannedBranches = () => context.repository.transaction(current => {
      current.tasks.push(task({ id: 'consumer', name: 'Consumer', memberId: 'diagnostician', status: 'blocked', dependencies: [{ kind: 'task', id: 'implementation' }], writeResource: null, waitReason: { code: 'dependency', message: 'Waiting for implementation', relatedIds: ['implementation'] } }));
      current.tasks.push(task({ id: 'gate-consumer', kind: 'work', name: 'Gate consumer', description: 'Wait for review', acceptance: ['Gate approved'], memberId: 'diagnostician', writeResource: null, dependencies: [{ kind: 'gate', id: 'gate-1' }], status: 'blocked', waitReason: { code: 'dependency', message: 'Waiting for review gate', relatedIds: ['gate-1'] } }));
      current.tasks.push(task({ id: 'independent', kind: 'work', name: 'Independent branch', description: 'Runs separately', memberId: 'diagnostician', writeResource: null, status: 'ready' }));
    });
    if (includePlannedBranches) addPlannedBranches();
    const dispatch = async () => {
      const dispatcher = createRuntime(services, host, { intervalMs: 600_000 });
      try { await dispatcher.start(); } finally { dispatcher.dispose(); }
    };
    const settle = async (attemptId: string) => {
      const observer = createRuntime(services, host, { intervalMs: 600_000 });
      try {
        await observer.start();
        const owned = context.repository.read().attempts.find(attempt => attempt.id === attemptId);
        if (!owned?.threadId || !owned.requestId || !owned.turnId) throw new Error('Actual produced owner has no correlated native request');
        host.threads.set(owned.threadId, { id: owned.threadId, projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 9, pendingDelivery: false });
        host.emit({ type: 'ended', threadId: owned.threadId, requestId: owned.requestId, turnId: owned.turnId, outcome: 'completed' });
        await observer.tick();
      } finally { observer.dispose(); }
    };
    const continueReview = async (reviewResult: TaskResult) => {
      await report('review-attempt', reviewResult);
      await settle('review-attempt');
      const requested = context.repository.read();
      const decision = requested.decisions.find(item => item.status === 'open');
      if (!decision?.continuationTarget) throw new Error('Actual review did not ask for its current decision');
      await collaboration.execute({ type: 'decision.answer', input: { teamId: 'team', decisionId: decision.id, answer: 'Continue', requestKey: 'actual-current-review-continuation' } }, actor);
      const continued = context.repository.read();
      const current = continued.rounds.find(item => item.id === continued.gates[0]!.currentRoundId)!;
      return { decisionId: decision.id, gateId: current.gateId, roundId: current.id, originRoundId: decision.continuationTarget.roundId, originReviewId: 'review-1', childId: current.reviewTaskId };
    };
    const automaticRepair = async (reviewResult: TaskResult, sourceResult: TaskResult) => {
      const before = context.repository.read();
      const round = before.rounds.find(item => item.id === before.gates[0]!.currentRoundId)!;
      const reviewAttemptId = before.tasks.find(item => item.id === round.reviewTaskId)?.currentAttemptId;
      if (!reviewAttemptId) throw new Error('Actual current reviewer has not been dispatched');
      await report(reviewAttemptId, reviewResult);
      await settle(reviewAttemptId);
      const next = context.repository.read();
      const nextRound = next.rounds.find(item => item.id === next.gates[0]!.currentRoundId)!;
      const repairAttemptId = next.tasks.find(item => item.id === nextRound.repairTaskId)?.currentAttemptId;
      if (!repairAttemptId) throw new Error('Actual automatic repair has not been dispatched: ' + JSON.stringify({ rounds: next.rounds, tasks: next.tasks.map(task => ({ id: task.id, kind: task.kind, status: task.status, memberId: task.memberId, reviewRoundId: task.reviewRoundId, waitReason: task.waitReason })) }));
      await report(repairAttemptId, sourceResult);
      await settle(repairAttemptId);
    };
    return { ...context, services, host, settle, dispatch, continueReview, automaticRepair, addPlannedBranches, collaboration, service: collaboration, report, state: () => context.repository.read(), replaceState: (next: typeof state) => context.repository.transaction(current => { Object.assign(current, structuredClone(next)); }), sourceId: source.id, reviewId: review.currentAttemptId };
  } finally { runtime.dispose(); }
}
