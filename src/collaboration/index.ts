import type {
  Actor, Artifact, Attempt, Command, CommandHandler, CommandInputs, Decision, ErrorCode, Finding, Json,
  Outbox, PluginState, ReviewGate, ReviewRound, Services, Task, TaskResult, Team, TeamEvent,
} from '../contracts/index.js';
import type { PrivateProofReader, PrivateProofTransaction } from '../contracts/private-proofs.js';
import { AcceptedReportEvidence, knownReportAcceptanceMarker, recordAcceptedReport } from '../domain/accepted-report.js';
import { notificationOperationKey } from '../contracts/index.js';
import { AssignedTaskContext } from '../domain/review-chain-policy.js';
import { resolveDecisionAnswer } from '../domain/decision-answer-policy.js';
import { AcceptedGenericAnswer, GenericRequestIntent, recordGenericDecisionBinding, type GenericAnswerAcceptance } from '../domain/generic-decision.js';

export class CollaborationError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = 'CollaborationError';
    this.code = code;
  }
}

export function createCollaborationService(services: Services): CommandHandler {
  return {
    async execute(command: Command, actor: Actor): Promise<unknown> {
      switch (command.type) {
        case 'attempt.report': return reportAttempt(services, command.input, actor);
        case 'decision.request': return requestDecision(services, command.input, actor);
        case 'decision.answer': return answerDecision(services, command.input, actor);
        case 'message.send': return sendMessage(services, command.input, actor);
        default: throw new CollaborationError('unsupported', 'Command is not handled by the collaboration service');
      }
    },
  };
}

function reportAttempt(services: Services, input: CommandInputs['attempt.report'], actor: Actor): unknown {
  return services.repository.transaction((state, proofs) => {
    const target = findReportTarget(state, input, actor);
    const result = validateTaskResult(input.result);
    const replay = existingReportResult(state, proofs, target.attempt, result);
    if (replay !== null) return replay;
    const task = currentReportTask(state, target.team, target.attempt);
    const context = validateResultForTask(state, task, result, proofs);
    recordAcceptedReport(proofs, target.attempt, result);
    return storeAttemptReport(services, state, target.team, context, target.attempt, result, actor);
  });
}

function findReportTarget(
  state: PluginState, input: CommandInputs['attempt.report'], actor: Actor,
): { team: Team; attempt: Attempt } {
  const attempt = state.attempts.find(item => item.id === input.attemptId);
  const team = state.teams.find(item => item.id === input.teamId);
  if (!attempt || !team || attempt.teamId !== team.id) fail('not_found', 'Attempt or team was not found');
  authorizeWorker(state, team, attempt, actor);
  return { team, attempt };
}

function existingReportResult(state: PluginState, proofs: PrivateProofTransaction, attempt: Attempt, result: TaskResult): { taskId: string; attemptId: string; idempotent: true } | null {
  const accepted = AcceptedReportEvidence.read(proofs, attempt);
  if (accepted.kind === 'invalid') fail('conflict', 'Accepted report proof does not match the immutable assignment');
  if (accepted.kind === 'verified') {
    if (!accepted.evidence.matches(result)) fail('conflict', 'This attempt already has a different accepted result');
    return { taskId: attempt.taskId, attemptId: attempt.id, idempotent: true };
  }
  if (attempt.result === null) {
    if (knownReportAcceptanceMarker(state, attempt)) fail('conflict', 'A prior report was accepted but its original receipt and payload are unavailable');
    return null;
  }
  if (canonical(attempt.result) === canonical(result)) return { taskId: attempt.taskId, attemptId: attempt.id, idempotent: true };
  fail('conflict', 'This attempt already has a different accepted result');
}


function currentReportTask(state: PluginState, team: Team, attempt: Attempt): Task {
  const task = state.tasks.find(item => item.id === attempt.taskId && item.teamId === team.id);
  if (!task) fail('not_found', 'Task was not found');
  if (task.kind === 'message') fail('invalid_state', 'Message tasks do not accept structured reports');
  if (!reportAssignmentMatches(task, team, attempt)) fail('forbidden', 'Attempt assignee or snapshot does not match the current task');
  if (!reportAttemptIsRunning(task, attempt)) fail('conflict', 'Report does not belong to the current running attempt');
  return task;
}

function reportAssignmentMatches(task: Task, team: Team, attempt: Attempt): boolean {
  return task.memberId === attempt.memberId && attempt.snapshot.task.id === task.id && attempt.snapshot.task.teamId === team.id;
}

const REPORTABLE_ATTEMPT_STATUSES = new Set<Attempt['status']>(['sending', 'queued', 'running', 'delivery_unknown', 'timed_out']);
const REPORTABLE_TASK_STATUSES = new Set<Task['status']>(['dispatching', 'running', 'blocked']);

function reportAttemptIsRunning(task: Task, attempt: Attempt): boolean {
  return task.currentAttemptId === attempt.id && !attempt.turnEnded && REPORTABLE_TASK_STATUSES.has(task.status) && REPORTABLE_ATTEMPT_STATUSES.has(attempt.status);
}

function storeAttemptReport(
  services: Services, state: PluginState, team: Team, context: AssignedTaskContext, attempt: Attempt, result: TaskResult, actor: Actor,
): { taskId: string; attemptId: string; idempotent: false } {
  const task = context.task;
  attempt.result = structuredClone(result);
  task.result = structuredClone(result);
  task.updatedAt = services.clock.now();
  applyReportedResult(services, state, team, context, attempt, result, actor);
  attempt.status = result.outcome === 'succeeded' ? 'succeeded' : 'failed';
  attempt.finishedAt = services.clock.now();
  task.status = result.outcome === 'blocked' ? 'blocked' : result.outcome;
  task.waitReason = null;
  const kind = result.outcome === 'blocked' ? 'blocker' : result.outcome === 'failed' ? 'error' : 'result';
  const summary = 'Task ' + task.id + ': ' + kind + ' report recorded.';
  notifyCaptain(services, state, team, kind, task.id, attempt.memberId, attempt.id, summary, reportNextAction(task, result));
  return { taskId: task.id, attemptId: attempt.id, idempotent: false };
}

function applyReportedResult(
  services: Services, state: PluginState, team: Team, context: AssignedTaskContext, attempt: Attempt, result: TaskResult, actor: Actor,
): void {
  if (context.task.kind === 'review') applyReviewResult(services, state, team, context, attempt, result, actor);
  else if (result.outcome === 'succeeded' && context.role.kind !== 'Ungated') bindArtifactToReview(services, state, context, result.artifact ?? null);
}


function requestDecision(services: Services, input: CommandInputs['decision.request'], actor: Actor): unknown {
  return services.repository.transaction((state, proofs) => {
    const team = state.teams.find(item => item.id === input.teamId);
    if (!team) fail('not_found', 'Team was not found');
    const requester = authorizeTeamActor(state, team, actor);
    validateDecisionRequest(input);
    const requesterKey = requester?.id ?? actor.userId;
    const scope = 'decision.request:' + team.id + ':' + actor.kind + ':' + requesterKey;
    const replay = findReceipt(state, input.requestKey, scope, input);
    if (replay !== null) return replay;
    const target = resolveDecisionRequestTarget(state, team, input, actor, requester);
    assertDecisionTaskCanWait(state, team, target.task);
    return recordDecisionRequest(services, state, team, input, actor, requester, target, scope, proofs);
  });
}

type DecisionRequestTarget = { task?: Task; sourceAttempt?: Attempt };

