import { z } from 'zod';
import type { Attempt, NativeDeliveryProof, Outbox } from '../contracts/model.js';
import type { DeliveryReceipt, HostEvent } from '../contracts/ports.js';
const id = z.string().min(1);
const cursor = z.number().int().nonnegative();
const partSchema = z.object({ threadId: id.nullable().optional(), queueId: id.nullable().optional(), requestId: id.nullable().optional(), turnId: id.nullable().optional(), cursorBefore: cursor });
const proofSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('thread_identity'), threadId: id }).strict(),
  z.object({ kind: z.literal('send_ack'), threadId: id }).strict(),
  z.object({ kind: z.literal('queue_effect'), threadId: id, queueId: id }).strict(),
  z.object({ kind: z.literal('request_sequence'), threadId: id, messageSequence: z.number().int().positive(), requestId: id.optional(), turnId: id.optional() }).strict(),
]);
type Part = z.infer<typeof partSchema>;
export type NativeIdentity = { queueId: string | null; requestId: string | null; turnId: string | null };
export type NativeRead = { kind: 'absent' } | { kind: 'invalid'; reason: string } | { kind: 'valid'; association: NativeAssociation };
export function nativeIdentity(proof: NativeDeliveryProof | null | undefined): NativeIdentity {
  if (proof?.kind === 'queue_effect') return { queueId: proof.queueId, requestId: null, turnId: null };
  if (proof?.kind === 'request_sequence') return { queueId: null, requestId: proof.requestId ?? null, turnId: proof.turnId ?? null };
  return { queueId: null, requestId: null, turnId: null };
}
function sameKnown(...values: (string | null | undefined)[]): boolean { return new Set(values.filter(value => value != null)).size <= 1; }
function matchingParts(row: Part, owner?: Part): boolean {
  return !owner || (row.cursorBefore === owner.cursorBefore && sameKnown(row.threadId, owner.threadId) &&
    sameKnown(row.queueId, owner.queueId) && sameKnown(row.requestId, owner.requestId) && sameKnown(row.turnId, owner.turnId));
}
function proofMatchesParts(proof: NativeDeliveryProof, row: Part, owner?: Part): boolean {
  if (!sameKnown(proof.threadId, row.threadId, owner?.threadId)) return false;
  switch (proof.kind) {
    case 'request_sequence': return sequenceMatchesParts(proof, row, owner);
    case 'queue_effect': return queueMatchesParts(proof, row, owner);
    default: return row.queueId == null && owner?.queueId == null && noRequest(row, owner);
  }
}
function sequenceMatchesParts(proof: Extract<NativeDeliveryProof, { kind: 'request_sequence' }>, row: Part, owner?: Part): boolean {
  return proof.messageSequence > row.cursorBefore && row.queueId == null && owner?.queueId == null &&
    sameKnown(proof.requestId, row.requestId, owner?.requestId) && sameKnown(proof.turnId, row.turnId, owner?.turnId);
}
function queueMatchesParts(proof: Extract<NativeDeliveryProof, { kind: 'queue_effect' }>, row: Part, owner?: Part): boolean {
  return sameKnown(proof.queueId, row.queueId, owner?.queueId) && noRequest(row, owner);
}
function noRequest(row: Part, owner?: Part): boolean { return row.requestId == null && row.turnId == null && owner?.requestId == null && owner?.turnId == null; }
function parsedParts(row: Outbox, owner?: Attempt): { row: Part; owner?: Part } | null {
  const saved = partSchema.safeParse(row), attempt = owner === undefined ? undefined : partSchema.safeParse(owner);
  if (!saved.success || (attempt && !attempt.success)) return null;
  const before = attempt?.success ? attempt.data : undefined;
  return matchingParts(saved.data, before) ? { row: saved.data, owner: before } : null;
}

