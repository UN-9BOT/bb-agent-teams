import type { PrivateProofReader, PrivateProofTransaction } from '../contracts/private-proofs.js';
import { AcceptedReportEvidence, acceptedProjectionConflicts } from '../domain/accepted-report.js';
import type { Artifact, Attempt, AttemptOrigin, AssignmentSnapshot, Decision, HostNoTurnSettlementProof, NoTurnSettlementProof, Outbox, PluginState, Task, Team, Member, WaitReason } from '../contracts/model.js';
import type { CommandInputs } from '../contracts/commands.js';
import type { DeliveryReceipt, HostEvent, HostPort, Reconciliation, Runtime, RuntimeOptions, Services, ThreadInfo } from '../contracts/ports.js';
import { AssignedTaskContext, reviewChainTaskContext, reviewChainTaskProblem } from '../domain/review-chain-policy.js';
import { notificationOperationKey } from '../contracts/notifications.js';
import { CurrentAssignment } from '../domain/source-evidence.js';
import { GenericDecisionContext } from '../domain/generic-decision.js';
import { NativeAssociation, nativeIdentity as receiptIdentityFromProof } from '../domain/native-association.js';
import { recordNativeSettlement, requestSequenceEventMatches } from '../domain/native-settlement.js';
import { ClosedUnsentAssignmentOrigin, recordHostRearmOrigin, recordInitialAssignmentOrigin } from '../domain/assignment-origin.js';
import { AssignmentEffectPermit } from './assignment-effect.js';
import { isActiveAttempt, isCandidate, reason, renderAssignment, reviewRoundSourceLineageIsValid, taskOrder, waitReason } from './selection.js';

interface Reservation { attemptId: string; outboxId: string; }
interface VerifiedReviewInput { artifacts: Artifact[]; environmentId: string; }
interface ReadyCandidateMember { member: Member; verifiedReviewInput: VerifiedReviewInput | null; }
interface ReservationContext { task: Task; team: Team; member: Member; decision: Decision | null; verifiedReviewInput: VerifiedReviewInput | null; origin: AttemptOrigin; }
type ReservationTransactionResult = { wait: WaitReason; published?: Published } | { reservation: Reservation; published: Published };
interface Published { teamId: string; cursor: number; }
interface PreparedOutbox { outbox: Outbox; team: Team; member: Member | null; attempt: Attempt | null; }
interface AssignmentStartEntities { attempt: Attempt; task: Task; member: Member; }
interface ReceiptContext { outbox: Outbox; team: Team; member: Member | null; attempt: Attempt | null; }
interface DecisionContinuationContext { proofs: PrivateProofReader; state: PluginState; decision: Decision; task: Task; team: Team; member: Member; gate: PluginState['gates'][number]; originRound: PluginState['rounds'][number]; childRound: PluginState['rounds'][number]; }
interface DecisionContinuationCandidate { task: Task; gate: PluginState['gates'][number]; originRound: PluginState['rounds'][number]; childRound: PluginState['rounds'][number]; }
interface ReconciliationContext { task: Task; attempt: Attempt; outbox: Outbox; }
interface ReportedOccupancyContext { attempt: Attempt; task: Task; team: Team; member: Member; outbox: Outbox; sessionVersion: number; }
interface AttemptEventContext { attempt: Attempt; task: Task; team: Team; member: Member; }
interface MessageEventContext { outbox: Outbox; task: Task; team: Team; }
interface PendingMessageContext { outbox: Outbox; task: Task; team: Team; member: Member; }
interface CurrentPendingMessageWait { row: Outbox; task: Task; team: Team; attempt: Attempt | null; }
interface PreparedMessageDelivery extends PendingMessageContext { threadId: string; info: ThreadInfo; }
interface PendingMessagePreparation { row: Outbox; entities: PendingMessageContext; }
interface NotificationContext { outbox: Outbox; team: Team; }
interface PreparedCaptainMessage { outbox: Outbox; team: Team; threadId: string; info: ThreadInfo; }
interface CandidateDispatchContext { proofs: PrivateProofReader; state: PluginState; task: Task; team: Team; member: Member | null; }
interface CurrentTaskContext { proofs: PrivateProofReader; state: PluginState; task: Task; }
interface CurrentTaskAttemptContext extends CurrentTaskContext { attempt: Attempt | null; }
interface PendingAssignmentContext { outbox: Outbox; attempt: Attempt; task: Task; team: Team; }
interface PendingOutboxLookup { state: PluginState; outbox: Outbox; }
type TurnEvent = Exclude<HostEvent, { type: 'missing' }>;
type EndEvent = Extract<TurnEvent, { type: 'ended' }>;
type EndedReconciliation = Extract<Reconciliation, { status: 'delivered' }>;
type NativeProof = NonNullable<Outbox['deliveryProof']>;

function bindEventIdentityToOutbox(outbox: Outbox, event: TurnEvent): void {
  const proof = outbox.deliveryProof;
  if (proof?.kind === 'request_sequence') outbox.deliveryProof = { ...proof, requestId: event.requestId, ...(event.turnId ? { turnId: event.turnId } : {}) };
  outbox.requestId = event.requestId;
  outbox.status = 'delivered';
  outbox.error = null;
}

function attemptStatusAfterReceipt(attempt: Attempt, outbox: Outbox): Attempt['status'] {
  if (attempt.status === 'timed_out') return 'timed_out';
  if (outbox.status === 'delivery_unknown') return 'delivery_unknown';
  return attempt.status === 'running' ? 'running' : 'queued';
}

function receiptTaskStateAfterAttempt(attempt: Attempt, proof?: NativeProof): { status: Task['status']; waitReason: WaitReason | null } {
  if (attempt.status === 'delivery_unknown') {
    if (proof?.kind === 'thread_identity' && attempt.snapshot.member.threadId === null) {
      return {
        status: 'dispatching',
        waitReason: reason('awaiting_start', 'BB created the worker thread. Waiting for a verified assignment turn start.', [attempt.id]),
      };
    }
    return { status: 'blocked', waitReason: reason('delivery_unknown', 'BB delivery remains unverified.', [attempt.id]) };
  }
  if (attempt.status === 'queued') {
    const waitReason = attempt.queueId === null ? null :
      reason('awaiting_start', 'BB accepted the assignment into its queue. Waiting for a verified worker turn start.', [attempt.id]);
    return { status: 'dispatching', waitReason };
  }
  return { status: 'running', waitReason: null };
}

function needsQueuedTaskProjection(task: Task): boolean {
  return task.status === 'blocked' && task.waitReason?.code === 'delivery_unknown' && task.result === null;
}

function isUnresolvedQueuedAttempt(attempt: Attempt): boolean {
  return attempt.status === 'queued' && !attempt.turnEnded && attempt.result === null && attempt.error === null && attempt.leaseToken === null;
}

function hasSavedQueueReceipt(outbox: Outbox, attempt: Attempt): boolean {
  const proof = outbox.deliveryProof;
  return outbox.status === 'delivered' && outbox.leaseToken === null && outbox.threadId === attempt.threadId &&
    proof?.kind === 'queue_effect' && proof.queueId === outbox.queueId && proof.queueId === attempt.queueId;
}

type MessageReceiptProofFlags = { requestSequence: boolean; queueEffect: boolean };

function messageReceiptProofFlags(outbox: Outbox, receipt: DeliveryReceipt): MessageReceiptProofFlags {
  const native = NativeAssociation.receipt(outbox, receipt);
  return { requestSequence: native?.proof.kind === 'request_sequence', queueEffect: native?.proof.kind === 'queue_effect' };
}

function messageTaskStateAfterReceipt(proof: NativeProof, flags: MessageReceiptProofFlags, outboxId: string): { status: Task['status']; waitReason: WaitReason | null } {
  if (flags.requestSequence && proof.kind === 'request_sequence' && !proof.requestId) return { status: 'dispatching', waitReason: null };
  if (flags.queueEffect || !flags.requestSequence) return {
    status: 'blocked', waitReason: reason('delivery_unknown', 'BB acknowledged the message without an authenticated worker request/turn identity.', [outboxId]),
  };
  return { status: 'running', waitReason: null };
}

function hostEventKey(event: TurnEvent): string {
  return JSON.stringify([event.type, event.threadId, event.requestId, event.turnId, event.requestSequence ?? null]);
}

const TERMINAL_TASK_STATUSES = new Set<Task['status']>(['succeeded', 'failed', 'cancelled']);
const RECOVERABLE_OUTBOX_STATUSES = new Set<Outbox['status']>(['sending', 'delivery_unknown']);
const MAX_BUFFERED_HOST_EVENTS = 256;
const STOPPABLE_TASK_STATUSES = new Set<Task['status']>(['pending', 'ready', 'blocked', 'waiting_decision']);

function sameWaitReason(previous: WaitReason | null, next: WaitReason): boolean {
  return previous?.code === next.code && previous.message === next.message && previous.relatedIds.join('|') === next.relatedIds.join('|');
}

function awaitsContinuation(decision: Decision): boolean {
  return decision.status === 'answered' && Boolean(decision.answer) && Boolean(decision.taskId) &&
    decision.continuationTarget?.kind === 'review_gate' && Boolean(decision.continuationTarget.gateId) &&
    Boolean(decision.continuationTarget.roundId) && !decision.continuationAttemptId;
}

type ReviewGateContinuationTarget = Extract<NonNullable<Decision['continuationTarget']>, { kind: 'review_gate' }>;

function decisionContinuationTarget(decision: Decision): ReviewGateContinuationTarget | null {
  const target = decision.continuationTarget;
  return awaitsContinuation(decision) && target?.kind === 'review_gate' ? target : null;
}

function continuationOriginMatches(state: PluginState, decision: Decision, gate: PluginState['gates'][number], round: PluginState['rounds'][number]): boolean {
  return gate.implementationTaskId === decision.taskId && round.teamId === gate.teamId && round.gateId === gate.id &&
    gate.status !== 'abandoned' && gate.status !== 'approved' && round.nextRoundId !== null && gate.currentRoundId === round.nextRoundId &&
    reviewRoundSourceLineageIsValid(state, gate, round);
}

function continuationChildMatches(state: PluginState, decision: Decision, gate: PluginState['gates'][number], round: PluginState['rounds'][number]): boolean {
  return round.id === gate.currentRoundId && round.teamId === gate.teamId && round.gateId === gate.id &&
    reviewRoundSourceLineageIsValid(state, gate, round, decision.id);
}

function continuationTaskMatches(task: Task, gate: PluginState['gates'][number], round: PluginState['rounds'][number], repair: boolean): boolean {
  return continuationTaskIdentityMatches(task, gate, round, repair) && continuationTaskAssignmentMatches(task, gate, round, repair);
}

function continuationTaskIdentityMatches(task: Task, gate: PluginState['gates'][number], round: PluginState['rounds'][number], repair: boolean): boolean {
  const expectedId = repair ? round.repairTaskId : round.reviewTaskId;
  const expectedKind = repair ? 'repair' : 'review';
  return task.id === expectedId && task.kind === expectedKind && task.teamId === gate.teamId && task.gateId === gate.id;
}

function continuationTaskAssignmentMatches(task: Task, gate: PluginState['gates'][number], round: PluginState['rounds'][number], repair: boolean): boolean {
  const expectedMember = repair ? gate.originalMemberId : gate.reviewerId;
  return task.reviewRoundId === round.id && task.memberId === expectedMember && isCandidate(task);
}

type MessageCompletionStatus = 'succeeded' | 'failed' | 'cancelled';

function memberMessageStatus(outcome: EndEvent['outcome']): MessageCompletionStatus {
  if (outcome === 'completed') return 'succeeded';
  if (outcome === 'cancelled') return 'cancelled';
  return 'failed';
}

function memberMessageResult(event: EndEvent): NonNullable<Task['result']> {
  const status = memberMessageStatus(event.outcome);
  const outcome = status === 'succeeded' ? 'succeeded' : status === 'cancelled' ? 'blocked' : 'failed';
  const summary = status === 'succeeded' ? 'Standalone message turn completed.' : event.error ?? 'Member message turn ' + event.outcome + '.';
  return { outcome, summary, evidence: [], checks: [] };
}

function sameArtifacts(left: Artifact[], right: Artifact[]): boolean {
  return left.length === right.length && left.every((artifact, index) => {
    const other = right[index];
    return other !== undefined && artifact.kind === other.kind && artifact.value === other.value && artifact.resource === other.resource && artifact.path === other.path;
  });
}

function reviewProofMatches(task: Task, member: Member, proof: VerifiedReviewInput | null): boolean {
  if (task.kind !== 'review') return true;
  return proof !== null && proof.environmentId === member.environmentId && sameArtifacts(task.inputArtifacts, proof.artifacts);
}

function automaticAttemptsUsed(state: PluginState, taskId: string): number {
  return state.attempts.filter((attempt) => attempt.taskId === taskId && attempt.origin !== 'manual' && attempt.origin !== 'decision').length;
}

function automaticRetryEligible(task: Task, attempt: Attempt, team: Team, event: EndEvent, result: Attempt['result']): boolean {
  return task.kind !== 'message' && task.currentAttemptId === attempt.id && event.outcome === 'failed' && result === null && task.result === null && task.status !== 'waiting_decision' && task.status !== 'cancelled' && (team.status === 'active' || team.status === 'paused');
}

class RuntimeDispatcher {
  private readonly intervalMs: number;
  private interval: ReturnType<typeof setInterval> | null = null;
  private unsubscribe: (() => void) | null = null;
  private startPromise: Promise<void> | null = null;
  private ticking: Promise<void> | null = null;
  private disposed = false;
  private readonly pendingHostEvents = new Map<string, TurnEvent>();
  private readonly overflowedEventAttempts = new Set<string>();

  constructor(private readonly services: Services, private readonly host: HostPort, private readonly options: RuntimeOptions = {}) {
    this.intervalMs = options.intervalMs ?? 1_000;
  }

  api(): Runtime {
    return { start: () => this.start(), tick: () => this.tick(), reconcile: (taskId, resolution) => this.reconcile(taskId, resolution), dispose: () => this.dispose() };
  }

  private publish(value: Published | null): void {
    if (value) this.host.publish(value.teamId, value.cursor);
  }

  private appendEvent(state: PluginState, team: Team, subjectId: string, memberId: string | null, type: string, summary: string): number {
    state.sequence += 1;
    state.events.push({ id: this.services.ids.next('event'), sequence: state.sequence, teamId: team.id, subjectId, memberId, type, summary, createdAt: this.services.clock.now() });
    return state.sequence;
  }

  private updateWait(taskId: string, wait: WaitReason): void {
    const result = this.services.repository.transaction((state) => {
      const task = state.tasks.find((item) => item.id === taskId);
      if (!task || !isCandidate(task)) return null;
      if (task.waitReason?.code === wait.code && task.waitReason.message === wait.message && task.waitReason.relatedIds.join('|') === wait.relatedIds.join('|')) return null;
      const team = state.teams.find((item) => item.id === task.teamId);
      if (!team) return null;
      task.status = 'blocked';
      task.waitReason = wait;
      task.updatedAt = this.services.clock.now();
      return { teamId: team.id, cursor: this.appendEvent(state, team, task.id, task.memberId, 'dispatch.waiting', wait.message) };
    });
    this.publish(result);
  }

  private clearWait(state: PluginState, task: Task, team: Team): void {
    if (task.status === 'blocked' || task.status === 'pending') {
      task.status = 'ready';
      task.waitReason = null;
      task.updatedAt = this.services.clock.now();
    }
  }

  private async inspectCandidate(task: Task, member: Member): Promise<{ info: ThreadInfo | null; wait: WaitReason | null }> {
    if (!member.threadId) return { info: null, wait: null };
    let info: ThreadInfo;
    try { info = await this.host.inspectThread(member.threadId); }
    catch { return { info: null, wait: reason('thread_missing', 'Unable to verify the member thread before dispatch.', [member.id]) }; }
    return this.candidateThreadStatus(task, member, info);
  }

  private candidateThreadStatus(task: Task, member: Member, info: ThreadInfo): { info: ThreadInfo; wait: WaitReason | null } {
    if (info.status === 'missing' || info.status === 'archived') {
      this.markCandidateMemberMissing(member);
      return { info, wait: reason('thread_missing', 'Member thread is missing or archived; replace the session explicitly.', [member.id, member.threadId!]) };
    }
    if (!this.candidateThreadMatches(task, member, info)) {
      return { info, wait: reason('missing_resource', 'Member thread project or environment does not match the assignment.', [member.id, member.threadId!]) };
    }
    if (info.status !== 'idle') return { info, wait: reason('member_busy', 'Member thread is not idle; assignment waits without steering another turn.', [member.id, member.threadId!]) };
    return { info, wait: null };
  }

  private markCandidateMemberMissing(member: Member): void {
    this.services.repository.transaction((state) => {
      const current = state.members.find((item) => item.id === member.id);
      if (current?.threadId === member.threadId) current.status = 'missing';
    });
  }

  private candidateThreadMatches(task: Task, member: Member, info: ThreadInfo): boolean {
    return info.projectId === this.memberProject(task, member) && (info.environmentId === null || info.environmentId === member.environmentId);
  }

  private memberProject(task: Task, member: Member): string {
    const state = this.services.repository.read();
    return state.teams.find((team) => team.id === task.teamId)?.projectId ?? member.environmentId;
  }

  private reserve(taskId: string, expectedMemberId: string, info: ThreadInfo | null, continuationDecisionId?: string, verifiedReviewInput: VerifiedReviewInput | null = null): Reservation | null {
    const result = this.services.repository.transaction((state, proofs) => this.reserveInState(state, proofs, taskId, expectedMemberId, info, continuationDecisionId, verifiedReviewInput));
    if (!result) return null;
    if ('wait' in result) {
      if (result.published) this.publish(result.published);
      this.updateWait(taskId, result.wait);
      return null;
    }
    this.publish(result.published);
    return result.reservation;
  }

  private reserveInState(state: PluginState, proofs: PrivateProofTransaction, taskId: string, expectedMemberId: string, info: ThreadInfo | null, continuationDecisionId?: string, verifiedReviewInput: VerifiedReviewInput | null = null): ReservationTransactionResult | null {
    const context = this.reservationContext(state, proofs, taskId, expectedMemberId, continuationDecisionId, verifiedReviewInput);
    if (!context) return null;
    if (context.origin === 'automatic' && automaticAttemptsUsed(state, context.task.id) >= context.team.limits.automaticAttempts) return this.exhaustAutomaticBudget(state, context);
    const blocker = this.reservationBlocker(state, context, info, proofs);
    if (blocker) return { wait: blocker };
    return this.persistReservation(state, proofs, context, info);
  }

  private reservationContext(state: PluginState, proofs: PrivateProofReader, taskId: string, expectedMemberId: string, continuationDecisionId?: string, verifiedReviewInput: VerifiedReviewInput | null = null): ReservationContext | null {
    const entities = this.reservationEntities(state, taskId, expectedMemberId);
    if (!entities) return null;
    const decision = continuationDecisionId ? this.continuationDecisionFor(state, proofs, entities.task, entities.member, continuationDecisionId) : null;
    if (continuationDecisionId ? !decision : !isCandidate(entities.task)) return null;
    const origin: AttemptOrigin = decision ? 'decision' : entities.task.nextAttemptOrigin ?? 'automatic';
    if (origin === 'decision' && !decision) return null;
    return { ...entities, decision, verifiedReviewInput, origin };
  }