function resolveDecisionRequestTarget(
  state: PluginState, team: Team, input: CommandInputs['decision.request'], actor: Actor,
  requester: PluginState['members'][number] | null,
): DecisionRequestTarget {
  if (actor.kind === 'worker') return resolveWorkerDecisionTarget(state, team, input, actor, requester);
  if (input.taskId === undefined) return {};
  const task = state.tasks.find(item => item.id === input.taskId && item.teamId === team.id);
  if (!task) fail('not_found', 'Task was not found');
  if (isTerminalTask(task.status)) fail('invalid_state', 'A terminal task cannot enter a decision wait');
  const sourceAttempt = task.currentAttemptId === null ? undefined : state.attempts.find(item => item.id === task.currentAttemptId);
  return { task, sourceAttempt };
}

function resolveWorkerDecisionTarget(
  state: PluginState, team: Team, input: CommandInputs['decision.request'], actor: Actor,
  requester: PluginState['members'][number] | null,
): DecisionRequestTarget {
  if (!requester) fail('forbidden', 'Worker identity could not be resolved');
  const sourceAttempt = state.attempts.find(item => isCurrentWorkerAttempt(state, team, actor, requester, item));
  if (!sourceAttempt || (input.taskId !== undefined && input.taskId !== sourceAttempt.taskId)) {
    fail('forbidden', 'A worker may request a decision only for its current attempt');
  }
  authorizeWorker(state, team, sourceAttempt, actor);
  const task = state.tasks.find(item => item.id === sourceAttempt.taskId && item.teamId === team.id);
  if (!task || task.memberId !== requester.id) fail('forbidden', 'Decision task does not match the worker assignment');
  return { task, sourceAttempt };
}

function isCurrentWorkerAttempt(
  state: PluginState, team: Team, actor: Actor, requester: PluginState['members'][number], attempt: Attempt,
): boolean {
  return attempt.teamId === team.id && attempt.memberId === requester.id && attempt.threadId === actor.threadId &&
    attempt.status === 'running' && state.tasks.some(task => task.id === attempt.taskId && task.teamId === team.id && task.currentAttemptId === attempt.id);
}

function assertDecisionTaskCanWait(state: PluginState, team: Team, task: Task | undefined): void {
  if (!task) return;
  assertDecisionGateCanWait(state, team, task);
  assertTaskHasNoOpenDecision(state, team, task);
  assertTaskAcceptsDecisionRequest(task);
}

function assertDecisionGateCanWait(state: PluginState, team: Team, task: Task): void {
  const gate = task.gateId === null ? undefined : state.gates.find(item => item.id === task.gateId && item.teamId === team.id);
  if (gate && isClosedGate(gate)) fail('invalid_state', 'The task review gate is closed');
}

function assertTaskHasNoOpenDecision(state: PluginState, team: Team, task: Task): void {
  if (task.status === 'waiting_decision' || hasOpenTaskDecision(state, team, task)) fail('conflict', 'Task already awaits a decision');
}

function assertTaskAcceptsDecisionRequest(task: Task): void {
  if (task.kind === 'message') fail('invalid_state', 'Message tasks do not accept decision requests');
  if (task.kind === 'review') fail('invalid_state', 'Review tasks must request decisions through a structured verdict');
}

function isClosedGate(gate: ReviewGate): boolean { return gate.status === 'approved' || gate.status === 'abandoned'; }
function isTerminalTask(status: Task['status']): boolean { return status === 'succeeded' || status === 'failed' || status === 'cancelled'; }
function hasOpenTaskDecision(state: PluginState, team: Team, task: Task): boolean {
  return state.decisions.some(item => matchesOpenTaskDecision(item, team, task));
}

function matchesOpenTaskDecision(decision: Decision, team: Team, task: Task): boolean {
  return decision.teamId === team.id && decision.taskId === task.id && decision.status === 'open';
}

function recordDecisionRequest(
  services: Services, state: PluginState, team: Team, input: CommandInputs['decision.request'], actor: Actor,
  requester: PluginState['members'][number] | null, target: DecisionRequestTarget, scope: string, proofs: PrivateProofTransaction,
): { decisionId: string } {
  const now = services.clock.now();
  const decision = createRequestedDecision(services, team, input, actor, requester, target.task, now);
  state.decisions.push(decision);
  recordGenericDecisionBinding(state, proofs, decision);
  markDecisionTaskWaiting(state, team, target.task, decision, now);
  notifyDecisionRequest(services, state, team, target, decision);
  saveReceipt(state, input.requestKey, scope, input, { decisionId: decision.id });
  return { decisionId: decision.id };
}

function createRequestedDecision(
  services: Services, team: Team, input: CommandInputs['decision.request'], actor: Actor,
  requester: PluginState['members'][number] | null, task: Task | undefined, now: number,
): Decision {
  return {
    id: services.ids.next('decision'), teamId: team.id, taskId: task?.id ?? null,
    memberId: task?.memberId ?? requester?.id ?? null, requestedBy: decisionRequesterId(actor, requester),
    question: input.question.trim(), reason: input.reason.trim(), options: input.options.map(option => option.trim()),
    status: 'open', answer: null, answeredBy: null, createdAt: now, answeredAt: null,
  };
}

function notifyDecisionRequest(
  services: Services, state: PluginState, team: Team, target: DecisionRequestTarget, decision: Decision,
): void {
  const subjectId = target.task === undefined ? decision.id : target.task.id;
  const attemptId = target.sourceAttempt === undefined ? null : target.sourceAttempt.id;
  notifyCaptain(services, state, team, 'decision', subjectId, decision.memberId, attemptId,
    'Decision ' + decision.id + ' requires user input.', 'Answer decision ' + decision.id + ' in the team panel.');
}

function decisionRequesterId(actor: Actor, requester: PluginState['members'][number] | null): string {
  return actor.kind === 'worker' ? requester!.id : actor.userId;
}

function markDecisionTaskWaiting(state: PluginState, team: Team, task: Task | undefined, decision: Decision, now: number): void {
  if (!task) return;
  task.status = 'waiting_decision';
  task.waitReason = { code: 'decision', message: 'Waiting for a user decision', relatedIds: [decision.id] };
  task.updatedAt = now;
  const gate = task.gateId === null ? undefined : state.gates.find(item => item.id === task.gateId && item.teamId === team.id);
  if (gate && !isClosedGate(gate)) gate.status = 'waiting_decision';
}


function answerDecision(services: Services, input: CommandInputs['decision.answer'], actor: Actor): unknown {
  return services.repository.transaction((state, proofs) => {
    const team = state.teams.find(item => item.id === input.teamId);
    if (!team) fail('not_found', 'Team was not found');
    authorizeDecisionOwner(team, actor);
    validateDecisionAnswer(input);
    const scope = 'decision.answer:' + team.id;
    const phase = decisionAnswerReplay(state, proofs, team, input, actor, scope);
    if (phase.kind === 'replayed') return phase.result;
    const { decision } = phase;
    if (decision.status !== 'open') fail('invalid_state', 'Decision is not open');
    const genericIntent = GenericRequestIntent.lookup(proofs, decision);
    if (genericIntent.kind === 'invalid') {
      fail('conflict', 'Decision request differs from its immutable authenticated intent.');
    }
    if (genericIntent.kind === 'valid' && knownGenericAnswerAudit(state, decision, scope)) {
      fail('conflict', 'An accepted owner action is known but its private phase is unavailable.');
    }
    const recorded = recordDecisionAnswer(services, state, team, decision, input, actor, scope);
    if (genericIntent.kind === 'valid') AcceptedGenericAnswer.record(proofs, genericIntent.intent, recorded.acceptance);
    return recorded.result;
  });
}

