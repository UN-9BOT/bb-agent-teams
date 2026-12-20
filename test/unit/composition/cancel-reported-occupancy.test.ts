import { reportedIdleAssignmentIsSettled } from '../../../src/domain/attempt-execution.js';
import Database from 'better-sqlite3';
import type { HostPort } from '../../../src/contracts/ports.js';
import { FakeHost } from '../runtime/fakes.js';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakePluginHost, makeThreadResponse, makeQueueEntry } from '@get-bb/plugin-sdk/testing';
import { describe, expect, it, vi } from 'vitest';
import { createBbHost } from '../../../src/bb-adapter/index.js';
import { createCollaborationService } from '../../../src/collaboration/index.js';
import type { Actor, Artifact, Decision, PluginState, TaskResult } from '../../../src/contracts/model.js';
import type { Command } from '../../../src/contracts/commands.js';
import type { Services } from '../../../src/contracts/ports.js';
import { createDomainService } from '../../../src/domain/index.js';
import { createCommandService } from '../../../src/interfaces/service.js';
import { dependencyBlocker } from '../../../src/runtime/selection.js';
import { createRuntime } from '../../../src/runtime/index.js';
import { createSqliteRepository, migrations } from '../../../src/storage/index.js';
import { createCompositionSdk, threadEventRow } from '../../fixtures/composition-sdk.js';
import { actor, NOW } from '../../fixtures/state.js';

