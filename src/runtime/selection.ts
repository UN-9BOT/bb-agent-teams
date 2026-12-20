import type { Artifact, Attempt, Decision, Dependency, Member, PluginState, ReviewGate, ReviewRound, Task, Team, WaitReason } from '../contracts/model.js';
import { sameDecisionSuccessorInputs, continueDecisionForRound, decisionHasNoContinuationAttempt, decisionGrantAttempt, attemptTargetsDecisionTask, snapshotTargetsDecisionChild, decisionGrantSnapshotMatches, decisionContinuationMatches, reviewChainTaskProblem, currentReviewSourceArtifactMatches, reviewSourceTask, sourceTaskResultMatchesRound, sourceAttemptMatchesRound, sameReviewArtifact, taskUsesReviewArtifact } from '../domain/review-chain-policy.js';
import type { PrivateProofReader } from '../contracts/private-proofs.js';
import { AcceptedTaskReport } from '../domain/source-evidence.js';
import { resolveDecisionAnswer } from '../domain/decision-answer-policy.js';

import { isExecutionOutstanding as isActiveAttempt, successfulAttemptReport } from '../domain/attempt-execution.js';
export { ACTIVE_ATTEMPT_STATUSES, isExecutionOutstanding as isActiveAttempt } from '../domain/attempt-execution.js';
const BLOCKED_BY_DECISION = 'decision';

export function taskOrder(a: Task, b: Task): number {
  return b.priority - a.priority || a.createdAt - b.createdAt || a.id.localeCompare(b.id);
}

function teamWaitReason(team: Team): WaitReason | null {
  if (team.status === 'paused') return reason('paused', 'Team is paused; no new turns are dispatched.', [team.id]);
  if (team.status !== 'active') return reason('stopped', 'Team is not accepting new assignments.', [team.id]);
  return null;
}

function decisionWaitReason(task: Task): WaitReason | null {
  if (task.status !== 'waiting_decision' && task.waitReason?.code !== BLOCKED_BY_DECISION) return null;
  return task.waitReason ?? reason('decision', 'Waiting for an authorized decision.', [task.id]);
}

function memberWaitReason(state: PluginState, task: Task, team: Team, member: Member | null): WaitReason | null {
  if (!task.memberId || !member) return reason('unassigned', 'Task has no assigned team member.', [task.id]);
  return memberAssignmentWaitReason(team, member) ?? memberAvailabilityWaitReason(state, member);
}

function memberAssignmentWaitReason(team: Team, member: Member): WaitReason | null {
  if (member.teamId !== team.id || member.status === 'retired') return reason('unassigned', 'Assigned member is not available in this team.', [member.id]);
  return null;
}

function memberAvailabilityWaitReason(state: PluginState, member: Member): WaitReason | null {
  if (member.status === 'missing') {
    return reason('thread_missing', 'Member thread is missing; replace the session explicitly before dispatch.', [member.id]);
  }
  if (member.status === 'busy' || state.attempts.some((item) => item.memberId === member.id && isActiveAttempt(item))) {
    return reason('member_busy', 'Member already has an active assignment.', [member.id]);
  }
  return null;
}

function permissionWaitReason(task: Task, member: Member | null): WaitReason | null {
  if (!member || task.kind === 'message') return null;
  return task.kind === 'review' ? reviewPermissionWaitReason(task, member) : writePermissionWaitReason(task, member);
}

function reviewPermissionWaitReason(task: Task, member: Member): WaitReason | null {
  if (member.permissionMode !== 'read') return reason('review_input', 'Review assignments require a read-mode member.', [member.id]);
  if (task.inputArtifacts.length === 0) return reason('review_input', 'Review requires a pinned SHA or immutable input artifact.', [task.id]);
  return null;
}

function writePermissionWaitReason(task: Task, member: Member): WaitReason | null {
  if (member.permissionMode === 'write' && !task.writeResource) return reason('missing_resource', 'A writable task requires an assigned worktree/resource.', [member.id]);
  if (member.permissionMode === 'read' && task.writeResource) return reason('missing_resource', 'A read-mode member cannot be assigned a write resource.', [task.id, member.id]);
  return null;
}

function resourceWaitReason(state: PluginState, task: Task): WaitReason | null {
  if (!task.writeResource) return null;
  const conflict = state.locks.find((lock) => lock.attemptId !== task.currentAttemptId && resourcesConflict(task.writeResource!, lock.resource));
  if (!conflict) return null;
  return reason('resource_busy', 'Another active attempt holds a conflicting write resource.', [conflict.resource, conflict.attemptId]);
}