type AnswerReplay = { kind: 'replayed'; result: Json } | { kind: 'fresh'; decision: Decision };
/** Authenticated replay resolution precedes every new-intent/projection check. No action is reclassified. */
function decisionAnswerReplay(state: PluginState, proofs: PrivateProofReader, team: Team, input: CommandInputs['decision.answer'], actor: Actor, scope: string): AnswerReplay {
  const receipt = findReceipt(state, input.requestKey, scope, input);
  if (receipt !== null) return { kind: 'replayed', result: receipt };
  const decision = state.decisions.find(item => item.id === input.decisionId && item.teamId === team.id);
  if (!decision) fail('not_found', 'Decision was not found');
  const accepted = AcceptedGenericAnswer.lookup(proofs, decision);
  if (accepted.kind === 'valid') return { kind: 'replayed', result: replayAnsweredDecision(state, decision, input, actor, scope, accepted.accepted) };
  if (accepted.kind === 'invalid') fail('conflict', 'Generic owner acceptance is unknown or inconsistent.');
  return decision.status === 'answered' ? { kind: 'replayed', result: replayAnsweredDecision(state, decision, input, actor, scope) } : { kind: 'fresh', decision };
}

/** Denial only: an audit can prevent remint, never authenticate a missing private owner action. */
function knownGenericAnswerAudit(state: PluginState, decision: Decision, scope: string): boolean {
  return state.receipts.some(receipt => {
    const result = receipt.result;
    return receipt.scope === scope && result !== null && typeof result === 'object' && !Array.isArray(result) &&
      result.decisionId === decision.id && result.answered === true;
  });
}

function authorizeDecisionOwner(team: Team, actor: Actor): void {
  if (actor.kind !== 'user' || actor.projectId !== team.projectId || !actor.canManage || actor.userId !== team.createdBy) {
    fail('forbidden', 'Only the owning user may answer a team decision');
  }
}

function validateDecisionAnswer(input: CommandInputs['decision.answer']): void {
  if (!hasValidRequestText(input.requestKey, input.answer)) fail('validation', 'Decision answer and request key are required');
}

function replayAnsweredDecision(
  state: PluginState, decision: Decision, input: CommandInputs['decision.answer'], actor: Actor, scope: string, accepted?: AcceptedGenericAnswer,
): { decisionId: string; answered: true; idempotent: true } {
  const original = accepted ?? decision; // Legacy display-only replay never constructs accepted action authority.
  if (original.answer !== input.answer || original.answeredBy !== actor.userId) {
    fail('conflict', 'Decision already has a different accepted answer');
  }
  const result = { decisionId: decision.id, answered: true as const, idempotent: true as const };
  saveReceipt(state, input.requestKey, scope, input, result);
  return result;
}

function recordDecisionAnswer(
  services: Services, state: PluginState, team: Team, decision: Decision,
  input: CommandInputs['decision.answer'], actor: Actor, scope: string,
): { result: { decisionId: string; answered: true; idempotent: false }; acceptance: GenericAnswerAcceptance } {
  const answerPolicy = resolveDecisionAnswer(decision.options, input.answer);
  const now = services.clock.now();
  decision.status = 'answered';
  decision.answer = input.answer;
  decision.answeredBy = actor.userId;
  decision.answeredAt = now;
  if (answerPolicy.action === 'stop') abandonReviewGate(state, decision, now);
  else prepareReviewContinuation(services, state, decision, now);
  recordEvent(services, state, team, 'decision', decision.taskId ?? decision.id, decision.memberId,
    'Decision ' + decision.id + ' was answered.', now);
  const result = { decisionId: decision.id, answered: true as const, idempotent: false as const };
  saveReceipt(state, input.requestKey, scope, input, result);
  return { result, acceptance: { answer: input.answer, answeredBy: actor.userId, answeredAt: now, action: answerPolicy.action } };
}


function abandonReviewGate(state: PluginState, decision: Decision, now: number): void {
  const context = currentDecisionReviewContext(state, decision);
  if (!context) return;
  cancelSupersededReviewTask(state, context.reviewTask, now);
  context.gate.status = 'abandoned';
}

type DecisionGateOrigin = { team: Team; gate: ReviewGate; round: ReviewRound };
type DecisionReviewContext = DecisionGateOrigin & { source: Task; reviewTask: Task };
type DecisionGateTarget = NonNullable<Decision['continuationTarget']>;

function prepareReviewContinuation(services: Services, state: PluginState, decision: Decision, now: number): void {
  const context = currentDecisionReviewContext(state, decision);
  if (!context) return;
  const artifact = validateReviewContinuationForOwner(state, context);
  if (context.round.verdict === 'changes_requested' || artifact === null) {
    assertDecisionRepairAvailable(state, context);
    appendDecisionRepairSuccessor(services, state, context, artifact, now);
    return;
  }
  appendDecisionReviewSuccessor(services, state, context, artifact, now);
}

function validateReviewContinuationForOwner(state: PluginState, context: DecisionReviewContext): Artifact | null {
  const reviewer = state.members.find(item => item.id === context.gate.reviewerId && item.teamId === context.team.id);
  if (!reviewer || !isAvailableReviewExecutor(reviewer) || reviewer.id === context.gate.originalMemberId) {
    fail('invalid_state', 'The review continuation needs an available independent read-only reviewer');
  }
  assertTaskSettledForDecision(state, context.source, 'The source work has not settled');
  assertTaskSettledForDecision(state, context.reviewTask, 'The current review turn has not settled');
  if (context.round.verdict === 'approved') fail('conflict', 'An approved review round cannot be continued');
  return currentDecisionArtifact(context);
}

function assertDecisionRepairAvailable(state: PluginState, context: DecisionReviewContext): void {
  const executor = state.members.find(item => item.id === context.gate.originalMemberId && item.teamId === context.team.id);
  if (!isAvailableDecisionRepairExecutor(executor) || context.source.memberId !== context.gate.originalMemberId || context.source.writeResource === null) {
    fail('invalid_state', 'The original writable executor and resource must be available to continue this review chain');
  }
}

function currentDecisionReviewContext(state: PluginState, decision: Decision): DecisionReviewContext | null {
  const target = decision.continuationTarget;
  if (!target) return null;
  const origin = resolveDecisionGateOrigin(state, decision, target);
  return {
    ...origin,
    source: resolveDecisionSource(state, origin),
    reviewTask: resolveDecisionReviewTask(state, origin),
  };
}

function resolveDecisionGateOrigin(state: PluginState, decision: Decision, target: DecisionGateTarget): DecisionGateOrigin {
  const team = requireEntity(state.teams, item => item.id === decision.teamId, 'conflict', 'Decision no longer targets the current waiting review gate and round');
  const gate = requireCurrentDecisionGate(state, decision, target);
  assertDecisionTaskMatchesGate(decision, gate);
  const round = requireDecisionOriginRound(state, team, gate, target);
  return { team, gate, round };
}

function requireEntity<T>(records: readonly T[], matches: (record: T) => boolean, code: ErrorCode, message: string): T {
  const entity = records.find(matches);
  if (entity === undefined) fail(code, message);
  return entity;
}

function requireCurrentDecisionGate(state: PluginState, decision: Decision, target: DecisionGateTarget): ReviewGate {
  const gate = state.gates.find(item => item.id === target.gateId && item.teamId === decision.teamId);
  if (!gate || !isCurrentWaitingDecisionGate(gate, target)) {
    fail('conflict', 'Decision no longer targets the current waiting review gate and round');
  }
  return gate;
}

function assertDecisionTaskMatchesGate(decision: Decision, gate: ReviewGate): void {
  if (decision.taskId !== gate.implementationTaskId) fail('conflict', 'Decision context does not match the target review gate');
}

function requireDecisionOriginRound(state: PluginState, team: Team, gate: ReviewGate, target: DecisionGateTarget): ReviewRound {
  const round = state.rounds.find(item => item.id === target.roundId && item.teamId === team.id && item.gateId === gate.id);
  if (!round || round.nextRoundId !== null) fail('conflict', 'The decision origin round is missing or already continued');
  return round;
}

function isCurrentWaitingDecisionGate(gate: ReviewGate, target: DecisionGateTarget): boolean {
  return gate.status === 'waiting_decision' && gate.currentRoundId === target.roundId;
}

