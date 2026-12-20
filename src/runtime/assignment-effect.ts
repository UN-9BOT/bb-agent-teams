import type { Attempt, Member, Outbox, Team } from '../contracts/model.js';
import type { DeliveryRequest } from '../contracts/ports.js';
import type { PrivateProofReader, PrivateProofTransaction } from '../contracts/private-proofs.js';
import type { AssignedTaskContext } from '../domain/review-chain-policy.js';
import { ClaimedAssignmentOrigin } from '../domain/assignment-origin.js';

export interface AssignmentDeliverySnapshot { outbox: Outbox; team: Team; member: Member; attempt: Attempt; }

/** Issued inside the last transaction; the caller exposes it only after that transaction committed. */
export class AssignmentEffectPermit {
  private constructor(private readonly value: AssignmentDeliverySnapshot, private readonly origin: ClaimedAssignmentOrigin) {}
  get delivery(): AssignmentDeliverySnapshot { return structuredClone(this.value); }
  currentOrigin(proofs: PrivateProofReader): ClaimedAssignmentOrigin | null { return this.origin.current(proofs); }
  request(): DeliveryRequest {
    const { outbox, team, member } = this.value;
    if (this.origin.leaseToken !== outbox.leaseToken) throw new Error('Assignment effect lost its issued origin lease');
    return { operationKey: outbox.operationKey, text: outbox.text, team: structuredClone(team), member: structuredClone(member), threadId: outbox.threadId, mode: 'steer', cursorBefore: outbox.cursorBefore };
  }
  static authorize(proofs: PrivateProofTransaction, context: AssignedTaskContext, team: Team, outbox: Outbox, leaseToken: string): (() => AssignmentEffectPermit) | null {
    const { attempt, member } = context.assignment;
    const origin = ClaimedAssignmentOrigin.claim(proofs, team, member, attempt, outbox, leaseToken);
    if (!origin) return null;
    outbox.status = 'sending'; outbox.leaseToken = leaseToken;
    attempt.status = 'sending'; attempt.leaseToken = leaseToken;
    const snapshot = structuredClone({ outbox, team, member, attempt });
    return () => new AssignmentEffectPermit(snapshot, origin);
  }
}