  private reservationEntities(state: PluginState, taskId: string, expectedMemberId: string): Omit<ReservationContext, 'decision' | 'verifiedReviewInput' | 'origin'> | null {
    const task = state.tasks.find((item) => item.id === taskId);
    if (!task) return null;
    const team = state.teams.find((item) => item.id === task.teamId);
    const member = task.memberId ? state.members.find((item) => item.id === task.memberId) ?? null : null;
    if (!team || !member || member.id !== expectedMemberId) return null;
    return { task, team, member };
  }

  private continuationDecisionFor(state: PluginState, proofs: PrivateProofReader, task: Task, member: Member, decisionId: string): Decision | null {
    const decision = state.decisions.find((item) => item.id === decisionId) ?? null;
    if (!decision) return null;
    const generic = GenericDecisionContext.current(state, proofs, decision);
    if (generic) return generic.task.id === task.id && generic.member.id === member.id ? generic.decision : null;
    return this.typedContinuationDecisionFor(state, task, member, decision);
  }

  private typedContinuationDecisionFor(state: PluginState, task: Task, member: Member, decision: Decision): Decision | null {
    const target = this.decisionContinuationCandidate(state, decision);
    return target?.task.id === task.id && target.task.memberId === member.id &&
      this.continuationReservationEligible(state, task, member, decision, target.gate) ? decision : null;
  }

  private continuationReservationEligible(state: PluginState, task: Task, member: Member, decision: Decision | null, gate: PluginState['gates'][number]): boolean {
    return this.decisionMatchesContinuation(state, decision, task, member, gate) && this.taskCanResumeContinuation(state, task, decision!, gate);
  }

  private decisionMatchesContinuation(state: PluginState, decision: Decision | null, task: Task, member: Member, gate: PluginState['gates'][number]): decision is Decision {
    if (!decision || !awaitsContinuation(decision)) return false;
    const target = this.decisionContinuationCandidate(state, decision);
    return target?.task.id === task.id && target.task.memberId === member.id && target.gate.id === gate.id;
  }

  private taskCanResumeContinuation(state: PluginState, task: Task, decision: Decision, gate: PluginState['gates'][number]): boolean {
    if (decision.continuationAttemptId || gate.status === 'abandoned' || gate.status === 'approved' || TERMINAL_TASK_STATUSES.has(task.status)) return false;
    const target = this.decisionContinuationCandidate(state, decision);
    return target?.task.id === task.id && !this.hasActiveCurrentAttempt(state, task);
  }

  private hasActiveCurrentAttempt(state: PluginState, task: Task): boolean {
    return Boolean(task.currentAttemptId && state.attempts.some((item) => item.id === task.currentAttemptId && isActiveAttempt(item)));
  }

  private reservationBlocker(state: PluginState, context: ReservationContext, info: ThreadInfo | null, proofs: PrivateProofReader): WaitReason | null {
    const gateBlocker = this.continuationGateBlocker(state, context);
    return gateBlocker ?? this.ordinaryReservationBlocker(state, context, info, proofs);
  }

  private continuationGateBlocker(state: PluginState, context: ReservationContext): WaitReason | null {
    const target = context.decision?.continuationTarget;
    if (target?.kind !== 'review_gate') return null;
    const gate = state.gates.find((item) => item.id === target.gateId);
    return gate?.status === 'paused'
      ? reason('paused', 'Review gate is paused; the answered continuation remains pending.', [gate.id])
      : null;
  }

  private ordinaryReservationBlocker(state: PluginState, context: ReservationContext, info: ThreadInfo | null, proofs: PrivateProofReader): WaitReason | null {
    const candidate = context.decision ? { ...context.task, status: 'ready' as const, waitReason: null } : context.task;
    return waitReason(state, candidate, context.team, context.member, proofs)
      ?? this.reviewInputBlocker(context)
      ?? this.previousAttemptLockBlocker(state, context.task)
      ?? this.changedMemberThreadBlocker(context.member, info)
      ?? this.activeMemberThreadBlocker(state, context.member);
  }

  private reviewInputBlocker(context: ReservationContext): WaitReason | null {
    return reviewProofMatches(context.task, context.member, context.verifiedReviewInput)
      ? null
      : reason('review_input', 'Review input changed after proof verification; verify the exact snapshot again before dispatch.', [context.task.id]);
  }

  private previousAttemptLockBlocker(state: PluginState, task: Task): WaitReason | null {
    const attemptId = task.currentAttemptId;
    return attemptId && state.locks.some((lock) => lock.attemptId === attemptId)
      ? reason('resource_busy', 'The previous attempt still holds resources; the next attempt waits for their release.', [task.id, attemptId])
      : null;
  }

  private changedMemberThreadBlocker(member: Member, info: ThreadInfo | null): WaitReason | null {
    return member.threadId && info?.id !== member.threadId
      ? reason('member_busy', 'Member thread changed while assignment was being reserved.', [member.id])
      : null;
  }

  private activeMemberThreadBlocker(state: PluginState, member: Member): WaitReason | null {
    return member.threadId && state.attempts.some((item) => item.threadId === member.threadId && isActiveAttempt(item))
      ? reason('member_busy', 'Member thread already has an active assignment.', [member.id, member.threadId])
      : null;
  }

  private exhaustAutomaticBudget(state: PluginState, context: ReservationContext): ReservationTransactionResult {
    const wait = reason('team_limit', 'Automatic attempt budget exhausted; an explicit manual retry is required.', [context.task.id]);
    context.task.status = 'failed';
    context.task.waitReason = wait;
    delete context.task.nextAttemptOrigin;
    context.task.updatedAt = this.services.clock.now();
    const cursor = this.appendEvent(state, context.team, context.task.id, context.member.id, 'attempt.automatic_budget_exhausted', wait.message);
    return { wait, published: { teamId: context.team.id, cursor } };
  }

  private persistReservation(state: PluginState, proofs: PrivateProofTransaction, context: ReservationContext, info: ThreadInfo | null): ReservationTransactionResult {
    this.prepareReservationTask(state, context);
    const { task, team, member, decision, origin } = context;
    const now = this.services.clock.now();
    const attemptId = this.services.ids.next('attempt');
    const operationKey = 'bb-agent-teams:' + attemptId;
    const continuation = this.reservationContinuation(decision);
    const text = this.reservationText(task, member, attemptId, operationKey, continuation);
    const snapshot = this.assignmentSnapshot(task, member, team, text, continuation);
    const cursorBefore = info?.cursor ?? 0;
    const attempt = this.reservedAttempt(state, context, attemptId, operationKey, snapshot, cursorBefore, now);
    const outboxId = this.services.ids.next('outbox');
    const outbox = this.assignmentOutbox(context, attemptId, outboxId, operationKey, text, cursorBefore, now);
    state.attempts.push(attempt);
    state.outbox.push(outbox);
    recordInitialAssignmentOrigin(proofs, team, member, attempt, outbox);
    const cursor = this.commitReservationState(state, context, attemptId, now);
    return { reservation: { attemptId, outboxId }, published: { teamId: team.id, cursor } };
  }

  private prepareReservationTask(state: PluginState, context: ReservationContext): void {
    const { task, team, origin } = context;
    this.clearWait(state, task, team);
    delete task.nextAttemptOrigin;
    if (task.attemptIds.length > 0 && (origin !== 'decision' || context.decision?.continuationTarget === undefined)) task.result = null;
    if (origin === 'automatic' && task.status === 'failed') task.status = 'ready';
  }

  private reservationContinuation(decision: Decision | null): AssignmentSnapshot['continuation'] | undefined {
    return decision ? { decisionId: decision.id, answer: decision.answer! } : undefined;
  }

  private assignmentSnapshot(task: Task, member: Member, team: Team, text: string, continuation: AssignmentSnapshot['continuation'] | undefined): AssignmentSnapshot {
    return { task: structuredClone(task), member: structuredClone(member), text, planVersion: team.planVersion, ...(continuation ? { continuation } : {}) };
  }

  private reservedAttempt(state: PluginState, context: ReservationContext, attemptId: string, operationKey: string, snapshot: AssignmentSnapshot, cursorBefore: number, now: number): Attempt {
    const { task, team, member, origin } = context;
    return { id: attemptId, teamId: team.id, taskId: task.id, memberId: member.id, number: state.attempts.filter((item) => item.taskId === task.id).length + 1, origin, status: 'reserved', snapshot, threadId: member.threadId, operationKey, cursorBefore, queueId: null, requestId: null, turnId: null, createdAt: now, sentAt: null, finishedAt: null, deadlineAt: now + team.limits.timeoutMs, turnEnded: false, result: null, error: null, leaseToken: null };
  }

  private assignmentOutbox(context: ReservationContext, attemptId: string, outboxId: string, operationKey: string, text: string, cursorBefore: number, now: number): Outbox {
    const { team, member } = context;
    return { id: outboxId, teamId: team.id, kind: 'assignment', recipientId: member.id, attemptId, eventId: null, operationKey, text, status: 'pending', threadId: member.threadId, queueId: null, requestId: null, cursorBefore, createdAt: now, error: null, leaseToken: null };
  }

  private commitReservationState(state: PluginState, context: ReservationContext, attemptId: string, now: number): number {
    const { task, team, member, decision } = context;
    task.status = 'dispatching'; task.currentAttemptId = attemptId; task.attemptIds.push(attemptId); task.waitReason = null; task.updatedAt = now;
    if (decision) decision.continuationAttemptId = attemptId;
    member.status = 'busy';
    if (task.writeResource) state.locks.push({ resource: task.writeResource, attemptId, teamId: team.id });
    return this.appendEvent(state, team, task.id, member.id, 'attempt.reserved', 'Assignment reserved for attempt ' + attemptId + '.');
  }

  private reservationText(task: Task, member: Member, attemptId: string, operationKey: string, continuation?: NonNullable<AssignmentSnapshot['continuation']>): string {
    const paragraphBreak = String.fromCharCode(10).repeat(2);
    return renderAssignment({ task, member, attemptId, operationKey }) + (continuation ? paragraphBreak + 'Decision continuation (' + continuation.decisionId + '): ' + continuation.answer : '');
  }

  private pendingOutboxContext(state: PluginState, outboxId: string): PreparedOutbox | null {
    const outbox = this.outboxWithStatus(state, outboxId, 'pending');
    return outbox ? this.outboxDeliveryContext(state, outbox) : null;
  }

  private outboxWithStatus(state: PluginState, outboxId: string, status: Outbox['status']): Outbox | null {
    const outbox = state.outbox.find((item) => item.id === outboxId);
    return outbox?.status === status ? outbox : null;
  }

  private outboxDeliveryContext(state: PluginState, outbox: Outbox): PreparedOutbox | null {
    const team = state.teams.find((item) => item.id === outbox.teamId);
    if (!team) return null;
    return this.outboxDeliveryEntities(state, outbox, team);
  }

  private outboxDeliveryEntities(state: PluginState, outbox: Outbox, team: Team): PreparedOutbox {
    const attempt = outbox.attemptId ? state.attempts.find((item) => item.id === outbox.attemptId) ?? null : null;
    const member = attempt ? state.members.find((item) => item.id === attempt.memberId) ?? null : null;
    return { outbox, team, member, attempt };
  }

  private prepareOutbox(outboxId: string): AssignmentEffectPermit | null {
    const authorization: { issue: (() => AssignmentEffectPermit) | null } = { issue: null };
    const result = this.services.repository.transaction((state, proofs) => this.prepareAssignmentAuthorization(state, proofs, outboxId, authorization));
    if (!result) return null;
    if ('held' in result) { this.publish(result.held); return null; }
    return authorization.issue ? authorization.issue() : null;
  }

  private assignmentAuthorizationCandidate(state: PluginState, outboxId: string): { context: PreparedOutbox; task: Task } | null {
    const context = this.pendingOutboxContext(state, outboxId);
    if (!context || !this.assignmentCanStart(state, context)) return null;
    const task = state.tasks.find(item => item.id === context.attempt?.taskId);
    return task ? { context, task } : null;
  }

  private prepareAssignmentAuthorization(state: PluginState, proofs: PrivateProofTransaction, outboxId: string, authorization: { issue: (() => AssignmentEffectPermit) | null }): { held: Published } | { committed: true } | null {
    const candidate = this.assignmentAuthorizationCandidate(state, outboxId);
    if (!candidate) return null;
    const { context, task } = candidate;
    const verified = AssignedTaskContext.resolve(state, proofs, task);
    if (verified.kind === 'denied') return this.holdReservedAssignment(state, context, task, reason('review_input', verified.reason, [task.id]));
    const assigned = verified.context;
    if (assigned.role.kind !== 'Ungated' && assigned.role.gate.status === 'paused') return this.holdReservedAssignment(state, context, task, reason('review_input', 'Review gate is paused.', [assigned.role.gate.id]));
    const token = this.services.ids.next('lease');
    authorization.issue = AssignmentEffectPermit.authorize(proofs, assigned, context.team, context.outbox, token);
    if (!authorization.issue) return this.holdReservedAssignment(state, context, task, reason('delivery_unknown', 'Assignment has no matching prepared origin episode; pending metadata cannot authorize another SDK effect.', [task.id, context.outbox.id]));
    task.waitReason = null;
    return { committed: true };
  }

  private holdReservedAssignment(state: PluginState, context: PreparedOutbox, task: Task, wait: WaitReason): { held: Published } | null {
    if (sameWaitReason(task.waitReason, wait)) return null;
    task.waitReason = wait;
    task.updatedAt = this.services.clock.now();
    return { held: { teamId: context.team.id, cursor: this.appendEvent(state, context.team, task.id, task.memberId, 'dispatch.waiting', wait.message) } };
  }

  private assignmentCanStart(state: PluginState, context: PreparedOutbox): boolean {
    if (context.outbox.kind !== 'assignment' || context.team.status !== 'active') return false;
    const entities = this.assignmentStartEntities(state, context);
    return Boolean(entities && this.assignmentStartIdentityMatches(context, entities) &&
      this.assignmentTaskIsCurrent(entities) && this.assignmentReservationIsActive(entities) &&
      this.assignmentThreadBindingMatches(context.outbox, entities));
  }

  private assignmentStartEntities(state: PluginState, context: PreparedOutbox): AssignmentStartEntities | null {
    const { attempt, member } = context;
    if (!attempt || !member) return null;
    const task = state.tasks.find((item) => item.id === attempt.taskId);
    return task ? { attempt, member, task } : null;
  }

  private assignmentStartIdentityMatches(context: PreparedOutbox, entities: AssignmentStartEntities): boolean {
    const { outbox, team } = context;
    const { attempt, member, task } = entities;
    return attempt.teamId === team.id && outbox.attemptId === attempt.id && outbox.recipientId === member.id &&
      attempt.memberId === member.id && task.teamId === team.id && task.memberId === member.id;
  }

  private assignmentTaskIsCurrent(entities: AssignmentStartEntities): boolean {
    return entities.task.currentAttemptId === entities.attempt.id && entities.task.status === 'dispatching';
  }

  private assignmentReservationIsActive(entities: AssignmentStartEntities): boolean {
    return entities.attempt.status === 'reserved' && !entities.attempt.turnEnded && entities.member.status === 'busy';
  }

  private assignmentThreadBindingMatches(outbox: Outbox, entities: AssignmentStartEntities): boolean {
    return entities.attempt.threadId === entities.member.threadId && outbox.threadId === entities.member.threadId;
  }

  private async sendOutbox(outboxId: string): Promise<void> {
    const permit = this.prepareOutbox(outboxId);
    if (!permit) return;
    try {
      const receipt = await this.deliverAssignment(permit);
      this.recordSuccessfulDelivery(permit, receipt);
    } catch {
      await this.recoverFailedAssignment(permit);
    }
  }

  private async recoverFailedAssignment(permit: AssignmentEffectPermit): Promise<void> {
    const { state, proofs } = this.services.repository.readWithProofs();
    const origin = permit.currentOrigin(proofs);
    if (!origin) return;
    const snapshot = permit.delivery.outbox;
    const current = this.sendingOutboxContext(state, snapshot.id, origin.leaseToken);
    if (!current || !this.recoverySnapshotCurrent(state, snapshot)) return;
    await this.recoverOutboxSnapshot(current.outbox);
  }

  private deliverAssignment(permit: AssignmentEffectPermit): Promise<DeliveryReceipt> {
    return this.host.deliver(permit.request());
  }

  private sendingOutboxContext(state: PluginState, outboxId: string, leaseToken: string): PreparedOutbox | null {
    const outbox = state.outbox.find((item) => item.id === outboxId);
    if (!outbox || !this.currentDeliveryLeaseMatches(outbox, { status: 'sending', leaseToken })) return null;
    return this.outboxDeliveryContext(state, outbox);
  }

  private currentDeliveryLeaseMatches(current: Outbox, expected: { status: Outbox['status']; leaseToken: string | null }): boolean {
    const sameStatus = current.status === expected.status ||
      (expected.status === 'sending' && current.status === 'delivery_unknown' && expected.leaseToken !== null);
    return sameStatus && current.leaseToken === expected.leaseToken;
  }

  private recordSuccessfulDelivery(permit: AssignmentEffectPermit, receipt: DeliveryReceipt): void {
    const prepared = permit.delivery;
    const published = this.services.repository.transaction((state, proofs) => {
      const origin = permit.currentOrigin(proofs);
      if (!origin) return null;
      const context = this.sendingOutboxContext(state, prepared.outbox.id, origin.leaseToken);
      return context && this.recoverySnapshotCurrent(state, prepared.outbox) ? this.persistConfirmedReceipt(state, context, receipt) : null;
    });
    this.publish(published);
    this.replayPendingHostEvents();
  }

  private saveOutboxReceipt(outbox: Outbox, receipt: DeliveryReceipt): void {
    const identity = receiptIdentityFromProof(receipt.proof);
    outbox.threadId = receipt.threadId;
    outbox.deliveryProof = receipt.proof;
    outbox.queueId = identity.queueId;
    outbox.requestId = identity.requestId;
    this.classifyOutboxReceipt(outbox);
    outbox.leaseToken = null;
  }

  private classifyOutboxReceipt(outbox: Outbox): void {
    const proof = outbox.deliveryProof;
    const requestSequence = proof?.kind === 'request_sequence' && Number.isSafeInteger(proof.messageSequence) && proof.messageSequence > outbox.cursorBefore;
    const queueEffect = proof?.kind === 'queue_effect' && proof.queueId === outbox.queueId;
    const correlated = Boolean(requestSequence || queueEffect);
    outbox.status = correlated ? 'delivered' : 'delivery_unknown';
    outbox.error = correlated ? null : 'SDK returned no native queue or request-sequence correlation.';
  }

  private saveAttemptReceipt(attempt: Attempt | null, outbox: Outbox, receipt: DeliveryReceipt): void {
    if (!attempt || attempt.turnEnded || !isActiveAttempt(attempt)) return;
    const identity = receiptIdentityFromProof(outbox.deliveryProof);
    attempt.threadId = receipt.threadId;
    attempt.queueId = identity.queueId;
    attempt.requestId = identity.requestId;
    attempt.turnId = identity.turnId;
    attempt.sentAt ??= this.services.clock.now();
    if (attempt.result === null) attempt.status = attemptStatusAfterReceipt(attempt, outbox);
    attempt.leaseToken = null;
  }