function resolveDecisionSource(state: PluginState, origin: DecisionGateOrigin): Task {
  const source = state.tasks.find(item => item.id === origin.round.implementationTaskId && item.teamId === origin.team.id);
  if (!source || source.gateId !== origin.gate.id || !isReviewSourceTask(source) || !roundReferencesSourceRepair(origin.round, source)) {
    fail('invalid_state', 'The decision origin round has no exact implementation or repair source');
  }
  return source;
}

function isReviewSourceTask(task: Task): boolean {
  return task.kind === 'implementation' || task.kind === 'repair';
}

function roundReferencesSourceRepair(round: ReviewRound, source: Task): boolean {
  return round.repairTaskId === null || round.repairTaskId === source.id;
}

function resolveDecisionReviewTask(state: PluginState, origin: DecisionGateOrigin): Task {
  const reviewTask = state.tasks.find(item => item.id === origin.round.reviewTaskId && item.teamId === origin.team.id);
  if (!reviewTask || reviewTask.kind !== 'review' || reviewTask.gateId !== origin.gate.id || reviewTask.reviewRoundId !== origin.round.id) {
    fail('invalid_state', 'The decision origin round has no exact review task');
  }
  return reviewTask;
}

function assertTaskSettledForDecision(state: PluginState, task: Task, message: string): void {
  if (task.status === 'dispatching' || task.status === 'running' || taskHasUnsettledAttempt(state, task)) {
    fail('conflict', message);
  }
}

function taskHasUnsettledAttempt(state: PluginState, task: Task): boolean {
  if (task.currentAttemptId === null) return false;
  const attempt = state.attempts.find(item => item.id === task.currentAttemptId && item.teamId === task.teamId);
  return !attempt || (attempt.result === null && !attempt.turnEnded) || !isTerminalDecisionAttempt(attempt.status);
}

const TERMINAL_DECISION_ATTEMPT_STATUSES = new Set<Attempt['status']>(['succeeded', 'failed', 'cancelled', 'timed_out']);

function isTerminalDecisionAttempt(status: Attempt['status']): boolean {
  return TERMINAL_DECISION_ATTEMPT_STATUSES.has(status);
}

function currentDecisionArtifact(context: DecisionReviewContext): Artifact | null {
  const artifact = context.round.artifact;
  const result = context.source.result;
  if (context.source.status !== 'succeeded' || artifact === null || result?.outcome !== 'succeeded' || !result.artifact) return null;
  return canonical(artifact) === canonical(result.artifact) ? structuredClone(artifact) : null;
}

function isAvailableDecisionRepairExecutor(member: PluginState['members'][number] | undefined): boolean {
  return member !== undefined && member.permissionMode === 'write' && member.status !== 'missing' && member.status !== 'retired';
}

function appendDecisionReviewSuccessor(services: Services, state: PluginState, context: DecisionReviewContext, artifact: Artifact, now: number): void {
  const childId = services.ids.next('round');
  const reviewId = services.ids.next('task');
  const nextReview = createDecisionContinuationTask(context, artifact, childId, reviewId, now);
  const child = createDecisionContinuationRound(context, nextReview, artifact, childId);
  cancelSupersededReviewTask(state, context.reviewTask, now);
  context.round.nextRoundId = child.id;
  context.gate.currentRoundId = child.id;
  context.gate.status = 'waiting';
  state.rounds.push(child);
  state.tasks.push(nextReview);
}

function appendDecisionRepairSuccessor(services: Services, state: PluginState, context: DecisionReviewContext, artifact: Artifact | null, now: number): void {
  const childId = services.ids.next('round');
  const repair = createDecisionRepairTask(context, artifact, childId, services.ids.next('task'), now);
  const nextReview = createRepairReviewTask(context.team, context.gate, context.reviewTask, context.round, context.source, repair, childId, services.ids.next('task'), now);
  const child = createRepairReviewRound(context.team, context.gate, context.round, repair, nextReview, childId);
  cancelSupersededReviewTask(state, context.reviewTask, now);
  context.round.nextRoundId = child.id;
  context.gate.currentRoundId = child.id;
  context.gate.status = 'waiting';
  state.tasks.push(repair, nextReview);
  state.rounds.push(child);
}

function createDecisionContinuationTask(context: DecisionReviewContext, artifact: Artifact, roundId: string, taskId: string, now: number): Task {
  const { source, gate, reviewTask } = context;
  return {
    id: taskId, teamId: context.team.id, kind: 'review',
    name: ('Review ' + source.name + ' after decision round ' + context.round.number).slice(0, 512),
    description: 'Independently review the pinned artifact from ' + source.id,
    acceptance: structuredClone(reviewTask.acceptance), memberId: gate.reviewerId,
    priority: reviewTask.priority, dependencies: [{ kind: 'task', id: source.id }], writeResource: null,
    inputArtifacts: [structuredClone(artifact)], status: 'pending', currentAttemptId: null,
    nextAttemptOrigin: 'decision', attemptIds: [], waitReason: null, result: null,
    gateId: gate.id, reviewRoundId: roundId, createdAt: now, updatedAt: now,
  };
}

function createDecisionContinuationRound(context: DecisionReviewContext, review: Task, artifact: Artifact, id: string): ReviewRound {
  return {
    id, teamId: context.team.id, gateId: context.gate.id, number: context.round.number + 1,
    implementationTaskId: context.source.id, reviewTaskId: review.id, repairTaskId: null,
    artifact: structuredClone(artifact), verdict: null, findings: [], nextRoundId: null,
  };
}

function createDecisionRepairTask(context: DecisionReviewContext, artifact: Artifact | null, roundId: string, id: string, now: number): Task {
  const { source, gate, round, reviewTask } = context;
  const acceptance = round.findings.length > 0 ? round.findings.map(item => item.expectedCheck) : structuredClone(source.acceptance);
  const dependencies: Task['dependencies'] = round.verdict === 'changes_requested'
    ? [{ kind: 'task', id: reviewTask.id }]
    : structuredClone(source.dependencies);
  return {
    id, teamId: context.team.id, kind: 'repair',
    name: ('Repair ' + source.name + ' after review ' + round.number).slice(0, 512),
    description: round.findings.length > 0 ? repairDescription(round.findings) : source.description,
    acceptance, memberId: gate.originalMemberId, priority: source.priority, dependencies,
    writeResource: source.writeResource, inputArtifacts: artifact ? [structuredClone(artifact)] : structuredClone(source.inputArtifacts),
    status: 'pending', currentAttemptId: null, nextAttemptOrigin: 'decision', attemptIds: [], waitReason: null,
    result: null, gateId: gate.id, reviewRoundId: roundId, createdAt: now, updatedAt: now,
  };
}

const PRESERVED_REVIEW_TASK_STATUSES = new Set<Task['status']>(['succeeded', 'failed', 'cancelled', 'running', 'dispatching']);

function cancelSupersededReviewTask(state: PluginState, task: Task, now: number): void {
  if (PRESERVED_REVIEW_TASK_STATUSES.has(task.status)) return;
  const attempt = state.attempts.find(item => item.id === task.currentAttemptId && item.teamId === task.teamId);
  if (attempt && !attempt.turnEnded) return;
  if (taskHasUnsettledAttempt(state, task)) return;
  task.status = 'cancelled';
  task.currentAttemptId = null;
  task.waitReason = null;
  task.updatedAt = now;
}


function sendMessage(services: Services, input: CommandInputs['message.send'], actor: Actor): unknown {
  return services.repository.transaction(state => {
    const team = state.teams.find(item => item.id === input.teamId);
    if (!team) fail('not_found', 'Team was not found');
    const sender = authorizeTeamActor(state, team, actor);
    validateMessageInput(input);
    const scope = messageRequestScope(team, actor, sender);
    const replay = findReceipt(state, input.requestKey, scope, input);
    if (replay !== null) return replay;
    const recipient = resolveMessageRecipient(state, team, input.to);
    return queueMessage(services, state, team, input, sender, recipient, scope);
  });
}