// Real public services and SQLite own every tested attempt/report/release; only BB SDK is fake.
async function cancellationHarness(delivery: 'direct' | 'queued' = 'direct', gated = false, initialArtifacts: Artifact[] = [], attachInitially = gated) {
  const dataDir = await mkdtemp(join(tmpdir(), 'bb-agent-teams-cancel-reported-'));
  const composition = createCompositionSdk();
  // Subsequent real sends expose a native requested-row sequence, unlike the first spawn.
  if (delivery === 'direct') composition.sdk.threads = { ...composition.sdk.threads, send: async ({ threadId }) => ({ delivery: 'sent', messageSequence: Math.max(10, (composition.state.events.get(threadId)?.at(-1)?.seq ?? 0) + 1) }) };
  const queueControl = { unavailable: false };
  const readQueue = composition.sdk.threads?.queuedMessages?.list;
  if (!readQueue) throw new Error('SDK fixture has no queue endpoint');
  composition.sdk.threads = { ...composition.sdk.threads, queuedMessages: { list: async request => {
    if (queueControl.unavailable) throw new Error('Native queue read unavailable');
    return readQueue(request);
  } } };
  if (gated) {
    const content = 'immutable gated artifact fixture';
    composition.sdk.environments = { ...composition.sdk.environments,
      get: async ({ environmentId }) => ({ id: environmentId, projectId: 'project', path: '/project/fox', additionalPaths: [], hostId: 'test-host', status: 'ready', hostLifecycle: 'active' }),
      experimental_repos: async () => ({ repos: [{ rootPath: '/project/fox' }], truncated: false }),
    };
    composition.sdk.files = { read: async request => ({ path: request.path, content, contentEncoding: 'utf8', mimeType: 'text/plain', sha256: createHash('sha256').update(content).digest('hex'), sizeBytes: Buffer.byteLength(content) }) };
  }
  const fake = createFakePluginHost({ pluginId: 'bb-agent-teams', dataDir, sdk: composition.sdk });
  let database = fake.bb.storage.database();
  fake.bb.storage.migrate(database, migrations);
  let repository = createSqliteRepository(database);
  let nextId = 0;
  const clockControl = { now: NOW };
  const services: Services = { repository, clock: { now: () => clockControl.now }, ids: { next: prefix => prefix + '-' + ++nextId } };
  const adapter = createBbHost(fake.bb);
  let runtime = createRuntime(services, adapter, { intervalMs: 600_000 });
  function commandService() {
    return createCommandService({ domain: createDomainService(services), collaboration: createCollaborationService(services), runtime, repository });
  }
  const execute = (command: Command, caller: Actor = actor) => commandService().execute(command, caller);
  await execute({ type: 'team.create', input: { requestKey: 'create', name: 'Reported cancellation', projectId: 'project', originThreadId: 'captain-thread', environmentId: 'environment', limits: { parallel: 1 } } });
  const teamId = repository.read().teams[0]!.id;
  const version = () => repository.read().teams[0]!.planVersion;
  await execute({ type: 'member.add', input: { teamId, expectedPlanVersion: version(), requestKey: 'member', name: 'Worker', role: 'implementer', instructions: 'Report the assigned work', provider: 'provider', model: 'model', reasoning: 'medium', environmentId: 'environment', permissionMode: 'write' } });
  const memberId = repository.read().members[0]!.id;
  let reviewerId = '';
  if (gated) {
    await execute({ type: 'member.add', input: { teamId, expectedPlanVersion: version(), requestKey: 'reviewer', name: 'Reviewer', role: 'reviewer', instructions: 'Review the exact immutable source', provider: 'provider', model: 'model', reasoning: 'medium', environmentId: 'environment', permissionMode: 'read' } });
    reviewerId = repository.read().members.find(item => item.name === 'Reviewer')!.id;
  }
  await execute({ type: 'plan.apply', input: { teamId, expectedPlanVersion: version(), requestKey: 'plan', add: [{ key: 'work', kind: gated ? 'implementation' : 'work', name: 'Work', description: 'Cancellation must retain physical ownership', acceptance: ['Release only the current physical owner'], memberId, priority: 1, dependencies: [], writeResource: '/project/fox', inputArtifacts: initialArtifacts }], update: [], reviewChains: attachInitially ? [{ implementationKey: 'work', reviewerId, maxRepairRounds: 2 }] : [] } });
  const taskId = repository.read().tasks[0]!.id;
  await execute({ type: 'team.start', input: { teamId, expectedPlanVersion: version(), requestKey: 'start' } });
  await runtime.start();
  const attempt = repository.read().attempts[0];
  if (!attempt?.threadId) throw new Error('Public runtime dispatch must produce its actual thread receipt');
  const attemptId = attempt.id;
  const threadId = attempt.threadId;
  const worker: Actor = { ...actor, kind: 'worker', canManage: false, threadId };
  return {
    composition, queueControl, clockControl, fake, get repository() { return repository; }, execute, teamId, memberId, taskId, attemptId, threadId, worker, version,
    get runtime() { return runtime; },
    async restart() {
      runtime.dispose();
      runtime = createRuntime(services, adapter, { intervalMs: 600_000 });
      await runtime.start();
    },
    async reopen(start = true) {
      runtime.dispose();
      const file = database.name;
      expect(file).not.toBe(':memory:');
      expect(file.length).toBeGreaterThan(0);
      repository.close();
      database = new Database(file);
      repository = createSqliteRepository(database);
      services.repository = repository;
      runtime = createRuntime(services, adapter, { intervalMs: 600_000 });
      if (start) await runtime.start();
    },
    sibling(host: HostPort = adapter) {
      const connection = new Database(database.name);
      const siblingRepository = createSqliteRepository(connection);
      const controller = createRuntime({ ...services, repository: siblingRepository }, host, { intervalMs: 600_000 });
      return { runtime: controller, repository: siblingRepository, dispose() { controller.dispose(); siblingRepository.close(); } };
    },
    async dispose() {
      runtime.dispose();
      await fake.harness.lifecycle.dispose();
      if (database.open) repository.close();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

function expectHeld(h: Awaited<ReturnType<typeof cancellationHarness>>, result: TaskResult) {
  const saved = h.repository.read();
  expect(saved.tasks[0]).toMatchObject({ status: 'cancelled', currentAttemptId: h.attemptId });
  expect(saved.tasks[0]?.nextAttemptOrigin).toBeUndefined();
  expect(saved.attempts).toHaveLength(1);
  expect(saved.attempts[0]).toMatchObject({ status: 'failed', turnEnded: false, result });
  expect(saved.attempts[0]?.executionRelease).toBeUndefined();
  expect(saved.locks).toEqual([{ teamId: h.teamId, attemptId: h.attemptId, resource: '/project/fox' }]);
  expect(saved.members[0]).toMatchObject({ id: h.memberId, status: 'busy', threadId: h.threadId });
}

async function reservedImplementationAfterPublishFault(delivery: 'direct' | 'queued' = 'direct') {
  const h = await cancellationHarness(delivery, true, [], false);
  try {
    await h.execute({ type: 'attempt.report', input: { teamId: h.teamId, attemptId: h.attemptId, result: { outcome: 'succeeded', summary: 'Bootstrap actual existing native profile only', evidence: [], checks: [] } } }, h.worker);
    h.composition.state.queuedMessages.set(h.threadId, []);
    await h.runtime.tick();
    const reviewer = h.repository.read().members.find(item => item.name === 'Reviewer')!;
    await h.execute({ type: 'plan.apply', input: { teamId: h.teamId, expectedPlanVersion: h.version(), requestKey: 'last-gate-barrier-plan', add: [{ key: 'late-source', kind: 'implementation', name: 'Late gate barrier source', description: 'Capture actual reserved operation before SDK', acceptance: ['Latest gate policy must hold immediately before effect'], memberId: h.memberId, priority: 1, dependencies: [], writeResource: '/project/fox', inputArtifacts: [] }], update: [], reviewChains: [{ implementationKey: 'late-source', reviewerId: reviewer.id }] } });
    const source = h.repository.read().tasks.find(item => item.name === 'Late gate barrier source')!;
    let captured = false;
    const fault = vi.spyOn(h.fake.bb.realtime, 'publish').mockImplementation(() => {
      const state = h.repository.read();
      const slot = state.tasks.find(item => item.id === source.id);
      const operation = state.outbox.find(item => item.kind === 'assignment' && item.attemptId === slot?.currentAttemptId);
      if (operation?.status === 'pending') { captured = true; throw new Error('External publish fault after actual reservation commit'); }
    });
    const sends = h.fake.harness.sdk.callsTo('threads.send').length;
    try { await h.runtime.tick(); } finally { fault.mockRestore(); }
    expect(captured).toBe(true);
    const reserved = h.repository.read();
    const attempt = reserved.attempts.find(item => item.id === reserved.tasks.find(item => item.id === source.id)?.currentAttemptId)!;
    const operation = reserved.outbox.find(item => item.kind === 'assignment' && item.attemptId === attempt.id)!;
    expect(attempt.status).toBe('reserved');
    expect(operation).toMatchObject({ status: 'pending', leaseToken: null });
    expect(h.fake.harness.sdk.callsTo('threads.send')).toHaveLength(sends);
    return { h, source, attempt, operation, sends };
  } catch (error) { await h.dispose(); throw error; }
}

async function gatedTaskHarness(kind: 'implementation' | 'review' | 'repair', initialArtifacts: Artifact[] = []) {
  const h = await cancellationHarness('direct', true, initialArtifacts);
  const artifact: Artifact = { kind: 'sha', value: 'a'.repeat(40), resource: '/project/fox', path: 'src/main.ts' };
  const report = async (taskId: string, result: TaskResult) => {
    const attempt = h.repository.read().attempts.find(item => item.id === h.repository.read().tasks.find(task => task.id === taskId)?.currentAttemptId);
    if (!attempt?.threadId) throw new Error('Public gated dispatch did not produce its bound attempt');
    const caller: Actor = { ...actor, kind: 'worker', canManage: false, threadId: attempt.threadId };
    return h.execute({ type: 'attempt.report', input: { teamId: h.teamId, attemptId: attempt.id, result } }, caller);
  };
  const idle = async (taskId: string) => {
    const attempt = h.repository.read().attempts.find(item => item.id === h.repository.read().tasks.find(task => task.id === taskId)?.currentAttemptId);
    if (!attempt?.threadId) throw new Error('Gated task has no actual thread');
    h.composition.state.queuedMessages.set(attempt.threadId, []);
    await h.runtime.tick();
  };
  let taskId = h.taskId;
  if (kind !== 'implementation') {
    await report(taskId, { outcome: 'succeeded', summary: 'Public implementation produced A', evidence: [], checks: [], artifact });
    await idle(taskId);
    taskId = h.repository.read().tasks.find(item => item.kind === 'review')!.id;
    if (kind === 'repair') {
      await report(taskId, { outcome: 'succeeded', summary: 'A requires a repair', evidence: [], checks: [], artifact, verdict: 'changes_requested', findings: [{ id: 'public-finding', location: 'src/main.ts', severity: 'medium', reason: 'One case needs repair', expectedCheck: 'Add the missing case' }] });
      await idle(taskId);
      taskId = h.repository.read().tasks.find(item => item.kind === 'repair')!.id;
    }
  }
  return { h, taskId, artifact, report, idle };
}

async function reservedGatedRoleAfterPublishFault(kind: 'review' | 'repair') {
  const g = await gatedTaskHarness('implementation');
  const { h, artifact } = g;
  try {
    if (kind === 'repair') {
      await g.report(g.taskId, { outcome: 'succeeded', summary: 'Actual source before repair reservation capture', evidence: [], checks: [], artifact });
      await g.idle(g.taskId);
    }
    let captured = false;
    const fault = vi.spyOn(h.fake.bb.realtime, 'publish').mockImplementation(() => {
      const state = h.repository.read();
      const target = state.tasks.find(item => item.kind === kind);
      const operation = state.outbox.find(item => item.kind === 'assignment' && item.attemptId === target?.currentAttemptId);
      if (operation?.status === 'pending') { captured = true; throw new Error('External publish fault after actual role reservation commit'); }
    });
    try {
      if (kind === 'review') {
        await g.report(g.taskId, { outcome: 'succeeded', summary: 'Actual source before readonly review reservation capture', evidence: [], checks: [], artifact });
        await g.idle(g.taskId);
      } else {
        const review = h.repository.read().tasks.find(item => item.kind === 'review')!;
        await g.report(review.id, { outcome: 'succeeded', summary: 'Actual readonly reviewer requests repair before capture', evidence: [], checks: [], artifact, verdict: 'changes_requested', findings: [{ id: 'public-finding', location: 'src/main.ts', severity: 'medium', reason: 'One case needs repair', expectedCheck: 'Add the missing case' }] });
        await g.idle(review.id);
      }
    } finally { fault.mockRestore(); }
    expect(captured).toBe(true);
    const state = h.repository.read();
    const task = state.tasks.find(item => item.kind === kind)!;
    const attempt = state.attempts.find(item => item.id === task.currentAttemptId)!;
    const operation = state.outbox.find(item => item.kind === 'assignment' && item.attemptId === attempt.id)!;
    expect(attempt.status).toBe('reserved');
    expect(operation).toMatchObject({ status: 'pending', leaseToken: null });
    return { h, task, attempt, operation };
  } catch (error) { await h.dispose(); throw error; }
}

const intentDefects = ['options', 'question', 'reason', 'requester', 'createdAt', 'target'] as const;
function mixQuestionIntent(decision: Decision, field: typeof intentDefects[number], foreignTarget: string) {
  if (field === 'options') decision.options = ['Continue'];
  else if (field === 'question') decision.question += ' negative mixed question';
  else if (field === 'reason') decision.reason += ' negative mixed reason';
  else if (field === 'requester') decision.requestedBy = 'negative-foreign-requester';
  else if (field === 'createdAt') decision.createdAt += 1;
  else decision.taskId = foreignTarget;
}

const associationDefects = ['missing', 'foreign recipient', 'foreign team', 'foreign operation', 'foreign frame', 'foreign task', 'duplicate'] as const;
function corruptAssignmentAssociation(state: PluginState, attemptId: string, defect: typeof associationDefects[number]) {
  const row = state.outbox.find(item => item.kind === 'assignment' && item.attemptId === attemptId)!;
  if (defect === 'missing') state.outbox = state.outbox.filter(item => item.id !== row.id);
  else if (defect === 'foreign recipient') row.recipientId = 'negative-foreign-recipient';
  else if (defect === 'foreign team') row.teamId = 'negative-foreign-team';
  else if (defect === 'foreign operation') row.operationKey += '-negative-foreign-operation';
  else if (defect === 'foreign frame') row.text += '\nnegative-mixed-frame';
  else if (defect === 'foreign task') row.taskId = 'negative-foreign-task';
  else state.outbox.push({ ...row, id: row.id + '-negative-duplicate', operationKey: row.operationKey + '-negative-duplicate' });
}

const gatedKinds: Array<'implementation' | 'review' | 'repair'> = ['implementation', 'review', 'repair'];
const invalidChainConditions = ['approved', 'abandoned', 'missing gate', 'foreign gate', 'missing round', 'foreign round', 'stale round', 'completed round', 'foreign source', 'foreign source gate', 'wrong artifact'];

async function runningGenericSource(parentReport?: TaskResult, scope: 'gated' | 'ungated' = 'gated', priorCursor?: number) {
  const h = await cancellationHarness('direct', true, [], false);
  try {
      await h.execute({ type: 'attempt.report', input: { teamId: h.teamId, attemptId: h.attemptId, result: { outcome: 'succeeded', summary: 'Only establish the existing bound profile', evidence: [], checks: [] } } }, h.worker);
      h.composition.state.queuedMessages.set(h.threadId, []);
      await h.runtime.tick();
      const reviewer = h.repository.read().members.find(item => item.name === 'Reviewer')!;
      if (priorCursor !== undefined) h.composition.state.events.set(h.threadId, [...(h.composition.state.events.get(h.threadId) ?? []), threadEventRow(h.threadId, priorCursor, 'turn/completed', { kind: 'turn', turnId: 'old-unrelated-turn' }, { status: 'completed', providerThreadId: 'old-unrelated-provider' })]);
      await h.execute({ type: 'plan.apply', input: { teamId: h.teamId, expectedPlanVersion: h.version(), requestKey: 'native-only-parent-plan', add: [{ key: 'native-source', kind: 'implementation', name: 'Native-only source', description: 'No structured report is returned', acceptance: ['Recovery must not fabricate output'], memberId: h.memberId, priority: 1, dependencies: [], writeResource: '/project/fox', inputArtifacts: [] }], update: [], reviewChains: scope === 'gated' ? [{ implementationKey: 'native-source', reviewerId: reviewer.id }] : [] } });
      await h.runtime.tick();
      const before = h.repository.read();
      const source = before.tasks.find(item => item.name === 'Native-only source')!;
      const attempt = before.attempts.find(item => item.id === source.currentAttemptId)!;
      const assignment = before.outbox.find(row => row.kind === 'assignment' && row.attemptId === attempt.id)!;
      expect(assignment.deliveryProof).toMatchObject({ kind: 'request_sequence', threadId: h.threadId, messageSequence: 10 });
      const thread = h.composition.state.threads.get(h.threadId);
      if (!thread) throw new Error('Actual bound native thread disappeared');
      const priorEvents = h.composition.state.events.get(h.threadId) ?? [];
      h.composition.state.events.set(h.threadId, [...priorEvents,
        threadEventRow(h.threadId, 10, 'client/turn/requested', { kind: 'thread' }, { requestId: 'native-only-request', input: [{ type: 'text', text: attempt.snapshot.text }] }),
        threadEventRow(h.threadId, 11, 'turn/input/accepted', { kind: 'turn', turnId: 'native-only-turn' }, { clientRequestId: 'native-only-request', providerThreadId: 'native-only-provider' }),
        threadEventRow(h.threadId, 12, 'turn/started', { kind: 'turn', turnId: 'native-only-turn' }, { providerThreadId: 'native-only-provider' }),
      ]);
      await h.fake.harness.behavior.emitThreadEvent('thread.active', { thread });
      await vi.waitFor(() => expect(h.repository.read().attempts.find(item => item.id === attempt.id)).toMatchObject({ requestId: 'native-only-request', turnId: 'native-only-turn', turnEnded: false }));
      if (parentReport) await h.execute({ type: 'attempt.report', input: { teamId: h.teamId, attemptId: attempt.id, result: parentReport } }, h.worker);
    return { h, source, attempt, async request() {
      // A blocked report can precede a manager request; succeeded/failed tasks cannot enter a new wait.
      await h.execute({ type: 'decision.request', input: { teamId: h.teamId, taskId: source.id, question: 'Recover the missing native-only output?', reason: 'Genuine native end without structured result', options: ['Continue', 'Stop this review chain'], requestKey: 'native-only-owner-request' } });
      return h.repository.read().decisions.find(item => item.taskId === source.id && item.status === 'open')!;
    }, async end() {
      h.composition.state.events.set(h.threadId, [...(h.composition.state.events.get(h.threadId) ?? []), threadEventRow(h.threadId, 13, 'turn/completed', { kind: 'turn', turnId: 'native-only-turn' }, { status: 'completed', providerThreadId: 'native-only-provider' })]);
      await h.fake.harness.behavior.emitThreadEvent('thread.idle', { thread, lastAssistantText: null });
      await vi.waitFor(() => expect(h.repository.read().attempts.find(item => item.id === attempt.id)?.turnEnded).toBe(true));
      // Native callbacks coalesce ticks; finish that observer pass before the next owner action.
      await h.runtime.tick();
    } };
  } catch (error) { await h.dispose(); throw error; }
}

async function runningGenericQuestion(parentReport?: TaskResult, scope: 'gated' | 'ungated' = 'gated') {
  const source = await runningGenericSource(parentReport, scope);
  try { return { ...source, decision: await source.request() }; }
  catch (error) { await source.h.dispose(); throw error; }
}

describe('public cancellation of reported physical occupancy', () => {
  it('continues the same source through a generic owner decision after genuine native-only end without inventing output', async () => {
    const f = await runningGenericQuestion();
    const { h, source, attempt, decision } = f;
    try {
      await f.end();
      const settled = h.repository.readWithProofs();
      expect(settled.state.attempts.find(item => item.id === attempt.id)?.result).toBeNull();
      expect(settled.proofs.get('report-acceptance', attempt.id)).toBeNull();

      expect(decision.continuationTarget).toBeUndefined();
      const history = h.repository.read();
      await h.execute({ type: 'decision.answer', input: { teamId: h.teamId, decisionId: decision.id, answer: 'Continue', requestKey: 'native-only-owner-continue' } });
      await h.runtime.tick();
      const after = h.repository.readWithProofs();
      const recovery = after.state.tasks.find(item => item.id === source.id)!;
      expect(recovery.kind).toBe('implementation');
      expect(recovery.inputArtifacts).toEqual([]);
      expect(recovery.currentAttemptId).not.toBeNull();
      expect(recovery.currentAttemptId, JSON.stringify({ binding: after.proofs.get('generic-decision-request', decision.id), task: recovery, decision: after.state.decisions.find(item => item.id === decision.id), attempts: after.state.attempts.filter(item => item.taskId === source.id), member: after.state.members.find(item => item.id === h.memberId) })).not.toBe(attempt.id);
      const next = after.state.attempts.find(item => item.id === recovery.currentAttemptId)!;
      expect(next).toMatchObject({ origin: 'decision', threadId: h.threadId });
      expect(next.snapshot.continuation).toEqual({ decisionId: decision.id, answer: 'Continue' });
      expect(after.state.outbox.find(row => row.kind === 'assignment' && row.attemptId === next.id)).toMatchObject({ status: 'delivered', deliveryProof: { kind: 'request_sequence', messageSequence: 14 } });
      expect(after.state.tasks.filter(item => item.kind === 'repair')).toHaveLength(0);
      expect(after.state.rounds).toEqual(history.rounds);
      for (const old of history.attempts) expect(after.state.attempts.find(item => item.id === old.id)).toEqual(old);
      expect(after.state.decisions.find(item => item.id === decision.id)?.continuationTarget).toBeUndefined();
      const sends = h.fake.harness.sdk.callsTo('threads.send').length;
      const grantedAttempts = structuredClone(after.state.attempts);
      await h.execute({ type: 'decision.answer', input: { teamId: h.teamId, decisionId: decision.id, answer: 'Continue', requestKey: 'native-only-owner-continue' } });
      await h.execute({ type: 'decision.answer', input: { teamId: h.teamId, decisionId: decision.id, answer: 'Continue', requestKey: 'native-only-identical-answer-new-key' } });
      await h.runtime.tick();
      expect(h.repository.read().attempts).toEqual(grantedAttempts);
      expect(h.fake.harness.sdk.callsTo('threads.send')).toHaveLength(sends);
      expect(after.state.tasks.find(item => item.id === source.id)?.result).toBeNull();
      expect(after.state.rounds.find(item => item.id === source.reviewRoundId)?.artifact).toBeNull();
      expect(after.proofs.get('report-acceptance', attempt.id)).toBeNull();
      const thread = h.composition.state.threads.get(h.threadId);
      if (!thread) throw new Error('Actual continued native thread disappeared');
      h.composition.state.events.set(h.threadId, [...(h.composition.state.events.get(h.threadId) ?? []),
        threadEventRow(h.threadId, 14, 'client/turn/requested', { kind: 'thread' }, { requestId: 'continued-source-request', input: [{ type: 'text', text: next.snapshot.text }] }),
        threadEventRow(h.threadId, 15, 'turn/input/accepted', { kind: 'turn', turnId: 'continued-source-turn' }, { clientRequestId: 'continued-source-request', providerThreadId: 'continued-source-provider' }),
        threadEventRow(h.threadId, 16, 'turn/started', { kind: 'turn', turnId: 'continued-source-turn' }, { providerThreadId: 'continued-source-provider' }),
      ]);
      await h.fake.harness.behavior.emitThreadEvent('thread.active', { thread });
      await vi.waitFor(() => expect(h.repository.read().attempts.find(item => item.id === next.id)?.turnId).toBe('continued-source-turn'));
      const produced: TaskResult = { outcome: 'succeeded', summary: 'Actual output after owner generic continuation', evidence: [], checks: [], artifact: { kind: 'sha', value: 'b'.repeat(40), resource: '/project/fox', path: 'src/main.ts' } };
      await h.execute({ type: 'attempt.report', input: { teamId: h.teamId, attemptId: next.id, result: produced } }, h.worker);
      const completed = h.repository.readWithProofs();
      expect(completed.state.tasks.find(item => item.id === source.id)?.result).toEqual(produced);
      expect(completed.proofs.get('report-acceptance', next.id)).not.toBeNull();
      expect(completed.proofs.get('report-acceptance', attempt.id)).toBeNull();
    } finally { await h.dispose(); }
  });

  it.each(['Continue', '  Stop? Keep working on this exact assignment  '])('retains a busy physical owner after generic answer %j and grants once only after genuine end', async answer => {
    const f = await runningGenericQuestion();
    const { h, source, attempt, decision } = f;
    try {
      const before = h.repository.read();
      await h.execute({ type: 'decision.answer', input: { teamId: h.teamId, decisionId: decision.id, answer, requestKey: 'answer-before-physical-end' } });
      await h.runtime.tick();
      const held = h.repository.read();
      expect(held.tasks.find(item => item.id === source.id)?.currentAttemptId).toBe(attempt.id);
      expect(held.attempts.filter(item => item.taskId === source.id)).toHaveLength(1);
      expect(held.attempts.find(item => item.id === attempt.id)).toMatchObject({ turnEnded: false, result: null });
      expect(held.members.find(item => item.id === h.memberId)?.status).toBe('busy');
      expect(held.locks).toEqual(before.locks);
      expect(held.decisions.find(item => item.id === decision.id)).toMatchObject({ status: 'answered', answer });
      await f.end();
      await h.runtime.tick();
      const after = h.repository.readWithProofs();
      const added = after.state.attempts.filter(item => !before.attempts.some(prior => prior.id === item.id));
      expect(added).toHaveLength(1);
      expect(added[0]).toMatchObject({ taskId: source.id, origin: 'decision', snapshot: { continuation: { decisionId: decision.id, answer } } });
      expect(after.state.outbox.find(item => item.kind === 'assignment' && item.attemptId === added[0]!.id)?.status).toBe('delivered');
      expect(after.proofs.get('report-acceptance', attempt.id)).toBeNull();
    } finally { await h.dispose(); }
  });

  it('keeps canonical selected Stop from granting a generic continuation', async () => {
    const f = await runningGenericQuestion();
    const { h, source, attempt, decision } = f;
    try {
      await f.end();
      const before = h.repository.read();
      await h.execute({ type: 'decision.answer', input: { teamId: h.teamId, decisionId: decision.id, answer: ' STOP THIS REVIEW CHAIN ', requestKey: 'canonical-generic-stop' } });
      await h.runtime.tick();
      const after = h.repository.readWithProofs();
      expect(after.state.attempts).toEqual(before.attempts);
      expect(after.state.outbox.filter(item => item.kind === 'assignment')).toEqual(before.outbox.filter(item => item.kind === 'assignment'));
      expect(after.state.tasks.find(item => item.id === source.id)?.currentAttemptId).toBe(attempt.id);
      expect(after.state.decisions.find(item => item.id === decision.id)).toMatchObject({ status: 'answered', answer: ' STOP THIS REVIEW CHAIN ' });
      expect(after.proofs.get('report-acceptance', attempt.id)).toBeNull();
    } finally { await h.dispose(); }
  });

  it('does not revive a later explicit cancellation with an old generic answer', async () => {
    const f = await runningGenericQuestion();
    const { h, source, attempt, decision } = f;
    try {
      await f.end();
      await h.execute({ type: 'task.cancel', input: { teamId: h.teamId, taskId: source.id, expectedPlanVersion: h.version(), requestKey: 'cancel-before-generic-answer' } });
      const before = h.repository.read();
      await h.execute({ type: 'decision.answer', input: { teamId: h.teamId, decisionId: decision.id, answer: 'Continue', requestKey: 'late-generic-answer' } });
      await h.runtime.tick();
      const after = h.repository.readWithProofs();
      expect(after.state.attempts).toEqual(before.attempts);
      expect(after.state.tasks.find(item => item.id === source.id)?.status).toBe('cancelled');
      expect(after.state.decisions.find(item => item.id === decision.id)?.continuationAttemptId).toBeUndefined();
      expect(after.proofs.get('report-acceptance', attempt.id)).toBeNull();
    } finally { await h.dispose(); }
  });

  it('continues a real blocked report requested in the same assignment without rewriting accepted parent history', async () => {
    const blocked: TaskResult = { outcome: 'blocked', summary: 'Actual blocked A before the manager question', evidence: ['No completed output'], checks: [] };
    const f = await runningGenericQuestion(blocked);
    const { h, source, attempt, decision } = f;
    try {
      await f.end();
      const before = h.repository.readWithProofs();
      const old = before.state.attempts.find(item => item.id === attempt.id)!;
      expect(old.result).toEqual(blocked);
      const receipt = before.proofs.get('report-acceptance', attempt.id);
      expect(receipt).not.toBeNull();
      await h.execute({ type: 'decision.answer', input: { teamId: h.teamId, decisionId: decision.id, answer: 'Continue', requestKey: 'blocked-frame-owner-continue' } });
      await h.runtime.tick();
      const after = h.repository.readWithProofs();
      const added = after.state.attempts.filter(item => item.taskId === source.id && !before.state.attempts.some(prior => prior.id === item.id));
      expect(added).toHaveLength(1);
      expect(added[0]).toMatchObject({ origin: 'decision', snapshot: { continuation: { decisionId: decision.id, answer: 'Continue' } } });
      expect(after.state.outbox.find(item => item.kind === 'assignment' && item.attemptId === added[0]!.id)?.status).toBe('delivered');
      expect(after.state.tasks.find(item => item.id === source.id)?.result).toBeNull();
      expect(after.state.attempts.find(item => item.id === attempt.id)).toEqual(old);
      expect(after.proofs.get('report-acceptance', attempt.id)).toEqual(receipt);
    } finally { await h.dispose(); }
  });

  it.each(['pending', 'succeeded'] as const)('preserves actual later ungated manual %s intent against the old generic question', async phase => {
    const f = await runningGenericQuestion(undefined, 'ungated');
    const { h, source, attempt, decision } = f;
    try {
      await f.end();
      await h.execute({ type: 'task.cancel', input: { teamId: h.teamId, taskId: source.id, expectedPlanVersion: h.version(), requestKey: 'ungated-cancel-before-manual' } });
      await h.execute({ type: 'task.retry', input: { teamId: h.teamId, taskId: source.id, expectedPlanVersion: h.version(), requestKey: 'ungated-new-manual-intent', reason: 'Actual newer manual request must win' } });
      let successfulAttemptId: string | null = null;
      if (phase === 'succeeded') {
        await h.runtime.tick();
        const manual = h.repository.read().attempts.find(item => item.taskId === source.id && item.origin === 'manual')!;
        expect(manual.snapshot.continuation).toBeUndefined();
        const thread = h.composition.state.threads.get(h.threadId);
        if (!thread) throw new Error('Actual manual native thread disappeared');
        h.composition.state.events.set(h.threadId, [...(h.composition.state.events.get(h.threadId) ?? []),
          threadEventRow(h.threadId, 14, 'client/turn/requested', { kind: 'thread' }, { requestId: 'manual-success-request', input: [{ type: 'text', text: manual.snapshot.text }] }),
          threadEventRow(h.threadId, 15, 'turn/input/accepted', { kind: 'turn', turnId: 'manual-success-turn' }, { clientRequestId: 'manual-success-request', providerThreadId: 'manual-success-provider' }),
          threadEventRow(h.threadId, 16, 'turn/started', { kind: 'turn', turnId: 'manual-success-turn' }, { providerThreadId: 'manual-success-provider' }),
        ]);
        await h.fake.harness.behavior.emitThreadEvent('thread.active', { thread });
        await vi.waitFor(() => expect(h.repository.read().attempts.find(item => item.id === manual.id)?.turnId).toBe('manual-success-turn'));
        await h.execute({ type: 'attempt.report', input: { teamId: h.teamId, attemptId: manual.id, result: { outcome: 'succeeded', summary: 'Actual later manual success B', evidence: [], checks: [] } } }, h.worker);
        h.composition.state.events.set(h.threadId, [...(h.composition.state.events.get(h.threadId) ?? []), threadEventRow(h.threadId, 17, 'turn/completed', { kind: 'turn', turnId: 'manual-success-turn' }, { status: 'completed', providerThreadId: 'manual-success-provider' })]);
        await h.fake.harness.behavior.emitThreadEvent('thread.idle', { thread, lastAssistantText: null });
        await vi.waitFor(() => expect(h.repository.read().attempts.find(item => item.id === manual.id)?.turnEnded).toBe(true));
        await h.runtime.tick();
        successfulAttemptId = manual.id;
      }
      const before = h.repository.readWithProofs();
      const receipt = successfulAttemptId ? before.proofs.get('report-acceptance', successfulAttemptId) : null;
      await h.execute({ type: 'decision.answer', input: { teamId: h.teamId, decisionId: decision.id, answer: '  Continue after the old question  ', requestKey: 'answer-old-question-after-manual' } });
      await h.runtime.tick();
      const after = h.repository.readWithProofs();
      expect(after.state.attempts.filter(item => item.taskId === source.id)).toHaveLength(2);
      expect(after.state.attempts.filter(item => item.taskId === source.id && item.origin === 'decision')).toHaveLength(0);
      expect(after.state.attempts.find(item => item.id === attempt.id)).toEqual(before.state.attempts.find(item => item.id === attempt.id));
      expect(after.proofs.get('report-acceptance', attempt.id)).toBeNull();
      if (successfulAttemptId) {
        expect(after.state.tasks.find(item => item.id === source.id)).toEqual(before.state.tasks.find(item => item.id === source.id));
        expect(after.proofs.get('report-acceptance', successfulAttemptId)).toEqual(receipt);
        expect(receipt).not.toBeNull();
      } else expect(after.state.attempts.find(item => item.taskId === source.id && item.origin === 'manual')?.snapshot.continuation).toBeUndefined();
      expect(after.state.decisions.find(item => item.id === decision.id)).toMatchObject({ answer: '  Continue after the old question  ' });
    } finally { await h.dispose(); }
  });

  it('rejects a second open generic question for the actual same task without replacing its binding', async () => {
    const f = await runningGenericQuestion();
    const { h, source, decision } = f;
    try {
      const before = h.repository.readWithProofs();
      const binding = before.proofs.get('generic-decision-request', decision.id);
      await expect(h.execute({ type: 'decision.request', input: { teamId: h.teamId, taskId: source.id, question: 'A competing question', reason: 'Must not replace the first real question', options: ['Continue', 'Stop'], requestKey: 'second-open-question' } })).rejects.toMatchObject({ code: 'conflict' });
      const after = h.repository.readWithProofs();
      expect(after.state).toEqual(before.state);
      expect(after.proofs.get('generic-decision-request', decision.id)).toEqual(binding);
    } finally { await h.dispose(); }
  });

  it.each(['missing', 'foreign'] as const)('rejects generic native-only settlement with %s request/turn identity', async kind => {
    const f = await runningGenericQuestion();
    const { h, source, attempt, decision } = f;
    try {
      await f.end();
      // Explicit negative restore: a terminal status/end flag alone cannot stand in for the original joined turn.
      h.repository.transaction(state => {
        const parent = state.attempts.find(item => item.id === attempt.id)!;
        parent.requestId = kind === 'missing' ? null : 'foreign-native-request';
        parent.turnId = kind === 'missing' ? null : 'foreign-native-turn';
      });
      const before = h.repository.read();
      await h.execute({ type: 'decision.answer', input: { teamId: h.teamId, decisionId: decision.id, answer: 'Continue', requestKey: 'answer-after-native-identity-restore' } });
      await h.runtime.tick();
      const after = h.repository.read();
      expect(after.attempts.filter(item => item.taskId === source.id)).toEqual(before.attempts.filter(item => item.taskId === source.id));
      expect(after.outbox.filter(item => item.kind === 'assignment')).toEqual(before.outbox.filter(item => item.kind === 'assignment'));
    } finally { await h.dispose(); }
  });

  it.each(['unreported', 'blocked'] as const)('continues an original ungated %s question after actual authorized source attachment without rewriting its old frame', async phase => {
    const f = await runningGenericQuestion(phase === 'blocked' ? { outcome: 'blocked', summary: 'Actual blocked source before authorized attachment', evidence: [], checks: [] } : undefined, 'ungated');
    const { h, source, attempt, decision } = f;
    try {
      const original = h.repository.readWithProofs();
      const oldFrame = original.state.attempts.find(item => item.id === attempt.id)!.snapshot;
      expect(oldFrame.task).toMatchObject({ gateId: null, reviewRoundId: null });
      const requestBinding = original.proofs.get('generic-decision-request', decision.id);
      const reviewer = original.state.members.find(item => item.name === 'Reviewer')!;
      await h.execute({ type: 'plan.apply', input: { teamId: h.teamId, expectedPlanVersion: h.version(), requestKey: 'attach-existing-question-source', add: [], update: [], reviewChains: [{ implementationKey: source.id, reviewerId: reviewer.id }] } });
      const attached = h.repository.readWithProofs();
      const effective = attached.state.tasks.find(item => item.id === source.id)!;
      expect(effective.gateId).not.toBeNull();
      expect(attached.proofs.get('source-attachment', effective.reviewRoundId!)).not.toBeNull();
      expect(attached.state.attempts.find(item => item.id === attempt.id)?.snapshot).toEqual(oldFrame);
      await f.end();
      const before = h.repository.read();
      await h.execute({ type: 'decision.answer', input: { teamId: h.teamId, decisionId: decision.id, answer: 'Continue in the authorized new chain', requestKey: 'continue-attached-question-source' } });
      await h.runtime.tick();
      const after = h.repository.readWithProofs();
      const added = after.state.attempts.filter(item => item.taskId === source.id && !before.attempts.some(prior => prior.id === item.id));
      expect(added).toHaveLength(1);
      expect(added[0]).toMatchObject({ origin: 'decision', snapshot: { task: { gateId: effective.gateId, reviewRoundId: effective.reviewRoundId }, continuation: { decisionId: decision.id, answer: 'Continue in the authorized new chain' } } });
      expect(after.state.outbox.find(item => item.kind === 'assignment' && item.attemptId === added[0]!.id)?.status).toBe('delivered');
      expect(after.state.attempts.find(item => item.id === attempt.id)?.snapshot).toEqual(oldFrame);
      expect(after.proofs.get('generic-decision-request', decision.id)).toEqual(requestBinding);
      expect(after.proofs.get('report-acceptance', attempt.id)).toEqual(original.proofs.get('report-acceptance', attempt.id));
      expect(after.state.decisions.find(item => item.id === decision.id)?.continuationTarget).toBeUndefined();
    } finally { await h.dispose(); }
  });

  it.each(['retained', 'lost'] as const)('does not downgrade reported generic intent after receipt/projection loss with %s marker', async marker => {
    const f = await runningGenericQuestion({ outcome: 'blocked', summary: 'Actual canonical blocked A at request time', evidence: [], checks: [] });
    const { h, source, attempt, decision } = f;
    try {
      await f.end();
      const accepted = h.repository.readWithProofs();
      expect(accepted.proofs.get('report-acceptance', attempt.id)).not.toBeNull();
      const request = accepted.proofs.get('generic-decision-request', decision.id);
      const reportNotifications = accepted.state.outbox.filter(row => row.kind === 'notification' && row.attemptId === attempt.id && accepted.state.events.some(event => event.id === row.eventId && event.summary === 'Task ' + source.id + ': blocker report recorded.'));
      expect(reportNotifications).toHaveLength(1);
      // Deliberate partial restore of the report only, not a new unreported producer history.
      const removed = h.fake.bb.storage.database().prepare<[string]>("DELETE FROM bb_agent_teams_private_proofs WHERE proof_kind='report-acceptance' AND entity_id=?").run(attempt.id);
      expect(removed.changes).toBe(1);
      h.repository.transaction(state => {
        state.attempts.find(item => item.id === attempt.id)!.result = null;
        state.tasks.find(item => item.id === source.id)!.result = null;
        if (marker === 'lost') {
          state.outbox = state.outbox.filter(row => !reportNotifications.some(report => report.id === row.id));
          state.events = state.events.filter(event => !reportNotifications.some(report => report.eventId === event.id));
        }
      });
      const before = h.repository.read();
      await h.execute({ type: 'decision.answer', input: { teamId: h.teamId, decisionId: decision.id, answer: 'Continue', requestKey: 'answer-after-report-loss' } });
      await h.runtime.tick();
      const after = h.repository.readWithProofs();
      expect(after.state.attempts).toEqual(before.attempts);
      expect(after.state.outbox.filter(item => item.kind === 'assignment')).toEqual(before.outbox.filter(item => item.kind === 'assignment'));
      expect(after.proofs.get('report-acceptance', attempt.id)).toBeNull();
      expect(after.proofs.get('generic-decision-request', decision.id)).toEqual(request);
    } finally { await h.dispose(); }
  });

  it.each(['missing', 'unknown-version', 'legacy-absent-phase'] as const)('does not authorize or backfill a %s generic request binding', async kind => {
    const f = await runningGenericQuestion();
    const { h, source, attempt, decision } = f;
    try {
      await f.end();
      const row = h.repository.readWithProofs().proofs.get('generic-decision-request', decision.id);
      if (!row) throw new Error('Actual request binding was not produced');
      const database = h.fake.bb.storage.database();
      if (kind === 'missing') database.prepare<[string]>("DELETE FROM bb_agent_teams_private_proofs WHERE proof_kind='generic-decision-request' AND entity_id=?").run(decision.id);
      if (kind === 'unknown-version') database.prepare<[string]>("UPDATE bb_agent_teams_private_proofs SET record_version=99 WHERE proof_kind='generic-decision-request' AND entity_id=?").run(decision.id);
      if (kind === 'legacy-absent-phase') {
        const body: Record<string, unknown> = JSON.parse(row.body);
        delete body.parentReceiptDigest;
        database.prepare<[string, string]>("UPDATE bb_agent_teams_private_proofs SET body=? WHERE proof_kind='generic-decision-request' AND entity_id=?").run(JSON.stringify(body), decision.id);
      }
      const before = h.repository.readWithProofs();
      const missingOrUntrusted = before.proofs.get('generic-decision-request', decision.id);
      await h.execute({ type: 'decision.request', input: { teamId: h.teamId, taskId: source.id, question: 'Recover the missing native-only output?', reason: 'Genuine native end without structured result', options: ['Continue', 'Stop this review chain'], requestKey: 'native-only-owner-request' } });
      expect(h.repository.readWithProofs().proofs.get('generic-decision-request', decision.id)).toEqual(missingOrUntrusted);
      const answer: Command = { type: 'decision.answer', input: { teamId: h.teamId, decisionId: decision.id, answer: 'Continue', requestKey: 'answer-untrusted-request-binding' } };
      if (kind === 'missing') await h.execute(answer); // Existing display-only audit; it still has zero continuation authority.
      else {
        const beforeAnswer = h.repository.read();
        const privateBefore = database.prepare('SELECT * FROM bb_agent_teams_private_proofs ORDER BY proof_kind,entity_id,generation').all();
        await expect(h.execute(answer)).rejects.toMatchObject({ code: 'conflict' });
        expect(h.repository.read()).toEqual(beforeAnswer);
        expect(database.prepare('SELECT * FROM bb_agent_teams_private_proofs ORDER BY proof_kind,entity_id,generation').all()).toEqual(privateBefore);
      }
      await h.runtime.tick();
      const after = h.repository.readWithProofs();
      expect(after.state.attempts).toEqual(before.state.attempts);
      expect(after.state.outbox.filter(item => item.kind === 'assignment')).toEqual(before.state.outbox.filter(item => item.kind === 'assignment'));
      expect(after.proofs.get('generic-decision-request', decision.id)).toEqual(missingOrUntrusted);
      expect(after.proofs.get('report-acceptance', attempt.id)).toBeNull();
    } finally { await h.dispose(); }
  });

  it('does not produce an Unreported binding when a genuine accepted report marker survives before the new request', async () => {
    const f = await runningGenericSource({ outcome: 'blocked', summary: 'Actual blocked report before partial restore and request', evidence: [], checks: [] });
    const { h, source, attempt } = f;
    try {
      expect(h.repository.readWithProofs().proofs.get('report-acceptance', attempt.id)).not.toBeNull();
      h.fake.bb.storage.database().prepare<[string]>("DELETE FROM bb_agent_teams_private_proofs WHERE proof_kind='report-acceptance' AND entity_id=?").run(attempt.id);
      h.repository.transaction(state => {
        state.attempts.find(item => item.id === attempt.id)!.result = null;
        state.tasks.find(item => item.id === source.id)!.result = null;
      });
      const decision = await f.request();
      expect(h.repository.readWithProofs().proofs.get('generic-decision-request', decision.id)).toBeNull();
      // This is the request producer boundary; no physical settlement is inferred from this corrupted report history.
      const before = h.repository.read();
      await h.execute({ type: 'decision.answer', input: { teamId: h.teamId, decisionId: decision.id, answer: 'Continue', requestKey: 'answer-request-with-lost-original-report' } });
      await h.runtime.tick();
      const after = h.repository.readWithProofs();
      expect(after.state.attempts).toEqual(before.attempts);
      expect(after.proofs.get('report-acceptance', attempt.id)).toBeNull();
      expect(after.proofs.get('generic-decision-request', decision.id)).toBeNull();
    } finally { await h.dispose(); }
  });

  it('refuses contradictory known report evidence even when a restored binding explicitly claims Unreported', async () => {
    const f = await runningGenericQuestion({ outcome: 'blocked', summary: 'Actual blocked canonical report A', evidence: [], checks: [] });
    const { h, attempt, decision } = f;
    try {
      await f.end();
      const original = h.repository.readWithProofs();
      const row = original.proofs.get('generic-decision-request', decision.id);
      if (!row) throw new Error('Actual reported request binding missing');
      const body: Record<string, unknown> = JSON.parse(row.body);
      expect(body.parentReceiptDigest).not.toBeNull();
      body.parentReceiptDigest = null; // Explicit contradictory negative restore, not authentic unreported history.
      h.fake.bb.storage.database().prepare<[string, string]>("UPDATE bb_agent_teams_private_proofs SET body=? WHERE proof_kind='generic-decision-request' AND entity_id=?").run(JSON.stringify(body), decision.id);
      await h.execute({ type: 'decision.answer', input: { teamId: h.teamId, decisionId: decision.id, answer: 'Continue', requestKey: 'answer-contradictory-unreported-binding' } });
      await h.runtime.tick();
      const after = h.repository.readWithProofs();
      expect(after.state.attempts).toEqual(original.state.attempts);
      expect(after.proofs.get('report-acceptance', attempt.id)).toEqual(original.proofs.get('report-acceptance', attempt.id));
    } finally { await h.dispose(); }
  });

  it('rejects a generic request whose actual original native binding was later mixed with a foreign thread', async () => {
    const f = await runningGenericQuestion();
    const { h, source, attempt, decision } = f;
    try {
      await f.end();
      const originalBinding = h.repository.readWithProofs().proofs.get('generic-decision-request', decision.id);
      h.repository.transaction(state => { state.attempts.find(item => item.id === attempt.id)!.threadId = 'foreign-native-thread'; });
      const before = h.repository.read();
      await h.execute({ type: 'decision.answer', input: { teamId: h.teamId, decisionId: decision.id, answer: 'Continue', requestKey: 'foreign-native-question-answer' } });
      await h.runtime.tick();
      const after = h.repository.readWithProofs();
      expect(after.state.attempts.filter(item => item.taskId === source.id)).toEqual(before.attempts.filter(item => item.taskId === source.id));
      expect(after.state.outbox.filter(item => item.kind === 'assignment')).toEqual(before.outbox.filter(item => item.kind === 'assignment'));
      expect(after.proofs.get('generic-decision-request', decision.id)).toEqual(originalBinding);
    } finally { await h.dispose(); }
  });

  it.each(['retry', 'replace-session'] as const)('rejects %s from projected local NoTurn metadata after its actual closed origin is lost', async action => {
    const h = await cancellationHarness('direct');
    try {
      await h.execute({ type: 'attempt.report', input: { teamId: h.teamId, attemptId: h.attemptId, result: { outcome: 'succeeded', summary: 'Bootstrap actual reused profile', evidence: [], checks: [] } } }, h.worker);
      h.composition.state.queuedMessages.set(h.threadId, []);
      await h.runtime.tick();
      await h.execute({ type: 'plan.apply', input: { teamId: h.teamId, expectedPlanVersion: h.version(), requestKey: 'closed-origin-retry-source', add: [{ key: 'local-source', kind: 'work', name: 'Local closure retry source', description: 'Actual prepared operation', acceptance: ['Close actual owned prepared episode'], memberId: h.memberId, priority: 1, dependencies: [], writeResource: '/project/fox', inputArtifacts: [] }], update: [] } });
      const task = h.repository.read().tasks.find(item => item.name === 'Local closure retry source')!;
      let captured = false;
      const fault = vi.spyOn(h.fake.bb.realtime, 'publish').mockImplementation(() => {
        const state = h.repository.read();
        if (state.attempts.some(item => item.taskId === task.id && item.status === 'reserved')) { captured = true; throw new Error('External publish failed after actual private origin commit'); }
      });
      try { await h.runtime.tick(); } finally { fault.mockRestore(); }
      expect(captured).toBe(true);
      await h.execute({ type: 'task.cancel', input: { teamId: h.teamId, taskId: task.id, expectedPlanVersion: h.version(), requestKey: 'close-actual-local-source' } });
      await h.runtime.tick();
      const closed = h.repository.readWithProofs();
      const attempt = closed.state.attempts.find(item => item.taskId === task.id)!;
      const operation = closed.state.outbox.find(item => item.kind === 'assignment' && item.attemptId === attempt.id)!;
      expect(attempt).toMatchObject({ status: 'cancelled', turnEnded: false, noTurnSettlement: { source: 'local_pending' } });
      expect(JSON.parse(closed.proofs.latest('assignment-origin', operation.id)!.body)).toMatchObject({ phase: { kind: 'closed-unsent' } });
      // Negative-only authority loss: retain every actual projection, closure flag, frame, history and released owner.
      expect(h.fake.bb.storage.database().prepare<[string]>("DELETE FROM bb_agent_teams_private_proofs WHERE proof_kind='assignment-origin' AND entity_id=?").run(operation.id).changes).toBe(1);
      const before = h.repository.read();
      const command: Command = action === 'retry' ? { type: 'task.retry', input: { teamId: h.teamId, taskId: task.id, expectedPlanVersion: h.version(), requestKey: 'retry-without-closed-origin', reason: 'Projection is not the actual closure authority' } } : { type: 'member.replaceSession', input: { teamId: h.teamId, memberId: h.memberId, expectedPlanVersion: h.version(), requestKey: 'replace-without-closed-origin', confirmed: true } };
      await expect(h.execute(command)).rejects.toMatchObject({ code: 'invalid_state' });
      expect(h.repository.read()).toEqual(before);
      expect(h.repository.readWithProofs().proofs.latest('assignment-origin', operation.id)).toBeNull();
    } finally { await h.dispose(); }
  });

  it('never calls an actually sent native operation locally never-dispatched after reserved metadata restoration', async () => {
    const f = await runningGenericSource();
    const { h, source, attempt } = f;
    try {
      await h.runtime.tick();
      const sent = h.repository.read();
      expect(sent.attempts.find(item => item.id === attempt.id)).toMatchObject({ requestId: 'native-only-request', turnId: 'native-only-turn', result: null });
      // Negative-only stale send-status restoration; retain every genuine native ID, event, receipt and frame.
      h.repository.transaction(state => {
        state.tasks.find(item => item.id === source.id)!.status = 'dispatching';
        const owner = state.attempts.find(item => item.id === attempt.id)!;
        owner.status = 'reserved'; owner.sentAt = null; owner.leaseToken = null;
        const row = state.outbox.find(item => item.kind === 'assignment' && item.attemptId === attempt.id)!;
        row.status = 'pending'; row.leaseToken = null;
      });
      await h.execute({ type: 'task.cancel', input: { teamId: h.teamId, taskId: source.id, expectedPlanVersion: h.version(), requestKey: 'cancel-stale-may-sent-projection' } });
      await h.runtime.tick();
      const after = h.repository.read();
      expect(after.attempts.find(item => item.id === attempt.id)?.noTurnSettlement).toBeUndefined();
      expect(after.attempts.find(item => item.id === attempt.id)?.snapshot).toEqual(sent.attempts.find(item => item.id === attempt.id)?.snapshot);
    } finally { await h.dispose(); }
  });

  it('never authorizes another SDK effect when an actually sent operation is restored to mutable pending metadata', async () => {
    const f = await runningGenericSource();
    const { h, source, attempt } = f;
    try {
      const delivered = h.repository.read();
      const sent = delivered.outbox.find(item => item.kind === 'assignment' && item.attemptId === attempt.id)!;
      expect(sent.status).toBe('delivered');
      expect(delivered.attempts.find(item => item.id === attempt.id)).toMatchObject({ requestId: 'native-only-request', turnId: 'native-only-turn', result: null });
      const sends = h.fake.harness.sdk.callsTo('threads.send').length;
      // Explicit stale projection restore only: keep actual SDK/native history, snapshot, IDs, proof, locks and owner.
      h.repository.transaction(state => {
        state.tasks.find(item => item.id === source.id)!.status = 'dispatching';
        const owner = state.attempts.find(item => item.id === attempt.id)!;
        owner.status = 'reserved'; owner.leaseToken = null;
        const row = state.outbox.find(item => item.id === sent.id)!;
        row.status = 'pending'; row.leaseToken = null;
      });
      await h.runtime.tick();
      expect(h.fake.harness.sdk.callsTo('threads.send')).toHaveLength(sends);
      const after = h.repository.read();
      expect(after.attempts.find(item => item.id === attempt.id)?.snapshot).toEqual(delivered.attempts.find(item => item.id === attempt.id)?.snapshot);
      expect(after.outbox.find(item => item.id === sent.id)?.leaseToken).toBeNull();
    } finally { await h.dispose(); }
  });

  it.each(['missing', 'unknown version', 'unknown future', 'foreign frame', 'foreign native request', 'foreign end sequence', 'malformed'] as const)('V04 holds %s server-owned native settlement without fallback after real reopen', async defect => {
    const f = await runningGenericQuestion(undefined, 'ungated');
    const { h, source, attempt, decision } = f;
    try {
      await f.end();
      h.runtime.dispose();
      const native = h.repository.readWithProofs().proofs.get('native-settlement', attempt.id)!;
      expect(native).toMatchObject({ generation: 0, version: 1 });
      expect(JSON.parse(native.body)).toMatchObject({ frame: { teamId: h.teamId, taskId: source.id, attemptId: attempt.id,
        native: { threadId: h.threadId, requestId: 'native-only-request', turnId: 'native-only-turn', messageSequence: 10 } }, end: { source: 'host-event', outcome: 'completed' } });
      await h.execute({ type: 'decision.answer', input: { teamId: h.teamId, decisionId: decision.id, answer: 'Continue', requestKey: 'real-owner-before-native-proof-loss-' + defect } });
      const db = h.fake.bb.storage.database();
      if (defect === 'missing') db.prepare<[string]>("DELETE FROM bb_agent_teams_private_proofs WHERE proof_kind='native-settlement' AND entity_id=?").run(attempt.id);
      else if (defect === 'unknown version') db.prepare<[string]>("UPDATE bb_agent_teams_private_proofs SET record_version=99 WHERE proof_kind='native-settlement' AND entity_id=?").run(attempt.id);
      else if (defect === 'unknown future') db.prepare<[string]>("INSERT INTO bb_agent_teams_private_proofs(proof_kind,entity_id,generation,record_version,body) VALUES('native-settlement',?,1,99,'{}')").run(attempt.id);
      else {
        const body = JSON.parse(native.body);
        if (defect === 'foreign frame') body.frame.attemptId = h.attemptId;
        if (defect === 'foreign native request') body.frame.native.requestId = 'negative-foreign-request';
        if (defect === 'foreign end sequence') body.end.observedRequestSequence = 99;
        db.prepare<[string, string]>("UPDATE bb_agent_teams_private_proofs SET body=? WHERE proof_kind='native-settlement' AND entity_id=?").run(defect === 'malformed' ? '{' : JSON.stringify(body), attempt.id);
      }
      const damaged = h.repository.readWithProofs();
      const workerEffects = () => h.fake.harness.sdk.callsTo('threads.send').filter(([arg]) => arg !== null && typeof arg === 'object' && 'threadId' in arg && arg.threadId === h.threadId).length;
      const effects = workerEffects();
      await h.reopen();
      expect(workerEffects()).toBe(effects);
      expect(h.repository.read().tasks.find(item => item.id === source.id)?.attemptIds).toEqual(damaged.state.tasks.find(item => item.id === source.id)!.attemptIds);
      expect(h.repository.readWithProofs().proofs.latest('native-settlement', attempt.id)).toEqual(damaged.proofs.latest('native-settlement', attempt.id));
      expect(h.repository.readWithProofs().proofs.get('report-acceptance', attempt.id)).toBeNull();
      const held = h.repository.read();
      await h.runtime.tick();
      expect(workerEffects()).toBe(effects);
      expect(h.repository.read().events).toEqual(held.events);
    } finally { await h.dispose(); }
  });

  it.each(['missing native receipt', 'marker-only receipt', 'foreign native request'] as const)('V04 does not promote %s legacy end projection through a real new question and owner answer', async defect => {
    const f = await runningGenericSource(undefined, 'ungated');
    const { h, source, attempt } = f;
    try {
      await f.end();
      h.runtime.dispose();
      const ended = h.repository.read();
      expect(ended.attempts.find(item => item.id === attempt.id)).toMatchObject({ turnEnded: true, requestId: 'native-only-request', turnId: 'native-only-turn', result: null });
      expect(ended.outbox.find(item => item.attemptId === attempt.id)?.deliveryProof).toMatchObject({ kind: 'request_sequence', messageSequence: 10 });
      // NEGATIVE-only partial legacy projection restore AFTER genuine original native history. Never seed an end/result/receipt.
      h.repository.transaction(state => {
        state.tasks.find(item => item.id === source.id)!.status = 'running';
        state.tasks.find(item => item.id === source.id)!.result = null; // Loss of synthetic native missing_result projection, NOT an accepted W3 report.
        state.attempts.find(item => item.id === attempt.id)!.status = 'running';
        const row = state.outbox.find(item => item.kind === 'assignment' && item.attemptId === attempt.id)!;
        if (defect === 'missing native receipt') delete row.deliveryProof;
        else if (defect === 'marker-only receipt') row.deliveryProof = { kind: 'thread_identity', threadId: h.threadId };
        else row.deliveryProof = { kind: 'request_sequence', threadId: h.threadId, messageSequence: 99, requestId: 'negative-foreign-request', turnId: 'negative-foreign-turn' };
      });
      const decision = await f.request();
      const binding = h.repository.readWithProofs().proofs.get('generic-decision-request', decision.id);
      if (defect === 'foreign native request' || defect === 'marker-only receipt') expect(binding).toBeNull(); // CAP69rev4/rev5: present contradictions reject before question binding, not deeper native witness validation.
      else expect(binding).not.toBeNull();
      await h.execute({ type: 'decision.answer', input: { teamId: h.teamId, decisionId: decision.id, answer: 'Continue', requestKey: 'real-owner-cannot-legitimize-legacy-end-' + defect } });
      const before = h.repository.read();
      const prefix = structuredClone(h.fake.harness.sdk.callsTo('threads.send'));
      const workerEffects = () => h.fake.harness.sdk.callsTo('threads.send').filter(([arg]) => arg !== null && typeof arg === 'object' && 'threadId' in arg && arg.threadId === h.threadId).length;
      const effects = workerEffects();
      const notifications = before.outbox.filter(item => item.kind === 'notification' && item.status === 'pending');
      await h.reopen();
      expect(h.repository.read().tasks.find(item => item.id === source.id)?.attemptIds).toEqual(before.tasks.find(item => item.id === source.id)!.attemptIds);
      expect(workerEffects()).toBe(effects);
      expect(h.fake.harness.sdk.callsTo('threads.send').slice(0, prefix.length)).toEqual(prefix);
      for (const notice of notifications) expect(h.repository.read().outbox.find(item => item.id === notice.id)?.status).toBe('delivered');
      expect(h.repository.readWithProofs().proofs.get('report-acceptance', attempt.id)).toBeNull();
    } finally { await h.dispose(); }
  });

  it.each(['missing', 'orphan request', 'unknown version', 'unknown future', 'foreign request digest', 'foreign decision', 'noncanonical action', 'malformed'] as const)('V03 holds an actual accepted action with %s private phase after real reopen', async defect => {
    const f = await runningGenericQuestion(undefined, 'ungated');
    const { h, source, decision } = f;
    try {
      await f.end();
      h.runtime.dispose();
      const answer: Command = { type: 'decision.answer', input: { teamId: h.teamId, decisionId: decision.id, answer: 'Continue', requestKey: 'actual-phase-before-' + defect } };
      const result = await h.execute(answer);
      const accepted = h.repository.readWithProofs();
      const row = accepted.proofs.get('generic-decision-request', decision.id, 1)!;
      const db = h.fake.bb.storage.database();
      if (defect === 'missing') db.prepare<[string]>("DELETE FROM bb_agent_teams_private_proofs WHERE proof_kind='generic-decision-request' AND entity_id=? AND generation=1").run(decision.id);
      else if (defect === 'orphan request') db.prepare<[string]>("DELETE FROM bb_agent_teams_private_proofs WHERE proof_kind='generic-decision-request' AND entity_id=? AND generation=0").run(decision.id);
      else if (defect === 'unknown version') db.prepare<[string]>("UPDATE bb_agent_teams_private_proofs SET record_version=99 WHERE proof_kind='generic-decision-request' AND entity_id=? AND generation=1").run(decision.id);
      else if (defect === 'unknown future') db.prepare<[string]>("INSERT INTO bb_agent_teams_private_proofs(proof_kind,entity_id,generation,record_version,body) VALUES('generic-decision-request',?,2,99,'{}')").run(decision.id);
      else {
        const body: Record<string, unknown> = JSON.parse(row.body);
        if (defect === 'foreign request digest') body.requestDigest = '0'.repeat(64);
        if (defect === 'foreign decision') body.decisionId = h.taskId;
        if (defect === 'noncanonical action') body.action = 'stop';
        db.prepare<[string, string]>("UPDATE bb_agent_teams_private_proofs SET body=? WHERE proof_kind='generic-decision-request' AND entity_id=? AND generation=1").run(defect === 'malformed' ? '{' : JSON.stringify(body), decision.id);
      }
      const damaged = h.repository.readWithProofs();
      const workerEffects = () => h.fake.harness.sdk.callsTo('threads.send').filter(([arg]) => arg !== null && typeof arg === 'object' && 'threadId' in arg && arg.threadId === h.threadId).length;
      const effects = workerEffects();
      await h.reopen();
      expect(workerEffects()).toBe(effects);
      expect(h.repository.read().tasks.find(item => item.id === source.id)?.attemptIds).toEqual(accepted.state.tasks.find(item => item.id === source.id)!.attemptIds);
      expect(h.repository.readWithProofs().proofs.latest('generic-decision-request', decision.id)).toEqual(damaged.proofs.latest('generic-decision-request', decision.id));
      expect(await h.execute(answer)).toEqual(result); // Authenticated existing receipt replay cannot remint any private phase.
      const fresh: Command = { type: 'decision.answer', input: { ...answer.input, requestKey: 'fresh-key-untrusted-phase-' + defect } };
      if (defect === 'missing') await h.execute(fresh); // Legacy audit only, never authority or backfill.
      else await expect(h.execute(fresh)).rejects.toMatchObject({ code: 'conflict' });
      expect(h.repository.readWithProofs().proofs.latest('generic-decision-request', decision.id)).toEqual(damaged.proofs.latest('generic-decision-request', decision.id));
      await h.runtime.tick();
      expect(workerEffects()).toBe(effects);
    } finally { await h.dispose(); }
  });

  it('V03 two real SQL command controllers append exactly one accepted action and reject the competing different answer', async () => {
    const f = await runningGenericQuestion(undefined, 'ungated');
    const { h, decision } = f;
    let controller: ReturnType<typeof h.sibling> | undefined;
    try {
      await f.end();
      h.runtime.dispose();
      controller = h.sibling();
      let id = 0;
      const services: Services = { repository: controller.repository, clock: { now: () => NOW }, ids: { next: prefix => 'competing-owner-' + prefix + '-' + ++id } };
      const other = createCommandService({ domain: createDomainService(services), collaboration: createCollaborationService(services), runtime: controller.runtime, repository: controller.repository });
      const results = await Promise.allSettled([
        h.execute({ type: 'decision.answer', input: { teamId: h.teamId, decisionId: decision.id, answer: 'Continue', requestKey: 'owner-controller-A' } }),
        other.execute({ type: 'decision.answer', input: { teamId: h.teamId, decisionId: decision.id, answer: 'Stop this review chain', requestKey: 'owner-controller-B' } }, actor),
      ]);
      expect(results.filter(item => item.status === 'fulfilled')).toHaveLength(1);
      expect(results.filter(item => item.status === 'rejected')).toHaveLength(1);
      const current = h.repository.readWithProofs();
      const accepted = current.proofs.get('generic-decision-request', decision.id, 1)!;
      expect(current.proofs.latest('generic-decision-request', decision.id)).toEqual(accepted);
      expect(JSON.parse(accepted.body).answer).toBe(current.state.decisions.find(item => item.id === decision.id)!.answer);
      expect(controller.repository.readWithProofs().proofs.latest('generic-decision-request', decision.id)).toEqual(accepted);
    } finally { controller?.dispose(); await h.dispose(); }
  });

  it('V03 atomically appends actual accepted owner phase with exact raw action and reopens without remint', async () => {
    const f = await runningGenericQuestion(undefined, 'ungated');
    const { h, decision } = f;
    try {
      await f.end();
      h.runtime.dispose();
      const before = h.repository.readWithProofs();
      const db = h.fake.bb.storage.database();
      const rows = db.prepare('SELECT * FROM bb_agent_teams_private_proofs ORDER BY proof_kind,entity_id,generation').all();
      const answer: Command = { type: 'decision.answer', input: { teamId: h.teamId, decisionId: decision.id, answer: '  Continue with the exact original raw answer  ', requestKey: 'owner-phase-atomic' } };
      db.exec("CREATE TRIGGER fail_owner_phase AFTER INSERT ON bb_agent_teams_private_proofs WHEN NEW.proof_kind='generic-decision-request' AND NEW.generation=1 BEGIN SELECT RAISE(FAIL,'Injected failure after accepted owner phase insert'); END");
      await expect(h.execute(answer)).rejects.toThrow();
      expect(h.repository.read()).toEqual(before.state);
      expect(db.prepare('SELECT * FROM bb_agent_teams_private_proofs ORDER BY proof_kind,entity_id,generation').all()).toEqual(rows);
      db.exec('DROP TRIGGER fail_owner_phase');
      const result = await h.execute(answer);
      const accepted = h.repository.readWithProofs();
      const phase = accepted.proofs.get('generic-decision-request', decision.id, 1)!;
      expect(phase).toMatchObject({ generation: 1, version: 2 });
      expect(JSON.parse(phase.body)).toMatchObject({ phase: 'answered', decisionId: decision.id, answer: answer.input.answer, answeredBy: actor.userId, action: 'continue' });
      expect(accepted.proofs.get('generic-decision-request', decision.id)).toEqual(before.proofs.get('generic-decision-request', decision.id));
      expect(await h.execute(answer)).toEqual(result);
      await h.reopen(false);
      expect(h.repository.readWithProofs().proofs.get('generic-decision-request', decision.id, 1)).toEqual(phase);
      expect(await h.execute(answer)).toEqual(result);
      expect(h.repository.readWithProofs().proofs.latest('generic-decision-request', decision.id)).toEqual(phase);
    } finally { await h.dispose(); }
  });

  it('V03 replays only the original accepted raw owner answer after projection corruption without a new phase or grant', async () => {
    const f = await runningGenericQuestion(undefined, 'ungated');
    const { h, source, decision } = f;
    try {
      await f.end();
      h.runtime.dispose();
      const original: Command = { type: 'decision.answer', input: { teamId: h.teamId, decisionId: decision.id, answer: 'Stop this review chain', requestKey: 'original-accepted-owner-stop' } };
      const first = await h.execute(original);
      const phase = h.repository.readWithProofs().proofs.get('generic-decision-request', decision.id, 1)!;
      h.repository.transaction(state => { const row = state.decisions.find(item => item.id === decision.id)!; row.answer = 'Continue'; row.answeredBy = 'negative-foreign-owner'; row.status = 'open'; });
      expect(await h.execute(original)).toEqual(first);
      const replay = await h.execute({ type: 'decision.answer', input: { ...original.input, requestKey: 'fresh-key-original-accepted-stop' } });
      expect(replay).toMatchObject({ answered: true, idempotent: true });
      const before = h.repository.read();
      await expect(h.execute({ type: 'decision.answer', input: { teamId: h.teamId, decisionId: decision.id, answer: 'Continue', requestKey: 'forged-new-owner-action' } })).rejects.toMatchObject({ code: 'conflict' });
      await expect(h.execute(original, { ...actor, userId: 'negative-foreign-owner' })).rejects.toMatchObject({ code: 'not_found' }); // Existing CommandService hides foreign-owner teams before collaboration authorization.
      expect(h.repository.read()).toEqual(before);
      expect(h.repository.readWithProofs().proofs.latest('generic-decision-request', decision.id)).toEqual(phase);
      await h.reopen();
      expect(h.repository.read().tasks.find(item => item.id === source.id)?.attemptIds).toEqual(before.tasks.find(item => item.id === source.id)!.attemptIds);
      expect(h.repository.readWithProofs().proofs.latest('generic-decision-request', decision.id)).toEqual(phase);
    } finally { await h.dispose(); }
  });

  it('V03 does not remint a lost accepted phase from an old open projection while actual accepted audit survives', async () => {
    const f = await runningGenericQuestion(undefined, 'ungated');
    const { h, decision } = f;
    try {
      await f.end();
      await h.execute({ type: 'decision.answer', input: { teamId: h.teamId, decisionId: decision.id, answer: 'Stop this review chain', requestKey: 'actual-stop-before-phase-loss' } });
      expect(h.repository.readWithProofs().proofs.get('generic-decision-request', decision.id, 1)).not.toBeNull();
      h.fake.bb.storage.database().prepare<[string]>("DELETE FROM bb_agent_teams_private_proofs WHERE proof_kind='generic-decision-request' AND entity_id=? AND generation=1").run(decision.id);
      // NEGATIVE-only old projection restore; original authenticated command receipt and request phase remain intact.
      h.repository.transaction(state => { const row = state.decisions.find(item => item.id === decision.id)!; row.status = 'open'; row.answer = null; row.answeredBy = null; row.answeredAt = null; });
      const before = h.repository.read();
      await expect(h.execute({ type: 'decision.answer', input: { teamId: h.teamId, decisionId: decision.id, answer: 'Continue', requestKey: 'cannot-reaccept-after-phase-loss' } })).rejects.toMatchObject({ code: 'conflict' });
      expect(h.repository.read()).toEqual(before);
      expect(h.repository.readWithProofs().proofs.get('generic-decision-request', decision.id, 1)).toBeNull();
    } finally { await h.dispose(); }
  });

  it.each(['Stop this review chain', 'Continue'])('V03 does not revive or replace the genuine accepted raw owner answer %s from restored projection alone', async rawAnswer => {
    const f = await runningGenericQuestion(undefined, 'ungated');
    const { h, source, decision } = f;
    try {
      await f.end();
      await h.execute({ type: 'decision.answer', input: { teamId: h.teamId, decisionId: decision.id, answer: rawAnswer, requestKey: 'real-raw-owner-action-' + rawAnswer } });
      const accepted = h.repository.readWithProofs();
      h.repository.transaction(state => { state.decisions.find(item => item.id === decision.id)!.answer = rawAnswer === 'Continue' ? 'Unaccepted projected owner text' : 'Continue'; });
      await h.runtime.tick();
      const after = h.repository.readWithProofs();
      expect(after.state.tasks.find(item => item.id === source.id)?.attemptIds).toEqual(accepted.state.tasks.find(item => item.id === source.id)!.attemptIds);
      expect(after.proofs.get('generic-decision-request', decision.id)).toEqual(accepted.proofs.get('generic-decision-request', decision.id));
      expect(after.state.receipts).toEqual(accepted.state.receipts);
    } finally { await h.dispose(); }
  });

  it.each(intentDefects)('V03 rejects changed actual request %s before accepting a new owner answer', async field => {
    const f = await runningGenericQuestion(undefined, 'ungated');
    const { h, decision } = f;
    try {
      await f.end();
      h.runtime.dispose();
      h.repository.transaction(state => mixQuestionIntent(state.decisions.find(item => item.id === decision.id)!, field, h.taskId));
      const before = h.repository.readWithProofs();
      await expect(h.execute({ type: 'decision.answer', input: { teamId: h.teamId, decisionId: decision.id, answer: 'Continue', requestKey: 'mixed-intent-before-answer-' + field } })).rejects.toMatchObject({ code: 'conflict' });
      expect(h.repository.read()).toEqual(before.state);
      expect(h.repository.readWithProofs().proofs.get('generic-decision-request', decision.id)).toEqual(before.proofs.get('generic-decision-request', decision.id));
    } finally { await h.dispose(); }
  });

  it.each(intentDefects.filter(field => field !== 'target'))('V03 holds a real accepted owner action after negative-only request %s restoration without breaking identical replay', async field => {
    const f = await runningGenericQuestion(undefined, 'ungated');
    const { h, source, decision } = f;
    try {
      await f.end();
      const answer: Command = { type: 'decision.answer', input: { teamId: h.teamId, decisionId: decision.id, answer: field === 'options' ? 'Stop this review chain' : 'Continue', requestKey: 'accepted-owner-action-' + field } };
      const accepted = await h.execute(answer);
      // Do not dispatch a Continue until the restored intent has been checked at the real consumer.
      const original = h.repository.readWithProofs().proofs.get('generic-decision-request', decision.id)!;
      h.repository.transaction(state => mixQuestionIntent(state.decisions.find(item => item.id === decision.id)!, field, h.taskId));
      const before = h.repository.read();
      const prefix = structuredClone(h.fake.harness.sdk.callsTo('threads.send'));
      const workerEffects = () => h.fake.harness.sdk.callsTo('threads.send').filter(([arg]) => arg !== null && typeof arg === 'object' && 'threadId' in arg && arg.threadId === h.threadId).length;
      const effects = workerEffects();
      await h.runtime.tick();
      expect(h.repository.read().tasks.find(item => item.id === source.id)?.attemptIds).toEqual(before.tasks.find(item => item.id === source.id)!.attemptIds);
      expect(workerEffects()).toBe(effects);
      expect(h.fake.harness.sdk.callsTo('threads.send').slice(0, prefix.length)).toEqual(prefix);
      expect(h.repository.readWithProofs().proofs.get('generic-decision-request', decision.id)).toEqual(original);
      expect(await h.execute(answer)).toEqual(accepted);
      await h.runtime.tick();
      expect(workerEffects()).toBe(effects);
    } finally { await h.dispose(); }
  });

  it('V02 holds a negative-only old-version origin across real SQLite reopen without reminting', async () => {
    const { h, operation, attempt } = await reservedImplementationAfterPublishFault();
    try {
      expect(h.repository.readWithProofs().proofs.latest('assignment-origin', operation.id)?.version).toBe(2);
      // NEGATIVE-only envelope downgrade of the actual record; never manufacture a usable legacy origin.
      h.fake.bb.storage.database().prepare<[string]>("UPDATE bb_agent_teams_private_proofs SET record_version=1 WHERE proof_kind='assignment-origin' AND entity_id=?").run(operation.id);
      const damaged = h.repository.readWithProofs().proofs.latest('assignment-origin', operation.id);
      const sends = h.fake.harness.sdk.callsTo('threads.send').length;
      await h.reopen();
      expect(h.fake.harness.sdk.callsTo('threads.send')).toHaveLength(sends);
      expect(h.repository.readWithProofs().proofs.latest('assignment-origin', operation.id)).toEqual(damaged);
      expect(h.repository.read().outbox.find(item => item.id === operation.id)).toMatchObject({ status: 'pending', leaseToken: null });
      expect(h.repository.read().locks.some(item => item.attemptId === attempt.id)).toBe(true);
    } finally { await h.dispose(); }
  });

  it.each(['spawn', 'send'] as const)('V02 holds the actual prepared %s when its SDK parent or sender tuple is mixed', async route => {
    const reserved = route === 'spawn' ? await reservedGatedRoleAfterPublishFault('review') : await reservedImplementationAfterPublishFault();
    const { h, operation, attempt } = reserved;
    try {
      const before = h.repository.readWithProofs();
      const origin = before.proofs.latest('assignment-origin', operation.id)!;
      expect(operation.threadId === null).toBe(route === 'spawn');
      // NEGATIVE-only changed Team parent/sender; both threads really exist in the SAME fake SDK project.
      h.repository.transaction(state => { state.teams.find(item => item.id === h.teamId)!.originThreadId = h.threadId; });
      const effects = () => [...h.fake.harness.sdk.callsTo('threads.send'), ...h.fake.harness.sdk.callsTo('threads.spawn')].filter(args => JSON.stringify(args).includes(operation.operationKey)).length;
      const sent = effects();
      await h.runtime.tick();
      expect(effects()).toBe(sent);
      const held = h.repository.readWithProofs();
      expect(held.proofs.latest('assignment-origin', operation.id)).toEqual(origin);
      expect(held.state.outbox.find(item => item.id === operation.id)).toMatchObject({ status: 'pending', leaseToken: null });
      expect(held.state.members.find(item => item.id === attempt.memberId)?.status).toBe('busy');
      expect(held.state.locks.filter(item => item.attemptId === attempt.id)).toEqual(before.state.locks.filter(item => item.attemptId === attempt.id));
    } finally { await h.dispose(); }
  });

  it.each(['normal', 'historical session', 'row thread', 'proof thread', 'proof request', 'proof turn', 'equal sequence', 'lower sequence', 'row cursor', 'attempt cursor', 'unsafe sequence control'] as const)('W01/X01 actual accepted enriched A and timed-out unsent readonly review retry handle %s coherently', async defect => {
    const result: TaskResult = { outcome: 'succeeded', summary: 'Actual enriched source A before manual review retry', evidence: [], checks: [], artifact: { kind: 'sha', value: 'a'.repeat(40), resource: '/project/fox', path: 'src/main.ts' } };
    const priorCursor = defect.includes('sequence') || defect.includes('cursor') ? 5 : undefined;
    const f = await runningGenericSource(result, 'gated', priorCursor);
    const { h, source, attempt } = f;
    try {
      let captured = false;
      const fault = vi.spyOn(h.fake.bb.realtime, 'publish').mockImplementation(() => {
        const state = h.repository.read();
        const review = state.tasks.find(item => item.kind === 'review' && item.gateId === source.gateId);
        if (state.outbox.some(item => item.kind === 'assignment' && item.attemptId === review?.currentAttemptId && item.status === 'pending')) { captured = true; throw new Error('External publish fault after actual readonly reservation'); }
      });
      try { await h.runtime.tick(); } finally { fault.mockRestore(); }
      expect(captured).toBe(true);
      const review = h.repository.read().tasks.find(item => item.kind === 'review' && item.gateId === source.gateId)!;
      const reviewAttempt = h.repository.read().attempts.find(item => item.id === review.currentAttemptId)!;
      h.clockControl.now = reviewAttempt.deadlineAt + 1;
      await h.runtime.tick();
      expect(h.repository.read().attempts.find(item => item.id === reviewAttempt.id)?.noTurnSettlement).toMatchObject({ kind: 'never_dispatched', source: 'local_pending' });
      const accepted = h.repository.readWithProofs().proofs.get('report-acceptance', attempt.id)!;
      const valid = defect === 'normal' || defect === 'historical session';
      if (!valid) h.repository.transaction(state => {
        const row = state.outbox.find(item => item.kind === 'assignment' && item.attemptId === attempt.id)!;
        if (row.deliveryProof?.kind !== 'request_sequence') throw new Error('Actual enriched source proof required');
        if (defect === 'row thread') row.threadId = 'negative-foreign-source-thread';
        if (defect === 'proof thread') row.deliveryProof.threadId = 'negative-foreign-source-thread';
        if (defect === 'proof request') row.deliveryProof.requestId = 'negative-foreign-source-request';
        if (defect === 'proof turn') row.deliveryProof.turnId = 'negative-foreign-source-turn';
        if (defect === 'equal sequence') row.deliveryProof.messageSequence = 5;
        if (defect === 'lower sequence') row.deliveryProof.messageSequence = 4;
        if (defect === 'row cursor') row.cursorBefore = 6;
        if (defect === 'attempt cursor') state.attempts.find(item => item.id === attempt.id)!.cursorBefore = 6;
        if (defect === 'unsafe sequence control') row.deliveryProof.messageSequence = Number.MAX_SAFE_INTEGER + 1;
      });
      await expect(h.execute({ type: 'attempt.report', input: { teamId: h.teamId, attemptId: attempt.id, result } }, h.worker)).resolves.toMatchObject({ idempotent: true });
      if (defect === 'historical session') await h.execute({ type: 'member.replaceSession', input: { teamId: h.teamId, memberId: h.memberId, expectedPlanVersion: h.version(), requestKey: 'replace-actual-source-before-review-retry', confirmed: true } });
      const before = h.repository.read();
      const retry: Command = { type: 'task.retry', input: { teamId: h.teamId, taskId: review.id, expectedPlanVersion: h.version(), reason: 'Retry the actual same immutable review input', requestKey: 'actual-enriched-source-review-retry' } };
      if (valid) {
        await expect(h.execute(retry)).resolves.toMatchObject({ task: { id: review.id, nextAttemptOrigin: 'manual' } });
        await h.runtime.tick();
        expect(h.repository.read().tasks.find(item => item.id === review.id)?.attemptIds).toHaveLength(review.attemptIds.length + 1);
      } else {
        await expect(h.execute(retry)).rejects.toMatchObject({ code: 'invalid_state', message: expect.stringMatching(/source|producer|assignment|review/iu) });
        expect(h.repository.read()).toEqual(before);
      }
      expect(h.repository.readWithProofs().proofs.get('report-acceptance', attempt.id)).toEqual(accepted);
    } finally { await h.dispose(); }
  });

  describe.each(['thread_identity', 'send_ack'] as const)('W01 actual weak %s receipt', kind => {
    it.each(['normal', 'queue', 'request', 'turn', 'unknown variant', 'malformed proof'] as const)('handles %s without inventing native authority', async defect => {
      const prepared = kind === 'send_ack' ? await reservedImplementationAfterPublishFault() : null;
      const h = prepared?.h ?? await cancellationHarness('direct');
      const attemptId = prepared?.attempt.id ?? h.attemptId;
      try {
        if (prepared) {
          h.fake.harness.sdk.stub('threads.send', async () => ({ delivery: 'sent', messageSequence: null }));
          await h.runtime.tick();
        }
        h.runtime.dispose();
        const actual = h.repository.read();
        expect(actual.outbox.find(item => item.kind === 'assignment' && item.attemptId === attemptId)?.deliveryProof).toMatchObject({ kind, threadId: h.threadId });
        expect(actual.attempts.find(item => item.id === attemptId)).toMatchObject({ queueId: null, requestId: null, turnId: null });
        if (defect !== 'normal') h.repository.transaction(state => {
          const row = state.outbox.find(item => item.kind === 'assignment' && item.attemptId === attemptId)!;
          if (defect === 'queue') row.queueId = 'negative-incompatible-queue';
          if (defect === 'request') row.requestId = 'negative-incompatible-request';
          if (defect === 'turn') state.attempts.find(item => item.id === attemptId)!.turnId = 'negative-incompatible-turn';
          if (defect === 'unknown variant') Object.assign(row.deliveryProof!, { kind: 'negative-unknown-variant' });
          if (defect === 'malformed proof') Object.assign(row, { deliveryProof: { kind: 'queue_effect', threadId: h.threadId } });
        });
        const before = h.repository.read();
        const report: Command = { type: 'attempt.report', input: { teamId: h.teamId, attemptId, result: { outcome: 'succeeded', summary: 'Only real compatible weak SDK receipt metadata is allowed', evidence: [], checks: [], artifact: { kind: 'sha', value: 'a'.repeat(40), resource: '/project/fox', path: 'src/main.ts' } } } };
        if (defect === 'normal') {
          await expect(h.execute(report, h.worker)).resolves.toMatchObject({ idempotent: false });
          expect(h.repository.readWithProofs().proofs.get('report-acceptance', attemptId)).not.toBeNull();
        } else {
          await expect(h.execute(report, h.worker)).rejects.toMatchObject({ code: 'conflict' });
          expect(h.repository.read()).toEqual(before);
          expect(h.repository.readWithProofs().proofs.get('report-acceptance', attemptId)).toBeNull();
        }
      } finally { await h.dispose(); }
    });
  });

  it.each(['normal', 'null restored owner'] as const)('X01 post-refactor saved physical release handles %s against its actual native proof', async restored => {
    const h = await cancellationHarness('direct');
    try {
      await h.execute({ type: 'attempt.report', input: { teamId: h.teamId, attemptId: h.attemptId, result: { outcome: 'succeeded', summary: 'Actual report before observed idle release', evidence: [], checks: [] } } }, h.worker);
      h.composition.state.queuedMessages.set(h.threadId, []);
      await h.runtime.tick();
      h.runtime.dispose();
      const original = h.repository.read(), actual = original.attempts.find(item => item.id === h.attemptId)!;
      expect(actual.executionRelease).toMatchObject({ kind: 'reported_thread_idle', threadId: h.threadId });
      expect(actual.turnEnded).toBe(false);
      const accepted = h.repository.readWithProofs().proofs.get('report-acceptance', h.attemptId);
      if (restored === 'null restored owner') h.repository.transaction(state => {
        const attempt = state.attempts.find(item => item.id === h.attemptId)!, row = state.outbox.find(item => item.kind === 'assignment' && item.attemptId === attempt.id)!;
        attempt.threadId = null; row.threadId = null;
        state.members.find(item => item.id === h.memberId)!.threadId = null;
        Object.assign(attempt.executionRelease!, { threadId: null }); // Negative-only partial restoration; keep the actual proof and all private history.
      });
      const state = h.repository.read(), attempt = state.attempts.find(item => item.id === h.attemptId)!;
      const row = state.outbox.find(item => item.kind === 'assignment' && item.attemptId === attempt.id)!;
      expect(row.deliveryProof?.threadId).toBe(h.threadId);
      expect(reportedIdleAssignmentIsSettled(attempt, row, state.members.find(item => item.id === h.memberId)!)).toBe(restored === 'normal');
      expect(h.repository.readWithProofs().proofs.get('report-acceptance', h.attemptId)).toEqual(accepted);
    } finally { await h.dispose(); }
  });

  describe.each(['new report', 'accepted source'] as const)('X01 actual cursor association %s', boundary => {
    it.each(['equal sequence', 'lower sequence', 'row cursor', 'attempt cursor', 'unsafe sequence control'] as const)('holds %s without changing accepted history', async defect => {
      const report: TaskResult = { outcome: 'succeeded', summary: 'Actual source after SDK cursor five', evidence: [], checks: [], artifact: { kind: 'sha', value: 'a'.repeat(40), resource: '/project/fox', path: 'src/main.ts' } };
      const f = await runningGenericSource(boundary === 'accepted source' ? report : undefined, 'gated', 5);
      const { h, source, attempt } = f;
      try {
        expect(h.repository.read().attempts.find(item => item.id === attempt.id)?.cursorBefore).toBe(5);
        let operation: PluginState['outbox'][number] | undefined;
        if (boundary === 'accepted source') {
          const fault = vi.spyOn(h.fake.bb.realtime, 'publish').mockImplementation(() => {
            const state = h.repository.read(), review = state.tasks.find(item => item.kind === 'review' && item.gateId === source.gateId);
            const row = state.outbox.find(item => item.kind === 'assignment' && item.attemptId === review?.currentAttemptId && item.status === 'pending');
            if (row) { operation = row; throw new Error('Actual readonly reservation committed before external publish failure'); }
          });
          try { await h.runtime.tick(); } finally { fault.mockRestore(); }
          if (!operation) throw new Error('Actual readonly reservation missing');
        } else h.runtime.dispose();
        const accepted = h.repository.readWithProofs().proofs.get('report-acceptance', attempt.id);
        h.repository.transaction(state => {
          const owner = state.attempts.find(item => item.id === attempt.id)!, row = state.outbox.find(item => item.kind === 'assignment' && item.attemptId === attempt.id)!;
          if (row.deliveryProof?.kind !== 'request_sequence') throw new Error('Actual SDK sequence absent');
          if (defect === 'equal sequence') row.deliveryProof.messageSequence = 5;
          if (defect === 'lower sequence') row.deliveryProof.messageSequence = 4;
          if (defect === 'row cursor') row.cursorBefore = 6;
          if (defect === 'attempt cursor') owner.cursorBefore = 6;
          if (defect === 'unsafe sequence control') row.deliveryProof.messageSequence = Number.MAX_SAFE_INTEGER + 1;
        });
        if (boundary === 'new report') {
          const before = h.repository.read();
          await expect(h.execute({ type: 'attempt.report', input: { teamId: h.teamId, attemptId: attempt.id, result: report } }, h.worker)).rejects.toMatchObject({ code: 'conflict' });
          expect(h.repository.read()).toEqual(before);
        } else {
          await expect(h.execute({ type: 'attempt.report', input: { teamId: h.teamId, attemptId: attempt.id, result: report } }, h.worker)).resolves.toMatchObject({ idempotent: true });
          const effects = () => [...h.fake.harness.sdk.callsTo('threads.send'), ...h.fake.harness.sdk.callsTo('threads.spawn')].filter(args => JSON.stringify(args).includes(operation!.operationKey)).length;
          const sent = effects(); await h.runtime.tick(); expect(effects()).toBe(sent);
          expect(h.repository.read().outbox.find(item => item.id === operation!.id)).toMatchObject({ status: 'pending', leaseToken: null });
        }
        expect(h.repository.readWithProofs().proofs.get('report-acceptance', attempt.id)).toEqual(accepted);
      } finally { await h.dispose(); }
    });
  });

  it('W01 does not ignore contradictory present queue IDs when the actual own receipt proof is lost', async () => {
    const { h, attempt } = await reservedImplementationAfterPublishFault('queued');
    try {
      await h.runtime.tick();
      h.runtime.dispose();
      expect(h.repository.read().outbox.find(item => item.attemptId === attempt.id)?.deliveryProof?.kind).toBe('queue_effect');
      h.repository.transaction(state => {
        const row = state.outbox.find(item => item.kind === 'assignment' && item.attemptId === attempt.id)!;
        delete row.deliveryProof; // Negative selective loss AFTER the actual SDK queue receipt.
        row.queueId = 'negative-conflicting-queue-without-proof';
      });
      const before = h.repository.read();
      await expect(h.execute({ type: 'attempt.report', input: { teamId: h.teamId, attemptId: attempt.id, result: { outcome: 'succeeded', summary: 'Receipt absence does not erase present queue contradiction', evidence: [], checks: [], artifact: { kind: 'sha', value: 'a'.repeat(40), resource: '/project/fox', path: 'src/main.ts' } } } }, h.worker)).rejects.toMatchObject({ code: 'conflict' });
      expect(h.repository.read()).toEqual(before);
      expect(h.repository.readWithProofs().proofs.get('report-acceptance', attempt.id)).toBeNull();
    } finally { await h.dispose(); }
  });

  it.each(['normal', 'row queue', 'proof queue', 'request', 'turn'] as const)('W01 actual queue_effect receipt %s preserves only compatible native identities', async defect => {
    const { h, source, attempt } = await reservedImplementationAfterPublishFault('queued');
    try {
      await h.runtime.tick();
      h.runtime.dispose();
      const delivered = h.repository.read();
      const actual = delivered.outbox.find(item => item.kind === 'assignment' && item.attemptId === attempt.id)!;
      expect(actual.deliveryProof).toMatchObject({ kind: 'queue_effect', threadId: h.threadId, queueId: actual.queueId });
      expect(delivered.attempts.find(item => item.id === attempt.id)).toMatchObject({ queueId: actual.queueId, requestId: null, turnId: null });
      if (defect !== 'normal') h.repository.transaction(state => {
        const row = state.outbox.find(item => item.id === actual.id)!;
        if (row.deliveryProof?.kind !== 'queue_effect') throw new Error('Actual queued receipt absent');
        if (defect === 'row queue') row.queueId = 'negative-foreign-queue';
        if (defect === 'proof queue') row.deliveryProof.queueId = 'negative-foreign-queue';
        if (defect === 'request') row.requestId = 'negative-foreign-request';
        if (defect === 'turn') state.attempts.find(item => item.id === attempt.id)!.turnId = 'negative-foreign-turn';
      });
      const before = h.repository.read();
      const report: Command = { type: 'attempt.report', input: { teamId: h.teamId, attemptId: attempt.id, result: { outcome: 'succeeded', summary: 'Actual queue effect identity must stay coherent', evidence: [], checks: [], artifact: { kind: 'sha', value: 'a'.repeat(40), resource: '/project/fox', path: 'src/main.ts' } } } };
      if (defect === 'normal') {
        await expect(h.execute(report, h.worker)).resolves.toMatchObject({ idempotent: false });
        expect(h.repository.readWithProofs().proofs.get('report-acceptance', attempt.id)).not.toBeNull();
      } else {
        await expect(h.execute(report, h.worker)).rejects.toMatchObject({ code: 'conflict' });
        expect(h.repository.read()).toEqual(before);
        expect(h.repository.readWithProofs().proofs.get('report-acceptance', attempt.id)).toBeNull();
      }
    } finally { await h.dispose(); }
  });

  it('W01 preserves actual public rejection of a self-review plan without retargeting any native proof', async () => {
    const h = await cancellationHarness('direct', true, [], false);
    try {
      h.runtime.dispose();
      const before = h.repository.read();
      const sends = h.fake.harness.sdk.callsTo('threads.send').length;
      await expect(h.execute({ type: 'plan.apply', input: { teamId: h.teamId, expectedPlanVersion: h.version(), requestKey: 'public-self-review-rejected', add: [], update: [], reviewChains: [{ implementationKey: h.taskId, reviewerId: h.memberId }] } })).rejects.toMatchObject({ code: 'forbidden', message: 'reviewer must be a distinct available read-only member' });
      expect(h.repository.read()).toEqual(before);
      expect(h.fake.harness.sdk.callsTo('threads.send')).toHaveLength(sends);
    } finally { await h.dispose(); }
  });

  it.each(['row request', 'proof request', 'proof turn', 'direct queue'] as const)('W01 rejects contradictory present request_sequence %s before a new report', async defect => {
    const f = await runningGenericSource();
    const { h, source, attempt } = f;
    try {
      h.runtime.dispose();
      h.repository.transaction(state => {
        const row = state.outbox.find(item => item.kind === 'assignment' && item.attemptId === attempt.id)!;
        if (row.deliveryProof?.kind !== 'request_sequence') throw new Error('Actual native request sequence absent');
        if (defect === 'row request') row.requestId = 'negative-foreign-request';
        if (defect === 'proof request') row.deliveryProof.requestId = 'negative-foreign-request';
        if (defect === 'proof turn') row.deliveryProof.turnId = 'negative-foreign-turn';
        if (defect === 'direct queue') row.queueId = 'negative-foreign-queue';
      });
      const before = h.repository.read();
      await expect(h.execute({ type: 'attempt.report', input: { teamId: h.teamId, attemptId: attempt.id, result: { outcome: 'succeeded', summary: 'Actual native source cannot mint from mixed native IDs', evidence: [], checks: [], artifact: { kind: 'sha', value: 'a'.repeat(40), resource: '/project/fox', path: 'src/main.ts' } } } }, h.worker)).rejects.toMatchObject({ code: 'conflict' });
      expect(h.repository.read()).toEqual(before);
      expect(h.repository.readWithProofs().proofs.get('report-acceptance', source.currentAttemptId!)).toBeNull();
    } finally { await h.dispose(); }
  });

  it.each(['row thread', 'proof thread'] as const)('W01 rejects present foreign %s before minting an actual new report', async defect => {
    const h = await cancellationHarness('direct');
    try {
      h.runtime.dispose();
      h.repository.transaction(state => {
        const row = state.outbox.find(item => item.kind === 'assignment' && item.attemptId === h.attemptId)!;
        if (defect === 'row thread') row.threadId = 'negative-foreign-thread';
        else { if (!row.deliveryProof) throw new Error('Actual spawn receipt absent'); row.deliveryProof.threadId = 'negative-foreign-thread'; }
      });
      const before = h.repository.read();
      await expect(h.execute({ type: 'attempt.report', input: { teamId: h.teamId, attemptId: h.attemptId, result: { outcome: 'succeeded', summary: 'Actual actor cannot override conflicting native association', evidence: [], checks: [] } } }, h.worker)).rejects.toMatchObject({ code: 'conflict' });
      expect(h.repository.read()).toEqual(before);
      expect(h.repository.readWithProofs().proofs.get('report-acceptance', h.attemptId)).toBeNull();
    } finally { await h.dispose(); }
  });

  it.each(['row thread', 'proof thread'] as const)('W01 holds actual accepted-A readonly dispatch after present foreign %s while original duplicate replays', async defect => {
    const { h, operation } = await reservedGatedRoleAfterPublishFault('review');
    try {
      const actual = h.repository.readWithProofs();
      const source = actual.state.tasks.find(item => item.id === h.taskId)!;
      const report = actual.proofs.get('report-acceptance', source.currentAttemptId!)!;
      h.repository.transaction(state => {
        const row = state.outbox.find(item => item.kind === 'assignment' && item.attemptId === source.currentAttemptId)!;
        if (defect === 'row thread') row.threadId = 'negative-foreign-thread';
        else { if (!row.deliveryProof) throw new Error('Actual source receipt absent'); row.deliveryProof.threadId = 'negative-foreign-thread'; }
      });
      expect(await h.execute({ type: 'attempt.report', input: { teamId: h.teamId, attemptId: source.currentAttemptId!, result: source.result! } }, h.worker)).toMatchObject({ idempotent: true });
      const effects = () => [...h.fake.harness.sdk.callsTo('threads.send'), ...h.fake.harness.sdk.callsTo('threads.spawn')].filter(args => JSON.stringify(args).includes(operation.operationKey)).length;
      const sent = effects();
      await h.runtime.tick();
      expect(effects()).toBe(sent);
      expect(h.repository.read().outbox.find(item => item.id === operation.id)).toMatchObject({ status: 'pending', leaseToken: null });
      expect(h.repository.readWithProofs().proofs.get('report-acceptance', source.currentAttemptId!)).toEqual(report);
    } finally { await h.dispose(); }
  });

  it.each(associationDefects)('V01 denies new authenticated report after actual assignment association becomes %s', async defect => {
    const h = await cancellationHarness('direct');
    try {
      h.runtime.dispose();
      h.repository.transaction(state => corruptAssignmentAssociation(state, h.attemptId, defect));
      const before = h.repository.read();
      const result: TaskResult = { outcome: 'succeeded', summary: 'Real caller cannot mint receipt for orphan or mixed delivery', evidence: [], checks: [] };
      try { await h.execute({ type: 'attempt.report', input: { teamId: h.teamId, attemptId: h.attemptId, result } }, h.worker); } catch { /* Denial is checked by exact unchanged semantic state and absent receipt. */ }
      expect(h.repository.readWithProofs().proofs.get('report-acceptance', h.attemptId)).toBeNull();
      expect(h.repository.read()).toEqual(before);
    } finally { await h.dispose(); }
  });

  it.each(associationDefects)('V01 holds real readonly reservation when accepted producer association becomes %s without breaking accepted replay', async defect => {
    const { h, operation } = await reservedGatedRoleAfterPublishFault('review');
    try {
      const before = h.repository.readWithProofs();
      const source = before.state.tasks.find(item => item.id === h.taskId)!;
      const receipt = before.proofs.get('report-acceptance', source.currentAttemptId!)!;
      const result = source.result!;
      h.repository.transaction(state => corruptAssignmentAssociation(state, source.currentAttemptId!, defect));
      await h.execute({ type: 'attempt.report', input: { teamId: h.teamId, attemptId: source.currentAttemptId!, result } }, h.worker);
      expect(h.repository.readWithProofs().proofs.get('report-acceptance', source.currentAttemptId!)).toEqual(receipt);
      const effects = () => [...h.fake.harness.sdk.callsTo('threads.send'), ...h.fake.harness.sdk.callsTo('threads.spawn')].filter(args => JSON.stringify(args).includes(operation.operationKey)).length;
      const sent = effects();
      await h.runtime.tick();
      expect(effects()).toBe(sent);
      expect(h.repository.read().outbox.find(item => item.id === operation.id)).toMatchObject({ status: 'pending', leaseToken: null });
    } finally { await h.dispose(); }
  });

  it('V01 accepts genuine existing-bound report while its own SDK ACK is still pending', async () => {
    const { h, attempt } = await reservedImplementationAfterPublishFault();
    let release!: () => void;
    const paused = new Promise<void>(resolve => { release = resolve; });
    let entered = false;
    let tick: Promise<void> | undefined;
    try {
      h.fake.harness.sdk.stub('threads.send', async () => { entered = true; await paused; return { delivery: 'sent', messageSequence: 10 }; });
      tick = h.runtime.tick();
      await vi.waitFor(() => expect(entered).toBe(true));
      const sending = h.repository.read();
      expect(sending.outbox.find(item => item.attemptId === attempt.id)).toMatchObject({ status: 'sending', requestId: null });
      expect(sending.outbox.find(item => item.attemptId === attempt.id)?.deliveryProof).toBeUndefined();
      expect(sending.attempts.find(item => item.id === attempt.id)).toMatchObject({ threadId: h.threadId, turnEnded: false, requestId: null, turnId: null });
      await h.execute({ type: 'attempt.report', input: { teamId: h.teamId, attemptId: attempt.id, result: { outcome: 'succeeded', summary: 'Actual existing-bound report before own send ACK', evidence: [], checks: [], artifact: { kind: 'sha', value: 'a'.repeat(40), resource: '/project/fox', path: 'src/main.ts' } } } }, h.worker);
      const acceptance = h.repository.readWithProofs().proofs.get('report-acceptance', attempt.id);
      expect(acceptance).not.toBeNull();
      const acceptedResult = h.repository.read().attempts.find(item => item.id === attempt.id)!.result!;
      release();
      await tick;
      tick = undefined;
      expect(h.repository.read().outbox.find(item => item.attemptId === attempt.id)?.deliveryProof).toMatchObject({ kind: 'request_sequence', threadId: h.threadId, messageSequence: 10 });
      expect(h.repository.readWithProofs().proofs.get('report-acceptance', attempt.id)).toEqual(acceptance);
      await expect(h.execute({ type: 'attempt.report', input: { teamId: h.teamId, attemptId: attempt.id, result: acceptedResult } }, h.worker)).resolves.toMatchObject({ idempotent: true });
      expect(h.repository.readWithProofs().proofs.get('report-acceptance', attempt.id)).toEqual(acceptance);
    } finally { release(); await tick; await h.dispose(); }
  });

  it.each(gatedKinds)('keeps actual reserved %s ownership through public pause reopen and resume without a new attempt', async kind => {
    const reserved = kind === 'implementation' ? await reservedImplementationAfterPublishFault() : await reservedGatedRoleAfterPublishFault(kind);
    const { h, attempt, operation } = reserved;
    const task = 'source' in reserved ? reserved.source : reserved.task;
    const effects = () => [...h.fake.harness.sdk.callsTo('threads.send'), ...h.fake.harness.sdk.callsTo('threads.spawn')].filter(args => JSON.stringify(args).includes(operation.operationKey)).length;
    try {
      const before = h.repository.readWithProofs();
      const origin = before.proofs.latest('assignment-origin', operation.id)!;
      const sent = effects();
      const locks = before.state.locks.filter(item => item.attemptId === attempt.id);
      await h.execute({ type: 'team.pause', input: { teamId: h.teamId, expectedPlanVersion: h.version(), requestKey: 'pause-reserved-' + kind } });
      await h.reopen();
      expect(effects()).toBe(sent);
      const paused = h.repository.readWithProofs();
      expect(paused.proofs.latest('assignment-origin', operation.id)).toEqual(origin);
      expect(paused.state.locks.filter(item => item.attemptId === attempt.id)).toEqual(locks);
      expect(paused.state.members.find(item => item.id === task.memberId)?.status).toBe('busy');
      expect(paused.state.attempts.find(item => item.id === attempt.id)?.noTurnSettlement).toBeUndefined();
      await h.execute({ type: 'team.resume', input: { teamId: h.teamId, expectedPlanVersion: h.version(), requestKey: 'resume-reserved-' + kind } });
      await h.runtime.tick();
      expect(effects()).toBe(sent + 1);
      const resumed = h.repository.readWithProofs();
      expect(resumed.state.attempts).toHaveLength(before.state.attempts.length);
      expect(resumed.state.tasks.find(item => item.id === task.id)?.attemptIds).toEqual(before.state.tasks.find(item => item.id === task.id)!.attemptIds);
      expect(resumed.state.tasks.find(item => item.id === task.id)?.currentAttemptId).toBe(attempt.id);
      expect(resumed.state.attempts.find(item => item.id === attempt.id)?.snapshot).toEqual(attempt.snapshot);
      expect(JSON.parse(resumed.proofs.latest('assignment-origin', operation.id)!.body)).toMatchObject({ phase: { kind: 'may-have-sent' } });
      await h.runtime.tick();
      expect(effects()).toBe(sent + 1);
    } finally { await h.dispose(); }
  });

  it.each(['missing', 'changed'] as const)('holds a real prepared host-rearm episode when its actual parent is %s', async defect => {
    const { h, attempt, operation } = await reservedImplementationAfterPublishFault();
    const host = new FakeHost();
    host.threads.set(h.threadId, { id: h.threadId, projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 0 });
    host.nextFailure = new Error('Actual first uncertain synthetic transport');
    host.reconciliations.set(operation.operationKey, { status: 'absent', proof: { kind: 'never_dispatched', source: 'host_verified_absence', outboxId: operation.id, operationKey: operation.operationKey } });
    h.runtime.dispose();
    const controller = h.sibling(host);
    try {
      await controller.runtime.start();
      const rearmed = controller.repository.readWithProofs();
      const child = rearmed.proofs.latest('assignment-origin', operation.id)!;
      expect(child.generation).toBe(1);
      expect(JSON.parse(child.body)).toMatchObject({ phase: { kind: 'prepared' } });
      expect(host.deliverInvocations).toBe(1);
      const db = h.fake.bb.storage.database();
      // NEGATIVE-ONLY loss/corruption of actual old episode; never manufacture the child or its host proof.
      if (defect === 'missing') db.prepare<[string]>("DELETE FROM bb_agent_teams_private_proofs WHERE proof_kind='assignment-origin' AND entity_id=? AND generation=0").run(operation.id);
      else db.prepare<[string]>("UPDATE bb_agent_teams_private_proofs SET record_version=99 WHERE proof_kind='assignment-origin' AND entity_id=? AND generation=0").run(operation.id);
      await controller.runtime.tick();
      expect(host.deliverInvocations).toBe(1);
      expect(controller.repository.readWithProofs().proofs.latest('assignment-origin', operation.id)).toEqual(child);
      expect(controller.repository.read().outbox.find(item => item.id === operation.id)).toMatchObject({ status: 'pending', leaseToken: null });
      expect(controller.repository.read().locks.some(item => item.attemptId === attempt.id)).toBe(true);
      const held = controller.repository.read();
      await controller.runtime.tick();
      expect(host.deliverInvocations).toBe(1);
      expect(controller.repository.read().events).toEqual(held.events);
    } finally { controller.dispose(); await h.dispose(); }
  });

  it.each(['reportAcceptance', 'sourceAttachment', 'assignmentOrigin', 'genericDecisionRequest'] as const)('rejects private %s fields in public input or result without minting authority', async field => {
    const h = await cancellationHarness('direct');
    try {
      const before = h.repository.readWithProofs();
      for (const location of ['input', 'result'] as const) {
        const command: Command = { type: 'attempt.report', input: { teamId: h.teamId, attemptId: h.attemptId, result: { outcome: 'succeeded', summary: 'Untrusted public private-field injection', evidence: [], checks: [] } } };
        Object.assign(location === 'input' ? command.input : command.input.result, { [field]: { version: 1, frameDigest: '0'.repeat(64), phase: 'accepted' } });
        await expect(h.execute(command, h.worker)).rejects.toMatchObject({ code: 'validation' });
        expect(h.repository.read()).toEqual(before.state);
        expect(h.repository.readWithProofs().proofs.get('report-acceptance', h.attemptId)).toBeNull();
      }
    } finally { await h.dispose(); }
  });

  it('commits actual first report receipt and semantic state atomically and keeps proof snapshots isolated across SQLite reopen', async () => {
    const h = await cancellationHarness('direct');
    const result: TaskResult = { outcome: 'succeeded', summary: 'Actual first acceptance after a storage rollback', evidence: [], checks: [] };
    try {
      const before = h.repository.readWithProofs();
      const db = h.fake.bb.storage.database();
      expect(before.proofs.get('report-acceptance', h.attemptId)).toBeNull();
      db.exec("CREATE TRIGGER fail_first_report_acceptance BEFORE INSERT ON bb_agent_teams_private_proofs WHEN NEW.proof_kind='report-acceptance' BEGIN SELECT RAISE(FAIL,'Injected actual report receipt storage failure'); END");
      await expect(h.execute({ type: 'attempt.report', input: { teamId: h.teamId, attemptId: h.attemptId, result } }, h.worker)).rejects.toThrow();
      expect(h.repository.read()).toEqual(before.state);
      expect(h.repository.readWithProofs().proofs.get('report-acceptance', h.attemptId)).toBeNull();
      db.exec('DROP TRIGGER fail_first_report_acceptance');
      await h.execute({ type: 'attempt.report', input: { teamId: h.teamId, attemptId: h.attemptId, result } }, h.worker);
      const accepted = h.repository.readWithProofs();
      const receipt = accepted.proofs.get('report-acceptance', h.attemptId)!;
      expect(receipt.version).toBe(1);
      expect(accepted.state.tasks.find(item => item.id === h.taskId)?.result).toEqual(result);
      expect(before.proofs.get('report-acceptance', h.attemptId)).toBeNull();
      expect('insert' in accepted.proofs).toBe(false);
      Object.assign(accepted.proofs.get('report-acceptance', h.attemptId)!, { body: 'negative-local-copy-only' });
      expect(accepted.proofs.get('report-acceptance', h.attemptId)).toEqual(receipt);
      expect(h.repository.readWithProofs().proofs.get('report-acceptance', h.attemptId)).toEqual(receipt);
      await h.reopen();
      expect(h.repository.readWithProofs().proofs.get('report-acceptance', h.attemptId)).toEqual(receipt);
      await h.execute({ type: 'attempt.report', input: { teamId: h.teamId, attemptId: h.attemptId, result } }, h.worker);
      expect(h.repository.readWithProofs().proofs.get('report-acceptance', h.attemptId)).toEqual(receipt);
      const visible = await h.execute({ type: 'task.get', input: { teamId: h.teamId, taskId: h.taskId } });
      expect(JSON.stringify(visible)).not.toContain('report-acceptance');
      expect(JSON.stringify(visible)).not.toContain('requestDigest');
    } finally { await h.dispose(); }
  });

  it('does not accept synthetic host NoTurn against an actual joined native turn after status-only restore', async () => {
    const { h, source, attempt } = await runningGenericSource(undefined, 'ungated');
    let controller: ReturnType<typeof h.sibling> | undefined;
    try {
      await h.runtime.tick();
      const joined = h.repository.readWithProofs();
      const operation = joined.state.outbox.find(item => item.kind === 'assignment' && item.attemptId === attempt.id)!;
      expect(joined.state.attempts.find(item => item.id === attempt.id)).toMatchObject({ requestId: 'native-only-request', turnId: 'native-only-turn', turnEnded: false, result: null });
      const issued = joined.proofs.latest('assignment-origin', operation.id)!;
      const lease = JSON.parse(issued.body).phase.leaseToken;
      h.runtime.dispose();
      await h.execute({ type: 'task.cancel', input: { teamId: h.teamId, taskId: source.id, expectedPlanVersion: h.version(), requestKey: 'cancel-joined-before-contradictory-absence' } });
      // NEGATIVE-ONLY mutable status/lease restore; actual native R/T, SDK history, frame and origin stay intact.
      h.repository.transaction(state => {
        const row = state.outbox.find(item => item.id === operation.id)!;
        row.status = 'delivery_unknown'; row.leaseToken = lease;
        const current = state.attempts.find(item => item.id === attempt.id)!;
        current.status = 'delivery_unknown'; current.leaseToken = lease;
      });
      const host = new FakeHost();
      host.threads.set(h.threadId, { id: h.threadId, projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 0 });
      host.reconciliations.set(operation.operationKey, { status: 'absent', proof: { kind: 'never_dispatched', source: 'host_verified_absence', outboxId: operation.id, operationKey: operation.operationKey } });
      controller = h.sibling(host);
      await controller.runtime.start();
      const held = controller.repository.readWithProofs();
      expect(held.state.attempts.find(item => item.id === attempt.id)?.noTurnSettlement).toBeUndefined();
      expect(held.proofs.latest('assignment-origin', operation.id)).toEqual(issued);
      expect(held.state.locks.some(item => item.attemptId === attempt.id)).toBe(true);
      expect(held.state.members.find(item => item.id === source.memberId)?.status).toBe('busy');
      expect(held.state.attempts.find(item => item.id === attempt.id)).toMatchObject({ requestId: 'native-only-request', turnId: 'native-only-turn', turnEnded: false, result: null });
    } finally { controller?.dispose(); await h.dispose(); }
  });

  it.each(['taskId', 'outboxId', 'projectId'] as const)('does not launder a genuinely issued origin with foreign %s through synthetic host absence', async field => {
    const { h, attempt, operation } = await reservedImplementationAfterPublishFault();
    let controller: ReturnType<typeof h.sibling> | undefined;
    let release!: () => void, entered!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const called = new Promise<void>(resolve => { entered = resolve; });
    h.fake.harness.sdk.stub('threads.send', async () => { entered(); await barrier; throw new Error('Actual interrupted SDK transport finishes after fresh recovery'); });
    const pending = h.runtime.tick();
    try {
      await called;
      expect(h.repository.read().outbox.find(item => item.id === operation.id)?.leaseToken).not.toBeNull();
      const issued = h.repository.readWithProofs().proofs.latest('assignment-origin', operation.id)!;
      expect(JSON.parse(issued.body)).toMatchObject({ phase: { kind: 'may-have-sent' } });
      const body = JSON.parse(issued.body);
      body[field] = 'foreign-negative-' + field;
      // NEGATIVE-ONLY mixed parent header after actual SDK authorization; all original frame/association/history remain.
      h.fake.bb.storage.database().prepare<[string, string]>("UPDATE bb_agent_teams_private_proofs SET body=? WHERE proof_kind='assignment-origin' AND entity_id=?").run(JSON.stringify(body), operation.id);
      const damaged = h.repository.readWithProofs().proofs.latest('assignment-origin', operation.id)!;
      h.runtime.dispose();
      const host = new FakeHost();
      host.threads.set(h.threadId, { id: h.threadId, projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 0 });
      host.reconciliations.set(operation.operationKey, { status: 'absent', proof: { kind: 'never_dispatched', source: 'host_verified_absence', outboxId: operation.id, operationKey: operation.operationKey } });
      controller = h.sibling(host);
      await controller.runtime.start();
      expect(host.deliverInvocations).toBe(0);
      expect(controller.repository.readWithProofs().proofs.latest('assignment-origin', operation.id)).toEqual(damaged);
      expect(controller.repository.read().locks.some(item => item.attemptId === attempt.id)).toBe(true);
      expect(controller.repository.read().attempts.find(item => item.id === attempt.id)?.noTurnSettlement).toBeUndefined();
    } finally { release(); await pending; controller?.dispose(); await h.dispose(); }
  });

  it.each([{ kind: 'review', mode: 'restart' }, { kind: 'repair', mode: 'restart' }, { kind: 'review', mode: 'closed-gate' }, { kind: 'repair', mode: 'closed-gate' }] as const)('preserves actual reserved $kind scope at the $mode last effect boundary', async ({ kind, mode }) => {
    const { h, task, attempt, operation } = await reservedGatedRoleAfterPublishFault(kind);
    const effects = () => [...h.fake.harness.sdk.callsTo('threads.send'), ...h.fake.harness.sdk.callsTo('threads.spawn')].filter(args => JSON.stringify(args).includes(operation.operationKey)).length;
    try {
      const before = effects();
      const prefix = structuredClone(h.fake.harness.sdk.calls);
      const notices = h.repository.read().outbox.filter(item => item.kind === 'notification' && item.status === 'pending').map(item => item.id);
      const prepared = h.repository.readWithProofs().proofs.latest('assignment-origin', operation.id)!;
      expect(JSON.parse(prepared.body)).toMatchObject({ phase: { kind: 'prepared' } });
      expect(attempt.snapshot.task.kind).toBe(kind);
      if (mode === 'restart') {
        await h.reopen();
        expect(effects()).toBe(before + 1);
        expect(h.repository.readWithProofs().proofs.latest('assignment-origin', operation.id)?.generation).toBe(0);
        expect(JSON.parse(h.repository.readWithProofs().proofs.latest('assignment-origin', operation.id)!.body)).toMatchObject({ phase: { kind: 'may-have-sent' } });
        await h.runtime.tick();
        expect(effects()).toBe(before + 1);
      } else {
        // Negative-only current policy closure after actual reservation; snapshots and producer evidence remain intact.
        h.repository.transaction(state => { state.gates.find(item => item.id === task.gateId)!.status = 'approved'; });
        await h.runtime.tick();
        expect(effects()).toBe(before);
        const held = h.repository.readWithProofs();
        expect(held.state.outbox.find(item => item.id === operation.id)).toMatchObject({ status: 'pending', leaseToken: null });
        expect(held.proofs.latest('assignment-origin', operation.id)).toEqual(prepared);
        expect(held.state.tasks.find(item => item.id === task.id)?.waitReason?.code).toBe('review_input');
        await h.runtime.tick();
        expect(effects()).toBe(before);
        expect(h.repository.read().events).toEqual(held.state.events);
      }
      expect(h.fake.harness.sdk.calls.slice(0, prefix.length)).toEqual(prefix);
      for (const id of notices) expect(h.repository.read().outbox.find(item => item.id === id)?.status).toBe('delivered');
      expect(h.repository.read().tasks.find(item => item.id === task.id)?.currentAttemptId).toBe(attempt.id);
      expect(h.repository.read().attempts.find(item => item.id === attempt.id)?.snapshot).toEqual(attempt.snapshot);
    } finally { await h.dispose(); }
  });

  it.each(['receipt', 'error'] as const)('does not apply an old synthetic SDK %s to a genuine newer host-rearm episode', async outcome => {
    const { h, operation } = await reservedImplementationAfterPublishFault();
    const host = new FakeHost();
    host.threads.set(h.threadId, { id: h.threadId, projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 0 });
    let releaseOld!: () => void, releaseNew!: () => void, enteredOld!: () => void, enteredNew!: () => void;
    const oldBarrier = new Promise<void>(resolve => { releaseOld = resolve; });
    const newBarrier = new Promise<void>(resolve => { releaseNew = resolve; });
    const oldCalled = new Promise<void>(resolve => { enteredOld = resolve; });
    const newCalled = new Promise<void>(resolve => { enteredNew = resolve; });
    host.beforeDeliver = async () => {
      if (host.deliverInvocations === 1) { enteredOld(); await oldBarrier; if (outcome === 'error') throw new Error('Old episode transport failed late'); }
      else if (host.deliverInvocations === 2) { enteredNew(); await newBarrier; }
    };
    h.runtime.dispose();
    const oldController = h.sibling(host), newController = h.sibling(host);
    const oldRun = oldController.runtime.start();
    let newRun: Promise<void> | undefined;
    try {
      await oldCalled;
      host.reconciliations.set(operation.operationKey, { status: 'absent', proof: { kind: 'never_dispatched', source: 'host_verified_absence', outboxId: operation.id, operationKey: operation.operationKey } });
      newRun = newController.runtime.start();
      await newCalled;
      const newer = newController.repository.readWithProofs();
      const current = newer.proofs.latest('assignment-origin', operation.id)!;
      expect(current.generation).toBe(1);
      expect(JSON.parse(current.body)).toMatchObject({ phase: { kind: 'may-have-sent' } });
      const checks = host.reconcileCalls;
      releaseOld();
      await oldRun;
      expect(host.reconcileCalls).toBe(checks);
      const held = newController.repository.readWithProofs();
      expect(held.proofs.latest('assignment-origin', operation.id)).toEqual(current);
      expect(held.state.outbox.find(item => item.id === operation.id)).toMatchObject({ status: 'sending', leaseToken: newer.state.outbox.find(item => item.id === operation.id)!.leaseToken });
      expect(host.deliverInvocations).toBe(2);
    } finally { releaseOld(); releaseNew(); await oldRun; await newRun; oldController.dispose(); newController.dispose(); await h.dispose(); }
  });

  it.each(['missing', 'unknown-latest'] as const)('rejects a late SDK receipt after its actual current origin becomes %s', async defect => {
    const { h, attempt, operation, sends } = await reservedImplementationAfterPublishFault();
    let release!: () => void;
    let entered!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const called = new Promise<void>(resolve => { entered = resolve; });
    h.fake.harness.sdk.stub('threads.send', async () => { entered(); await barrier; return { delivery: 'sent', messageSequence: 10 }; });
    const pending = h.runtime.tick();
    try {
      await called;
      expect(h.fake.harness.sdk.callsTo('threads.send')).toHaveLength(sends + 1);
      const issued = h.repository.readWithProofs();
      const origin = issued.proofs.latest('assignment-origin', operation.id)!;
      expect(JSON.parse(origin.body)).toMatchObject({ phase: { kind: 'may-have-sent' } });
      const db = h.fake.bb.storage.database();
      // NEGATIVE-ONLY loss/unknown later episode after genuine SDK authorization; no new valid origin is minted.
      if (defect === 'missing') db.prepare<[string]>("DELETE FROM bb_agent_teams_private_proofs WHERE proof_kind='assignment-origin' AND entity_id=?").run(operation.id);
      else db.prepare<[string, string]>("INSERT INTO bb_agent_teams_private_proofs(proof_kind,entity_id,generation,record_version,body) VALUES('assignment-origin',?,1,99,?)").run(operation.id, origin.body);
      const damaged = h.repository.readWithProofs().proofs.latest('assignment-origin', operation.id);
      release();
      await pending;
      const held = h.repository.readWithProofs();
      expect(held.state.outbox.find(item => item.id === operation.id)).toMatchObject({ status: 'sending', leaseToken: issued.state.outbox.find(item => item.id === operation.id)!.leaseToken });
      expect(held.state.attempts.find(item => item.id === attempt.id)).toMatchObject({ turnEnded: false, result: null, requestId: null, turnId: null });
      expect(held.proofs.latest('assignment-origin', operation.id)).toEqual(damaged);
      expect(held.state.locks.some(item => item.attemptId === attempt.id)).toBe(true);
      await h.runtime.tick();
      expect(h.fake.harness.sdk.callsTo('threads.send')).toHaveLength(sends + 1);
    } finally { release(); await pending; await h.dispose(); }
  });

  it.each(['send', 'close'] as const)('preserves old may-have-sent and genuine synthetic host rearm linkage on real SQLite before %s', async action => {
    const { h, source, attempt, operation } = await reservedImplementationAfterPublishFault();
    const host = new FakeHost();
    host.threads.set(h.threadId, { id: h.threadId, projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 0 });
    host.nextFailure = new Error('Uncertain transport before synthetic provider confirms no turn');
    host.reconciliations.set(operation.operationKey, { status: 'absent', proof: { kind: 'never_dispatched', source: 'host_verified_absence', outboxId: operation.id, operationKey: operation.operationKey } });
    h.runtime.dispose();
    const controller = h.sibling(host);
    try {
      await controller.runtime.start();
      const rearmed = controller.repository.readWithProofs();
      const old = rearmed.proofs.get('assignment-origin', operation.id, 0)!;
      const next = rearmed.proofs.latest('assignment-origin', operation.id)!;
      expect(host.deliverInvocations).toBe(1);
      expect(host.deliveries).toHaveLength(1);
      const prefix = structuredClone(host.deliveries);
      expect(old.generation).toBe(0);
      expect(JSON.parse(old.body)).toMatchObject({ phase: { kind: 'may-have-sent' } });
      expect(next.generation).toBe(1);
      expect(JSON.parse(next.body)).toMatchObject({ origin: { kind: 'host-rearm', parent: { kind: 'episode', generation: 0 }, proof: { source: 'host_verified_absence', outboxId: operation.id, operationKey: operation.operationKey }, previousLeaseToken: JSON.parse(old.body).phase.leaseToken }, phase: { kind: 'prepared' } });
      expect(rearmed.state.attempts.find(item => item.id === attempt.id)?.snapshot).toEqual(attempt.snapshot);
      if (action === 'send') {
        await controller.runtime.tick();
        expect(host.deliverInvocations).toBe(2);
        expect(host.deliveries).toHaveLength(2);
        expect(host.deliveries.slice(0, 1)).toEqual(prefix);
        expect(host.deliveries[1]?.operationKey).toBe(operation.operationKey);
        const issued = controller.repository.readWithProofs();
        expect(issued.proofs.get('assignment-origin', operation.id, 0)).toEqual(old);
        expect(JSON.parse(issued.proofs.latest('assignment-origin', operation.id)!.body)).toMatchObject({ phase: { kind: 'may-have-sent' } });
        expect(JSON.parse(issued.proofs.latest('assignment-origin', operation.id)!.body).phase.leaseToken).not.toBe(JSON.parse(old.body).phase.leaseToken);
        await controller.runtime.tick();
        expect(host.deliverInvocations).toBe(2);
      } else {
        await h.execute({ type: 'task.cancel', input: { teamId: h.teamId, taskId: source.id, expectedPlanVersion: h.version(), requestKey: 'cancel-rearmed-prepared-episode' } });
        await controller.runtime.tick();
        const closed = controller.repository.readWithProofs();
        expect(host.deliverInvocations).toBe(1);
        expect(host.deliveries).toEqual(prefix);
        expect(closed.proofs.get('assignment-origin', operation.id, 0)).toEqual(old);
        expect(JSON.parse(closed.proofs.latest('assignment-origin', operation.id)!.body)).toMatchObject({ phase: { kind: 'closed-unsent', proof: { source: 'host_verified_absence' } } });
        expect(closed.state.attempts.find(item => item.id === attempt.id)).toMatchObject({ turnEnded: false, result: null, noTurnSettlement: { source: 'host_verified_absence' } });
        expect(closed.state.locks.some(item => item.attemptId === attempt.id)).toBe(false);
      }
    } finally { controller.dispose(); await h.dispose(); }
  });

  it.each(['missing', 'version', 'json', 'unknown-phase', 'extra-phase', 'foreign-attempt', 'foreign-member', 'foreign-operation', 'frame-digest', 'request-digest', 'missing-frame', 'latest-gap', 'outbox-text', 'frame-text', 'profile-model'] as const)('holds actual prepared origin under %s corruption without adoption or old-episode fallback', async defect => {
    const { h, source, attempt, operation, sends } = await reservedImplementationAfterPublishFault();
    try {
      const db = h.fake.bb.storage.database();
      const row = h.repository.readWithProofs().proofs.latest('assignment-origin', operation.id)!;
      const body = JSON.parse(row.body);
      // Deliberate NEGATIVE-ONLY corruption after a real producer; copied malformed latest row is NOT a valid origin.
      if (defect === 'missing') db.prepare<[string]>("DELETE FROM bb_agent_teams_private_proofs WHERE proof_kind='assignment-origin' AND entity_id=?").run(operation.id);
      else if (defect === 'version') db.prepare<[string]>("UPDATE bb_agent_teams_private_proofs SET record_version=99 WHERE proof_kind='assignment-origin' AND entity_id=?").run(operation.id);
      else if (defect === 'latest-gap') db.prepare<[string, string]>("INSERT INTO bb_agent_teams_private_proofs(proof_kind,entity_id,generation,record_version,body) VALUES('assignment-origin',?,2,1,?)").run(operation.id, row.body);
      else if (defect === 'outbox-text' || defect === 'frame-text' || defect === 'profile-model') h.repository.transaction(state => {
        if (defect === 'profile-model') state.members.find(item => item.id === source.memberId)!.model = 'foreign-negative-model';
        else {
          state.outbox.find(item => item.id === operation.id)!.text += '\nNEGATIVE request substitution';
          if (defect === 'frame-text') state.attempts.find(item => item.id === attempt.id)!.snapshot.text += '\nNEGATIVE request substitution';
        }
      });
      else {
        if (defect === 'unknown-phase') body.phase = { kind: 'future-unknown' };
        if (defect === 'extra-phase') body.phase = { kind: 'prepared', leaseToken: 'negative-stale-lease' };
        if (defect === 'foreign-attempt') body.attemptId = 'foreign-negative-attempt';
        if (defect === 'foreign-member') body.memberId = 'foreign-negative-member';
        if (defect === 'foreign-operation') body.operationKey = 'foreign-negative-operation';
        if (defect === 'frame-digest') body.frameDigest = '0'.repeat(64);
        if (defect === 'request-digest') body.requestDigest = '0'.repeat(64);
        if (defect === 'missing-frame') delete body.frameDigest;
        db.prepare<[string, string]>("UPDATE bb_agent_teams_private_proofs SET body=? WHERE proof_kind='assignment-origin' AND entity_id=?").run(defect === 'json' ? '{invalid-json' : JSON.stringify(body), operation.id);
      }
      const damaged = h.repository.readWithProofs();
      await h.runtime.tick();
      expect(h.fake.harness.sdk.callsTo('threads.send')).toHaveLength(sends);
      const held = h.repository.readWithProofs();
      expect(held.state.outbox.find(item => item.id === operation.id)).toMatchObject({ status: 'pending', leaseToken: null });
      expect(held.proofs.latest('assignment-origin', operation.id)).toEqual(damaged.proofs.latest('assignment-origin', operation.id));
      expect(held.proofs.get('assignment-origin', operation.id)).toEqual(damaged.proofs.get('assignment-origin', operation.id));
      expect(held.state.attempts.find(item => item.id === attempt.id)?.snapshot).toEqual(damaged.state.attempts.find(item => item.id === attempt.id)?.snapshot);
      await h.runtime.tick();
      expect(h.fake.harness.sdk.callsTo('threads.send')).toHaveLength(sends);
      expect(h.repository.read().events).toEqual(held.state.events);
    } finally { await h.dispose(); }
  });

  it('settles an actually prepared deadline without SDK or a fabricated native end', async () => {
    const { h, source, attempt, operation } = await reservedImplementationAfterPublishFault();
    try {
      h.clockControl.now = attempt.deadlineAt + 1;
      await h.runtime.tick();
      const timed = h.repository.readWithProofs();
      expect(JSON.parse(timed.proofs.latest('assignment-origin', operation.id)!.body)).toMatchObject({ phase: { kind: 'closed-unsent', proof: { source: 'local_pending' } } });
      expect(timed.state.attempts.find(item => item.id === attempt.id)).toMatchObject({ status: 'timed_out', turnEnded: false, result: null, noTurnSettlement: { source: 'local_pending' } });
      expect(timed.state.tasks.find(item => item.id === source.id)?.status).toBe('failed');
      expect(timed.state.outbox.find(item => item.id === operation.id)?.status).toBe('cancelled');
      expect(timed.state.locks.some(item => item.attemptId === attempt.id)).toBe(false);
      expect(timed.state.members.find(item => item.id === source.memberId)?.status).toBe('ready');
      expect(h.fake.harness.sdk.callsTo('threads.send').filter(args => JSON.stringify(args).includes(operation.operationKey))).toHaveLength(0);
      expect(timed.state.events.filter(item => item.type === 'attempt.ended' && item.subjectId === source.id)).toHaveLength(0);
      expect(timed.state.attempts.find(item => item.id === attempt.id)?.snapshot).toEqual(attempt.snapshot);
    } finally { await h.dispose(); }
  });

  it('retains a may-have-sent origin after uncertain SDK transport failure across actual SQLite reopen', async () => {
    const { h, source, attempt, operation } = await reservedImplementationAfterPublishFault();
    const sends = h.fake.harness.sdk.callsTo('threads.send').length;
    try {
      h.fake.harness.sdk.stub('threads.send', async () => { throw new Error('Uncertain transport failure after effect authorization'); });
      await h.runtime.tick();
      expect(h.fake.harness.sdk.callsTo('threads.send')).toHaveLength(sends + 1);
      const unknown = h.repository.readWithProofs();
      const origin = unknown.proofs.latest('assignment-origin', operation.id)!;
      expect(JSON.parse(origin.body)).toMatchObject({ phase: { kind: 'may-have-sent' } });
      expect(unknown.state.outbox.find(item => item.id === operation.id)?.status).toBe('delivery_unknown');
      expect(unknown.state.attempts.find(item => item.id === attempt.id)).toMatchObject({ turnEnded: false, result: null });
      expect(unknown.state.attempts.find(item => item.id === attempt.id)?.noTurnSettlement).toBeUndefined();
      expect(unknown.state.locks.some(item => item.attemptId === attempt.id)).toBe(true);
      expect(unknown.state.members.find(item => item.id === source.memberId)?.status).toBe('busy');
      await h.reopen();
      await h.runtime.tick();
      expect(h.fake.harness.sdk.callsTo('threads.send')).toHaveLength(sends + 1);
      expect(h.repository.readWithProofs().proofs.latest('assignment-origin', operation.id)).toEqual(origin);
      expect(h.repository.read().attempts.find(item => item.id === attempt.id)?.snapshot).toEqual(attempt.snapshot);
    } finally { await h.dispose(); }
  });

  it('loads the actual prepared origin after SQLite close reopen and permits only one of two independent controllers', async () => {
    const { h, source, attempt, operation, sends } = await reservedImplementationAfterPublishFault();
    let sibling: ReturnType<typeof h.sibling> | undefined;
    try {
      const before = h.repository.readWithProofs();
      const prepared = before.proofs.latest('assignment-origin', operation.id)!;
      expect(JSON.parse(prepared.body)).toMatchObject({ phase: { kind: 'prepared' } });
      await h.reopen(false);
      expect(h.repository.readWithProofs().proofs.latest('assignment-origin', operation.id)).toEqual(prepared);
      sibling = h.sibling();
      await Promise.all([h.runtime.start(), sibling.runtime.start()]);
      expect(h.fake.harness.sdk.callsTo('threads.send')).toHaveLength(sends + 1);
      const after = h.repository.readWithProofs();
      expect(after.state.attempts).toHaveLength(before.state.attempts.length);
      expect(after.state.tasks.find(item => item.id === source.id)?.currentAttemptId).toBe(attempt.id);
      expect(after.state.attempts.find(item => item.id === attempt.id)?.snapshot).toEqual(attempt.snapshot);
      expect(after.state.outbox.find(item => item.id === operation.id)?.status).toBe('delivered');
      expect(JSON.parse(after.proofs.latest('assignment-origin', operation.id)!.body)).toMatchObject({ phase: { kind: 'may-have-sent' } });
      expect(sibling.repository.readWithProofs().proofs.latest('assignment-origin', operation.id)).toEqual(after.proofs.latest('assignment-origin', operation.id));
      await Promise.all([h.runtime.tick(), sibling.runtime.tick()]);
      expect(h.fake.harness.sdk.callsTo('threads.send')).toHaveLength(sends + 1);
    } finally { sibling?.dispose(); await h.dispose(); }
  });

  it('rolls back the actual SQLite origin claim and sending lease together before constructing an SDK permit', async () => {
    const { h, attempt, operation, sends } = await reservedImplementationAfterPublishFault();
    try {
      const before = h.repository.readWithProofs();
      const prepared = before.proofs.latest('assignment-origin', operation.id)!;
      const db = h.fake.bb.storage.database();
      db.exec("CREATE TRIGGER fail_assignment_origin_claim BEFORE UPDATE ON bb_agent_teams_private_proofs WHEN OLD.proof_kind='assignment-origin' BEGIN SELECT RAISE(FAIL,'Injected actual origin phase storage failure'); END");
      await h.runtime.tick();
      expect(h.fake.harness.sdk.callsTo('threads.send')).toHaveLength(sends);
      expect(h.repository.read()).toEqual(before.state);
      expect(h.repository.readWithProofs().proofs.latest('assignment-origin', operation.id)).toEqual(prepared);
      db.exec('DROP TRIGGER fail_assignment_origin_claim');
      await h.restart();
      expect(h.fake.harness.sdk.callsTo('threads.send')).toHaveLength(sends + 1);
      expect(h.repository.read().attempts.find(item => item.id === attempt.id)?.snapshot).toEqual(attempt.snapshot);
      expect(JSON.parse(h.repository.readWithProofs().proofs.latest('assignment-origin', operation.id)!.body)).toMatchObject({ phase: { kind: 'may-have-sent' } });
    } finally { await h.dispose(); }
  });

  it('rechecks the current gate after an actual reserved commit before the assignment SDK effect', async () => {
    const { h, source, attempt, operation, sends } = await reservedImplementationAfterPublishFault();
    try {
      // Negative-only stale/closed policy restore; actual reservation/frame/native ownership remain intact.
      h.repository.transaction(state => { state.gates.find(item => item.id === source.gateId)!.status = 'approved'; });
      await h.runtime.tick();
      expect(h.fake.harness.sdk.callsTo('threads.send')).toHaveLength(sends);
      const held = h.repository.read();
      expect(held.outbox.find(item => item.id === operation.id)).toMatchObject({ status: 'pending', leaseToken: null });
      expect(held.attempts.find(item => item.id === attempt.id)?.snapshot).toEqual(attempt.snapshot);
      expect(held.tasks.find(item => item.id === source.id)?.waitReason?.code).toBe('review_input');
      await h.runtime.tick();
      expect(h.fake.harness.sdk.callsTo('threads.send')).toHaveLength(sends);
      expect(h.repository.read().events).toEqual(held.events);
    } finally { await h.dispose(); }
  });

  it.each(['succeeded', 'failed', 'blocked'] as const)('rejects new gated %s report when its original ungated assignment loses the actual attachment witness', async outcome => {
    const h = await cancellationHarness('direct', true, [], false);
    try {
      const reviewer = h.repository.read().members.find(item => item.name === 'Reviewer')!;
      await h.execute({ type: 'plan.apply', input: { teamId: h.teamId, expectedPlanVersion: h.version(), requestKey: 'actual-inflight-report-scope', add: [], update: [], reviewChains: [{ implementationKey: h.taskId, reviewerId: reviewer.id }] } });
      const original = h.repository.readWithProofs();
      const attempt = original.state.attempts.find(item => item.id === h.attemptId)!;
      const source = original.state.tasks.find(item => item.id === attempt.taskId)!;
      expect(attempt.snapshot.task).toMatchObject({ gateId: null, reviewRoundId: null });
      expect(source.gateId).not.toBeNull();
      expect(original.proofs.get('source-attachment', source.reviewRoundId!)).not.toBeNull();
      const removed = h.fake.bb.storage.database().prepare<[string]>("DELETE FROM bb_agent_teams_private_proofs WHERE proof_kind='source-attachment' AND entity_id=?").run(source.reviewRoundId!);
      expect(removed.changes).toBe(1);
      const before = h.repository.read();
      await expect(h.execute({ type: 'attempt.report', input: { teamId: h.teamId, attemptId: attempt.id, result: { outcome, summary: 'Logical gate metadata is not the assigned scope', evidence: [], checks: [] } } }, h.worker)).rejects.toMatchObject({ code: 'conflict' });
      const after = h.repository.readWithProofs();
      expect(after.state).toEqual(before);
      expect(after.proofs.get('report-acceptance', attempt.id)).toBeNull();
    } finally { await h.dispose(); }
  });

  it('does not dispatch typed missing-output recovery from projected parent payload after its real receipt is lost', async () => {
    const h = await cancellationHarness('direct', true);
    try {
      await h.execute({ type: 'attempt.report', input: { teamId: h.teamId, attemptId: h.attemptId, result: { outcome: 'succeeded', summary: 'Actual accepted parent with missing immutable output', evidence: [], checks: [] } } }, h.worker);
      h.composition.state.queuedMessages.set(h.threadId, []);
      await h.runtime.tick();
      const requested = h.repository.read();
      expect(requested.members.find(item => item.id === h.memberId)?.status).toBe('ready');
      const decision = requested.decisions.find(item => item.status === 'open')!;
      expect(decision.continuationTarget?.kind).toBe('review_gate');
      await h.execute({ type: 'decision.answer', input: { teamId: h.teamId, decisionId: decision.id, answer: 'Continue', requestKey: 'typed-recovery-before-parent-receipt-loss' } });
      const granted = h.repository.readWithProofs();
      const recovery = granted.state.tasks.find(item => item.kind === 'repair')!;
      expect(recovery).toMatchObject({ status: 'pending', currentAttemptId: null, nextAttemptOrigin: 'decision' });
      expect(granted.proofs.get('report-acceptance', h.attemptId)).not.toBeNull();
      // Negative-only receipt loss; both real accepted projections, assignment, native release and owner grant survive.
      const removed = h.fake.bb.storage.database().prepare<[string]>("DELETE FROM bb_agent_teams_private_proofs WHERE proof_kind='report-acceptance' AND entity_id=?").run(h.attemptId);
      expect(removed.changes).toBe(1);
      await h.runtime.tick();
      const after = h.repository.readWithProofs();
      expect(after.state.tasks.find(item => item.id === recovery.id)?.currentAttemptId).toBeNull();
      expect(after.state.attempts.filter(item => item.taskId === recovery.id)).toHaveLength(0);
      expect(after.state.attempts.find(item => item.id === h.attemptId)).toEqual(granted.state.attempts.find(item => item.id === h.attemptId));
      expect(after.proofs.get('report-acceptance', h.attemptId)).toBeNull();
    } finally { await h.dispose(); }
  });

  it('does not dispatch a missing-output recovery grant after its actual parent assignment becomes orphaned', async () => {
    const h = await cancellationHarness('direct', true);
    try {
      await h.execute({ type: 'attempt.report', input: { teamId: h.teamId, attemptId: h.attemptId, result: { outcome: 'succeeded', summary: 'Actual source ended without immutable output', evidence: [], checks: [] } } }, h.worker);
      h.composition.state.queuedMessages.set(h.threadId, []);
      await h.runtime.tick();
      const requested = h.repository.read();
      expect(requested.members.find(item => item.id === h.memberId)?.status).toBe('ready');
      const decision = requested.decisions.find(item => item.status === 'open')!;
      expect(decision.continuationTarget?.kind).toBe('review_gate');
      await h.execute({ type: 'decision.answer', input: { teamId: h.teamId, decisionId: decision.id, answer: 'Continue', requestKey: 'actual-recovery-before-orphan' } });
      const granted = h.repository.readWithProofs();
      const recovery = granted.state.tasks.find(item => item.kind === 'repair')!;
      expect(recovery).toMatchObject({ status: 'pending', currentAttemptId: null, nextAttemptOrigin: 'decision' });
      const originalReceipt = granted.proofs.get('report-acceptance', h.attemptId);
      expect(originalReceipt).not.toBeNull();
      // Explicit orphan restore only; keep actual accepted history/receipt and current ready native profile.
      h.repository.transaction(state => { state.attempts = state.attempts.filter(item => item.id !== h.attemptId); });
      await h.runtime.tick();
      const after = h.repository.readWithProofs();
      expect(after.state.tasks.find(item => item.id === recovery.id)?.currentAttemptId).toBeNull();
      expect(after.state.attempts.filter(item => item.taskId === recovery.id)).toHaveLength(0);
      expect(after.state.tasks.find(item => item.id === recovery.id)?.waitReason?.code).toBe('review_input');
      expect(after.proofs.get('report-acceptance', h.attemptId)).toEqual(originalReceipt);
    } finally { await h.dispose(); }
  });

  it.each([
    ['implementation', 'failed', 'closed'], ['implementation', 'blocked', 'closed'],
    ['implementation', 'failed', 'stale'], ['implementation', 'blocked', 'stale'],
    ['repair', 'failed', 'closed'], ['repair', 'blocked', 'closed'],
    ['repair', 'failed', 'stale'], ['repair', 'blocked', 'stale'],
  ] as const)('rejects new %s %s source report when its current gate is %s without cancelling the reportable task', async (kind, outcome, boundary) => {
    const fixture = await gatedTaskHarness(kind);
    const { h, taskId, report } = fixture;
    try {
      const actual = h.repository.read();
      const task = actual.tasks.find(item => item.id === taskId)!;
      const attempt = actual.attempts.find(item => item.id === task.currentAttemptId)!;
      expect(['dispatching', 'running', 'blocked']).toContain(task.status);
      expect(attempt.turnEnded).toBe(false);
      expect(h.repository.readWithProofs().proofs.get('report-acceptance', attempt.id)).toBeNull();
      h.repository.transaction(state => {
        const gate = state.gates.find(item => item.id === task.gateId)!;
        // Negative-only current gate restoration. Keep genuine task/frame/binding/parents reportable and unchanged.
        if (boundary === 'closed') gate.status = 'approved';
        else gate.currentRoundId = 'different-current-round';
      });
      const before = h.repository.read();
      await expect(report(taskId, { outcome, summary: 'A new source failure must still own its current gate context', evidence: [], checks: [] })).rejects.toMatchObject({ code: 'conflict' });
      expect(h.repository.read()).toEqual(before);
      expect(h.repository.readWithProofs().proofs.get('report-acceptance', attempt.id)).toBeNull();
    } finally { await h.dispose(); }
  });

  it.each(['succeeded', 'failed', 'blocked'] as const)('does not remint a lost accepted %s receipt when its actual prior acceptance marker survives', async outcome => {
    const h = await cancellationHarness('direct');
    const original: TaskResult = { outcome, summary: 'Actual original A', evidence: ['Authenticated original body'], checks: [] };
    try {
      await h.execute({ type: 'attempt.report', input: { teamId: h.teamId, attemptId: h.attemptId, result: original } }, h.worker);
      const accepted = h.repository.readWithProofs();
      expect(accepted.proofs.get('report-acceptance', h.attemptId)).not.toBeNull();
      const notifications = accepted.state.outbox.filter(row => row.kind === 'notification' && row.attemptId === h.attemptId);
      expect(notifications).toHaveLength(1);
      expect(accepted.state.events.find(event => event.id === notifications[0]!.eventId)?.summary).toBe('Task ' + h.taskId + ': ' + (outcome === 'succeeded' ? 'result' : outcome === 'failed' ? 'error' : 'blocker') + ' report recorded.');
      // Deliberate partial SQLite restore: lose only the private receipt and both payload projections.
      // Preserve actual native binding, immutable assignment, acceptance event/outbox and all other history.
      const removed = h.fake.bb.storage.database().prepare<[string]>("DELETE FROM bb_agent_teams_private_proofs WHERE proof_kind='report-acceptance' AND entity_id=?").run(h.attemptId);
      expect(removed.changes).toBe(1);
      h.repository.transaction(state => {
        const attempt = state.attempts.find(item => item.id === h.attemptId)!;
        const task = state.tasks.find(item => item.id === h.taskId)!;
        attempt.result = null;
        attempt.status = 'running';
        attempt.finishedAt = null;
        task.result = null;
        task.status = 'running';
      });
      const before = h.repository.read();
      expect(h.repository.readWithProofs().proofs.get('report-acceptance', h.attemptId)).toBeNull();
      await expect(h.execute({ type: 'attempt.report', input: { teamId: h.teamId, attemptId: h.attemptId, result: { ...original, summary: 'Conflicting new B cannot replace unknown original A' } } }, h.worker)).rejects.toMatchObject({ code: 'conflict' });
      expect(h.repository.read()).toEqual(before);
      expect(h.repository.readWithProofs().proofs.get('report-acceptance', h.attemptId)).toBeNull();
    } finally { await h.dispose(); }
  });

  it('attaches a real in-flight ungated assignment before its first authenticated report without rewriting the assigned frame', async () => {
    const h = await cancellationHarness('direct', true, [], false);
    const artifact: Artifact = { kind: 'sha', value: 'a'.repeat(40), resource: '/project/fox', path: 'src/main.ts' };
    const original = h.repository.readWithProofs();
    const snapshot = original.state.attempts.find(item => item.id === h.attemptId)!.snapshot;
    try {
      expect(snapshot.task).toMatchObject({ gateId: null, reviewRoundId: null });
      expect(original.proofs.get('report-acceptance', h.attemptId)).toBeNull();
      const reviewer = original.state.members.find(item => item.name === 'Reviewer')!;
      await h.execute({ type: 'plan.apply', input: { teamId: h.teamId, expectedPlanVersion: h.version(), requestKey: 'attach-before-first-report', add: [], update: [], reviewChains: [{ implementationKey: h.taskId, reviewerId: reviewer.id }] } });
      const associated = h.repository.read();
      expect(associated.attempts.find(item => item.id === h.attemptId)?.snapshot).toEqual(snapshot);
      expect(associated.tasks.find(item => item.id === h.taskId)?.gateId).toBe(associated.gates[0]!.id);
      await h.execute({ type: 'attempt.report', input: { teamId: h.teamId, attemptId: h.attemptId, result: { outcome: 'succeeded', summary: 'Actual A after in-flight association', evidence: ['Authenticated same original frame'], checks: [], artifact } } }, h.worker);
      h.composition.state.queuedMessages.set(h.threadId, []);
      await h.runtime.tick();
      const reported = h.repository.readWithProofs();
      const review = reported.state.tasks.find(item => item.kind === 'review')!;
      expect(reported.proofs.get('report-acceptance', h.attemptId)).not.toBeNull();
      expect(reported.state.attempts.find(item => item.id === h.attemptId)?.snapshot).toEqual(snapshot);
      expect(review.inputArtifacts).toEqual([artifact]);
      expect(review.currentAttemptId).not.toBeNull();
    } finally { await h.dispose(); }
  });

  it('attaches a real ungated accepted source to a new chain without rewriting its old snapshot', async () => {
    const h = await cancellationHarness('direct', true, [], false);
    const artifact: Artifact = { kind: 'sha', value: 'a'.repeat(40), resource: '/project/fox', path: 'src/main.ts' };
    const originalSnapshot = h.repository.read().attempts.find(item => item.id === h.attemptId)!.snapshot;
    try {
      expect(originalSnapshot.task).toMatchObject({ gateId: null, reviewRoundId: null });
      await h.execute({ type: 'attempt.report', input: { teamId: h.teamId, attemptId: h.attemptId, result: { outcome: 'succeeded', summary: 'Real ungated output A', evidence: ['Authenticated source before any chain'], checks: [], artifact } } }, h.worker);
      h.composition.state.queuedMessages.set(h.threadId, []);
      await h.runtime.tick();
      const reviewer = h.repository.read().members.find(item => item.name === 'Reviewer')!;
      await h.execute({ type: 'plan.apply', input: { teamId: h.teamId, expectedPlanVersion: h.version(), requestKey: 'attach-after-real-report', add: [], update: [], reviewChains: [{ implementationKey: h.taskId, reviewerId: reviewer.id }] } });
      await h.runtime.tick();
      const attached = h.repository.read();
      const review = attached.tasks.find(item => item.kind === 'review')!;
      expect(attached.attempts.find(item => item.id === h.attemptId)?.snapshot).toEqual(originalSnapshot);
      expect(review.inputArtifacts).toEqual([artifact]);
      expect(review.currentAttemptId).not.toBeNull();
      const reviewAttempt = attached.attempts.find(item => item.id === review.currentAttemptId)!;
      if (!reviewAttempt.threadId) throw new Error('Public reviewer dispatch did not bind its real native thread');
      await h.execute({ type: 'attempt.report', input: { teamId: h.teamId, attemptId: reviewAttempt.id, result: { outcome: 'succeeded', summary: 'Fresh independent approval of A', evidence: ['Reviewed exact A after authenticated attachment'], checks: [], verdict: 'approved', findings: [], artifact } } }, { ...h.worker, threadId: reviewAttempt.threadId });
      expect(h.repository.read().gates[0]).toMatchObject({ status: 'approved' });
      h.composition.state.queuedMessages.set(reviewAttempt.threadId, []);
      await h.runtime.tick();
      await h.execute({ type: 'plan.apply', input: { teamId: h.teamId, expectedPlanVersion: h.version(), requestKey: 'after-attached-approval', add: [{ key: 'after', kind: 'work', name: 'After attached approval', description: 'Release only from the actual fresh readonly approval', acceptance: ['Approval A is genuine'], memberId: h.memberId, priority: 2, dependencies: [{ kind: 'gate', id: attached.gates[0]!.id }], writeResource: '/project/fox', inputArtifacts: [] }], update: [] } });
      await h.runtime.tick();
      expect(h.repository.read().tasks.find(item => item.name === 'After attached approval')?.currentAttemptId).not.toBeNull();
    } finally { await h.dispose(); }
  });

  it.each(['mixed', 'missing', 'cancelled', 'retry'])('does not replace authenticated accepted A at native end (projection=%s)', async scenario => {
    const h = await cancellationHarness();
    const accepted: TaskResult = { outcome: scenario === 'cancelled' ? 'blocked' : scenario === 'retry' ? 'failed' : 'succeeded', summary: 'Authenticated immutable A', evidence: ['original accepted evidence'], checks: [], artifact: { kind: 'sha', value: 'a'.repeat(40), resource: '/project/fox' } };
    const mixed: TaskResult = { ...accepted, summary: 'Untrusted restored B', artifact: { kind: 'sha', value: 'b'.repeat(40), resource: '/project/fox' } };
    try {
      await h.execute({ type: 'attempt.report', input: { teamId: h.teamId, attemptId: h.attemptId, result: { outcome: 'succeeded', summary: 'Public warm-up completed', evidence: [], checks: [] } } }, h.worker);
      h.composition.state.queuedMessages.set(h.threadId, []);
      await h.runtime.tick();
      await h.execute({ type: 'plan.apply', input: { teamId: h.teamId, expectedPlanVersion: h.version(), requestKey: 'payload-plan', add: [{ key: 'payload', kind: 'implementation', name: 'Payload producer', description: 'Accepted report must survive partial projection recovery', acceptance: ['Only accepted A is authoritative'], memberId: h.memberId, priority: 2, dependencies: [], writeResource: '/project/fox', inputArtifacts: [] }], update: [] } });
      await h.runtime.tick();
      const task = h.repository.read().tasks.find(item => item.name === 'Payload producer');
      const attemptId = task?.currentAttemptId;
      if (!task || !attemptId) throw new Error('Public payload assignment did not dispatch');
      const attempt = h.repository.read().attempts.find(item => item.id === attemptId)!;
      const thread = h.composition.state.threads.get(h.threadId);
      if (!thread) throw new Error('Native source thread disappeared');
      h.composition.state.events.set(h.threadId, [
        threadEventRow(h.threadId, 10, 'client/turn/requested', { kind: 'thread' }, { requestId: 'payload-request', input: [{ type: 'text', text: attempt.snapshot.text }] }),
        threadEventRow(h.threadId, 11, 'turn/input/accepted', { kind: 'turn', turnId: 'payload-turn' }, { clientRequestId: 'payload-request', providerThreadId: 'payload-provider' }),
        threadEventRow(h.threadId, 12, 'turn/started', { kind: 'turn', turnId: 'payload-turn' }, { providerThreadId: 'payload-provider' }),
      ]);
      await h.fake.harness.behavior.emitThreadEvent('thread.active', { thread });
      await vi.waitFor(() => expect(h.repository.read().attempts.find(item => item.id === attemptId)?.requestId).toBe('payload-request'));
      await h.execute({ type: 'attempt.report', input: { teamId: h.teamId, attemptId, result: accepted } }, h.worker);
      const reportNotifications = h.repository.read().outbox.filter(item => item.kind === 'notification' && item.attemptId === attemptId);
      expect(reportNotifications).toHaveLength(1);
      if (scenario === 'cancelled') await h.execute({ type: 'task.cancel', input: { teamId: h.teamId, taskId: task.id, expectedPlanVersion: h.version(), requestKey: 'cancel-before-payload-loss' } });
      if (scenario === 'retry') await h.execute({ type: 'task.retry', input: { teamId: h.teamId, taskId: task.id, expectedPlanVersion: h.version(), requestKey: 'retry-before-payload-loss', reason: 'Operator manual intent must survive missing projections' } });
      // Negative-only partial restore of the attempt's earlier in-flight projection; preserve actual acceptance audit/ledger.
      h.repository.transaction(state => {
        const restored = state.attempts.find(item => item.id === attemptId)!;
        restored.result = null;
        restored.status = 'running';
        const restoredTask = state.tasks.find(item => item.id === task.id)!;
        restoredTask.result = scenario === 'mixed' ? mixed : null;
        if (scenario === 'missing') restoredTask.status = 'running';
      });
      h.composition.state.events.set(h.threadId, [...(h.composition.state.events.get(h.threadId) ?? []), threadEventRow(h.threadId, 13, 'turn/completed', { kind: 'turn', turnId: 'payload-turn' }, { status: 'completed', providerThreadId: 'payload-provider' })]);
      await h.fake.harness.behavior.emitThreadEvent('thread.idle', { thread, lastAssistantText: null });
      await vi.waitFor(() => expect(h.repository.read().attempts.find(item => item.id === attemptId)?.turnEnded).toBe(true));
      const held = h.repository.read();
      expect(held.attempts.find(item => item.id === attemptId)?.result).not.toEqual(mixed);
      if (scenario === 'mixed') {
        expect(held.attempts.find(item => item.id === attemptId)?.error).toBe('accepted_report_integrity');
        expect(held.tasks.find(item => item.id === task.id)?.waitReason?.code).toBe('delivery_unknown');
      } else {
        expect(held.attempts.find(item => item.id === attemptId)?.result).toEqual(accepted);
        if (scenario === 'missing') expect(held.tasks.find(item => item.id === task.id)).toMatchObject({ status: 'succeeded', result: accepted });
        if (scenario === 'cancelled') expect(held.tasks.find(item => item.id === task.id)).toMatchObject({ status: 'cancelled', result: null, waitReason: { code: 'stopped' } });
      }
      if (scenario === 'retry') {
        await vi.waitFor(() => expect(h.repository.read().tasks.find(item => item.id === task.id)?.currentAttemptId).not.toBe(attemptId));
        const nextId = h.repository.read().tasks.find(item => item.id === task.id)?.currentAttemptId;
        expect(h.repository.read().attempts.find(item => item.id === nextId)).toMatchObject({ origin: 'manual', result: null, turnEnded: false });
        expect(h.repository.read().attempts.filter(item => item.taskId === task.id)).toHaveLength(2);
      }
      expect(held.locks.some(item => item.attemptId === attemptId)).toBe(false);
      // Quiesce unrelated captain-notification transport before asserting replay has zero mutations.
      await h.runtime.tick();
      h.runtime.dispose();
      const replayState = h.repository.read();
      await expect(h.execute({ type: 'attempt.report', input: { teamId: h.teamId, attemptId, result: mixed } }, h.worker)).rejects.toMatchObject({ code: 'conflict' });
      expect(await h.execute({ type: 'attempt.report', input: { teamId: h.teamId, attemptId, result: accepted } }, h.worker)).toMatchObject({ idempotent: true });
      expect(h.repository.read()).toEqual(replayState);
    } finally { await h.dispose(); }
  });

  it.each(['missing grant', 'foreign owner', 'stale target', 'foreign target', 'wrong inherited input', 'foreign granted snapshot', 'missing predecessor'])(
    'rejects recovery retry and pending dispatch under %s (negative-only mutation after real grant/report/release)', async condition => {
      const { h, taskId, artifact, report, idle } = await gatedTaskHarness('implementation');
      try {
        await report(taskId, { outcome: 'succeeded', summary: 'Missing artifact requires an owner decision', evidence: [], checks: [] });
        await idle(taskId);
        const decision = h.repository.read().decisions.find(item => item.status === 'open');
        if (!decision) throw new Error('Public decision was not created');
        await h.execute({ type: 'decision.answer', input: { teamId: h.teamId, decisionId: decision.id, requestKey: 'grant-before-negative', answer: 'Please produce the missing source' } });
        await h.runtime.tick();
        const repair = h.repository.read().tasks.find(item => item.kind === 'repair');
        if (!repair?.currentAttemptId) throw new Error('Current owner grant did not dispatch the public repair');
        await report(repair.id, { outcome: 'failed', summary: 'A valid reported repair failure can be retried only under its current grant', evidence: [], checks: [] });
        await idle(repair.id);
        h.repository.transaction(state => {
          const current = state.decisions.find(item => item.id === decision.id)!;
          const target = current.continuationTarget;
          if (!target || target.kind !== 'review_gate') throw new Error('Typed public grant has no target');
          switch (condition) {
            case 'missing grant': state.decisions = state.decisions.filter(item => item.id !== current.id); break;
            case 'foreign owner': current.answeredBy = 'foreign-owner'; break;
            case 'stale target': target.roundId = 'another-parent'; break;
            case 'foreign target': target.gateId = 'foreign-gate'; break;
            case 'wrong inherited input': state.tasks.find(item => item.id === repair.id)!.inputArtifacts = [artifact]; break;
            case 'foreign granted snapshot': state.attempts.find(item => item.id === current.continuationAttemptId)!.snapshot.continuation = { decisionId: 'foreign-grant', answer: current.answer ?? '' }; break;
            case 'missing predecessor': state.rounds = state.rounds.filter(item => item.id !== target.roundId); break;
          }
        });
        const before = h.repository.read();
        await expect(h.execute({ type: 'task.retry', input: { teamId: h.teamId, taskId: repair.id, expectedPlanVersion: h.version(), requestKey: 'invalid-recovery-retry', reason: 'Missing output is not its own authority' } })).rejects.toMatchObject({ code: 'invalid_state' });
        expect(h.repository.read()).toEqual(before);
        h.repository.transaction(state => {
          const task = state.tasks.find(item => item.id === repair.id)!;
          task.status = 'pending'; task.result = null; task.currentAttemptId = null; task.nextAttemptOrigin = 'manual';
          for (const row of state.outbox) row.status = 'delivered';
        });
        const methods = ['threads.spawn', 'threads.send', 'threads.get', 'threads.events.list', 'threads.queuedMessages.list', 'files.read'];
        const calls = methods.map(method => h.fake.harness.sdk.callsTo(method).length);
        await h.runtime.tick();
        expect(methods.map(method => h.fake.harness.sdk.callsTo(method).length)).toEqual(calls);
        expect(h.repository.read().attempts).toEqual(before.attempts);
        expect(h.repository.read().tasks.find(item => item.id === repair.id)?.currentAttemptId).toBeNull();
      } finally { await h.dispose(); }
    });

  it.each([{ answer: 'Continue', hasInput: false }, { answer: 'Please produce the missing immutable source', hasInput: true }])('lets current owner answer=$answer recover missing output and independently approve its fresh repair source', async scenario => {
    const initial: Artifact[] = scenario.hasInput ? [{ kind: 'sha', value: 'c'.repeat(40), resource: '/project/fox', path: 'src/input.ts' }] : [];
    const { h, taskId, artifact, report, idle } = await gatedTaskHarness('implementation', initial);
    try {
      await report(taskId, { outcome: 'succeeded', summary: 'Output has no immutable artifact yet', evidence: [], checks: [] });
      await idle(taskId);
      const decision = h.repository.read().decisions.find(item => item.status === 'open');
      if (!decision) throw new Error('Public missing artifact report did not request its owner decision');
      await h.execute({ type: 'decision.answer', input: { teamId: h.teamId, decisionId: decision.id, requestKey: 'continue-missing-artifact', answer: scenario.answer } });
      await h.runtime.tick();
      const repair = h.repository.read().tasks.find(item => item.kind === 'repair');
      expect(repair?.inputArtifacts).toEqual(initial);
      expect(repair?.currentAttemptId).toBeTruthy();
      if (!repair) throw new Error('Public Continue did not create its repair successor');
      expect(h.repository.read().decisions.find(item => item.id === decision.id)?.continuationAttemptId).toBe(repair.currentAttemptId);
      const fresh: Artifact = { ...artifact, value: 'b'.repeat(40) };
      await report(repair.id, { outcome: 'succeeded', summary: 'Current grant produced the missing artifact B', evidence: [], checks: [], artifact: fresh });
      await idle(repair.id);
      const gate = h.repository.read().gates[0]!;
      const review = h.repository.read().tasks.find(item => item.kind === 'review' && item.reviewRoundId === gate.currentRoundId);
      expect(review?.currentAttemptId).toBeTruthy();
      if (!review) throw new Error('The fresh repair source has no independent review');
      const beforeApproval = h.repository.readWithProofs();
      expect(dependencyBlocker(beforeApproval.state, [{ kind: 'gate', id: gate.id }], beforeApproval.proofs)).not.toBeNull();
      await report(review.id, { outcome: 'succeeded', summary: 'The exact fresh B artifact passes independent review', evidence: [], checks: [], artifact: fresh, verdict: 'approved' });
      const afterApproval = h.repository.readWithProofs();
      expect(dependencyBlocker(afterApproval.state, [{ kind: 'gate', id: gate.id }], afterApproval.proofs)).toBeNull();
    } finally { await h.dispose(); }
  });

  it.each(gatedKinds.flatMap(kind => invalidChainConditions.map(condition => ({ kind, condition }))))(
    'rejects $kind retry and persisted pending dispatch under $condition (negative restored-history fixture)', async ({ kind, condition }) => {
      const { h, taskId, artifact, report, idle } = await gatedTaskHarness(kind);
      try {
        await report(taskId, { outcome: 'failed', summary: 'Public failed history for a retry candidate', evidence: [], checks: [], ...(kind === 'review' ? { artifact } : {}) });
        await idle(taskId);
        // Negative-only restored fixture isolates logical chain validation from genuine physical settlement.
        h.repository.transaction(state => {
          const task = state.tasks.find(item => item.id === taskId)!;
          const gate = state.gates.find(item => item.id === task.gateId)!;
          const round = state.rounds.find(item => item.id === task.reviewRoundId)!;
          gate.status = 'waiting';
          switch (condition) {
            case 'approved': gate.status = 'approved'; break;
            case 'abandoned': gate.status = 'abandoned'; break;
            case 'missing gate': state.gates = []; break;
            case 'foreign gate': gate.teamId = 'foreign-team'; break;
            case 'missing round': state.rounds = state.rounds.filter(item => item.id !== round.id); break;
            case 'foreign round': round.teamId = 'foreign-team'; break;
            case 'stale round': gate.currentRoundId = 'another-current-round'; break;
            case 'completed round': round.verdict = 'approved'; break;
            case 'foreign source': round.implementationTaskId = 'foreign-source'; break;
            case 'foreign source gate': state.tasks.find(item => item.id === round.implementationTaskId)!.gateId = 'foreign-gate'; break;
            case 'wrong artifact': {
              const other: Artifact = { ...artifact, value: 'b'.repeat(40) };
              if (kind === 'repair') task.inputArtifacts = [other];
              else round.artifact = other;
              break;
            }
          }
        });
        const rejectedState = h.repository.read();
        const retry: Command = { type: 'task.retry', input: { teamId: h.teamId, taskId, expectedPlanVersion: h.version(), requestKey: 'invalid-chain-retry', reason: 'Permanent policy must reject before any retry mutation' } };
        await expect(h.execute(retry)).rejects.toMatchObject({ code: 'invalid_state', message: expect.stringMatching(/Review|review|producer|source|round/iu) });
        expect(h.repository.read()).toEqual(rejectedState);
        h.repository.transaction(state => {
          const task = state.tasks.find(item => item.id === taskId)!;
          task.status = 'pending'; task.result = null; task.currentAttemptId = null; task.nextAttemptOrigin = 'manual'; task.waitReason = null;
          // Isolate candidate SDK traffic from historical reconciliation/notification traffic; negative fixture only.
          for (const row of state.outbox) row.status = 'delivered';
        });
        const pending = h.repository.read();
        const methods = ['threads.spawn', 'threads.send', 'threads.get', 'threads.events.list', 'threads.queuedMessages.list', 'files.read'];
        const sdkBefore = methods.map(method => h.fake.harness.sdk.callsTo(method).length);
        await h.runtime.tick();
        expect(h.repository.read()).toEqual(pending);
        expect(methods.map(method => h.fake.harness.sdk.callsTo(method).length)).toEqual(sdkBefore);
      } finally { await h.dispose(); }
    });

  it.each<'implementation' | 'repair'>(['implementation', 'repair'])('preserves active current %s manual retry intent while physically busy, then dispatches and reports the new artifact', async kind => {
    const { h, taskId, artifact, report, idle } = await gatedTaskHarness(kind);
    try {
      await report(taskId, { outcome: 'failed', summary: 'Explicit current source failure', evidence: [], checks: [] });
      const before = h.repository.read();
      const oldId = before.tasks.find(item => item.id === taskId)?.currentAttemptId;
      const oldThreadId = before.attempts.find(item => item.id === oldId)?.threadId;
      const oldThread = oldThreadId ? h.composition.state.threads.get(oldThreadId) : undefined;
      if (!oldThread) throw new Error('Public current producer has no SDK thread');
      h.composition.state.threads.set(oldThread.id, { ...oldThread, status: 'active' });
      const retry: Command = { type: 'task.retry', input: { teamId: h.teamId, taskId, expectedPlanVersion: h.version(), requestKey: 'current-source-retry', reason: 'Retry the valid current producer without changing its gate' } };
      const accepted = await h.execute(retry);
      expect(h.repository.read().tasks.find(item => item.id === taskId)).toMatchObject({ currentAttemptId: oldId, nextAttemptOrigin: 'manual', result: null, waitReason: { code: 'member_busy' } });
      await h.runtime.tick();
      expect(h.repository.read().attempts.filter(item => item.taskId === taskId)).toHaveLength(1);
      h.composition.state.threads.set(oldThread.id, { ...oldThread, status: 'idle' });
      await idle(taskId);
      const retried = h.repository.read();
      const newId = retried.tasks.find(item => item.id === taskId)?.currentAttemptId;
      expect(newId).not.toBe(oldId);
      expect(retried.attempts.find(item => item.id === newId)).toMatchObject({ origin: 'manual', result: null });
      expect(retried.attempts.find(item => item.id === oldId)).toMatchObject({ result: { outcome: 'failed' }, turnEnded: false, executionRelease: { kind: 'reported_thread_idle' } });
      const replayState = h.repository.read();
      expect(await h.execute(retry)).toEqual(accepted);
      expect(h.repository.read()).toEqual(replayState);
      const nextArtifact: Artifact = { ...artifact, value: 'b'.repeat(40) };
      await report(taskId, { outcome: 'succeeded', summary: 'Current manual producer published B', evidence: [], checks: [], artifact: nextArtifact });
      expect(h.repository.read().rounds.find(item => item.id === h.repository.read().gates[0]?.currentRoundId)?.artifact).toEqual(nextArtifact);
      await idle(taskId);
      const review = h.repository.read().tasks.find(item => item.kind === 'review' && item.reviewRoundId === h.repository.read().gates[0]?.currentRoundId);
      expect(review?.currentAttemptId).toBeTruthy();
      expect(review?.inputArtifacts).toEqual([nextArtifact]);
    } finally { await h.dispose(); }
  });

  it.each(gatedKinds)('does not accept a new %s report into an abandoned current gate', async kind => {
    const { h, taskId, artifact, report } = await gatedTaskHarness(kind);
    try {
      // Negative-only restore of externally closed chain while this genuine SDK attempt is still running.
      h.repository.transaction(state => { state.gates[0]!.status = 'abandoned'; });
      const before = h.repository.read();
      await expect(report(taskId, { outcome: 'succeeded', summary: 'Must not reopen the abandoned gate', evidence: [], checks: [], artifact, ...(kind === 'review' ? { verdict: 'approved' } : {}) })).rejects.toMatchObject({ code: 'conflict' });
      expect(h.repository.read()).toEqual(before);
    } finally { await h.dispose(); }
  });

  it.each<'implementation' | 'review' | 'repair'>(['implementation', 'review', 'repair'])('atomically rejects retry of an abandoned %s review chain after a genuine report-idle release', async kind => {
    const { h, taskId, artifact, report, idle } = await gatedTaskHarness(kind);
    try {
      await report(taskId, { outcome: 'blocked', summary: 'Public gated blocker', evidence: [], checks: [], ...(kind === 'review' ? { artifact } : {}) });
      await h.execute({ type: 'task.cancel', input: { teamId: h.teamId, taskId, expectedPlanVersion: h.version(), requestKey: 'cancel-gated-target' } });
      await idle(taskId);
      const before = h.repository.read();
      const attemptId = before.tasks.find(item => item.id === taskId)?.currentAttemptId;
      expect(before.attempts.find(item => item.id === attemptId)).toMatchObject({ turnEnded: false, executionRelease: { kind: 'reported_thread_idle' } });
      expect(before.gates[0]?.status).toBe('abandoned');
      const sdkCalls = h.fake.harness.sdk.callsTo('threads.spawn').length + h.fake.harness.sdk.callsTo('threads.send').length;
      const retry: Command = { type: 'task.retry', input: { teamId: h.teamId, taskId, expectedPlanVersion: h.version(), requestKey: 'rejected-gate-retry', reason: 'Physical release cannot reopen the closed chain' } };
      for (let replay = 0; replay < 2; replay += 1) {
        await expect(h.execute(retry)).rejects.toMatchObject({ code: 'invalid_state', message: expect.stringMatching(/abandoned|closed/iu) });
        expect(h.repository.read()).toEqual(before);
      }
      expect(h.fake.harness.sdk.callsTo('threads.spawn').length + h.fake.harness.sdk.callsTo('threads.send').length).toBe(sdkCalls);
      expect(h.repository.read().receipts.some(item => item.key === 'rejected-gate-retry')).toBe(false);
      await expect(h.execute(retry, { ...actor, userId: 'foreign-user' })).rejects.toMatchObject({ code: 'not_found' });
      await expect(h.execute({ type: 'task.retry', input: { ...retry.input, expectedPlanVersion: h.version() - 1 } })).rejects.toMatchObject({ code: 'conflict' });
      expect(h.repository.read()).toEqual(before);
    } finally { await h.dispose(); }
  });

  it.each(['pending queue', 'busy thread', 'queue read failure', 'unreported unknown', 'forged public release'])(
    'does not invent report release or allow retry under %s', async condition => {
      const h = await cancellationHarness();
      try {
        if (condition !== 'unreported unknown') await h.execute({ type: 'attempt.report', input: { teamId: h.teamId, attemptId: h.attemptId, result: { outcome: 'blocked', summary: 'Still physically held', evidence: [], checks: [] } } }, h.worker);
        await h.execute({ type: 'task.cancel', input: { teamId: h.teamId, taskId: h.taskId, expectedPlanVersion: h.version(), requestKey: 'cancel-held' } });
        if (condition === 'busy thread') {
          h.composition.state.queuedMessages.set(h.threadId, []);
          h.composition.state.threads.set(h.threadId, makeThreadResponse({ id: h.threadId, projectId: 'project', environmentId: 'environment', status: 'active' }));
        }
        if (condition === 'queue read failure') {
          h.composition.state.queuedMessages.set(h.threadId, []);
          h.queueControl.unavailable = true;
        }
        if (condition === 'unreported unknown') h.composition.state.queuedMessages.set(h.threadId, []);
        await h.runtime.tick();
        const input = { teamId: h.teamId, taskId: h.taskId, expectedPlanVersion: h.version(), requestKey: 'retry-held', reason: 'Must not bypass genuine physical occupancy' };
        const before = h.repository.read();
        if (condition === 'forged public release') {
          const forged = { ...input, executionRelease: { kind: 'reported_thread_idle', attemptId: h.attemptId, memberId: h.memberId, threadId: h.threadId, sessionVersion: 0, cursor: 0, observedAt: NOW } };
          await expect(h.execute({ type: 'task.retry', input: forged })).rejects.toMatchObject({ code: 'validation' });
        } else await expect(h.execute({ type: 'task.retry', input })).rejects.toMatchObject({ code: 'invalid_state' });
        expect(h.repository.read()).toEqual(before);
        expect(before.attempts).toHaveLength(1);
        expect(before.attempts[0]?.turnEnded).toBe(false);
        expect(before.attempts[0]?.executionRelease).toBeUndefined();
        expect(before.tasks[0]).toMatchObject({ status: 'cancelled', currentAttemptId: h.attemptId });
        expect(before.locks).toEqual([{ resource: '/project/fox', attemptId: h.attemptId, teamId: h.teamId }]);
        expect(before.members[0]?.status).toBe('busy');
      } finally { await h.dispose(); }
    });

  it.each([
    'missing release', 'wrong release attempt', 'wrong release member', 'wrong release thread', 'wrong release session',
    'stale original binding', 'changed historical binding', 'missing historical generation', 'wrong snapshot member', 'wrong snapshot task',
    'old observation', 'stale cursor', 'missing assignment', 'duplicate assignment', 'wrong operation',
    'wrong recipient', 'wrong assignment thread', 'wrong assignment task', 'wrong receipt thread',
    'outbox lease', 'attempt lease', 'own lock', 'pending assignment', 'sending assignment',
    'unrelated pending assignment', 'unreported unknown', 'missing report', 'wrong report status',
  ])('rejects retry when the persisted reported assignment has %s (negative-only corruption)', async condition => {
    const h = await cancellationHarness();
    const result: TaskResult = { outcome: 'blocked', summary: 'Needs operator action', evidence: [], checks: [] };
    try {
      await h.execute({ type: 'attempt.report', input: { teamId: h.teamId, attemptId: h.attemptId, result } }, h.worker);
      await h.execute({ type: 'task.cancel', input: { teamId: h.teamId, taskId: h.taskId, expectedPlanVersion: h.version(), requestKey: 'cancel-corruption-target' } });
      h.composition.state.queuedMessages.set(h.threadId, []);
      await h.runtime.tick();
      expect(h.repository.read().attempts[0]?.executionRelease?.attemptId).toBe(h.attemptId);
      if (condition === 'changed historical binding') await h.execute({ type: 'member.replaceSession', input: { teamId: h.teamId, memberId: h.memberId, expectedPlanVersion: h.version(), requestKey: 'replace-before-corruption', confirmed: true } });
      // Only negative cases corrupt storage. The positive release above is produced by public runtime code.
      h.repository.transaction(state => {
        const attempt = state.attempts[0]!;
        const assignment = state.outbox.find(item => item.kind === 'assignment' && item.attemptId === attempt.id);
        const release = attempt.executionRelease;
        if (!assignment || !release) throw new Error('Public runtime did not produce its report release and assignment');
        switch (condition) {
          case 'missing release': delete attempt.executionRelease; break;
          case 'wrong release attempt': release.attemptId = 'foreign-attempt'; break;
          case 'wrong release member': release.memberId = 'foreign-member'; break;
          case 'wrong release thread': release.threadId = 'foreign-thread'; break;
          case 'wrong release session': release.sessionVersion += 1; break;
          case 'stale original binding': state.members[0]!.threadId = 'new-binding-without-history'; break;
          case 'changed historical binding': state.members[0]!.sessionHistory[0]!.threadId = 'foreign-history'; break;
          case 'missing historical generation': release.sessionVersion += 1; attempt.snapshot.member.sessionHistory.push({ threadId: 'snapshot-only-session', role: 'implementer', model: 'model', replacedAt: NOW }); break;
          case 'wrong snapshot member': attempt.snapshot.member.id = 'foreign-snapshot'; break;
          case 'wrong snapshot task': attempt.snapshot.task.id = 'foreign-task'; break;
          case 'old observation': release.observedAt = attempt.createdAt - 1; break;
          case 'stale cursor': release.cursor = attempt.cursorBefore - 1; break;
          case 'missing assignment': state.outbox = state.outbox.filter(item => item.id !== assignment.id); break;
          case 'duplicate assignment': state.outbox.push({ ...assignment, id: 'duplicate', operationKey: 'duplicate-operation' }); break;
          case 'wrong operation': assignment.operationKey = 'foreign-operation'; break;
          case 'wrong recipient': assignment.recipientId = 'foreign-recipient'; break;
          case 'wrong assignment thread': assignment.threadId = 'foreign-thread'; break;
          case 'wrong assignment task': assignment.taskId = 'foreign-task'; break;
          case 'wrong receipt thread': assignment.deliveryProof = { kind: 'thread_identity', threadId: 'foreign-thread' }; break;
          case 'outbox lease': assignment.leaseToken = 'held-outbox-lease'; break;
          case 'attempt lease': attempt.leaseToken = 'held-attempt-lease'; break;
          case 'own lock': state.locks.push({ teamId: h.teamId, attemptId: attempt.id, resource: '/project/fox' }); break;
          case 'pending assignment': assignment.status = 'pending'; break;
          case 'sending assignment': assignment.status = 'sending'; break;
          case 'unrelated pending assignment': state.outbox.push({ ...assignment, id: 'unrelated-pending', operationKey: 'unrelated', attemptId: null, taskId: h.taskId, status: 'pending' }); break;
          case 'unreported unknown': {
            const oldId = 'unreported-attempt';
            state.attempts.push({ ...attempt, id: oldId, number: 0, operationKey: 'unreported-operation', status: 'delivery_unknown', result: null, executionRelease: undefined });
            state.tasks[0]!.attemptIds.unshift(oldId);
            state.outbox.push({ ...assignment, id: 'unreported-assignment', attemptId: oldId, operationKey: 'unreported-operation' });
            break;
          }
          case 'missing report': attempt.result = null; break;
          case 'wrong report status': attempt.status = 'succeeded'; break;
        }
      });
      const before = h.repository.read();
      await expect(h.execute({ type: 'task.retry', input: { teamId: h.teamId, taskId: h.taskId, expectedPlanVersion: h.version(), requestKey: 'reject-corrupted-release', reason: 'Must not accept invalid physical settlement' } })).rejects.toMatchObject({ code: 'invalid_state' });
      expect(h.repository.read()).toEqual(before);
      expect(h.composition.state.spawned).toHaveLength(1);
    } finally { await h.dispose(); }
  });

  it.each<{ proof: 'thread_identity' | 'queue_effect'; restart: boolean; replaceSession: boolean }>([
    { proof: 'thread_identity', restart: false, replaceSession: false },
    { proof: 'queue_effect', restart: true, replaceSession: false },
    { proof: 'thread_identity', restart: true, replaceSession: true },
  ])('retries the cancelled $proof reported-idle execution exactly once (restart=$restart, replaceSession=$replaceSession)', async scenario => {
    const h = await cancellationHarness(scenario.proof === 'queue_effect' ? 'queued' : 'direct');
    const result: TaskResult = { outcome: 'blocked', summary: 'Operator must resolve this blocker', evidence: ['accepted worker report'], checks: [] };
    try {
      let taskId = h.taskId;
      if (scenario.proof === 'queue_effect') {
        await h.execute({ type: 'attempt.report', input: { teamId: h.teamId, attemptId: h.attemptId, result: { outcome: 'succeeded', summary: 'Public first assignment finished', evidence: [], checks: [] } } }, h.worker);
        h.composition.state.queuedMessages.set(h.threadId, []);
        await h.runtime.tick();
        await h.execute({ type: 'plan.apply', input: { teamId: h.teamId, expectedPlanVersion: h.version(), requestKey: 'queued-followup', add: [
          { key: 'followup', kind: 'work', name: 'Queued followup', description: 'Exercise a genuine queued receipt', acceptance: ['Retry after report release'], memberId: h.memberId, priority: 1, dependencies: [], writeResource: '/project/fox', inputArtifacts: [] },
        ], update: [] } });
        taskId = h.repository.read().tasks.find(item => item.name === 'Queued followup')!.id;
        await h.runtime.tick();
      }
      const currentTask = h.repository.read().tasks.find(item => item.id === taskId);
      const attemptId = currentTask?.currentAttemptId;
      if (!attemptId) throw new Error('Public assignment has no current attempt');
      const assignment = h.repository.read().outbox.find(item => item.attemptId === attemptId && item.kind === 'assignment');
      expect(assignment?.deliveryProof?.kind).toBe(scenario.proof);
      await h.execute({ type: 'attempt.report', input: { teamId: h.teamId, attemptId, result } }, h.worker);
      await h.execute({ type: 'task.cancel', input: { teamId: h.teamId, taskId, expectedPlanVersion: h.version(), requestKey: 'cancel-retry-target' } });
      expect(h.repository.read().tasks.find(item => item.id === taskId)).toMatchObject({ status: 'cancelled', currentAttemptId: attemptId, result });
      h.composition.state.queuedMessages.set(h.threadId, []);
      const oldThread = h.composition.state.threads.get(h.threadId);
      if (!oldThread) throw new Error('Actual spawned SDK thread disappeared');
      await h.fake.harness.behavior.emitThreadEvent('thread.idle', { thread: oldThread, lastAssistantText: null });
      await h.runtime.tick();
      const released = h.repository.read().attempts.find(item => item.id === attemptId);
      expect(released).toMatchObject({ status: 'failed', result, turnEnded: false, executionRelease: { kind: 'reported_thread_idle', attemptId, memberId: h.memberId, threadId: h.threadId } });
      expect(h.repository.read().locks).toEqual([]);
      expect(h.repository.read().members[0]?.status).toBe('ready');
      const oldAssignment = h.repository.read().outbox.find(item => item.id === assignment?.id);
      if (scenario.restart) await h.restart();
      if (scenario.replaceSession) await h.execute({ type: 'member.replaceSession', input: { teamId: h.teamId, memberId: h.memberId, expectedPlanVersion: h.version(), requestKey: 'replace-released-session', confirmed: true } });
      const retry: Command = { type: 'task.retry', input: { teamId: h.teamId, taskId, expectedPlanVersion: h.version(), requestKey: 'retry-released-report', reason: 'Blocker resolved; reuse the honest physical release' } };
      await h.execute(retry);
      expect(h.repository.read().tasks.find(item => item.id === taskId)).toMatchObject({ currentAttemptId: null, nextAttemptOrigin: 'manual', result: null });
      await h.runtime.tick();
      const dispatched = h.repository.read();
      const retriedTask = dispatched.tasks.find(item => item.id === taskId);
      const newAttemptId = retriedTask?.currentAttemptId;
      expect(newAttemptId).toBeTruthy();
      expect(newAttemptId).not.toBe(attemptId);
      const history = dispatched.attempts.filter(item => item.taskId === taskId);
      expect(history).toHaveLength(2);
      expect(history.find(item => item.id === newAttemptId)).toMatchObject({ origin: 'manual', number: (released?.number ?? 0) + 1, turnEnded: false, result: null });
      expect(history.find(item => item.id === attemptId)).toEqual(released);
      expect(dispatched.outbox.find(item => item.id === assignment?.id)).toEqual(oldAssignment);
      expect(dispatched.locks).toEqual([{ resource: '/project/fox', teamId: h.teamId, attemptId: newAttemptId }]);
      await h.execute(retry);
      await h.runtime.tick();
      expect(h.repository.read().attempts.filter(item => item.taskId === taskId)).toHaveLength(2);
      h.composition.state.events.set(h.threadId, [
        threadEventRow(h.threadId, 1, 'client/turn/requested', { kind: 'thread' }, { requestId: 'old-released-request', input: [{ type: 'text', text: released?.snapshot.text ?? '' }] }),
        threadEventRow(h.threadId, 2, 'turn/input/accepted', { kind: 'turn', turnId: 'old-released-turn' }, { clientRequestId: 'old-released-request', providerThreadId: 'old-provider' }),
        threadEventRow(h.threadId, 3, 'turn/completed', { kind: 'turn', turnId: 'old-released-turn' }, { status: 'completed', providerThreadId: 'old-provider' }),
      ]);
      await h.fake.harness.behavior.emitThreadEvent('thread.idle', { thread: oldThread, lastAssistantText: null });
      await h.runtime.tick();
      const afterReplay = h.repository.read();
      expect(afterReplay.tasks.find(item => item.id === taskId)?.currentAttemptId).toBe(newAttemptId);
      expect(afterReplay.attempts.find(item => item.id === newAttemptId)).toMatchObject({ turnEnded: false, result: null });
      expect(afterReplay.locks).toEqual(dispatched.locks);
      expect(afterReplay.members[0]?.status).toBe('busy');
    } finally { await h.dispose(); }
  });

  it.each<{ action: 'cancel' | 'retry'; outcome: 'blocked' | 'failed' }>([{ action: 'cancel', outcome: 'blocked' }, { action: 'retry', outcome: 'failed' }])('keeps the subsequent $action and accepted report through exact late end, then protects the new owner from replay', async scenario => {
    const h = await cancellationHarness();
    const result: TaskResult = { outcome: scenario.outcome, summary: 'Follow-up cannot proceed', evidence: [], checks: [] };
    try {
      await h.execute({ type: 'attempt.report', input: { teamId: h.teamId, attemptId: h.attemptId, result: { outcome: 'succeeded', summary: 'First task complete', evidence: [], checks: [] } } }, h.worker);
      h.composition.state.queuedMessages.set(h.threadId, []);
      await h.runtime.tick();
      await h.execute({ type: 'plan.apply', input: { teamId: h.teamId, expectedPlanVersion: h.version(), requestKey: 'next-plan', add: [
        { key: 'next', kind: 'work', name: 'Next work', description: 'Report then cancel before exact end', acceptance: ['Cancellation is stable'], memberId: h.memberId, priority: 2, dependencies: [], writeResource: '/project/fox', inputArtifacts: [] },
        { key: 'later', kind: 'work', name: 'Later work', description: 'Must own its separate occupancy', acceptance: ['Old end cannot release this owner'], memberId: h.memberId, priority: 1, dependencies: [], writeResource: '/project/fox', inputArtifacts: [] },
      ], update: [] } });
      await h.runtime.tick();
      const task = h.repository.read().tasks.find(item => item.name === 'Next work');
      const attemptId = task?.currentAttemptId;
      if (!task || !attemptId) throw new Error('Public next assignment was not dispatched');
      h.composition.state.events.set(h.threadId, [
        threadEventRow(h.threadId, 10, 'client/turn/requested', { kind: 'thread' }, { requestId: 'next-request', input: [{ type: 'text', text: h.repository.read().attempts.find(item => item.id === attemptId)!.snapshot.text }] }),
        threadEventRow(h.threadId, 11, 'turn/input/accepted', { kind: 'turn', turnId: 'next-turn' }, { clientRequestId: 'next-request', providerThreadId: 'provider-next' }),
        threadEventRow(h.threadId, 12, 'turn/started', { kind: 'turn', turnId: 'next-turn' }, { providerThreadId: 'provider-next' }),
      ]);
      const thread = h.composition.state.threads.get(h.threadId);
      if (!thread) throw new Error('SDK thread disappeared');
      await h.fake.harness.behavior.emitThreadEvent('thread.active', { thread });
      await vi.waitFor(() => expect(h.repository.read().attempts.find(item => item.id === attemptId)?.requestId).toBe('next-request'));
      h.composition.state.queuedMessages.set(h.threadId, [makeQueueEntry({ id: 'keep-current-held' })]);
      await h.execute({ type: 'attempt.report', input: { teamId: h.teamId, attemptId, result } }, h.worker);
      if (scenario.action === 'cancel') {
        await h.execute({ type: 'task.cancel', input: { teamId: h.teamId, taskId: task.id, expectedPlanVersion: h.version(), requestKey: 'cancel-next' } });
      } else {
        await h.execute({ type: 'task.retry', input: { teamId: h.teamId, taskId: task.id, expectedPlanVersion: h.version(), requestKey: 'retry-next', reason: 'Retry the explicit failed report before end' } });
      }
      const operatorState = scenario.action === 'cancel' ? { status: 'cancelled', result } : { status: 'blocked', result: null, nextAttemptOrigin: 'manual' };
      h.composition.state.events.set(h.threadId, [
        ...(h.composition.state.events.get(h.threadId) ?? []),
        threadEventRow(h.threadId, 13, 'turn/completed', { kind: 'turn', turnId: 'next-turn' }, { status: 'completed', providerThreadId: 'provider-next' }),
      ]);
      await h.fake.harness.behavior.emitThreadEvent('thread.idle', { thread, lastAssistantText: null });
      await vi.waitFor(() => expect(h.repository.read().attempts.find(item => item.id === attemptId)?.turnEnded).toBe(true));
      expect(h.repository.read().tasks.find(item => item.id === task.id)).toMatchObject(operatorState);
      expect(h.repository.read().attempts.find(item => item.id === attemptId)).toMatchObject({ status: 'failed', result });
      expect(h.repository.read().locks.some(item => item.attemptId === attemptId)).toBe(false);
      h.composition.state.queuedMessages.set(h.threadId, []);
      await h.runtime.tick();
      const newAttemptId = h.repository.read().tasks.find(item => item.name === (scenario.action === 'cancel' ? 'Later work' : 'Next work'))?.currentAttemptId;
      expect(newAttemptId).toBeTruthy();
      expect(newAttemptId).not.toBe(attemptId);
      await h.fake.harness.behavior.emitThreadEvent('thread.idle', { thread, lastAssistantText: null });
      await h.runtime.tick();
      expect(h.repository.read().members[0]?.status).toBe('busy');
      expect(h.repository.read().locks.some(item => item.attemptId === newAttemptId)).toBe(true);
      expect(h.repository.read().attempts.find(item => item.id === newAttemptId)?.turnEnded).toBe(false);
      if (scenario.action === 'cancel') expect(h.repository.read().tasks.find(item => item.id === task.id)).toMatchObject(operatorState);
      else expect(h.repository.read().attempts.find(item => item.id === newAttemptId)).toMatchObject({ origin: 'manual', result: null });
    } finally { await h.dispose(); }
  });

  it.each<{ outcome: 'blocked' | 'failed'; retry: boolean; restart: boolean }>([{ outcome: 'blocked', retry: false, restart: false }, { outcome: 'failed', retry: true, restart: true }])(
    'retains the $outcome report owner through cancel, restart=$restart, and current queue-free idle', async scenario => {
      const h = await cancellationHarness();
      const result: TaskResult = { outcome: scenario.outcome, summary: 'Accepted report remains immutable', evidence: ['worker evidence'], checks: [] };
      try {
        expect(h.repository.read().outbox.find(item => item.attemptId === h.attemptId)?.deliveryProof).toEqual({ kind: 'thread_identity', threadId: h.threadId });
        await h.execute({ type: 'attempt.report', input: { teamId: h.teamId, attemptId: h.attemptId, result } }, h.worker);
        if (scenario.retry) {
          await h.execute({ type: 'task.retry', input: { teamId: h.teamId, taskId: h.taskId, expectedPlanVersion: h.version(), requestKey: 'retry', reason: 'Retry the explicit failure' } });
          expect(h.repository.read().tasks[0]).toMatchObject({ currentAttemptId: h.attemptId, nextAttemptOrigin: 'manual', result: null });
        }
        const taskResultBeforeCancel = h.repository.read().tasks[0]?.result;
        const cancel: Command = { type: 'task.cancel', input: { teamId: h.teamId, taskId: h.taskId, expectedPlanVersion: h.version(), requestKey: 'cancel' } };
        await h.execute(cancel);
        expectHeld(h, result);
        const afterCancel = h.repository.read();
        await h.execute(cancel);
        expect(h.repository.read()).toEqual(afterCancel);
        expect(h.repository.read().tasks[0]?.result).toEqual(taskResultBeforeCancel);
        await expect(h.execute({ type: 'member.replaceSession', input: { teamId: h.teamId, memberId: h.memberId, expectedPlanVersion: h.version(), requestKey: 'replace-held', confirmed: true } })).rejects.toMatchObject({ code: 'invalid_state' });
        await expect(h.execute({ type: 'member.retire', input: { teamId: h.teamId, memberId: h.memberId, expectedPlanVersion: h.version(), requestKey: 'retire-held' } })).rejects.toMatchObject({ code: 'invalid_state' });
        if (scenario.restart) await h.restart();

        // Unrelated idle and the current thread with a pending queue cannot release this owner.
        const foreign = makeThreadResponse({ id: 'foreign-thread', projectId: 'project', environmentId: 'environment' });
        await h.fake.harness.behavior.emitThreadEvent('thread.idle', { thread: foreign, lastAssistantText: null });
        await h.runtime.tick();
        expectHeld(h, result);
        expect(await h.execute({ type: 'task.reconcile', input: { teamId: h.teamId, taskId: h.taskId } })).toMatchObject({ status: 'unknown' });
        expectHeld(h, result);
        await h.execute({ type: 'team.stop', input: { teamId: h.teamId, expectedPlanVersion: h.version(), requestKey: 'stop' } });
        await h.runtime.tick();
        expect(h.repository.read().teams[0]?.status).toBe('stopping');
        expectHeld(h, result);

        // This is a genuine SDK availability observation, not a seeded attempt/end/release.
        h.composition.state.queuedMessages.set(h.threadId, []);
        const currentThread = h.composition.state.threads.get(h.threadId);
        if (!currentThread) throw new Error('SDK worker thread was not spawned');
        const emitted = await h.fake.harness.behavior.emitThreadEvent('thread.idle', { thread: currentThread, lastAssistantText: null });
        expect(emitted.errors).toEqual([]);
        await h.runtime.tick();
        const released = h.repository.read();
        expect(released.tasks[0]).toMatchObject({ status: 'cancelled', currentAttemptId: h.attemptId, result: taskResultBeforeCancel });
        expect(released.tasks[0]?.nextAttemptOrigin).toBeUndefined();
        expect(released.attempts).toHaveLength(1);
        expect(released.attempts[0]).toMatchObject({ status: 'failed', turnEnded: false, result, executionRelease: { kind: 'reported_thread_idle', attemptId: h.attemptId, threadId: h.threadId } });
        expect(released.locks).toEqual([]);
        expect(released.members[0]).toMatchObject({ status: 'ready', threadId: h.threadId });
        expect(released.teams[0]?.status).toBe('stopped');
        expect(await h.execute({ type: 'task.reconcile', input: { teamId: h.teamId, taskId: h.taskId } })).toEqual({ status: 'settled' });
        expect(h.composition.state.spawned).toHaveLength(1);
      } finally { await h.dispose(); }
    });
});
