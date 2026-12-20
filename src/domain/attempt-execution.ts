import { NativeAssociation } from './native-association.js';
import type { Attempt, Member, Outbox, ReportedIdleRelease, TaskResult } from '../contracts/model.js';

export function successfulAttemptReport(attempt: Attempt | undefined): TaskResult | null {
  if (!attempt || attempt.status !== 'succeeded') return null;
  return attempt.result?.outcome === 'succeeded' ? attempt.result : null;
}

export const ACTIVE_ATTEMPT_STATUSES = new Set<Attempt['status']>(['reserved', 'sending', 'queued', 'running', 'delivery_unknown', 'timed_out']);

/** Physical occupancy is independent of the logical outcome accepted from a worker report. */
export function isExecutionOutstanding(attempt: Attempt): boolean {
  return !attempt.turnEnded && attempt.executionRelease === undefined && attempt.noTurnSettlement === undefined && (ACTIVE_ATTEMPT_STATUSES.has(attempt.status) || attempt.result !== null);
}

/** A retry consumes the original reported assignment's release, not the member's newer execution. */
export function reportedIdleAssignmentIsSettled(attempt: Attempt, outbox: Outbox, member: Member): boolean {
  const release = attempt.executionRelease;
  if (release?.kind !== 'reported_thread_idle') return false;
  if (![release.sessionVersion, release.cursor, release.observedAt].every(Number.isSafeInteger) || release.cursor < attempt.cursorBefore || release.observedAt < attempt.createdAt) return false;
  return reportedAssignmentIsQuiescent(attempt, outbox) && releasedAssignmentMatches(attempt, outbox) &&
    releasedSnapshotMatches(attempt, release) && releasedMemberSessionMatches(attempt, release, member);
}

function reportedAssignmentIsQuiescent(attempt: Attempt, outbox: Outbox): boolean {
  return attempt.result !== null && attempt.status === (attempt.result.outcome === 'succeeded' ? 'succeeded' : 'failed') &&
    attempt.leaseToken === null && outbox.leaseToken === null && (outbox.status === 'delivered' || outbox.status === 'delivery_unknown');
}

function releasedAssignmentMatches(attempt: Attempt, outbox: Outbox): boolean {
  const native = NativeAssociation.inspect(outbox, attempt);
  if (native.kind !== 'valid') return false;
  if (native.association.proof.threadId !== attempt.threadId) return false;
  return outbox.attemptId === attempt.id && (outbox.taskId == null || outbox.taskId === attempt.taskId) && outbox.teamId === attempt.teamId &&
    outbox.operationKey === attempt.operationKey && outbox.recipientId === attempt.memberId &&
    outbox.threadId === attempt.threadId;
}

function releasedSnapshotMatches(attempt: Attempt, release: ReportedIdleRelease): boolean {
  return release.attemptId === attempt.id && release.memberId === attempt.memberId && release.threadId === attempt.threadId &&
    attempt.snapshot.task.id === attempt.taskId && attempt.snapshot.task.teamId === attempt.teamId &&
    attempt.snapshot.task.memberId === attempt.memberId && release.sessionVersion === attempt.snapshot.member.sessionHistory.length;
}

function releasedMemberSessionMatches(attempt: Attempt, release: ReportedIdleRelease, member: Member): boolean {
  if (member.id !== attempt.memberId || member.teamId !== attempt.teamId) return false;
  const snapshot = attempt.snapshot.member;
  const originalThread = release.sessionVersion === member.sessionHistory.length ? member.threadId : member.sessionHistory[release.sessionVersion]?.threadId;
  return originalThread === release.threadId && snapshot.id === member.id && snapshot.teamId === member.teamId &&
    (snapshot.threadId === null || snapshot.threadId === release.threadId);
}