type MessageRecipient = PluginState['members'][number] | null;

function validateMessageInput(input: CommandInputs['message.send']): void {
  if (!hasValidRequestText(input.requestKey, input.text)) fail('validation', 'Message text and request key are required');
}

function hasValidRequestText(requestKey: string, text: string): boolean {
  return requestKey.trim() !== '' && text.trim() !== '' && text.length <= 8000;
}

function messageRequestScope(team: Team, actor: Actor, sender: PluginState['members'][number] | null): string {
  return 'message.send:' + team.id + ':' + actor.kind + ':' + (sender?.id ?? actor.userId);
}

function resolveMessageRecipient(state: PluginState, team: Team, recipientId: string): MessageRecipient {
  if (recipientId === 'captain') return null;
  const recipient = state.members.find(item => item.id === recipientId && item.teamId === team.id);
  if (!recipient) fail('not_found', 'Message recipient is not a member of this team');
  if (isUnavailableMessageRecipient(recipient)) fail('invalid_state', 'Message recipient has no active team thread');
  return recipient;
}

function isUnavailableMessageRecipient(recipient: PluginState['members'][number]): boolean {
  return recipient.status === 'missing' || recipient.status === 'retired';
}

function queueMessage(
  services: Services, state: PluginState, team: Team, input: CommandInputs['message.send'],
  sender: PluginState['members'][number] | null, recipient: MessageRecipient, scope: string,
): { messageId: string; taskId: string | null } {
  const messageId = services.ids.next('message');
  const taskId = recipient === null ? null : services.ids.next('task');
  const outboxId = services.ids.next('outbox');
  const from = messageSenderName(sender);
  const now = services.clock.now();
  appendRecipientMessageTask(state, team, recipient, taskId, messageId, from, input.text, now);
  const route = messageEventRoute(recipient, sender, taskId, messageId);
  const event = recordEvent(services, state, team, 'message', route.subjectId, route.memberId,
    'Message ' + messageId + ' queued from ' + from + ' to ' + input.to + '.', now);
  state.outbox.push(createMessageOutbox(team, input, recipient, taskId, messageId, outboxId, event, now));
  state.messages.push({ id: messageId, teamId: team.id, from, to: input.to, text: input.text, createdAt: now, outboxId });
  const result = { messageId, taskId };
  saveReceipt(state, input.requestKey, scope, input, result);
  return result;
}

function messageSenderName(sender: PluginState['members'][number] | null): string {
  return sender === null ? 'captain' : sender.id;
}

function appendRecipientMessageTask(
  state: PluginState, team: Team, recipient: MessageRecipient, taskId: string | null,
  messageId: string, from: string, text: string, now: number,
): void {
  if (recipient === null || taskId === null) return;
  state.tasks.push(createMessageTask(team, recipient, taskId, messageId, from, text, now));
}

function messageEventRoute(
  recipient: MessageRecipient, sender: PluginState['members'][number] | null, taskId: string | null, messageId: string,
): { subjectId: string; memberId: string | null } {
  if (recipient !== null) return { subjectId: taskId ?? messageId, memberId: recipient.id };
  return { subjectId: messageId, memberId: sender === null ? null : sender.id };
}

function createMessageTask(
  team: Team, recipient: PluginState['members'][number], taskId: string, messageId: string, from: string, text: string, now: number,
): Task {
  return {
    id: taskId, teamId: team.id, kind: 'message', name: 'Message ' + messageId + ' from ' + from,
    description: '[message ' + messageId + ' from ' + from + ']' + String.fromCharCode(10) + text,
    acceptance: [], memberId: recipient.id, priority: 0, dependencies: [], writeResource: null,
    inputArtifacts: [], status: 'pending', currentAttemptId: null, attemptIds: [], waitReason: null,
    result: null, gateId: null, reviewRoundId: null, createdAt: now, updatedAt: now,
  };
}

function createMessageOutbox(
  team: Team, input: CommandInputs['message.send'], recipient: MessageRecipient, taskId: string | null,
  messageId: string, outboxId: string, event: TeamEvent, now: number,
): Outbox & { taskId: string | null } {
  return {
    id: outboxId, teamId: team.id, kind: 'message', recipientId: input.to, attemptId: null,
    eventId: event.id, operationKey: 'message:' + messageId, text: input.text, status: 'pending',
    threadId: recipient === null ? team.originThreadId : recipient.threadId, queueId: null, requestId: null, cursorBefore: 0,
    createdAt: now, error: null, leaseToken: null, taskId,
  };
}

function recordEvent(services: Services, state: PluginState, team: Team, type: string, subjectId: string, memberId: string | null, summary: string, createdAt = services.clock.now()): TeamEvent {
  state.sequence += 1;
  const event: TeamEvent = { id: services.ids.next('event'), sequence: state.sequence, teamId: team.id, subjectId, memberId, type, summary, createdAt };
  state.events.push(event);
  return event;
}

function validateDecisionRequest(input: CommandInputs['decision.request']): void {
  if (!input.requestKey.trim() || !input.question.trim() || !input.reason.trim()) fail('validation', 'Decision request key, question, and reason are required');
  if (!Array.isArray(input.options) || input.options.length < 2 || input.options.length > 8 || input.options.some(option => !option.trim())) {
    fail('validation', 'A decision requires between two and eight non-empty options');
  }
}

function authorizeTeamActor(state: PluginState, team: Team, actor: Actor): PluginState['members'][number] | null {
  if (actor.projectId !== team.projectId) fail('forbidden', 'Actor does not belong to this project');
  if (actor.kind === 'worker') return teamMemberForWorker(state, team, actor);
  if (actor.kind === 'captain') {
    authorizeCaptainContext(team, actor);
    return null;
  }
  authorizeTeamOwner(team, actor);
  return null;
}

function teamMemberForWorker(state: PluginState, team: Team, actor: Actor): PluginState['members'][number] {
  const member = state.members.find(item => matchesActiveTeamThread(item, team, actor));
  if (!member) fail('forbidden', 'Worker thread is not a member of this team');
  return member;
}

function matchesActiveTeamThread(member: PluginState['members'][number], team: Team, actor: Actor): boolean {
  return member.teamId === team.id && member.threadId !== null && member.threadId === actor.threadId &&
    member.status !== 'missing' && member.status !== 'retired';
}

function authorizeCaptainContext(team: Team, actor: Actor): void {
  if (!actor.canManage || actor.threadId !== team.originThreadId) fail('forbidden', 'Captain context does not own this team');
}

function authorizeTeamOwner(team: Team, actor: Actor): void {
  if (!actor.canManage || actor.userId !== team.createdBy) fail('forbidden', 'Only the team owner may manage this team');
}

function findReceipt(state: PluginState, key: string, scope: string, payload: unknown): Json | null {
  const receipt = state.receipts.find(item => item.key === key && item.scope === scope);
  if (!receipt) return null;
  if (receipt.payloadHash !== canonical(payload)) fail('conflict', 'Request key was already used with a different payload');
  return structuredClone(receipt.result);
}

function saveReceipt(state: PluginState, key: string, scope: string, payload: unknown, result: Json): void {
  state.receipts.push({ key, scope, payloadHash: canonical(payload), result: structuredClone(result) });
}

function authorizeWorker(state: PluginState, team: Team, attempt: Attempt, actor: Actor): void {
  const member = state.members.find(item => item.id === attempt.memberId && item.teamId === team.id);
  if (actor.projectId !== team.projectId) fail('forbidden', 'Actor does not belong to this project');
  if (!member || !isActiveAttemptThread(member, attempt, actor) || !snapshotMatchesMember(member, team, attempt)) {
    fail('forbidden', 'Only the current member thread bound to this attempt may report it');
  }
}

