import type { Artifact, Attempt, Decision, PluginState, ReviewGate, ReviewRound, Task } from '../contracts/model.js';
import { resolveDecisionAnswer } from './decision-answer-policy.js';
import type { PrivateProofReader } from '../contracts/private-proofs.js';
import { AcceptedTaskReport, AssignmentScope, CurrentAssignment, VerifiedSource } from './source-evidence.js';
import { successfulAttemptReport } from './attempt-execution.js';

import { reviewChainTaskContext, type ReviewChainTaskContext } from './review-chain-context.js';
export { reviewChainTaskContext };
export type { ReviewChainTaskContext };

type RepairInput = { kind: 'verified-output'; source: VerifiedSource } | { kind: 'recover-output'; grant: RecoveryGrantContext };
type VerifiedTaskRole = { kind: 'Ungated' } |
  { kind: 'InitialSource'; gate: ReviewGate; round: ReviewRound } |
  { kind: 'RepairSource'; gate: ReviewGate; round: ReviewRound; input: RepairInput } |
  { kind: 'ReadonlyReview'; gate: ReviewGate; round: ReviewRound; source: VerifiedSource };
type TaskDenial = { kind: 'denied'; reason: string };
export type TaskVerification = { kind: 'verified'; context: VerifiedTaskContext } | TaskDenial;

/** Logical role/input capability; pause, native occupancy and effect origin remain separate facts. */
export class VerifiedTaskContext {
  private constructor(readonly task: Task, private readonly value: VerifiedTaskRole) {}
  get role(): VerifiedTaskRole { return this.value; }
  static resolve(state: PluginState, proofs: PrivateProofReader, task: Task): TaskVerification {
    if (task.gateId === null && task.reviewRoundId === null) return { kind: 'verified', context: new VerifiedTaskContext(task, { kind: 'Ungated' }) };
    const scope = reviewChainTaskContext(state, task);
    if (!scope) return { kind: 'denied', reason: 'Review chain gate or round is missing or does not belong to this task team.' };
    const currentProblem = currentRoundProblem(scope);
    if (currentProblem) return { kind: 'denied', reason: currentProblem };
    const role = task.kind === 'review' ? readonlyRole(state, proofs, task, scope) : sourceRole(state, proofs, task, scope);
    return role.kind === 'denied' ? role : { kind: 'verified', context: new VerifiedTaskContext(task, role) };
  }
}

export type AssignedTaskVerification = { kind: 'verified'; context: AssignedTaskContext } | TaskDenial;

/** An actual current immutable input frame in its original or authorized attached scope. */
export class AssignedTaskContext {
  private constructor(private readonly logical: VerifiedTaskContext, readonly assignment: CurrentAssignment, readonly scope: AssignmentScope) {}
  get task(): Task { return this.logical.task; }
  get role(): VerifiedTaskRole { return this.logical.role; }
  static resolve(state: PluginState, proofs: PrivateProofReader, task: Task): AssignedTaskVerification {
    const logical = VerifiedTaskContext.resolve(state, proofs, task);
    if (logical.kind === 'denied') return logical;
    const assignment = CurrentAssignment.current(state, task.teamId, task.id);
    if (!assignment) return { kind: 'denied', reason: 'Task does not have its exact current assignment input frame.' };
    const scope = AssignmentScope.current(state, proofs, assignment);
    return scope ? { kind: 'verified', context: new AssignedTaskContext(logical.context, assignment, scope) }
      : { kind: 'denied', reason: 'Assignment scope is not its original frame or an actual authorized source attachment.' };
  }
}

/** Compatibility diagnostic for non-effect queries; authorization consumers retain the resolved context. */
export function reviewChainTaskProblem(state: PluginState, task: Task, proofs: PrivateProofReader): string | null {
  const result = VerifiedTaskContext.resolve(state, proofs, task);
  return result.kind === 'denied' ? result.reason : null;
}

