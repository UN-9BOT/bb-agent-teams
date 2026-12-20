import type { PrivateProofRow, PrivateProofTransaction } from '../../../src/contracts/private-proofs.js';
import { PrivateProofBuffer } from '../../../src/storage/private-proofs.js';
import type { Artifact, Attempt, Clock, DeliveryReceipt, HostEvent, HostPort, Member, Outbox, PluginState, Reconciliation, Repository, Services, ThreadInfo, DeliveryRequest } from '../../../src/contracts/index.js';
import { attempt, emptyState, member, outbox, task, team, NOW } from '../../fixtures/state.js';

export function activeState() {
  const state = emptyState();
  state.teams = [team()];
  state.members = [member()];
  state.tasks = [task({ status: 'ready' })];
  return state;
}

class FakeRepository implements Repository {
  private current: PluginState;
  private proofRows: PrivateProofRow[] = [];
  failCommitWhen: ((state: PluginState) => boolean) | null = null;
  commitFailures = 0;
  constructor(initial: PluginState) { this.current = structuredClone(initial); }
  read(): PluginState { return structuredClone(this.current); }
  readWithProofs() { return { state: this.read(), proofs: new PrivateProofBuffer(this.proofRows).snapshot() }; }
  transaction<T>(change: (state: PluginState, proofs: PrivateProofTransaction) => T): T {
    const before = structuredClone(this.current);
    const proofs = new PrivateProofBuffer(this.proofRows);
    try {
      const result = change(this.current, proofs);
      if (this.failCommitWhen?.(this.current)) {
        this.failCommitWhen = null;
        this.commitFailures += 1;
        throw new Error('Injected repository commit failure.');
      }
      this.proofRows = proofs.rows();
      return result;
    } catch (error) { this.current = before; throw error; }
  }
  close() {}
}

class FakeClock implements Clock {
  value = NOW;
  now() { return this.value; }
  advance(ms: number) { this.value += ms; }
}

class FakeIds {
  private count = 0;
  next(prefix: string) { this.count += 1; return prefix + '-' + this.count; }
}

export function runningState(): PluginState {
  const state = activeState();
  state.members[0].status = 'busy';
  state.tasks[0].status = 'running';
  state.tasks[0].currentAttemptId = 'attempt';
  state.tasks[0].attemptIds = ['attempt'];
  state.attempts = [attempt({ threadId: 'fox-thread', status: 'running', queueId: null })];
  state.outbox = [outbox({ status: 'delivered', threadId: 'fox-thread', queueId: null, requestId: 'request', attemptId: 'attempt', deliveryProof: { kind: 'request_sequence', threadId: 'fox-thread', messageSequence: 1, requestId: 'request', turnId: 'turn' } })];
  state.locks = [{ resource: '/project/fox', attemptId: 'attempt', teamId: 'team' }];
  return state;
}

export function makeServices(initial: PluginState = activeState()) {
  const repository = new FakeRepository(initial);
  const clock = new FakeClock();
  const ids = new FakeIds();
  return { services: { repository, clock, ids } satisfies Services, repository, clock };
}

export class FakeHost implements HostPort {
  deliveries: DeliveryRequest[] = [];
  deliverInvocations = 0;
  spawnThreadId?: string;
  cancellations: string[] = [];
  published: Array<{ teamId: string; cursor: number }> = [];
  listeners = new Set<(event: HostEvent) => void>();
  threads = new Map<string, ThreadInfo>();
  reconciliations = new Map<string, Reconciliation>();
  beforeDeliver?: (request: DeliveryRequest) => void | Promise<void>;
  nextFailure: unknown = null;
  reconcileFailure: unknown = null;
  reconcileCalls = 0;
  beforeReconcile?: (outbox: Outbox) => Reconciliation | Promise<Reconciliation>;
  cancelResult: 'confirmed' | 'requested' | 'unsupported' = 'unsupported';
  artifactVerifier: ((artifact: Artifact, member: Member) => boolean | Promise<boolean>) | null = null;
  verifiedArtifacts: Artifact[] = [];
  async inspectThread(threadId: string): Promise<ThreadInfo> {
    return this.threads.get(threadId) ?? { id: threadId, projectId: 'project', environmentId: 'environment', status: 'missing', cursor: 0 };
  }
  async deliver(request: DeliveryRequest): Promise<DeliveryReceipt> {
    this.deliverInvocations += 1;
    await this.beforeDeliver?.(request);
    this.deliveries.push(structuredClone(request));
    if (this.nextFailure !== null) { const error = this.nextFailure; this.nextFailure = null; throw error; }
    const threadId = request.threadId ?? this.spawnThreadId ?? 'new-thread-' + this.deliveries.length;
    const requestSequence = request.cursorBefore + 1;
    if (!this.threads.has(threadId)) this.threads.set(threadId, { id: threadId, projectId: request.team.projectId, environmentId: request.member?.environmentId ?? request.team.environmentId, status: 'busy', cursor: requestSequence });
    if (!request.threadId) return { threadId, queueId: null, requestId: null, turnId: null, proof: { kind: 'thread_identity', threadId } };
    const requestId = 'request-' + this.deliveries.length;
    const turnId = 'turn-' + this.deliveries.length;
    this.emit({ type: 'started', threadId, requestId, turnId, requestSequence });
    return { threadId, queueId: null, requestId, turnId, proof: { kind: 'request_sequence', threadId, messageSequence: requestSequence, requestId, turnId } };
  }
  async reconcile(outbox: Outbox): Promise<Reconciliation> {
    this.reconcileCalls += 1;
    if (this.reconcileFailure !== null) throw this.reconcileFailure;
    const result = this.beforeReconcile
      ? await this.beforeReconcile(structuredClone(outbox))
      : this.reconciliations.get(outbox.operationKey) ?? { status: 'unknown' as const, reason: 'No fake reconciliation configured' };
    return result;
  }
  async cancel(attemptValue: Attempt): Promise<'confirmed' | 'requested' | 'unsupported'> { this.cancellations.push(attemptValue.id); return this.cancelResult; }
  subscribe(listener: (event: HostEvent) => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  publish(teamId: string, cursor: number): void { this.published.push({ teamId, cursor }); }
  async verifyArtifact(artifact: Artifact, memberValue: Member): Promise<boolean> {
    this.verifiedArtifacts.push(structuredClone(artifact));
    return this.artifactVerifier ? this.artifactVerifier(artifact, memberValue) : artifact.kind === 'sha' && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/iu.test(artifact.value) && Boolean(artifact.resource && artifact.path);
  }
  emit(event: HostEvent) { for (const listener of this.listeners) listener(event); }
}
