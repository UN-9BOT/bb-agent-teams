import { NativeAssociation } from '../domain/native-association.js';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { createHash } from 'node:crypto';
import type { Artifact, Attempt, Member, NativeDeliveryProof, Outbox } from '../contracts/model.js';
import type { DeliveryReceipt, HostEvent, HostPort, Reconciliation, ThreadInfo } from '../contracts/ports.js';
import type { DeliveryRequest } from '../contracts/ports.js';

type ThreadRows = Awaited<ReturnType<BbPluginApi['sdk']['threads']['events']['list']>>;
type ThreadRow = ThreadRows[number];
type SdkEnvironment = Awaited<ReturnType<BbPluginApi['sdk']['environments']['get']>>;
type SdkRepositories = Awaited<ReturnType<BbPluginApi['sdk']['environments']['experimental_repos']>>;
type ReadySdkEnvironment = SdkEnvironment & { hostId: string };
interface PinnedArtifactReference { environmentId: string; rootPath: string; ref: string; absolutePath: string; }
interface CorrelatedRequest { requestId: string; requestSequence: number; operationKey?: string; turnId: string | null; acceptedSequence?: number; ambiguous?: boolean; ended: boolean; }
type CompletedTurnRow = Extract<ThreadRow, { type: 'turn/completed' }>;
interface TurnObservation { startSequences: number[]; completions: CompletedTurnRow[]; }
type RequestSequenceProof = Extract<NativeDeliveryProof, { kind: 'request_sequence' }>;
type QueueEffectProof = Extract<NativeDeliveryProof, { kind: 'queue_effect' }>;
type ReconciliableProof = RequestSequenceProof | QueueEffectProof;
interface ReconciliationTarget { threadId: string; proof: ReconciliableProof; }

const COMPLETED_OUTCOME_BY_STATUS: Record<CompletedTurnRow['data']['status'], 'completed' | 'failed' | 'cancelled'> = {
  completed: 'completed',
  failed: 'failed',
  interrupted: 'cancelled',
};
const EVENT_PAGE_SIZE = 100;
const MARKER_PREFIX = '[bb-agent-teams operationKey=';

function markerFor(operationKey: string): string {
  return MARKER_PREFIX + operationKey + ']';
}

function withMarker(text: string, operationKey: string): string {
  const marker = markerFor(operationKey);
  return text.includes(marker) ? text : text + '\n\n' + marker;
}

function operationKeyFrom(value: unknown): string | null {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (!text) return null;
  const index = text.indexOf(MARKER_PREFIX);
  if (index < 0) return null;
  const start = index + MARKER_PREFIX.length;
  const end = text.indexOf(']', start);
  return end < 0 ? null : text.slice(start, end);
}

function turnIdOf(row: ThreadRow): string | null {
  return row.scope.kind === 'turn' ? row.scope.turnId : null;
}

function isInitialSpawnRequest(row: ThreadRow | undefined, threadId: string, pluginId: string, text: string): boolean {
  if (!row || row.threadId !== threadId || row.type !== 'client/turn/requested' || row.seq !== 1) return false;
  return isSpawnRequestData(row.data, pluginId, text);
}

function isSpawnRequestData(data: Extract<ThreadRow, { type: 'client/turn/requested' }>['data'], pluginId: string, text: string): boolean {
  return data.source === 'spawn' && data.originPluginId === pluginId && data.target.kind === 'thread-start' &&
    data.input.length === 1 && data.input[0]?.type === 'text' && data.input[0].text === text;
}

function mapStatus(status: string, archivedAt: number | null): ThreadInfo['status'] {
  if (archivedAt !== null) return 'archived';
  return status === 'idle' ? 'idle' : 'busy';
}

function sameAvailabilitySnapshot(before: ThreadInfo, after: ThreadInfo): boolean {
  return before.id === after.id && before.projectId === after.projectId && before.environmentId === after.environmentId &&
    before.status === after.status && before.cursor === after.cursor;
}

