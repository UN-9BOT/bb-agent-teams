import { z } from 'zod';
import { NativeAssociation } from './native-association.js';
import { reviewChainTaskContext, type ReviewChainTaskContext } from './review-chain-context.js';
import type { Actor, Artifact, Attempt, Member, Outbox, PluginState, ReviewGate, ReviewRound, Task } from '../contracts/model.js';
import type { PrivateProofReader, PrivateProofTransaction } from '../contracts/private-proofs.js';
import { AcceptedReportEvidence, assignmentFrameDigest, canonicalJson } from './accepted-report.js';

/** Actual current task/attempt/member frame. This alone is neither a report nor permission to consume output. */
export class CurrentAssignment {
  private constructor(private readonly value: { task: Task; attempt: Attempt; member: Member; outbox: Outbox }) {}
  get task(): Task { return this.value.task; }
  get attempt(): Attempt { return this.value.attempt; }
  get member(): Member { return this.value.member; }
  get outbox(): Outbox { return this.value.outbox; }
  nativeBinding(): { threadId: string; sessionGeneration: number } | null {
    const threadId = this.attempt.threadId;
    return threadId !== null && sourceBindingMatches(this.member, this.attempt)
      ? { threadId, sessionGeneration: this.attempt.snapshot.member.sessionHistory.length } : null;
  }
  static current(state: PluginState, teamId: string, taskId: string): CurrentAssignment | null {
    const tasks = state.tasks.filter(task => task.id === taskId && task.teamId === teamId);
    if (tasks.length !== 1) return null;
    const task = tasks[0]!;
    const attempt = uniqueCurrentAttempt(state, task);
    if (!attempt || !assignmentIdentityMatches(task, attempt)) return null;
    const outbox = associatedAssignment(state, task, attempt);
    if (!outbox) return null;
    const members = state.members.filter(member => member.id === task.memberId && member.teamId === teamId);
    return members.length === 1 ? new CurrentAssignment({ task, attempt, member: members[0]!, outbox }) : null;
  }
}

/** An accepted report's own current assignment frame, not permission to consume its output. */
export class AcceptedTaskReport {
  private constructor(readonly assignment: CurrentAssignment, readonly report: AcceptedReportEvidence) {}
  get task(): Task { return this.assignment.task; }
  get attempt(): Attempt { return this.assignment.attempt; }
  get member(): Member { return this.assignment.member; }
  static current(state: PluginState, proofs: PrivateProofReader, teamId: string, taskId: string): AcceptedTaskReport | null {
    const current = CurrentAssignment.current(state, teamId, taskId);
    if (!current) return null;
    const { task, attempt } = current;
    const accepted = AcceptedReportEvidence.read(proofs, attempt);
    if (accepted.kind !== 'verified' || !presentProjectionsMatch(task, attempt, accepted.evidence)) return null;
    return current.nativeBinding() ? new AcceptedTaskReport(current, accepted.evidence) : null;
  }
}

function uniqueCurrentAttempt(state: PluginState, task: Task): Attempt | null {
  if (!task.currentAttemptId || task.attemptIds.at(-1) !== task.currentAttemptId) return null;
  if (task.attemptIds.filter(id => id === task.currentAttemptId).length !== 1) return null;
  const attempts = state.attempts.filter(attempt => attempt.id === task.currentAttemptId && attempt.taskId === task.id && attempt.teamId === task.teamId);
  return attempts.length === 1 ? attempts[0]! : null;
}

/** Association is required even before ACK; status, receipt and end are deliberately not authority here. */
function associatedAssignment(state: PluginState, task: Task, attempt: Attempt): Outbox | null {
  const rows = state.outbox.filter(row => row.kind === 'assignment' && row.attemptId === attempt.id);
  if (rows.length !== 1) return null;
  const row = rows[0]!;
  if (!assignmentEnvelopeMatches(row, task, attempt)) return null;
  return nativeAssociationMatches(row, attempt) ? row : null;
}

function assignmentEnvelopeMatches(row: Outbox, task: Task, attempt: Attempt): boolean {
  return row.teamId === task.teamId && row.recipientId === attempt.memberId && row.operationKey === attempt.operationKey &&
    (row.taskId == null || row.taskId === task.id) && row.text === attempt.snapshot.text;
}

function nativeAssociationMatches(row: Outbox, attempt: Attempt): boolean {
  return NativeAssociation.inspect(row, attempt).kind !== 'invalid';
}

function assignmentIdentityMatches(task: Task, attempt: Attempt): boolean {
  const snapshot = attempt.snapshot;
  return attempt.memberId === task.memberId && snapshot.member.id === task.memberId && snapshot.member.teamId === task.teamId &&
    snapshot.task.id === task.id && snapshot.task.teamId === task.teamId && snapshot.task.memberId === task.memberId && snapshot.task.kind === task.kind &&
    snapshot.task.writeResource === task.writeResource && canonicalJson(snapshot.task.inputArtifacts) === canonicalJson(task.inputArtifacts);
}

