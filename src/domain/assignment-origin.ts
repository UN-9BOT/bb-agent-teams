import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Attempt, HostNoTurnSettlementProof, Member, NoTurnSettlementProof, Outbox, Team } from '../contracts/model.js';
import type { PrivateProofReader, PrivateProofRow, PrivateProofTransaction } from '../contracts/private-proofs.js';
import { assignmentFrameDigest, canonicalJson } from './accepted-report.js';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const hostProof = z.object({ kind: z.literal('never_dispatched'), source: z.literal('host_verified_absence'), outboxId: z.string().min(1), operationKey: z.string().min(1) }).strict();
const localProof = z.object({ kind: z.literal('never_dispatched'), source: z.literal('local_pending'), outboxId: z.string().min(1), operationKey: z.string().min(1) }).strict();
const parentOrigin = z.discriminatedUnion('kind', [z.object({ kind: z.literal('legacy') }).strict(), z.object({ kind: z.literal('episode'), generation: z.number().int().nonnegative(), digest }).strict()]);
const hostRearm = z.object({ kind: z.literal('host-rearm'), parent: parentOrigin, proof: hostProof, previousLeaseToken: z.string().nullable(), previousThreadId: z.string().nullable(), previousRequestId: z.string().nullable(), previousTurnId: z.string().nullable(), previousQueueId: z.string().nullable() }).strict();
const originSchema = z.object({
  teamId: z.string().min(1), projectId: z.string().min(1), taskId: z.string().min(1), memberId: z.string().min(1),
  attemptId: z.string().min(1), outboxId: z.string().min(1), operationKey: z.string().min(1),
  frameDigest: digest, requestDigest: digest, origin: z.discriminatedUnion('kind', [z.object({ kind: z.literal('initial') }).strict(), hostRearm]),
  phase: z.discriminatedUnion('kind', [z.object({ kind: z.literal('prepared') }).strict(), z.object({ kind: z.literal('may-have-sent'), leaseToken: z.string().min(1) }).strict(), z.object({ kind: z.literal('closed-unsent'), proof: z.union([localProof, hostProof]) }).strict()]),
}).strict();
type OriginData = z.infer<typeof originSchema>;

function requestDigest(team: Team, member: Member, outbox: Outbox): string {
  const profile = { id: member.id, teamId: member.teamId, provider: member.provider, model: member.model, reasoning: member.reasoning,
    environmentId: member.environmentId, permissionMode: member.permissionMode, instructions: member.instructions, role: member.role };
  return createHash('sha256').update(canonicalJson({ domain: 'bb-agent-teams/assignment-request/v2', teamId: team.id, projectId: team.projectId,
    originThreadId: team.originThreadId, effectiveEnvironmentId: member.environmentId ?? team.environmentId,
    member: profile, operationKey: outbox.operationKey, text: outbox.text, threadId: outbox.threadId, cursorBefore: outbox.cursorBefore, mode: 'steer' })).digest('hex');
}

/** Only called with the new actual reservation inside its state+locks+outbox transaction. Never adoption of an existing pending row. */
export function recordInitialAssignmentOrigin(proofs: PrivateProofTransaction, team: Team, member: Member, attempt: Attempt, outbox: Outbox): void {
  const data: OriginData = { teamId: team.id, projectId: team.projectId, taskId: attempt.taskId, memberId: member.id,
    attemptId: attempt.id, outboxId: outbox.id, operationKey: attempt.operationKey, frameDigest: assignmentFrameDigest(attempt),
    requestDigest: requestDigest(team, member, outbox), origin: { kind: 'initial' }, phase: { kind: 'prepared' } };
  proofs.insert({ kind: 'assignment-origin', entityId: outbox.id, generation: 0, version: 2, body: JSON.stringify(data) });
}

function originData(row: PrivateProofRow | null): OriginData | null {
  if (!row || row.version !== 2) return null;
  try { const parsed = originSchema.safeParse(JSON.parse(row.body)); return parsed.success ? parsed.data : null; }
  catch { return null; }
}

