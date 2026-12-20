import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakePluginHost, makeThreadResponse, type FakePluginHost, type FakeSdkOverrides } from '@get-bb/plugin-sdk/testing';
import registerAgentTeams from '../../../src/server.js';
import type { PanelPageResult, PanelSnapshot, TaskPanelDetail, Team } from '../../../src/contracts/model.js';
import { createSqliteRepository } from '../../../src/storage/index.js';
import { createCompositionSdk, threadEventRow } from '../../fixtures/composition-sdk.js';
import { PANEL_DETAIL_PAGE_MAX_ITEMS, PANEL_PAGE_MAX_BYTES, PANEL_SNAPSHOT_MAX_BYTES, PANEL_SNAPSHOT_PAGE_SIZE, PANEL_TEXT_CHUNK_MAX_BYTES } from '../../../src/contracts/index.js';

type TasksPage = Extract<PanelPageResult, { resource: 'tasks' }>;
type AttemptsPage = Extract<PanelPageResult, { resource: 'attempts' }>;
type DecisionsPage = Extract<PanelPageResult, { resource: 'decisions' }>;
type OutboxPage = Extract<PanelPageResult, { resource: 'outbox' }>;
type EventPage = Extract<PanelPageResult, { resource: 'events' }>;
type TaskDetailPage = Extract<PanelPageResult, { resource: 'taskDetail' }>;

const scopedSdk: FakeSdkOverrides = {
  projects: {
    get: async ({ projectId }) => ({ id: projectId, sources: [{ type: 'local_path', path: '/project' }] }),
  },
  environments: {
    list: async ({ projectId }) => [{ id: 'environment', projectId, path: '/project/fox', additionalPaths: [] }],
  },
  threads: {
    get: async ({ threadId }) => ({ id: threadId, projectId: 'project', environmentId: 'environment' }),
  },
};

const hosts: FakePluginHost[] = [];
const dataDirs: string[] = [];

function rpcResult<T>(response: unknown): T {
  if (typeof response !== 'object' || response === null || !('ok' in response) || response.ok !== true || !('result' in response)) {
    throw new Error('Root RPC did not return a successful result: ' + JSON.stringify(response));
  }
  return response.result as T;
}

function command<T>(host: FakePluginHost, type: string, input: unknown): Promise<T> {
  return host.harness.behavior.callRpc('command', { type, input }).then(rpcResult<T>);
}

function deferredSignal(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>(complete => { resolve = complete; });
  return { promise, resolve };
}

async function startSingleWorkerTeam(host: FakePluginHost, options: { key: string; name: string; limits?: Partial<Team['limits']> }): Promise<{ teamId: string; memberId: string; taskId: string }> {
  const created = await command<{ id: string; planVersion: number }>(host, 'team.create', {
    requestKey: options.key + '-create', name: options.name, projectId: 'project', originThreadId: 'captain-thread', environmentId: 'environment',
    ...(options.limits ? { limits: options.limits } : {}),
  });
  const added = await command<{ member: { id: string }; planVersion: number }>(host, 'member.add', {
    requestKey: options.key + '-add-worker', expectedPlanVersion: created.planVersion, teamId: created.id, name: 'Worker', role: 'implementer',
    instructions: 'Implement the assigned change', provider: 'provider', model: 'model', reasoning: 'medium',
    environmentId: 'environment', permissionMode: 'write',
  });
  const plan = await command<{ taskIds: Record<string, string>; planVersion: number }>(host, 'plan.apply', {
    requestKey: options.key + '-plan', expectedPlanVersion: added.planVersion, teamId: created.id,
    add: [{ key: 'implementation', kind: 'implementation', name: 'Implement', description: 'Change one source file',
      acceptance: ['Typed result is preserved'], memberId: added.member.id, priority: 1, dependencies: [],
      writeResource: '/project/fox', inputArtifacts: [] }],
    update: [],
  });
  const taskId = plan.taskIds.implementation!;
  await command(host, 'team.start', { requestKey: options.key + '-start', expectedPlanVersion: plan.planVersion, teamId: created.id });
  return { teamId: created.id, memberId: added.member.id, taskId };
}

async function startPluginHost(sdk: FakeSdkOverrides = scopedSdk): Promise<FakePluginHost> {
  const dataDir = await mkdtemp(join(tmpdir(), 'bb-agent-teams-composition-'));
  dataDirs.push(dataDir);
  const host = createFakePluginHost({ pluginId: 'bb-agent-teams', dataDir, sdk });
  hosts.push(host);
  await registerAgentTeams(host.bb);
  return host;
}

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.harness.lifecycle.dispose();
  for (const dataDir of dataDirs.splice(0)) await rm(dataDir, { recursive: true, force: true });
});