function teamLimitWaitReason(state: PluginState, team: Team): WaitReason | null {
  const activeForTeam = state.attempts.filter((item) => item.teamId === team.id && isActiveAttempt(item)).length;
  if (activeForTeam < team.limits.parallel) return null;
  return reason('team_limit', 'Team parallel-assignment limit is full.', [team.id]);
}

export function waitReason(state: PluginState, task: Task, team: Team, member: Member | null, proofs: PrivateProofReader): WaitReason | null {
  const chainProblem = reviewChainTaskProblem(state, task, proofs);
  return teamWaitReason(team)
    ?? (chainProblem ? reason('review_input', chainProblem, [task.id]) : null)
    ?? decisionWaitReason(task)
    ?? dependencyBlocker(state, task.dependencies, proofs)
    ?? memberWaitReason(state, task, team, member)
    ?? permissionWaitReason(task, member)
    ?? resourceWaitReason(state, task)
    ?? teamLimitWaitReason(state, team);
}

const CANDIDATE_STATUSES = new Set<Task['status']>(['ready', 'pending', 'blocked']);

export function isCandidate(task: Task): boolean {
  return (CANDIDATE_STATUSES.has(task.status) || (task.status === 'failed' && task.nextAttemptOrigin === 'automatic')) &&
    (task.result === null || task.nextAttemptOrigin !== undefined) && task.waitReason?.code !== BLOCKED_BY_DECISION;
}

export function resourcesConflict(a: string, b: string): boolean {
  const left = normalizeResource(a);
  const right = normalizeResource(b);
  if (left === right) return true;
  if (left.includes('://') || right.includes('://')) return false;
  return left.startsWith(right.endsWith('/') ? right : right + '/') || right.startsWith(left.endsWith('/') ? left : left + '/');
}

export function normalizeResource(resource: string): string {
  const normalized = resource.replaceAll('\\', '/').replace(/\/{2,}/gu, '/').replace(/\/$/u, '');
  return normalized || '/';
}

function approvedReviewRound(state: PluginState, gate: ReviewGate, proofs: PrivateProofReader): ReviewRound | null {
  const matches = state.rounds.filter((candidate) => candidate.id === gate.currentRoundId && candidate.teamId === gate.teamId && candidate.gateId === gate.id);
  if (matches.length !== 1) return null;
  const round = matches[0]!;
  if (round.verdict !== 'approved' || !isCurrentReviewRoundLeaf(round, gate)) return null;
  return reviewRoundSourceLineageIsValid(state, gate, round) && currentReviewSourceArtifactMatches(state, gate, round, proofs) ? round : null;
}

export function reviewRoundSourceLineageIsValid(state: PluginState, gate: ReviewGate, current: ReviewRound, pendingDecisionId?: string): boolean {
  const matches = state.rounds.filter((candidate) => candidate.id === current.id && reviewRoundBelongsToGate(candidate, gate));
  if (matches.length !== 1) return false;
  const chain = reviewRoundChain(state, gate, current);
  if (!chain) return false;
  return initialImplementationRoundIsValid(state, gate, chain[0]!) && reviewRoundTransitionsMatch(state, gate, chain, pendingDecisionId);
}

function initialImplementationRoundIsValid(state: PluginState, gate: ReviewGate, initial: ReviewRound): boolean {
  const source = reviewSourceTask(state, gate, initial.implementationTaskId);
  return initial.number === 1 && initial.implementationTaskId === gate.implementationTaskId && source !== null && source.kind === 'implementation' && source.gateId === gate.id;
}

function reviewRoundTransitionsMatch(state: PluginState, gate: ReviewGate, chain: ReviewRound[], pendingDecisionId?: string): boolean {
  for (let index = 1; index < chain.length; index += 1) {
    if (!reviewRoundTransitionIsValid(state, gate, chain[index - 1]!, chain[index]!, pendingDecisionId)) return false;
  }
  return true;
}

function reviewRoundBelongsToGate(round: ReviewRound, gate: ReviewGate): boolean {
  return round.teamId === gate.teamId && round.gateId === gate.id;
}

function isDirectReviewPredecessor(candidate: ReviewRound, child: ReviewRound, gate: ReviewGate): boolean {
  return candidate.nextRoundId === child.id && reviewRoundBelongsToGate(candidate, gate) && candidate.number + 1 === child.number;
}