function recordDigest(row: PrivateProofRow): string { return createHash('sha256').update(row.body).digest('hex'); }

type OriginRecord = { row: PrivateProofRow; data: OriginData };
type PreparedOriginData = Omit<OriginData, 'phase'> & { phase: Extract<OriginData['phase'], { kind: 'prepared' }> };
type ClaimedOriginData = Omit<OriginData, 'phase'> & { phase: Extract<OriginData['phase'], { kind: 'may-have-sent' }> };
type ClosedOriginData = Omit<OriginData, 'phase'> & { phase: Extract<OriginData['phase'], { kind: 'closed-unsent' }> };
type ClosedOriginRecord = { row: PrivateProofRow; data: ClosedOriginData };
type PreparedOriginRecord = { row: PrivateProofRow; data: PreparedOriginData };
type RearmParent = { kind: 'legacy' } | { kind: 'episode'; record: OriginRecord };
type HostOriginData = Omit<OriginData, 'origin'> & { origin: z.infer<typeof hostRearm> };

function originChain(proofs: PrivateProofReader, row: PrivateProofRow | null): OriginData | null {
  const data = originData(row);
  if (!row || !data) return null;
  if (data.origin.kind === 'initial') return row.generation === 0 ? data : null;
  return hostOriginChain(proofs, row, { ...data, origin: data.origin });
}

function hostOriginChain(proofs: PrivateProofReader, row: PrivateProofRow, data: HostOriginData): OriginData | null {
  if (data.origin.proof.outboxId !== data.outboxId || data.origin.proof.operationKey !== data.operationKey) return null;
  const parent = data.origin.parent;
  if (parent.kind === 'legacy') return row.generation === 0 ? data : null;
  if (parent.generation + 1 !== row.generation) return null;
  const previous = proofs.get('assignment-origin', row.entityId, parent.generation);
  const old = originChain(proofs, previous);
  return linkedOriginParent(previous, old, parent.digest, data) ? data : null;
}

function linkedOriginParent(previous: PrivateProofRow | null, old: OriginData | null, digest: string, data: OriginData): boolean {
  if (!previous || !old) return false;
  return digest === recordDigest(previous) && old.frameDigest === data.frameDigest && old.attemptId === data.attemptId && old.operationKey === data.operationKey;
}

function latestOrigin(proofs: PrivateProofReader, outboxId: string): OriginRecord | null {
  const row = proofs.latest('assignment-origin', outboxId);
  const data = originChain(proofs, row);
  return row && data ? { row, data } : null;
}

function originCoordinatesMatch(data: OriginData, teamId: string, taskId: string, memberId: string, attemptId: string, outboxId: string): boolean {
  return data.teamId === teamId && data.taskId === taskId && data.memberId === memberId && data.attemptId === attemptId && data.outboxId === outboxId;
}

function ownedAssignmentOutbox(attempt: Attempt, outbox: Outbox): boolean {
  return outbox.kind === 'assignment' && outbox.attemptId === attempt.id && outbox.recipientId === attempt.memberId;
}

function originOperationMatches(data: OriginData, attempt: Attempt, outbox: Outbox): boolean {
  return data.operationKey === attempt.operationKey && outbox.operationKey === attempt.operationKey;
}

function preparedOrigin(proofs: PrivateProofReader, team: Team, member: Member, attempt: Attempt, outbox: Outbox): PreparedOriginRecord | null {
  const record = latestOrigin(proofs, outbox.id);
  if (!record || record.data.phase.kind !== 'prepared') return null;
  const { row, data } = record;
  if (!originCoordinatesMatch(data, team.id, attempt.taskId, member.id, attempt.id, outbox.id)) return null;
  if (data.projectId !== team.projectId || !originOperationMatches(data, attempt, outbox) || outbox.text !== attempt.snapshot.text) return null;
  if (data.frameDigest !== assignmentFrameDigest(attempt) || data.requestDigest !== requestDigest(team, member, outbox)) return null;
  return { row, data: { ...data, phase: { kind: 'prepared' } } };
}