function isNotFound(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const value = error as { status?: unknown; statusCode?: unknown; code?: unknown };
  return value.status === 404 || value.statusCode === 404 || value.code === 'thread_not_found';
}

function eventKey(event: HostEvent): string {
  return event.type === 'missing'
    ? 'missing:' + event.threadId
    : event.type + ':' + event.threadId + ':' + event.requestId + ':' + (event.turnId ?? '') + ':' + (event.requestSequence ?? '');
}

function persistedProofMatchesThread(outbox: Outbox, threadId: string, proof: NonNullable<Outbox['deliveryProof']>): boolean {
  const native = NativeAssociation.inspect(outbox);
  return native.kind === 'valid' && outbox.threadId === threadId && native.association.proof.threadId === threadId &&
    (proof.kind !== 'queue_effect' || proof.queueId === outbox.queueId);
}


function isReconciliableProof(proof: NonNullable<Outbox['deliveryProof']> | null): proof is ReconciliableProof {
  return proof?.kind === 'request_sequence' || proof?.kind === 'queue_effect';
}

function persistedRequestMatchesProof(request: CorrelatedRequest | undefined, proof: RequestSequenceProof): request is CorrelatedRequest {
  return Boolean(request && !request.ambiguous && request.requestSequence === proof.messageSequence &&
    (!proof.requestId || proof.requestId === request.requestId) && (!proof.turnId || proof.turnId === request.turnId));
}

function persistedReceiptIdentity(proof: ReconciliableProof, request?: CorrelatedRequest): { requestId: string | null; turnId: string | null } {
  if (request) return { requestId: request.requestId, turnId: request.turnId };
  if (proof.kind === 'request_sequence') return { requestId: proof.requestId ?? null, turnId: proof.turnId ?? null };
  return { requestId: null, turnId: null };
}

function enrichPersistedRequestProof(proof: ReconciliableProof, request?: CorrelatedRequest): ReconciliableProof {
  if (proof.kind === 'request_sequence' && request) return { ...proof, requestId: request.requestId, ...(request.turnId ? { turnId: request.turnId } : {}) };
  return proof;
}

const FULL_GIT_SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/iu;
const CONTENT_SHA256 = /^[a-f0-9]{64}$/iu;

function isAbsoluteHostPath(path: string): boolean {
  return path.startsWith('/') || path.startsWith('\\\\') || /^[a-z]:[\\/]/iu.test(path);
}

function absoluteRepositoryFile(rootPath: string, relativePath: string): string | null {
  if (!isAbsoluteHostPath(rootPath)) return null;
  if (!isSafeRepositoryRelativePath(relativePath)) return null;
  return joinRepositoryFile(rootPath, relativePath);
}

function isSafeRepositoryRelativePath(path: string): boolean {
  if (!path) return false;
  if (path.startsWith('/') || path.includes('\\') || path.includes('\0') || /^[a-z]:/iu.test(path)) return false;
  return hasSafeRepositorySegments(path);
}

function hasSafeRepositorySegments(path: string): boolean {
  return path.split('/').every((segment) => segment.length > 0 && segment !== '.' && segment !== '..' && segment !== '.git');
}

function joinRepositoryFile(rootPath: string, relativePath: string): string {
  const separator = repositorySeparator(rootPath);
  const normalizedRoot = normalizedRepositoryRoot(rootPath, separator);
  return normalizedRoot + (normalizedRoot.endsWith(separator) ? '' : separator) + relativePath.split('/').join(separator);
}

function repositorySeparator(rootPath: string): string {
  return rootPath.includes('\\') && !rootPath.includes('/') ? '\\' : '/';
}

function normalizedRepositoryRoot(rootPath: string, separator: string): string {
  return rootPath.endsWith(separator) && rootPath !== separator ? rootPath.slice(0, -1) : rootPath;
}