function presentProjectionsMatch(task: Task, attempt: Attempt, report: AcceptedReportEvidence): boolean {
  return (attempt.result === null || report.matches(attempt.result)) && (task.result === null || report.matches(task.result));
}

function sourceBindingMatches(member: Member, attempt: Attempt): boolean {
  const before = attempt.snapshot.member.sessionHistory;
  if (member.sessionHistory.length < before.length) return false;
  if (canonicalJson(member.sessionHistory.slice(0, before.length)) !== canonicalJson(before)) return false;
  const threadId = member.sessionHistory.length === before.length ? member.threadId : member.sessionHistory[before.length]?.threadId;
  return attempt.threadId !== null && threadId === attempt.threadId;
}

const attachmentScope = z.object({
  teamId: z.string(), sourceId: z.string(), attemptId: z.string(), gateId: z.string(), roundId: z.string(),
  frameDigest: z.string(), managerId: z.string().min(1), planVersion: z.number().int().positive(),
}).strict();
const attachmentSchema = z.discriminatedUnion('mode', [
  attachmentScope.extend({ mode: z.literal('post-report'), receiptDigest: z.string() }).strict(),
  attachmentScope.extend({ mode: z.literal('in-flight') }).strict(),
]);

type AssignmentScopeData = { kind: 'ungated' } | { kind: 'in-chain' | 'attached'; gate: ReviewGate; round: ReviewRound };

/** Effective assigned scope comes from the original frame or an actual authorized attachment, never projection alone. */
export class AssignmentScope {
  private constructor(readonly assignment: CurrentAssignment, private readonly value: AssignmentScopeData) {}
  get data(): AssignmentScopeData { return this.value; }
  static current(state: PluginState, proofs: PrivateProofReader, assignment: CurrentAssignment): AssignmentScope | null {
    const { task } = assignment;
    if (task.gateId === null && task.reviewRoundId === null) return this.ungated(assignment);
    const chain = reviewChainTaskContext(state, task);
    if (!chain) return null;
    const data = originalOrAttachedScope(state, proofs, assignment, chain);
    return data ? new AssignmentScope(assignment, data) : null;
  }
  private static ungated(assignment: CurrentAssignment): AssignmentScope | null {
    const original = assignment.attempt.snapshot.task;
    return original.gateId === null && original.reviewRoundId === null ? new AssignmentScope(assignment, { kind: 'ungated' }) : null;
  }
}

type AssignmentChain = ReviewChainTaskContext;


function originalOrAttachedScope(state: PluginState, proofs: PrivateProofReader, assignment: CurrentAssignment, chain: AssignmentChain): AssignmentScopeData | null {
  const original = assignment.attempt.snapshot.task;
  const { gate, round } = chain;
  if (original.gateId === gate.id && original.reviewRoundId === round.id) return { kind: 'in-chain', gate, round };
  if (original.gateId !== null || original.reviewRoundId !== null) return null;
  return attachedAssignmentScope(state, proofs, assignment, chain);
}

function attachedAssignmentScope(state: PluginState, proofs: PrivateProofReader, assignment: CurrentAssignment, { gate, round }: AssignmentChain): AssignmentScopeData | null {
  const data = readSourceAttachment(proofs, round.id);
  if (!data || !attachmentTargetsAssignment(data, assignment, gate, round)) return null;
  if (data.mode === 'post-report') {
    const accepted = AcceptedTaskReport.current(state, proofs, assignment.task.teamId, assignment.task.id);
    if (!accepted || data.receiptDigest !== accepted.report.digest()) return null;
  }
  return { kind: 'attached', gate, round };
}

/** Produced only by the authorized plan mutation; adding a chain is a new fact, not rewritten history. */
export function recordSourceAttachment(state: PluginState, proofs: PrivateProofTransaction, source: Task, gate: ReviewGate, round: ReviewRound, actor: Actor, planVersion: number): void {
  // No old assignment exists for a new plan: its later reservation will capture the new in-chain scope.
  if (!source.currentAttemptId && source.result === null) return;
  const current = CurrentAssignment.current(state, source.teamId, source.id);
  if (!current) throw new Error('Review attachment requires one actual current assignment frame and member');
  const { task, attempt } = current;
  if (attempt.snapshot.task.gateId !== null || attempt.snapshot.task.reviewRoundId !== null) throw new Error('Source was not an ungated assignment');
  const accepted = AcceptedTaskReport.current(state, proofs, task.teamId, task.id);
  const scope = { teamId: task.teamId, sourceId: task.id, attemptId: attempt.id, gateId: gate.id, roundId: round.id,
    frameDigest: assignmentFrameDigest(attempt), managerId: actor.userId, planVersion };
  const data: z.infer<typeof attachmentSchema> = accepted
    ? { ...scope, mode: 'post-report', receiptDigest: accepted.report.digest() }
    : unreportedAttachment(proofs, current, scope);
  proofs.insert({ kind: 'source-attachment', entityId: round.id, generation: 0, version: 1, body: JSON.stringify(data) });
}