  private saveMemberReceipt(member: Member | null, threadId: string, firstThreadBinding: boolean): void {
    if (!member) return;
    if (firstThreadBinding && !member.threadId) member.threadId = threadId;
    if (member.threadId === threadId) member.status = 'busy';
  }

  private projectReceiptTask(state: PluginState, attempt: Attempt | null, proof?: NativeProof): void {
    const task = this.receiptCurrentTask(state, attempt);
    if (task) this.applyReceiptTaskStatus(task, attempt!, proof);
  }

  private receiptCurrentTask(state: PluginState, attempt: Attempt | null): Task | null {
    if (!attempt || attempt.result !== null || !isActiveAttempt(attempt) || attempt.status === 'timed_out') return null;
    const task = state.tasks.find((item) => item.id === attempt.taskId);
    return task && task.currentAttemptId === attempt.id && !TERMINAL_TASK_STATUSES.has(task.status) && task.status !== 'waiting_decision' ? task : null;
  }

  private applyReceiptTaskStatus(task: Task, attempt: Attempt, proof?: NativeProof): void {
    const next = receiptTaskStateAfterAttempt(attempt, proof);
    task.status = next.status;
    task.waitReason = next.waitReason;
    task.updatedAt = this.services.clock.now();
  }

  private restoreQueuedTaskProjections(): void {
    const candidates = this.services.repository.read().tasks.filter(needsQueuedTaskProjection);
    if (candidates.length === 0) return;
    const updates = this.services.repository.transaction(state =>
      candidates.map(task => this.restoreQueuedTaskProjection(state, task)));
    for (const update of updates) this.publish(update);
  }

  private restoreQueuedTaskProjection(state: PluginState, snapshot: Task): Published | null {
    const team = state.teams.find(item => item.id === snapshot.teamId);
    const assignment = CurrentAssignment.current(state, snapshot.teamId, snapshot.id);
    if (!team || !assignment || !this.canRestoreQueuedTask(assignment)) return null;
    const { task, attempt } = assignment;
    this.applyReceiptTaskStatus(task, attempt);
    return { teamId: team.id, cursor: this.appendEvent(state, team, task.id, attempt.memberId, 'task.awaiting_start', 'Restored the waiting status from the saved BB queue acknowledgement.') };
  }

  private canRestoreQueuedTask(assignment: CurrentAssignment): boolean {
    const { task, attempt, outbox } = assignment;
    return needsQueuedTaskProjection(task) && isUnresolvedQueuedAttempt(attempt) &&
      this.attemptOwnsCurrentSession(assignment) && hasSavedQueueReceipt(outbox, attempt);
  }

  private deliveryPublished(state: PluginState, outbox: Outbox, team: Team, attempt: Attempt | null): Published {
    return { teamId: team.id, cursor: this.appendEvent(state, team, attempt?.taskId ?? outbox.id, attempt?.memberId ?? null, 'delivery.confirmed', outbox.status === 'delivered' ? 'BB accepted the outbox operation.' : 'BB delivery needs reconciliation.') };
  }


  private applyReceipt(outboxId: string, receipt: DeliveryReceipt, expected?: { status: Outbox['status']; leaseToken: string | null; snapshot?: Outbox }): boolean {
    const published = this.services.repository.transaction((state) => this.applyConfirmedReceipt(state, outboxId, receipt, expected));
    this.publish(published);
    if (published) this.replayPendingHostEvents();
    return published !== null;
  }

  private applyConfirmedReceipt(state: PluginState, outboxId: string, receipt: DeliveryReceipt, expected?: { status: Outbox['status']; leaseToken: string | null; snapshot?: Outbox }): Published | null {
    const context = this.receiptContext(state, outboxId);
    if (!context || (expected && !this.currentDeliveryLeaseMatches(context.outbox, expected)) ||
      (expected?.snapshot && !this.recoverySnapshotCurrent(state, expected.snapshot))) return null;
    return this.persistConfirmedReceipt(state, context, receipt);
  }

  private receiptContext(state: PluginState, outboxId: string): ReceiptContext | null {
    const outbox = state.outbox.find((item) => item.id === outboxId);
    if (!outbox) return null;
    const team = state.teams.find((item) => item.id === outbox.teamId);
    if (!team) return null;
    const attempt = this.receiptOwnsWorkerAttempt(outbox) && outbox.attemptId ? state.attempts.find((item) => item.id === outbox.attemptId) ?? null : null;
    const member = attempt ? state.members.find((item) => item.id === attempt.memberId) ?? null : null;
    return { outbox, team, attempt, member };
  }

  private receiptOwnsWorkerAttempt(outbox: Outbox): boolean {
    return outbox.kind === 'assignment' || (outbox.kind === 'message' && Boolean(outbox.taskId));
  }

  private persistConfirmedReceipt(state: PluginState, context: ReceiptContext, receipt: DeliveryReceipt): Published | null {
    const checked = this.checkedAssignmentReceipt(context, receipt);
    if (checked === 'binding-conflict') return this.recordReceiptBindingConflict(state, context);
    if (!checked) return this.markUnknownOutbox(state, context.outbox.id, 'Delivery receipt has no matching native SDK provenance.', context.outbox);
    const firstThreadBinding = Boolean(context.attempt && !context.attempt.threadId && !context.outbox.threadId && !context.member?.threadId);
    this.saveOutboxReceipt(context.outbox, receipt);
    this.saveAttemptReceipt(context.attempt, context.outbox, receipt);
    this.saveMemberReceipt(context.member, receipt.threadId, firstThreadBinding);
    this.projectReceiptTask(state, context.attempt, context.outbox.kind === 'assignment' ? checked.proof : undefined);
    return this.deliveryPublished(state, context.outbox, context.team, context.attempt);
  }

  private checkedAssignmentReceipt(context: ReceiptContext, receipt: DeliveryReceipt): NativeAssociation | 'binding-conflict' | null {
    const owner = context.attempt ?? undefined;
    if (!NativeAssociation.received(context.outbox, receipt, owner)) return null;
    if (!this.receiptMatchesBinding(context, receipt)) return 'binding-conflict';
    return NativeAssociation.receipt(context.outbox, receipt, owner);
  }

  private outboxHasCurrentNativeReceipt(outbox: Outbox, threadId: string): boolean {
    const native = NativeAssociation.inspect(outbox);
    return native.kind === 'valid' && native.association.proof.threadId === threadId;
  }

  private nativeDeliveryProofMatches(outbox: Outbox, receipt: DeliveryReceipt, owner?: Attempt): boolean {
    return NativeAssociation.receipt(outbox, receipt, owner) !== null;
  }

  private receiptMatchesBinding(context: ReceiptContext, receipt: DeliveryReceipt): boolean {
    return this.receiptThreadMatches(context, receipt);
  }

  private receiptThreadMatches(context: ReceiptContext, receipt: DeliveryReceipt): boolean {
    const expected = context.attempt?.threadId ?? context.outbox.threadId ?? context.member?.threadId ??
      (context.outbox.recipientId === 'captain' ? context.team.originThreadId : null);
    return !expected || expected === receipt.threadId;
  }

  private recordReceiptBindingConflict(state: PluginState, context: ReceiptContext): Published {
    const { outbox, attempt, team } = context;
    const message = 'Receipt conflicts with the durable thread/request/turn binding; execution state is unchanged and manual reconciliation is required.';
    this.markReceiptOutboxConflict(outbox);
    this.markReceiptAttemptConflict(state, attempt, message);
    return { teamId: team.id, cursor: this.appendEvent(state, team, attempt?.taskId ?? outbox.id, attempt?.memberId ?? null, 'delivery.receipt_binding_conflict', message) };
  }

  private markReceiptOutboxConflict(outbox: Outbox): void {
    if (outbox.status !== 'delivered') outbox.status = 'delivery_unknown';
    outbox.error = 'receipt_binding_conflict';
    outbox.leaseToken = null;
  }

  private markReceiptAttemptConflict(state: PluginState, attempt: Attempt | null, message: string): void {
    if (!attempt) return;
    attempt.error ??= 'receipt_binding_conflict';
    const task = state.tasks.find((item) => item.id === attempt.taskId);
    if (!task || task.currentAttemptId !== attempt.id) return;
    if (task.status !== 'cancelled' && !TERMINAL_TASK_STATUSES.has(task.status) && task.status !== 'waiting_decision') task.status = 'blocked';
    if (task.status !== 'cancelled') task.waitReason = reason('delivery_unknown', message, [attempt.id]);
    task.updatedAt = this.services.clock.now();
  }


  private async processDecisionContinuations(): Promise<void> {
    const decisions = this.services.repository.read().decisions.filter(awaitsContinuation);
    for (const decision of decisions) await this.processDecisionContinuation(decision.id);
    const genericIds = this.services.repository.read().decisions.filter(item => item.continuationTarget === undefined && item.status === 'answered').map(item => item.id);
    for (const id of genericIds) await this.processGenericDecisionContinuation(id);
  }

  private async processGenericDecisionContinuation(id: string): Promise<void> {
    const { state, proofs } = this.services.repository.readWithProofs();
    const decision = state.decisions.find(item => item.id === id);
    const context = decision ? GenericDecisionContext.current(state, proofs, decision) : null;
    if (!context) return;
    const { task, team, member } = context;
    const candidate: Task = { ...task, status: 'ready', waitReason: null };
    if (waitReason(state, candidate, team, member, proofs)) return;
    const inspected = await this.inspectCandidate(task, member);
    if (inspected.wait) return;
    const reservation = this.reserve(task.id, member.id, inspected.info, context.decision.id);
    if (reservation) await this.sendOutbox(reservation.outboxId);
  }

  private decisionContinuationContext(id: string): DecisionContinuationContext | null {
    const found = this.currentEntitySnapshot(id, (state, decisionId) => state.decisions.find((item) => item.id === decisionId) ?? null);
    return found ? this.decisionContinuationEntities(found.state, found.entity, found.proofs) : null;
  }

  private decisionContinuationEntities(state: PluginState, decision: Decision, proofs: PrivateProofReader): DecisionContinuationContext | null {
    const candidate = this.decisionContinuationCandidate(state, decision);
    if (!candidate) return null;
    const team = state.teams.find((item) => item.id === candidate.gate.teamId);
    const member = candidate.task.memberId ? state.members.find((item) => item.id === candidate.task.memberId) ?? null : null;
    if (!team || !member || member.teamId !== team.id) return null;
    return { state, proofs, decision, task: candidate.task, team, member, gate: candidate.gate, originRound: candidate.originRound, childRound: candidate.childRound };
  }

  private decisionContinuationCandidate(state: PluginState, decision: Decision): DecisionContinuationCandidate | null {
    const target = decisionContinuationTarget(decision);
    if (!target) return null;
    const origin = this.decisionContinuationOrigin(state, decision, target);
    if (!origin) return null;
    const childRound = this.decisionContinuationChildRound(state, decision, origin.gate, origin.originRound);
    if (!childRound) return null;
    const task = this.decisionContinuationTask(state, origin.gate, childRound);
    return task ? { task, gate: origin.gate, originRound: origin.originRound, childRound } : null;
  }

  private decisionContinuationOrigin(state: PluginState, decision: Decision, target: ReviewGateContinuationTarget): { gate: PluginState['gates'][number]; originRound: PluginState['rounds'][number] } | null {
    const gate = state.gates.find((item) => item.id === target.gateId && item.teamId === decision.teamId);
    if (!gate) return null;
    const originRound = state.rounds.find((item) => item.id === target.roundId);
    return originRound && continuationOriginMatches(state, decision, gate, originRound) ? { gate, originRound } : null;
  }

  private decisionContinuationChildRound(state: PluginState, decision: Decision, gate: PluginState['gates'][number], originRound: PluginState['rounds'][number]): PluginState['rounds'][number] | null {
    if (!originRound.nextRoundId) return null;
    const childRound = state.rounds.find((item) => item.id === originRound.nextRoundId);
    return childRound && continuationChildMatches(state, decision, gate, childRound) ? childRound : null;
  }

  private decisionContinuationTask(state: PluginState, gate: PluginState['gates'][number], childRound: PluginState['rounds'][number]): Task | null {
    const repair = childRound.repairTaskId !== null;
    const taskId = repair ? childRound.repairTaskId : childRound.reviewTaskId;
    const task = state.tasks.find((item) => item.id === taskId);
    return task && continuationTaskMatches(task, gate, childRound, repair) ? task : null;
  }

  private canContinueDecision(context: DecisionContinuationContext): boolean {
    const { state, task, decision, gate } = context;
    return task.kind !== 'message' && this.taskCanResumeContinuation(state, task, decision, gate);
  }

  private async processDecisionContinuation(id: string): Promise<void> {
    const context = this.decisionContinuationContext(id);
    if (!context || !this.canContinueDecision(context)) return;
    await this.dispatchDecisionContinuation(context);
  }

  private async dispatchDecisionContinuation(context: DecisionContinuationContext): Promise<void> {
    const { task, member, decision } = context;
    const blocked = this.decisionContinuationBlocker(context);
    if (blocked) { this.waitForDecisionPrerequisite(context, blocked); return; }
    const verifiedReviewInput = await this.captureVerifiedReviewInput(task, member);
    if (task.kind === 'review' && !verifiedReviewInput) {
      this.waitForDecisionPrerequisite(context, reason('review_input', 'Review input is not verified as an immutable artifact or SHA.', [task.id]));
      return;
    }
    const inspected = await this.inspectCandidate(task, member);
    if (inspected.wait) { this.waitForDecisionPrerequisite(context, inspected.wait); return; }
    const reservation = this.reserve(task.id, member.id, inspected.info, decision.id, verifiedReviewInput);
    if (reservation) await this.sendOutbox(reservation.outboxId);
  }

  private decisionContinuationBlocker(context: DecisionContinuationContext): WaitReason | null {
    const { state, task, team, member, gate } = context;
    if (gate.status === 'paused') return reason('paused', 'Review gate is paused; the answered continuation remains pending.', [gate.id]);
    return waitReason(state, { ...task, status: 'ready', waitReason: null }, team, member, context.proofs);
  }

  private waitForDecisionPrerequisite(context: DecisionContinuationContext, blocked: WaitReason): void {
    this.updateWait(context.task.id, blocked);
  }
  private async processPendingAssignments(): Promise<void> {
    const pendingIds = this.services.repository.read().outbox.filter((item) => item.kind === 'assignment' && item.status === 'pending').map((item) => item.id);
    for (const id of pendingIds) await this.processPendingAssignment(id);
  }

  private async processPendingAssignment(id: string): Promise<void> {
    if (!this.canSendPendingAssignment(id)) return;
    await this.sendOutbox(id);
  }

  private canSendPendingAssignment(id: string): boolean {
    return this.pendingAssignmentContext(id) !== null;
  }

  private pendingAssignmentContext(id: string): PendingAssignmentContext | null {
    const lookup = this.pendingOutboxLookup(id, 'assignment');
    return lookup ? this.pendingAssignmentEntities(lookup.state, lookup.outbox) : null;
  }

  private pendingOutboxLookup(id: string, kind: Outbox['kind']): PendingOutboxLookup | null {
    const state = this.services.repository.read();
    const outbox = state.outbox.find((item) => item.id === id);
    if (!outbox || outbox.kind !== kind || outbox.status !== 'pending') return null;
    return { state, outbox };
  }

  private pendingAssignmentEntities(state: PluginState, outbox: Outbox): PendingAssignmentContext | null {
    const attempt = this.activePendingAssignmentAttempt(state, outbox);
    if (!attempt) return null;
    return this.pendingAssignmentOwners(state, outbox, attempt);
  }

  private activePendingAssignmentAttempt(state: PluginState, outbox: Outbox): Attempt | null {
    const attempt = outbox.attemptId ? state.attempts.find((item) => item.id === outbox.attemptId) : null;
    return attempt && isActiveAttempt(attempt) ? attempt : null;
  }

  private pendingAssignmentOwners(state: PluginState, outbox: Outbox, attempt: Attempt): PendingAssignmentContext | null {
    const task = state.tasks.find((item) => item.id === attempt.taskId);
    if (!task || task.status === 'cancelled') return null;
    const team = state.teams.find((item) => item.id === outbox.teamId);
    if (!team || team.status !== 'active') return null;
    return { outbox, attempt, task, team };
  }


  private async processCancellationAndTimeouts(): Promise<void> {
    this.stopUnstartedTasks();
    await this.processActiveAttemptDeadlines();
  }

  private stopUnstartedTasks(): void {
    const events = this.services.repository.transaction((state) => this.stopTeamsBeforeDispatch(state));
    for (const event of events) this.publish(event);
  }

  private stopTeamsBeforeDispatch(state: PluginState): Published[] {
    const events: Published[] = [];
    for (const team of state.teams.filter((item) => item.status === 'stopping')) {
      this.cancelUnstartedTasks(state, team, events);
      this.markStoppedTeamIfIdle(state, team, events);
    }
    return events;
  }

  private cancelUnstartedTasks(state: PluginState, team: Team, events: Published[]): void {
    for (const task of state.tasks) {
      if (task.teamId !== team.id || !STOPPABLE_TASK_STATUSES.has(task.status)) continue;
      if (task.currentAttemptId && state.attempts.some((item) => item.id === task.currentAttemptId && isActiveAttempt(item))) continue;
      task.status = 'cancelled'; task.waitReason = reason('stopped', 'Team stop requested before this task was dispatched.', [team.id]);
      task.updatedAt = this.services.clock.now();
      events.push({ teamId: team.id, cursor: this.appendEvent(state, team, task.id, task.memberId, 'task.cancelled', 'Unstarted task cancelled because the team is stopping.') });
    }
  }

  private markStoppedTeamIfIdle(state: PluginState, team: Team, events: Published[]): void {
    if (state.attempts.some((item) => item.teamId === team.id && isActiveAttempt(item))) return;
    team.status = 'stopped'; team.updatedAt = this.services.clock.now();
    events.push({ teamId: team.id, cursor: this.appendEvent(state, team, team.id, null, 'team.stopped', 'All confirmed team turns have ended.') });
  }

  private async processActiveAttemptDeadlines(): Promise<void> {
    const attemptIds = this.services.repository.read().attempts.filter(isActiveAttempt).map((item) => item.id);
    for (const id of attemptIds) await this.processActiveAttemptDeadline(id);
  }

  private async processActiveAttemptDeadline(attemptId: string): Promise<void> {
    const context = this.activeDeadlineContext(attemptId);
    if (!context) return;
    if (context.task.status === 'cancelled' || context.team.status === 'stopping') {
      await this.cancelActiveAttempt(context.attempt, context.state);
      return;
    }
    if (context.attempt.result === null && context.attempt.status !== 'timed_out' && this.services.clock.now() >= context.attempt.deadlineAt) this.markTimedOut(context.attempt.id);
  }

  private activeDeadlineContext(attemptId: string): { state: PluginState; attempt: Attempt; task: Task; team: Team } | null {
    return this.activeDeadlineContextInState(this.services.repository.read(), attemptId);
  }

  private activeDeadlineContextInState(state: PluginState, attemptId: string): { state: PluginState; attempt: Attempt; task: Task; team: Team } | null {
    const attempt = state.attempts.find((item) => item.id === attemptId);
    if (!attempt || !isActiveAttempt(attempt)) return null;
    const task = state.tasks.find((item) => item.id === attempt.taskId);
    const team = state.teams.find((item) => item.id === attempt.teamId);
    return task && team ? { state, attempt, task, team } : null;
  }