function previousReviewRound(state: PluginState, gate: ReviewGate, child: ReviewRound): ReviewRound | null {
  const matches = state.rounds.filter((candidate) => isDirectReviewPredecessor(candidate, child, gate));
  return matches.length === 1 ? matches[0]! : null;
}

function isCurrentReviewRoundLeaf(round: ReviewRound, gate: ReviewGate): boolean {
  return Number.isSafeInteger(round.number) && round.number >= 1 && reviewRoundBelongsToGate(round, gate) && round.nextRoundId === null;
}

function reviewRoundChain(state: PluginState, gate: ReviewGate, current: ReviewRound): ReviewRound[] | null {
  if (!Number.isSafeInteger(current.number) || current.number < 1 || !reviewRoundBelongsToGate(current, gate)) return null;
  const reverse: ReviewRound[] = [current];
  let child = current;
  // Every linked predecessor is exactly one round earlier, so the walk strictly decreases.
  while (child.number > 1) {
    const parent = previousReviewRound(state, gate, child);
    if (!parent) return null;
    reverse.push(parent);
    child = parent;
  }
  if (child.number !== 1 || child.implementationTaskId !== gate.implementationTaskId) return null;
  return reverse.reverse();
}

function reviewRoundLinkMatches(gate: ReviewGate, parent: ReviewRound, child: ReviewRound): boolean {
  return parent.nextRoundId === child.id && child.number === parent.number + 1 && reviewRoundBelongsToGate(parent, gate) && reviewRoundBelongsToGate(child, gate);
}

function decisionReviewSuccessorIsValid(state: PluginState, gate: ReviewGate, parent: ReviewRound, child: ReviewRound, pendingDecisionId?: string): boolean {
  return child.repairTaskId === null && (decisionAttemptMatchesRound(state, gate, parent, child, child.reviewTaskId) ||
    pendingDecisionCandidateMatches(state, gate, parent, child, child.reviewTaskId, pendingDecisionId));
}

function isRepairSourceForRound(source: Task, gate: ReviewGate, round: ReviewRound): boolean {
  return source.kind === 'repair' && source.gateId === gate.id && source.reviewRoundId === round.id && round.implementationTaskId === source.id;
}

function repairReviewSuccessorIsValid(state: PluginState, gate: ReviewGate, parent: ReviewRound, child: ReviewRound, pendingDecisionId?: string): boolean {
  const source = reviewSourceTask(state, gate, child.implementationTaskId);
  if (!source || !isRepairSourceForRound(source, gate, child)) return false;
  return parent.repairTaskId === source.id || decisionAttemptMatchesRound(state, gate, parent, child, source.id) ||
    pendingDecisionCandidateMatches(state, gate, parent, child, source.id, pendingDecisionId);
}

function reviewRoundTransitionIsValid(state: PluginState, gate: ReviewGate, parent: ReviewRound, child: ReviewRound, pendingDecisionId?: string): boolean {
  if (!reviewRoundLinkMatches(gate, parent, child)) return false;
  if (child.implementationTaskId === parent.implementationTaskId) return decisionReviewSuccessorIsValid(state, gate, parent, child, pendingDecisionId);
  return repairReviewSuccessorIsValid(state, gate, parent, child, pendingDecisionId);
}






function decisionGrantIsSettled(attempt: Attempt): boolean {
  return attempt.origin === 'decision' && (attempt.turnEnded || attempt.result !== null) && (attempt.status === 'failed' || attempt.status === 'succeeded');
}





function latestDecisionTaskAttempt(state: PluginState, task: Task): Attempt | null {
  const latestId = task.attemptIds.at(-1) ?? null;
  if (latestId === null || (task.currentAttemptId !== null && task.currentAttemptId !== latestId)) return null;
  const matches = state.attempts.filter((attempt) => attempt.id === latestId && attempt.teamId === task.teamId && attempt.taskId === task.id);
  return matches.length === 1 ? matches[0]! : null;
}


function sameDecisionSuccessorInstructions(grantTask: Task, currentTask: Task, task: Task): boolean {
  return grantTask.kind === task.kind && currentTask.kind === task.kind && grantTask.memberId === task.memberId &&
    currentTask.memberId === task.memberId && sameDecisionSuccessorInputs(grantTask, currentTask);
}