function sameRearmFrame(data: OriginData, team: Team, member: Member, attempt: Attempt, outbox: Outbox): boolean {
  return originCoordinatesMatch(data, team.id, attempt.taskId, member.id, attempt.id, outbox.id) && data.projectId === team.projectId &&
    data.frameDigest === assignmentFrameDigest(attempt) && data.operationKey === outbox.operationKey;
}

function rearmParent(proofs: PrivateProofReader, team: Team, member: Member, attempt: Attempt, outbox: Outbox): RearmParent | null {
  const row = proofs.latest('assignment-origin', outbox.id);
  if (!row) return { kind: 'legacy' };
  const data = originChain(proofs, row);
  if (!data || !sameRearmFrame(data, team, member, attempt, outbox)) return null;
  if (data.phase.kind === 'may-have-sent' && data.phase.leaseToken !== outbox.leaseToken) return null;
  return { kind: 'episode', record: { row, data } };
}

function alreadyPreparedRearm(data: OriginData, team: Team, member: Member, outbox: Outbox): boolean {
  return data.origin.kind === 'host-rearm' && data.phase.kind === 'prepared' && data.requestDigest === requestDigest(team, member, outbox);
}

/** Existing authenticated host absence is a NEW origin episode, never a rewrite of the old sent phase. */
export function recordHostRearmOrigin(proofs: PrivateProofTransaction, team: Team, member: Member, attempt: Attempt, outbox: Outbox, proof: HostNoTurnSettlementProof): boolean {
  if (proof.outboxId !== outbox.id || proof.operationKey !== outbox.operationKey) return false;
  const parent = rearmParent(proofs, team, member, attempt, outbox);
  if (!parent) return false;
  if (parent.kind === 'episode' && alreadyPreparedRearm(parent.record.data, team, member, outbox)) return true;
  const origin: OriginData['origin'] = { kind: 'host-rearm', parent: parent.kind === 'episode' ? { kind: 'episode', generation: parent.record.row.generation, digest: recordDigest(parent.record.row) } : { kind: 'legacy' },
    proof: structuredClone(proof), previousLeaseToken: outbox.leaseToken, previousThreadId: outbox.threadId, previousRequestId: attempt.requestId, previousTurnId: attempt.turnId, previousQueueId: attempt.queueId };
  const data: OriginData = { teamId: team.id, projectId: team.projectId, taskId: attempt.taskId, memberId: member.id, attemptId: attempt.id,
    outboxId: outbox.id, operationKey: attempt.operationKey, frameDigest: assignmentFrameDigest(attempt), requestDigest: requestDigest(team, member, outbox), origin, phase: { kind: 'prepared' } };
  proofs.insert({ kind: 'assignment-origin', entityId: outbox.id, generation: parent.kind === 'episode' ? parent.record.row.generation + 1 : 0, version: 2, body: JSON.stringify(data) });
  return true;
}

function closedOriginData(data: OriginData): ClosedOriginData | null {
  if (data.phase.kind !== 'closed-unsent') return null;
  const proof = data.phase.proof;
  if (proof.outboxId !== data.outboxId || proof.operationKey !== data.operationKey) return null;
  const closed: ClosedOriginData = { ...data, phase: data.phase };
  if (data.origin.kind === 'initial') return proof.source === 'local_pending' ? closed : null;
  return canonicalJson(proof) === canonicalJson(data.origin.proof) ? closed : null;
}