  private async cancelActiveAttempt(attempt: Attempt, state: PluginState): Promise<void> {
    if (this.canCancelReservation(attempt, state) && this.cancelReservation(attempt.id)) return;
    if (attempt.error?.startsWith('cancel_')) return;
    await this.requestAttemptCancellation(attempt);
  }

  private canCancelReservation(attempt: Attempt, state: PluginState): boolean {
    const outbox = state.outbox.find((item) => item.attemptId === attempt.id);
    return attempt.status === 'reserved' && attempt.sentAt === null && outbox?.status === 'pending';
  }

  private async requestAttemptCancellation(attempt: Attempt): Promise<void> {
    if (!attempt.threadId || !attempt.requestId) { this.updateCancelState(attempt.id, 'unsupported'); return; }
    let result: 'confirmed' | 'requested' | 'unsupported';
    try { result = await this.host.cancel(attempt); } catch { result = 'unsupported'; }
    if (result === 'confirmed') this.finishCancelled(attempt.id);
    else this.updateCancelState(attempt.id, result);
  }

  private cancellationContext(state: PluginState, attemptId: string): { attempt: Attempt; task: Task; team: Team; member: Member; outbox: Outbox | null } | null {
    const attempt = state.attempts.find((item) => item.id === attemptId);
    if (!attempt) return null;
    const task = state.tasks.find((item) => item.id === attempt.taskId);
    const team = state.teams.find((item) => item.id === attempt.teamId);
    const member = state.members.find((item) => item.id === attempt.memberId);
    if (!task || !team || !member) return null;
    return { attempt, task, team, member, outbox: state.outbox.find((item) => item.attemptId === attemptId) ?? null };
  }

  private markCancelled(state: PluginState, context: { attempt: Attempt; task: Task; team: Team; member: Member }, error: string | null, taskMessage: string, eventMessage: string, noTurnSettlement?: NoTurnSettlementProof): Published {
    const { attempt, task, team, member } = context;
    attempt.turnEnded = noTurnSettlement === undefined; attempt.finishedAt ??= this.services.clock.now(); attempt.error = error;
    if (noTurnSettlement) attempt.noTurnSettlement = noTurnSettlement;
    if (attempt.result === null) {
      attempt.status = 'cancelled'; task.status = 'cancelled'; task.waitReason = reason('stopped', taskMessage, [attempt.id]);
      delete task.nextAttemptOrigin;
    }
    this.releaseCancelledResources(state, attempt, team, member);
    return { teamId: team.id, cursor: this.appendEvent(state, team, task.id, member.id, 'attempt.cancelled', eventMessage) };
  }

  private releaseCancelledResources(state: PluginState, attempt: Attempt, team: Team, member: Member): void {
    state.locks = state.locks.filter((lock) => lock.attemptId !== attempt.id);
    this.releaseIdleResources(state, attempt, team, member);
  }

  private releaseIdleResources(state: PluginState, attempt: Attempt, team: Team, member: Member): void {
    const otherActiveAttempts = state.attempts.filter((item) => item.id !== attempt.id && isActiveAttempt(item));
    const memberStillBusy = otherActiveAttempts.some((item) => item.memberId === member.id);
    if (!memberStillBusy && member.status !== 'missing') member.status = 'ready';
    const teamStillBusy = otherActiveAttempts.some((item) => item.teamId === team.id);
    if (team.status === 'stopping' && !teamStillBusy) team.status = 'stopped';
  }

  private cancelReservation(attemptId: string): boolean {
    const value = this.services.repository.transaction((state, proofs) => {
      const context = this.cancellationContext(state, attemptId);
      if (!context || !context.outbox || context.attempt.status !== 'reserved' || context.attempt.sentAt !== null || context.outbox.status !== 'pending') return null;
      const assignment = CurrentAssignment.current(state, context.team.id, context.task.id);
      if (!assignment || assignment.attempt.id !== attemptId) return null;
      const closed = ClosedUnsentAssignmentOrigin.closePrepared(proofs, context.team, assignment.member, assignment.attempt, context.outbox);
      if (!closed) return null;
      context.outbox.status = 'cancelled'; context.outbox.error = null; context.outbox.leaseToken = null;
      const proof = closed.proof;
      return this.markCancelled(state, context, 'cancelled_before_send', 'Reserved assignment cancelled before any BB call.', 'Reservation cancelled before external delivery.', proof);
    });
    this.publish(value);
    return value !== null;
  }

  private updateCancelState(attemptId: string, result: 'requested' | 'unsupported'): void {
    const value = this.services.repository.transaction((state) => {
      const attempt = state.attempts.find((item) => item.id === attemptId);
      const team = attempt ? state.teams.find((item) => item.id === attempt.teamId) : null;
      if (!attempt || !team || attempt.turnEnded) return null;
      attempt.error = result === 'requested' ? 'cancel_requested' : 'cancel_unsupported';
      return { teamId: team.id, cursor: this.appendEvent(state, team, attempt.taskId, attempt.memberId, 'attempt.cancel_' + result, result === 'requested' ? 'Cancellation requested; awaiting the matching end event.' : 'SDK cannot cancel this exact attempt; resources remain reserved.') };
    });
    this.publish(value);
  }

  private finishCancelled(attemptId: string): void {
    const value = this.services.repository.transaction((state) => {
      const context = this.cancellationContext(state, attemptId);
      if (!context || context.attempt.turnEnded) return null;
      return this.markCancelled(state, context, null, 'The exact assignment attempt was cancelled.', 'The exact correlated assignment was cancelled.');
    });
    this.publish(value);
  }

  private markTimedOut(attemptId: string): void {
    const value = this.services.repository.transaction((state, proofs) => {
      const context = this.activeDeadlineContextInState(state, attemptId);
      if (!context || context.attempt.status === 'timed_out') return null;
      const { attempt, task, team } = context;
      const closed = this.closePreparedTimeout(state, proofs, task, team, attempt);
      attempt.status = 'timed_out'; attempt.error = 'timeout';
      const eventId = this.services.ids.next('event');
      state.sequence += 1;
      state.events.push({ id: eventId, sequence: state.sequence, teamId: team.id, subjectId: task.id, memberId: attempt.memberId, type: 'attempt.timed_out', summary: closed ? 'Prepared episode exceeded its deadline and closed without an SDK effect.' : 'Attempt exceeded its deadline; resources remain held until the matching turn ends.', createdAt: this.services.clock.now() });
      state.outbox.push({ id: this.services.ids.next('outbox'), teamId: team.id, kind: 'notification', recipientId: 'captain', attemptId: null, eventId, operationKey: 'bb-agent-teams:notification:' + eventId, text: 'Agent Teams: task ' + task.id + ' attempt ' + attempt.id + (closed ? ' exceeded its deadline before this prepared episode could be delivered; retained no-turn evidence released its ownership.' : ' exceeded its deadline. The matching BB turn is still held; inspect its thread or reconcile before retrying.'), status: 'pending', threadId: team.originThreadId, queueId: null, requestId: null, cursorBefore: 0, createdAt: this.services.clock.now(), error: null, leaseToken: null });
      return { teamId: team.id, cursor: state.sequence };
    });
    this.publish(value);
  }

  private closePreparedTimeout(state: PluginState, proofs: PrivateProofTransaction, task: Task, team: Team, attempt: Attempt): boolean {
    const assignment = CurrentAssignment.current(state, team.id, task.id);
    if (!assignment || assignment.attempt.id !== attempt.id) return false;
    const outboxes = state.outbox.filter(item => item.kind === 'assignment' && item.attemptId === attempt.id && item.teamId === team.id);
    if (outboxes.length !== 1) return false;
    const outbox = outboxes[0]!;
    if (outbox.status !== 'pending') return false;
    const closed = ClosedUnsentAssignmentOrigin.closePrepared(proofs, team, assignment.member, attempt, outbox);
    if (!closed) return false;
    outbox.status = 'cancelled'; outbox.error = 'timeout_before_delivery'; outbox.leaseToken = null;
    attempt.noTurnSettlement = closed.proof; attempt.finishedAt = this.services.clock.now(); attempt.leaseToken = null;
    task.status = 'failed'; task.waitReason = reason('stopped', 'Prepared episode reached its deadline without an SDK effect.', [attempt.id]);
    this.releaseCancelledResources(state, attempt, team, assignment.member);
    return true;
  }

  private ensureNotificationOutbox(state: PluginState, team: Team, event: PluginState['events'][number], text: string, attemptId: string | null): boolean {
    if (state.outbox.some((row) => row.kind === 'notification' && row.teamId === team.id && row.eventId === event.id)) return false;
    state.outbox.push({
      id: this.services.ids.next('outbox'), teamId: team.id, kind: 'notification', recipientId: 'captain', attemptId, taskId: null,
      eventId: event.id, operationKey: notificationOperationKey(event.id), text, status: 'pending', threadId: team.originThreadId,
      queueId: null, requestId: null, cursorBefore: 0, createdAt: event.createdAt, error: null, leaseToken: null,
    });
    return true;
  }

  private ensureCompletionNotifications(): void {
    const published = this.services.repository.transaction((state) => {
      const updates: Published[] = [];
      for (const event of state.events.filter((item) => item.type === 'team.completed')) {
        const team = state.teams.find((item) => item.id === event.teamId);
        if (!team) continue;
        const text = 'Team ' + team.name + ' completed.';
        if (this.ensureNotificationOutbox(state, team, event, text, null)) {
          updates.push({ teamId: team.id, cursor: this.appendEvent(state, team, team.id, null, 'notification.queued', text) });
        }
      }
      return updates;
    });
    for (const update of published) this.publish(update);
  }

  private async runTick(): Promise<void> {
    this.replayPendingHostEvents();
    this.ensureCompletionNotifications();
    await this.processCancellationAndTimeouts();
    await this.recoverSendingOutboxes();
    await this.releaseReportedIdleOccupancy();
    await this.processPendingAssignments();
    await this.processDecisionContinuations();
    await this.dispatchReadyCandidates();
    await this.processPendingNotifications();
    await this.processPendingMessages();
  }

  private async releaseReportedIdleOccupancy(): Promise<void> {
    const ids = this.services.repository.read().attempts.filter(attempt => attempt.result !== null && isActiveAttempt(attempt)).map(attempt => attempt.id);
    for (const id of ids) await this.inspectReportedOccupancy(id);
  }

  private async inspectReportedOccupancy(attemptId: string): Promise<void> {
    const snapshot = this.reportedOccupancyContext(this.services.repository.read(), attemptId);
    if (!snapshot) return;
    let info: ThreadInfo;
    try { info = await this.host.inspectThread(snapshot.member.threadId!); } catch { return; }
    if (!this.reportedThreadIsIdle(snapshot, info)) return;
    const published = this.services.repository.transaction(state => this.commitReportedIdleRelease(state, snapshot, info));
    this.publish(published);
  }

  private reportedOccupancyContext(state: PluginState, attemptId: string): ReportedOccupancyContext | null {
    const attempt = state.attempts.find(item => item.id === attemptId);
    if (!attempt || attempt.result === null || !isActiveAttempt(attempt)) return null;
    const entities = this.attemptEventContext(state, attempt);
    if (!entities) return null;
    const rows = state.outbox.filter(item => item.attemptId === attempt.id && item.kind === 'assignment');
    if (rows.length !== 1) return null;
    const context = { ...entities, outbox: rows[0]!, sessionVersion: entities.member.sessionHistory.length };
    return this.attemptOwnsCurrentSession(context) && this.reportedDeliveryIsQuiescent(context) ? context : null;
  }

  private attemptOwnsCurrentSession(context: AssignmentStartEntities): boolean {
    const { task, attempt, member } = context;
    return task.currentAttemptId === attempt.id && task.attemptIds.at(-1) === attempt.id && task.memberId === member.id &&
      member.threadId !== null && member.threadId === attempt.threadId && member.status !== 'missing' && member.status !== 'retired' &&
      member.sessionHistory.length === attempt.snapshot.member.sessionHistory.length;
  }

  private reportedDeliveryIsQuiescent(context: ReportedOccupancyContext): boolean {
    const { outbox, attempt, member } = context;
    if (NativeAssociation.inspect(outbox, attempt).kind !== 'valid') return false;
    return outbox.operationKey === attempt.operationKey && outbox.recipientId === member.id && outbox.threadId === member.threadId &&
      outbox.leaseToken === null && attempt.leaseToken === null &&
      (outbox.status === 'delivered' || outbox.status === 'delivery_unknown');
  }

  private reportedThreadIsIdle(context: ReportedOccupancyContext, info: ThreadInfo): boolean {
    return info.id === context.member.threadId && info.projectId === context.team.projectId && info.environmentId === context.member.environmentId &&
      info.status === 'idle' && info.pendingDelivery === false && info.cursor >= context.attempt.cursorBefore;
  }

  private commitReportedIdleRelease(state: PluginState, snapshot: ReportedOccupancyContext, info: ThreadInfo): Published | null {
    const current = this.reportedOccupancyContext(state, snapshot.attempt.id);
    if (!current || current.member.threadId !== snapshot.member.threadId || current.sessionVersion !== snapshot.sessionVersion) return null;
    if (current.outbox.operationKey !== snapshot.outbox.operationKey || JSON.stringify(current.outbox.deliveryProof) !== JSON.stringify(snapshot.outbox.deliveryProof)) return null;
    const { attempt, team, member } = current;
    attempt.executionRelease = { kind: 'reported_thread_idle', attemptId: attempt.id, memberId: member.id, threadId: info.id, sessionVersion: current.sessionVersion, cursor: info.cursor, observedAt: this.services.clock.now() };
    this.releaseAttemptResources(state, attempt, team, member);
    return { teamId: team.id, cursor: this.appendEvent(state, team, attempt.taskId, member.id, 'attempt.occupancy_released', 'Reported work released its current queue-free idle thread; no exact turn end was inferred.') };
  }

  private async dispatchReadyCandidates(): Promise<void> {
    const { state, proofs } = this.services.repository.readWithProofs();
    const taskIds = state.tasks.filter((task) => task.kind !== 'message' && isCandidate(task) &&
      reviewChainTaskProblem(state, task, proofs) === null && !this.hasPendingDecisionTarget(state, task)).sort(taskOrder).map((task) => task.id);
    for (const taskId of taskIds) await this.dispatchCandidate(taskId);
  }

  private reviewGateWaitReason(state: PluginState, task: Task, proofs: PrivateProofReader): WaitReason | null {
    const problem = reviewChainTaskProblem(state, task, proofs);
    if (problem) return reason('review_input', problem, [task.id]);
    const gate = reviewChainTaskContext(state, task)?.gate;
    return gate ? this.reviewGateStatusWaitReason(gate) : null;
  }

  private reviewGateStatusWaitReason(gate: PluginState['gates'][number]): WaitReason | null {
    if (gate.status === 'waiting_decision') return reason('decision', 'Review gate is awaiting an explicit decision.', [gate.id]);
    if (gate.status === 'paused') return reason('paused', 'Review gate is paused; no linked round task is dispatched.', [gate.id]);
    return null;
  }

  private hasPendingDecisionTarget(state: PluginState, task: Task): boolean {
    return state.decisions.some((decision) => awaitsContinuation(decision) && this.decisionContinuationCandidate(state, decision)?.task.id === task.id);
  }

  private async dispatchCandidate(taskId: string): Promise<void> {
    const context = this.candidateDispatchContext(taskId);
    if (!context || this.hasActiveCurrentAttempt(context.state, context.task)) return;
    const gateWait = this.reviewGateWaitReason(context.state, context.task, context.proofs);
    if (gateWait) { this.updateWait(context.task.id, gateWait); return; }
    const ready = await this.readyCandidateMember(context);
    if (!ready) return;
    const inspected = await this.inspectCandidate(context.task, ready.member);
    if (inspected.wait) { this.updateWait(context.task.id, inspected.wait); return; }
    const reservation = this.reserve(taskId, ready.member.id, inspected.info, undefined, ready.verifiedReviewInput);
    if (reservation) await this.sendOutbox(reservation.outboxId);
  }

  private candidateDispatchContext(taskId: string): CandidateDispatchContext | null {
    const context = this.currentTaskContext(taskId);
    if (!context) return null;
    const { state, task } = context;
    const team = state.teams.find((item) => item.id === task.teamId);
    if (!team) return null;
    const member = task.memberId ? state.members.find((item) => item.id === task.memberId) ?? null : null;
    return { state, task, team, member, proofs: context.proofs };
  }

  private currentTaskContext(taskId: string): CurrentTaskContext | null {
    const found = this.currentEntitySnapshot(taskId, (state, id) => state.tasks.find((item) => item.id === id) ?? null);
    return found ? { state: found.state, task: found.entity, proofs: found.proofs } : null;
  }

  private currentEntitySnapshot<T>(id: string, locate: (state: PluginState, id: string) => T | null): { state: PluginState; entity: T; proofs: PrivateProofReader } | null {
    const { state, proofs } = this.services.repository.readWithProofs();
    const entity = locate(state, id);
    return entity ? { state, entity, proofs } : null;
  }

  private async readyCandidateMember(context: CandidateDispatchContext): Promise<ReadyCandidateMember | null> {
    const { state, task, team, member } = context;
    const blocker = waitReason(state, task, team, member, context.proofs);
    if (blocker) { this.updateWait(task.id, blocker); return null; }
    if (!member) return null;
    const verifiedReviewInput = await this.captureVerifiedReviewInput(task, member);
    if (task.kind === 'review' && !verifiedReviewInput) {
      this.updateWait(task.id, reason('review_input', 'Review input is not verified as an immutable artifact or SHA.', [task.id]));
      return null;
    }
    return { member, verifiedReviewInput };
  }

  private async captureVerifiedReviewInput(task: Task, member: Member): Promise<VerifiedReviewInput | null> {
    if (task.kind !== 'review' || task.inputArtifacts.length === 0) return null;
    for (const artifact of task.inputArtifacts) {
      try { if (!await this.host.verifyArtifact(artifact, member)) return null; }
      catch { return null; }
    }
    return { artifacts: structuredClone(task.inputArtifacts), environmentId: member.environmentId };
  }

  private async recoverSendingOutboxes(): Promise<void> {
    const outboxIds = this.services.repository.read().outbox.filter((item) => RECOVERABLE_OUTBOX_STATUSES.has(item.status)).map((item) => item.id);
    for (const id of outboxIds) await this.recoverOutbox(id);
  }

  private async recoverOutbox(outboxId: string): Promise<void> {
    const outbox = this.services.repository.read().outbox.find((item) => item.id === outboxId);
    if (!outbox || !RECOVERABLE_OUTBOX_STATUSES.has(outbox.status)) return;
    await this.recoverOutboxSnapshot(outbox);
  }

  private async recoverOutboxSnapshot(outbox: Outbox): Promise<void> {
    const result = await this.reconcileOutbox(outbox);
    await this.applyOutboxReconciliation(outbox, result);
  }

  private async reconcileOutbox(outbox: Outbox): Promise<Reconciliation> {
    try { return await this.host.reconcile(outbox); }
    catch { return { status: 'unknown', reason: 'BB reconciliation failed.' }; }
  }

  private recoverySnapshotCurrent(state: PluginState, snapshot: Outbox): boolean {
    const current = state.outbox.find((item) => item.id === snapshot.id);
    if (!current || !this.outboxRecoverySnapshotMatches(current, snapshot)) return false;
    if (!this.receiptOwnsWorkerAttempt(snapshot)) return true;
    return snapshot.attemptId
      ? this.recoveryWorkerAttemptCurrent(state, current, snapshot)
      : this.legacyMessageRecoverySnapshotCurrent(state, snapshot);
  }