function sameDecisionSuccessor(grant: Attempt, current: Attempt, gate: ReviewGate, child: ReviewRound, task: Task): boolean {
  return attemptTargetsDecisionTask(grant, task, gate) && attemptTargetsDecisionTask(current, task, gate) &&
    snapshotTargetsDecisionChild(grant.snapshot.task, task.id, gate, child) && snapshotTargetsDecisionChild(current.snapshot.task, task.id, gate, child) &&
    sameDecisionSuccessorInstructions(grant.snapshot.task, current.snapshot.task, task);
}

function currentAttemptBelongsToDecisionGrant(grant: Attempt, current: Attempt, decision: Decision): boolean {
  const originIsAdmissible = current.origin === 'manual' || current.origin === 'automatic' || (current.origin === 'decision' && current.id === grant.id);
  const continuation = current.snapshot.continuation;
  const continuationIsAdmissible = continuation === undefined || decisionContinuationMatches(decision, continuation);
  return originIsAdmissible && continuationIsAdmissible;
}

type DecisionRetryGrantContext = { decision: Decision; task: Task; grant: Attempt };

function decisionRetryGrantContext(state: PluginState, gate: ReviewGate, parent: ReviewRound, child: ReviewRound, taskId: string): DecisionRetryGrantContext | null {
  const decision = continueDecisionForRound(state, gate, parent);
  const task = reviewSourceTask(state, gate, taskId);
  if (decision === null || task === null) return null;
  const firstAttemptId = task.attemptIds[0] ?? null;
  if (firstAttemptId === null) return null;
  const grant = decisionGrantAttempt(state, decision, gate, taskId);
  if (grant === null || !decisionGrantIsSettled(grant)) return null;
  if (firstAttemptId !== grant.id) return null;
  if (!decisionGrantSnapshotMatches(grant, decision, gate, child, task)) return null;
  return { decision, task, grant };
}

function latestDecisionSuccessorAttempt(state: PluginState, context: DecisionRetryGrantContext, gate: ReviewGate, child: ReviewRound): Attempt | null {
  const current = latestDecisionTaskAttempt(state, context.task);
  if (current === null) return null;
  if (!currentAttemptBelongsToDecisionGrant(context.grant, current, context.decision) || !sameDecisionSuccessor(context.grant, current, gate, child, context.task)) return null;
  return current;
}

function decisionRetryLineage(
  state: PluginState, gate: ReviewGate, parent: ReviewRound, child: ReviewRound, taskId: string,
): { task: Task; grant: Attempt; current: Attempt } | null {
  const context = decisionRetryGrantContext(state, gate, parent, child, taskId);
  if (context === null) return null;
  const current = latestDecisionSuccessorAttempt(state, context, gate, child);
  if (current === null) return null;
  return { task: context.task, grant: context.grant, current };
}

function decisionAttemptMatchesRound(state: PluginState, gate: ReviewGate, parent: ReviewRound, child: ReviewRound, taskId: string): boolean {
  const lineage = decisionRetryLineage(state, gate, parent, child, taskId);
  return lineage !== null && sourceTaskResultMatchesRound(lineage.task, child) &&
    sourceAttemptMatchesRound(lineage.current, gate, lineage.task, child);
}

function pendingDecisionTaskMatches(task: Task, gate: ReviewGate, child: ReviewRound, taskId: string): boolean {
  if (!pendingDecisionTaskIdentityMatches(task, gate, child, taskId)) return false;
  return pendingRepairTaskMatches(task, gate, child) || pendingReviewTaskMatches(task, gate, child);
}

function pendingDecisionTaskIdentityMatches(task: Task, gate: ReviewGate, child: ReviewRound, taskId: string): boolean {
  return task.id === taskId && task.teamId === gate.teamId && task.gateId === gate.id && task.reviewRoundId === child.id &&
    task.currentAttemptId === null && task.attemptIds.length === 0 && isCandidate(task);
}

function pendingRepairTaskMatches(task: Task, gate: ReviewGate, child: ReviewRound): boolean {
  return task.id === child.implementationTaskId && task.kind === 'repair' && child.repairTaskId === task.id && task.memberId === gate.originalMemberId;
}

function pendingReviewTaskMatches(task: Task, gate: ReviewGate, child: ReviewRound): boolean {
  return task.id === child.reviewTaskId && task.kind === 'review' && child.repairTaskId === null && task.memberId === gate.reviewerId;
}

