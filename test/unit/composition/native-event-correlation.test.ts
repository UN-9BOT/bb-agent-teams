import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakePluginHost, makeQueueEntry, makeThreadResponse, type FakeSdkOverrides } from '@get-bb/plugin-sdk/testing';
import { describe, expect, it, vi } from 'vitest';
import { createBbHost } from '../../../src/bb-adapter/index.js';
import { createCollaborationService } from '../../../src/collaboration/index.js';
import type { PluginState, TaskPanelDetail } from '../../../src/contracts/model.js';
import type { Services } from '../../../src/contracts/ports.js';
import { createDomainService } from '../../../src/domain/index.js';
import { createCommandService } from '../../../src/interfaces/service.js';
import { createRuntime } from '../../../src/runtime/index.js';
import { createSqliteRepository, migrations } from '../../../src/storage/index.js';
import { createCompositionSdk, threadEventRow } from '../../fixtures/composition-sdk.js';
import { actor, NOW, outbox } from '../../fixtures/state.js';
import { activeState } from '../runtime/fakes.js';

function deferred<T>() {
  let resolve: (value: T | PromiseLike<T>) => void = () => {};
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function nativeRequestRows(threadId: string, sequence: number, requestId: string, turnId: string, input: string, outcome: 'completed' | 'failed') {
  return [
    threadEventRow(threadId, sequence, 'client/turn/requested', { kind: 'thread' }, { requestId, input: [{ type: 'text', text: input }] }),
    threadEventRow(threadId, sequence + 1, 'turn/input/accepted', { kind: 'turn', turnId }, { providerThreadId: 'provider-thread', clientRequestId: requestId }),
    threadEventRow(threadId, sequence + 2, 'turn/started', { kind: 'turn', turnId }, { providerThreadId: 'provider-thread' }),
    threadEventRow(threadId, sequence + 3, 'turn/completed', { kind: 'turn', turnId }, { status: outcome, providerThreadId: 'provider-thread' }),
  ];
}

function realRepository(initial: PluginState) {
  const database = new Database(':memory:');
  database.exec(migrations.join('\n'));
  const repository = createSqliteRepository(database);
  repository.transaction(state => { Object.assign(state, initial); });
  return repository;
}

function compositionHarness(initial: PluginState, sdk: FakeSdkOverrides) {
  const dataDir = mkdtempSync(join(tmpdir(), 'bb-agent-teams-native-proof-'));
  const fakeBb = createFakePluginHost({ pluginId: 'bb-agent-teams', dataDir, sdk });
  const adapter = createBbHost(fakeBb.bb);
  const repository = realRepository(initial);
  let nextId = 0;
  const services: Services = { repository, clock: { now: () => NOW }, ids: { next: prefix => prefix + '-' + ++nextId } };
  const runtime = createRuntime(services, adapter, { intervalMs: 600_000 });
  const command = createCommandService({ domain: createDomainService(services), collaboration: createCollaborationService(services), runtime, repository });
  return {
    fakeBb, adapter, repository, services, runtime, command,
    async dispose() {
      runtime.dispose();
      repository.close();
      await fakeBb.harness.lifecycle.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

describe('native event correlation at the adapter/runtime/repository boundary', () => {
  it('does not let old or repeated same-thread markers claim a sending attempt before its exact message sequence arrives', async () => {
    const composition = createCompositionSdk();
    const sendEntered = deferred<void>();
    const allowSendReturn = deferred<void>();
    const threadId = 'fox-thread';
    const requestSequence = 20;
    const thread = makeThreadResponse({ id: threadId, projectId: 'project', environmentId: 'environment' });
    composition.state.threads.set(threadId, thread);
    const baseThreads = composition.sdk.threads;
    if (!baseThreads) throw new Error('Composition SDK has no threads overrides.');
    const sdk: FakeSdkOverrides = {
      ...composition.sdk,
      threads: {
        ...baseThreads,
        send: async () => {
          sendEntered.resolve();
          await allowSendReturn.promise;
          return { delivery: 'sent', messageSequence: requestSequence };
        },
      },
    };
    const dataDir = mkdtempSync(join(tmpdir(), 'bb-agent-teams-native-correlation-'));
    const fakeBb = createFakePluginHost({ pluginId: 'bb-agent-teams', dataDir, sdk });
    const adapter = createBbHost(fakeBb.bb);
    const initial = activeState();
    const repository = realRepository(initial);
    let nextId = 0;
    const services: Services = {
      repository,
      clock: { now: () => NOW },
      ids: { next: prefix => prefix + '-' + ++nextId },
    };
    const runtime = createRuntime(services, adapter, { intervalMs: 600_000 });
    const foreignEnds = new Set<string>();
    const foreignEndsObserved = deferred<void>();
    const currentEndObserved = deferred<void>();
    const unsubscribe = adapter.subscribe(event => {
      if (event.type !== 'ended') return;
      if (event.requestId === 'current-request') currentEndObserved.resolve();
      if (event.requestId === 'foreign-old' || event.requestId === 'foreign-repeat') {
        foreignEnds.add(event.requestId);
        if (foreignEnds.size === 2) foreignEndsObserved.resolve();
      }
    });
    let startup: Promise<void> | null = null;

    try {
      startup = runtime.start();
      await sendEntered.promise;
      const sending = repository.read();
      const outbox = sending.outbox[0];
      if (!outbox) throw new Error('Runtime did not reserve a delivery outbox.');
      const marker = '[bb-agent-teams operationKey=' + outbox.operationKey + ']';
      const copiedText = 'Copied from a previous delivery.\n\n' + marker;
      const foreignRows = [
        ...nativeRequestRows(threadId, 1, 'foreign-old', 'foreign-old-turn', copiedText, 'completed'),
        ...nativeRequestRows(threadId, 5, 'foreign-repeat', 'foreign-repeat-turn', copiedText, 'completed'),
      ];
      composition.state.events.set(threadId, foreignRows);
      const oldAndRepeated = await fakeBb.harness.behavior.emitThreadEvent('thread.idle', { thread, lastAssistantText: 'foreign turn ended' });
      expect(oldAndRepeated.errors).toEqual([]);
      await foreignEndsObserved.promise;

      const beforeReceipt = repository.read();
      expect(beforeReceipt.attempts[0]?.requestId).toBeNull();
      expect(beforeReceipt.attempts[0]?.turnId).toBeNull();
      expect(beforeReceipt.attempts[0]?.turnEnded).toBe(false);
      expect(beforeReceipt.tasks[0]?.result).toBeNull();
      expect(beforeReceipt.locks).toHaveLength(1);
      expect(beforeReceipt.attempts[0]?.status).toBe('sending');
      expect(beforeReceipt.tasks[0]?.status).toBe('dispatching');
      expect(beforeReceipt.outbox[0]?.requestId).toBeNull();
      expect(beforeReceipt.outbox[0]?.status).toBe('sending');

      const currentText = 'Current assignment.\n\n' + marker;
      const currentRows = nativeRequestRows(threadId, requestSequence, 'current-request', 'current-turn', currentText, 'failed');
      composition.state.events.set(threadId, [...foreignRows, ...currentRows]);
      allowSendReturn.resolve();
      await startup;

      const currentEnd = await fakeBb.harness.behavior.emitThreadEvent('thread.idle', { thread, lastAssistantText: 'current request failed' });
      expect(currentEnd.errors).toEqual([]);
      await currentEndObserved.promise;

      const settled = repository.read();
      expect(settled.attempts[0]).toMatchObject({ requestId: 'current-request', turnId: 'current-turn', status: 'failed', turnEnded: true });
      expect(settled.tasks[0]).toMatchObject({ status: 'failed', result: { outcome: 'failed', summary: 'BB worker turn failed.' } });
      expect(settled.outbox[0]?.requestId).toBe('current-request');
      expect(settled.outbox[0]?.deliveryProof).toMatchObject({ kind: 'request_sequence', threadId, messageSequence: requestSequence, requestId: 'current-request', turnId: 'current-turn' });
      expect(settled.locks).toHaveLength(0);
    } finally {
      allowSendReturn.resolve();
      if (startup) await startup.catch(() => undefined);
      unsubscribe();
      runtime.dispose();
      repository.close();
      await fakeBb.harness.lifecycle.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('keeps a fresh spawn thread UNKNOWN when copied same-thread requests arrive without a sequence receipt', async () => {
    const composition = createCompositionSdk();
    const threadId = 'spawned-worker';
    const thread = makeThreadResponse({ id: threadId, projectId: 'project', environmentId: 'environment' });
    const baseThreads = composition.sdk.threads;
    if (!baseThreads) throw new Error('Composition SDK has no threads overrides.');
    const sdk: FakeSdkOverrides = {
      ...composition.sdk,
      threads: {
        ...baseThreads,
        spawn: async () => { composition.state.threads.set(threadId, thread); return thread; },
      },
    };
    const initial = activeState();
    initial.members[0].threadId = null;
    initial.members[0].status = 'ready';
    const harness = compositionHarness(initial, sdk);
    const foreignEnds = new Set<string>();
    const foreignEndsObserved = deferred<void>();
    const unsubscribe = harness.adapter.subscribe(event => {
      if (event.type !== 'ended' || (event.requestId !== 'foreign-old' && event.requestId !== 'foreign-repeat')) return;
      foreignEnds.add(event.requestId);
      if (foreignEnds.size === 2) foreignEndsObserved.resolve();
    });

    try {
      await harness.runtime.start();
      const before = harness.repository.read();
      const operationKey = before.outbox[0]?.operationKey;
      if (!operationKey) throw new Error('Fresh spawn did not create an assignment outbox.');
      const marker = '[bb-agent-teams operationKey=' + operationKey + ']';
      composition.state.events.set(threadId, [
        ...nativeRequestRows(threadId, 1, 'foreign-old', 'foreign-old-turn', marker, 'failed'),
        ...nativeRequestRows(threadId, 5, 'foreign-repeat', 'foreign-repeat-turn', marker, 'completed'),
      ]);
      const emitted = await harness.fakeBb.harness.behavior.emitThreadEvent('thread.idle', { thread, lastAssistantText: 'foreign activity' });
      expect(emitted.errors).toEqual([]);
      await foreignEndsObserved.promise;
      await harness.runtime.tick();

      const held = harness.repository.read();
      expect(held.outbox[0]).toMatchObject({ status: 'delivery_unknown', threadId, requestId: null, deliveryProof: { kind: 'thread_identity', threadId } });
      expect(held.attempts[0]).toMatchObject({ status: 'delivery_unknown', threadId, requestId: null, turnId: null, turnEnded: false });
      expect(held.tasks[0]).toMatchObject({ status: 'dispatching', waitReason: { code: 'awaiting_start' }, result: null });
      expect(held.members[0]).toMatchObject({ status: 'busy', threadId });
      expect(held.locks).toHaveLength(1);
    } finally {
      unsubscribe();
      await harness.dispose();
    }
  });

  it('waits for a confirmed queue effect without borrowing a foreign start or settling stop', async () => {
    const composition = createCompositionSdk();
    const threadId = 'fox-thread';
    const thread = makeThreadResponse({ id: threadId, projectId: 'project', environmentId: 'environment' });
    composition.state.threads.set(threadId, thread);
    const baseThreads = composition.sdk.threads;
    if (!baseThreads) throw new Error('Composition SDK has no threads overrides.');
    const sdk: FakeSdkOverrides = {
      ...composition.sdk,
      threads: {
        ...baseThreads,
        send: async () => ({ ok: true, delivery: 'queued', queuedMessage: { id: 'queue-receipt-1', text: 'queued assignment' } }),
      },
    };
    const harness = compositionHarness(activeState(), sdk);
    const foreignEnds = new Set<string>();
    const foreignEndsObserved = deferred<void>();
    const unsubscribe = harness.adapter.subscribe(event => {
      if (event.type !== 'ended' || (event.requestId !== 'foreign-old' && event.requestId !== 'foreign-repeat')) return;
      foreignEnds.add(event.requestId);
      if (foreignEnds.size === 2) foreignEndsObserved.resolve();
    });

    try {
      await harness.runtime.start();
      const before = harness.repository.read();
      const operationKey = before.outbox[0]?.operationKey;
      if (!operationKey) throw new Error('Queued assignment did not create an outbox.');
      const marker = '[bb-agent-teams operationKey=' + operationKey + ']';
      expect(before.tasks[0]).toMatchObject({ status: 'dispatching', waitReason: { code: 'awaiting_start' } });
      composition.state.events.set(threadId, [
        ...nativeRequestRows(threadId, 1, 'foreign-old', 'foreign-old-turn', marker, 'completed'),
        ...nativeRequestRows(threadId, 5, 'foreign-repeat', 'foreign-repeat-turn', marker, 'failed'),
      ]);
      const dispatched = await harness.fakeBb.harness.behavior.emitThreadEvent('message.dispatched', {
        entry: makeQueueEntry({ id: 'queue-receipt-1', threadId, originPluginId: 'bb-agent-teams' }),
      });
      expect(dispatched.errors).toEqual([]);
      const emitted = await harness.fakeBb.harness.behavior.emitThreadEvent('thread.idle', { thread, lastAssistantText: 'foreign queue activity' });
      expect(emitted.errors).toEqual([]);
      await foreignEndsObserved.promise;
      await harness.runtime.tick();

      const held = harness.repository.read();
      expect(held.outbox[0]).toMatchObject({ status: 'delivered', threadId, queueId: 'queue-receipt-1', requestId: null, deliveryProof: { kind: 'queue_effect', threadId, queueId: 'queue-receipt-1' } });
      expect(held.attempts[0]).toMatchObject({ status: 'queued', threadId, queueId: 'queue-receipt-1', requestId: null, turnId: null, turnEnded: false });
      expect(held.tasks[0]).toMatchObject({ status: 'dispatching', waitReason: { code: 'awaiting_start' }, result: null });
      expect(held.locks).toHaveLength(1);

      await createDomainService(harness.services).execute({
        type: 'team.stop', input: { teamId: 'team', expectedPlanVersion: held.teams[0]!.planVersion, requestKey: 'stop-queued' },
      }, actor);
      await harness.runtime.tick();
      const stopping = harness.repository.read();
      expect(stopping.teams[0]?.status).toBe('stopping');
      expect(stopping.tasks[0]?.status).toBe('cancelled');
      expect(stopping.attempts[0]).toMatchObject({ turnEnded: false, error: 'cancel_unsupported' });
      expect(stopping.locks).toHaveLength(1);
      expect(stopping.attempts).toHaveLength(1);
    } finally {
      unsubscribe();
      await harness.dispose();
    }
  });

  it('requires an exact sequenced start and settles stop only on the matching end', async () => {
    const composition = createCompositionSdk();
    const threadId = 'fox-thread';
    const thread = makeThreadResponse({ id: threadId, projectId: 'project', environmentId: 'environment' });
    composition.state.threads.set(threadId, thread);
    composition.sdk.threads = { ...composition.sdk.threads, send: async () => ({ ok: true, delivery: 'sent', messageSequence: 10 }) };
    const harness = compositionHarness(activeState(), composition.sdk);
    const rows = [
      threadEventRow(threadId, 10, 'client/turn/requested', { kind: 'thread' }, { requestId: 'current-request', input: [] }),
      threadEventRow(threadId, 12, 'turn/input/accepted', { kind: 'turn', turnId: 'current-turn' }, { providerThreadId: 'provider-thread', clientRequestId: 'current-request' }),
    ];
    try {
      await harness.runtime.start();
      composition.state.events.set(threadId, rows);
      await harness.runtime.reconcile('implementation');
      expect(harness.repository.read().tasks[0]).toMatchObject({ status: 'dispatching', result: null });

      composition.state.events.set(threadId, [
        rows[0]!,
        threadEventRow(threadId, 11, 'turn/started', { kind: 'turn', turnId: 'current-turn' }, { providerThreadId: 'provider-thread' }),
        rows[1]!,
      ]);
      const lifecycle = harness.fakeBb.harness.behavior;
      const activated = await lifecycle.emitThreadEvent('thread.active', { thread });
      expect(activated.errors).toEqual([]);
      await vi.waitFor(() => {
        const running = harness.repository.read();
        expect(running.tasks[0]).toMatchObject({ status: 'running', waitReason: null, result: null });
        expect(running.attempts[0]).toMatchObject({ status: 'running', requestId: 'current-request', turnId: 'current-turn', turnEnded: false });
      });
      await lifecycle.emitThreadEvent('experimental_thread.events', { thread, sequence: 12 });
      await harness.runtime.reconcile('implementation');
      const running = harness.repository.read();
      expect(running.events.filter(event => event.type === 'attempt.started')).toHaveLength(1);
      const visible = await harness.command.execute({
        type: 'task.get', input: { teamId: 'team', taskId: 'implementation' },
      }, actor) as TaskPanelDetail;
      expect(visible.task).toMatchObject({ status: 'running', currentAttemptId: running.attempts[0]?.id, waitReasonCode: null });

      await createDomainService(harness.services).execute({
        type: 'team.stop', input: { teamId: 'team', expectedPlanVersion: running.teams[0]!.planVersion, requestKey: 'stop-running' },
      }, actor);
      await harness.runtime.tick();
      expect(harness.repository.read().teams[0]?.status).toBe('stopping');
      expect(harness.repository.read().locks).toHaveLength(1);

      composition.state.events.get(threadId)!.push(
        threadEventRow(threadId, 13, 'turn/completed', { kind: 'turn', turnId: 'current-turn' }, { status: 'interrupted', providerThreadId: 'provider-thread' }),
      );
      await lifecycle.emitThreadEvent('thread.idle', { thread, lastAssistantText: 'stopped' });
      await vi.waitFor(() => {
        const stopped = harness.repository.read();
        expect(stopped.teams[0]?.status).toBe('stopped');
        expect(stopped.tasks[0]).toMatchObject({ status: 'cancelled', result: null });
        expect(stopped.attempts[0]).toMatchObject({ turnEnded: true });
        expect(stopped.attempts).toHaveLength(1);
        expect(stopped.locks).toHaveLength(0);
      });
    } finally {
      await harness.dispose();
    }
  });

  it.each([
    ['started before the assigned request', [9], false],
    ['duplicate native starts', [11, 12], false],
    ['acceptance in two different turns', [11], true],
  ] as const)('leaves a direct assignment waiting when history shows %s', async (_title, startSequences, conflictingAcceptance) => {
    const composition = createCompositionSdk();
    const threadId = 'fox-thread';
    const turn = { kind: 'turn', turnId: 'turn' } as const;
    const requestId = 'request';
    composition.state.threads.set(threadId, makeThreadResponse({ id: threadId, projectId: 'project', environmentId: 'environment' }));
    composition.sdk.threads = { ...composition.sdk.threads, send: async () => ({ ok: true, delivery: 'sent', messageSequence: 10 }) };
    const harness = compositionHarness(activeState(), composition.sdk);
    try {
      await harness.runtime.start();
      const rows = [
        threadEventRow(threadId, 10, 'client/turn/requested', { kind: 'thread' }, { requestId, input: [] }),
        ...startSequences.map(seq => threadEventRow(threadId, seq, 'turn/started', turn, { providerThreadId: 'provider-thread' })),
        threadEventRow(threadId, 13, 'turn/input/accepted', turn, { providerThreadId: 'provider-thread', clientRequestId: requestId }),
      ];
      if (conflictingAcceptance) rows.push(
        threadEventRow(threadId, 14, 'turn/started', { kind: 'turn', turnId: 'another-turn' }, { providerThreadId: 'provider-thread' }),
        threadEventRow(threadId, 15, 'turn/input/accepted', { kind: 'turn', turnId: 'another-turn' }, { providerThreadId: 'provider-thread', clientRequestId: requestId }),
      );
      composition.state.events.set(threadId, rows);
      await harness.runtime.reconcile('implementation');
      const waiting = harness.repository.read();
      expect(waiting.tasks[0]).toMatchObject({ status: 'dispatching', result: null });
      expect(waiting.attempts[0]).toMatchObject({ status: 'queued', turnEnded: false });
      expect(waiting.events.some(event => event.type === 'attempt.started')).toBe(false);
    } finally {
      await harness.dispose();
    }
  });

  it('delivers taskless notifications and captain messages without inventing worker attempts', async () => {
    const composition = createCompositionSdk();
    const baseThreads = composition.sdk.threads;
    if (!baseThreads) throw new Error('Composition SDK has no threads overrides.');
    let nextMessageSequence = 20;
    const sdk: FakeSdkOverrides = {
      ...composition.sdk,
      threads: {
        ...baseThreads,
        send: async () => ({ ok: true, delivery: 'sent', messageSequence: nextMessageSequence++ }),
      },
    };
    const initial = activeState();
    initial.tasks = [];
    initial.attempts = [];
    initial.locks = [];
    initial.outbox = [outbox({ id: 'taskless-notice', kind: 'notification', recipientId: 'captain', taskId: null, attemptId: null, eventId: 'taskless-event', operationKey: 'notification:taskless-event', text: 'Task completed.', status: 'pending', threadId: 'captain-thread', leaseToken: null })];
    const harness = compositionHarness(initial, sdk);
    const sender = { kind: 'worker' as const, userId: 'fox-agent', projectId: 'project', threadId: 'fox-thread', canManage: false, environmentIds: ['environment'], resourceRoots: ['/project'] };
    const foreignEnds = new Set<string>();
    const foreignEndsObserved = deferred<void>();
    const unsubscribe = harness.adapter.subscribe(event => {
      if (event.type !== 'ended' || (event.requestId !== 'taskless-foreign-notice' && event.requestId !== 'taskless-foreign-message')) return;
      foreignEnds.add(event.requestId);
      if (foreignEnds.size === 2) foreignEndsObserved.resolve();
    });

    try {
      await createCollaborationService(harness.services).execute({ type: 'message.send', input: { teamId: 'team', to: 'captain', text: 'Worker note', requestKey: 'taskless-message' } }, sender);
      await harness.runtime.tick();

      const delivered = harness.repository.read();
      expect(delivered.outbox).toHaveLength(2);
      expect(delivered.outbox.every(row => row.status === 'delivered' && row.threadId === 'captain-thread' && row.requestId === null && row.deliveryProof?.kind === 'request_sequence')).toBe(true);
      expect(delivered.outbox.find(row => row.kind === 'message')).toMatchObject({ taskId: null, attemptId: null });
      expect(delivered.attempts).toHaveLength(0);
      expect(delivered.tasks).toHaveLength(0);
      expect(delivered.locks).toHaveLength(0);

      const notice = delivered.outbox.find(row => row.kind === 'notification');
      const message = delivered.outbox.find(row => row.kind === 'message');
      if (!notice || !message) throw new Error('Taskless captain deliveries were not both recorded.');
      const markerFor = (operationKey: string) => '[bb-agent-teams operationKey=' + operationKey + ']';
      composition.state.events.set('captain-thread', [
        ...nativeRequestRows('captain-thread', 1, 'taskless-foreign-notice', 'foreign-notice-turn', markerFor(notice.operationKey), 'completed'),
        ...nativeRequestRows('captain-thread', 5, 'taskless-foreign-message', 'foreign-message-turn', markerFor(message.operationKey), 'failed'),
      ]);
      const thread = composition.state.threads.get('captain-thread');
      if (!thread) throw new Error('Captain thread was not present in the SDK fixture.');
      const emitted = await harness.fakeBb.harness.behavior.emitThreadEvent('thread.idle', { thread, lastAssistantText: 'copied taskless marker' });
      expect(emitted.errors).toEqual([]);
      await foreignEndsObserved.promise;
      await harness.runtime.tick();

      const unchanged = harness.repository.read();
      expect(unchanged.outbox.map(row => row.status)).toEqual(['delivered', 'delivered']);
      expect(unchanged.attempts).toHaveLength(0);
      expect(unchanged.tasks).toHaveLength(0);
      expect(unchanged.locks).toHaveLength(0);
    } finally {
      unsubscribe();
      await harness.dispose();
    }
  });
});