  private outboxRecoverySnapshotMatches(current: Outbox, snapshot: Outbox): boolean {
    return this.currentDeliveryLeaseMatches(current, snapshot) && current.operationKey === snapshot.operationKey &&
      current.teamId === snapshot.teamId && current.kind === snapshot.kind && current.attemptId === snapshot.attemptId &&
      current.taskId === snapshot.taskId && current.recipientId === snapshot.recipientId;
  }

  private legacyMessageRecoverySnapshotCurrent(state: PluginState, snapshot: Outbox): boolean {
    if (snapshot.kind !== 'message' || !snapshot.taskId) return false;
    const task = state.tasks.find((item) => item.id === snapshot.taskId);
    return Boolean(task && task.kind === 'message' && task.teamId === snapshot.teamId &&
      task.currentAttemptId === null && !TERMINAL_TASK_STATUSES.has(task.status));
  }

  private recoveryWorkerAttemptCurrent(state: PluginState, current: Outbox, snapshot: Outbox): boolean {
    const context = this.recoveryWorkerAttemptContext(state, snapshot);
    return Boolean(context && this.recoveryAttemptBindingMatches(context.attempt, current, snapshot) &&
      this.recoveryTaskBindingMatches(context.task, context.attempt, snapshot) &&
      this.recoveryMemberBindingMatches(context.member, current, snapshot) &&
      this.recoveryAttemptLeaseMatches(context.attempt, snapshot) &&
      this.recoveryMessageTaskMatches(context.task, snapshot));
  }

  private recoveryWorkerAttemptContext(state: PluginState, snapshot: Outbox): { attempt: Attempt; task: Task; member: Member } | null {
    if (!snapshot.attemptId) return null;
    const attempt = state.attempts.find((item) => item.id === snapshot.attemptId);
    if (!attempt) return null;
    const task = state.tasks.find((item) => item.id === attempt.taskId);
    const member = state.members.find((item) => item.id === attempt.memberId);
    return task && member ? { attempt, task, member } : null;
  }

  private recoveryAttemptBindingMatches(attempt: Attempt, current: Outbox, snapshot: Outbox): boolean {
    return attempt.operationKey === snapshot.operationKey && attempt.teamId === snapshot.teamId &&
      attempt.id === current.attemptId && isActiveAttempt(attempt) && !attempt.turnEnded;
  }

  private recoveryTaskBindingMatches(task: Task, attempt: Attempt, snapshot: Outbox): boolean {
    return task.currentAttemptId === attempt.id && task.teamId === snapshot.teamId;
  }

  private recoveryMemberBindingMatches(member: Member, current: Outbox, snapshot: Outbox): boolean {
    return member.id === current.recipientId && member.teamId === snapshot.teamId;
  }

  private recoveryAttemptLeaseMatches(attempt: Attempt, snapshot: Outbox): boolean {
    return snapshot.leaseToken === null ? attempt.leaseToken === null : attempt.leaseToken === snapshot.leaseToken;
  }

  private recoveryMessageTaskMatches(task: Task, snapshot: Outbox): boolean {
    return snapshot.kind !== 'message' || (snapshot.taskId === task.id && task.kind === 'message');
  }

  private async applyOutboxReconciliation(outbox: Outbox, result: Reconciliation): Promise<void> {
    if (result.status === 'delivered') { this.applyDeliveredOutboxReconciliation(outbox, result); return; }
    if (result.status === 'absent') { await this.applyAbsentOutboxReconciliation(outbox, result.proof); return; }
    this.recordUnknownOutbox(outbox, result.reason);
  }

  private applyDeliveredOutboxReconciliation(outbox: Outbox, result: Extract<Reconciliation, { status: 'delivered' }>): void {
    const expected = { status: outbox.status, leaseToken: outbox.leaseToken, snapshot: outbox };
    if (outbox.kind === 'message' && outbox.taskId && !outbox.attemptId) this.applyMessageReceipt(outbox.id, result.receipt, outbox);
    else this.applyReceipt(outbox.id, result.receipt, expected);
  }

  private async applyAbsentOutboxReconciliation(outbox: Outbox, proof: HostNoTurnSettlementProof): Promise<void> {
    if (outbox.status !== 'sending') return;
    if (!this.hostNoTurnProofMatches(outbox, proof)) { this.recordUnknownOutbox(outbox, 'Host absence proof does not match this outbox.'); return; }
    await this.retryProvenAbsentOutbox(outbox, proof);
  }

  private hostNoTurnProofMatches(outbox: Outbox, proof: HostNoTurnSettlementProof): boolean {
    return proof.kind === 'never_dispatched' && proof.source === 'host_verified_absence' &&
      proof.outboxId === outbox.id && proof.operationKey === outbox.operationKey;
  }

  private async retryProvenAbsentOutbox(outbox: Outbox, proof: HostNoTurnSettlementProof): Promise<void> {
    const result = this.resetSendingOutbox(outbox, proof);
    if (result.status === 'stale') return;
    if (result.status === 'handled') { this.publish(result.published); return; }
  }

  private resetSendingOutbox(snapshot: Outbox, proof: HostNoTurnSettlementProof): { status: 'stale' | 'retry' } | { status: 'handled'; published: Published } {
    return this.services.repository.transaction((state, proofs) => this.resetSendingOutboxInState(state, proofs, snapshot, proof));
  }

  private resetSendingOutboxInState(state: PluginState, proofs: PrivateProofTransaction, snapshot: Outbox, proof: HostNoTurnSettlementProof): { status: 'stale' | 'retry' } | { status: 'handled'; published: Published } {
    if (!this.hostNoTurnProofMatches(snapshot, proof) || !this.recoverySnapshotCurrent(state, snapshot)) return { status: 'stale' };
    return this.handleAttemptAbsence(state, proofs, snapshot, proof) ?? this.retryOutboxAfterAbsence(state, proofs, snapshot, proof);
  }

  private handleAttemptAbsence(state: PluginState, proofs: PrivateProofTransaction, snapshot: Outbox, proof: HostNoTurnSettlementProof): { status: 'handled'; published: Published } | null {
    const context = this.receiptContext(state, snapshot.id);
    const attempt = context?.attempt;
    if (!context || !attempt) return null;
    const task = state.tasks.find((item) => item.id === attempt.taskId);
    if (!task) return null;
    return this.cancelledAttemptAfterAbsence(state, proofs, context, task, proof) ?? this.terminalAttemptAfterAbsence(state, context, task);
  }

  private cancelledAttemptAfterAbsence(state: PluginState, proofs: PrivateProofTransaction, context: ReceiptContext, task: Task, proof: HostNoTurnSettlementProof): { status: 'handled'; published: Published } | null {
    const attempt = context.attempt;
    if (!attempt || task.currentAttemptId !== attempt.id || task.status !== 'cancelled') return null;
    const published = this.hasExecutionEvidence(attempt, task)
      ? this.retainUncertainExecutionAfterAbsence(state, context, task)
      : this.finishCancelledBeforeDelivery(state, proofs, context, task, proof);
    return { status: 'handled', published };
  }

  private terminalAttemptAfterAbsence(state: PluginState, context: ReceiptContext, task: Task): { status: 'handled'; published: Published } | null {
    const attempt = context.attempt;
    if (!attempt || task.currentAttemptId !== attempt.id || !TERMINAL_TASK_STATUSES.has(task.status)) return null;
    return { status: 'handled', published: this.retainUncertainExecutionAfterAbsence(state, context, task) };
  }

  private retryOutboxAfterAbsence(state: PluginState, proofs: PrivateProofTransaction, snapshot: Outbox, proof: HostNoTurnSettlementProof): { status: 'stale' | 'retry' } {
    const current = state.outbox.find((item) => item.id === snapshot.id);
    const outbox = current ? this.rearmedAbsentOutbox(state, proofs, current, proof) : null;
    if (!outbox) return { status: 'stale' };
    this.resetOutboxForRetry(outbox);
    this.resetAttemptForRetry(state, outbox);
    return outbox.status === 'pending' && outbox.leaseToken === null ? { status: 'retry' } : { status: 'stale' };
  }

  private rearmedAbsentOutbox(state: PluginState, proofs: PrivateProofTransaction, outbox: Outbox, proof: HostNoTurnSettlementProof): Outbox | null {
    if (outbox.kind !== 'assignment') return outbox;
    const attempt = state.attempts.find(item => item.id === outbox.attemptId);
    const team = state.teams.find(item => item.id === outbox.teamId);
    const member = state.members.find(item => item.id === attempt?.memberId && item.teamId === team?.id);
    if (!attempt || !team || !member) return null;
    return recordHostRearmOrigin(proofs, team, member, attempt, outbox, proof) ? outbox : null;
  }

  private hasExecutionEvidence(attempt: Attempt, task: Task): boolean {
    return attempt.status === 'running' || attempt.status === 'queued' || attempt.result !== null ||
      (task.currentAttemptId === attempt.id && task.status === 'running');
  }

  private finishCancelledBeforeDelivery(state: PluginState, proofs: PrivateProofTransaction, context: ReceiptContext, task: Task, proof: HostNoTurnSettlementProof): Published {
    const { outbox, team, attempt, member } = context;
    if (!attempt || !member || !this.hostNoTurnProofMatches(outbox, proof)) return this.retainUncertainExecutionAfterAbsence(state, context, task);
    const closed = ClosedUnsentAssignmentOrigin.closeAfterHostAbsence(proofs, team, member, attempt, outbox, proof);
    if (!closed) return this.retainUncertainExecutionAfterAbsence(state, context, task);
    outbox.status = 'cancelled'; outbox.error = 'cancelled_before_delivery'; outbox.leaseToken = null;
    attempt.status = 'cancelled'; attempt.turnEnded = false; attempt.noTurnSettlement = closed.proof; attempt.error = 'cancelled_before_delivery'; attempt.finishedAt = this.services.clock.now(); attempt.leaseToken = null;
    task.waitReason ??= reason('stopped', 'Cancellation was confirmed before the assignment reached a worker turn.', [attempt.id]);
    this.releaseCancelledResources(state, attempt, team, member);
    return { teamId: team.id, cursor: this.appendEvent(state, team, task.id, member.id, 'attempt.cancelled_before_delivery', 'Confirmed absence settled the cancelled reservation without a worker turn.') };
  }

  private retainUncertainExecutionAfterAbsence(state: PluginState, context: ReceiptContext, task: Task): Published {
    const { outbox, team, attempt } = context;
    const detail = 'delivery_unknown: BB reported absence after cancellation or execution evidence; reconcile exact thread/request/turn.';
    this.setOutboxDeliveryUnknown(outbox, detail);
    this.preserveAbsenceConflictTask(task, outbox, attempt, detail);
    return this.appendAbsenceConflictEvent(state, team, task, outbox, attempt, detail);
  }

  private preserveAbsenceConflictTask(task: Task, outbox: Outbox, attempt: Attempt | null, detail: string): void {
    this.assignAbsenceConflictWait(task, outbox, attempt, detail);
    task.updatedAt = this.services.clock.now();
  }

  private assignAbsenceConflictWait(task: Task, outbox: Outbox, attempt: Attempt | null, detail: string): void {
    if (!this.canSetAbsenceConflictWait(task)) return;
    task.waitReason = reason('delivery_unknown', detail, [this.absenceConflictRelatedId(outbox, attempt)]);
  }

  private absenceConflictRelatedId(outbox: Outbox, attempt: Attempt | null): string {
    return attempt ? attempt.id : outbox.id;
  }

  private canSetAbsenceConflictWait(task: Task): boolean {
    return !TERMINAL_TASK_STATUSES.has(task.status) && !task.waitReason;
  }

  private appendAbsenceConflictEvent(state: PluginState, team: Team, task: Task, outbox: Outbox, attempt: Attempt | null, detail: string): Published {
    return { teamId: team.id, cursor: this.appendEvent(state, team, task.id, attempt?.memberId ?? outbox.recipientId, 'delivery.absence_conflict', detail) };
  }

  private setOutboxDeliveryUnknown(outbox: Outbox, error: string): void {
    outbox.status = 'delivery_unknown';
    outbox.error = error;
  }

  private resetOutboxForRetry(outbox: Outbox | undefined): void {
    if (outbox?.status !== 'sending') return;
    outbox.status = 'pending'; outbox.leaseToken = null; outbox.error = null;
  }

  private resetAttemptForRetry(state: PluginState, outbox: Outbox | undefined): void {
    const attempt = this.sendingAttemptForOutbox(state, outbox);
    if (!attempt) return;
    attempt.status = 'reserved'; attempt.leaseToken = null;
  }

  private sendingAttemptForOutbox(state: PluginState, outbox: Outbox | undefined): Attempt | null {
    if (!outbox || !this.receiptOwnsWorkerAttempt(outbox) || !outbox.attemptId) return null;
    const attempt = state.attempts.find((item) => item.id === outbox.attemptId);
    return attempt?.status === 'sending' ? attempt : null;
  }

  private recordUnknownOutbox(outbox: Outbox, detail: string): void {
    const event = this.services.repository.transaction((state) => this.markUnknownOutbox(state, outbox.id, detail, outbox));
    this.publish(event);
  }

  private markUnknownOutbox(state: PluginState, outboxId: string, detail: string, snapshot?: Outbox): Published | null {
    if (snapshot && !this.recoverySnapshotCurrent(state, snapshot)) return null;
    const context = this.deliveryEventContext(state, outboxId);
    if (!context) return null;
    const { outbox, team, attempt } = context;
    this.revokeLegacySpawnBinding(state, outbox, attempt);
    if (outbox.status === 'delivery_unknown') return null;
    const error = this.unknownDeliveryError(outbox, detail);
    this.setOutboxDeliveryUnknown(outbox, error);
    if (attempt) this.markUnknownAttempt(state, attempt, error);
    this.blockUnknownDeliveryTasks(state, outbox, attempt);
    return this.unknownDeliveryEvent(state, outbox, team, attempt);
  }

  private legacySpawnBindingCandidate(state: PluginState, outbox: Outbox, attempt: Attempt | null): { member: Member; threadId: string } | null {
    const threadId = outbox.threadId;
    if (outbox.kind !== 'assignment' || !attempt || !threadId || this.outboxHasCurrentNativeReceipt(outbox, threadId)) return null;
    if (attempt.snapshot.member.threadId !== null || attempt.threadId !== threadId) return null;
    const member = state.members.find((item) => item.id === attempt.memberId);
    return member?.threadId === threadId ? { member, threadId } : null;
  }

  private revokeLegacySpawnBinding(state: PluginState, outbox: Outbox, attempt: Attempt | null): void {
    const candidate = this.legacySpawnBindingCandidate(state, outbox, attempt);
    if (!candidate || !attempt) return;
    candidate.member.threadId = null;
    attempt.threadId = null;
    outbox.threadId = null;
  }

  private unknownDeliveryError(outbox: Outbox, detail: string): string {
    return outbox.kind === 'notification' || (outbox.kind === 'message' && outbox.taskId === null) ? detail : 'delivery_unknown: ' + detail;
  }

  private markUnknownAttempt(state: PluginState, attempt: Attempt, error: string): void {
    const task = state.tasks.find((item) => item.id === attempt.taskId);
    if (!task || !this.hasExecutionEvidence(attempt, task)) attempt.status = 'delivery_unknown';
    attempt.error = error;
  }

  private unknownDeliveryEvent(state: PluginState, outbox: Outbox, team: Team, attempt: Attempt | null): Published {
    const subjectId = attempt?.taskId ?? outbox.taskId ?? outbox.id;
    const memberId = attempt?.memberId ?? outbox.recipientId ?? null;
    return { teamId: team.id, cursor: this.appendEvent(state, team, subjectId, memberId, 'delivery.unknown', 'Delivery is uncertain; the attempt and resource reservation remain held.') };
  }

  private deliveryEventContext(state: PluginState, outboxId: string): ReceiptContext | null {
    return this.receiptContext(state, outboxId);
  }

  private blockUnknownDeliveryTasks(state: PluginState, outbox: Outbox, attempt: Attempt | null): void {
    this.blockUnknownAssignmentTask(state, attempt);
    this.blockUnknownLinkedMessageTask(state, outbox);
  }

  private blockUnknownAssignmentTask(state: PluginState, attempt: Attempt | null): void {
    if (!attempt) return;
    const task = state.tasks.find((item) => item.id === attempt.taskId);
    if (task?.currentAttemptId === attempt.id && !TERMINAL_TASK_STATUSES.has(task.status)) task.waitReason = reason('delivery_unknown', 'BB cannot confirm whether the assignment was delivered.', [attempt.id]);
  }

  private blockUnknownLinkedMessageTask(state: PluginState, outbox: Outbox): void {
    if (!outbox.taskId) return;
    const task = state.tasks.find((item) => item.id === outbox.taskId);
    if (!task || TERMINAL_TASK_STATUSES.has(task.status)) return;
    task.status = 'blocked';
    task.waitReason = reason('delivery_unknown', 'BB cannot confirm whether the member message was delivered.', [outbox.id]);
  }


  private async processPendingMessages(): Promise<void> {
    const pendingIds = this.services.repository.read().outbox.filter((item) => item.kind === 'message' && item.status === 'pending').map((item) => item.id);
    for (const id of pendingIds) await this.processPendingMessage(id);
  }

  private pendingMessageContext(outboxId: string): PendingMessageContext | null {
    const lookup = this.pendingOutboxLookup(outboxId, 'message');
    if (!lookup || !lookup.outbox.taskId) return null;
    return this.pendingMessageEntities(lookup.state, lookup.outbox);
  }

  private pendingMessageEntities(state: PluginState, outbox: Outbox): PendingMessageContext | null {
    const task = state.tasks.find((item) => item.id === outbox.taskId);
    const team = state.teams.find((item) => item.id === outbox.teamId);
    const member = state.members.find((item) => item.id === outbox.recipientId);
    if (!task || !team || !member || !this.isPendingMemberMessageTask(task, member)) return null;
    return { outbox, task, team, member };
  }

  private isPendingMemberMessageTask(task: Task, member: Member): boolean {
    return task.kind === 'message' && task.memberId === member.id && task.status !== 'cancelled' && task.status !== 'succeeded';
  }


  private memberMessageDispatchBlocker(state: PluginState, context: PendingMessageContext, info: ThreadInfo | null, proofs: PrivateProofReader): WaitReason | null {
    if (info?.status === 'busy') return reason('member_busy', 'Recipient thread is still running its current turn.', [context.member.id, info.id]);
    const attempt = this.reservedMemberMessageAttempt(state, context);
    return attempt ? this.reservedMessageDispatchBlocker(state, context, attempt) : this.unreservedMessageDispatchBlocker(state, context, info, proofs);
  }

  private reservedMemberMessageAttempt(state: PluginState, context: PendingMessageContext): Attempt | null {
    const attemptId = context.task.currentAttemptId;
    if (!attemptId || context.outbox.attemptId !== attemptId) return null;
    const attempt = state.attempts.find((item) => item.id === attemptId);
    return attempt && attempt.taskId === context.task.id && attempt.status === 'reserved' &&
      ['dispatching', 'blocked'].includes(context.task.status) ? attempt : null;
  }