/** A checked native tuple, not report/end/NoTurn authority. Absent is never an invented receipt. */
export class NativeAssociation {
  private constructor(readonly proof: NativeDeliveryProof, readonly cursorBefore: number, readonly identity: NativeIdentity) {}
  static inspect(row: Outbox, owner?: Attempt): NativeRead {
    const parts = parsedParts(row, owner);
    if (!parts) return { kind: 'invalid', reason: 'Contradictory or invalid saved native identity/cursor.' };
    if (row.deliveryProof === undefined) return { kind: 'absent' };
    const parsed = proofSchema.safeParse(row.deliveryProof);
    if (!parsed.success || !proofMatchesParts(parsed.data, parts.row, parts.owner)) return { kind: 'invalid', reason: 'Invalid present native proof association.' };
    return { kind: 'valid', association: new NativeAssociation(parsed.data, parts.row.cursorBefore, nativeIdentity(parsed.data)) };
  }
  canEnrich(next: NativeAssociation): boolean {
    const currentEpisode = nativeEpisode(this.proof), nextEpisode = nativeEpisode(next.proof);
    return currentEpisode.every((value, index) => value === nextEpisode[index]) &&
      knownEnrichment(this.identity.requestId, next.identity.requestId) && knownEnrichment(this.identity.turnId, next.identity.turnId);
  }
  matchesEvent(event: Extract<HostEvent, { type: 'started' | 'ended' }>, allowUnbound: boolean): boolean {
    const proof = this.proof;
    if (proof.kind !== 'request_sequence' || proof.threadId !== event.threadId) return false;
    if (!sameKnown(proof.requestId, event.requestId) || !sameKnown(proof.turnId, event.turnId)) return false;
    return event.requestSequence !== undefined ? event.requestSequence === proof.messageSequence : Boolean(proof.requestId) || allowUnbound;
  }
  static receipt(row: Outbox, receipt: DeliveryReceipt, owner?: Attempt): NativeAssociation | null {
    const stored = this.inspect(row, owner);
    if (stored.kind === 'invalid' || !receiptCompatible(row, receipt, owner)) return null;
    const next = this.received(row, receipt, owner);
    if (!next) return null;
    return stored.kind === 'valid' && !stored.association.canEnrich(next) ? null : next;
  }
  /** Fresh SDK receipt semantics; actor/session conflicts remain the intake owner's explicit denial. */
  static received(row: Outbox, receipt: DeliveryReceipt, owner?: Attempt): NativeAssociation | null {
    const candidate = { ...row, threadId: receipt.threadId, queueId: receipt.queueId, requestId: receipt.requestId, deliveryProof: receipt.proof };
    const candidateOwner = owner && { ...owner, threadId: receipt.threadId, queueId: receipt.queueId, requestId: receipt.requestId, turnId: receipt.turnId };
    const next = this.inspect(candidate, candidateOwner);
    return next.kind === 'valid' && receiptIdentityMatches(next.association, receipt) ? next.association : null;
  }
}
/** Immutable delivery episode identity; optional request/turn enrichment is deliberately separate. */
function nativeEpisode(proof: NativeDeliveryProof): readonly [NativeDeliveryProof['kind'], string, string | number | null] {
  switch (proof.kind) {
    case 'queue_effect': return [proof.kind, proof.threadId, proof.queueId];
    case 'request_sequence': return [proof.kind, proof.threadId, proof.messageSequence];
    default: return [proof.kind, proof.threadId, null];
  }
}
function knownEnrichment(before: string | null, after: string | null): boolean { return before === null || before === after; }
function receiptIdentityMatches(native: NativeAssociation, receipt: DeliveryReceipt): boolean {
  return native.proof.threadId === receipt.threadId && native.identity.queueId === receipt.queueId &&
    native.identity.requestId === receipt.requestId && native.identity.turnId === receipt.turnId;
}
function receiptCompatible(row: Outbox, receipt: DeliveryReceipt, owner?: Attempt): boolean {
  return sameKnown(row.threadId, owner?.threadId, receipt.threadId) && sameKnown(row.queueId, owner?.queueId, receipt.queueId) &&
    sameKnown(row.requestId, owner?.requestId, receipt.requestId) && sameKnown(owner?.turnId, receipt.turnId);
}
