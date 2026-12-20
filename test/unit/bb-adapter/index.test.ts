import { describe, expect, it } from 'vitest';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { DeliveryRequest, HostEvent } from '../../../src/contracts/ports.js';
import type { NativeDeliveryProof, Outbox } from '../../../src/contracts/model.js';
import { createBbHost } from '../../../src/bb-adapter/index.js';
import { artifact, attempt, member, team } from '../../fixtures/state.js';

const marker = '[bb-agent-teams operationKey=op-1]';

function outbox(overrides: Partial<Outbox> = {}): Outbox {
  return { id: 'outbox', teamId: 'team', kind: 'assignment', recipientId: 'member', attemptId: 'attempt', taskId: 'task', eventId: null, operationKey: 'op-1', text: 'assign', status: 'sending', threadId: 'fox-thread', queueId: null, requestId: null, cursorBefore: 0, createdAt: 1, error: null, leaseToken: 'lease', ...overrides };
}

function eventRow(seq: number, type: string, scope: unknown, data: unknown): unknown {
  return { id: 'event-' + seq, threadId: 'fox-thread', seq, type, scope, data, createdAt: seq };
}

function fakeBb(options: { history?: unknown[]; queue?: unknown; sendResult?: unknown; spawnedId?: string; metadata?: unknown; metadataError?: unknown; eventListError?: unknown; threadRows?: unknown[]; threadStatus?: string; archivedAt?: number | null; getError?: unknown; beforeEventPage?: (afterSeq: number) => Promise<void>; acceptedRef?: string; repoRoot?: string; hostId?: string; environmentId?: string; environmentStatus?: string; hostLifecycle?: string; reposTruncated?: boolean; readFailure?: unknown; readSha256?: string; readResponse?: unknown } = {}) {
  const handlers = new Map<string, (payload: any) => void>();
  const calls: { send?: any; spawn?: any; eventPages: number[]; registrations: string[]; published: Array<{ channel: string; payload: unknown }>; environmentGets: string[]; repoGets: string[]; fileReads: any[] } = { eventPages: [], registrations: [], published: [], environmentGets: [], repoGets: [], fileReads: [] };
  const history = options.history ?? [];
  const api = {
    pluginId: 'agent-teams',
    sdk: {
      threads: {
        events: { list: async ({ afterSeq = 0, limit = 100, order }: any) => {
          calls.eventPages.push(afterSeq);
          await options.beforeEventPage?.(afterSeq);
          if (options.eventListError) throw options.eventListError;
          const sorted = [...history].sort((a: any, b: any) => order === 'desc' ? b.seq - a.seq : a.seq - b.seq);
          return sorted.filter((row: any) => order === 'desc' ? row.seq > 0 : row.seq > afterSeq).slice(0, limit);
        } },
        get: async ({ threadId }: any) => { if (options.getError) throw options.getError; return { id: threadId, projectId: 'project', environmentId: 'environment', status: options.threadStatus ?? 'idle', archivedAt: options.archivedAt ?? null }; },
        list: async ({ offset = 0, limit = 100 }: any) => (options.threadRows ?? []).slice(offset, offset + limit),
        experimental_listPluginMetadata: async () => { if (options.metadataError) throw options.metadataError; return options.metadata ?? { threads: [] }; },
        queuedMessages: { list: async () => options.queue ?? [] },
        send: async (args: unknown) => { calls.send = args; return options.sendResult ?? { ok: true, delivery: 'sent', messageSequence: 4 }; },
        spawn: async (args: unknown) => { calls.spawn = args; return { id: options.spawnedId ?? 'spawned-thread', projectId: 'project', environmentId: 'environment', status: 'active', archivedAt: null }; },
      },
      environments: {
        get: async ({ environmentId }: any) => { calls.environmentGets.push(environmentId); return { id: options.environmentId ?? environmentId, projectId: 'project', hostId: options.hostId ?? 'bb-host', hostLifecycle: options.hostLifecycle ?? 'active', status: options.environmentStatus ?? 'ready' }; },
        experimental_repos: async ({ environmentId }: any) => { calls.repoGets.push(environmentId); const rootPath = options.repoRoot ?? '/workspace/repo'; return { repos: [{ label: 'Repo', path: rootPath, rootPath, source: 'main' }], truncated: options.reposTruncated ?? false }; },
      },
      files: {
        read: async (args: any) => { calls.fileReads.push(args); if (options.readFailure) throw options.readFailure; if (args.ref !== (options.acceptedRef ?? 'a'.repeat(40))) throw new Error('The requested revision is unavailable.'); return Object.hasOwn(options, 'readResponse') ? options.readResponse : { content: '', contentEncoding: 'utf8', mimeType: 'text/plain', path: args.path, sha256: options.readSha256 ?? 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', sizeBytes: 0 }; },
      },
    },
    events: { on: (name: string, handler: (payload: any) => void) => { calls.registrations.push(name); handlers.set(name, handler); } },
    realtime: { publish: (channel: string, payload: unknown) => { calls.published.push({ channel, payload }); } },
  } as unknown as BbPluginApi;
  return { api, handlers, calls };
}

function request(overrides: Partial<DeliveryRequest> = {}): DeliveryRequest {
  const worker = member({ threadId: 'fox-thread' });
  return { operationKey: 'op-1', text: 'assignment text', team: team(), member: worker, threadId: worker.threadId, mode: 'enqueue', cursorBefore: 0, ...overrides };
}

describe('BB SDK adapter', () => {
  it('registers one SDK handler set per BB API handle and suppresses stale callbacks after disposal', async () => {
    const fake = fakeBb();
    const first = createBbHost(fake.api);
    const again = createBbHost(fake.api);
    const unsubscribe = first.subscribe(() => {});
    unsubscribe();
    const replacement = fakeBb();
    const afterReload = createBbHost(replacement.api);

    expect(again).toBe(first);
    expect(fake.calls.registrations).toEqual(['thread.created', 'thread.active', 'thread.idle', 'thread.failed', 'experimental_thread.events', 'message.dispatched', 'thread.archived', 'thread.deleted', 'turn.failed']);
    expect(afterReload).not.toBe(first);
    expect(replacement.calls.registrations).toEqual(fake.calls.registrations);
    fake.handlers.get('thread.idle')?.({ thread: { id: 'fox-thread' }, lastAssistantText: null });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fake.calls.eventPages).toHaveLength(0);
  });

  it('replays lifecycle events observed before the host subscribes', () => {
    const fake = fakeBb();
    const host = createBbHost(fake.api);

    fake.handlers.get('turn.failed')?.({ threadId: 'fox-thread', requestId: 'request-1', turnId: 'turn-1', errorInfo: null, inputAccepted: false, rateLimits: null, attemptNumber: 1, originPluginId: 'agent-teams' });
    fake.handlers.get('thread.archived')?.({ thread: { id: 'fox-thread' } });

    const events: HostEvent[] = [];
    host.subscribe((event) => events.push(event));

    expect(events).toEqual([
      { type: 'ended', threadId: 'fox-thread', requestId: 'request-1', turnId: 'turn-1', outcome: 'failed' },
      { type: 'missing', threadId: 'fox-thread' },
    ]);
  });

  it('creates a worker thread with persisted operation metadata and the stable marker', async () => {
    const fake = fakeBb();
    const host = createBbHost(fake.api);

    const receipt = await host.deliver(request({ threadId: null, member: member({ threadId: null }) }));

    expect(receipt.threadId).toBe('spawned-thread');
    expect(fake.calls.spawn).toMatchObject({ origin: 'plugin', originPluginId: 'agent-teams', environment: { type: 'reuse', environmentId: 'environment' }, pluginMetadata: { operationKey: 'op-1' } });
    expect(fake.calls.spawn.prompt).toContain(marker);
  });

  it.each([
    ['foreign plugin', { originPluginId: 'other' }],
    ['non-spawn request', { source: 'message' }],
    ['different prompt', { input: [{ type: 'text', text: 'different' }] }],
    ['non-initial sequence', { seq: 2 }],
  ])('does not trust a spawned request with %s', async (_label, change) => {
    const data = { source: 'spawn', originPluginId: 'agent-teams', target: { kind: 'thread-start' }, input: [{ type: 'text', text: 'assignment text\n\n' + marker }], ...change };
    const seq = 'seq' in change ? Number(change.seq) : 1;
    const history = [{ id: 'event-1', threadId: 'spawned-thread', seq, type: 'client/turn/requested', scope: { kind: 'thread' }, data, createdAt: 1 }];
    const host = createBbHost(fakeBb({ history }).api);
    const receipt = await host.deliver(request({ threadId: null, member: member({ threadId: null }) }));
    expect(receipt.proof).toEqual({ kind: 'thread_identity', threadId: 'spawned-thread' });
  });

  it('uses BB queue-if-active and returns the exact queued row id', async () => {
    const fake = fakeBb({ sendResult: { ok: true, delivery: 'queued', queuedMessage: { id: 'queued-1', text: marker } }, queue: [{ id: 'queued-1', text: marker }] });
    const host = createBbHost(fake.api);

    const receipt = await host.deliver(request());

    expect(fake.calls.send.mode).toBe('queue-if-active');
    expect(fake.calls.send.input[0].text).toContain(marker);
    expect(receipt).toEqual({ threadId: 'fox-thread', queueId: 'queued-1', requestId: null, turnId: null, proof: { kind: 'queue_effect', threadId: 'fox-thread', queueId: 'queued-1' } });
  });

  it('omits member execution overrides for an explicit steer', async () => {
    const fake = fakeBb({ sendResult: { ok: true, delivery: 'sent', messageSequence: 4 } });
    const host = createBbHost(fake.api);

    const receipt = await host.deliver(request({ mode: 'steer', member: null }));

    expect(fake.calls.send).toMatchObject({ threadId: 'fox-thread', mode: 'steer', senderThreadId: 'captain-thread' });
    expect(fake.calls.send).not.toHaveProperty('model');
    expect(fake.calls.send).not.toHaveProperty('permissionMode');
    expect(receipt).toEqual({ threadId: 'fox-thread', queueId: null, requestId: null, turnId: null, proof: { kind: 'request_sequence', threadId: 'fox-thread', messageSequence: 4 } });
  });

  it('labels a direct send without messageSequence as acknowledgement-only evidence', async () => {
    const fake = fakeBb({ sendResult: { ok: true, delivery: 'sent', messageSequence: null } });
    const host = createBbHost(fake.api);

    const receipt = await host.deliver(request());

    expect(receipt).toEqual({ threadId: 'fox-thread', queueId: null, requestId: null, turnId: null, proof: { kind: 'send_ack', threadId: 'fox-thread' } });
  });

  it('keeps an unreceipted no-match unknown without trusting history or queue candidates', async () => {
    const history = Array.from({ length: 101 }, (_, index) => eventRow(index + 1, 'thread/name/updated', { kind: 'thread' }, { providerThreadId: 'provider-1', threadName: 'other' }));
    const fake = fakeBb({ history, queue: [] });
    const host = createBbHost(fake.api);

    const result = await host.reconcile(outbox());

    expect(result.status).toBe('unknown');
    expect(fake.calls.eventPages).toEqual([]);
  });

  it('keeps spawn unknown when a unique copied-metadata candidate has no SDK receipt', async () => {
    const fake = fakeBb({ threadRows: [{ id: 'spawned-thread' }], metadata: { threads: [{ threadId: 'spawned-thread', metadata: { operationKey: 'op-1', teamId: 'team' } }] } });
    const host = createBbHost(fake.api);

    const result = await host.reconcile(outbox({ threadId: null }));

    expect(result.status).toBe('unknown');
  });

  it('keeps spawn ambiguity unknown when no metadata match exists', async () => {
    const fake = fakeBb();
    const host = createBbHost(fake.api);

    const result = await host.reconcile(outbox({ threadId: null }));

    expect(result.status).toBe('unknown');
    expect(fake.calls.eventPages).toEqual([]);
  });

  it('keeps queue reconciliation unknown when only a copied operationKey marker matches', async () => {
    const fake = fakeBb({ queue: [{ id: 'queued-recovery', text: marker }] });
    const host = createBbHost(fake.api);

    const result = await host.reconcile(outbox());

    expect(result.status).toBe('unknown');
    expect(fake.calls.send).toBeUndefined();
    expect(fake.calls.spawn).toBeUndefined();
  });

  it('keeps spawn unknown when plugin metadata is unavailable and no SDK receipt exists', async () => {
    const fake = fakeBb({ threadRows: [{ id: 'spawned-thread' }], metadataError: new Error('metadata unavailable') });
    const host = createBbHost(fake.api);

    const result = await host.reconcile(outbox({ threadId: null }));

    expect(result.status).toBe('unknown');
    expect(fake.calls.send).toBeUndefined();
    expect(fake.calls.spawn).toBeUndefined();
  });

  it('keeps existing-thread reconciliation unknown when event history fails', async () => {
    const fake = fakeBb({ eventListError: new Error('history unavailable') });
    const host = createBbHost(fake.api);

    const result = await host.reconcile(outbox({ requestId: 'request-1', deliveryProof: { kind: 'request_sequence', threadId: 'fox-thread', messageSequence: 4 } }));

    expect(result).toEqual({ status: 'unknown', reason: 'history unavailable' });
    expect(fake.calls.send).toBeUndefined();
    expect(fake.calls.spawn).toBeUndefined();
  });

  it('joins history only at the exact persisted request sequence, not a copied marker candidate', async () => {
    const history = [
      eventRow(1, 'client/turn/requested', { kind: 'thread' }, { requestId: 'copied-request', input: [{ type: 'text', text: marker }] }),
      eventRow(2, 'turn/input/accepted', { kind: 'turn', turnId: 'copied-turn' }, { providerThreadId: 'provider-1', clientRequestId: 'copied-request' }),
      eventRow(3, 'turn/completed', { kind: 'turn', turnId: 'copied-turn' }, { status: 'completed', providerThreadId: 'provider-1' }),
      eventRow(4, 'client/turn/requested', { kind: 'thread' }, { requestId: 'native-request', input: [{ type: 'text', text: marker }] }),
      eventRow(5, 'turn/input/accepted', { kind: 'turn', turnId: 'native-turn' }, { providerThreadId: 'provider-1', clientRequestId: 'native-request' }),
      eventRow(6, 'turn/completed', { kind: 'turn', turnId: 'native-turn' }, { status: 'completed', providerThreadId: 'provider-1' }),
    ];
    const fake = fakeBb({ history });
    const host = createBbHost(fake.api);
    const proof = { kind: 'request_sequence', threadId: 'fox-thread', messageSequence: 4 } satisfies NativeDeliveryProof;

    const result = await host.reconcile(outbox({ requestId: null, deliveryProof: proof }));

    expect(result).toEqual({ status: 'delivered', receipt: { threadId: 'fox-thread', queueId: null, requestId: 'native-request', turnId: 'native-turn', proof: { ...proof, requestId: 'native-request', turnId: 'native-turn' } }, ended: true });
    expect(fake.calls.eventPages).toEqual([0]);
  });

  it('paginates event history before resolving the exact persisted native request', async () => {
    const history: unknown[] = Array.from({ length: 100 }, (_, index) => eventRow(index + 1, 'thread/name/updated', { kind: 'thread' }, { providerThreadId: 'provider-1', threadName: 'other' }));
    history.push(
      eventRow(101, 'client/turn/requested', { kind: 'thread' }, { requestId: 'native-request', input: [{ type: 'text', text: marker }] }),
      eventRow(102, 'turn/input/accepted', { kind: 'turn', turnId: 'native-turn' }, { providerThreadId: 'provider-1', clientRequestId: 'native-request' }),
      eventRow(103, 'turn/completed', { kind: 'turn', turnId: 'native-turn' }, { status: 'completed', providerThreadId: 'provider-1' }),
    );
    const fake = fakeBb({ history });
    const host = createBbHost(fake.api);
    const proof = { kind: 'request_sequence', threadId: 'fox-thread', messageSequence: 101 } satisfies NativeDeliveryProof;

    const result = await host.reconcile(outbox({ requestId: null, deliveryProof: proof }));

    expect(result).toEqual({ status: 'delivered', receipt: { threadId: 'fox-thread', queueId: null, requestId: 'native-request', turnId: 'native-turn', proof: { ...proof, requestId: 'native-request', turnId: 'native-turn' } }, ended: true });
    expect(fake.calls.eventPages).toEqual([0, 100]);
  });

  it('recovers turn completion only for the exact persisted native request id', async () => {
    const history = [
      eventRow(1, 'client/turn/requested', { kind: 'thread' }, { requestId: 'native-request', input: [{ type: 'text', text: marker }] }),
      eventRow(2, 'turn/input/accepted', { kind: 'turn', turnId: 'native-turn' }, { providerThreadId: 'provider-1', clientRequestId: 'native-request' }),
      eventRow(3, 'turn/completed', { kind: 'turn', turnId: 'native-turn' }, { status: 'completed', providerThreadId: 'provider-1' }),
    ];
    const fake = fakeBb({ history });
    const host = createBbHost(fake.api);
    const proof = { kind: 'request_sequence', threadId: 'fox-thread', messageSequence: 1 } satisfies NativeDeliveryProof;

    const result = await host.reconcile(outbox({ requestId: null, deliveryProof: proof }));

    expect(result).toEqual({ status: 'delivered', receipt: { threadId: 'fox-thread', queueId: null, requestId: 'native-request', turnId: 'native-turn', proof: { ...proof, requestId: 'native-request', turnId: 'native-turn' } }, ended: true });
    expect(fake.calls.eventPages).toEqual([0]);
  });

  it('reconstructs queue-effect receipts without inventing a worker request or turn', async () => {
    const fake = fakeBb();
    const host = createBbHost(fake.api);
    const proof = { kind: 'queue_effect', threadId: 'fox-thread', queueId: 'queue-7' } satisfies NativeDeliveryProof;

    const result = await host.reconcile(outbox({ threadId: 'fox-thread', queueId: 'queue-7', deliveryProof: proof }));

    expect(result).toEqual({ status: 'delivered', receipt: { threadId: 'fox-thread', queueId: 'queue-7', requestId: null, turnId: null, proof }, ended: false });
    expect(fake.calls.eventPages).toEqual([]);
  });

  it.each([
    { binding: 'request id', requestId: 'stale-request', turnId: 'native-turn' },
    { binding: 'turn id', requestId: 'native-request', turnId: 'stale-turn' },
  ])('does not enrich a direct sequence proof from mismatched persisted $binding', async ({ requestId, turnId }) => {
    const history = [
      eventRow(4, 'client/turn/requested', { kind: 'thread' }, { requestId: 'native-request', input: [{ type: 'text', text: marker }] }),
      eventRow(5, 'turn/input/accepted', { kind: 'turn', turnId: 'native-turn' }, { providerThreadId: 'provider-1', clientRequestId: 'native-request' }),
      eventRow(6, 'turn/completed', { kind: 'turn', turnId: 'native-turn' }, { status: 'completed', providerThreadId: 'provider-1' }),
    ];
    const fake = fakeBb({ history });
    const host = createBbHost(fake.api);
    const proof = { kind: 'request_sequence', threadId: 'fox-thread', messageSequence: 4, requestId, turnId } satisfies NativeDeliveryProof;

    const result = await host.reconcile(outbox({ requestId, deliveryProof: proof }));

    expect(result).toEqual({ status: 'delivered', receipt: { threadId: 'fox-thread', queueId: null, requestId, turnId, proof }, ended: false });
  });

  it('does not infer an exact turn end from thread.idle without correlated history', async () => {
    const history = [eventRow(1, 'client/turn/requested', { kind: 'thread' }, { requestId: 'request-1', input: [{ type: 'text', text: marker }] })];
    const fake = fakeBb({ history });
    const host = createBbHost(fake.api);
    const events: HostEvent[] = [];
    host.subscribe((event) => events.push(event));

    fake.handlers.get('thread.idle')?.({ thread: { id: 'fox-thread' }, lastAssistantText: 'done' });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(events.some((event) => event.type === 'ended')).toBe(false);
  });

  it('correlates turn completion to the exact persisted request id', async () => {
    const history = [
      eventRow(1, 'client/turn/requested', { kind: 'thread' }, { requestId: 'request-1', input: [{ type: 'text', text: marker }] }),
      eventRow(2, 'turn/started', { kind: 'turn', turnId: 'turn-1' }, { providerThreadId: 'provider-1' }),
      eventRow(3, 'turn/input/accepted', { kind: 'turn', turnId: 'turn-1' }, { providerThreadId: 'provider-1', clientRequestId: 'request-1' }),
      eventRow(4, 'turn/completed', { kind: 'turn', turnId: 'turn-1' }, { status: 'completed', providerThreadId: 'provider-1' }),
    ];
    const fake = fakeBb({ history });
    const host = createBbHost(fake.api);
    const events: HostEvent[] = [];
    host.subscribe((event) => events.push(event));

    fake.handlers.get('thread.idle')?.({ thread: { id: 'fox-thread' }, lastAssistantText: 'done' });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(events).toContainEqual({ type: 'ended', threadId: 'fox-thread', requestId: 'request-1', turnId: 'turn-1', requestSequence: 1, outcome: 'completed' });
    expect(events).toContainEqual({ type: 'started', threadId: 'fox-thread', requestId: 'request-1', turnId: 'turn-1', requestSequence: 1, operationKey: 'op-1' });
  });

  it('maps every BB terminal turn status to its correlated host outcome', async () => {
    const turns = [
      { requestId: 'request-completed', turnId: 'turn-completed', status: 'completed' },
      { requestId: 'request-interrupted', turnId: 'turn-interrupted', status: 'interrupted' },
      { requestId: 'request-failed', turnId: 'turn-failed', status: 'failed', error: { message: 'provider unavailable' } },
    ];
    const history: unknown[] = [];
    let seq = 1;
    for (const turn of turns) {
      history.push(eventRow(seq++, 'client/turn/requested', { kind: 'thread' }, { requestId: turn.requestId, input: [{ type: 'text', text: marker }] }));
      history.push(eventRow(seq++, 'turn/input/accepted', { kind: 'turn', turnId: turn.turnId }, { providerThreadId: 'provider-1', clientRequestId: turn.requestId }));
      history.push(eventRow(seq++, 'turn/started', { kind: 'turn', turnId: turn.turnId }, { providerThreadId: 'provider-1' }));
      history.push(eventRow(seq++, 'turn/completed', { kind: 'turn', turnId: turn.turnId }, { status: turn.status, providerThreadId: 'provider-1', ...('error' in turn ? { error: turn.error } : {}) }));
    }
    const fake = fakeBb({ history });
    const host = createBbHost(fake.api);
    const events: HostEvent[] = [];
    host.subscribe((event) => events.push(event));

    fake.handlers.get('thread.idle')?.({ thread: { id: 'fox-thread' }, lastAssistantText: null });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(events.filter((event) => event.type === 'ended')).toEqual([
      { type: 'ended', threadId: 'fox-thread', requestId: 'request-completed', turnId: 'turn-completed', requestSequence: 1, outcome: 'completed' },
      { type: 'ended', threadId: 'fox-thread', requestId: 'request-interrupted', turnId: 'turn-interrupted', requestSequence: 5, outcome: 'cancelled' },
      { type: 'ended', threadId: 'fox-thread', requestId: 'request-failed', turnId: 'turn-failed', requestSequence: 9, outcome: 'failed', error: 'provider unavailable' },
    ]);
  });

  it('deduplicates repeated idle notifications for the same correlated turn', async () => {
    const history = [
      eventRow(1, 'client/turn/requested', { kind: 'thread' }, { requestId: 'request-1', input: [{ type: 'text', text: marker }] }),
      eventRow(2, 'turn/input/accepted', { kind: 'turn', turnId: 'turn-1' }, { providerThreadId: 'provider-1', clientRequestId: 'request-1' }),
      eventRow(3, 'turn/started', { kind: 'turn', turnId: 'turn-1' }, { providerThreadId: 'provider-1' }),
      eventRow(4, 'turn/completed', { kind: 'turn', turnId: 'turn-1' }, { status: 'completed', providerThreadId: 'provider-1' }),
    ];
    const fake = fakeBb({ history });
    const host = createBbHost(fake.api);
    const events: HostEvent[] = [];
    host.subscribe((event) => events.push(event));

    fake.handlers.get('thread.idle')?.({ thread: { id: 'fox-thread' }, lastAssistantText: 'done' });
    fake.handlers.get('thread.idle')?.({ thread: { id: 'fox-thread' }, lastAssistantText: 'done' });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(events.filter((event) => event.type === 'started')).toHaveLength(1);
    expect(events.filter((event) => event.type === 'ended')).toHaveLength(1);
    expect(events.findIndex((event) => event.type === 'started')).toBeLessThan(events.findIndex((event) => event.type === 'ended'));
  });

  it('does no history work after its final subscriber disposes', async () => {
    const fake = fakeBb();
    const host = createBbHost(fake.api);
    const unsubscribe = host.subscribe(() => {});
    unsubscribe();

    fake.handlers.get('thread.idle')?.({ thread: { id: 'fox-thread' }, lastAssistantText: null });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(fake.calls.eventPages).toHaveLength(0);
  });

  it('stops an in-flight history scan when its final subscriber disposes', async () => {
    let releasePage: () => void = () => {};
    let signalPageStarted: () => void = () => {};
    const pageStarted = new Promise<void>((resolve) => { signalPageStarted = resolve; });
    const pageGate = new Promise<void>((resolve) => { releasePage = resolve; });
    const history = [
      eventRow(1, 'client/turn/requested', { kind: 'thread' }, { requestId: 'request-1', input: [{ type: 'text', text: marker }] }),
      eventRow(2, 'turn/started', { kind: 'turn', turnId: 'turn-1' }, { providerThreadId: 'provider-1' }),
      eventRow(3, 'turn/input/accepted', { kind: 'turn', turnId: 'turn-1' }, { providerThreadId: 'provider-1', clientRequestId: 'request-1' }),
      eventRow(4, 'turn/completed', { kind: 'turn', turnId: 'turn-1' }, { status: 'completed', providerThreadId: 'provider-1' }),
      ...Array.from({ length: 196 }, (_, index) => eventRow(index + 5, 'turn/started', { kind: 'turn', turnId: 'filler-' + index }, { providerThreadId: 'provider-1' })),
    ];
    const fake = fakeBb({ history, beforeEventPage: async (afterSeq) => { if (afterSeq === 0) { signalPageStarted(); await pageGate; } } });
    const host = createBbHost(fake.api);
    const events: HostEvent[] = [];
    const unsubscribe = host.subscribe((event) => events.push(event));

    fake.handlers.get('thread.idle')?.({ thread: { id: 'fox-thread' }, lastAssistantText: null });
    await pageStarted;
    unsubscribe();
    releasePage();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(fake.calls.eventPages).toEqual([0]);
    expect(events).toEqual([]);
  });

  it('starts fresh history work after resubscribe while an old scan is pending', async () => {
    let releaseFirstPage: () => void = () => {};
    let signalFirstPage: () => void = () => {};
    const firstPageStarted = new Promise<void>((resolve) => { signalFirstPage = resolve; });
    const firstPageGate = new Promise<void>((resolve) => { releaseFirstPage = resolve; });
    let holdFirstPage = true;
    const history = [
      eventRow(1, 'client/turn/requested', { kind: 'thread' }, { requestId: 'request-1', input: [{ type: 'text', text: marker }] }),
      eventRow(2, 'turn/started', { kind: 'turn', turnId: 'turn-1' }, { providerThreadId: 'provider-1' }),
      eventRow(3, 'turn/input/accepted', { kind: 'turn', turnId: 'turn-1' }, { providerThreadId: 'provider-1', clientRequestId: 'request-1' }),
      eventRow(4, 'turn/completed', { kind: 'turn', turnId: 'turn-1' }, { status: 'completed', providerThreadId: 'provider-1' }),
    ];
    const fake = fakeBb({ history, beforeEventPage: async (afterSeq) => {
      if (afterSeq === 0 && holdFirstPage) { holdFirstPage = false; signalFirstPage(); await firstPageGate; }
    } });
    const host = createBbHost(fake.api);
    const disposedEvents: HostEvent[] = [];
    const unsubscribe = host.subscribe((event) => disposedEvents.push(event));

    fake.handlers.get('thread.idle')?.({ thread: { id: 'fox-thread' }, lastAssistantText: null });
    await firstPageStarted;
    unsubscribe();
    const currentEvents: HostEvent[] = [];
    host.subscribe((event) => currentEvents.push(event));
    fake.handlers.get('thread.idle')?.({ thread: { id: 'fox-thread' }, lastAssistantText: null });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(fake.calls.eventPages).toEqual([0, 0]);
    expect(currentEvents.filter((event) => event.type === 'ended')).toHaveLength(1);
    releaseFirstPage();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fake.calls.eventPages).toEqual([0, 0]);
    expect(currentEvents.filter((event) => event.type === 'ended')).toHaveLength(1);
    expect(disposedEvents).toEqual([]);
  });

  it('maps busy and archived BB thread metadata into host status', async () => {
    const busy = createBbHost(fakeBb({ threadStatus: 'active', history: [eventRow(7, 'thread/name/updated', { kind: 'thread' }, { providerThreadId: 'provider-1', threadName: 'Fox' })] }).api);
    const archived = createBbHost(fakeBb({ threadStatus: 'idle', archivedAt: 123 }).api);

    await expect(busy.inspectThread('fox-thread')).resolves.toMatchObject({ status: 'busy', cursor: 7 });
    await expect(archived.inspectThread('fox-thread')).resolves.toMatchObject({ status: 'archived' });
  });

  it('maps BB not-found and propagates other thread lookup failures', async () => {
    const missing = createBbHost(fakeBb({ getError: Object.assign(new Error('gone'), { status: 404 }) }).api);
    const failed = createBbHost(fakeBb({ getError: new Error('SDK unavailable') }).api);

    await expect(missing.inspectThread('gone')).resolves.toMatchObject({ status: 'missing' });
    await expect(failed.inspectThread('fox-thread')).rejects.toThrow('SDK unavailable');
  });

  it('proves a SHA by reading the exact file at the exact revision in the member environment', async () => {
    const fake = fakeBb();
    const host = createBbHost(fake.api);
    const pinned = artifact({ resource: '/workspace/repo', path: 'src/main.ts' });

    await expect(host.verifyArtifact(pinned, member({ permissionMode: 'read' }))).resolves.toBe(true);

    expect(fake.calls.environmentGets).toEqual(['environment']);
    expect(fake.calls.repoGets).toEqual(['environment']);
    expect(fake.calls.fileReads).toEqual([{ hostId: 'bb-host', path: '/workspace/repo/src/main.ts', rootPath: '/workspace/repo', ref: 'a'.repeat(40) }]);
  });

  it('rejects an opaque immutable reference because no SDK proof route exists', async () => {
    const fake = fakeBb();
    const host = createBbHost(fake.api);

    await expect(host.verifyArtifact(artifact({ kind: 'immutable' }), member({ permissionMode: 'read' }))).resolves.toBe(false);
    await expect(host.verifyArtifact(artifact({ value: 'not-a-full-sha' }), member({ permissionMode: 'read' }))).resolves.toBe(false);
    await expect(host.verifyArtifact(artifact({ resource: '/workspace/repo' }), member({ permissionMode: 'read', environmentId: '' }))).resolves.toBe(false);

    expect(fake.calls.fileReads).toHaveLength(0);
  });

  it('rejects a syntactically valid but unresolved SHA at the exact pinned ref', async () => {
    const fake = fakeBb();
    const host = createBbHost(fake.api);

    await expect(host.verifyArtifact(artifact({ value: 'b'.repeat(40), resource: '/workspace/repo' }), member({ permissionMode: 'read' }))).resolves.toBe(false);

    expect(fake.calls.fileReads).toHaveLength(1);
    expect(fake.calls.fileReads[0]).toMatchObject({ ref: 'b'.repeat(40), rootPath: '/workspace/repo' });
  });

  it('rejects missing proof paths and paths that escape the discovered repository root', async () => {
    const fake = fakeBb();
    const host = createBbHost(fake.api);
    const missingPath = artifact();
    delete missingPath.path;

    await expect(host.verifyArtifact(missingPath, member({ permissionMode: 'read' }))).resolves.toBe(false);
    await expect(host.verifyArtifact(artifact({ path: '../private.ts' }), member({ permissionMode: 'read' }))).resolves.toBe(false);
    const unsafePaths = ['/private.ts', 'C:\\private.ts', 'src\\main.ts', 'src//main.ts', 'src/.git/config', 'src/' + String.fromCharCode(0) + 'private.ts'];
    for (const path of unsafePaths) {
      await expect(host.verifyArtifact(artifact({ path }), member({ permissionMode: 'read' }))).resolves.toBe(false);
    }

    expect(fake.calls.fileReads).toHaveLength(0);
  });

  it('rejects a root that does not exactly match the member environment repository', async () => {
    const fake = fakeBb();
    const host = createBbHost(fake.api);

    await expect(host.verifyArtifact(artifact({ resource: '/workspace/other' }), member({ permissionMode: 'read' }))).resolves.toBe(false);
    await expect(host.verifyArtifact(artifact({ resource: 'workspace/repo' }), member({ permissionMode: 'read' }))).resolves.toBe(false);

    expect(fake.calls.fileReads).toHaveLength(0);
  });

  it('rejects changed file content when the returned content digest no longer matches', async () => {
    const fake = fakeBb({ readSha256: 'f'.repeat(64) });
    const host = createBbHost(fake.api);

    await expect(host.verifyArtifact(artifact({ resource: '/workspace/repo' }), member({ permissionMode: 'read' }))).resolves.toBe(false);
  });

  it('rejects an environment without a live host binding', async () => {
    const fake = fakeBb({ hostId: '' });
    const host = createBbHost(fake.api);

    await expect(host.verifyArtifact(artifact({ resource: '/workspace/repo' }), member({ permissionMode: 'read' }))).resolves.toBe(false);

    expect(fake.calls.fileReads).toHaveLength(0);
  });

  it('fails closed when the environment or repository proof is inconclusive', async () => {
    const invalidStates: Array<{ environmentId?: string; environmentStatus?: string; hostLifecycle?: string; reposTruncated?: boolean; readFailure?: unknown }> = [
      { environmentId: 'other-environment' },
      { environmentStatus: 'starting' },
      { hostLifecycle: 'stopped' },
      { reposTruncated: true },
      { readFailure: new Error('SDK file read failed') },
    ];

    for (const options of invalidStates) {
      const host = createBbHost(fakeBb(options).api);
      await expect(host.verifyArtifact(artifact({ resource: '/workspace/repo', path: 'src/main.ts' }), member({ permissionMode: 'read' }))).resolves.toBe(false);
    }
  });

  it('rejects malformed pinned-file proof payloads from the SDK', async () => {
    const path = '/workspace/repo/src/main.ts';
    const emptySha = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
    const invalidProofs: unknown[] = [
      null,
      [],
      { content: '', contentEncoding: 'utf8', path: '/wrong/path', sha256: emptySha, sizeBytes: 0 },
      { content: 3, contentEncoding: 'utf8', path, sha256: emptySha, sizeBytes: 0 },
      { content: '', contentEncoding: 'ascii', path, sha256: emptySha, sizeBytes: 0 },
      { content: '', contentEncoding: 'utf8', path, sha256: 'not-a-digest', sizeBytes: 0 },
      { content: '', contentEncoding: 'utf8', path, sha256: emptySha, sizeBytes: -1 },
      { content: '', contentEncoding: 'utf8', path, sha256: emptySha, sizeBytes: 0, notModified: true },
    ];

    for (const readResponse of invalidProofs) {
      const host = createBbHost(fakeBb({ readResponse }).api);
      await expect(host.verifyArtifact(artifact({ resource: '/workspace/repo', path: 'src/main.ts' }), member({ permissionMode: 'read' }))).resolves.toBe(false);
    }
  });

  it('accepts canonical base64 file proofs and rejects noncanonical encoding', async () => {
    const path = '/workspace/repo/src/main.ts';
    const emptySha = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
    const canonical = createBbHost(fakeBb({ readResponse: { content: '', contentEncoding: 'base64', path, sha256: emptySha, sizeBytes: 0 } }).api);
    const noncanonical = createBbHost(fakeBb({ readResponse: { content: '%%%', contentEncoding: 'base64', path, sha256: emptySha, sizeBytes: 0 } }).api);

    await expect(canonical.verifyArtifact(artifact({ resource: '/workspace/repo', path: 'src/main.ts' }), member({ permissionMode: 'read' }))).resolves.toBe(true);
    await expect(noncanonical.verifyArtifact(artifact({ resource: '/workspace/repo', path: 'src/main.ts' }), member({ permissionMode: 'read' }))).resolves.toBe(false);
  });

  it('reports exact-turn cancellation as unsupported by the BB SDK', async () => {
    const host = createBbHost(fakeBb().api);

    await expect(host.cancel(attempt())).resolves.toBe('unsupported');
  });

  it('publishes only the team id and sequence cursor', () => {
    const fake = fakeBb();
    const host = createBbHost(fake.api);

    host.publish('team-1', 42);

    expect(fake.calls.published).toEqual([{ channel: 'agent-teams', payload: { teamId: 'team-1', cursor: 42 } }]);
  });
});