function unreportedAttachment(proofs: PrivateProofReader, current: CurrentAssignment, scope: z.infer<typeof attachmentScope>): z.infer<typeof attachmentSchema> {
  const prior = AcceptedReportEvidence.read(proofs, current.attempt);
  if (prior.kind !== 'missing' || current.attempt.result !== null || current.task.result !== null) throw new Error('Unverified prior report cannot become an in-flight association');
  return { ...scope, mode: 'in-flight' };
}

function readSourceAttachment(proofs: PrivateProofReader, roundId: string): z.infer<typeof attachmentSchema> | null {
  const row = proofs.get('source-attachment', roundId);
  if (!row || row.version !== 1) return null;
  try { const parsed = attachmentSchema.safeParse(JSON.parse(row.body)); return parsed.success ? parsed.data : null; }
  catch { return null; }
}

function attachmentTargetsAssignment(data: z.infer<typeof attachmentSchema>, assignment: CurrentAssignment, gate: ReviewGate, producer: ReviewRound): boolean {
  return data.teamId === gate.teamId && data.sourceId === assignment.task.id && data.attemptId === assignment.attempt.id && data.gateId === gate.id && data.roundId === producer.id &&
    data.frameDigest === assignmentFrameDigest(assignment.attempt);
}

function attachmentMatches(proofs: PrivateProofReader, accepted: AcceptedTaskReport, gate: ReviewGate, producer: ReviewRound): boolean {
  const data = readSourceAttachment(proofs, producer.id);
  return data !== null && attachmentTargetsAssignment(data, accepted.assignment, gate, producer) &&
    (data.mode === 'in-flight' || data.receiptDigest === accepted.report.digest());
}

/** Completed pinned source only. Recovery/action grants never construct this type. */
export class VerifiedSource {
  private constructor(readonly accepted: AcceptedTaskReport, readonly producerRound: ReviewRound, readonly artifact: Artifact) {}
  static forRound(state: PluginState, proofs: PrivateProofReader, gate: ReviewGate, round: ReviewRound): VerifiedSource | null {
    const accepted = AcceptedTaskReport.current(state, proofs, gate.teamId, round.implementationTaskId);
    if (!accepted || !successfulSourcePhase(accepted, gate)) return null;
    const payload = accepted.report.payload();
    if (!payload.artifact || canonicalJson(payload.artifact) !== canonicalJson(round.artifact)) return null;
    const producer = producerRoundForSource(state, gate, accepted.task);
    if (!producer || !producerAssignmentScopeMatches(proofs, accepted, gate, producer)) return null;
    return new VerifiedSource(accepted, producer, payload.artifact);
  }
}

function successfulSourcePhase(accepted: AcceptedTaskReport, gate: ReviewGate): boolean {
  const { task, attempt, report } = accepted;
  if (task.status !== 'succeeded' || task.nextAttemptOrigin !== undefined || task.gateId !== gate.id) return false;
  const payload = report.payload();
  return (task.kind === 'implementation' || task.kind === 'repair') && payload.outcome === 'succeeded' && payload.artifact !== undefined &&
    payload.artifact.resource === task.writeResource && attempt.snapshot.member.permissionMode === 'write';
}

function producerRoundForSource(state: PluginState, gate: ReviewGate, source: Task): ReviewRound | null {
  const rounds = state.rounds.filter(round => round.id === source.reviewRoundId && round.teamId === gate.teamId && round.gateId === gate.id && round.implementationTaskId === source.id);
  if (rounds.length !== 1) return null;
  const producer = rounds[0]!;
  if (source.kind === 'implementation') return producer.number === 1 && gate.implementationTaskId === source.id ? producer : null;
  // repairTaskId is the outgoing repair slot and legitimately changes after this source is reviewed.
  // Producer identity is implementationTaskId plus the immutable accepted assignment frame below.
  return source.kind === 'repair' ? producer : null;
}

function producerAssignmentScopeMatches(proofs: PrivateProofReader, accepted: AcceptedTaskReport, gate: ReviewGate, producer: ReviewRound): boolean {
  const snapshot = accepted.attempt.snapshot.task;
  if (snapshot.gateId === gate.id && snapshot.reviewRoundId === producer.id) return true;
  if (snapshot.gateId !== null || snapshot.reviewRoundId !== null || accepted.task.kind !== 'implementation') return false;
  return attachmentMatches(proofs, accepted, gate, producer);
}