function pinnedArtifactReference(artifact: Artifact, member: Member): PinnedArtifactReference | null {
  if (artifact.kind !== 'sha') return null;
  if (typeof artifact.value !== 'string' || !FULL_GIT_SHA.test(artifact.value)) return null;
  if (typeof artifact.resource !== 'string' || !artifact.resource || typeof artifact.path !== 'string' || !member.environmentId) return null;
  const absolutePath = absoluteRepositoryFile(artifact.resource, artifact.path);
  return absolutePath ? { environmentId: member.environmentId, rootPath: artifact.resource, ref: artifact.value, absolutePath } : null;
}

function isReadyProofEnvironment(environment: SdkEnvironment, expectedId: string): environment is ReadySdkEnvironment {
  return environment.id === expectedId && environment.status === 'ready' && environment.hostLifecycle === 'active' && Boolean(environment.hostId);
}

function hasExactRepositoryRoot(repositories: SdkRepositories, expectedRoot: string): boolean {
  return !repositories.truncated && repositories.repos.filter((repo) => repo.rootPath === expectedRoot).length === 1;
}

type PinnedFileProof = { content: string; encoding: 'utf8' | 'base64'; sha256: string; sizeBytes: number };

function hasPinnedFileContent(value: unknown, expectedPath: string): boolean {
  const proof = parsePinnedFileProof(value, expectedPath);
  if (!proof) return false;
  const bytes = pinnedFileBytes(proof);
  if (!bytes) return false;
  return pinnedFileDigestMatches(bytes, proof);
}

function parsePinnedFileProof(value: unknown, expectedPath: string): PinnedFileProof | null {
  const record = proofRecord(value);
  if (!record || record.path !== expectedPath) return null;
  if (typeof record.content !== 'string' || record.notModified === true) return null;
  const encoding = proofEncoding(record.contentEncoding);
  if (!encoding) return null;
  const sha256 = proofDigest(record.sha256);
  if (!sha256) return null;
  const sizeBytes = proofSize(record.sizeBytes);
  return sizeBytes === null ? null : { content: record.content, encoding, sha256, sizeBytes };
}

function proofRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function proofEncoding(value: unknown): PinnedFileProof['encoding'] | null {
  return value === 'utf8' || value === 'base64' ? value : null;
}

function proofDigest(value: unknown): string | null {
  return typeof value === 'string' && CONTENT_SHA256.test(value) ? value : null;
}