function isActiveAttemptThread(member: PluginState['members'][number], attempt: Attempt, actor: Actor): boolean {
  return actor.kind === 'worker' && member.status !== 'missing' && member.status !== 'retired' &&
    member.threadId !== null && actor.threadId === member.threadId && attempt.threadId === member.threadId;
}

function snapshotMatchesMember(member: PluginState['members'][number], team: Team, attempt: Attempt): boolean {
  return attempt.snapshot.member.id === member.id && attempt.snapshot.member.teamId === team.id &&
    (attempt.snapshot.member.threadId === null || attempt.snapshot.member.threadId === attempt.threadId) && attempt.snapshot.task.id === attempt.taskId &&
    attempt.snapshot.task.teamId === team.id && attempt.snapshot.task.memberId === member.id;
}

function validateResultForTask(state: PluginState, task: Task, result: TaskResult, proofs: PrivateProofReader): AssignedTaskContext {
  const verified = AssignedTaskContext.resolve(state, proofs, task);
  if (verified.kind === 'denied') fail('conflict', verified.reason);
  const context = verified.context;
  if (task.kind === 'review') validateReviewResult(state, context, result);
  else validateNonReviewResult(result);
  return context;
}

function validateReviewResult(state: PluginState, context: AssignedTaskContext, result: TaskResult): void {
  const { gate, round } = scopedReportContext(context);
  validateIndependentReviewer(state, context.task, gate);
  validateReviewArtifact(round, result);
  validateReviewVerdict(result);
}

function validateIndependentReviewer(state: PluginState, task: Task, gate: ReviewGate): void {
  if (task.memberId === gate.originalMemberId) fail('forbidden', 'The implementation executor cannot review their own work');
  const reviewer = state.members.find(item => item.id === task.memberId && item.teamId === task.teamId);
  if (!reviewer || !isAvailableReadOnlyReviewer(reviewer)) {
    fail('invalid_state', 'Review task requires an independent read-only reviewer');
  }
}

function isAvailableReadOnlyReviewer(reviewer: PluginState['members'][number]): boolean {
  return reviewer.permissionMode === 'read' && reviewer.status !== 'missing' && reviewer.status !== 'retired';
}

function validateReviewArtifact(round: ReviewRound, result: TaskResult): void {
  if (round.artifact === null || result.artifact === undefined || !sameArtifact(round.artifact, result.artifact)) {
    fail('conflict', 'Review report must identify the exact immutable input artifact');
  }
}

function validateReviewVerdict(result: TaskResult): void {
  requireSuccessfulReviewVerdict(result);
  rejectVerdictOnUnsuccessfulReview(result);
  requireFindingForRequestedChanges(result);
}

function requireSuccessfulReviewVerdict(result: TaskResult): void {
  if (result.outcome === 'succeeded' && result.verdict === undefined) fail('validation', 'A successful review must include a verdict');
}

function rejectVerdictOnUnsuccessfulReview(result: TaskResult): void {
  if (result.outcome !== 'succeeded' && result.verdict !== undefined) fail('validation', 'A failed or blocked review cannot carry a verdict');
}

function requireFindingForRequestedChanges(result: TaskResult): void {
  if (result.verdict === 'changes_requested' && (result.findings?.length ?? 0) === 0) {
    fail('validation', 'A changes_requested verdict requires at least one finding');
  }
}

function validateNonReviewResult(result: TaskResult): void {
  if (result.verdict !== undefined || result.findings !== undefined) fail('validation', 'Only review tasks may submit a review verdict or findings');
}

function bindArtifactToReview(services: Services, state: PluginState, context: AssignedTaskContext, artifact: Artifact | null): void {
  const source = context.task;
  const { gate, round } = scopedReportContext(context);
  const review = reviewTaskForRound(state, round);
  if (artifact === null) {
    blockReviewForMissingArtifact(services, state, source, gate, review);
    return;
  }
  round.artifact = structuredClone(artifact);
  if (review.memberId === gate.originalMemberId) fail('invalid_state', 'Review task is assigned to the implementation executor');
  const reviewer = state.members.find(item => item.id === review.memberId && item.teamId === source.teamId);
  if (!isAvailableReviewExecutor(reviewer)) {
    blockReviewForUnavailableReviewer(services, state, gate, review);
    return;
  }
  queueReviewWithArtifact(services, gate, review, artifact);
}

function reviewTaskForRound(state: PluginState, round: ReviewRound): Task {
  return requireEntity(state.tasks, item => item.id === round.reviewTaskId, 'invalid_state', 'Review task for the active round is missing');
}

function isAvailableReviewExecutor(reviewer: PluginState['members'][number] | undefined): boolean {
  return reviewer !== undefined && reviewer.permissionMode === 'read' && reviewer.status !== 'missing' &&
    reviewer.status !== 'retired';
}

function blockReviewForMissingArtifact(services: Services, state: PluginState, source: Task, gate: ReviewGate, review: Task): void {
  review.status = 'blocked';
  review.waitReason = { code: 'review_input', message: 'A review requires an immutable artifact', relatedIds: [source.id] };
  review.updatedAt = services.clock.now();
  gate.status = 'waiting_decision';
  createSystemDecision(services, state, gate, 'Review input artifact is missing', 'The implementation result did not contain an immutable review artifact.', services.clock.now());
}

function blockReviewForUnavailableReviewer(services: Services, state: PluginState, gate: ReviewGate, review: Task): void {
  gate.status = 'waiting_decision';
  review.status = 'blocked';
  review.waitReason = { code: 'review_input', message: 'The independent reviewer is unavailable', relatedIds: [review.memberId ?? ''] };
  review.updatedAt = services.clock.now();
  createSystemDecision(services, state, gate, 'Review executor is unavailable', 'The review chain has no available independent read-only reviewer.', services.clock.now());
}

function queueReviewWithArtifact(services: Services, gate: ReviewGate, review: Task, artifact: Artifact): void {
  review.inputArtifacts = [structuredClone(artifact)];
  gate.status = 'waiting';
  review.status = 'pending';
  review.waitReason = null;
  review.updatedAt = services.clock.now();
}

function scopedReportContext(context: AssignedTaskContext): { gate: ReviewGate; round: ReviewRound } {
  if (context.role.kind === 'Ungated') fail('conflict', 'Report does not target a current review chain.');
  return context.role;
}

function applyReviewResult(services: Services, state: PluginState, team: Team, context: AssignedTaskContext, attempt: Attempt, result: TaskResult, actor: Actor): void {
  const task = context.task;
  const { gate, round } = scopedReportContext(context);
  if (result.outcome !== 'succeeded') {
    gate.status = 'waiting_decision';
    createSystemDecision(services, state, gate, 'Review could not finish', 'The active review attempt ended without an actionable verdict.', services.clock.now(), actor.userId);
    return;
  }
  round.verdict = result.verdict!;
  round.findings = structuredClone(result.findings ?? []);
  if (result.verdict === 'approved') {
    gate.status = 'approved';
    openGateDependents(state, gate, services.clock.now());
  } else if (result.verdict === 'needs_decision') {
    gate.status = 'waiting_decision';
    createSystemDecision(services, state, gate, 'Review requires a user decision', 'The reviewer requested a decision before this branch can continue.', services.clock.now(), actor.userId);
  } else {
    createRepairRound(services, state, team, gate, round, task, attempt);
  }
}

type RepairRoundPlan =
  | { kind: 'blocked'; question: string; reason: string }
  | { kind: 'ready'; implementation: Task; artifact: Artifact };