function pendingDecisionCandidateMatches(state: PluginState, gate: ReviewGate, parent: ReviewRound, child: ReviewRound, taskId: string, pendingDecisionId?: string): boolean {
  if (!pendingDecisionId || gate.currentRoundId !== child.id) return false;
  const decision = continueDecisionForRound(state, gate, parent);
  if (!decision || decision.id !== pendingDecisionId || !decisionHasNoContinuationAttempt(decision)) return false;
  const task = reviewSourceTask(state, gate, taskId);
  return task !== null && pendingDecisionTaskMatches(task, gate, child, taskId);
}









function approvedReviewTask(state: PluginState, gate: ReviewGate, round: ReviewRound): Task | null {
  const review = state.tasks.find((candidate) => candidate.id === round.reviewTaskId && candidate.teamId === gate.teamId);
  if (!review || review.kind !== 'review' || review.gateId !== gate.id || review.reviewRoundId !== round.id || review.memberId !== gate.reviewerId || !taskUsesReviewArtifact(review, round)) return null;
  return review;
}

function reviewTaskHasApprovedResult(review: Task, round: ReviewRound): boolean {
  return review.status === 'succeeded' && review.result?.outcome === 'succeeded' && review.result.verdict === 'approved' && Boolean(review.currentAttemptId) && sameReviewArtifact(review.result.artifact, round.artifact);
}

function approvedReviewAttemptSettled(state: PluginState, gate: ReviewGate, round: ReviewRound, review: Task, proofs: PrivateProofReader): boolean {
  if (!review.currentAttemptId) return false;
  const matches = state.attempts.filter((candidate) => candidate.id === review.currentAttemptId && candidate.teamId === gate.teamId && candidate.taskId === review.id);
  if (matches.length !== 1) return false;
  const attempt = matches[0]!;
  const accepted = AcceptedTaskReport.current(state, proofs, gate.teamId, review.id);
  return accepted !== null && approvedAttemptMatchesReview(attempt, gate, round, review) && approvedAttemptEndedApproved(attempt, round);
}

function approvedAttemptMatchesReview(attempt: Attempt, gate: ReviewGate, round: ReviewRound, review: Task): boolean {
  return attempt.taskId === review.id && attempt.teamId === gate.teamId && attempt.memberId === review.memberId &&
    attempt.snapshot.task.id === review.id && attempt.snapshot.task.teamId === gate.teamId && attempt.snapshot.task.gateId === gate.id &&
    attempt.snapshot.task.reviewRoundId === round.id && taskUsesReviewArtifact(attempt.snapshot.task, round);
}

function approvedAttemptEndedApproved(attempt: Attempt, round: ReviewRound): boolean {
  const report = successfulAttemptReport(attempt);
  return report !== null && report.verdict === 'approved' && sameReviewArtifact(report.artifact, round.artifact);
}

function approvedGateIsSettled(state: PluginState, gate: PluginState['gates'][number], proofs: PrivateProofReader): boolean {
  const round = approvedReviewRound(state, gate, proofs);
  if (!round) return false;
  const review = approvedReviewTask(state, gate, round);
  return Boolean(review && reviewTaskHasApprovedResult(review, round) && approvedReviewAttemptSettled(state, gate, round, review, proofs));
}

function taskDependencyBlocker(state: PluginState, dependencyId: string): WaitReason | null {
  const predecessor = state.tasks.find((candidate) => candidate.id === dependencyId);
  if (predecessor?.status !== 'succeeded' || predecessor.result?.outcome !== 'succeeded') {
    return reason('dependency', 'Waiting for a successful predecessor task.', [dependencyId]);
  }
  const attemptId = predecessor.currentAttemptId;
  if (!attemptId) return null;
  const attempt = state.attempts.find((candidate) => candidate.id === attemptId);
  return successfulAttemptReport(attempt) !== null ? null :
    reason('dependency', 'Waiting for the predecessor current successful report.', [dependencyId, attemptId]);
}

function gateDependencyBlocker(state: PluginState, dependencyId: string, proofs: PrivateProofReader): WaitReason | null {
  const gate = state.gates.find((candidate) => candidate.id === dependencyId);
  if (gate?.status !== 'approved') return reason('dependency', 'Waiting for the review gate to be approved.', [dependencyId]);
  return approvedGateIsSettled(state, gate, proofs) ? null :
    reason('dependency', 'Waiting for the successful current review report.', [gate.id, gate.currentRoundId]);
}