function proofSize(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function pinnedFileBytes(proof: PinnedFileProof): Buffer | null {
  if (proof.encoding === 'utf8') return Buffer.from(proof.content, 'utf8');
  const bytes = Buffer.from(proof.content, 'base64');
  return bytes.toString('base64') === proof.content ? bytes : null;
}

function pinnedFileDigestMatches(bytes: Buffer, proof: PinnedFileProof): boolean {
  return bytes.byteLength === proof.sizeBytes && createHash('sha256').update(bytes).digest('hex') === proof.sha256.toLowerCase();
}


class BbSdkAdapter implements HostPort {
  private readonly listeners = new Set<(event: HostEvent) => void>();
  private readonly pendingEvents: HostEvent[] = [];
  private acceptingEvents = true;
  private eventGeneration = 0;
  private readonly emitted = new Set<string>();
  private readonly scanInFlight = new Map<string, Promise<void>>();

  constructor(private readonly bb: BbPluginApi) {
    this.registerSdkHooks();
  }

  private registerSdkHooks(): void {
    this.bb.events.on('thread.created', ({ thread }) => this.scheduleScan(thread.id));
    this.bb.events.on('thread.active', ({ thread }) => this.scheduleScan(thread.id));
    this.bb.events.on('thread.idle', ({ thread }) => this.scheduleScan(thread.id));
    this.bb.events.on('thread.failed', ({ thread }) => this.scheduleScan(thread.id));
    this.bb.events.on('experimental_thread.events', ({ thread }) => this.scheduleScan(thread.id));
    this.bb.events.on('message.dispatched', ({ entry }) => this.scheduleScan(entry.threadId));
    this.bb.events.on('thread.archived', ({ thread }) => this.emitOnce({ type: 'missing', threadId: thread.id }));
    this.bb.events.on('thread.deleted', ({ thread }) => this.emitOnce({ type: 'missing', threadId: thread.id }));
    this.bb.events.on('turn.failed', (event) => this.emitOnce({ type: 'ended', threadId: event.threadId, requestId: event.requestId, turnId: event.turnId, outcome: 'failed', ...(event.errorInfo ? { error: event.errorInfo.providerCode ?? event.errorInfo.category } : {}) }));
  }

  private scheduleScan(threadId: string): void { if (this.acceptingEvents) void this.scanAndEmit(threadId); }

  private emitOnce(event: HostEvent): void {
    if (!this.acceptingEvents) return;
    const key = eventKey(event);
    if (this.emitted.has(key)) return;
    this.emitted.add(key);
    this.dispatchEvent(event);
  }

  private dispatchEvent(event: HostEvent): void {
    if (this.listeners.size === 0) {
      this.pendingEvents.push(event);
      return;
    }
    for (const listener of this.listeners) listener(event);
  }

  private isGenerationCurrent(generation?: number): boolean {
    return generation === undefined || (this.acceptingEvents && generation === this.eventGeneration);
  }

  private async readEventPage(threadId: string, cursor: number, generation?: number): Promise<ThreadRow[] | null> {
    if (!this.isGenerationCurrent(generation)) return null;
    const page = await this.bb.sdk.threads.events.list({ threadId, afterSeq: cursor, limit: EVENT_PAGE_SIZE, order: 'asc' });
    return this.isGenerationCurrent(generation) ? page : null;
  }

  private nextEventPageCursor(page: ThreadRow[], cursor: number): number {
    const next = page[page.length - 1]?.seq;
    if (next === undefined || next <= cursor) throw new Error('BB event pagination did not advance; absence is unproven.');
    return next;
  }

  private async readEvents(threadId: string, afterSeq = 0, generation?: number): Promise<ThreadRows> {
    const rows: ThreadRow[] = [];
    let cursor = afterSeq;
    while (true) {
      const page = await this.readEventPage(threadId, cursor, generation);
      if (page === null) return rows;
      rows.push(...page);
      if (page.length < EVENT_PAGE_SIZE) return rows;
      cursor = this.nextEventPageCursor(page, cursor);
    }
  }

  private correlateRows(threadId: string, rows: ThreadRows): Map<string, CorrelatedRequest> {
    const requests = new Map<string, CorrelatedRequest>();
    const turns = new Map<string, TurnObservation>();
    for (const row of rows) {
      if (row.threadId !== threadId) continue;
      this.recordRequestedRow(row, requests);
      this.recordAcceptedRow(row, requests);
      this.recordTurnRow(row, turns);
    }
    for (const request of requests.values()) this.emitRequestEvents(threadId, request, turns);
    return requests;
  }

  private recordRequestedRow(row: ThreadRow, requests: Map<string, CorrelatedRequest>): void {
    if (row.type !== 'client/turn/requested') return;
    const existing = requests.get(row.data.requestId);
    if (existing) { existing.ambiguous = true; return; }
    const operationKey = operationKeyFrom(row.data.input);
    requests.set(row.data.requestId, { requestId: row.data.requestId, requestSequence: row.seq, ...(operationKey ? { operationKey } : {}), turnId: null, ended: false });
  }

  private recordAcceptedRow(row: ThreadRow, requests: Map<string, CorrelatedRequest>): void {
    if (row.type !== 'turn/input/accepted') return;
    const request = requests.get(row.data.clientRequestId);
    const turnId = turnIdOf(row);
    if (!request || !turnId || row.seq <= request.requestSequence) return;
    if (request.turnId !== null && request.turnId !== turnId) { request.ambiguous = true; return; }
    request.turnId = turnId;
    request.acceptedSequence ??= row.seq;
  }

  private recordTurnRow(row: ThreadRow, turns: Map<string, TurnObservation>): void {
    if (row.type !== 'turn/started' && row.type !== 'turn/completed') return;
    const turnId = turnIdOf(row);
    if (!turnId) return;
    const turn = turns.get(turnId) ?? { startSequences: [], completions: [] };
    if (row.type === 'turn/started') turn.startSequences.push(row.seq);
    else turn.completions.push(row);
    turns.set(turnId, turn);
  }

  private emitRequestEvents(threadId: string, request: CorrelatedRequest, turns: Map<string, TurnObservation>): void {
    const { turnId, requestId, requestSequence, operationKey } = request;
    if (!turnId || request.ambiguous) return;
    const turn = turns.get(turnId);
    if (!turn) return;
    const identity = { threadId, turnId, requestId, requestSequence };
    if (turn.startSequences.length === 1 && turn.startSequences[0]! > requestSequence) {
      this.emitOnce({ type: 'started', ...identity, ...(operationKey ? { operationKey } : {}) });
    }
    if (turn.completions.length === 1) this.emitCompletedRequest(identity, request, turn.completions[0]!);
  }

  private emitCompletedRequest(identity: { threadId: string; turnId: string; requestId: string; requestSequence: number }, request: CorrelatedRequest, row: CompletedTurnRow): void {
    if (request.acceptedSequence === undefined || row.seq <= request.acceptedSequence) return;
    request.ended = true;
    const outcome = COMPLETED_OUTCOME_BY_STATUS[row.data.status];
    const error = row.data.error?.message;
    this.emitOnce({ type: 'ended', ...identity, outcome, ...(error ? { error } : {}) });
  }

  private async scanAndEmit(threadId: string): Promise<void> {
    const generation = this.eventGeneration;
    const scanKey = generation + ':' + threadId;
    const existing = this.scanInFlight.get(scanKey);
    if (existing) return existing;
    const operation = (async () => {
      try {
        const rows = await this.readEvents(threadId, 0, generation);
        if (this.isGenerationCurrent(generation)) this.correlateRows(threadId, rows);
      } catch { /* Event announcements are advisory; failed history reads prove nothing. */ }
    })();
    this.scanInFlight.set(scanKey, operation);
    try { await operation; } finally { this.scanInFlight.delete(scanKey); }
  }

  private persistedDeliveryProof(threadId: string, outbox: Outbox): NonNullable<Outbox['deliveryProof']> | null {
    const proof = outbox.deliveryProof;
    return proof && persistedProofMatchesThread(outbox, threadId, proof) ? proof : null;
  }

  private async exactRequestHistory(threadId: string, outbox: Outbox, proof: RequestSequenceProof): Promise<CorrelatedRequest | undefined> {
    const rows = await this.readEvents(threadId, outbox.cursorBefore);
    const source = rows.find((row): row is Extract<ThreadRow, { type: 'client/turn/requested' }> =>
      row.threadId === threadId && row.type === 'client/turn/requested' && row.seq === proof.messageSequence);
    if (!source) return undefined;
    const request = this.correlateRows(threadId, rows).get(source.data.requestId);
    return persistedRequestMatchesProof(request, proof) ? request : undefined;
  }

  private receiptFromPersistedProof(threadId: string, proof: ReconciliableProof, request?: CorrelatedRequest): DeliveryReceipt {
    const identity = persistedReceiptIdentity(proof, request);
    const boundProof = enrichPersistedRequestProof(proof, request);
    return { threadId, queueId: proof.kind === 'queue_effect' ? proof.queueId : null, ...identity, proof: boundProof };
  }

  private async operationHistory(threadId: string, outbox: Outbox, proof: ReconciliableProof): Promise<{ receipt: DeliveryReceipt | null; ended: boolean }> {
    if (proof.kind === 'queue_effect') return { receipt: this.receiptFromPersistedProof(threadId, proof), ended: false };
    const request = await this.exactRequestHistory(threadId, outbox, proof);
    return { receipt: this.receiptFromPersistedProof(threadId, proof, request), ended: request?.ended ?? false };
  }

  async inspectThread(threadId: string): Promise<ThreadInfo> {
    const before = await this.readThreadAvailability(threadId);
    if (before.status === 'missing') return before;
    // SDK 0.6.255 returns the complete live queue array; there is no pagination argument.
    const queue = await this.bb.sdk.threads.queuedMessages.list({ threadId });
    if (!Array.isArray(queue)) throw new Error('SDK queue visibility is incomplete.');
    const after = await this.readThreadAvailability(threadId);
    const stable = sameAvailabilitySnapshot(before, after);
    return { ...after, pendingDelivery: queue.length > 0 || !stable };
  }

  private async readThreadAvailability(threadId: string): Promise<ThreadInfo> {
    let thread;
    try { thread = await this.bb.sdk.threads.get({ threadId }); }
    catch (error) {
      if (isNotFound(error)) return { id: threadId, projectId: '', environmentId: null, status: 'missing', cursor: 0 };
      throw error;
    }
    const latest = await this.bb.sdk.threads.events.list({ threadId, order: 'desc', limit: 1 });
    return { id: thread.id, projectId: thread.projectId, environmentId: thread.environmentId, status: mapStatus(thread.status, thread.archivedAt), cursor: latest[0]?.seq ?? 0 };
  }

  async deliver(request: DeliveryRequest): Promise<DeliveryReceipt> {
    const text = withMarker(request.text, request.operationKey);
    if (!request.threadId) return this.deliverSpawned(request, text);
    return this.deliverToExistingThread(request, request.threadId, text);
  }

  private async deliverSpawned(request: DeliveryRequest, text: string): Promise<DeliveryReceipt> {
    if (!request.member) throw new Error('Cannot spawn a worker thread without a member configuration.');
    const environmentId = request.member.environmentId ?? request.team.environmentId;
    const thread = await this.bb.sdk.threads.spawn({
      projectId: request.team.projectId,
      providerId: request.member.provider,
      model: request.member.model,
      reasoningLevel: request.member.reasoning,
      permissionMode: request.member.permissionMode === 'write' ? 'accept-edits' : 'auto',
      environment: { type: 'reuse', environmentId },
      origin: 'plugin',
      originPluginId: this.bb.pluginId,
      pluginMetadata: { operationKey: request.operationKey, teamId: request.team.id, memberId: request.member.id },
      parentThreadId: request.team.originThreadId,
      prompt: text,
    });
    const proof = await this.spawnRequestProof(thread.id, text);
    return { threadId: thread.id, queueId: null, requestId: null, turnId: null, proof };
  }

  private async spawnRequestProof(threadId: string, text: string): Promise<NativeDeliveryProof> {
    const fallback: NativeDeliveryProof = { kind: 'thread_identity', threadId };
    try {
      const rows = await this.readEvents(threadId);
      if (!isInitialSpawnRequest(rows[0], threadId, this.bb.pluginId, text)) return fallback;
      this.correlateRows(threadId, rows);
      return { kind: 'request_sequence', threadId, messageSequence: 1 };
    } catch { return fallback; }
  }

  private existingThreadSendArgs(request: DeliveryRequest, threadId: string, text: string): Parameters<BbPluginApi['sdk']['threads']['send']>[0] {
    return {
      threadId,
      input: [{ type: 'text', text, mentions: [] }],
      mode: request.mode === 'steer' ? 'steer' : 'queue-if-active',
      originPluginId: this.bb.pluginId,
      senderThreadId: request.team.originThreadId,
      ...(request.member ? { model: request.member.model, reasoningLevel: request.member.reasoning, permissionMode: request.member.permissionMode === 'write' ? 'accept-edits' : 'auto' } : {}),
    };
  }

  private async deliverToExistingThread(request: DeliveryRequest, threadId: string, text: string): Promise<DeliveryReceipt> {
    const result = await this.bb.sdk.threads.send(this.existingThreadSendArgs(request, threadId, text));
    if (result.delivery === 'queued') {
      const queueId = result.queuedMessage.id;
      return { threadId, queueId, requestId: null, turnId: null, proof: { kind: 'queue_effect', threadId, queueId } };
    }
    const proof: NativeDeliveryProof = result.messageSequence === null
      ? { kind: 'send_ack', threadId }
      : { kind: 'request_sequence', threadId, messageSequence: result.messageSequence };
    return { threadId, queueId: null, requestId: null, turnId: null, proof };
  }

  async reconcile(outbox: Outbox): Promise<Reconciliation> {
    const target = await this.resolveReconciliationTarget(outbox);
    if ('status' in target) return target;
    return this.reconcileTarget(outbox, target);
  }

  private resolveReconciliationTarget(outbox: Outbox): ReconciliationTarget | Reconciliation {
    const threadId = outbox.threadId;
    if (!threadId) return { status: 'unknown', reason: 'No persisted native request-sequence or queue-row receipt identifies this delivery; thread identity, metadata, and operation-key candidates are not authoritative.' };
    const proof = this.persistedDeliveryProof(threadId, outbox);
    if (proof && isReconciliableProof(proof)) return { threadId, proof };
    return { status: 'unknown', reason: 'No persisted native request-sequence or queue-row receipt identifies this delivery; thread identity, metadata, and operation-key candidates are not authoritative.' };
  }

  private async reconcileTarget(outbox: Outbox, target: ReconciliationTarget): Promise<Reconciliation> {
    try {
      const history = await this.operationHistory(target.threadId, outbox, target.proof);
      if (history.receipt) return { status: 'delivered', receipt: history.receipt, ended: history.ended };
      return { status: 'unknown', reason: 'No persisted SDK receipt matches this operation; empty history cannot prove absence.' };
    } catch (error) {
      return { status: 'unknown', reason: error instanceof Error ? error.message : 'BB history reconciliation failed.' };
    }
  }

  async cancel(_attempt: Attempt): Promise<'unsupported'> {
      // BB's threads.stop accepts only threadId, so it could stop another exact turn.
      return 'unsupported';
    }

  subscribe(listener: (event: HostEvent) => void): () => void {
      this.acceptingEvents = true;
      this.listeners.add(listener);
      for (const event of this.pendingEvents.splice(0)) listener(event);
      return () => {
        this.listeners.delete(listener);
        if (this.listeners.size === 0) {
          this.acceptingEvents = false;
          this.eventGeneration += 1;
          this.pendingEvents.length = 0;
        }
      };
    }

  publish(teamId: string, cursor: number): void {
      this.bb.realtime.publish('agent-teams', { teamId, cursor });
    }

  async verifyArtifact(artifact: Artifact, member: Member): Promise<boolean> {
    const reference = pinnedArtifactReference(artifact, member);
    if (!reference) return false;
    try { return await this.verifyPinnedArtifact(reference); }
    catch { return false; }
  }

  private async verifyPinnedArtifact(reference: PinnedArtifactReference): Promise<boolean> {
    const environment = await this.bb.sdk.environments.get({ environmentId: reference.environmentId });
    if (!isReadyProofEnvironment(environment, reference.environmentId)) return false;
    const repositories = await this.bb.sdk.environments.experimental_repos({ environmentId: reference.environmentId });
    if (!hasExactRepositoryRoot(repositories, reference.rootPath)) return false;
    const proof = await this.bb.sdk.files.read({ hostId: environment.hostId, path: reference.absolutePath, rootPath: reference.rootPath, ref: reference.ref });
    return hasPinnedFileContent(proof, reference.absolutePath);
  }
}

function createBbHostUncached(bb: BbPluginApi): HostPort {
  return new BbSdkAdapter(bb);
}


const hostsByApi = new WeakMap<BbPluginApi, HostPort>();

export function createBbHost(bb: BbPluginApi): HostPort {
  const existing = hostsByApi.get(bb);
  if (existing) return existing;
  const host = createBbHostUncached(bb);
  hostsByApi.set(bb, host);
  return host;
}