  private reservedMessageDispatchBlocker(state: PluginState, context: PendingMessageContext, attempt: Attempt): WaitReason | null {
    const teamWait = this.reservedMessageTeamWait(context.team);
    if (teamWait) return teamWait;
    const conflict = this.reservedMessageConflict(state, context, attempt);
    return conflict ? reason('member_busy', 'Another active attempt owns the recipient thread.', [context.member.id, conflict.id]) : null;
  }

  private reservedMessageTeamWait(team: Team): WaitReason | null {
    if (team.status === 'active') return null;
    return team.status === 'paused'
      ? reason('paused', 'Team is paused; the reserved member message waits for resume.', [team.id])
      : reason('stopped', 'Team is not active; the reserved member message cannot be sent.', [team.id]);
  }

  private reservedMessageConflict(state: PluginState, context: PendingMessageContext, attempt: Attempt): Attempt | undefined {
    return state.attempts.find((item) => this.isOtherActiveMessageAttempt(item, attempt) && this.attemptOwnsRecipient(item, context.member));
  }

  private isOtherActiveMessageAttempt(candidate: Attempt, current: Attempt): boolean {
    return candidate.id !== current.id && isActiveAttempt(candidate);
  }

  private attemptOwnsRecipient(attempt: Attempt, member: Member): boolean {
    return this.attemptAssignedToMember(attempt, member) || this.attemptUsesMemberThread(attempt, member);
  }

  private attemptAssignedToMember(attempt: Attempt, member: Member): boolean {
    return attempt.memberId === member.id;
  }

  private attemptUsesMemberThread(attempt: Attempt, member: Member): boolean {
    return Boolean(member.threadId && attempt.threadId === member.threadId);
  }

  private unreservedMessageDispatchBlocker(state: PluginState, context: PendingMessageContext, info: ThreadInfo | null, proofs: PrivateProofReader): WaitReason | null {
    const reservation: ReservationContext = { task: context.task, team: context.team, member: context.member, decision: null, verifiedReviewInput: null, origin: 'manual' };
    if (info) return this.reservationBlocker(state, reservation, info, proofs);
    return waitReason(state, context.task, context.team, context.member, proofs)
      ?? this.reviewInputBlocker(reservation)
      ?? this.previousAttemptLockBlocker(state, context.task)
      ?? this.activeMemberThreadBlocker(state, context.member);
  }

  private updatePendingMessageWait(context: PendingMessageContext, next: WaitReason): void {
    const published = this.services.repository.transaction((state) => {
      const current = this.currentPendingMessageWait(state, context);
      return current ? this.persistPendingMessageWait(state, current, next) : null;
    });
    this.publish(published);
  }

  private currentPendingMessageWait(state: PluginState, context: PendingMessageContext): CurrentPendingMessageWait | null {
    const row = this.pendingMessageWaitOutbox(state, context);
    if (!row) return null;
    const entities = this.pendingMessageWaitEntities(state, row, context);
    return entities ? this.pendingMessageWaitContext(state, row, entities) : null;
  }

  private pendingMessageWaitOutbox(state: PluginState, context: PendingMessageContext): Outbox | null {
    const row = state.outbox.find((item) => item.id === context.outbox.id);
    return row && this.pendingMessageWaitOutboxMatches(row, context) ? row : null;
  }

  private pendingMessageWaitContext(state: PluginState, row: Outbox, entities: { task: Task; team: Team }): CurrentPendingMessageWait | null {
    const attempt = row.attemptId ? state.attempts.find((item) => item.id === row.attemptId) ?? null : null;
    return this.pendingMessageWaitAttemptMatches(row, entities.task, attempt) ? { row, ...entities, attempt } : null;
  }

  private pendingMessageWaitEntities(state: PluginState, row: Outbox, context: PendingMessageContext): { task: Task; team: Team } | null {
    const task = row.taskId ? state.tasks.find((item) => item.id === row.taskId) : null;
    const team = state.teams.find((item) => item.id === row.teamId);
    return task && team && this.pendingMessageWaitTaskMatches(task, context) ? { task, team } : null;
  }

  private pendingMessageWaitOutboxMatches(row: Outbox, context: PendingMessageContext): boolean {
    return row.status === 'pending' && row.operationKey === context.outbox.operationKey && row.attemptId === context.outbox.attemptId;
  }

  private pendingMessageWaitTaskMatches(task: Task, context: PendingMessageContext): boolean {
    return task.id === context.task.id && task.status !== 'cancelled' && task.status !== 'succeeded';
  }

  private pendingMessageWaitAttemptMatches(row: Outbox, task: Task, attempt: Attempt | null): boolean {
    return row.attemptId
      ? this.reservedPendingMessageAttemptMatches(task, attempt)
      : this.taskHasNoPendingMessageAttempt(task);
  }

  private reservedPendingMessageAttemptMatches(task: Task, attempt: Attempt | null): boolean {
    return Boolean(attempt && task.currentAttemptId === attempt.id && attempt.status === 'reserved');
  }

  private taskHasNoPendingMessageAttempt(task: Task): boolean {
    return task.currentAttemptId === null;
  }

  private persistPendingMessageWait(state: PluginState, context: CurrentPendingMessageWait, next: WaitReason): Published | null {
    const status = context.attempt ? 'dispatching' : 'blocked';
    if (context.task.status === status && sameWaitReason(context.task.waitReason, next)) return null;
    context.task.status = status; context.task.waitReason = next; context.task.updatedAt = this.services.clock.now();
    return { teamId: context.team.id, cursor: this.appendEvent(state, context.team, context.task.id, context.task.memberId, 'task.waiting', next.message) };
  }

  private async processPendingMessage(outboxId: string): Promise<void> {
    const context = this.pendingMessageContext(outboxId);
    if (!context) { await this.processPendingCaptainMessage(outboxId); return; }
    const snapshot = this.services.repository.readWithProofs();
    const row = snapshot.state.outbox.find(item => item.id === outboxId && item.status === 'pending');
    const current = row ? this.pendingMessageEntities(snapshot.state, row) : null;
    if (!current) return;
    const blocker = this.memberMessageDispatchBlocker(snapshot.state, current, null, snapshot.proofs);
    if (blocker) { this.updatePendingMessageWait(current, blocker); return; }
    const prepared = await this.inspectPendingMessageThread(current);
    if (prepared) await this.deliverPendingMessage(prepared);
  }

  private pendingCaptainMessageContext(outboxId: string): NotificationContext | null {
    return this.pendingCaptainOutboxContext(outboxId, 'captain_message');
  }

  private pendingCaptainOutboxContext(outboxId: string, kind: 'notification' | 'captain_message'): NotificationContext | null {
    const state = this.services.repository.read();
    const outbox = state.outbox.find((item) => item.id === outboxId);
    if (!this.isPendingCaptainOutbox(outbox, kind)) return null;
    const team = state.teams.find((item) => item.id === outbox.teamId);
    return team ? { outbox, team } : null;
  }

  private isPendingCaptainOutbox(outbox: Outbox | undefined, kind: 'notification' | 'captain_message'): outbox is Outbox {
    if (!outbox || outbox.status !== 'pending') return false;
    return kind === 'notification' ? outbox.kind === 'notification' :
      outbox.kind === 'message' && outbox.recipientId === 'captain' && outbox.taskId === null;
  }

  private async processPendingCaptainMessage(outboxId: string): Promise<void> {
    const context = this.pendingCaptainMessageContext(outboxId);
    if (!context) return;
    const prepared = await this.inspectCaptainMessageThread(context);
    if (prepared) await this.deliverCaptainMessage(prepared);
  }

  private async inspectCaptainMessageThread(context: NotificationContext): Promise<PreparedCaptainMessage | null> {
    const threadId = context.outbox.threadId ?? context.team.originThreadId;
    let info: ThreadInfo;
    try { info = await this.host.inspectThread(threadId); } catch { return null; }
    if (!this.captainMessageThreadMatches(context, info)) {
      this.markMissingCaptainThread(context.outbox.id);
      return null;
    }
    const outbox = this.prepareNotificationOutbox(context, threadId, info);
    return outbox ? { outbox, team: context.team, threadId, info } : null;
  }

  private captainMessageThreadMatches(context: NotificationContext, info: ThreadInfo): boolean {
    return info.status !== 'missing' && info.status !== 'archived' && info.projectId === context.team.projectId;
  }

  private async deliverCaptainMessage(prepared: PreparedCaptainMessage): Promise<void> {
    const receipt = await this.safeDeliver({ outbox: prepared.outbox, team: prepared.team, member: null, threadId: prepared.threadId, mode: this.notificationMode(prepared.team, prepared.info) });
    if (receipt) this.applyReceipt(prepared.outbox.id, receipt, { status: 'sending', leaseToken: prepared.outbox.leaseToken, snapshot: prepared.outbox });
  }

  private async inspectPendingMessageThread(context: PendingMessageContext): Promise<PreparedMessageDelivery | null> {
    const threadId = this.selectedMemberMessageThread(context);
    if (!threadId) return null;
    let info: ThreadInfo;
    try { info = await this.host.inspectThread(threadId); } catch { return null; }
    if (!this.isValidMemberMessageThread(context, threadId, info)) return null;
    return this.preparePendingMessage(context, threadId, info);
  }

  private selectedMemberMessageThread(context: PendingMessageContext): string | null {
    const threadId = context.outbox.threadId ?? context.member.threadId;
    if (threadId && context.member.threadId === threadId) return threadId;
    this.updateWait(context.task.id, reason('thread_missing', 'Member message requires an explicitly selected member thread.', [context.member.id]));
    return null;
  }

  private isValidMemberMessageThread(context: PendingMessageContext, threadId: string, info: ThreadInfo): boolean {
    if (info.status === 'missing' || info.status === 'archived') { this.handleMissing({ type: 'missing', threadId }); return false; }
    if (info.status === 'busy') { this.updatePendingMessageWait(context, reason('member_busy', 'Recipient thread is still running its current turn.', [context.member.id, threadId])); return false; }
    if (info.projectId === context.team.projectId && info.environmentId === context.member.environmentId) return true;
    this.updatePendingMessageWait(context, reason('missing_resource', 'Member message thread does not match the team project and member environment.', [threadId]));
    return false;
  }


  private preparePendingMessage(context: PendingMessageContext, threadId: string, info: ThreadInfo): PreparedMessageDelivery | null {
    return this.services.repository.transaction((state, proofs) => {
      const preparation = this.pendingMessagePreparation(state, context, threadId, info, proofs);
      if (!preparation) return null;
      const attempt = this.reservePendingMessageAttempt(state, preparation, threadId, info);
      return attempt ? this.commitPendingMessageSend(preparation, attempt, threadId, info) : null;
    });
  }

  private pendingMessagePreparation(state: PluginState, context: PendingMessageContext, threadId: string, info: ThreadInfo, proofs: PrivateProofReader): PendingMessagePreparation | null {
    const row = state.outbox.find((item) => item.id === context.outbox.id);
    if (!row || !this.pendingMessagePreparationOutboxMatches(row, context, info)) return null;
    const entities = this.pendingMessageEntities(state, row);
    return entities && this.pendingMessagePreparationEntitiesMatch(state, row, context, entities, threadId, info, proofs)
      ? { row, entities }
      : null;
  }

  private pendingMessagePreparationOutboxMatches(row: Outbox, context: PendingMessageContext, info: ThreadInfo): boolean {
    return row.status === 'pending' && row.operationKey === context.outbox.operationKey && row.attemptId === context.outbox.attemptId &&
      info.status === 'idle' && Boolean(row.taskId);
  }

  private pendingMessagePreparationEntitiesMatch(state: PluginState, row: Outbox, expected: PendingMessageContext, entities: PendingMessageContext, threadId: string, info: ThreadInfo, proofs: PrivateProofReader): boolean {
    return entities.task.currentAttemptId === expected.task.currentAttemptId && entities.member.threadId === threadId &&
      (row.threadId === null || row.threadId === threadId) && !this.memberMessageDispatchBlocker(state, entities, info, proofs);
  }

  private reservePendingMessageAttempt(state: PluginState, preparation: PendingMessagePreparation, threadId: string, info: ThreadInfo): Attempt | null {
    return preparation.row.attemptId
      ? this.reusablePendingMessageAttempt(state, preparation, threadId)
      : this.createPendingMessageAttempt(state, preparation, threadId, info);
  }

  private reusablePendingMessageAttempt(state: PluginState, preparation: PendingMessagePreparation, threadId: string): Attempt | null {
    const attempt = this.outboxMessageAttempt(state, preparation.row);
    if (!this.isReusableMessageAttempt(attempt, preparation.entities, threadId)) return null;
    return attempt;
  }

  private outboxMessageAttempt(state: PluginState, row: Outbox): Attempt | null {
    return row.attemptId ? state.attempts.find((item) => item.id === row.attemptId) ?? null : null;
  }

  private isReusableMessageAttempt(attempt: Attempt | null, entities: PendingMessageContext, threadId: string): boolean {
    if (!attempt || attempt.status !== 'reserved' || attempt.turnEnded) return false;
    return this.messageAttemptBindingMatches(attempt, entities, threadId);
  }

  private messageAttemptBindingMatches(attempt: Attempt, entities: PendingMessageContext, threadId: string): boolean {
    return entities.task.currentAttemptId === attempt.id && attempt.taskId === entities.task.id &&
      attempt.memberId === entities.member.id && attempt.threadId === threadId;
  }

  private createPendingMessageAttempt(state: PluginState, preparation: PendingMessagePreparation, threadId: string, info: ThreadInfo): Attempt | null {
    const { row, entities } = preparation;
    if (entities.task.currentAttemptId !== null) return null;
    const reservation: ReservationContext = { ...entities, decision: null, verifiedReviewInput: null, origin: 'manual' };
    const attemptId = this.services.ids.next('attempt');
    const snapshot: AssignmentSnapshot = { task: structuredClone(entities.task), member: structuredClone(entities.member), text: row.text, planVersion: entities.team.planVersion };
    const attempt = this.reservedAttempt(state, reservation, attemptId, row.operationKey, snapshot, info.cursor, this.services.clock.now());
    state.attempts.push(attempt);
    this.commitReservationState(state, reservation, attemptId, this.services.clock.now());
    row.attemptId = attemptId;
    return attempt;
  }

  private commitPendingMessageSend(preparation: PendingMessagePreparation, attempt: Attempt, threadId: string, info: ThreadInfo): PreparedMessageDelivery {
    const { row, entities } = preparation;
    const token = this.services.ids.next('lease');
    row.threadId = threadId; row.cursorBefore = info.cursor; row.status = 'sending'; row.leaseToken = token; row.error = null;
    attempt.status = 'sending'; attempt.leaseToken = token; attempt.cursorBefore = info.cursor; attempt.threadId ??= threadId;
    return { outbox: structuredClone(row), task: structuredClone(entities.task), team: structuredClone(entities.team), member: structuredClone(entities.member), threadId, info };
  }

  private async deliverPendingMessage(prepared: PreparedMessageDelivery): Promise<void> {
    try {
      const receipt = await this.host.deliver({ operationKey: prepared.outbox.operationKey, text: prepared.outbox.text, team: prepared.team, member: prepared.member, threadId: prepared.threadId, mode: 'steer', cursorBefore: prepared.info.cursor });
      if (prepared.outbox.taskId && !prepared.outbox.attemptId) this.applyMessageReceipt(prepared.outbox.id, receipt, prepared.outbox);
      else this.applyReceipt(prepared.outbox.id, receipt, { status: 'sending', leaseToken: prepared.outbox.leaseToken, snapshot: prepared.outbox });
    } catch { await this.reconcilePendingMessage(prepared); }
  }

  private async reconcilePendingMessage(prepared: PreparedMessageDelivery): Promise<void> {
    const result = await this.reconcileOutbox(prepared.outbox);
    await this.applyOutboxReconciliation(prepared.outbox, result);
  }


  private applyMessageReceipt(outboxId: string, receipt: DeliveryReceipt, expected?: Outbox): boolean {
    const published = this.services.repository.transaction((state) => this.applyMessageReceiptInState(state, outboxId, receipt, expected));
    this.publish(published);
    if (published) this.replayPendingHostEvents();
    return published !== null;
  }

  private messageReceiptSnapshotIsCurrent(state: PluginState, expected?: Outbox): boolean {
    return expected === undefined || this.recoverySnapshotCurrent(state, expected);
  }

  private applyMessageReceiptInState(state: PluginState, outboxId: string, receipt: DeliveryReceipt, expected?: Outbox): Published | null {
    if (!this.messageReceiptSnapshotIsCurrent(state, expected)) return null;
    const context = this.messageReceiptContext(state, outboxId);
    if (!context) return null;
    if (!this.nativeDeliveryProofMatches(context.outbox, receipt)) return this.markUnknownOutbox(state, context.outbox.id, 'Message receipt has no matching native SDK provenance.', expected ?? context.outbox);
    this.persistMessageReceipt(context, receipt);
    return { teamId: context.team.id, cursor: this.appendEvent(state, context.team, context.task.id, context.outbox.recipientId, 'message.delivery_confirmed', 'BB accepted the linked member message.') };
  }

  private messageReceiptContext(state: PluginState, outboxId: string): { outbox: Outbox; task: Task; team: Team } | null {
    const outbox = state.outbox.find((item) => item.id === outboxId);
    const task = outbox?.taskId ? state.tasks.find((item) => item.id === outbox.taskId) : null;
    const team = outbox ? state.teams.find((item) => item.id === outbox.teamId) : null;
    return outbox && task && team ? { outbox, task, team } : null;
  }

  private persistMessageReceipt(context: { outbox: Outbox; task: Task; team: Team }, receipt: DeliveryReceipt): void {
    const proof = receipt.proof;
    const identity = receiptIdentityFromProof(proof);
    const flags = messageReceiptProofFlags(context.outbox, receipt);
    context.outbox.threadId = receipt.threadId;
    context.outbox.deliveryProof = proof;
    context.outbox.queueId = identity.queueId;
    context.outbox.requestId = identity.requestId;
    context.outbox.leaseToken = null;
    context.outbox.status = flags.requestSequence || flags.queueEffect ? 'delivered' : 'delivery_unknown';
    context.outbox.error = context.outbox.status === 'delivered' ? null : 'No native request-sequence or queue-row receipt was returned.';
    if (!TERMINAL_TASK_STATUSES.has(context.task.status)) {
      const next = messageTaskStateAfterReceipt(proof, flags, context.outbox.id);
      context.task.status = next.status;
      context.task.waitReason = next.waitReason;
      context.task.updatedAt = this.services.clock.now();
    }
  }

  private claimUniqueNotification(outboxId: string): boolean {
    return this.services.repository.transaction((state) => this.claimNotification(state, outboxId));
  }

  private claimNotification(state: PluginState, outboxId: string): boolean {
    const current = state.outbox.find((item) => item.id === outboxId);
    if (!current || current.status !== 'pending') return false;
    if (!current.eventId) return true;
    return this.claimEventNotification(state, current);
  }