function createRepairRound(services: Services, state: PluginState, team: Team, gate: ReviewGate, round: ReviewRound, reviewTask: Task, attempt: Attempt): void {
  const plan = resolveRepairRoundPlan(state, team, gate, round);
  if (plan.kind === 'blocked') {
    pauseRepairForDecision(services, state, gate, attempt, plan);
    return;
  }
  appendRepairRound(services, state, team, gate, round, reviewTask, plan.implementation, plan.artifact);
}

function resolveRepairRoundPlan(state: PluginState, team: Team, gate: ReviewGate, round: ReviewRound): RepairRoundPlan {
  const limitBlocker = repairLimitBlocker(state, team, gate);
  if (limitBlocker) return limitBlocker;
  const original = state.members.find(item => item.id === gate.originalMemberId && item.teamId === team.id);
  const executorBlocker = repairExecutorBlocker(original);
  if (executorBlocker) return executorBlocker;
  const implementation = state.tasks.find(item => item.id === gate.implementationTaskId && item.teamId === team.id);
  return repairInputPlan(implementation, round);
}

function repairLimitBlocker(state: PluginState, team: Team, gate: ReviewGate): RepairRoundPlan | null {
  if (!repairRoundLimitReached(state, team, gate)) return null;
  return { kind: 'blocked', question: 'Review chain needs a user decision', reason: 'The automatic repair-round limit has been reached.' };
}

function repairExecutorBlocker(member: PluginState['members'][number] | undefined): RepairRoundPlan | null {
  if (isWritableRepairExecutor(member)) return null;
  return {
    kind: 'blocked', question: 'Review chain needs a user decision',
    reason: member?.permissionMode === 'read' ? 'The original executor does not have write permission.' : 'The original executor is unavailable.',
  };
}

function repairInputPlan(implementation: Task | undefined, round: ReviewRound): RepairRoundPlan {
  if (!implementation || round.artifact === null || implementation.writeResource === null) {
    return {
      kind: 'blocked', question: 'Review chain has no repair input',
      reason: 'The current review round is missing its source task, write resource, or immutable artifact.',
    };
  }
  return { kind: 'ready', implementation, artifact: round.artifact };
}

function repairRoundLimitReached(state: PluginState, team: Team, gate: ReviewGate): boolean {
  const limit = Math.min(2, team.limits.repairRounds, gate.maxRepairRounds);
  const created = state.tasks.filter(item => item.teamId === team.id && item.gateId === gate.id && item.kind === 'repair').length;
  return created >= limit;
}

function isWritableRepairExecutor(member: PluginState['members'][number] | undefined): boolean {
  return member !== undefined && member.status !== 'missing' && member.status !== 'retired' &&
    member.threadId !== null && member.permissionMode === 'write';
}

function pauseRepairForDecision(
  services: Services, state: PluginState, gate: ReviewGate, attempt: Attempt, blocker: Extract<RepairRoundPlan, { kind: 'blocked' }>,
): void {
  gate.status = 'waiting_decision';
  createSystemDecision(services, state, gate, blocker.question, blocker.reason, services.clock.now(), attempt.memberId);
}

function appendRepairRound(
  services: Services, state: PluginState, team: Team, gate: ReviewGate, round: ReviewRound, reviewTask: Task, implementation: Task, artifact: Artifact,
): void {
  const now = services.clock.now();
  const nextRoundId = services.ids.next('round');
  const repair = createRepairTask(team, gate, round, implementation, artifact, nextRoundId, services.ids.next('task'), now);
  const nextReview = createRepairReviewTask(team, gate, reviewTask, round, implementation, repair, nextRoundId, services.ids.next('task'), now);
  const nextRound = createRepairReviewRound(team, gate, round, repair, nextReview, nextRoundId);
  round.repairTaskId = repair.id;
  round.nextRoundId = nextRound.id;
  gate.currentRoundId = nextRound.id;
  gate.status = 'waiting';
  state.tasks.push(repair, nextReview);
  state.rounds.push(nextRound);
}

function createRepairTask(team: Team, gate: ReviewGate, round: ReviewRound, implementation: Task, artifact: Artifact, reviewRoundId: string, id: string, now: number): Task {
  const findings = round.findings;
  return {
    id, teamId: team.id, kind: 'repair', name: 'Repair ' + implementation.name + ' after review ' + round.number,
    description: repairDescription(findings), acceptance: findings.map(item => item.expectedCheck), memberId: gate.originalMemberId,
    priority: implementation.priority, dependencies: [{ kind: 'task', id: round.reviewTaskId }],
    writeResource: implementation.writeResource, inputArtifacts: [structuredClone(artifact)], status: 'pending',
    currentAttemptId: null, attemptIds: [], waitReason: null, result: null, gateId: gate.id, reviewRoundId,
    createdAt: now, updatedAt: now,
  };
}

function createRepairReviewTask(
  team: Team, gate: ReviewGate, reviewTask: Task, round: ReviewRound, implementation: Task, repair: Task, reviewRoundId: string, id: string, now: number,
): Task {
  return {
    id, teamId: team.id, kind: 'review', name: 'Review ' + implementation.name + ' round ' + (round.number + 1),
    description: 'Independently review the immutable artifact produced by ' + repair.id,
    acceptance: structuredClone(reviewTask.acceptance), memberId: gate.reviewerId, priority: reviewTask.priority,
    dependencies: [{ kind: 'task', id: repair.id }], writeResource: null, inputArtifacts: [], status: 'blocked',
    currentAttemptId: null, attemptIds: [], waitReason: { code: 'review_input', message: 'Waiting for an immutable repair artifact', relatedIds: [repair.id] },
    result: null, gateId: gate.id, reviewRoundId, createdAt: now, updatedAt: now,
  };
}

function createRepairReviewRound(team: Team, gate: ReviewGate, previous: ReviewRound, repair: Task, review: Task, id: string): ReviewRound {
  return {
    id, teamId: team.id, gateId: gate.id, number: previous.number + 1,
    implementationTaskId: repair.id, reviewTaskId: review.id, repairTaskId: repair.id,
    artifact: null, verdict: null, findings: [], nextRoundId: null,
  };
}

function openGateDependents(state: PluginState, gate: ReviewGate, now: number): void {
  for (const task of state.tasks) {
    if (isBlockedGateDependent(task, gate)) updateGateDependent(state, task, gate, now);
  }
}

function isBlockedGateDependent(task: Task, gate: ReviewGate): boolean {
  return task.teamId === gate.teamId && task.status === 'blocked' && hasGateDependency(task, gate.id);
}

function hasGateDependency(task: Task, gateId: string): boolean {
  return task.dependencies.some(dependency => dependency.kind === 'gate' && dependency.id === gateId);
}

function updateGateDependent(state: PluginState, task: Task, gate: ReviewGate, now: number): void {
  const unresolved = task.dependencies.filter(dependency => !dependencySatisfied(state, task, dependency));
  if (unresolved.length === 0) {
    markGateDependentReady(task, now);
    return;
  }
  refreshGateDependencyWait(task, gate, unresolved, now);
}

function markGateDependentReady(task: Task, now: number): void {
  task.status = 'ready';
  task.waitReason = null;
  task.updatedAt = now;
}

function refreshGateDependencyWait(task: Task, gate: ReviewGate, unresolved: Task['dependencies'], now: number): void {
  if (task.waitReason?.code !== 'dependency' || !task.waitReason.relatedIds.includes(gate.id)) return;
  task.waitReason = { code: 'dependency', message: 'Waiting for dependencies', relatedIds: unresolved.map(dependency => dependency.id) };
  task.updatedAt = now;
}

function dependencySatisfied(state: PluginState, task: Task, dependency: Task['dependencies'][number]): boolean {
  return dependency.kind === 'gate'
    ? state.gates.some(item => item.id === dependency.id && item.teamId === task.teamId && item.status === 'approved')
    : state.tasks.some(item => item.id === dependency.id && item.teamId === task.teamId && item.status === 'succeeded');
}