describe('server composition', () => {
  it('shows a spawned worker running when BB records the exact initial spawn request and turn', async () => {
    const { sdk, state } = createCompositionSdk();
    const spawn = sdk.threads!.spawn!;
    sdk.threads!.spawn = async args => {
      const thread = await spawn(args) as { id: string };
      state.events.set(thread.id, [
        threadEventRow(thread.id, 1, 'client/turn/requested', { kind: 'thread' }, { requestId: 'request', source: 'spawn', originPluginId: 'bb-agent-teams', target: { kind: 'thread-start' }, input: [{ type: 'text', text: args.prompt }] }),
        threadEventRow(thread.id, 2, 'turn/started', { kind: 'turn', turnId: 'turn' }, { providerThreadId: 'provider' }),
        threadEventRow(thread.id, 3, 'turn/input/accepted', { kind: 'turn', turnId: 'turn' }, { providerThreadId: 'provider', clientRequestId: 'request' }),
      ]);
      return thread;
    };
    const host = await startPluginHost(sdk);
    const { teamId, taskId } = await startSingleWorkerTeam(host, { key: 'spawn-proof', name: 'Spawn proof' });
    const service = host.harness.behavior.runService('agent-teams-runtime');
    try {
      await vi.waitFor(() => expect(host.harness.sdk.callsTo('threads.spawn')).toHaveLength(1));
      await vi.waitFor(async () => {
        const detail = await command<TaskPanelDetail>(host, 'task.get', { teamId, taskId });
        expect(detail.task).toMatchObject({ status: 'running', waitReasonCode: null });
      });
    } finally { service.controller.abort(); await service.done; }
  });
  it('wires trusted RPC commands, persists through reload, and publishes changes', async () => {
    const host = await startPluginHost();
    const created = await host.harness.behavior.callRpc('command', {
      type: 'team.create',
      input: {
        requestKey: 'create-team-once',
        name: 'Composition team',
        projectId: 'project',
        originThreadId: 'captain-thread',
        environmentId: 'environment',
      },
    }) as { ok: boolean; result: { id: string; name: string } };

    expect(created.ok).toBe(true);
    expect(created.result.name).toBe('Composition team');
    expect(host.harness.realtimeSignals).toHaveLength(1);

    const reloaded = await host.harness.lifecycle.reload(registerAgentTeams);
    hosts.push(reloaded);
    const listed = await reloaded.harness.behavior.callRpc('command', {
      type: 'team.list',
      input: { projectId: 'project', limit: 100 },
    }) as { ok: boolean; result: { items: { id: string; name: string }[] } };

    expect(listed).toMatchObject({
      ok: true,
      result: { items: [{ id: created.result.id, name: 'Composition team' }] },
    });
  });

  it('completes a bound first-spawn report and releases occupancy on current idle without inventing exact end', async () => {
    const workerThreadId = 'worker-thread-1';
    const { sdk, state: fakeSdk } = createCompositionSdk();
    let host = await startPluginHost(sdk);
    const { teamId, memberId, taskId } = await startSingleWorkerTeam(host, { key: 'spawn', name: 'Spawn composition' });
    let service = host.harness.behavior.runService('agent-teams-runtime');

    try {
      await vi.waitFor(() => expect(host.harness.sdk.callsTo('threads.spawn')).toHaveLength(1));
      const spawnArgs = host.harness.sdk.callsTo('threads.spawn')[0]?.[0] as { prompt: string };
      expect(spawnArgs.prompt).toContain('[bb-agent-teams operationKey=');
      const initialSnapshot = await command<PanelSnapshot>(host, 'team.get', { teamId });
      const pendingTask = await command<TaskPanelDetail>(host, 'task.get', { teamId, taskId });
      const attemptId = pendingTask.task.currentAttemptId;
      expect(attemptId).toBeTruthy();
      expect(spawnArgs.prompt).toContain('Team ID: ' + teamId);
      expect(spawnArgs.prompt).toContain('Task ID: ' + taskId);
      expect(spawnArgs.prompt).toContain('Attempt ID: ' + attemptId);
      const boundAttempts = await command<Extract<PanelPageResult, { resource: 'attempts' }>>(host, 'team.page', {
        teamId, version: initialSnapshot.version, resource: 'attempts', taskId, limit: 10,
      });
      expect(boundAttempts.items[0]).toMatchObject({ id: attemptId, threadId: workerThreadId, turnEnded: false });
      expect(pendingTask.task).toMatchObject({ status: 'dispatching', waitReasonCode: 'awaiting_start' });

      const requestId = 'worker-request-1';
      const turnId = 'worker-turn-1';
      fakeSdk.events.set(workerThreadId, [
        threadEventRow(workerThreadId, 1, 'client/turn/requested', { kind: 'thread' }, { requestId, input: [{ type: 'text', text: spawnArgs.prompt }] }),
        threadEventRow(workerThreadId, 2, 'turn/input/accepted', { kind: 'turn', turnId }, { providerThreadId: 'provider-thread-1', clientRequestId: requestId }),
        threadEventRow(workerThreadId, 3, 'turn/started', { kind: 'turn', turnId }, { providerThreadId: 'provider-thread-1' }),
      ]);
      await host.harness.behavior.emitThreadEvent('thread.active', { thread: fakeSdk.threads.get(workerThreadId)! });
      service.controller.abort();
      await service.done;
      host = await host.harness.lifecycle.reload(registerAgentTeams);
      hosts.push(host);
      service = host.harness.behavior.runService('agent-teams-runtime');
      await vi.waitFor(() => expect(host.harness.sdk.callsTo('threads.get').length).toBeGreaterThan(0));
      const restarted = await command<TaskPanelDetail>(host, 'task.get', { teamId, taskId });
      expect(restarted.task).toMatchObject({ status: 'dispatching', waitReasonCode: 'awaiting_start', currentAttemptId: attemptId });
      const held = createSqliteRepository(host.bb.storage.database()).read();
      expect(held.attempts.find(item => item.id === attemptId)).toMatchObject({
        status: 'delivery_unknown', requestId: null, turnId: null, turnEnded: false,
      });
      expect(held.outbox.find(item => item.attemptId === attemptId))
        .toMatchObject({ status: 'delivery_unknown', deliveryProof: { kind: 'thread_identity', threadId: workerThreadId } });
      expect(held.locks).toContainEqual({ teamId, attemptId, resource: '/project/fox' });
      expect(fakeSdk.spawned).toHaveLength(1);

      const artifact = { kind: 'sha' as const, value: 'abcdef0123456789', resource: '/project/fox', path: 'src/main.ts' };
      const result = { outcome: 'succeeded' as const, summary: 'Typed worker result', evidence: ['source updated'],
        checks: [{ command: 'pnpm test', status: 'passed' as const }], artifact };
      const reportInput = JSON.parse(spawnArgs.prompt.match(/^Input: (.+)$/m)?.[1] ?? '{}');
      expect(reportInput).toMatchObject({ teamId, attemptId, result: { outcome: 'succeeded', evidence: ['Command and observed result'], checks: [] } });
      expect(spawnArgs.prompt).toContain('bb_agent_teams_worker with command "attempt.report"');
      const workerTask = await host.harness.behavior.callAgentTool('bb_agent_teams_worker', {
        command: 'task.get', input: { teamId: reportInput.teamId, taskId },
      }, { projectId: 'project', threadId: workerThreadId });
      expect(workerTask).toMatchObject({ isError: false });
      const toolResult = await host.harness.behavior.callAgentTool('bb_agent_teams_worker', {
        command: 'attempt.report', input: { ...reportInput, result },
      }, { projectId: 'project', threadId: workerThreadId });
      if (typeof toolResult === 'string') throw new Error('Registered worker tool did not return a structured result: ' + toolResult);
      expect(toolResult.isError).toBe(false);
      const reportSnapshot = await command<PanelSnapshot>(host, 'team.get', { teamId });
      const reportedTask = await command<TaskPanelDetail>(host, 'task.get', { teamId, taskId });
      const reportedAttempts = await command<Extract<PanelPageResult, { resource: 'attempts' }>>(host, 'team.page', {
        teamId, version: reportSnapshot.version, resource: 'attempts', taskId, limit: 10,
      });
      const reportedMembers = await command<Extract<PanelPageResult, { resource: 'members' }>>(host, 'team.page', {
        teamId, version: reportSnapshot.version, resource: 'members', limit: 10,
      });
      expect(reportedTask.task).toMatchObject({ currentAttemptId: attemptId, resultOutcome: 'succeeded' });
      expect(reportedAttempts.items[0]).toMatchObject({ id: attemptId, turnEnded: false, hasResult: true });
      expect(reportedMembers.items.find(item => item.id === memberId)).toMatchObject({ status: 'busy', threadId: workerThreadId });

      fakeSdk.events.set(workerThreadId, [
        ...fakeSdk.events.get(workerThreadId)!,
        threadEventRow(workerThreadId, 4, 'turn/completed', { kind: 'turn', turnId }, { status: 'completed', providerThreadId: 'provider-thread-1' }),
      ]);
      fakeSdk.queuedMessages.set(workerThreadId, []);
      const idle = await host.harness.behavior.emitThreadEvent('thread.idle', {
        thread: fakeSdk.threads.get(workerThreadId)!, lastAssistantText: 'finished',
      });
      expect(idle.errors).toEqual([]);

      await vi.waitFor(async () => {
        const snapshot = await command<PanelSnapshot>(host, 'team.get', { teamId });
        const attempts = await command<Extract<PanelPageResult, { resource: 'attempts' }>>(host, 'team.page', {
          teamId, version: snapshot.version, resource: 'attempts', taskId, limit: 10,
        });
        const members = await command<Extract<PanelPageResult, { resource: 'members' }>>(host, 'team.page', {
          teamId, version: snapshot.version, resource: 'members', limit: 10,
        });
        const outbox = await command<Extract<PanelPageResult, { resource: 'outbox' }>>(host, 'team.page', {
          teamId, version: snapshot.version, resource: 'outbox', limit: 20,
        });
        expect(attempts.items[0]).toMatchObject({ id: attemptId, status: 'succeeded', turnEnded: false, occupancyReleased: true });
        expect(members.items.find(item => item.id === memberId)).toMatchObject({ status: 'ready', threadId: workerThreadId });
        expect(outbox.items.find(item => item.kind === 'notification' && item.attemptId === attemptId))
          .toMatchObject({ taskId: null, status: 'delivered', threadId: 'captain-thread' });
      });
      const finalSnapshot = await command<PanelSnapshot>(host, 'team.get', { teamId });
      const resultArtifact = await command<Extract<PanelPageResult, { resource: 'taskDetail' }>>(host, 'team.page', {
        teamId, version: finalSnapshot.version, resource: 'taskDetail', taskId, field: 'resultArtifact',
      });
      expect(resultArtifact.items).toEqual([{ field: 'resultArtifact', value: artifact }]);
      expect(fakeSdk.sent.map(message => message.threadId)).toContain('captain-thread');
      expect(fakeSdk.spawned).toHaveLength(1);
    } finally {
      service.controller.abort();
      await service.done;
    }
  });

  it('keeps spawn unknown and denies worker role when only copied operation metadata exists', async () => {
    const composition = createCompositionSdk();
    const baseSpawn = composition.sdk.threads?.spawn;
    if (!baseSpawn) throw new Error('Fake composition SDK has no spawn method');
    let copiedMetadata: unknown;
    const sdk: FakeSdkOverrides = {
      ...composition.sdk,
      threads: {
        ...composition.sdk.threads,
        spawn: async request => {
          await baseSpawn(request);
          const recorded = composition.state.spawned.at(-1);
          if (!recorded) throw new Error('SDK spawn did not create its thread record');
          const thread = composition.state.threads.get(recorded.threadId);
          if (!thread) throw new Error('SDK spawn thread is missing from FakeSDK state');
          copiedMetadata = request.pluginMetadata;
          Object.assign(thread, { pluginMetadata: copiedMetadata });
          composition.state.events.set(thread.id, []);
          composition.state.queuedMessages.set(thread.id, []);
          throw new Error('Lost spawn acknowledgement after a metadata-bearing thread was created');
        },
      },
    };
    const host = await startPluginHost(sdk);
    const { teamId, memberId, taskId } = await startSingleWorkerTeam(host, { key: 'metadata-lost-ack', name: 'Metadata lost-ack root' });
    const service = host.harness.behavior.runService('agent-teams-runtime');

    try {
      await vi.waitFor(() => expect(host.harness.sdk.callsTo('threads.spawn')).toHaveLength(1), { timeout: 5000, interval: 25 });
      const spawned = composition.state.spawned[0];
      if (!spawned) throw new Error('The fake SDK did not record its metadata-bearing thread');
      const candidateThread = composition.state.threads.get(spawned.threadId);
      expect(candidateThread && 'pluginMetadata' in candidateThread).toBe(true);
      expect(spawned).toMatchObject({ operationKey: expect.any(String), memberId });
      expect(copiedMetadata).toMatchObject({ operationKey: spawned.operationKey, teamId, memberId });

      let task = await command<TaskPanelDetail>(host, 'task.get', { teamId, taskId });
      const attemptId = task.task.currentAttemptId;
      if (!attemptId) throw new Error('The uncertain send did not retain its task reservation');
      let snapshot = await command<PanelSnapshot>(host, 'team.get', { teamId });
      let outbox = await command<OutboxPage>(host, 'team.page', { teamId, version: snapshot.version, resource: 'outbox', limit: 20 });
      const members = await command<Extract<PanelPageResult, { resource: 'members' }>>(host, 'team.page', { teamId, version: snapshot.version, resource: 'members', limit: 10 });
      const attempts = await command<AttemptsPage>(host, 'team.page', { teamId, version: snapshot.version, resource: 'attempts', taskId, limit: 10 });
      expect(outbox.items.find(item => item.attemptId === attemptId)).toMatchObject({ status: 'delivery_unknown', attemptId, threadId: null });
      expect(members.items.find(item => item.id === memberId)).toMatchObject({ threadId: null });
      expect(attempts.items.find(item => item.id === attemptId)).toMatchObject({ status: 'delivery_unknown', threadId: null, turnEnded: false });
      expect(task.task.waitReasonCode).toBe('delivery_unknown');
      expect(createSqliteRepository(host.bb.storage.database()).read().attempts.find(item => item.id === attemptId))
        .toMatchObject({ requestId: null, turnId: null });

      const denied = await host.harness.behavior.callAgentTool('bb_agent_teams_worker', {
        command: 'attempt.report', input: { teamId, attemptId, result: { outcome: 'succeeded', summary: 'Copied metadata is not worker proof', evidence: [], checks: [] } },
      }, { projectId: 'project', threadId: spawned.threadId });
      if (typeof denied === 'string') throw new Error('Worker tool returned an unstructured denial: ' + denied);
      expect(denied.isError).toBe(true);

      task = await command<TaskPanelDetail>(host, 'task.get', { teamId, taskId });
      snapshot = await command<PanelSnapshot>(host, 'team.get', { teamId });
      outbox = await command<OutboxPage>(host, 'team.page', { teamId, version: snapshot.version, resource: 'outbox', limit: 20 });
      expect(task.task.currentAttemptId).toBe(attemptId);
      expect(outbox.items.find(item => item.attemptId === attemptId)).toMatchObject({ status: 'delivery_unknown', attemptId, threadId: null });
      expect(host.harness.sdk.callsTo('threads.spawn')).toHaveLength(1);
    } finally {
      service.controller.abort();
      await service.done;
    }
  });

  it('restores awaiting_start from a persisted queue acknowledgement on startup', async () => {
    const { sdk, state } = createCompositionSdk();
    const threadId = 'existing-worker';
    state.threads.set(threadId, makeThreadResponse({ id: threadId, projectId: 'project', environmentId: 'environment' }));
    const host = await startPluginHost(sdk);
    const { teamId, memberId, taskId } = await startSingleWorkerTeam(host, { key: 'old-queue', name: 'Existing queue' });
    const repository = createSqliteRepository(host.bb.storage.database());
    repository.transaction(saved => { saved.members.find(item => item.id === memberId)!.threadId = threadId; });

    const service = host.harness.behavior.runService('agent-teams-runtime');
    try {
      await vi.waitFor(() => expect(repository.read().outbox[0]).toMatchObject({
        status: 'delivered', deliveryProof: { kind: 'queue_effect', threadId },
      }));
    } finally {
      service.controller.abort();
      await service.done;
    }

    const restartedHost = await host.harness.lifecycle.reload(registerAgentTeams);
    hosts.push(restartedHost);
    const restartedRepository = createSqliteRepository(restartedHost.bb.storage.database());
    const before = restartedRepository.transaction(saved => {
      const task = saved.tasks.find(item => item.id === taskId)!;
      task.status = 'blocked';
      task.waitReason = {
        code: 'delivery_unknown',
        message: 'BB confirmed a queue row but SDK 0.6.255 exposes no native request-sequence join for this worker turn.',
        relatedIds: [task.currentAttemptId!],
      };
      return structuredClone(saved);
    });
    const attempt = before.attempts[0]!;
    expect(attempt).toMatchObject({ status: 'queued', requestId: null, turnId: null, turnEnded: false });
    expect(before.locks).toEqual([{ teamId, attemptId: attempt.id, resource: '/project/fox' }]);

    const restartedService = restartedHost.harness.behavior.runService('agent-teams-runtime');
    try {
      await vi.waitFor(async () => {
        const detail = await command<TaskPanelDetail>(restartedHost, 'task.get', { teamId, taskId });
        expect(detail.task).toMatchObject({ status: 'dispatching', waitReasonCode: 'awaiting_start', currentAttemptId: attempt.id });
      });
      const after = restartedRepository.read();
      expect(after.attempts).toEqual(before.attempts);
      expect(after.outbox).toEqual(before.outbox);
      expect(after.locks).toEqual(before.locks);
      expect(after.members).toEqual(before.members);
      expect(state.sent).toHaveLength(1);
      expect(state.spawned).toHaveLength(0);

      const archived = { ...state.threads.get(threadId)!, archivedAt: Date.now() };
      state.threads.set(threadId, archived);
      await restartedHost.harness.behavior.emitThreadEvent('thread.archived', { thread: archived });
      const missing = await command<TaskPanelDetail>(restartedHost, 'task.get', { teamId, taskId });
      expect(missing.task).toMatchObject({ status: 'blocked', waitReasonCode: 'thread_missing', currentAttemptId: attempt.id });
      expect(restartedRepository.read().locks).toEqual(before.locks);
    } finally {
      restartedService.controller.abort();
      await restartedService.done;
    }
  });

  it('holds a second root dispatcher while A owns a deferred SDK send, then accepts A receipt without a duplicate', async () => {
    const composition = createCompositionSdk();
    const baseSpawn = composition.sdk.threads?.spawn;
    if (!baseSpawn) throw new Error('Fake composition SDK has no spawn method');
    const heldSpawn = deferredSignal();
    const sdk: FakeSdkOverrides = {
      ...composition.sdk,
      threads: {
        ...composition.sdk.threads,
        spawn: async request => {
          await baseSpawn(request);
          const recorded = composition.state.spawned.at(-1);
          if (!recorded) throw new Error('SDK spawn did not create its thread record');
          const thread = composition.state.threads.get(recorded.threadId);
          if (!thread) throw new Error('SDK spawn thread is missing from FakeSDK state');
          composition.state.events.set(thread.id, []);
          composition.state.queuedMessages.set(thread.id, []);
          await heldSpawn.promise;
          return thread;
        },
      },
    };
    const host = await startPluginHost(sdk);
    const { teamId, memberId, taskId } = await startSingleWorkerTeam(host, { key: 'held-root-send', name: 'Held SDK send root' });
    const serviceA = host.harness.behavior.runService('agent-teams-runtime');
    let serviceB: typeof serviceA | null = null;

    try {
      await vi.waitFor(() => expect(composition.state.spawned).toHaveLength(1), { timeout: 5000, interval: 25 });
      const workerThreadId = composition.state.spawned[0]!.threadId;
      const initialTask = await command<TaskPanelDetail>(host, 'task.get', { teamId, taskId });
      const attemptId = initialTask.task.currentAttemptId;
      if (!attemptId) throw new Error('Dispatcher A did not reserve the worker attempt');
      const initialSnapshot = await command<PanelSnapshot>(host, 'team.get', { teamId });
      const initialOutbox = await command<OutboxPage>(host, 'team.page', { teamId, version: initialSnapshot.version, resource: 'outbox', limit: 20 });
      expect(initialOutbox.items.find(item => item.attemptId === attemptId)).toMatchObject({ status: 'sending', attemptId, threadId: null });
      expect(composition.state.events.get(workerThreadId)).toEqual([]);
      expect(composition.state.queuedMessages.get(workerThreadId)).toEqual([]);

      serviceB = host.harness.behavior.runService('agent-teams-runtime');
      expect(serviceB).not.toBe(serviceA);
      await vi.waitFor(async () => {
        const snapshot = await command<PanelSnapshot>(host, 'team.get', { teamId });
        const outbox = await command<OutboxPage>(host, 'team.page', { teamId, version: snapshot.version, resource: 'outbox', limit: 20 });
        const attempts = await command<AttemptsPage>(host, 'team.page', { teamId, version: snapshot.version, resource: 'attempts', taskId, limit: 10 });
        expect(outbox.items.find(item => item.attemptId === attemptId)).toMatchObject({ status: 'sending', attemptId, threadId: null });
        expect(attempts.items).toHaveLength(1);
        expect(attempts.items[0]).toMatchObject({ id: attemptId, threadId: null, turnEnded: false });
        const task = await command<TaskPanelDetail>(host, 'task.get', { teamId, taskId });
        expect(task.task.currentAttemptId).toBe(attemptId);
      }, { timeout: 5000, interval: 25 });
      expect(composition.state.spawned).toHaveLength(1);
      expect(host.harness.sdk.callsTo('threads.spawn')).toHaveLength(1);
      expect(composition.state.events.get(workerThreadId)).toEqual([]);
      expect(composition.state.queuedMessages.get(workerThreadId)).toEqual([]);

      heldSpawn.resolve();
      await vi.waitFor(async () => {
        const snapshot = await command<PanelSnapshot>(host, 'team.get', { teamId });
        const outbox = await command<OutboxPage>(host, 'team.page', { teamId, version: snapshot.version, resource: 'outbox', limit: 20 });
        const members = await command<Extract<PanelPageResult, { resource: 'members' }>>(host, 'team.page', { teamId, version: snapshot.version, resource: 'members', limit: 10 });
        const attempts = await command<AttemptsPage>(host, 'team.page', { teamId, version: snapshot.version, resource: 'attempts', taskId, limit: 10 });
        expect(outbox.items.find(item => item.attemptId === attemptId)).toMatchObject({ status: 'delivery_unknown', attemptId, threadId: workerThreadId });
        expect(members.items.find(item => item.id === memberId)).toMatchObject({ threadId: workerThreadId });
        expect(attempts.items).toHaveLength(1);
        expect(attempts.items[0]).toMatchObject({ id: attemptId, threadId: workerThreadId, turnEnded: false });
      }, { timeout: 5000, interval: 25 });
      expect(composition.state.spawned).toHaveLength(1);
    } finally {
      heldSpawn.resolve();
      serviceB?.controller.abort();
      if (serviceB) await serviceB.done;
      serviceA.controller.abort();
      await serviceA.done;
    }
  }, 30000);

  it('retries a reported failure in a replaced session after current idle releases prior occupancy', async () => {
    const { sdk, state: fakeSdk } = createCompositionSdk();
    const host = await startPluginHost(sdk);
    const { teamId, memberId, taskId } = await startSingleWorkerTeam(host, {
      key: 'retry', name: 'Manual retry composition', limits: { automaticAttempts: 1 },
    });
    const service = host.harness.behavior.runService('agent-teams-runtime');

    try {
      await vi.waitFor(() => {
        expect(host.harness.sdk.callsTo('threads.spawn')).toHaveLength(1);
        expect(fakeSdk.spawned).toHaveLength(1);
      }, { timeout: 5000, interval: 25 });
      const firstSpawn = fakeSdk.spawned[0]!;
      expect(firstSpawn.prompt).toContain('[bb-agent-teams operationKey=');
      const pendingTask = await command<TaskPanelDetail>(host, 'task.get', { teamId, taskId });
      const firstAttemptId = pendingTask.task.currentAttemptId;
      expect(firstAttemptId).toBeTruthy();
      const requestId = 'retry-request-1';
      const turnId = 'retry-turn-1';
      const startedRows = [
        threadEventRow(firstSpawn.threadId, 1, 'client/turn/requested', { kind: 'thread' }, { requestId, input: [{ type: 'text', text: firstSpawn.prompt }] }),
        threadEventRow(firstSpawn.threadId, 2, 'turn/input/accepted', { kind: 'turn', turnId }, { providerThreadId: 'provider-thread-1', clientRequestId: requestId }),
        threadEventRow(firstSpawn.threadId, 3, 'turn/started', { kind: 'turn', turnId }, { providerThreadId: 'provider-thread-1' }),
      ];
      fakeSdk.events.set(firstSpawn.threadId, startedRows);
      await host.harness.behavior.emitThreadEvent('thread.active', { thread: fakeSdk.threads.get(firstSpawn.threadId)! });
      await vi.waitFor(async () => {
        const snapshot = await command<PanelSnapshot>(host, 'team.get', { teamId });
        const attempts = await command<Extract<PanelPageResult, { resource: 'attempts' }>>(host, 'team.page', {
          teamId, version: snapshot.version, resource: 'attempts', taskId, limit: 10,
        });
        expect(attempts.items[0]).toMatchObject({ id: firstAttemptId, status: 'delivery_unknown', threadId: firstSpawn.threadId, turnEnded: false });
      }, { timeout: 5000, interval: 25 });

      const failedReport = await host.harness.behavior.callAgentTool('bb_agent_teams_worker', { command: 'attempt.report', input: { teamId, attemptId: firstAttemptId, result: { outcome: 'failed', summary: 'Explicit provider failure report', evidence: [], checks: [] } } }, { projectId: 'project', threadId: firstSpawn.threadId });
      expect(failedReport).toMatchObject({ isError: false });
      fakeSdk.events.set(firstSpawn.threadId, [
        ...startedRows,
        threadEventRow(firstSpawn.threadId, 4, 'turn/completed', { kind: 'turn', turnId }, {
          status: 'failed', providerThreadId: 'provider-thread-1', error: { message: 'simulated provider failure' },
        }),
      ]);
      fakeSdk.queuedMessages.set(firstSpawn.threadId, []);
      const failure = await host.harness.behavior.emitThreadEvent('thread.failed', {
        thread: fakeSdk.threads.get(firstSpawn.threadId)!, error: 'simulated provider failure',
      });
      expect(failure.errors).toEqual([]);
      await vi.waitFor(async () => {
        const snapshot = await command<PanelSnapshot>(host, 'team.get', { teamId });
        const task = await command<TaskPanelDetail>(host, 'task.get', { teamId, taskId });
        const attempts = await command<Extract<PanelPageResult, { resource: 'attempts' }>>(host, 'team.page', {
          teamId, version: snapshot.version, resource: 'attempts', taskId, limit: 10,
        });
        expect(task.task.status).toBe('failed');
        expect(attempts.items[0]).toMatchObject({ id: firstAttemptId, status: 'failed', turnEnded: false, occupancyReleased: true });
      }, { timeout: 5000, interval: 25 });

      const beforeReplacement = await command<PanelSnapshot>(host, 'team.get', { teamId });
      const replacement = await command<{ member: { threadId: string | null; status: string; sessionHistory: unknown[] }; planVersion: number }>(host, 'member.replaceSession', {
        requestKey: 'replace-failed-session', expectedPlanVersion: beforeReplacement.version.planVersion, teamId, memberId,
        confirmed: true, patch: { model: 'new-model', role: 'architect' },
      });
      expect(replacement.member).toMatchObject({ threadId: null, status: 'ready' });
      expect(replacement.member.sessionHistory).toContainEqual(expect.objectContaining({ threadId: firstSpawn.threadId, role: 'implementer', model: 'model' }));

      const retried = await command<{ task: { status: string; nextAttemptOrigin?: string }; planVersion: number }>(host, 'task.retry', {
        requestKey: 'manual-retry', expectedPlanVersion: replacement.planVersion, teamId, taskId, reason: 'Retry after explicit session replacement',
      });
      expect(retried.task).toMatchObject({ status: 'pending', nextAttemptOrigin: 'manual' });
      await vi.waitFor(() => expect(host.harness.sdk.callsTo('threads.spawn')).toHaveLength(2), { timeout: 5000, interval: 25 });
      const secondSpawn = fakeSdk.spawned[1]!;
      expect(secondSpawn.threadId).toBe('worker-thread-2');
      const secondSpawnArgs = host.harness.sdk.callsTo('threads.spawn')[1]?.[0] as { model: string };
      expect(secondSpawnArgs.model).toBe('new-model');
      await vi.waitFor(async () => {
        const snapshot = await command<PanelSnapshot>(host, 'team.get', { teamId });
        const attempts = await command<Extract<PanelPageResult, { resource: 'attempts' }>>(host, 'team.page', {
          teamId, version: snapshot.version, resource: 'attempts', taskId, limit: 10,
        });
        expect(attempts.items.find(item => item.origin === 'manual')).toMatchObject({ threadId: secondSpawn.threadId, origin: 'manual' });
      }, { timeout: 5000, interval: 25 });
    } finally {
      service.controller.abort();
      await service.done;
    }
  });

  it('spawns a fresh read-only reviewer and continues its needs-decision review through root RPC', async () => {
    const composition = createCompositionSdk();
    const gitSha = 'a'.repeat(40);
    const proofContent = 'pinned review snapshot\n';
    const proofSha256 = createHash('sha256').update(proofContent).digest('hex');
    const fileReads: unknown[] = [];
    const sdk: FakeSdkOverrides = {
      ...composition.sdk,
      environments: {
        ...(composition.sdk.environments ?? {}),
        get: async ({ environmentId }) => ({
          id: environmentId, projectId: 'project', path: '/project/fox', additionalPaths: [],
          hostId: 'review-host', status: 'ready', hostLifecycle: 'active',
        }),
        experimental_repos: async () => ({ repos: [{ rootPath: '/project/fox' }], truncated: false }),
      },
      files: {
        read: async args => {
          fileReads.push(args);
          return { path: args.path, content: proofContent, contentEncoding: 'utf8', mimeType: 'text/plain', sha256: proofSha256, sizeBytes: Buffer.byteLength(proofContent) };
        },
      },
    };
    const fakeSdk = composition.state;
    const host = await startPluginHost(sdk);
    const created = await command<{ id: string; planVersion: number }>(host, 'team.create', {
      requestKey: 'review-create', name: 'Review continuation composition', projectId: 'project', originThreadId: 'captain-thread', environmentId: 'environment',
      limits: { parallel: 2, automaticAttempts: 2, repairRounds: 2, timeoutMs: 120000 },
    });
    const builder = await command<{ member: { id: string }; planVersion: number }>(host, 'member.add', {
      requestKey: 'review-add-builder', expectedPlanVersion: created.planVersion, teamId: created.id, name: 'Builder', role: 'implementer',
      instructions: 'Implement the reviewed change', provider: 'provider', model: 'builder-model', reasoning: 'medium',
      environmentId: 'environment', permissionMode: 'write',
    });
    const reviewer = await command<{ member: { id: string }; planVersion: number }>(host, 'member.add', {
      requestKey: 'review-add-reviewer', expectedPlanVersion: builder.planVersion, teamId: created.id, name: 'Reviewer', role: 'reviewer',
      instructions: 'Review the immutable implementation snapshot', provider: 'provider', model: 'review-model', reasoning: 'medium',
      environmentId: 'environment', permissionMode: 'read',
    });
    const plan = await command<{ taskIds: Record<string, string>; planVersion: number }>(host, 'plan.apply', {
      requestKey: 'review-plan', expectedPlanVersion: reviewer.planVersion, teamId: created.id,
      add: [{ key: 'implementation', kind: 'implementation', name: 'Implement', description: 'Produce a pinned review artifact',
        acceptance: ['Artifact is reviewable'], memberId: builder.member.id, priority: 1, dependencies: [],
        writeResource: '/project/fox', inputArtifacts: [] }],
      update: [], reviewChains: [{ implementationKey: 'implementation', reviewerId: reviewer.member.id, maxRepairRounds: 2 }],
    });
    const implementationTaskId = plan.taskIds.implementation!;
    await command(host, 'team.start', { requestKey: 'review-start', expectedPlanVersion: plan.planVersion, teamId: created.id });
    const service = host.harness.behavior.runService('agent-teams-runtime');

    try {
      await vi.waitFor(() => {
        expect(host.harness.sdk.callsTo('threads.spawn')).toHaveLength(1);
        expect(fakeSdk.spawned).toHaveLength(1);
      }, { timeout: 5000, interval: 25 });
      const builderSpawn = fakeSdk.spawned[0]!;
      const implementationTask = await command<TaskPanelDetail>(host, 'task.get', { teamId: created.id, taskId: implementationTaskId });
      const implementationAttemptId = implementationTask.task.currentAttemptId;
      expect(implementationAttemptId).toBeTruthy();
      const buildRequestId = 'build-request-1';
      const buildTurnId = 'build-turn-1';
      const buildStartedRows = [
        threadEventRow(builderSpawn.threadId, 1, 'client/turn/requested', { kind: 'thread' }, { requestId: buildRequestId, input: [{ type: 'text', text: builderSpawn.prompt }] }),
        threadEventRow(builderSpawn.threadId, 2, 'turn/input/accepted', { kind: 'turn', turnId: buildTurnId }, { providerThreadId: 'provider-build', clientRequestId: buildRequestId }),
        threadEventRow(builderSpawn.threadId, 3, 'turn/started', { kind: 'turn', turnId: buildTurnId }, { providerThreadId: 'provider-build' }),
      ];
      fakeSdk.events.set(builderSpawn.threadId, buildStartedRows);
      await host.harness.behavior.emitThreadEvent('thread.active', { thread: fakeSdk.threads.get(builderSpawn.threadId)! });
      await vi.waitFor(async () => {
        const snapshot = await command<PanelSnapshot>(host, 'team.get', { teamId: created.id });
        const attempts = await command<AttemptsPage>(host, 'team.page', {
          teamId: created.id, version: snapshot.version, resource: 'attempts', taskId: implementationTaskId, limit: 10,
        });
        expect(attempts.items[0]).toMatchObject({ id: implementationAttemptId, status: 'delivery_unknown', threadId: builderSpawn.threadId });
      }, { timeout: 5000, interval: 25 });

      const artifact = { kind: 'sha' as const, value: gitSha, resource: '/project/fox', path: 'src/main.ts' };
      const implementationResult = { outcome: 'succeeded' as const, summary: 'Implementation ready for review', evidence: ['source file updated'],
        checks: [{ command: 'pnpm test', status: 'passed' as const }], artifact };
      const buildReport = await host.harness.behavior.callAgentTool('bb_agent_teams_worker', {
        command: 'attempt.report', input: { teamId: created.id, attemptId: implementationAttemptId, result: implementationResult },
      }, { projectId: 'project', threadId: builderSpawn.threadId });
      if (typeof buildReport === 'string') throw new Error('Builder tool did not return a structured result: ' + buildReport);
      expect(buildReport.isError).toBe(false);
      fakeSdk.events.set(builderSpawn.threadId, [
        ...buildStartedRows,
        threadEventRow(builderSpawn.threadId, 4, 'turn/completed', { kind: 'turn', turnId: buildTurnId }, { status: 'completed', providerThreadId: 'provider-build' }),
      ]);
      fakeSdk.queuedMessages.set(builderSpawn.threadId, []);
      await host.harness.behavior.emitThreadEvent('thread.idle', { thread: fakeSdk.threads.get(builderSpawn.threadId)!, lastAssistantText: 'implementation complete' });

      await vi.waitFor(() => {
        expect(host.harness.sdk.callsTo('threads.spawn')).toHaveLength(2);
        expect(fakeSdk.spawned).toHaveLength(2);
        expect(fileReads.length).toBeGreaterThan(0);
      }, { timeout: 5000, interval: 25 });
      const reviewerSpawn = fakeSdk.spawned[1]!;
      const reviewerSpawnArgs = host.harness.sdk.callsTo('threads.spawn')[1]?.[0] as { permissionMode: string; model: string; pluginMetadata: { memberId: string } };
      expect(reviewerSpawnArgs).toMatchObject({ permissionMode: 'auto', model: 'review-model', pluginMetadata: { memberId: reviewer.member.id } });
      expect(fileReads[0]).toMatchObject({ hostId: 'review-host', path: '/project/fox/src/main.ts', rootPath: '/project/fox', ref: gitSha });
      const afterBuild = await command<PanelSnapshot>(host, 'team.get', { teamId: created.id });
      const tasksAfterBuild = await command<TasksPage>(host, 'team.page', {
        teamId: created.id, version: afterBuild.version, resource: 'tasks', limit: 20,
      });
      const reviewTask = tasksAfterBuild.items.find(task => task.kind === 'review' && task.memberId === reviewer.member.id);
      if (!reviewTask) throw new Error('The review-gate task was not projected after the implementation ended.');
      const reviewTaskId = reviewTask.id;
      const activeReviewTask = await command<TaskPanelDetail>(host, 'task.get', { teamId: created.id, taskId: reviewTaskId });
      const reviewAttemptId = activeReviewTask.task.currentAttemptId;
      expect(reviewAttemptId).toBeTruthy();
      const reviewerRequestId = 'review-request-1';
      const reviewerTurnId = 'review-turn-1';
      const reviewerStartedRows = [
        threadEventRow(reviewerSpawn.threadId, 1, 'client/turn/requested', { kind: 'thread' }, { requestId: reviewerRequestId, input: [{ type: 'text', text: reviewerSpawn.prompt }] }),
        threadEventRow(reviewerSpawn.threadId, 2, 'turn/input/accepted', { kind: 'turn', turnId: reviewerTurnId }, { providerThreadId: 'provider-review', clientRequestId: reviewerRequestId }),
        threadEventRow(reviewerSpawn.threadId, 3, 'turn/started', { kind: 'turn', turnId: reviewerTurnId }, { providerThreadId: 'provider-review' }),
      ];
      fakeSdk.events.set(reviewerSpawn.threadId, reviewerStartedRows);
      await host.harness.behavior.emitThreadEvent('thread.active', { thread: fakeSdk.threads.get(reviewerSpawn.threadId)! });
      await vi.waitFor(async () => {
        const snapshot = await command<PanelSnapshot>(host, 'team.get', { teamId: created.id });
        const attempts = await command<AttemptsPage>(host, 'team.page', {
          teamId: created.id, version: snapshot.version, resource: 'attempts', taskId: reviewTaskId, limit: 10,
        });
        expect(attempts.items[0]).toMatchObject({ id: reviewAttemptId, status: 'delivery_unknown', threadId: reviewerSpawn.threadId });
      }, { timeout: 5000, interval: 25 });

      const reviewResult = { ...implementationResult, summary: 'Owner input is needed to continue the review', verdict: 'needs_decision' as const };
      const reviewReport = await host.harness.behavior.callAgentTool('bb_agent_teams_worker', {
        command: 'attempt.report', input: { teamId: created.id, attemptId: reviewAttemptId, result: reviewResult },
      }, { projectId: 'project', threadId: reviewerSpawn.threadId });
      if (typeof reviewReport === 'string') throw new Error('Reviewer tool did not return a structured result: ' + reviewReport);
      expect(reviewReport.isError).toBe(false);
      fakeSdk.events.set(reviewerSpawn.threadId, [
        ...reviewerStartedRows,
        threadEventRow(reviewerSpawn.threadId, 4, 'turn/completed', { kind: 'turn', turnId: reviewerTurnId }, { status: 'completed', providerThreadId: 'provider-review' }),
      ]);
      fakeSdk.queuedMessages.set(reviewerSpawn.threadId, []);
      await host.harness.behavior.emitThreadEvent('thread.idle', { thread: fakeSdk.threads.get(reviewerSpawn.threadId)!, lastAssistantText: 'review needs owner input' });

      let decisionId: string | null = null;
      await vi.waitFor(async () => {
        const snapshot = await command<PanelSnapshot>(host, 'team.get', { teamId: created.id });
        const decisions = await command<DecisionsPage>(host, 'team.page', {
          teamId: created.id, version: snapshot.version, resource: 'decisions', limit: 10,
        });
        const attempts = await command<AttemptsPage>(host, 'team.page', {
          teamId: created.id, version: snapshot.version, resource: 'attempts', taskId: reviewTaskId, limit: 10,
        });
        decisionId = decisions.items.find(item => item.status === 'open')?.id ?? null;
        expect(decisionId).toBeTruthy();
        expect(attempts.items[0]).toMatchObject({ id: reviewAttemptId, turnEnded: false, occupancyReleased: true });
      }, { timeout: 5000, interval: 25 });
      if (!decisionId) throw new Error('The reviewer needs-decision result did not create an open decision.');

      const answer = await command<{ decisionId: string; answered: boolean }>(host, 'decision.answer', {
        teamId: created.id, decisionId, answer: 'Continue', requestKey: 'continue-review',
      });
      expect(answer).toMatchObject({ decisionId, answered: true });
      await vi.waitFor(async () => {
        const snapshot = await command<PanelSnapshot>(host, 'team.get', { teamId: created.id });
        const tasks = await command<TasksPage>(host, 'team.page', {
          teamId: created.id, version: snapshot.version, resource: 'tasks', limit: 20,
        });
        const nextReview = tasks.items.find(task => task.kind === 'review' && task.id !== reviewTaskId && task.currentAttemptId !== null);
        expect(nextReview).toBeDefined();
        if (!nextReview) return;
        const attempts = await command<AttemptsPage>(host, 'team.page', {
          teamId: created.id, version: snapshot.version, resource: 'attempts', taskId: nextReview.id, limit: 10,
        });
        expect(attempts.items.find(item => item.origin === 'decision')).toMatchObject({ origin: 'decision', threadId: reviewerSpawn.threadId });
        expect(fakeSdk.sent.some(message => message.threadId === reviewerSpawn.threadId)).toBe(true);
      }, { timeout: 5000, interval: 25 });
      expect(host.harness.sdk.callsTo('threads.spawn')).toHaveLength(2);
    } finally {
      service.controller.abort();
      await service.done;
    }
  });

  it('holds an ordinary message while its member is busy or the team is paused', async () => {
    const { sdk, state: fakeSdk } = createCompositionSdk();
    const host = await startPluginHost(sdk);
    const { teamId, memberId, taskId } = await startSingleWorkerTeam(host, { key: 'message', name: 'Busy message composition' });
    const service = host.harness.behavior.runService('agent-teams-runtime');

    try {
      await vi.waitFor(() => expect(host.harness.sdk.callsTo('threads.spawn')).toHaveLength(1), { timeout: 5000, interval: 25 });
      const workerSpawn = fakeSdk.spawned[0]!;
      const task = await command<TaskPanelDetail>(host, 'task.get', { teamId, taskId });
      const attemptId = task.task.currentAttemptId;
      expect(attemptId).toBeTruthy();
      const requestId = 'message-request-1';
      const turnId = 'message-turn-1';
      const startedRows = [
        threadEventRow(workerSpawn.threadId, 1, 'client/turn/requested', { kind: 'thread' }, { requestId, input: [{ type: 'text', text: workerSpawn.prompt }] }),
        threadEventRow(workerSpawn.threadId, 2, 'turn/input/accepted', { kind: 'turn', turnId }, { providerThreadId: 'provider-message', clientRequestId: requestId }),
        threadEventRow(workerSpawn.threadId, 3, 'turn/started', { kind: 'turn', turnId }, { providerThreadId: 'provider-message' }),
      ];
      fakeSdk.events.set(workerSpawn.threadId, startedRows);
      await host.harness.behavior.emitThreadEvent('thread.active', { thread: fakeSdk.threads.get(workerSpawn.threadId)! });
      await vi.waitFor(async () => {
        const snapshot = await command<PanelSnapshot>(host, 'team.get', { teamId });
        const attempts = await command<AttemptsPage>(host, 'team.page', {
          teamId, version: snapshot.version, resource: 'attempts', taskId, limit: 10,
        });
        expect(attempts.items[0]).toMatchObject({ id: attemptId, status: 'delivery_unknown', turnEnded: false });
      }, { timeout: 5000, interval: 25 });

      const result = { outcome: 'succeeded' as const, summary: 'Implementation result recorded', evidence: [], checks: [] };
      const report = await host.harness.behavior.callAgentTool('bb_agent_teams_worker', {
        command: 'attempt.report', input: { teamId, attemptId, result },
      }, { projectId: 'project', threadId: workerSpawn.threadId });
      if (typeof report === 'string') throw new Error('Worker tool did not return a structured result: ' + report);
      expect(report.isError).toBe(false);

      const messageText = 'Please wait until the active worker turn ends before delivering this note.';
      await command<unknown>(host, 'message.send', { teamId, to: memberId, text: messageText, requestKey: 'busy-member-message' });
      expect(fakeSdk.sent.filter(message => message.threadId === workerSpawn.threadId)).toHaveLength(0);

      const beforePause = await command<PanelSnapshot>(host, 'team.get', { teamId });
      await command<unknown>(host, 'team.pause', {
        requestKey: 'pause-with-message-pending', expectedPlanVersion: beforePause.version.planVersion, teamId,
      });
      fakeSdk.events.set(workerSpawn.threadId, [
        ...startedRows,
        threadEventRow(workerSpawn.threadId, 4, 'turn/completed', { kind: 'turn', turnId }, { status: 'completed', providerThreadId: 'provider-message' }),
      ]);
      fakeSdk.queuedMessages.set(workerSpawn.threadId, []);
      await host.harness.behavior.emitThreadEvent('thread.idle', {
        thread: fakeSdk.threads.get(workerSpawn.threadId)!, lastAssistantText: 'finished',
      });
      await vi.waitFor(async () => {
        const snapshot = await command<PanelSnapshot>(host, 'team.get', { teamId });
        const attempts = await command<AttemptsPage>(host, 'team.page', {
          teamId, version: snapshot.version, resource: 'attempts', taskId, limit: 10,
        });
        const outbox = await command<OutboxPage>(host, 'team.page', {
          teamId, version: snapshot.version, resource: 'outbox', limit: 20,
        });
        expect(snapshot.team.status).toBe('paused');
        expect(attempts.items[0]).toMatchObject({ id: attemptId, turnEnded: false, occupancyReleased: true });
        expect(outbox.items.find(item => item.kind === 'message' && item.recipientId === memberId)?.status).not.toBe('delivered');
        expect(fakeSdk.sent.filter(message => message.threadId === workerSpawn.threadId)).toHaveLength(0);
      }, { timeout: 5000, interval: 25 });

      const beforeResume = await command<PanelSnapshot>(host, 'team.get', { teamId });
      await command<unknown>(host, 'team.resume', {
        requestKey: 'resume-with-message-pending', expectedPlanVersion: beforeResume.version.planVersion, teamId,
      });
      await vi.waitFor(async () => {
        const snapshot = await command<PanelSnapshot>(host, 'team.get', { teamId });
        const outbox = await command<OutboxPage>(host, 'team.page', {
          teamId, version: snapshot.version, resource: 'outbox', limit: 20,
        });
        expect(outbox.items.find(item => item.kind === 'message' && item.recipientId === memberId)?.status).toBe('delivered');
        const message = fakeSdk.sent.find(message => message.threadId === workerSpawn.threadId && message.text.includes(messageText));
        expect(message?.text).toContain(messageText);
        expect(message?.text).not.toContain('bb_agent_teams_worker');
      }, { timeout: 5000, interval: 25 });
      expect(host.harness.sdk.callsTo('threads.spawn')).toHaveLength(1);
    } finally {
      service.controller.abort();
      await service.done;
    }
  });

  it('keeps oversized valid task history bounded and readable through root page cursors', async () => {
    const host = await startPluginHost();
    const created = await command<{ id: string; planVersion: number }>(host, 'team.create', {
      requestKey: 'large-history-create', name: 'Large history composition', projectId: 'project', originThreadId: 'captain-thread', environmentId: 'environment',
    });
    const instructions = '🧪'.repeat(8192);
    const added = await command<{ member: { id: string }; planVersion: number }>(host, 'member.add', {
      requestKey: 'large-history-member', expectedPlanVersion: created.planVersion, teamId: created.id, name: 'Worker', role: 'implementer',
      instructions, provider: 'provider', model: 'model', reasoning: 'medium', environmentId: 'environment', permissionMode: 'write',
    });
    const largeDescription = 'd'.repeat(20000);
    const acceptance = Array.from({ length: 96 }, () => 'a'.repeat(2048));
    const inputArtifacts = Array.from({ length: 2 }, (_, index) => ({
      kind: 'sha' as const, value: 'v'.repeat(2048), resource: '/project/fox', path: 'src/proof-' + index + '.ts',
    }));
    const largeTask = {
      key: 'large', kind: 'work' as const, name: 'Large task', description: largeDescription, acceptance,
      memberId: added.member.id, priority: 0, dependencies: [], writeResource: '/project/fox', inputArtifacts,
    };
    const smallTasks = Array.from({ length: 18 }, (_, index) => ({
      key: 'small-' + index, kind: 'work' as const, name: 'Small ' + index, description: 'Small task',
      acceptance: ['Unit tests pass'], memberId: added.member.id, priority: index + 1, dependencies: [],
      writeResource: '/project/fox', inputArtifacts: [],
    }));
    const planInput = {
      requestKey: 'large-history-plan', expectedPlanVersion: added.planVersion, teamId: created.id,
      add: [largeTask, ...smallTasks], update: [],
    };
    expect(Buffer.byteLength(JSON.stringify({ type: 'plan.apply', input: planInput }), 'utf8')).toBeLessThan(256 * 1024);
    expect(Buffer.byteLength(JSON.stringify({ instructions, largeDescription, acceptance, inputArtifacts }), 'utf8'))
      .toBeGreaterThan(PANEL_SNAPSHOT_MAX_BYTES);
    const plan = await command<{ taskIds: Record<string, string>; planVersion: number }>(host, 'plan.apply', planInput);
    const largeTaskId = plan.taskIds.large!;

    const snapshot = await command<PanelSnapshot>(host, 'team.get', { teamId: created.id });
    expect(Buffer.byteLength(JSON.stringify(snapshot), 'utf8')).toBeLessThanOrEqual(PANEL_SNAPSHOT_MAX_BYTES);
    expect(snapshot.counts).toMatchObject({ members: 1, tasks: 19 });
    expect(snapshot.tasks).toMatchObject({ total: 19, items: expect.any(Array) });
    expect(snapshot.tasks.items).toHaveLength(PANEL_SNAPSHOT_PAGE_SIZE);
    expect(snapshot.tasks.nextCursor).not.toBeNull();
    expect(snapshot.tasks.items.every(item => !('description' in item))).toBe(true);
    expect(snapshot.events.total).toBe(snapshot.counts.events);

    const expectedTaskIds = Object.values(plan.taskIds);
    const summaries = [...snapshot.tasks.items];
    let taskCursor = snapshot.tasks.nextCursor;
    for (let pageNumber = 0; taskCursor !== null && pageNumber < 10; pageNumber++) {
      const page = await command<TasksPage>(host, 'team.page', {
        teamId: created.id, version: snapshot.version, resource: 'tasks', cursor: taskCursor, limit: 5,
      });
      expect(page.total).toBe(expectedTaskIds.length);
      expect(page.version).toEqual(snapshot.version);
      expect(Buffer.byteLength(JSON.stringify(page), 'utf8')).toBeLessThanOrEqual(PANEL_PAGE_MAX_BYTES);
      summaries.push(...page.items);
      taskCursor = page.nextCursor;
    }
    expect(taskCursor).toBeNull();
    expect(new Set(summaries.map(item => item.id)).size).toBe(expectedTaskIds.length);
    expect(summaries.map(item => item.id).sort()).toEqual([...expectedTaskIds].sort());
    expect(summaries.find(item => item.id === largeTaskId)).not.toHaveProperty('description');

    const eventSummaries = [...snapshot.events.items];
    let eventCursor = snapshot.events.nextCursor;
    for (let pageNumber = 0; eventCursor !== null && pageNumber < 20; pageNumber++) {
      const page = await command<EventPage>(host, 'team.page', {
        teamId: created.id, version: snapshot.version, resource: 'events', cursor: eventCursor, limit: 5,
      });
      expect(page.total).toBe(snapshot.counts.events);
      expect(page.version).toEqual(snapshot.version);
      expect(Buffer.byteLength(JSON.stringify(page), 'utf8')).toBeLessThanOrEqual(PANEL_PAGE_MAX_BYTES);
      eventSummaries.push(...page.items);
      eventCursor = page.nextCursor;
    }
    expect(eventCursor).toBeNull();
    expect(eventSummaries).toHaveLength(snapshot.counts.events);
    expect(new Set(eventSummaries.map(item => item.sequence)).size).toBe(eventSummaries.length);

    const detail = await command<TaskPanelDetail>(host, 'task.get', { teamId: created.id, taskId: largeTaskId });
    expect(detail).toMatchObject({ task: { id: largeTaskId }, version: snapshot.version, counts: { acceptance: 96, inputArtifacts: 2 } });
    expect(detail.task).not.toHaveProperty('description');
    expect(Buffer.byteLength(JSON.stringify(detail), 'utf8')).toBeLessThanOrEqual(PANEL_SNAPSHOT_MAX_BYTES);

    const descriptionChunks: string[] = [];
    let descriptionCursor: string | undefined;
    let descriptionOffset = 0;
    for (let pageNumber = 0; pageNumber < 10; pageNumber++) {
      const page = await command<TaskDetailPage>(host, 'team.page', {
        teamId: created.id, version: snapshot.version, resource: 'taskDetail', taskId: largeTaskId, field: 'description',
        ...(descriptionCursor === undefined ? {} : { cursor: descriptionCursor }),
      });
      expect(page.total).toBe(1);
      expect(page.version).toEqual(snapshot.version);
      const item = page.items[0];
      if (!item || item.field !== 'description') throw new Error('Expected the task description chunk.');
      expect(item.value.offsetBytes).toBe(descriptionOffset);
      expect(item.value.totalBytes).toBe(Buffer.byteLength(largeDescription, 'utf8'));
      expect(Buffer.byteLength(item.value.text, 'utf8')).toBeLessThanOrEqual(PANEL_TEXT_CHUNK_MAX_BYTES);
      expect(Buffer.byteLength(JSON.stringify(page), 'utf8')).toBeLessThanOrEqual(PANEL_PAGE_MAX_BYTES);
      descriptionChunks.push(item.value.text);
      descriptionOffset += Buffer.byteLength(item.value.text, 'utf8');
      descriptionCursor = page.nextCursor ?? undefined;
      if (descriptionCursor === undefined) break;
    }
    expect(descriptionCursor).toBeUndefined();
    expect(descriptionOffset).toBe(Buffer.byteLength(largeDescription, 'utf8'));
    expect(descriptionChunks.join('')).toBe(largeDescription);

    const acceptedDetails: string[] = [];
    let acceptanceCursor: string | undefined;
    for (let pageNumber = 0; pageNumber < 10; pageNumber++) {
      const page = await command<TaskDetailPage>(host, 'team.page', {
        teamId: created.id, version: snapshot.version, resource: 'taskDetail', taskId: largeTaskId, field: 'acceptance',
        limit: PANEL_DETAIL_PAGE_MAX_ITEMS, ...(acceptanceCursor === undefined ? {} : { cursor: acceptanceCursor }),
      });
      expect(page.total).toBe(acceptance.length);
      expect(Buffer.byteLength(JSON.stringify(page), 'utf8')).toBeLessThanOrEqual(PANEL_PAGE_MAX_BYTES);
      for (const item of page.items) {
        if (item.field !== 'acceptance') throw new Error('Expected an acceptance detail item.');
        acceptedDetails.push(item.value);
      }
      acceptanceCursor = page.nextCursor ?? undefined;
      if (acceptanceCursor === undefined) break;
    }
    expect(acceptanceCursor).toBeUndefined();
    expect(acceptedDetails).toEqual(acceptance);
  });

  it('starts the runtime as a host background service and stops on abort', async () => {
    const host = await startPluginHost();
    const service = host.harness.behavior.runService('agent-teams-runtime');

    service.controller.abort();
    await expect(service.done).resolves.toBeUndefined();
  });
});