function currentRoundProblem({ gate, round }: ReviewChainTaskContext): string | null {
  if (gate.status === 'abandoned') return 'Review gate is abandoned; retry cannot reopen the closed chain.';
  if (gate.status === 'approved') return 'Review gate is already closed by approval.';
  if (gate.currentRoundId !== round.id || round.nextRoundId !== null || round.verdict !== null) return 'Task targets a stale or completed review round.';
  return null;
}

function readonlyRole(state: PluginState, proofs: PrivateProofReader, task: Task, { gate, round }: ReviewChainTaskContext): VerifiedTaskRole | TaskDenial {
  if (round.reviewTaskId !== task.id || task.memberId !== gate.reviewerId) return { kind: 'denied', reason: 'Task is not the independent reviewer of the current round.' };
  if (gate.status === 'waiting_decision') return { kind: 'denied', reason: 'Review gate requires an explicit decision before another review.' };
  const source = VerifiedSource.forRound(state, proofs, gate, round);
  return source && taskUsesReviewArtifact(task, round) ? { kind: 'ReadonlyReview', gate, round, source }
    : { kind: 'denied', reason: 'Review task does not target the exact current successful source artifact.' };
}

function sourceRole(state: PluginState, proofs: PrivateProofReader, task: Task, { gate, round }: ReviewChainTaskContext): VerifiedTaskRole | TaskDenial {
  if (!sourceRoundOwnsTask(task, gate, round)) return { kind: 'denied', reason: 'Task is not the unbound producer of the current review round.' };
  if (task.kind === 'implementation') return { kind: 'InitialSource', gate, round };
  const input = repairInput(state, proofs, task, gate, round);
  return input ? { kind: 'RepairSource', gate, round, input } : { kind: 'denied', reason: 'Repair input does not match its exact predecessor source artifact or current decision grant.' };
}

function sourceRoundOwnsTask(task: Task, gate: ReviewGate, round: ReviewRound): boolean {
  if (round.implementationTaskId !== task.id || round.artifact !== null || task.memberId !== gate.originalMemberId) return false;
  if (task.kind === 'implementation') return round.number === 1 && gate.implementationTaskId === task.id;
  return task.kind === 'repair' && round.repairTaskId === task.id && round.number >= 2;
}

function repairInput(state: PluginState, proofs: PrivateProofReader, task: Task, gate: ReviewGate, round: ReviewRound): RepairInput | null {
  const parents = state.rounds.filter(item => item.gateId === gate.id && item.teamId === gate.teamId && item.nextRoundId === round.id && item.number + 1 === round.number);
  if (parents.length !== 1) return null;
  const parent = parents[0]!;
  if (parent.artifact === null) {
    const grant = RecoveryGrantContext.forTask(state, proofs, task);
    return grant ? { kind: 'recover-output', grant } : null;
  }
  const source = VerifiedSource.forRound(state, proofs, gate, parent);
  return source && taskUsesReviewArtifact(task, parent) ? { kind: 'verified-output', source } : null;
}

export function reviewSourceTask(state: PluginState, gate: ReviewGate, taskId: string): Task | null {
  const matches = state.tasks.filter((candidate) => candidate.id === taskId && candidate.teamId === gate.teamId);
  return matches.length === 1 ? matches[0]! : null;
}

export function sourceTaskResultMatchesRound(source: Task, round: ReviewRound): boolean {
  return source.status === 'succeeded' && source.result?.outcome === 'succeeded' && sameReviewArtifact(source.result.artifact, round.artifact);
}

function sourceAttemptSnapshotMatches(attempt: Attempt, gate: ReviewGate, source: Task): boolean {
  return attempt.snapshot.task.id === source.id && attempt.snapshot.task.teamId === gate.teamId && attempt.snapshot.task.gateId === gate.id;
}

export function sourceAttemptMatchesRound(attempt: Attempt, gate: ReviewGate, source: Task, round: ReviewRound): boolean {
  const report = successfulAttemptReport(attempt);
  return report !== null && sameReviewArtifact(report.artifact, round.artifact) && sourceAttemptSnapshotMatches(attempt, gate, source);
}

