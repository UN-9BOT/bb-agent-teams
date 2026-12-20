import { createHash } from 'node:crypto';
import { z } from 'zod';
import { taskResult } from '../contracts/result-schema.js';
import type { Attempt, PluginState, TaskResult } from '../contracts/model.js';
import type { PrivateProofReader, PrivateProofTransaction } from '../contracts/private-proofs.js';

const receiptSchema = z.object({
  frameDigest: z.string().regex(/^[a-f0-9]{64}$/),
  binding: z.object({ threadId: z.string().min(1), sessionGeneration: z.number().int().nonnegative() }).strict(),
  payloadCanonical: z.string().min(1),
  attachmentDigest: z.string().optional(),
}).strict();
type ReceiptData = z.infer<typeof receiptSchema>;

function objectValue(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** JSON normalization: key order is irrelevant; array order and string values are not changed. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map((item: unknown) => canonicalJson(item)).join(',') + ']';
  if (objectValue(value)) return '{' + Object.keys(value).filter(key => value[key] !== undefined).sort().map(key => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}';
  return JSON.stringify(value) ?? 'null';
}

export function assignmentFrameDigest(attempt: Attempt): string {
  return createHash('sha256').update(canonicalJson({ domain: 'bb-agent-teams/assignment/v1', teamId: attempt.teamId, taskId: attempt.taskId, attemptId: attempt.id, memberId: attempt.memberId, operationKey: attempt.operationKey, snapshot: attempt.snapshot })).digest('hex');
}

/** Immutable evidence is constructed only by reading an actual private acceptance row. */
export class AcceptedReportEvidence {
  private constructor(private readonly data: ReceiptData, private readonly original: TaskResult, private readonly receiptDigest: string) {}
  digest(): string { return this.receiptDigest; }
  payload(): TaskResult { return structuredClone(this.original); }
  matches(result: TaskResult): boolean { return this.data.payloadCanonical === canonicalJson(result); }
  static read(proofs: PrivateProofReader, attempt: Attempt): AcceptanceLookup {
    const row = proofs.get('report-acceptance', attempt.id);
    if (!row) return { kind: 'missing' };
    if (row.version !== 1) return { kind: 'invalid' };
    let value: unknown;
    try { value = JSON.parse(row.body); } catch { return { kind: 'invalid' }; }
    const parsed = receiptSchema.safeParse(value);
    const payload = parsed.success ? decodeCanonicalPayload(parsed.data.payloadCanonical) : null;
    if (!parsed.success || !payload || !receiptFrameMatches(parsed.data, attempt)) return { kind: 'invalid' };
    return { kind: 'verified', evidence: new AcceptedReportEvidence(parsed.data, payload, createHash('sha256').update(canonicalJson({ domain: 'bb-agent-teams/report-acceptance/v1', entityId: row.entityId, generation: row.generation, version: row.version, receipt: parsed.data })).digest('hex')) };
  }
}

export type AcceptanceLookup = { kind: 'missing' } | { kind: 'invalid' } | { kind: 'verified'; evidence: AcceptedReportEvidence };

function decodeCanonicalPayload(encoded: string): TaskResult | null {
  let value: unknown;
  try { value = JSON.parse(encoded); } catch { return null; }
  const parsed = taskResult.safeParse(value);
  return parsed.success && canonicalJson(parsed.data) === encoded ? parsed.data : null;
}

function receiptFrameMatches(receipt: ReceiptData, attempt: Attempt): boolean {
  return receipt.frameDigest === assignmentFrameDigest(attempt) && receipt.binding.threadId === attempt.threadId && receipt.binding.sessionGeneration === attempt.snapshot.member.sessionHistory.length;
}

/** Negative evidence only: this marker cannot authenticate a payload or rebuild a receipt. */
export function knownReportAcceptanceMarker(state: PluginState, attempt: Attempt): boolean {
  return state.outbox.some(row => row.kind === 'notification' && row.attemptId === attempt.id && row.teamId === attempt.teamId &&
    state.events.some(event => event.id === row.eventId && event.teamId === attempt.teamId && event.subjectId === attempt.taskId && event.memberId === attempt.memberId &&
      ['result', 'error', 'blocker'].includes(event.type) && event.summary === 'Task ' + attempt.taskId + ': ' + event.type + ' report recorded.'));
}


/** Called ONLY in the authenticated new report transaction, never by replay/native restoration. */
export function recordAcceptedReport(proofs: PrivateProofTransaction, attempt: Attempt, result: TaskResult): void {
  if (!attempt.threadId) throw new Error('Authenticated acceptance has no native thread binding');
  const data: ReceiptData = { frameDigest: assignmentFrameDigest(attempt), binding: { threadId: attempt.threadId, sessionGeneration: attempt.snapshot.member.sessionHistory.length }, payloadCanonical: canonicalJson(result) };
  proofs.insert({ kind: 'report-acceptance', entityId: attempt.id, generation: 0, version: 1, body: JSON.stringify(data) });
}

export function acceptedProjectionConflicts(proofs: PrivateProofTransaction, attempt: Attempt, currentProjection: TaskResult | null): boolean {
  const acceptance = AcceptedReportEvidence.read(proofs, attempt);
  if (acceptance.kind === 'missing') return false;
  if (acceptance.kind === 'invalid') return true;
  return (attempt.result !== null && !acceptance.evidence.matches(attempt.result)) || (currentProjection !== null && !acceptance.evidence.matches(currentProjection));
}
