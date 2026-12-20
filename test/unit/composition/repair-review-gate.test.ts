import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakePluginHost, type FakePluginHost, type FakeSdkOverrides } from '@get-bb/plugin-sdk/testing';
import registerAgentTeams from '../../../src/server.js';
import type { PanelPageResult, PanelSnapshot, TaskPanelDetail } from '../../../src/contracts/model.js';
import { createCompositionSdk, threadEventRow } from '../../fixtures/composition-sdk.js';

type TasksPage = Extract<PanelPageResult, { resource: 'tasks' }>;
type AttemptsPage = Extract<PanelPageResult, { resource: 'attempts' }>;
type DecisionsPage = Extract<PanelPageResult, { resource: 'decisions' }>;
type GatesPage = Extract<PanelPageResult, { resource: 'gates' }>;
type RoundsPage = Extract<PanelPageResult, { resource: 'rounds' }>;
type TaskSummary = TasksPage['items'][number];
type FakeState = ReturnType<typeof createCompositionSdk>['state'];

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

async function startPluginHost(sdk: FakeSdkOverrides): Promise<FakePluginHost> {
  const dataDir = await mkdtemp(join(tmpdir(), 'bb-agent-teams-repair-review-gate-'));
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

async function teamSnapshot(host: FakePluginHost, teamId: string): Promise<PanelSnapshot> {
  return command<PanelSnapshot>(host, 'team.get', { teamId });
}

async function tasksPage(host: FakePluginHost, teamId: string): Promise<TasksPage> {
  const snapshot = await teamSnapshot(host, teamId);
  return command<TasksPage>(host, 'team.page', { teamId, version: snapshot.version, resource: 'tasks', limit: 20 });
}

async function taskDetail(host: FakePluginHost, teamId: string, taskId: string): Promise<TaskPanelDetail> {
  return command<TaskPanelDetail>(host, 'task.get', { teamId, taskId });
}

async function attemptsPage(host: FakePluginHost, teamId: string, taskId: string): Promise<AttemptsPage> {
  const snapshot = await teamSnapshot(host, teamId);
  return command<AttemptsPage>(host, 'team.page', { teamId, version: snapshot.version, resource: 'attempts', taskId, limit: 10 });
}

async function waitForTask(host: FakePluginHost, teamId: string, matches: (task: TaskSummary) => boolean): Promise<TaskSummary> {
  let found: TaskSummary | undefined;
  await vi.waitFor(async () => {
    found = (await tasksPage(host, teamId)).items.find(matches);
    expect(found).toBeDefined();
  }, { timeout: 8000, interval: 25 });
  if (!found) throw new Error('Expected root task was not created');
  return found;
}

async function waitForCurrentAttempt(host: FakePluginHost, teamId: string, taskId: string): Promise<string> {
  let attemptId: string | null = null;
  try {
    await vi.waitFor(async () => {
      attemptId = (await taskDetail(host, teamId, taskId)).task.currentAttemptId;
      expect(attemptId).toBeTruthy();
    }, { timeout: 8000, interval: 25 });
  } catch {
    const detail = await taskDetail(host, teamId, taskId);
    throw new Error('Task ' + taskId + ' has no current attempt: ' + JSON.stringify(detail.task));
  }
  if (!attemptId) throw new Error('Task has no current attempt: ' + taskId);
  return attemptId;
}

async function waitForSpawn(host: FakePluginHost, state: FakeState, index: number) {
  let spawned: FakeState['spawned'][number] | undefined;
  await vi.waitFor(() => {
    expect(host.harness.sdk.callsTo('threads.spawn').length).toBeGreaterThan(index);
    spawned = state.spawned[index];
    expect(spawned).toBeDefined();
  }, { timeout: 8000, interval: 25 });
  if (!spawned) throw new Error('Expected worker spawn was not recorded');
  return spawned;
}

async function waitForSentPrompt(state: FakeState, threadId: string, marker: string): Promise<string> {
  let prompt: string | undefined;
  await vi.waitFor(() => {
    prompt = state.sent.filter(message => message.threadId === threadId).map(message => message.text).at(-1);
    expect(prompt).toContain(marker);
  }, { timeout: 8000, interval: 25 });
  if (!prompt) throw new Error('Expected worker assignment was not sent');
  return prompt;
}

async function startTurn(host: FakePluginHost, state: FakeState, teamId: string, taskId: string, attemptId: string, threadId: string, prompt: string, label: string) {
  const priorEvents = state.events.get(threadId) ?? [];
  const firstSequence = (priorEvents.at(-1)?.seq ?? 0) + 1;
  const requestId = label + '-request';
  const turnId = label + '-turn';
  const providerThreadId = label + '-provider';
  state.events.set(threadId, [
    ...priorEvents,
    threadEventRow(threadId, firstSequence, 'client/turn/requested', { kind: 'thread' }, { requestId, input: [{ type: 'text', text: prompt }] }),
    threadEventRow(threadId, firstSequence + 1, 'turn/input/accepted', { kind: 'turn', turnId }, { providerThreadId, clientRequestId: requestId }),
    threadEventRow(threadId, firstSequence + 2, 'turn/started', { kind: 'turn', turnId }, { providerThreadId }),
  ]);
  const thread = state.threads.get(threadId);
  if (!thread) throw new Error('Worker thread does not exist: ' + threadId);
  await host.harness.behavior.emitThreadEvent('thread.active', { thread });
  await vi.waitFor(async () => {
    const attempt = (await attemptsPage(host, teamId, taskId)).items.find(item => item.id === attemptId);
    expect(attempt).toMatchObject({ id: attemptId, threadId, turnEnded: false });
    expect(['running', 'queued', 'delivery_unknown']).toContain(attempt?.status);
  }, { timeout: 8000, interval: 25 });
  return { turnId, providerThreadId };
}

async function reportAttempt(host: FakePluginHost, teamId: string, attemptId: string, threadId: string, result: unknown) {
  const response = await host.harness.behavior.callAgentTool('bb_agent_teams_worker', {
    command: 'attempt.report', input: { teamId, attemptId, result },
  }, { projectId: 'project', threadId });
  if (typeof response === 'string') throw new Error('Worker report returned an unstructured result: ' + response);
  return response;
}

async function endTurn(host: FakePluginHost, state: FakeState, threadId: string, turnId: string, providerThreadId: string, teamId: string, taskId: string, attemptId: string): Promise<void> {
  const priorEvents = state.events.get(threadId) ?? [];
  const sequence = (priorEvents.at(-1)?.seq ?? 0) + 1;
  state.events.set(threadId, [
    ...priorEvents,
    threadEventRow(threadId, sequence, 'turn/completed', { kind: 'turn', turnId }, { status: 'completed', providerThreadId }),
  ]);
  state.queuedMessages.set(threadId, []);
  const thread = state.threads.get(threadId);
  if (!thread) throw new Error('Worker thread does not exist: ' + threadId);
  const idle = await host.harness.behavior.emitThreadEvent('thread.idle', { thread, lastAssistantText: 'finished' });
  expect(idle.errors).toEqual([]);
  await vi.waitFor(async () => {
    const attempt = (await attemptsPage(host, teamId, taskId)).items.find(item => item.id === attemptId);
    expect(attempt).toMatchObject({ id: attemptId, threadId, status: 'succeeded' });
    expect(attempt?.turnEnded || attempt?.occupancyReleased).toBe(true);
  }, { timeout: 8000, interval: 25 });
}

async function createReviewTeam(host: FakePluginHost, repairRounds = 1): Promise<{ teamId: string; builderId: string; reviewerId: string; implementationId: string; consumerId: string; gateId: string }> {
  const created = await command<{ id: string; planVersion: number }>(host, 'team.create', {
    requestKey: 'repair-review-create', name: 'Repair review gate', projectId: 'project', originThreadId: 'captain-thread', environmentId: 'environment',
    limits: { parallel: 2, automaticAttempts: 2, repairRounds, timeoutMs: 120000 },
  });
  const builder = await command<{ member: { id: string }; planVersion: number }>(host, 'member.add', {
    requestKey: 'repair-review-builder', expectedPlanVersion: created.planVersion, teamId: created.id, name: 'Builder', role: 'implementer',
    instructions: 'Implement the assigned repair', provider: 'provider', model: 'builder-model', reasoning: 'medium',
    environmentId: 'environment', permissionMode: 'write',
  });
  const reviewer = await command<{ member: { id: string }; planVersion: number }>(host, 'member.add', {
    requestKey: 'repair-review-reviewer', expectedPlanVersion: builder.planVersion, teamId: created.id, name: 'Reviewer', role: 'reviewer',
    instructions: 'Review only the immutable source artifact', provider: 'provider', model: 'reviewer-model', reasoning: 'medium',
    environmentId: 'environment', permissionMode: 'read',
  });
  const planned = await command<{ taskIds: Record<string, string>; planVersion: number }>(host, 'plan.apply', {
    requestKey: 'repair-review-implementation-plan', expectedPlanVersion: reviewer.planVersion, teamId: created.id,
    add: [{ key: 'implementation', kind: 'implementation', name: 'Implementation A', description: 'Build the reviewed source',
      acceptance: ['An immutable source artifact is produced'], memberId: builder.member.id, priority: 1, dependencies: [],
      writeResource: '/project/fox', inputArtifacts: [] }],
    update: [],
    reviewChains: [{ implementationKey: 'implementation', reviewerId: reviewer.member.id, maxRepairRounds: repairRounds }],
  });
  const implementationId = planned.taskIds.implementation;
  if (!implementationId) throw new Error('The plan did not return Implementation A');
  const snapshot = await teamSnapshot(host, created.id);
  const gates = await command<GatesPage>(host, 'team.page', { teamId: created.id, version: snapshot.version, resource: 'gates', limit: 10 });
  const gate = gates.items.find(item => item.implementationTaskId === implementationId);
  if (!gate) throw new Error('The public plan producer did not create its review gate');
  const dependent = await command<{ taskIds: Record<string, string>; planVersion: number }>(host, 'plan.apply', {
    requestKey: 'repair-review-dependent-plan', expectedPlanVersion: planned.planVersion, teamId: created.id,
    add: [{ key: 'dependent', kind: 'work', name: 'Dependent consumer', description: 'Run only after the current review gate settles',
      acceptance: ['Current review gate is approved'], memberId: builder.member.id, priority: 1,
      dependencies: [{ kind: 'gate', id: gate.id }], writeResource: '/project/fox', inputArtifacts: [] }],
    update: [],
  });
  const consumerId = dependent.taskIds.dependent;
  if (!consumerId) throw new Error('The plan did not return the dependent task');
  await command(host, 'team.start', { requestKey: 'repair-review-start', expectedPlanVersion: dependent.planVersion, teamId: created.id });
  return { teamId: created.id, builderId: builder.member.id, reviewerId: reviewer.member.id, implementationId, consumerId, gateId: gate.id };
}

describe('root repair-review gate provenance', () => {
  it('unblocks dependent work on the fresh current repair review report before reviewer SDK end', async () => {
    const composition = createCompositionSdk();
    const sourceSha = 'a'.repeat(40);
    const repairSha = 'b'.repeat(40);
    const proofContent = 'pinned source contents\n';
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
    const host = await startPluginHost(sdk);
    const team = await createReviewTeam(host);
    const runtime = host.harness.behavior.runService('agent-teams-runtime');
    const artifactA = { kind: 'sha' as const, value: sourceSha, resource: '/project/fox', path: 'src/main.ts' };
    const artifactB = { kind: 'sha' as const, value: repairSha, resource: '/project/fox', path: 'src/main.ts' };
    let reviewerThreadId = '';
    let builderThreadId = '';

    try {
      const builderSpawn = await waitForSpawn(host, composition.state, 0);
      builderThreadId = builderSpawn.threadId;
      const implementationAttemptId = await waitForCurrentAttempt(host, team.teamId, team.implementationId);
      const buildTurn = await startTurn(host, composition.state, team.teamId, team.implementationId, implementationAttemptId, builderThreadId, builderSpawn.prompt, 'implementation-a');
      const implementationReport = await reportAttempt(host, team.teamId, implementationAttemptId, builderThreadId, {
        outcome: 'succeeded', summary: 'Implementation A produced its immutable source', evidence: ['source A'], checks: [], artifact: artifactA,
      });
      expect(implementationReport.isError).toBe(false);
      await endTurn(host, composition.state, builderThreadId, buildTurn.turnId, buildTurn.providerThreadId, team.teamId, team.implementationId, implementationAttemptId);

      const reviewerSpawn = await waitForSpawn(host, composition.state, 1);
      reviewerThreadId = reviewerSpawn.threadId;
      const firstReview = await waitForTask(host, team.teamId, task => task.kind === 'review' && task.memberId === team.reviewerId);
      const firstReviewAttemptId = await waitForCurrentAttempt(host, team.teamId, firstReview.id);
      const firstReviewTurn = await startTurn(host, composition.state, team.teamId, firstReview.id, firstReviewAttemptId, reviewerThreadId, reviewerSpawn.prompt, 'review-a');
      const missingVerdict = await reportAttempt(host, team.teamId, firstReviewAttemptId, reviewerThreadId, {
        outcome: 'succeeded', summary: 'Reviewed source A', evidence: ['reviewed pinned source A'], checks: [], artifact: artifactA,
      });
      expect(missingVerdict.isError).toBe(true);
      expect(JSON.stringify(missingVerdict.content)).toContain('A successful review must include a verdict');
      const changesRequested = await reportAttempt(host, team.teamId, firstReviewAttemptId, reviewerThreadId, {
        outcome: 'succeeded', summary: 'Source A needs a repair', evidence: ['reviewed pinned source A'], checks: [], artifact: artifactA,
        verdict: 'changes_requested', findings: [{ id: 'missing-case', location: 'src/main.ts:1', reason: 'One required case is missing', severity: 'medium', expectedCheck: 'Add a regression for the missing case' }],
      });
      expect(changesRequested.isError).toBe(false);
      await endTurn(host, composition.state, reviewerThreadId, firstReviewTurn.turnId, firstReviewTurn.providerThreadId, team.teamId, firstReview.id, firstReviewAttemptId);

      const repair = await waitForTask(host, team.teamId, task => task.kind === 'repair' && task.gateId === team.gateId);
      const repairAttemptId = await waitForCurrentAttempt(host, team.teamId, repair.id);
      const repairPrompt = await waitForSentPrompt(composition.state, builderThreadId, repair.id);
      const repairAttempts = await attemptsPage(host, team.teamId, repair.id);
      expect(repairAttempts.items.find(item => item.id === repairAttemptId)).toMatchObject({ origin: 'automatic', threadId: builderThreadId });
      const repairSnapshot = await teamSnapshot(host, team.teamId);
      const repairRounds = await command<RoundsPage>(host, 'team.page', { teamId: team.teamId, version: repairSnapshot.version, resource: 'rounds', limit: 20 });
      const previousRound = repairRounds.items.find(item => item.number === 1 && item.repairTaskId === repair.id);
      const repairRound = repairRounds.items.find(item => item.number === 2 && item.implementationTaskId === repair.id);
      expect(previousRound).toMatchObject({ gateId: team.gateId, implementationTaskId: team.implementationId, repairTaskId: repair.id });
      expect(repairRound).toMatchObject({ gateId: team.gateId, implementationTaskId: repair.id, repairTaskId: repair.id });

      const staleSourceReport = await reportAttempt(host, team.teamId, firstReviewAttemptId, reviewerThreadId, {
        outcome: 'succeeded', summary: 'Stale review attempts cannot approve the successor source', evidence: [], checks: [], artifact: artifactA, verdict: 'approved',
      });
      expect(staleSourceReport.isError).toBe(true);

      const repairTurn = await startTurn(host, composition.state, team.teamId, repair.id, repairAttemptId, builderThreadId, repairPrompt, 'repair-b');
      const repairReport = await reportAttempt(host, team.teamId, repairAttemptId, builderThreadId, {
        outcome: 'succeeded', summary: 'Repair B produced a new immutable source', evidence: ['source B'], checks: [], artifact: artifactB,
      });
      expect(repairReport.isError).toBe(false);
      await endTurn(host, composition.state, builderThreadId, repairTurn.turnId, repairTurn.providerThreadId, team.teamId, repair.id, repairAttemptId);

      const freshReview = await waitForTask(host, team.teamId, task => task.kind === 'review' && task.gateId === team.gateId && task.id !== firstReview.id);
      const freshReviewAttemptId = await waitForCurrentAttempt(host, team.teamId, freshReview.id);
      const freshReviewPrompt = await waitForSentPrompt(composition.state, reviewerThreadId, freshReview.id);
      const currentSnapshot = await teamSnapshot(host, team.teamId);
      const currentGates = await command<GatesPage>(host, 'team.page', { teamId: team.teamId, version: currentSnapshot.version, resource: 'gates', limit: 10 });
      const currentGate = currentGates.items.find(item => item.id === team.gateId);
      const currentRounds = await command<RoundsPage>(host, 'team.page', { teamId: team.teamId, version: currentSnapshot.version, resource: 'rounds', limit: 20 });
      const currentRound = currentRounds.items.find(item => item.id === currentGate?.currentRoundId);
      expect(currentRound).toMatchObject({ implementationTaskId: repair.id, repairTaskId: repair.id, hasArtifact: true });
      expect(fileReads).toEqual(expect.arrayContaining([expect.objectContaining({ ref: sourceSha }), expect.objectContaining({ ref: repairSha })]));

      const freshReviewTurn = await startTurn(host, composition.state, team.teamId, freshReview.id, freshReviewAttemptId, reviewerThreadId, freshReviewPrompt, 'review-repair-b');
      const staleArtifactReport = await reportAttempt(host, team.teamId, freshReviewAttemptId, reviewerThreadId, {
        outcome: 'succeeded', summary: 'A review of stale source A cannot approve repair B', evidence: [], checks: [], artifact: artifactA, verdict: 'approved',
      });
      expect(staleArtifactReport.isError).toBe(true);
      const approvedRepairReview = await reportAttempt(host, team.teamId, freshReviewAttemptId, reviewerThreadId, {
        outcome: 'succeeded', summary: 'Repair B is approved', evidence: ['reviewed pinned source B'], checks: [], artifact: artifactB, verdict: 'approved',
      });
      expect(approvedRepairReview.isError).toBe(false);

      await vi.waitFor(async () => expect((await taskDetail(host, team.teamId, team.consumerId)).task.currentAttemptId).toBeTruthy(), { timeout: 4000, interval: 25 });
      const pendingConsumer = await taskDetail(host, team.teamId, team.consumerId);
      const pendingReviewAttempts = await attemptsPage(host, team.teamId, freshReview.id);
      expect(pendingConsumer.task.currentAttemptId).toBeTruthy();
      expect(pendingReviewAttempts.items.find(item => item.id === freshReviewAttemptId)).toMatchObject({ status: 'succeeded', turnEnded: false });
      expect(composition.state.sent.some(message => message.threadId === builderThreadId && message.text.includes(team.consumerId))).toBe(true);

      await endTurn(host, composition.state, reviewerThreadId, freshReviewTurn.turnId, freshReviewTurn.providerThreadId, team.teamId, freshReview.id, freshReviewAttemptId);
      await vi.waitFor(async () => {
        const consumer = await taskDetail(host, team.teamId, team.consumerId);
        expect(consumer.task.currentAttemptId).toBeTruthy();
      }, { timeout: 4000, interval: 25 });
      const consumerAttemptId = (await taskDetail(host, team.teamId, team.consumerId)).task.currentAttemptId;
      expect(consumerAttemptId).toBeTruthy();
      expect(composition.state.sent.some(message => message.threadId === builderThreadId && message.text.includes(team.consumerId))).toBe(true);
    } finally {
      runtime.controller.abort();
      await runtime.done;
    }
  }, 30000);

  it('dispatches the decision-created repair source and opens its gate on the fresh approval report', async () => {
    const composition = createCompositionSdk();
    const sourceSha = 'c'.repeat(40);
    const repairSha = 'd'.repeat(40);
    const proofContent = 'decision repair snapshot\n';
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
    const host = await startPluginHost(sdk);
    const team = await createReviewTeam(host, 0);
    const runtime = host.harness.behavior.runService('agent-teams-runtime');
    const artifactA = { kind: 'sha' as const, value: sourceSha, resource: '/project/fox', path: 'src/main.ts' };
    const artifactB = { kind: 'sha' as const, value: repairSha, resource: '/project/fox', path: 'src/main.ts' };
    let reviewerThreadId = '';
    let builderThreadId = '';

    try {
      const builderSpawn = await waitForSpawn(host, composition.state, 0);
      builderThreadId = builderSpawn.threadId;
      const implementationAttemptId = await waitForCurrentAttempt(host, team.teamId, team.implementationId);
      const buildTurn = await startTurn(host, composition.state, team.teamId, team.implementationId, implementationAttemptId, builderThreadId, builderSpawn.prompt, 'decision-implementation-a');
      const implementationReport = await reportAttempt(host, team.teamId, implementationAttemptId, builderThreadId, {
        outcome: 'succeeded', summary: 'Implementation A produced its immutable source', evidence: ['source A'], checks: [], artifact: artifactA,
      });
      expect(implementationReport.isError).toBe(false);
      await endTurn(host, composition.state, builderThreadId, buildTurn.turnId, buildTurn.providerThreadId, team.teamId, team.implementationId, implementationAttemptId);

      const reviewerSpawn = await waitForSpawn(host, composition.state, 1);
      reviewerThreadId = reviewerSpawn.threadId;
      const firstReview = await waitForTask(host, team.teamId, task => task.kind === 'review' && task.memberId === team.reviewerId);
      const firstReviewAttemptId = await waitForCurrentAttempt(host, team.teamId, firstReview.id);
      const firstReviewTurn = await startTurn(host, composition.state, team.teamId, firstReview.id, firstReviewAttemptId, reviewerThreadId, reviewerSpawn.prompt, 'decision-review-a');
      const changesRequested = await reportAttempt(host, team.teamId, firstReviewAttemptId, reviewerThreadId, {
        outcome: 'succeeded', summary: 'Source A needs the owner-approved repair path', evidence: ['reviewed pinned source A'], checks: [], artifact: artifactA,
        verdict: 'changes_requested', findings: [{ id: 'decision-repair-case', location: 'src/main.ts:1', reason: 'One expected behavior is missing', severity: 'medium', expectedCheck: 'Add the missing behavior check' }],
      });
      expect(changesRequested.isError).toBe(false);
      await endTurn(host, composition.state, reviewerThreadId, firstReviewTurn.turnId, firstReviewTurn.providerThreadId, team.teamId, firstReview.id, firstReviewAttemptId);

      let decisionId: string | null = null;
      await vi.waitFor(async () => {
        const snapshot = await teamSnapshot(host, team.teamId);
        const decisions = await command<DecisionsPage>(host, 'team.page', { teamId: team.teamId, version: snapshot.version, resource: 'decisions', limit: 10 });
        decisionId = decisions.items.find(item => item.status === 'open')?.id ?? null;
        expect(decisionId).toBeTruthy();
      }, { timeout: 8000, interval: 25 });
      if (!decisionId) throw new Error('The public W3 producer did not open the repair decision for maxRepairRounds=0');
      const answered = await command<{ decisionId: string; answered: boolean }>(host, 'decision.answer', {
        teamId: team.teamId, decisionId, answer: 'Continue', requestKey: 'decision-repair-continue',
      });
      expect(answered).toMatchObject({ decisionId, answered: true });

      const repair = await waitForTask(host, team.teamId, task => task.kind === 'repair' && task.gateId === team.gateId);
      const repairSnapshot = await teamSnapshot(host, team.teamId);
      const repairRounds = await command<RoundsPage>(host, 'team.page', { teamId: team.teamId, version: repairSnapshot.version, resource: 'rounds', limit: 20 });
      const repairRound = repairRounds.items.find(item => item.number === 2 && item.implementationTaskId === repair.id);
      expect(repairRound).toMatchObject({ gateId: team.gateId, implementationTaskId: repair.id, repairTaskId: repair.id });
      const repairAttemptId = await waitForCurrentAttempt(host, team.teamId, repair.id);
      const repairPrompt = await waitForSentPrompt(composition.state, builderThreadId, repair.id);
      const repairAttempts = await attemptsPage(host, team.teamId, repair.id);
      expect(repairAttempts.items.find(item => item.id === repairAttemptId)).toMatchObject({ origin: 'decision', threadId: builderThreadId });

      const staleSourceReport = await reportAttempt(host, team.teamId, firstReviewAttemptId, reviewerThreadId, {
        outcome: 'succeeded', summary: 'Stale review A cannot approve repair B', evidence: [], checks: [], artifact: artifactA, verdict: 'approved',
      });
      expect(staleSourceReport.isError).toBe(true);
      const repairTurn = await startTurn(host, composition.state, team.teamId, repair.id, repairAttemptId, builderThreadId, repairPrompt, 'decision-repair-b');
      const repairReport = await reportAttempt(host, team.teamId, repairAttemptId, builderThreadId, {
        outcome: 'succeeded', summary: 'Decision-linked repair B produced a new immutable source', evidence: ['source B'], checks: [], artifact: artifactB,
      });
      expect(repairReport.isError).toBe(false);
      await endTurn(host, composition.state, builderThreadId, repairTurn.turnId, repairTurn.providerThreadId, team.teamId, repair.id, repairAttemptId);

      const freshReview = await waitForTask(host, team.teamId, task => task.kind === 'review' && task.gateId === team.gateId && task.id !== firstReview.id);
      const freshReviewAttemptId = await waitForCurrentAttempt(host, team.teamId, freshReview.id);
      const freshReviewPrompt = await waitForSentPrompt(composition.state, reviewerThreadId, freshReview.id);
      const currentSnapshot = await teamSnapshot(host, team.teamId);
      const currentGates = await command<GatesPage>(host, 'team.page', { teamId: team.teamId, version: currentSnapshot.version, resource: 'gates', limit: 10 });
      const currentGate = currentGates.items.find(item => item.id === team.gateId);
      const currentRounds = await command<RoundsPage>(host, 'team.page', { teamId: team.teamId, version: currentSnapshot.version, resource: 'rounds', limit: 20 });
      const currentRound = currentRounds.items.find(item => item.id === currentGate?.currentRoundId);
      expect(currentRound).toMatchObject({ implementationTaskId: repair.id, repairTaskId: repair.id, hasArtifact: true });
      expect(fileReads).toEqual(expect.arrayContaining([expect.objectContaining({ ref: sourceSha }), expect.objectContaining({ ref: repairSha })]));

      const freshReviewTurn = await startTurn(host, composition.state, team.teamId, freshReview.id, freshReviewAttemptId, reviewerThreadId, freshReviewPrompt, 'decision-review-b');
      const staleArtifactReport = await reportAttempt(host, team.teamId, freshReviewAttemptId, reviewerThreadId, {
        outcome: 'succeeded', summary: 'A review of stale source A cannot approve repair B', evidence: [], checks: [], artifact: artifactA, verdict: 'approved',
      });
      expect(staleArtifactReport.isError).toBe(true);
      const approvedRepairReview = await reportAttempt(host, team.teamId, freshReviewAttemptId, reviewerThreadId, {
        outcome: 'succeeded', summary: 'Repair B is approved', evidence: ['reviewed pinned source B'], checks: [], artifact: artifactB, verdict: 'approved',
      });
      expect(approvedRepairReview.isError).toBe(false);
      await vi.waitFor(async () => expect((await taskDetail(host, team.teamId, team.consumerId)).task.currentAttemptId).toBeTruthy(), { timeout: 4000, interval: 25 });
      const pendingConsumer = await taskDetail(host, team.teamId, team.consumerId);
      const pendingReviewAttempts = await attemptsPage(host, team.teamId, freshReview.id);
      expect(pendingConsumer.task.currentAttemptId).toBeTruthy();
      expect(pendingReviewAttempts.items.find(item => item.id === freshReviewAttemptId)).toMatchObject({ status: 'succeeded', turnEnded: false });
      expect(composition.state.sent.some(message => message.threadId === builderThreadId && message.text.includes(team.consumerId))).toBe(true);
      await endTurn(host, composition.state, reviewerThreadId, freshReviewTurn.turnId, freshReviewTurn.providerThreadId, team.teamId, freshReview.id, freshReviewAttemptId);
      await vi.waitFor(async () => expect((await taskDetail(host, team.teamId, team.consumerId)).task.currentAttemptId).toBeTruthy(), { timeout: 4000, interval: 25 });
      expect(composition.state.sent.some(message => message.threadId === builderThreadId && message.text.includes(team.consumerId))).toBe(true);
    } finally {
      runtime.controller.abort();
      await runtime.done;
    }
  }, 40000);
});