function createSystemDecision(services: Services, state: PluginState, gate: ReviewGate, question: string, reason: string, now: number, requestedBy = 'system'): Decision {
  const origin = currentSystemDecisionOrigin(state, gate);
  const existing = findOpenSystemDecision(state, gate);
  if (existing && !canReuseOpenSystemDecision(existing, gate, origin)) {
    fail('conflict', 'Another open decision already targets a different review round');
  }
  if (existing) return existing;
  const decision: Decision = {
    id: services.ids.next('decision'), teamId: gate.teamId, taskId: gate.implementationTaskId, memberId: gate.originalMemberId,
    requestedBy, question, reason, options: ['Continue', 'Stop this review chain'], status: 'open', answer: null,
    answeredBy: null, createdAt: now, answeredAt: null,
    continuationTarget: { kind: 'review_gate', gateId: gate.id, roundId: origin.id },
  };
  state.decisions.push(decision);
  const team = state.teams.find(item => item.id === gate.teamId);
  if (!team) fail('invalid_state', 'Decision team is missing');
  notifyCaptain(services, state, team, 'decision', decision.taskId ?? decision.id, decision.memberId, null,
    'Decision ' + decision.id + ' requires user input.', 'Answer decision ' + decision.id + ' in the team panel.');
  return decision;
}

function currentSystemDecisionOrigin(state: PluginState, gate: ReviewGate): ReviewRound {
  const origin = state.rounds.find(item => item.id === gate.currentRoundId && item.teamId === gate.teamId && item.gateId === gate.id);
  if (!origin) fail('invalid_state', 'System review decision requires the exact current gate round');
  return origin;
}

function findOpenSystemDecision(state: PluginState, gate: ReviewGate): Decision | undefined {
  return state.decisions.find(item => item.teamId === gate.teamId && item.taskId === gate.implementationTaskId && item.status === 'open');
}

function canReuseOpenSystemDecision(decision: Decision, gate: ReviewGate, origin: ReviewRound): boolean {
  const target = decision.continuationTarget;
  if (!target) return true;
  return target.kind === 'review_gate' && target.gateId === gate.id && target.roundId === origin.id;
}

function notifyCaptain(services: Services, state: PluginState, team: Team, type: string, subjectId: string, memberId: string | null, attemptId: string | null, summary: string, nextAction: string): void {
  const eventId = recordEvent(services, state, team, type, subjectId, memberId, summary).id;
  state.outbox.push({
    id: services.ids.next('outbox'), teamId: team.id, kind: 'notification', recipientId: 'captain', taskId: null, attemptId,
    eventId, operationKey: notificationOperationKey(eventId),
    text: 'Agent Teams ' + type + ': ' + summary + String.fromCharCode(10) + 'Team ' + team.id + ' · Task ' + subjectId + String.fromCharCode(10) + '[Open task](bb://agent-teams/team/' + team.id + '/task/' + subjectId + ')' + String.fromCharCode(10) + 'Next action: ' + nextAction,
    status: 'pending', threadId: team.originThreadId, queueId: null, requestId: null, cursorBefore: 0,
    createdAt: services.clock.now(), error: null, leaseToken: null,
  });
}

function reportNextAction(task: Task, result: TaskResult): string {
  if (task.kind === 'review') return result.verdict === 'approved' ? 'The active review gate is approved.' : 'Inspect the current review gate and decision state.';
  if (result.outcome === 'blocked') return 'Resolve the blocker or request a user decision.';
  if (result.outcome === 'failed') return 'Inspect the failed attempt and choose retry or plan change.';
  return task.gateId === null ? 'Inspect the task result.' : 'The immutable result is queued for independent review.';
}

function repairDescription(findings: Finding[]): string {
  return findings.map(item => '[' + item.id + '] ' + item.location + ': ' + item.reason + ' Expected check: ' + item.expectedCheck).join(String.fromCharCode(10));
}

function validateTaskResult(value: TaskResult): TaskResult {
  assertTaskResultEnvelope(value);
  for (const check of value.checks) validateTaskCheck(check);
  validateOptionalTaskResultFields(value);
  return structuredClone(value);
}

function assertTaskResultEnvelope(value: TaskResult): void {
  if (!isRecord(value) || !isKnownResultOutcome(value.outcome)) fail('validation', 'Invalid task result outcome');
  if (!hasRequiredTaskResultFields(value)) fail('validation', 'Task result summary, evidence, and checks are required');
}

function isKnownResultOutcome(outcome: unknown): boolean {
  return ['succeeded', 'failed', 'blocked'].includes(String(outcome));
}

function hasRequiredTaskResultFields(value: TaskResult): boolean {
  return typeof value.summary === 'string' && value.summary.trim() !== '' && isStringList(value.evidence) && Array.isArray(value.checks);
}

function isStringList(value: unknown): boolean {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}

function validateTaskCheck(check: TaskResult['checks'][number]): void {
  if (!isRecord(check) || !isValidCheckCommand(check) || !isValidCheckStatus(check) || !isValidCheckDetail(check)) {
    fail('validation', 'Task result contains an invalid check');
  }
}

function isValidCheckCommand(check: Record<string, any>): boolean {
  return typeof check.command === 'string' && check.command.trim() !== '';
}

function isValidCheckStatus(check: Record<string, any>): boolean {
  return ['passed', 'failed', 'not_run'].includes(String(check.status));
}

function isValidCheckDetail(check: Record<string, any>): boolean {
  return check.detail === undefined || typeof check.detail === 'string';
}

function validateOptionalTaskResultFields(value: TaskResult): void {
  if (value.artifact !== undefined && !isArtifact(value.artifact)) fail('validation', 'Task result contains an invalid artifact');
  if (value.verdict !== undefined && !isKnownReviewVerdict(value.verdict)) fail('validation', 'Invalid review verdict');
  if (value.findings !== undefined && !isValidFindingList(value.findings)) fail('validation', 'Task result contains an invalid finding');
}

function isKnownReviewVerdict(verdict: NonNullable<TaskResult['verdict']>): boolean {
  return ['approved', 'changes_requested', 'needs_decision'].includes(verdict);
}

function isValidFindingList(value: Finding[]): boolean {
  return Array.isArray(value) && value.every(isFinding);
}

function isArtifact(value: Artifact): boolean {
  return isRecord(value) && (value.kind === 'sha' || value.kind === 'immutable') && typeof value.value === 'string' &&
    value.value.trim() !== '' && typeof value.resource === 'string' && value.resource.trim() !== '' &&
    (value.kind !== 'sha' || /^[a-f0-9]{7,64}$/iu.test(value.value));
}

function isFinding(value: Finding): boolean {
  return isRecord(value) && hasFindingIdentity(value) && hasFindingRationale(value) && hasFindingExpectedCheck(value);
}

function hasFindingIdentity(value: Record<string, any>): boolean {
  return typeof value.id === 'string' && value.id.trim() !== '' && typeof value.location === 'string' && value.location.trim() !== '';
}

function hasFindingRationale(value: Record<string, any>): boolean {
  return typeof value.reason === 'string' && value.reason.trim() !== '' && ['low', 'medium', 'high', 'blocker'].includes(value.severity);
}

function hasFindingExpectedCheck(value: Record<string, any>): boolean {
  return typeof value.expectedCheck === 'string' && value.expectedCheck.trim() !== '';
}

function sameArtifact(left: Artifact, right: Artifact): boolean { return canonical(left) === canonical(right); }
function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (isRecord(value)) return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  return JSON.stringify(value) ?? 'null';
}
function isRecord(value: unknown): value is Record<string, any> { return typeof value === 'object' && value !== null && !Array.isArray(value); }
function fail(code: ErrorCode, message: string): never { throw new CollaborationError(code, message); }
