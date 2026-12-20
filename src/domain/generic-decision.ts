import { z } from 'zod';
import { createHash } from 'node:crypto';
import type { Decision, Member, PluginState, Task, Team } from '../contracts/model.js';
import type { PrivateProofReader, PrivateProofTransaction } from '../contracts/private-proofs.js';
import { assignmentFrameDigest, canonicalJson, knownReportAcceptanceMarker } from './accepted-report.js';
import { AcceptedTaskReport, AssignmentScope, CurrentAssignment } from './source-evidence.js';
import { resolveDecisionAnswer } from './decision-answer-policy.js';
import { isExecutionOutstanding } from './attempt-execution.js';
import { NativeSettlement } from './native-settlement.js';
import { VerifiedTaskContext } from './review-chain-policy.js';

const requestSchema = z.object({ question: z.string().min(1), reason: z.string(), options: z.array(z.string()),
  requestedBy: z.string().min(1), createdAt: z.number().int().nonnegative(), continuationTarget: z.null() }).strict();
const bindingSchema = z.object({
  request: requestSchema,
  teamId: z.string().min(1), taskId: z.string().min(1), memberId: z.string().min(1), attemptId: z.string().min(1),
  parentReceiptDigest: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
  frameDigest: z.string().regex(/^[a-f0-9]{64}$/), gateId: z.string().nullable(), roundId: z.string().nullable(),
  nativeBinding: z.object({ threadId: z.string().min(1), sessionGeneration: z.number().int().nonnegative(), requestId: z.string().min(1).nullable(), turnId: z.string().min(1).nullable() }).strict(),
}).strict();

/** A new authenticated request intent, not report acceptance or settlement authority. */
export function recordGenericDecisionBinding(state: PluginState, proofs: PrivateProofTransaction, decision: Decision): void {
  const request = actualQuestionAssignment(state, decision);
  if (!request) return;
  const { assignment, native } = request;
  const { task, attempt, member } = assignment;
  const phase = parentReportPhase(state, proofs, assignment);
  if (phase.kind === 'unresolved') return;
  const body = { request: canonicalRequest(decision), teamId: task.teamId, taskId: task.id, memberId: member.id, attemptId: attempt.id,
    frameDigest: assignmentFrameDigest(attempt), gateId: task.gateId, roundId: task.reviewRoundId,
    nativeBinding: { ...native, requestId: attempt.requestId, turnId: attempt.turnId }, parentReceiptDigest: phase.kind === 'reported' ? phase.report.report.digest() : null };
  proofs.insert({ kind: 'generic-decision-request', entityId: decision.id, generation: 0, version: 2, body: JSON.stringify(body) });
}

function actualQuestionAssignment(state: PluginState, decision: Decision) {
  if (!decision.taskId || !decision.memberId) return null;
  const assignment = CurrentAssignment.current(state, decision.teamId, decision.taskId);
  if (!assignment || assignment.member.id !== decision.memberId) return null;
  const native = assignment.nativeBinding();
  return native ? { assignment, native } : null;
}

type BindingRead = { kind: 'absent' } | { kind: 'invalid' } | { kind: 'valid'; binding: RequestBinding };
function requestBinding(proofs: PrivateProofReader, decision: Decision): BindingRead {
  const row = proofs.get('generic-decision-request', decision.id);
  if (!row) return { kind: 'absent' };
  if (row.version !== 2) return { kind: 'invalid' };
  try {
    const parsed = bindingSchema.safeParse(JSON.parse(row.body));
    return parsed.success ? { kind: 'valid', binding: parsed.data } : { kind: 'invalid' };
  } catch { return { kind: 'invalid' }; }
}

function canonicalRequest(decision: Decision) {
  return { question: decision.question, reason: decision.reason, options: decision.options, requestedBy: decision.requestedBy,
    createdAt: decision.createdAt, continuationTarget: decision.continuationTarget ?? null };
}

/** Actual immutable NEW question/action basis; absent binding grants no continuation authority. */
export class GenericRequestIntent {
  private constructor(readonly decisionId: string, private readonly value: RequestBinding) {}
  get binding(): RequestBinding { return this.value; }
  digest(): string { return genericRequestDigest(this.decisionId, this.value); }
  static lookup(proofs: PrivateProofReader, decision: Decision): { kind: 'absent' } | { kind: 'invalid' } | { kind: 'valid'; intent: GenericRequestIntent } {
    const read = requestBinding(proofs, decision);
    if (read.kind !== 'valid') return read;
    const binding = read.binding;
    if (binding.teamId !== decision.teamId || binding.taskId !== decision.taskId || binding.memberId !== decision.memberId) return { kind: 'invalid' };
    return canonicalJson(binding.request) === canonicalJson(canonicalRequest(decision))
      ? { kind: 'valid', intent: new GenericRequestIntent(decision.id, binding) } : { kind: 'invalid' };
  }
  static current(proofs: PrivateProofReader, decision: Decision): GenericRequestIntent | null {
    const read = this.lookup(proofs, decision);
    return read.kind === 'valid' ? read.intent : null;
  }
}