  private claimEventNotification(state: PluginState, current: Outbox): boolean {
    const siblings = state.outbox.filter((item) => item.kind === 'notification' && item.teamId === current.teamId && item.eventId === current.eventId);
    const alreadyHandled = siblings.find((item) => item.id !== current.id && ['sending', 'delivered', 'delivery_unknown'].includes(item.status));
    const canonical = [...siblings].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))[0];
    if (!alreadyHandled && canonical?.id === current.id) return true;
    this.cancelDuplicateNotification(current);
    return false;
  }

  private cancelDuplicateNotification(outbox: Outbox): void {
    outbox.status = 'cancelled'; outbox.error = 'duplicate_event_id'; outbox.leaseToken = null;
  }

  private async processPendingNotifications(): Promise<void> {
    const pendingIds = this.services.repository.read().outbox.filter((item) => item.status === 'pending' && item.kind === 'notification').map((item) => item.id);
    for (const id of pendingIds) await this.processPendingNotification(id);
  }

  private notificationContext(outboxId: string): NotificationContext | null {
    return this.pendingCaptainOutboxContext(outboxId, 'notification');
  }

  private async processPendingNotification(outboxId: string): Promise<void> {
    const context = this.notificationContext(outboxId);
    if (!context || !this.claimUniqueNotification(context.outbox.id)) return;
    const threadId = context.outbox.threadId ?? context.team.originThreadId;
    let info: ThreadInfo;
    try { info = await this.host.inspectThread(threadId); } catch { return; }
    if (info.status === 'missing' || info.status === 'archived') { this.markMissingCaptainThread(context.outbox.id); return; }
    const prepared = this.prepareNotificationOutbox(context, threadId, info);
    if (!prepared) return;
    const mode = this.notificationMode(context.team, info);
    const receipt = await this.safeDeliver({ outbox: prepared, team: context.team, member: null, threadId, mode });
    if (receipt) this.applyReceipt(prepared.id, receipt, { status: 'sending', leaseToken: prepared.leaseToken, snapshot: prepared });
  }

  private markMissingCaptainThread(outboxId: string): void {
    this.services.repository.transaction((current) => {
      const row = current.outbox.find((entry) => entry.id === outboxId);
      if (row?.status === 'pending') { row.status = 'delivery_unknown'; row.error = 'Captain thread is missing or archived.'; }
    });
  }

  private prepareNotificationOutbox(context: NotificationContext, threadId: string, info: ThreadInfo): Outbox | null {
    return this.services.repository.transaction((current) => {
      const row = current.outbox.find((entry) => entry.id === context.outbox.id);
      if (!row || row.status !== 'pending') return null;
      row.threadId = threadId; row.cursorBefore = info.cursor; row.status = 'sending'; row.leaseToken = this.services.ids.next('lease');
      return structuredClone(row);
    });
  }

  private notificationMode(team: Team, info: ThreadInfo): 'enqueue' | 'steer' {
    return info.status === 'idle' || (team.notifications.steer && info.status === 'busy') ? 'steer' : 'enqueue';
  }

  private async safeDeliver(args: { outbox: Outbox; team: Team; member: Member | null; threadId: string; mode: 'enqueue' | 'steer' }): Promise<DeliveryReceipt | null> {
    try { return await this.host.deliver({ operationKey: args.outbox.operationKey, text: args.outbox.text, team: args.team, member: args.member, threadId: args.threadId, mode: args.mode, cursorBefore: args.outbox.cursorBefore }); }
    catch {
      const result = await this.reconcileOutbox(args.outbox);
      await this.applyOutboxReconciliation(args.outbox, result);
      return result.status === 'delivered' ? result.receipt : null;
    }
  }

  private onEvent(event: HostEvent): void {
    if (event.type === 'missing') { this.handleMissing(event); return; }
    const state = this.services.repository.read();
    if (!this.findMatchingAttempt(state, event) && !this.findMatchingMessage(state, event)) {
      this.bufferUnmatchedHostEvent(state, event);
    }
    const published = this.services.repository.transaction((current, proofs) => this.applyThreadEvent(current, event, proofs));
    this.publish(published);
    void this.tick().catch((error) => this.reportError(error));
  }

  private bufferUnmatchedHostEvent(state: PluginState, event: TurnEvent): void {
    const candidates = this.pendingEventAttempts(state, event);
    if (candidates.length === 0) return;
    const key = hostEventKey(event);
    if (this.pendingHostEvents.has(key)) return;
    if (this.pendingHostEvents.size >= MAX_BUFFERED_HOST_EVENTS) {
      for (const attempt of candidates) this.overflowedEventAttempts.add(attempt.id);
      return;
    }
    this.pendingHostEvents.set(key, structuredClone(event));
  }

  private pendingEventAttempts(state: PluginState, event: TurnEvent): Attempt[] {
    return state.attempts.filter((attempt) => this.pendingEventAttemptMatches(state, attempt, event));
  }

  private pendingEventAttemptMatches(state: PluginState, attempt: Attempt, event: TurnEvent): boolean {
    if (!isActiveAttempt(attempt) || attempt.turnEnded) return false;
    const task = state.tasks.find((item) => item.id === attempt.taskId);
    if (!task || task.currentAttemptId !== attempt.id || !this.attemptOwnsRecoverableOutbox(state, attempt, task)) return false;
    const outbox = state.outbox.find((item) => item.attemptId === attempt.id);
    return outbox ? this.pendingAttemptEventIdentifiersMatch(attempt, outbox, event) : false;
  }

  private attemptOwnsRecoverableOutbox(state: PluginState, attempt: Attempt, task: Task): boolean {
    return state.outbox.some((row) => row.attemptId === attempt.id &&
      (row.kind === 'assignment' || (row.kind === 'message' && row.taskId === task.id)) &&
      ['sending', 'delivered', 'delivery_unknown'].includes(row.status));
  }

  private pendingAttemptEventIdentifiersMatch(attempt: Attempt, outbox: Outbox, event: TurnEvent): boolean {
    if ((attempt.threadId && attempt.threadId !== event.threadId) || (outbox.threadId && outbox.threadId !== event.threadId)) return false;
    if (!outbox.deliveryProof) return true;
    return requestSequenceEventMatches(outbox, event, true, attempt);
  }

  private replayPendingHostEvents(): void {
    let state = this.services.repository.read();
    for (const [key, event] of this.pendingHostEvents) {
      if (this.findMatchingAttempt(state, event) || this.findMatchingMessage(state, event)) {
        this.pendingHostEvents.delete(key);
        this.onEvent(event);
        state = this.services.repository.read();
      } else if (this.pendingEventAttempts(state, event).length === 0) this.pendingHostEvents.delete(key);
    }
    for (const attemptId of [...this.overflowedEventAttempts]) {
      const published = this.markEarlyEventOverflow(attemptId);
      this.publish(published);
      this.overflowedEventAttempts.delete(attemptId);
    }
  }

  private markEarlyEventOverflow(attemptId: string): Published | null {
    return this.services.repository.transaction((state) => {
      const context = this.earlyEventOverflowContext(state, attemptId);
      if (!context) return null;
      const message = 'Early host events exceeded the bounded buffer before exact receipt correlation; reconcile this exact thread/request/turn before releasing resources.';
      return this.recordEarlyEventOverflow(state, context, message);
    });
  }

  private earlyEventOverflowContext(state: PluginState, attemptId: string): { attempt: Attempt; task: Task; team: Team } | null {
    return this.activeAttemptTaskTeamContext(state, attemptId);
  }

  private activeAttemptTaskTeamContext(state: PluginState, attemptId: string): { attempt: Attempt; task: Task; team: Team } | null {
    const attempt = state.attempts.find((item) => item.id === attemptId);
    if (!attempt || !isActiveAttempt(attempt) || attempt.turnEnded) return null;
    const task = state.tasks.find((item) => item.id === attempt.taskId);
    const team = state.teams.find((item) => item.id === attempt.teamId);
    return task && team && task.currentAttemptId === attempt.id ? { attempt, task, team } : null;
  }

  private recordEarlyEventOverflow(state: PluginState, context: { attempt: Attempt; task: Task; team: Team }, message: string): Published {
    if (!context.task.waitReason || context.task.waitReason.message !== message) context.task.waitReason = reason('delivery_unknown', message, [context.attempt.id]);
    context.task.updatedAt = this.services.clock.now();
    if (!context.attempt.error) context.attempt.error = 'early_event_buffer_overflow';
    return { teamId: context.team.id, cursor: this.appendEvent(state, context.team, context.task.id, context.attempt.memberId, 'attempt.event_buffer_overflow', message) };
  }

  private applyThreadEvent(state: PluginState, event: TurnEvent, proofs: PrivateProofTransaction): Published | null {
    const attempt = this.findMatchingAttempt(state, event);
    if (!attempt) return this.applyMessageEvent(state, event);
    const context = this.attemptEventContext(state, attempt);
    if (!context) return null;
    if (event.type === 'started' && !this.canStartAttempt(context)) return null;
    return this.applyAttemptEvent(state, context, event, proofs);
  }

  private findMatchingAttempt(state: PluginState, event: TurnEvent): Attempt | null {
    const matches = state.attempts.filter((item) => isActiveAttempt(item) && this.attemptMatchesHostEvent(state, item, event));
    if (event.type === 'ended') return matches[0] ?? null;
    return matches.length === 1 && event.turnId && event.requestSequence !== undefined ? matches[0]! : null;
  }

  private canStartAttempt(context: AttemptEventContext): boolean {
    const { attempt, task } = context;
    return attempt.status === 'queued' && attempt.result === null &&
      (task.status === 'dispatching' || task.status === 'blocked') && this.attemptOwnsCurrentSession(context);
  }

  private attemptMatchesHostEvent(state: PluginState, attempt: Attempt, event: TurnEvent): boolean {
    if (attempt.threadId !== event.threadId) return false;
    const rows = state.outbox.filter((item) => item.attemptId === attempt.id);
    const outbox = rows[0];
    if (!outbox || outbox.threadId !== event.threadId) return false;
    if (event.type === 'started' && (rows.length !== 1 || outbox.status !== 'delivered')) return false;
    return requestSequenceEventMatches(outbox, event, false, attempt);
  }

  private findMatchingMessage(state: PluginState, event: TurnEvent): MessageEventContext | null {
    const outbox = state.outbox.find((item) => this.messageOutboxMatches(item, event));
    if (!outbox?.taskId) return null;
    return this.messageEventContext(state, outbox);
  }

  private messageOutboxMatches(outbox: Outbox, event: TurnEvent): boolean {
    return this.isLegacyMessageOutbox(outbox) && outbox.threadId === event.threadId &&
      this.messageOutboxCanMatchEvent(outbox, event);
  }

  private isLegacyMessageOutbox(outbox: Outbox): boolean {
    return outbox.kind === 'message' && Boolean(outbox.taskId) && !outbox.attemptId;
  }

  private messageOutboxCanMatchEvent(outbox: Outbox, event: TurnEvent): boolean {
    return ['sending', 'delivered', 'delivery_unknown'].includes(outbox.status) && requestSequenceEventMatches(outbox, event, false);
  }

  private messageEventContext(state: PluginState, outbox: Outbox): MessageEventContext | null {
    const task = outbox.taskId ? state.tasks.find((item) => item.id === outbox.taskId) : null;
    if (!task) return null;
    const team = state.teams.find((item) => item.id === outbox.teamId);
    if (!team) return null;
    return { outbox, task, team };
  }


  private applyMessageEvent(state: PluginState, event: TurnEvent): Published | null {
    const context = this.findMatchingMessage(state, event);
    if (!context) return null;
    bindEventIdentityToOutbox(context.outbox, event);
    if (event.type === 'started') return this.startTaskTurn(state, context, context.outbox.recipientId, 'message');
    return this.endMessageEvent(state, context, event);
  }

  private startTaskTurn(state: PluginState, { task, team }: { task: Task; team: Team }, memberId: string, kind: 'attempt' | 'message'): Published {
    task.status = 'running';
    task.updatedAt = this.services.clock.now();
    const summary = kind === 'attempt' ? 'The correlated BB turn started.' : 'The correlated member-message turn started.';
    return { teamId: team.id, cursor: this.appendEvent(state, team, task.id, memberId, kind + '.started', summary) };
  }

  private endMessageEvent(state: PluginState, context: MessageEventContext, event: EndEvent): Published {
    context.task.status = memberMessageStatus(event.outcome);
    context.task.result = memberMessageResult(event);
    context.task.updatedAt = this.services.clock.now();
    return { teamId: context.team.id, cursor: this.appendEvent(state, context.team, context.task.id, context.outbox.recipientId, 'message.ended', 'The correlated member-message turn ended with outcome ' + event.outcome + '.') };
  }

  private attemptEventContext(state: PluginState, attempt: Attempt): AttemptEventContext | null {
    const team = state.teams.find((item) => item.id === attempt.teamId);
    const task = state.tasks.find((item) => item.id === attempt.taskId && item.teamId === attempt.teamId);
    const member = state.members.find((item) => item.id === attempt.memberId && item.teamId === attempt.teamId);
    if (!team || !task || !member) return null;
    return { attempt, task, team, member };
  }

  private applyAttemptEvent(state: PluginState, context: AttemptEventContext, event: TurnEvent, proofs: PrivateProofTransaction): Published {
    if (event.type === 'ended') recordNativeSettlement(state, proofs, context.attempt, event);
    context.attempt.requestId = event.requestId;
    context.attempt.turnId = event.turnId ?? context.attempt.turnId;
    const outbox = state.outbox.find((item) => item.attemptId === context.attempt.id);
    if (outbox) { bindEventIdentityToOutbox(outbox, event); outbox.leaseToken = null; }
    if (event.type === 'started') return this.startAttemptEvent(state, context);
    return this.endAttemptEvent(state, context, event, proofs);
  }

  private startAttemptEvent(state: PluginState, context: AttemptEventContext): Published {
    context.attempt.status = 'running';
    context.task.waitReason = null;
    return this.startTaskTurn(state, context, context.member.id, 'attempt');
  }

  private endAttemptEvent(state: PluginState, context: AttemptEventContext, event: EndEvent, proofs: PrivateProofTransaction): Published {
    const { attempt, task, team, member } = context;
    const cancellationRequested = task.status === 'cancelled';
    const result = this.prepareEndedAttempt(state, context, cancellationRequested, proofs);
    const projection = task.currentAttemptId === attempt.id ? task.result : null;
    if (acceptedProjectionConflicts(proofs, attempt, projection)) {
      this.holdAcceptedIntegrity(context);
      this.releaseAttemptResources(state, attempt, team, member);
      return this.appendAttemptEndEvent(state, context, event, cancellationRequested);
    }
    const retryEligible = !cancellationRequested && automaticRetryEligible(task, attempt, team, event, result);
    if (attempt.result !== null) {
      attempt.status = attempt.result.outcome === 'succeeded' ? 'succeeded' : 'failed';
      // Retry clears the task result; cancellation supersedes it. Neither permits report replay.
      if (!cancellationRequested) this.restoreEndedTaskProjection(task, attempt, attempt.result, proofs);
    } else {
      this.finishEndedAttempt(context, event, result, cancellationRequested);
      this.clearEndedTaskRetryIntent(task, cancellationRequested);
    }
    this.releaseAttemptResources(state, attempt, team, member);
    this.applyAutomaticRetryAfterEnd(state, task, team, retryEligible);
    task.updatedAt = this.services.clock.now();
    return this.appendAttemptEndEvent(state, context, event, cancellationRequested);
  }

  private restoreEndedTaskProjection(task: Task, attempt: Attempt, result: NonNullable<Attempt['result']>, proofs: PrivateProofTransaction): void {
    if (task.currentAttemptId !== attempt.id) return;
    if (task.result === null) {
      if (task.nextAttemptOrigin !== undefined) return;
      if (AcceptedReportEvidence.read(proofs, attempt).kind !== 'verified') return;
    }
    this.applyTaskResult(task, attempt, result);
    this.clearEndedTaskRetryIntent(task, false);
  }

  private holdAcceptedIntegrity(context: AttemptEventContext): void {
    const { attempt, task } = context;
    attempt.status = 'failed';
    attempt.error = 'accepted_report_integrity';
    if (task.currentAttemptId !== attempt.id || task.status === 'cancelled') return;
    task.status = 'blocked';
    task.waitReason = reason('delivery_unknown', 'Result projections conflict with the immutable authenticated report; no projection was promoted.', [attempt.id]);
  }

  private prepareEndedAttempt(state: PluginState, context: AttemptEventContext, cancelled: boolean, proofs: PrivateProofTransaction): Attempt['result'] {
    const { attempt, task } = context;
    attempt.turnEnded = true; attempt.finishedAt ??= this.services.clock.now(); attempt.leaseToken = null;
    if (!cancelled) attempt.error = null;
    const outbox = state.outbox.find((item) => item.attemptId === attempt.id);
    if (outbox) { outbox.status = 'delivered'; outbox.error = null; outbox.leaseToken = null; }
    if (attempt.result) return attempt.result;
    const accepted = AcceptedReportEvidence.read(proofs, attempt);
    if (accepted.kind === 'verified') { attempt.result = accepted.evidence.payload(); return attempt.result; }
    if (cancelled) return null;
    return task.currentAttemptId === attempt.id && task.status !== 'waiting_decision' ? task.result : null;
  }

  private finishEndedAttempt(context: AttemptEventContext, event: EndEvent, result: Attempt['result'], cancelled: boolean): void {
    if (cancelled) { context.attempt.status = 'cancelled'; return; }
    if (context.task.kind === 'message') this.finishMessageAttempt(context.task, context.attempt, event);
    else this.finishWorkAttempt(context.task, context.attempt, event, result);
  }

  private clearEndedTaskRetryIntent(task: Task, cancelled: boolean): void {
    delete task.nextAttemptOrigin;
    if (!cancelled) task.waitReason = null;
  }

  private applyAutomaticRetryAfterEnd(state: PluginState, task: Task, team: Team, eligible: boolean): void {
    if (!eligible) return;
    if (automaticAttemptsUsed(state, task.id) < team.limits.automaticAttempts) {
      task.nextAttemptOrigin = 'automatic';
      return;
    }
    task.waitReason = reason('team_limit', 'Automatic attempt budget exhausted; an explicit manual retry is required.', [task.id]);
  }

  private appendAttemptEndEvent(state: PluginState, context: AttemptEventContext, event: EndEvent, cancelled: boolean): Published {
    const { attempt, task, team, member } = context;
    let cursor = this.appendEvent(state, team, task.id, member.id, 'attempt.ended', 'The exact correlated BB turn ended with outcome ' + event.outcome + '.');
    const endedEvent = state.events[state.events.length - 1];
    if (this.shouldQueueAttemptFailureNotification(context, cancelled)) {
      const text = this.attemptFailureNotificationText(task, attempt);
      if (this.ensureNotificationOutbox(state, team, endedEvent, text, attempt.id)) cursor = this.appendEvent(state, team, task.id, member.id, 'notification.queued', text);
    }
    return { teamId: team.id, cursor };
  }

  private shouldQueueAttemptFailureNotification(context: AttemptEventContext, cancelled: boolean): boolean {
    return !cancelled && context.attempt.status === 'failed' && context.attempt.result === null && context.task.result?.outcome === 'failed';
  }

  private attemptFailureNotificationText(task: Task, attempt: Attempt): string {
    return 'Task ' + task.name + ' failed: ' + (task.result?.summary || attempt.error || 'No typed worker result was recorded.');
  }

  private finishMessageAttempt(task: Task, attempt: Attempt, event: EndEvent): void {
    const status = memberMessageStatus(event.outcome);
    attempt.status = status;
    attempt.error = status === 'succeeded' ? null : event.error ?? status;
    task.status = status;
    task.result = memberMessageResult(event);
  }

  private finishWorkAttempt(task: Task, attempt: Attempt, event: EndEvent, result: Attempt['result']): void {
    if (event.outcome === 'completed') { this.completeWorkAttempt(task, attempt, result); return; }
    this.failWorkAttempt(task, attempt, event, result);
  }

  private completeWorkAttempt(task: Task, attempt: Attempt, result: Attempt['result']): void {
    if (result) { this.applyTaskResult(task, attempt, result); return; }
    if (task.status === 'waiting_decision') { attempt.status = 'succeeded'; return; }
    attempt.status = 'failed'; attempt.error = 'missing_result'; task.status = 'failed';
    task.result = { outcome: 'failed', summary: 'missing_result: no typed report was recorded before the correlated BB turn ended.', evidence: [], checks: [] };
  }

  private failWorkAttempt(task: Task, attempt: Attempt, event: EndEvent, result: Attempt['result']): void {
    attempt.status = event.outcome === 'cancelled' ? 'cancelled' : 'failed';
    attempt.error = event.error ?? event.outcome;
    task.status = event.outcome === 'cancelled' ? 'cancelled' : 'failed';
    if (!result) task.result = { outcome: 'failed', summary: event.error ?? 'BB worker turn failed.', evidence: [], checks: [] };
  }


  private releaseAttemptResources(state: PluginState, attempt: Attempt, team: Team, member: Member): void {
    const lockIndex = state.locks.findIndex((lock) => lock.attemptId === attempt.id);
    if (lockIndex >= 0) state.locks.splice(lockIndex, 1);
    this.releaseIdleResources(state, attempt, team, member);
  }

  private applyTaskResult(task: Task, attempt: Attempt, result: Attempt['result']): void {
    if (!result) return;
    attempt.result = structuredClone(result);
    if (result.outcome === 'succeeded') { attempt.status = 'succeeded'; task.status = 'succeeded'; task.result = structuredClone(result); task.waitReason = null; }
    else if (result.outcome === 'blocked') { attempt.status = 'failed'; task.status = task.status === 'waiting_decision' ? 'waiting_decision' : 'blocked'; task.result = structuredClone(result); }
    else { attempt.status = 'failed'; task.status = 'failed'; task.result = structuredClone(result); }
  }

  private handleMissing(event: Extract<HostEvent, { type: 'missing' }>): void {
    const published = this.services.repository.transaction((state) => {
      const member = state.members.find((item) => item.threadId === event.threadId);
      if (!member) return null;
      member.status = 'missing';
      const team = state.teams.find((item) => item.id === member.teamId);
      if (!team) return null;
      for (const task of state.tasks.filter(item => item.memberId === member.id &&
        (isCandidate(item) || (item.status === 'dispatching' && item.waitReason?.code === 'awaiting_start')))) {
        task.status = 'blocked'; task.waitReason = reason('thread_missing', 'Member thread is missing or archived; replace the session explicitly.', [member.id, event.threadId]);
      }
      return { teamId: team.id, cursor: this.appendEvent(state, team, member.id, member.id, 'member.thread_missing', 'Member thread is missing; active resources remain reserved until reconciled.') };
    });
    this.publish(published);
  }

  private async recoverActiveTurns(): Promise<void> {
    const attemptIds = this.services.repository.read().attempts.filter(isActiveAttempt).map((item) => item.id);
    for (const id of attemptIds) await this.recoverAttemptEnd(id);
    const messageIds = this.services.repository.read().outbox.filter((item) => item.kind === 'message' && item.taskId && !item.attemptId && item.threadId && ['delivered', 'delivery_unknown'].includes(item.status)).map((item) => item.id);
    for (const id of messageIds) await this.recoverMessageEnd(id);
  }

  private async reconcileEndedOutbox(outbox: Outbox): Promise<EndedReconciliation | null> {
    let outcome: Reconciliation;
    try { outcome = await this.host.reconcile(outbox); } catch { return null; }
    return outcome.status === 'delivered' && outcome.ended ? outcome : null;
  }

  private async recoverAttemptEnd(attemptId: string): Promise<void> {
    const context = this.recoverableAttemptEndContext(attemptId);
    if (!context) return;
    const outcome = await this.reconcileEndedOutbox(context.outbox);
    if (!outcome || this.disposed || !this.reconciliationStillCurrent(context)) return;
    if (!this.applyReceipt(context.outbox.id, outcome.receipt, { status: context.outbox.status, leaseToken: context.outbox.leaseToken, snapshot: context.outbox })) return;
    this.markAttemptEndUnknownIfUnresolved(attemptId);
  }

  private recoverableAttemptEndContext(attemptId: string): ReconciliationContext | null {
    const attempt = this.services.repository.read().attempts.find((item) => item.id === attemptId);
    if (!attempt) return null;
    const context = this.reconciliationContext(attempt.taskId);
    return context && context.attempt.id === attempt.id && this.outboxCanReconcileTerminal(context.outbox) ? context : null;
  }

  private outboxCanReconcileTerminal(outbox: Outbox): boolean {
    return outbox.status === 'delivered' || outbox.status === 'delivery_unknown';
  }

  private markAttemptEndUnknownIfUnresolved(attemptId: string): void {
    const attempt = this.services.repository.read().attempts.find((item) => item.id === attemptId);
    if (attempt && !attempt.turnEnded) this.publish(this.markTerminalOutcomeUnknown(attemptId));
  }

  private markTerminalOutcomeUnknown(attemptId: string): Published | null {
    return this.services.repository.transaction((state) => {
      const context = this.terminalUnknownAttemptContext(state, attemptId);
      if (!context || this.terminalUnknownEventExists(state, context.attempt.id)) return null;
      return this.recordTerminalOutcomeUnknown(state, context);
    });
  }

  private terminalUnknownAttemptContext(state: PluginState, attemptId: string): { attempt: Attempt; task: Task; team: Team } | null {
    return this.activeAttemptTaskTeamContext(state, attemptId);
  }

  private terminalUnknownEventExists(state: PluginState, attemptId: string): boolean {
    return state.events.some((event) => event.type === 'attempt.terminal_outcome_unknown' && event.summary.includes(attemptId));
  }

  private recordTerminalOutcomeUnknown(state: PluginState, context: { attempt: Attempt; task: Task; team: Team }): Published {
    const { attempt, task, team } = context;
    const summary = 'BB reported this request ended, but no exact terminal outcome row for thread/request/turn was admitted; locks remain held until reconciliation.';
    if (task.status !== 'cancelled' && !TERMINAL_TASK_STATUSES.has(task.status)) task.status = 'blocked';
    task.waitReason = task.status === 'cancelled' ? task.waitReason : reason('delivery_unknown', summary, [attempt.id]);
    attempt.error ??= 'terminal_outcome_unknown';
    task.updatedAt = this.services.clock.now();
    return { teamId: team.id, cursor: this.appendEvent(state, team, task.id, attempt.memberId, 'attempt.terminal_outcome_unknown', attempt.id + ': ' + summary) };
  }

  private async recoverMessageEnd(outboxId: string): Promise<void> {
    const context = this.legacyMessageEndContext(outboxId);
    if (!context) return;
    const outcome = await this.reconcileEndedOutbox(context.outbox);
    if (!outcome || this.disposed || !this.legacyMessageEndStillCurrent(context)) return;
    if (!this.applyMessageReceipt(context.outbox.id, outcome.receipt, context.outbox)) return;
    this.markMessageEndUnknownIfUnresolved(context.outbox);
  }

  private legacyMessageEndContext(outboxId: string): { outbox: Outbox; task: Task } | null {
    const state = this.services.repository.read();
    const outbox = state.outbox.find((item) => item.id === outboxId);
    const task = outbox?.taskId ? state.tasks.find((item) => item.id === outbox.taskId) : null;
    return outbox && task && this.messageTaskCanEndAfterRecovery(task) ? { outbox, task } : null;
  }

  private messageTaskCanEndAfterRecovery(task: Task): boolean {
    return task.status === 'running' || task.status === 'blocked';
  }

  private legacyMessageEndStillCurrent(context: { outbox: Outbox; task: Task }): boolean {
    const state = this.services.repository.read();
    const row = state.outbox.find((item) => item.id === context.outbox.id);
    const task = state.tasks.find((item) => item.id === context.task.id);
    return Boolean(row && row.status === context.outbox.status && row.leaseToken === context.outbox.leaseToken &&
      task && !TERMINAL_TASK_STATUSES.has(task.status));
  }

  private markMessageEndUnknownIfUnresolved(outbox: Outbox): void {
    const task = this.services.repository.read().tasks.find((item) => item.id === outbox.taskId);
    if (task && !TERMINAL_TASK_STATUSES.has(task.status)) this.publish(this.markMessageTerminalOutcomeUnknown(outbox.id));
  }

  private markMessageTerminalOutcomeUnknown(outboxId: string): Published | null {
    return this.services.repository.transaction((state) => {
      const outbox = state.outbox.find((item) => item.id === outboxId);
      const task = outbox?.taskId ? state.tasks.find((item) => item.id === outbox.taskId) : null;
      const team = outbox ? state.teams.find((item) => item.id === outbox.teamId) : null;
      if (!outbox || !task || !team || TERMINAL_TASK_STATUSES.has(task.status)) return null;
      const message = 'BB reported this message request ended, but no exact terminal outcome row was admitted; reconcile its exact thread/request/turn.';
      task.status = 'blocked'; task.waitReason = reason('delivery_unknown', message, [outbox.id]); task.updatedAt = this.services.clock.now();
      return { teamId: team.id, cursor: this.appendEvent(state, team, task.id, outbox.recipientId, 'message.terminal_outcome_unknown', message) };
    });
  }

  private async recover(): Promise<void> {
    await this.recoverSendingOutboxes();
    const state = this.services.repository.read();
    for (const member of state.members.filter((item) => item.threadId && item.status !== 'retired')) {
      let info: ThreadInfo;
      try { info = await this.host.inspectThread(member.threadId!); } catch { continue; }
      if (info.status === 'missing' || info.status === 'archived') this.handleMissing({ type: 'missing', threadId: member.threadId! });
    }
  }

  private async start(): Promise<void> {
    if (this.disposed) return;
    if (this.startPromise) return this.startPromise;
    this.startPromise = (async () => {
      await this.recover();
      if (this.disposed) return;
      this.restoreQueuedTaskProjections();
      this.unsubscribe = this.host.subscribe((event) => this.onEvent(event));
      await this.recoverActiveTurns();
      if (this.disposed) return;
      this.interval = setInterval(() => { void this.tick().catch((error) => this.reportError(error)); }, this.intervalMs);
      await this.tick();
    })().catch((error) => { this.startPromise = null; throw error; });
    return this.startPromise;
  }

  private tick(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.ticking) return this.ticking;
    this.ticking = this.runTick().catch((error) => { this.reportError(error); }).finally(() => { this.ticking = null; });
    return this.ticking;
  }

  private currentTaskAttemptContext(taskId: string): CurrentTaskAttemptContext | null {
    const context = this.currentTaskContext(taskId);
    if (!context) return null;
    const attempt = context.task.currentAttemptId
      ? context.state.attempts.find((item) => item.id === context.task.currentAttemptId) ?? null
      : null;
    return { ...context, attempt };
  }

  private reconciliationContext(taskId: string): ReconciliationContext | null {
    const current = this.currentTaskAttemptContext(taskId);
    return current ? this.reconciliationContextForCurrentTask(current) : null;
  }

  private reconciliationContextForCurrentTask(current: CurrentTaskAttemptContext): ReconciliationContext | null {
    const { state, task, attempt } = current;
    if (!attempt || !isActiveAttempt(attempt) || attempt.turnEnded) return null;
    const outbox = state.outbox.find((item) => item.attemptId === attempt.id);
    return outbox ? { task, attempt, outbox } : null;
  }

  private async reconcile(taskId: string, resolution?: CommandInputs['task.reconcile']): Promise<unknown> {
    const target = this.reconciliationTarget(taskId);
    if ('status' in target) return target;
    const outcome = await this.host.reconcile(target.outbox);
    return this.resolveCurrentReconciliation(target, resolution, outcome);
  }

  private reconciliationTarget(taskId: string): ReconciliationContext | { status: 'not_found' | 'settled' } {
    const current = this.currentTaskAttemptContext(taskId);
    if (!current) return { status: 'not_found' };
    if (current.attempt && (!isActiveAttempt(current.attempt) || current.attempt.turnEnded)) return { status: 'settled' };
    const context = this.reconciliationContext(taskId);
    return context ?? { status: current.attempt ? 'not_found' : 'settled' };
  }

  private async resolveCurrentReconciliation(context: ReconciliationContext, resolution: CommandInputs['task.reconcile'] | undefined, outcome: Reconciliation): Promise<unknown> {
    if (this.disposed) return { status: 'disposed' };
    if (!this.reconciliationStillCurrent(context)) return this.staleReconciliationResult(context, resolution);
    return this.dispatchReconciliationOutcome(context, resolution, outcome);
  }

  private staleReconciliationResult(context: ReconciliationContext, resolution: CommandInputs['task.reconcile'] | undefined): unknown {
    const latest = this.services.repository.read().attempts.find((item) => item.id === context.attempt.id);
    if (latest?.turnEnded) return resolution?.resolution === 'confirm_ended' ? { status: 'confirmed_ended' } : { status: 'settled' };
    return { status: 'stale' };
  }

  private async dispatchReconciliationOutcome(context: ReconciliationContext, resolution: CommandInputs['task.reconcile'] | undefined, outcome: Reconciliation): Promise<unknown> {
    if (resolution?.resolution === 'confirm_ended' && resolution.confirmed) return this.confirmEnded(context, outcome);
    if (outcome.status === 'delivered') return this.applyDeliveredReconciliation(context, outcome);
    if (outcome.status === 'absent' && this.canConfirmAbsence(context, resolution, outcome.proof)) return this.retryConfirmedAbsent(context, outcome.proof);
    return outcome;
  }

  private applyDeliveredReconciliation(context: ReconciliationContext, outcome: Extract<Reconciliation, { status: 'delivered' }>): unknown {
    return this.applyReceipt(context.outbox.id, outcome.receipt, { status: context.outbox.status, leaseToken: context.outbox.leaseToken, snapshot: context.outbox })
      ? outcome : { status: 'stale' };
  }

  private reconciliationStillCurrent(context: ReconciliationContext): boolean {
    const state = this.services.repository.read();
    const task = state.tasks.find((item) => item.id === context.task.id);
    const attempt = state.attempts.find((item) => item.id === context.attempt.id);
    const outbox = state.outbox.find((item) => item.id === context.outbox.id);
    return Boolean(task && attempt && outbox && task.currentAttemptId === attempt.id && isActiveAttempt(attempt) && !attempt.turnEnded &&
      outbox.status === context.outbox.status && outbox.leaseToken === context.outbox.leaseToken);
  }

  private confirmEnded(context: ReconciliationContext, outcome: Reconciliation): unknown {
    if (outcome.status !== 'delivered' || !outcome.ended) return outcome;
    if (!this.applyReceipt(context.outbox.id, outcome.receipt, { status: context.outbox.status, leaseToken: context.outbox.leaseToken, snapshot: context.outbox })) return { status: 'stale' };
    const attempt = this.services.repository.read().attempts.find((item) => item.id === context.attempt.id);
    if (attempt?.turnEnded) return { status: 'confirmed_ended' };
    this.publish(this.markTerminalOutcomeUnknown(context.attempt.id));
    return { status: 'terminal_outcome_unknown' };
  }

  private canConfirmAbsence(context: ReconciliationContext, resolution: CommandInputs['task.reconcile'] | undefined, proof: HostNoTurnSettlementProof): boolean {
    return resolution?.resolution === 'confirm_absent' && Boolean(resolution.confirmed) && context.outbox.status === 'delivery_unknown' &&
      this.hostNoTurnProofMatches(context.outbox, proof);
  }

  private async retryConfirmedAbsent(context: ReconciliationContext, proof: HostNoTurnSettlementProof): Promise<{ status: 'confirmed_absent' | 'stale' }> {
    const reset = this.services.repository.transaction((state, proofs) => this.resetConfirmedAbsentOperation(state, proofs, context, proof));
    if (!reset) return { status: 'stale' };
    await this.redispatchConfirmedAbsentOutbox(context);
    return { status: 'confirmed_absent' };
  }

  private resetConfirmedAbsentOperation(state: PluginState, proofs: PrivateProofTransaction, context: ReconciliationContext, proof: HostNoTurnSettlementProof): boolean {
    const entities = this.confirmedAbsenceEntities(state, context);
    if (!entities || !this.hostNoTurnProofMatches(entities.row, proof) || !this.confirmedAbsenceCanReset(state, context, entities)) return false;
    if (entities.row.kind === 'assignment') {
      const member = state.members.find(item => item.id === entities.attempt.memberId && item.teamId === entities.team.id);
      if (!member || !recordHostRearmOrigin(proofs, entities.team, member, entities.attempt, entities.row, proof)) return false;
    }
    this.resetConfirmedAbsentState(entities);
    return true;
  }

  private confirmedAbsenceEntities(state: PluginState, context: ReconciliationContext): { row: Outbox; attempt: Attempt; task: Task; team: Team } | null {
    const row = state.outbox.find((item) => item.id === context.outbox.id);
    const attempt = state.attempts.find((item) => item.id === context.attempt.id);
    const task = state.tasks.find((item) => item.id === context.task.id);
    const team = task ? state.teams.find((item) => item.id === task.teamId) : null;
    return row && attempt && task && team ? { row, attempt, task, team } : null;
  }

  private confirmedAbsenceCanReset(state: PluginState, context: ReconciliationContext, entities: { row: Outbox; attempt: Attempt; task: Task; team: Team }): boolean {
    const { row, attempt, task } = entities;
    return this.recoverySnapshotCurrent(state, context.outbox) && row.status === context.outbox.status && row.leaseToken === context.outbox.leaseToken &&
      task.currentAttemptId === attempt.id && isActiveAttempt(attempt) && !attempt.turnEnded &&
      !this.hasExecutionEvidence(attempt, task) && task.status !== 'cancelled' && !TERMINAL_TASK_STATUSES.has(task.status);
  }

  private resetConfirmedAbsentState(entities: { row: Outbox; attempt: Attempt; task: Task; team: Team }): void {
    const { row, attempt, task, team } = entities;
    row.status = 'pending'; row.error = null; row.leaseToken = null; row.queueId = null; row.requestId = null; delete row.deliveryProof;
    attempt.status = 'reserved'; attempt.error = null; attempt.leaseToken = null; attempt.queueId = null; attempt.requestId = null; attempt.turnId = null; delete attempt.noTurnSettlement;
    task.status = 'dispatching';
    task.waitReason = team.status === 'active' ? null : reason('paused', 'Team is not active; the proven-absent operation remains pending until resume.', [team.id]);
  }

  private async redispatchConfirmedAbsentOutbox(context: ReconciliationContext): Promise<void> {
    const team = this.services.repository.read().teams.find((item) => item.id === context.task.teamId);
    if (team?.status !== 'active') return;
    if (context.outbox.kind === 'message') await this.processPendingMessage(context.outbox.id);
    else await this.processPendingAssignment(context.outbox.id);
  }

  private dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.interval !== null) clearInterval(this.interval);
    this.interval = null;
    this.unsubscribe?.(); this.unsubscribe = null;
  }

  private reportError(error: unknown): void { this.options.onError?.(error); }
}

export function createRuntime(services: Services, host: HostPort, options: RuntimeOptions = {}): Runtime {
  return new RuntimeDispatcher(services, host, options).api();
}