export function currentReviewSourceArtifactMatches(state: PluginState, gate: ReviewGate, round: ReviewRound, proofs: PrivateProofReader): boolean {
  return VerifiedSource.forRound(state, proofs, gate, round) !== null;
}

function hasReviewArtifact(artifact: Artifact | null): artifact is Artifact {
  return artifact !== null && typeof artifact.value === 'string' && artifact.value.length > 0 && typeof artifact.resource === 'string' && artifact.resource.length > 0 &&
    (artifact.path === undefined || (typeof artifact.path === 'string' && artifact.path.length > 0));
}

export function sameReviewArtifact(left: Artifact | null | undefined, right: Artifact | null | undefined): boolean {
  if (!left || !right || !hasReviewArtifact(left) || !hasReviewArtifact(right)) return false;
  return left.kind === right.kind && left.value === right.value && left.resource === right.resource && left.path === right.path;
}

export function taskUsesReviewArtifact(task: Task, round: ReviewRound): boolean {
  return hasReviewArtifact(round.artifact) && task.inputArtifacts.length === 1 && sameReviewArtifact(task.inputArtifacts[0], round.artifact);
}

type RecoveryEpisode = { kind: 'first-pending' } | { kind: 'first-granted'; attempt: Attempt };

/** Parent report provenance permits producing missing output; it is deliberately not a VerifiedSource output capability. */
export class RecoveryGrantContext {
  private constructor(readonly task: Task, readonly gate: ReviewGate, readonly parent: ReviewRound, readonly child: ReviewRound,
    readonly source: AcceptedTaskReport, readonly scope: AssignmentScope, readonly decision: Decision, private readonly grant: RecoveryEpisode) {}
  get episode(): RecoveryEpisode { return this.grant; }
  static forTask(state: PluginState, proofs: PrivateProofReader, task: Task): RecoveryGrantContext | null {
    const topology = missingOutputRecoveryTopology(state, task);
    if (!topology) return null;
    const accepted = acceptedRecoveryParent(state, proofs, task, topology);
    if (!accepted) return null;
    const { gate, parent, child, decision } = topology;
    const episode = recoveryEpisode(state, task, gate, child, decision);
    return episode ? new RecoveryGrantContext(task, gate, parent, child, accepted.source, accepted.scope, decision, episode) : null;
  }
}

interface MissingOutputRecoveryTopology { gate: ReviewGate; parent: ReviewRound; child: ReviewRound; decision: Decision; }
function recoveryPredecessor(state: PluginState, gate: ReviewGate, child: ReviewRound): ReviewRound | null {
  const parents = state.rounds.filter(item => item.gateId === gate.id && item.teamId === gate.teamId && item.nextRoundId === child.id && item.number + 1 === child.number);
  if (parents.length !== 1) return null;
  return parents[0]!.artifact === null ? parents[0]! : null;
}

function missingOutputRecoveryTopology(state: PluginState, task: Task): MissingOutputRecoveryTopology | null {
  const context = reviewChainTaskContext(state, task);
  if (!context || task.kind !== 'repair' || currentRoundProblem(context) !== null || !sourceRoundOwnsTask(task, context.gate, context.round)) return null;
  const { gate, round: child } = context;
  const parent = recoveryPredecessor(state, gate, child);
  if (!parent) return null;
  const decision = continueDecisionForRound(state, gate, parent);
  return decision ? { gate, parent, child, decision } : null;
}

function acceptedRecoveryParent(state: PluginState, proofs: PrivateProofReader, task: Task, { gate, parent }: MissingOutputRecoveryTopology): { source: AcceptedTaskReport; scope: AssignmentScope } | null {
  const source = AcceptedTaskReport.current(state, proofs, gate.teamId, parent.implementationTaskId);
  if (!source || !sameDecisionSuccessorInputs(source.task, task)) return null;
  const scope = AssignmentScope.current(state, proofs, source.assignment);
  if (!scope || scope.data.kind === 'ungated' || scope.data.gate.id !== gate.id || scope.data.round.id !== parent.id) return null;
  return { source, scope };
}