function genericRequestDigest(decisionId: string, binding: RequestBinding): string {
  return createHash('sha256').update(canonicalJson({ domain: 'bb-agent-teams/generic-request/v2', decisionId, binding })).digest('hex');
}
const answerSchema = z.object({ phase: z.literal('answered'), decisionId: z.string().min(1), requestDigest: z.string().regex(/^[a-f0-9]{64}$/),
  answer: z.string().min(1), answeredBy: z.string().min(1), answeredAt: z.number().int().nonnegative(), action: z.enum(['continue', 'stop']) }).strict();
type AnswerData = z.infer<typeof answerSchema>;
export type GenericAnswerAcceptance = Pick<AnswerData, 'answer' | 'answeredBy' | 'answeredAt' | 'action'>;
type AnswerRead = { kind: 'absent' } | { kind: 'invalid' } | { kind: 'valid'; accepted: AcceptedGenericAnswer };

/** Immutable actual first authenticated owner action, never an answered projection or display receipt. */
export class AcceptedGenericAnswer {
  private constructor(private readonly value: AnswerData) {}
  get answer(): string { return this.value.answer; }
  get answeredBy(): string { return this.value.answeredBy; }
  get action(): 'continue' | 'stop' { return this.value.action; }
  matches(decision: Decision): boolean {
    return decision.id === this.value.decisionId && decision.status === 'answered' && decision.answer === this.value.answer &&
      decision.answeredBy === this.value.answeredBy && decision.answeredAt === this.value.answeredAt;
  }
  static record(proofs: PrivateProofTransaction, intent: GenericRequestIntent, acceptance: GenericAnswerAcceptance): void {
    const latest = proofs.latest('generic-decision-request', intent.decisionId);
    if (!latest || latest.generation !== 0 || latest.version !== 2) throw new Error('Generic answer requires the original unanswered request phase.');
    const body: AnswerData = { phase: 'answered', decisionId: intent.decisionId, requestDigest: intent.digest(), ...acceptance };
    proofs.insert({ kind: 'generic-decision-request', entityId: intent.decisionId, generation: 1, version: 2, body: JSON.stringify(body) });
  }
  static lookup(proofs: PrivateProofReader, decision: Decision): AnswerRead {
    const latest = proofs.latest('generic-decision-request', decision.id);
    if (!latest) return { kind: 'absent' };
    if (latest.version !== 2) return { kind: 'invalid' };
    const request = requestBinding(proofs, decision);
    if (request.kind !== 'valid') return { kind: 'invalid' };
    if (latest.generation === 0) return { kind: 'absent' };
    if (latest.generation !== 1) return { kind: 'invalid' };
    return this.fromPhase(latest.body, decision.id, request.binding);
  }
  private static fromPhase(body: string, decisionId: string, request: RequestBinding): AnswerRead {
    try {
      const parsed = answerSchema.safeParse(JSON.parse(body));
      if (!parsed.success) return { kind: 'invalid' };
      const value = parsed.data;
      if (value.decisionId !== decisionId || value.requestDigest !== genericRequestDigest(decisionId, request) ||
          value.action !== resolveDecisionAnswer(request.request.options, value.answer).action) return { kind: 'invalid' };
      return { kind: 'valid', accepted: new AcceptedGenericAnswer(value) };
    } catch { return { kind: 'invalid' }; }
  }
}

type GenericParent = { kind: 'unreported-ended'; assignment: CurrentAssignment; settlement: NativeSettlement } | { kind: 'reported-recoverable'; report: AcceptedTaskReport };

type ParentReportPhase = { kind: 'reported'; report: AcceptedTaskReport } | { kind: 'unreported' } | { kind: 'unresolved' };
function parentReportPhase(state: PluginState, proofs: PrivateProofReader, assignment: CurrentAssignment): ParentReportPhase {
  const { task, attempt } = assignment;
  const report = AcceptedTaskReport.current(state, proofs, task.teamId, task.id);
  if (report) return { kind: 'reported', report };
  if (attempt.result !== null || task.result !== null || proofs.get('report-acceptance', attempt.id) !== null || knownReportAcceptanceMarker(state, attempt)) return { kind: 'unresolved' };
  return { kind: 'unreported' };
}

function unreportedEndedParent(state: PluginState, proofs: PrivateProofReader, assignment: CurrentAssignment): GenericParent | null {
  const settlement = NativeSettlement.current(state, proofs, assignment);
  return settlement ? { kind: 'unreported-ended', assignment, settlement } : null;
}

function continuationParent(state: PluginState, proofs: PrivateProofReader, assignment: CurrentAssignment, expectedReceipt: string | null): GenericParent | null {
  if (isExecutionOutstanding(assignment.attempt)) return null;
  const phase = parentReportPhase(state, proofs, assignment);
  if (expectedReceipt !== null) return phase.kind === 'reported' && phase.report.report.digest() === expectedReceipt && phase.report.report.payload().outcome !== 'succeeded' ? { kind: 'reported-recoverable', report: phase.report } : null;
  return phase.kind === 'unreported' ? unreportedEndedParent(state, proofs, assignment) : null;
}