export function dependencyBlocker(state: PluginState, dependencies: Dependency[], proofs: PrivateProofReader): WaitReason | null {
  for (const dependency of dependencies) {
    const blocker = dependency.kind === 'task' ? taskDependencyBlocker(state, dependency.id) : gateDependencyBlocker(state, dependency.id, proofs);
    if (blocker) return blocker;
  }
  return null;
}

export function reason(code: WaitReason['code'], message: string, relatedIds: string[]): WaitReason {
  return { code, message, relatedIds };
}

export function renderAssignment(args: {
  task: Task;
  member: Member;
  attemptId: string;
  operationKey: string;
  continuation?: { decisionId: string; answer: string };
}): string {
  const { task, member, attemptId, operationKey } = args;
  const sections = [
    'Agent Teams assignment',
    'Operation marker: [bb-agent-teams operationKey=' + operationKey + ']',
    'Team ID: ' + task.teamId,
    'Attempt ID: ' + attemptId,
    'Task ID: ' + task.id,
    'Task kind: ' + task.kind,
    'Role: ' + member.role,
    'Instructions: ' + member.instructions,
    permissionSection(member),
    'Task: ' + task.name,
    task.description,
    acceptanceSection(task),
    dependencySection(task),
    writeResourceSection(task),
    inputArtifactSection(task),
    continuationSection(args.continuation),
    resultInstruction(task, attemptId),
  ];
  return sections.filter(Boolean).join('\n\n');
}

function permissionSection(member: Member): string {
  return member.permissionMode === 'read' ? 'Permission intent: read-only review; inspect the pinned artifact and do not modify the workspace.' : 'Permission intent: write only through the assigned resource.';
}

function acceptanceSection(task: Task): string {
  return task.acceptance.length ? 'Acceptance criteria:\n' + task.acceptance.map((item) => '- ' + item).join('\n') : 'Acceptance criteria: none specified';
}

function dependencySection(task: Task): string {
  return task.dependencies.length ? 'Completed dependencies:\n' + task.dependencies.map((item) => '- ' + item.kind + ':' + item.id).join('\n') : 'Dependencies: none';
}

function writeResourceSection(task: Task): string {
  return task.writeResource ? 'Assigned write resource: ' + task.writeResource : 'No write resource is assigned.';
}

function inputArtifactSection(task: Task): string {
  return task.inputArtifacts.length ? 'Input artifacts:\n' + task.inputArtifacts.map(inputArtifactLine).join('\n') : '';
}

function inputArtifactLine(item: Task['inputArtifacts'][number]): string {
  return '- ' + item.kind + ' ' + item.value + ' (' + item.resource + (item.path ? '; path: ' + item.path : '') + ')';
}

function continuationSection(continuation: { decisionId: string; answer: string } | undefined): string {
  return continuation ? 'Decision continuation (' + continuation.decisionId + '):\n' + continuation.answer : '';
}

function resultInstruction(task: Task, attemptId: string): string {
  if (task.kind === 'message') return 'This is a standalone message turn; no structured task report is required.';
  const review = task.kind === 'review';
  const example = {
    teamId: task.teamId,
    attemptId,
    result: {
      outcome: 'succeeded',
      summary: 'Describe the result',
      evidence: ['Command and observed result'],
      checks: [],
      ...(review ? { verdict: 'approved', artifact: task.inputArtifacts[0] } : {}),
    },
  };
  const reportRules = review
    ? 'Identify the exact input artifact in artifact. A successful review must include a verdict that reflects your findings: approved, changes_requested, or needs_decision. Omit verdict for failed or blocked reviews. Include findings for changes_requested.'
    : 'Put any review conclusion in summary or evidence. Omit verdict and findings.';
  const instructions = [
    'Before the turn ends, call bb_agent_teams_worker with command "attempt.report". Do not send an actor or permission field.',
    'Input: ' + JSON.stringify(example),
    'Report the actual outcome (succeeded, failed, or blocked) and use passed, failed, or not_run for each check status.',
    'Evidence is an array of strings, for example ["Command and observed result"]. Replace the example with observed evidence.',
    reportRules,
  ];
  if (task.kind === 'implementation' || task.kind === 'repair') {
    instructions.push('For implementation or repair evidence, report artifact kind sha with the full commit SHA (value), repository root (resource), and relative file path (path).');
  }
  return instructions.join('\n');
}