function recoveryEpisode(state: PluginState, task: Task, gate: ReviewGate, child: ReviewRound, decision: Decision): RecoveryEpisode | null {
  if (decisionHasNoContinuationAttempt(decision)) return firstPendingRecoveryEpisode(task);
  const grant = decisionGrantAttempt(state, decision, gate, task.id);
  return grant !== null && grant.origin === 'decision' && task.attemptIds[0] === grant.id && decisionGrantSnapshotMatches(grant, decision, gate, child, task)
    ? { kind: 'first-granted', attempt: grant } : null;
}

function firstPendingRecoveryEpisode(task: Task): RecoveryEpisode | null {
  return task.nextAttemptOrigin === 'decision' && task.attemptIds.length === 0 && task.currentAttemptId === null &&
    ['pending', 'ready', 'blocked'].includes(task.status) ? { kind: 'first-pending' } : null;
}

function isContinueDecisionForRound(decision: Decision, gate: ReviewGate, parent: ReviewRound): boolean {
  const target = decision.continuationTarget;
  const answerContinues = decision.answer !== null && resolveDecisionAnswer(decision.options, decision.answer).action === 'continue';
  return decision.teamId === gate.teamId && decision.status === 'answered' && answerContinues && target?.kind === 'review_gate' &&
    target.gateId === gate.id && target.roundId === parent.id;
}

export function continueDecisionForRound(state: PluginState, gate: ReviewGate, parent: ReviewRound): Decision | null {
  const matches = state.decisions.filter((decision) => isContinueDecisionForRound(decision, gate, parent));
  if (matches.length !== 1) return null;
  const decision = matches[0]!;
  const team = state.teams.find(item => item.id === gate.teamId);
  return team?.createdBy === decision.answeredBy ? decision : null;
}

export function decisionHasNoContinuationAttempt(decision: Decision): boolean {
  return decision.continuationAttemptId === undefined || decision.continuationAttemptId === null;
}

export function decisionGrantAttempt(state: PluginState, decision: Decision, gate: ReviewGate, taskId: string): Attempt | null {
  if (!decision.continuationAttemptId) return null;
  const matches = state.attempts.filter((attempt) => attempt.id === decision.continuationAttemptId && attempt.teamId === gate.teamId && attempt.taskId === taskId);
  return matches.length === 1 ? matches[0]! : null;
}

export function attemptTargetsDecisionTask(attempt: Attempt, task: Task, gate: ReviewGate): boolean {
  return attempt.taskId === task.id && attempt.teamId === gate.teamId && attempt.memberId === task.memberId;
}

export function snapshotTargetsDecisionChild(snapshotTask: Task, taskId: string, gate: ReviewGate, child: ReviewRound): boolean {
  return snapshotTask.id === taskId && snapshotTask.teamId === gate.teamId && snapshotTask.gateId === gate.id && snapshotTask.reviewRoundId === child.id;
}

export function decisionGrantSnapshotMatches(grant: Attempt, decision: Decision, gate: ReviewGate, child: ReviewRound, task: Task): boolean {
  const continuation = grant.snapshot.continuation;
  return attemptTargetsDecisionTask(grant, task, gate) && snapshotTargetsDecisionChild(grant.snapshot.task, task.id, gate, child) &&
    decisionContinuationMatches(decision, continuation) && sameDecisionSuccessorInputs(grant.snapshot.task, task);
}

export function decisionContinuationMatches(decision: Decision, continuation: Attempt['snapshot']['continuation']): boolean {
  return continuation !== undefined && decision.answer !== null && continuation.decisionId === decision.id &&
    continuation.answer === decision.answer && resolveDecisionAnswer(decision.options, continuation.answer).action === 'continue';
}

export function sameDecisionSuccessorInputs(grantTask: Task, currentTask: Task): boolean {
  return grantTask.writeResource === currentTask.writeResource && grantTask.inputArtifacts.length === currentTask.inputArtifacts.length &&
    grantTask.inputArtifacts.every((artifact, index) => sameReviewArtifact(artifact, currentTask.inputArtifacts[index]));
}