/** Actual prepared episode closure, not inference from nullable delivery fields. */
export class ClosedUnsentAssignmentOrigin {
  private constructor(private readonly value: ClosedOriginRecord) {}
  get proof(): NoTurnSettlementProof { return structuredClone(this.value.data.phase.proof); }
  static current(proofs: PrivateProofReader, attempt: Attempt, outbox: Outbox): ClosedUnsentAssignmentOrigin | null {
    const record = latestOrigin(proofs, outbox.id);
    if (!record) return null;
    const { data } = record;
    const closed = closedOriginData(data);
    if (!closed) return null;
    if (!originCoordinatesMatch(data, attempt.teamId, attempt.taskId, attempt.memberId, attempt.id, outbox.id)) return null;
    if (!ownedAssignmentOutbox(attempt, outbox) || !originOperationMatches(data, attempt, outbox)) return null;
    if (data.frameDigest !== assignmentFrameDigest(attempt) || outbox.text !== attempt.snapshot.text) return null;
    return new ClosedUnsentAssignmentOrigin({ row: record.row, data: closed });
  }
  private static closeRecord(proofs: PrivateProofTransaction, record: PreparedOriginRecord, proof: NoTurnSettlementProof): ClosedUnsentAssignmentOrigin | null {
    const closed: ClosedOriginData = { ...record.data, phase: { kind: 'closed-unsent', proof } };
    const body = JSON.stringify(closed);
    return proofs.compareAndSwapOrigin(record.row, body) ? new ClosedUnsentAssignmentOrigin({ row: { ...record.row, body }, data: closed }) : null;
  }
  static closeAfterHostAbsence(proofs: PrivateProofTransaction, team: Team, member: Member, attempt: Attempt, outbox: Outbox, proof: HostNoTurnSettlementProof): ClosedUnsentAssignmentOrigin | null {
    if (!recordHostRearmOrigin(proofs, team, member, attempt, outbox, proof)) return null;
    const record = preparedOrigin(proofs, team, member, attempt, outbox);
    if (!record || record.data.origin.kind !== 'host-rearm') return null;
    if (canonicalJson(proof) !== canonicalJson(record.data.origin.proof)) return null;
    return this.closeRecord(proofs, record, record.data.origin.proof);
  }
  static closePrepared(proofs: PrivateProofTransaction, team: Team, member: Member, attempt: Attempt, outbox: Outbox): ClosedUnsentAssignmentOrigin | null {
    const record = preparedOrigin(proofs, team, member, attempt, outbox);
    if (!record) return null;
    if (attempt.requestId !== null || attempt.turnId !== null || attempt.sentAt !== null || attempt.result !== null) return null;
    if (!ownedAssignmentOutbox(attempt, outbox)) return null;
    const proof: NoTurnSettlementProof = record.data.origin.kind === 'host-rearm' ? record.data.origin.proof : { kind: 'never_dispatched', source: 'local_pending', outboxId: outbox.id, operationKey: outbox.operationKey };
    return this.closeRecord(proofs, record, proof);
  }
}

/** Positive prepared→may-have-sent CAS. Restored pending/lease fields never rewind this fact. */
export class ClaimedAssignmentOrigin {
  private constructor(readonly generation: number, private readonly value: ClaimedOriginData) {}
  get leaseToken(): string { return this.value.phase.leaseToken; }
  current(proofs: PrivateProofReader): ClaimedAssignmentOrigin | null {
    const record = latestOrigin(proofs, this.value.outboxId);
    if (!record || record.row.generation !== this.generation) return null;
    if (record.data.phase.kind !== 'may-have-sent' || record.data.phase.leaseToken !== this.leaseToken) return null;
    if (canonicalJson(record.data) !== canonicalJson(this.value)) return null;
    return new ClaimedAssignmentOrigin(record.row.generation, { ...record.data, phase: record.data.phase });
  }
  static claim(proofs: PrivateProofTransaction, team: Team, member: Member, attempt: Attempt, outbox: Outbox, leaseToken: string): ClaimedAssignmentOrigin | null {
    const record = preparedOrigin(proofs, team, member, attempt, outbox);
    if (!record) return null;
    const claimed: ClaimedOriginData = { ...record.data, phase: { kind: 'may-have-sent', leaseToken } };
    return proofs.compareAndSwapOrigin(record.row, JSON.stringify(claimed)) ? new ClaimedAssignmentOrigin(record.row.generation, claimed) : null;
  }
}
