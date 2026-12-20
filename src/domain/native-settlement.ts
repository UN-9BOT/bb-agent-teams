import { z } from 'zod';
import { NativeAssociation } from './native-association.js';
import type { Attempt, NativeDeliveryProof, Outbox, PluginState } from '../contracts/model.js';
import type { HostEvent } from '../contracts/ports.js';
import type { PrivateProofReader, PrivateProofTransaction } from '../contracts/private-proofs.js';
import { assignmentFrameDigest, canonicalJson } from './accepted-report.js';
import { CurrentAssignment } from './source-evidence.js';
type TurnEvent = Extract<HostEvent, { type: 'started' | 'ended' }>;
type EndEvent = Extract<HostEvent, { type: 'ended' }>;
type RequestSequenceProof = Extract<NativeDeliveryProof, { kind: 'request_sequence' }>;

export function requestSequenceEventMatches(outbox: Outbox, event: TurnEvent, allowUnboundRequest: boolean, owner?: Attempt): boolean {
  const native = NativeAssociation.inspect(outbox, owner);
  return native.kind === 'valid' && native.association.matchesEvent(event, allowUnboundRequest);
}


const nativeSchema = z.object({ threadId: z.string().min(1), sessionGeneration: z.number().int().nonnegative(), requestId: z.string().min(1), turnId: z.string().min(1),
  messageSequence: z.number().int().positive(), cursorBefore: z.number().int().nonnegative() }).strict();
const frameSchema = z.object({ teamId: z.string().min(1), taskId: z.string().min(1), memberId: z.string().min(1), attemptId: z.string().min(1),
  outboxId: z.string().min(1), operationKey: z.string().min(1), frameDigest: z.string().regex(/^[a-f0-9]{64}$/), native: nativeSchema }).strict();
const settlementSchema = z.object({ frame: frameSchema, end: z.object({ source: z.literal('host-event'), outcome: z.enum(['completed', 'failed', 'cancelled']),
  observedRequestSequence: z.number().int().positive().nullable() }).strict() }).strict()
  .refine(value => value.end.observedRequestSequence === null || value.end.observedRequestSequence === value.frame.native.messageSequence);
type NativeFrame = z.infer<typeof frameSchema>;
type NativeSettlementData = z.infer<typeof settlementSchema>;

function nativeFrame(assignment: CurrentAssignment, native: z.infer<typeof nativeSchema>): NativeFrame {
  return { teamId: assignment.task.teamId, taskId: assignment.task.id, memberId: assignment.member.id, attemptId: assignment.attempt.id,
    outboxId: assignment.outbox.id, operationKey: assignment.outbox.operationKey, frameDigest: assignmentFrameDigest(assignment.attempt), native };
}
function uniqueNativeOwner(state: PluginState, frame: NativeFrame): boolean {
  const rows = state.outbox.filter(row => {
    const proof = row.deliveryProof;
    return row.kind === 'assignment' && proof?.kind === 'request_sequence' && proof.threadId === frame.native.threadId &&
      (proof.requestId === frame.native.requestId || proof.messageSequence === frame.native.messageSequence);
  });
  return rows.length === 1 && rows[0]!.id === frame.outboxId;
}
function observedFrame(state: PluginState, assignment: CurrentAssignment, event: EndEvent): NativeFrame | null {
  const proof = assignment.outbox.deliveryProof;
  if (!event.turnId || proof?.kind !== 'request_sequence' || !requestSequenceEventMatches(assignment.outbox, event, false)) return null;
  const binding = assignment.nativeBinding();
  if (!binding || binding.threadId !== event.threadId) return null;
  const frame = nativeFrame(assignment, { ...binding, requestId: event.requestId, turnId: event.turnId, messageSequence: proof.messageSequence, cursorBefore: assignment.outbox.cursorBefore });
  return uniqueNativeOwner(state, frame) ? frame : null;
}
function currentNativeAssociation(state: PluginState, assignment: CurrentAssignment, frame: NativeFrame, proof: RequestSequenceProof): boolean {
  return proof.threadId === frame.native.threadId && assignment.outbox.threadId === frame.native.threadId &&
    NativeAssociation.inspect(assignment.outbox, assignment.attempt).kind === 'valid' && uniqueNativeOwner(state, frame);
}
function currentFrame(state: PluginState, assignment: CurrentAssignment): NativeFrame | null {
  const binding = assignment.nativeBinding(), proof = assignment.outbox.deliveryProof;
  if (!binding || proof?.kind !== 'request_sequence') return null;
  const { requestId, turnId } = assignment.attempt;
  if (!requestId || !turnId || proof.requestId !== requestId || proof.turnId !== turnId) return null;
  const frame = nativeFrame(assignment, { ...binding, requestId, turnId, messageSequence: proof.messageSequence, cursorBefore: assignment.outbox.cursorBefore });
  return currentNativeAssociation(state, assignment, frame, proof) ? frame : null;
}
function readSettlement(proofs: PrivateProofReader, attemptId: string): NativeSettlementData | null {
  const row = proofs.latest('native-settlement', attemptId);
  if (!row || row.version !== 1 || row.generation !== 0) return null;
  try { const parsed = settlementSchema.safeParse(JSON.parse(row.body)); return parsed.success ? parsed.data : null; }
  catch { return null; }
}

/** Actual server-owned correlated native end; a question, report, flag or projected R/T cannot construct it. */
export class NativeSettlement {
  private constructor(private readonly value: NativeSettlementData) {}
  get data(): NativeSettlementData { return this.value; }
  static current(state: PluginState, proofs: PrivateProofReader, assignment: CurrentAssignment): NativeSettlement | null {
    if (!assignment.attempt.turnEnded || assignment.attempt.noTurnSettlement !== undefined) return null;
    const recorded = readSettlement(proofs, assignment.attempt.id), frame = currentFrame(state, assignment);
    return recorded && frame && canonicalJson(recorded.frame) === canonicalJson(frame) ? new NativeSettlement(recorded) : null;
  }
}

/** Called ONLY on a real matched EndEvent BEFORE mutating native identity projections. */
export function recordNativeSettlement(state: PluginState, proofs: PrivateProofTransaction, attempt: Attempt, event: EndEvent): void {
  const assignment = CurrentAssignment.current(state, attempt.teamId, attempt.taskId);
  if (!assignment || assignment.attempt.id !== attempt.id) return;
  const frame = observedFrame(state, assignment, event);
  if (!frame || proofs.latest('native-settlement', attempt.id) !== null) return;
  const body: NativeSettlementData = { frame, end: { source: 'host-event', outcome: event.outcome, observedRequestSequence: event.requestSequence ?? null } };
  proofs.insert({ kind: 'native-settlement', entityId: attempt.id, generation: 0, version: 1, body: JSON.stringify(body) });
}