type RequestBinding = z.infer<typeof bindingSchema>;
interface BoundGenericRequest { assignment: CurrentAssignment; scope: AssignmentScope; binding: RequestBinding; }

function questionTarget(state: PluginState, decision: Decision, binding: RequestBinding): CurrentAssignment | null {
  if (binding.teamId !== decision.teamId || binding.taskId !== decision.taskId || binding.memberId !== decision.memberId) return null;
  return CurrentAssignment.current(state, binding.teamId, binding.taskId);
}

function questionAssignment(state: PluginState, decision: Decision, binding: RequestBinding): CurrentAssignment | null {
  const assignment = questionTarget(state, decision, binding);
  if (!assignment) return null;
  const { task, attempt, member } = assignment;
  if (!['waiting_decision', 'blocked', 'failed'].includes(task.status) || task.nextAttemptOrigin !== undefined) return null;
  return attempt.id === binding.attemptId && member.id === binding.memberId && assignmentFrameDigest(attempt) === binding.frameDigest ? assignment : null;
}

function questionNativeBinding(assignment: CurrentAssignment, binding: RequestBinding) {
  const native = assignment.nativeBinding();
  if (!native || native.threadId !== binding.nativeBinding.threadId || native.sessionGeneration !== binding.nativeBinding.sessionGeneration) return null;
  if (binding.nativeBinding.requestId !== null && binding.nativeBinding.requestId !== assignment.attempt.requestId) return null;
  if (binding.nativeBinding.turnId !== null && binding.nativeBinding.turnId !== assignment.attempt.turnId) return null;
  return native;
}

function questionScope(state: PluginState, proofs: PrivateProofReader, assignment: CurrentAssignment, binding: RequestBinding): AssignmentScope | null {
  const scope = AssignmentScope.current(state, proofs, assignment);
  if (!scope || assignment.task.kind === 'message') return null;
  if (assignment.task.gateId === binding.gateId && assignment.task.reviewRoundId === binding.roundId) return scope;
  return binding.gateId === null && binding.roundId === null && scope.data.kind === 'attached' ? scope : null;
}

function boundGenericRequest(state: PluginState, proofs: PrivateProofReader, decision: Decision): BoundGenericRequest | null {
  const intent = GenericRequestIntent.current(proofs, decision);
  if (!intent) return null;
  const binding = intent.binding;
  const assignment = questionAssignment(state, decision, binding);
  if (!assignment || !questionNativeBinding(assignment, binding)) return null;
  const scope = questionScope(state, proofs, assignment, binding);
  return scope ? { assignment, scope, binding } : null;
}

function genericOwner(state: PluginState, answer: AcceptedGenericAnswer, teamId: string): Team | null {
  const teams = state.teams.filter(team => team.id === teamId && team.createdBy === answer.answeredBy);
  return teams.length === 1 ? teams[0]! : null;
}

interface AnsweredGenericRequest { request: BoundGenericRequest; answer: AcceptedGenericAnswer; }
/** One coherent authorized question/action episode, before physical settlement or role eligibility. */
function answeredGenericRequest(state: PluginState, proofs: PrivateProofReader, decision: Decision): AnsweredGenericRequest | null {
  if (!genericContinue(decision)) return null;
  const request = boundGenericRequest(state, proofs, decision);
  if (!request) return null;
  const answer = AcceptedGenericAnswer.lookup(proofs, decision);
  return answer.kind === 'valid' && answer.accepted.matches(decision) && answer.accepted.action === 'continue'
    ? { request, answer: answer.accepted } : null;
}

/** Exact still-current task-bound question after genuine prior settlement. */
export class GenericDecisionContext {
  private constructor(private readonly taskContext: VerifiedTaskContext, readonly decision: Decision, readonly team: Team, readonly member: Member, readonly parent: GenericParent, readonly scope: AssignmentScope, readonly ownerAnswer: AcceptedGenericAnswer) {}
  get task(): Task { return this.taskContext.task; }
  static current(state: PluginState, proofs: PrivateProofReader, decision: Decision): GenericDecisionContext | null {
    const episode = answeredGenericRequest(state, proofs, decision);
    if (!episode) return null;
    const { request, answer } = episode;
    const parent = continuationParent(state, proofs, request.assignment, request.binding.parentReceiptDigest);
    if (!parent) return null;
    const team = genericOwner(state, answer, request.binding.teamId);
    if (!team) return null;
    const verified = VerifiedTaskContext.resolve(state, proofs, request.assignment.task);
    if (verified.kind === 'denied') return null;
    if (verified.context.role.kind !== 'Ungated' && verified.context.role.gate.status === 'paused') return null;
    return new GenericDecisionContext(verified.context, decision, team, request.assignment.member, parent, request.scope, answer);
  }
}

function genericContinue(decision: Decision): boolean {
  return decision.continuationTarget === undefined && decision.status === 'answered' && decision.answer !== null &&
    !decision.continuationAttemptId;
}
