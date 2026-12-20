import { createHash } from 'node:crypto';
import { z } from 'zod';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakePluginHost, makeThreadResponse, type FakePluginHost, type FakeSdkOverrides } from '@get-bb/plugin-sdk/testing';
import type { Actor, Artifact, PluginState, TaskResult } from '../../../src/contracts/model.js';
import registerAgentTeams from '../../../src/server.js';
import { createSqliteRepository, migrations } from '../../../src/storage/index.js';
import { emptyState, member, task, team } from '../../fixtures/state.js';
import { createCompositionSdk, threadEventRow } from '../../fixtures/composition-sdk.js';

// Validate the observed public response projection instead of asserting an unknown RPC result type.
const taskSchema = z.object({ id: z.string(), kind: z.string(), status: z.string(), gateId: z.string().nullable(), reviewRoundId: z.string().nullable(), currentAttemptId: z.string().nullable(), waitReasonCode: z.string().nullable() });
const snapshotSchema = z.object({ version: z.object({ planVersion: z.number(), eventCursor: z.number() }), team: z.object({ limits: z.object({ repairRounds: z.number() }) }) });
const tasksSchema = z.object({ resource: z.literal('tasks'), items: z.array(taskSchema) });
const attemptsSchema = z.object({ resource: z.literal('attempts'), items: z.array(z.object({ id: z.string(), origin: z.string().optional(), status: z.string(), threadId: z.string().nullable(), turnEnded: z.boolean(), occupancyReleased: z.boolean().optional() })) });
const decisionsSchema = z.object({ resource: z.literal('decisions'), items: z.array(z.object({ id: z.string(), status: z.string() })) });
const roundsSchema = z.object({ resource: z.literal('rounds'), items: z.array(z.object({ id: z.string(), implementationTaskId: z.string(), repairTaskId: z.string().nullable(), number: z.number() })) });
type TaskSummary = z.infer<typeof taskSchema>;
type FakeState = ReturnType<typeof createCompositionSdk>['state'];
type DirectMessage = { threadId: string; text: string; messageSequence: number };
type ContinuationKind = 'repair' | 'review';
type RestoredReviewState = { state: PluginState; teamId: string; implementationId: string; originReviewId: string; consumerId: string; gateId: string; decisionId: string; builderThreadId: string; reviewerThreadId: string; consumerThreadId: string };

const hosts: FakePluginHost[] = [];
const dataDirs: string[] = [];

function rpcResult(response: unknown): unknown {
  if (typeof response !== 'object' || response === null || !('ok' in response) || response.ok !== true || !('result' in response)) {
    throw new Error('Root RPC did not return a successful result: ' + JSON.stringify(response));
  }
  return response.result;
}

function command(host: FakePluginHost, type: string, input: unknown): Promise<unknown> {
  return host.harness.behavior.callRpc('command', { type, input }).then(rpcResult);
}

async function startPluginHost(sdk: FakeSdkOverrides, restoredState?: PluginState): Promise<FakePluginHost> {
  const dataDir = await mkdtemp(join(tmpdir(), 'bb-agent-teams-decision-retry-'));
  dataDirs.push(dataDir);
  const host = createFakePluginHost({ pluginId: 'bb-agent-teams', dataDir, sdk });
  hosts.push(host);
  if (restoredState) {
    const database = host.bb.storage.database();
    host.bb.storage.migrate(database, migrations);
    const repository = createSqliteRepository(database);
    const copy = structuredClone(restoredState);
    repository.transaction(state => {
      state.schemaVersion = copy.schemaVersion;
      state.sequence = copy.sequence;
      state.teams = copy.teams;
      state.members = copy.members;
      state.tasks = copy.tasks;
      state.attempts = copy.attempts;
      state.events = copy.events;
      state.outbox = copy.outbox;
      state.decisions = copy.decisions;
      state.gates = copy.gates;
      state.rounds = copy.rounds;
      state.messages = copy.messages;
      state.locks = copy.locks;
      state.receipts = copy.receipts;
      return null;
    });
  }
  await registerAgentTeams(host.bb);
  return host;
}

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.harness.lifecycle.dispose();
  for (const dataDir of dataDirs.splice(0)) await rm(dataDir, { recursive: true, force: true });
});

async function teamSnapshot(host: FakePluginHost, teamId: string) {
  return snapshotSchema.parse(await command(host, 'team.get', { teamId }));
}

async function taskDetail(host: FakePluginHost, teamId: string, taskId: string) {
  return z.object({ task: taskSchema }).parse(await command(host, 'task.get', { teamId, taskId }));
}

async function tasksPage(host: FakePluginHost, teamId: string) {
  const snapshot = await teamSnapshot(host, teamId);
  return tasksSchema.parse(await command(host, 'team.page', { teamId, version: snapshot.version, resource: 'tasks', limit: 30 }));
}

async function attemptsPage(host: FakePluginHost, teamId: string, taskId: string) {
  const snapshot = await teamSnapshot(host, teamId);
  return attemptsSchema.parse(await command(host, 'team.page', { teamId, version: snapshot.version, resource: 'attempts', taskId, limit: 10 }));
}

async function decisionsPage(host: FakePluginHost, teamId: string) {
  const snapshot = await teamSnapshot(host, teamId);
  return decisionsSchema.parse(await command(host, 'team.page', { teamId, version: snapshot.version, resource: 'decisions', limit: 10 }));
}

async function roundsPage(host: FakePluginHost, teamId: string) {
  const snapshot = await teamSnapshot(host, teamId);
  return roundsSchema.parse(await command(host, 'team.page', { teamId, version: snapshot.version, resource: 'rounds', limit: 20 }));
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
  await vi.waitFor(async () => {
    attemptId = (await taskDetail(host, teamId, taskId)).task.currentAttemptId;
    expect(attemptId).toBeTruthy();
  }, { timeout: 8000, interval: 25 });
  if (!attemptId) throw new Error('Task has no current attempt: ' + taskId);
  return attemptId;
}

async function waitForNewCurrentAttempt(host: FakePluginHost, teamId: string, taskId: string, priorAttemptId: string): Promise<string> {
  let attemptId: string | null = null;
  await vi.waitFor(async () => {
    attemptId = (await taskDetail(host, teamId, taskId)).task.currentAttemptId;
    expect(attemptId).toBeTruthy();
    expect(attemptId).not.toBe(priorAttemptId);
  }, { timeout: 8000, interval: 25 });
  if (!attemptId) throw new Error('Manual retry did not get a current attempt: ' + taskId);
  return attemptId;
}

async function waitForSentPrompt(state: FakeState, messages: DirectMessage[], threadId: string, marker: string): Promise<DirectMessage> {
  let sent: DirectMessage | undefined;
  await vi.waitFor(() => {
    const prompt = state.sent.filter(message => message.threadId === threadId).map(message => message.text).at(-1);
    sent = messages.filter(message => message.threadId === threadId).at(-1);
    expect(prompt).toContain(marker);
    expect(sent?.text).toBe(prompt);
    expect(sent?.messageSequence).toBeGreaterThan(0);
  }, { timeout: 8000, interval: 25 });
  if (!sent) throw new Error('Expected direct worker message was not sent');
  return sent;
}

async function waitForOpenDecision(host: FakePluginHost, teamId: string): Promise<string> {
  let decisionId: string | undefined;
  await vi.waitFor(async () => {
    decisionId = (await decisionsPage(host, teamId)).items.find(item => item.status === 'open')?.id;
    expect(decisionId).toBeTruthy();
  }, { timeout: 8000, interval: 25 });
  if (!decisionId) throw new Error('The public producer did not open the review decision');
  return decisionId;
}

async function startTurn(host: FakePluginHost, state: FakeState, teamId: string, taskId: string, attemptId: string, threadId: string, prompt: string, label: string, messageSequence?: number) {
  const priorEvents = state.events.get(threadId) ?? [];
  const firstSequence = messageSequence ?? (priorEvents.at(-1)?.seq ?? 0) + 1;
  if (messageSequence !== undefined && messageSequence !== (priorEvents.at(-1)?.seq ?? 0) + 1) {
    throw new Error('FakeSDK direct-send messageSequence must equal the next client/turn/requested event sequence');
  }
  const requestId = label + '-request';
  const turnId = label + '-turn';
  const providerThreadId = label + '-provider';
  const requested = threadEventRow(threadId, firstSequence, 'client/turn/requested', { kind: 'thread' }, { requestId, input: [{ type: 'text', text: prompt }] });
  state.events.set(threadId, [
    ...priorEvents,
    requested,
    threadEventRow(threadId, firstSequence + 1, 'turn/input/accepted', { kind: 'turn', turnId }, { providerThreadId, clientRequestId: requestId }),
    threadEventRow(threadId, firstSequence + 2, 'turn/started', { kind: 'turn', turnId }, { providerThreadId }),
  ]);
  const thread = state.threads.get(threadId);
  if (!thread) throw new Error('Worker thread does not exist: ' + threadId);
  const active = await host.harness.behavior.emitThreadEvent('thread.active', { thread });
  expect(active.errors).toEqual([]);
  await vi.waitFor(async () => {
    expect((await attemptsPage(host, teamId, taskId)).items.find(item => item.id === attemptId)).toMatchObject({ id: attemptId, threadId, status: 'running', turnEnded: false });
  }, { timeout: 8000, interval: 25 });
  return { requestId, turnId, providerThreadId, messageSequence: firstSequence };
}

async function reportAttempt(host: FakePluginHost, teamId: string, attemptId: string, threadId: string, result: TaskResult): Promise<unknown> {
  return host.harness.behavior.callAgentTool('bb_agent_teams_worker', {
    command: 'attempt.report', input: { teamId, attemptId, result },
  }, { projectId: 'project', threadId });
}

async function completeTurn(host: FakePluginHost, state: FakeState, threadId: string, turnId: string, providerThreadId: string, teamId: string, taskId: string, attemptId: string): Promise<void> {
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
    expect(attempt).toMatchObject({ id: attemptId, status: 'succeeded', threadId });
    expect(attempt?.turnEnded || attempt?.occupancyReleased).toBe(true);
  }, { timeout: 8000, interval: 25 });
}

async function failTurn(host: FakePluginHost, state: FakeState, threadId: string, turnId: string, providerThreadId: string, teamId: string, taskId: string, attemptId: string, lastAssistantText = 'controlled continuation failure'): Promise<void> {
  const priorEvents = state.events.get(threadId) ?? [];
  const sequence = (priorEvents.at(-1)?.seq ?? 0) + 1;
  state.events.set(threadId, [
    ...priorEvents,
    threadEventRow(threadId, sequence, 'turn/completed', { kind: 'turn', turnId }, { status: 'failed', providerThreadId }),
  ]);
  state.queuedMessages.set(threadId, []);
  const thread = state.threads.get(threadId);
  if (!thread) throw new Error('Worker thread does not exist: ' + threadId);
  const idle = await host.harness.behavior.emitThreadEvent('thread.idle', { thread, lastAssistantText });
  expect(idle.errors).toEqual([]);
  await vi.waitFor(async () => {
    expect((await attemptsPage(host, teamId, taskId)).items.find(item => item.id === attemptId)).toMatchObject({ id: attemptId, status: 'failed', threadId, turnEnded: true });
  }, { timeout: 8000, interval: 25 });
}

function createPreBoundReviewPlan(): Omit<RestoredReviewState, 'decisionId'> {
  // Planned inputs with prior bound profiles only: no attempt, result, end, acceptance or decision history.
  const state = emptyState();
  const plannedTeam = team({ createdBy: 'usr_fake_owner' });
  plannedTeam.limits.automaticAttempts = 1;
  plannedTeam.limits.repairRounds = 0;
  state.teams = [plannedTeam];
  state.members = [member(), member({ id: 'reviewer', name: 'Reviewer', role: 'reviewer', permissionMode: 'read', threadId: 'review-thread' }), member({ id: 'diagnostician', name: 'Dependent', permissionMode: 'read', threadId: 'dependent-thread' })];
  state.tasks = [task({ gateId: 'gate-1', reviewRoundId: 'round-1' }), task({ id: 'review-1', kind: 'review', memberId: 'reviewer', name: 'Independent review', writeResource: null, dependencies: [{ kind: 'task', id: 'implementation' }], gateId: 'gate-1', reviewRoundId: 'round-1', status: 'blocked', waitReason: { code: 'review_input', message: 'Waiting for immutable output', relatedIds: ['round-1'] } }), task({ id: 'gate-consumer', kind: 'work', memberId: 'diagnostician', name: 'After approval', writeResource: null, dependencies: [{ kind: 'gate', id: 'gate-1' }], status: 'blocked', waitReason: { code: 'dependency', message: 'Waiting for gate approval', relatedIds: ['gate-1'] } })];
  state.gates = [{ id: 'gate-1', teamId: 'team', implementationTaskId: 'implementation', originalMemberId: 'fox', reviewerId: 'reviewer', status: 'waiting', currentRoundId: 'round-1', maxRepairRounds: 0 }];
  state.rounds = [{ id: 'round-1', teamId: 'team', gateId: 'gate-1', number: 1, implementationTaskId: 'implementation', reviewTaskId: 'review-1', repairTaskId: null, artifact: null, verdict: null, findings: [], nextRoundId: null }];
  return { state, teamId: 'team', implementationId: 'implementation', originReviewId: 'review-1', consumerId: 'gate-consumer', gateId: 'gate-1', builderThreadId: 'fox-thread', reviewerThreadId: 'review-thread', consumerThreadId: 'dependent-thread' };
}

async function producePreBoundReviewState(host: FakePluginHost, state: FakeState, messages: DirectMessage[], plan: Omit<RestoredReviewState, 'decisionId'>, scenario: { reviewVerdict: 'changes_requested' | 'needs_decision' }, sourceArtifact: Artifact): Promise<RestoredReviewState> {
  const sourceAttemptId = await waitForCurrentAttempt(host, plan.teamId, plan.implementationId);
  const sourceMessage = await waitForSentPrompt(state, messages, plan.builderThreadId, plan.implementationId);
  const sourceTurn = await startTurn(host, state, plan.teamId, plan.implementationId, sourceAttemptId, plan.builderThreadId, sourceMessage.text, 'actual-prior-source', sourceMessage.messageSequence);
  expect(await reportAttempt(host, plan.teamId, sourceAttemptId, plan.builderThreadId, { outcome: 'succeeded', summary: 'Actual verified implementation source', evidence: ['Authenticated source before review'], checks: [], artifact: sourceArtifact })).toMatchObject({ isError: false });
  await completeTurn(host, state, plan.builderThreadId, sourceTurn.turnId, sourceTurn.providerThreadId, plan.teamId, plan.implementationId, sourceAttemptId);
  const reviewAttemptId = await waitForCurrentAttempt(host, plan.teamId, plan.originReviewId);
  const reviewMessage = await waitForSentPrompt(state, messages, plan.reviewerThreadId, plan.originReviewId);
  const reviewTurn = await startTurn(host, state, plan.teamId, plan.originReviewId, reviewAttemptId, plan.reviewerThreadId, reviewMessage.text, 'actual-prior-review', reviewMessage.messageSequence);
  const result: TaskResult = { outcome: 'succeeded', summary: 'Actual prior review requests its configured continuation', evidence: ['Reviewed exact immutable A'], checks: [], artifact: sourceArtifact, verdict: scenario.reviewVerdict, findings: [{ id: 'restored-review-finding', location: 'src/main.ts:1', reason: 'One behavior needs follow-up', severity: 'medium', expectedCheck: 'Add a focused regression check' }] };
  expect(await reportAttempt(host, plan.teamId, reviewAttemptId, plan.reviewerThreadId, result)).toMatchObject({ isError: false });
  await completeTurn(host, state, plan.reviewerThreadId, reviewTurn.turnId, reviewTurn.providerThreadId, plan.teamId, plan.originReviewId, reviewAttemptId);
  const decisionId = await waitForOpenDecision(host, plan.teamId);
  // Read only from the SAME SQLite store whose actual registered runtime and worker tools wrote the history.
  const snapshot = createSqliteRepository(host.bb.storage.database()).readWithProofs();
  expect(snapshot.proofs.get('report-acceptance', sourceAttemptId)).not.toBeNull();
  expect(snapshot.proofs.get('report-acceptance', reviewAttemptId)).not.toBeNull();
  return { ...plan, state: snapshot.state, decisionId };
}

const scenarios: { kind: ContinuationKind; reviewVerdict: 'changes_requested' | 'needs_decision'; answer: string; stop?: boolean }[] = [
  { kind: 'repair', reviewVerdict: 'changes_requested', answer: 'cOnTiNuE' },
  { kind: 'review', reviewVerdict: 'needs_decision', answer: 'Please recheck the full immutable artifact.' },
  { kind: 'repair', reviewVerdict: 'changes_requested', answer: 'continue' },
  { kind: 'review', reviewVerdict: 'needs_decision', answer: 'CONTINUE' },
  { kind: 'repair', reviewVerdict: 'changes_requested', answer: '  Continue \n' },
  { kind: 'review', reviewVerdict: 'needs_decision', answer: '  sToP tHiS rEvIeW cHaIn  ', stop: true },
];

describe('restored pre-bound-state public decision continuation', () => {
  it.each(scenarios)('$kind answer=$answer follows its immutable grant and report-based outcome (restored pre-bound state)', async scenario => {
    const composition = createCompositionSdk();
    const sourceSha = 'a'.repeat(40);
    const repairedSha = 'b'.repeat(40);
    const artifactA: Artifact = { kind: 'sha', value: sourceSha, resource: '/project/fox', path: 'src/main.ts' };
    const artifactB: Artifact = { kind: 'sha', value: repairedSha, resource: '/project/fox', path: 'src/main.ts' };
    const planned = createPreBoundReviewPlan();
    const proofContent = 'pinned decision retry source\n';
    const proofSha256 = createHash('sha256').update(proofContent).digest('hex');
    const directMessages: DirectMessage[] = [];
    const lastMessageSequence = new Map<string, number>();
    const sdk: FakeSdkOverrides = {
      ...composition.sdk,
      threads: {
        ...(composition.sdk.threads ?? {}),
        send: async ({ threadId, input }) => {
          const text = input.filter(item => item.type === 'text').map(item => item.text).join('\n');
          const priorSequence = Math.max(lastMessageSequence.get(threadId) ?? 0, composition.state.events.get(threadId)?.at(-1)?.seq ?? 0);
          const messageSequence = priorSequence + 1;
          lastMessageSequence.set(threadId, messageSequence);
          directMessages.push({ threadId, text, messageSequence });
          composition.state.sent.push({ threadId, text });
          composition.state.queuedMessages.set(threadId, []);
          return { ok: true, delivery: 'sent', messageSequence };
        },
      },
      environments: {
        ...(composition.sdk.environments ?? {}),
        get: async ({ environmentId }) => ({ id: environmentId, projectId: 'project', path: '/project/fox', additionalPaths: [], hostId: 'review-host', status: 'ready', hostLifecycle: 'active' }),
        experimental_repos: async () => ({ repos: [{ rootPath: '/project/fox' }], truncated: false }),
      },
      files: {
        read: async args => ({ path: args.path, content: proofContent, contentEncoding: 'utf8', mimeType: 'text/plain', sha256: proofSha256, sizeBytes: Buffer.byteLength(proofContent) }),
      },
    };
    for (const threadId of [planned.builderThreadId, planned.reviewerThreadId, planned.consumerThreadId]) {
      composition.state.threads.set(threadId, makeThreadResponse({ id: threadId, projectId: 'project', environmentId: 'environment' }));
    }
    const host = await startPluginHost(sdk, planned.state);
    const runtime = host.harness.behavior.runService('agent-teams-runtime');

    try {
      const prestate = await producePreBoundReviewState(host, composition.state, directMessages, planned, scenario, artifactA);
      // Native profiles predate this fixture; accepted source/review and settlement were produced here, not restored as facts.
      const initialDecision = prestate.state.decisions.find(item => item.id === prestate.decisionId);
      expect(initialDecision).toMatchObject({ id: prestate.decisionId, status: 'open', continuationTarget: { kind: 'review_gate', gateId: prestate.gateId, roundId: 'round-1' } });
      expect(initialDecision?.continuationAttemptId ?? null).toBeNull();
      const workerThreadIds = [prestate.builderThreadId, prestate.reviewerThreadId, prestate.consumerThreadId];
      const workerHistory = () => directMessages.filter(message => workerThreadIds.includes(message.threadId));
      const baselineWorkerMessages = structuredClone(workerHistory());
      expect(baselineWorkerMessages).toHaveLength(2);
      for (const [taskId, threadId] of [[prestate.implementationId, prestate.builderThreadId], [prestate.originReviewId, prestate.reviewerThreadId]]) {
        const owned = prestate.state.attempts.find(attempt => attempt.taskId === taskId);
        const outbox = prestate.state.outbox.find(row => row.kind === 'assignment' && row.attemptId === owned?.id);
        const message = baselineWorkerMessages.find(row => row.threadId === threadId);
        if (!owned || !outbox || !message) throw new Error('Actual prior source/review message is missing');
        expect(message.text).toBe(outbox.text);
        expect(message.text).toContain(owned.id);
        expect(message.text).toContain(taskId);
        expect(outbox.deliveryProof).toMatchObject({ kind: 'request_sequence', threadId, messageSequence: message.messageSequence });
        expect(message.messageSequence).toBeGreaterThan(0);
      }
      expect(prestate.state.attempts.filter(item => item.origin === 'decision')).toHaveLength(0);
      expect(prestate.state.tasks.some(item => item.kind === 'repair' && item.gateId === prestate.gateId)).toBe(false);
      expect(host.harness.sdk.callsTo('threads.spawn')).toHaveLength(0);
      expect(workerHistory()).toEqual(baselineWorkerMessages);
      expect(await waitForOpenDecision(host, prestate.teamId)).toBe(prestate.decisionId);
      await vi.waitFor(() => expect(host.harness.sdk.callsTo('threads.spawn')).toHaveLength(0), { timeout: 3000, interval: 25 });
      expect(workerHistory()).toEqual(baselineWorkerMessages);

      const operatorAnswer = scenario.answer;
      const answerInput = { teamId: prestate.teamId, decisionId: prestate.decisionId, answer: operatorAnswer, requestKey: 'decision-retry-answer-' + scenario.kind };
      const accepted = await command(host, 'decision.answer', answerInput);
      expect(accepted).toMatchObject({ decisionId: prestate.decisionId, answered: true });
      const replay = await command(host, 'decision.answer', {
        ...answerInput, requestKey: 'decision-retry-answer-replay-' + scenario.kind,
      });
      expect(replay).toMatchObject({ decisionId: prestate.decisionId, answered: true, idempotent: true });

      if (scenario.stop) {
        expect((await roundsPage(host, prestate.teamId)).items).toHaveLength(1);
        expect((await tasksPage(host, prestate.teamId)).items.filter(task => task.id !== prestate.originReviewId && task.gateId === prestate.gateId && task.kind === 'review')).toHaveLength(0);
        expect(workerHistory()).toEqual(baselineWorkerMessages);
        expect((await taskDetail(host, prestate.teamId, prestate.consumerId)).task.currentAttemptId).toBeNull();
        return;
      }

      const successor = await waitForTask(host, prestate.teamId, task => task.gateId === prestate.gateId && task.kind === scenario.kind && task.id !== prestate.originReviewId);
      const successors = (await tasksPage(host, prestate.teamId)).items.filter(task => task.gateId === prestate.gateId && task.kind === scenario.kind && task.id !== prestate.originReviewId);
      expect(successors).toHaveLength(1);
      const childRound = (await roundsPage(host, prestate.teamId)).items.find(round => round.id === successor.reviewRoundId);
      expect(childRound).toBeDefined();
      if (scenario.kind === 'repair') {
        expect(childRound).toMatchObject({ implementationTaskId: successor.id, repairTaskId: successor.id, number: 2 });
      } else {
        expect(childRound).toMatchObject({ implementationTaskId: prestate.implementationId, repairTaskId: null, number: 2 });
      }
      const firstDecisionAttemptId = await waitForCurrentAttempt(host, prestate.teamId, successor.id);
      const successorThreadId = scenario.kind === 'repair' ? prestate.builderThreadId : prestate.reviewerThreadId;
      const firstSuccessorMessage = await waitForSentPrompt(composition.state, directMessages, successorThreadId, successor.id);
      expect(firstSuccessorMessage.text).toContain(operatorAnswer);
      const firstDecisionAttempts = await attemptsPage(host, prestate.teamId, successor.id);
      expect(firstDecisionAttempts.items).toHaveLength(1);
      expect(firstDecisionAttempts.items.find(attempt => attempt.id === firstDecisionAttemptId)).toMatchObject({ origin: 'decision' });
      expect(directMessages.filter(message => message.threadId === successorThreadId && message.text.includes(successor.id))).toHaveLength(1);
      expect(workerHistory()).toHaveLength(baselineWorkerMessages.length + 1);
      expect(workerHistory().slice(0, baselineWorkerMessages.length)).toEqual(baselineWorkerMessages);
      expect(host.harness.sdk.callsTo('threads.spawn')).toHaveLength(0);

      const failedTurn = await startTurn(host, composition.state, prestate.teamId, successor.id, firstDecisionAttemptId, successorThreadId, firstSuccessorMessage.text, 'decision-retry-first-' + scenario.kind, firstSuccessorMessage.messageSequence);
      await failTurn(host, composition.state, successorThreadId, failedTurn.turnId, failedTurn.providerThreadId, prestate.teamId, successor.id, firstDecisionAttemptId, 'controlled initial decision grant failure');
      const failedGrantHistory = await attemptsPage(host, prestate.teamId, successor.id);
      expect(failedGrantHistory.items[0]).toMatchObject({ id: firstDecisionAttemptId, origin: 'decision', status: 'failed', turnEnded: true });

      // The persisted team has one automatic attempt. Let that real retry end too, so the subsequent public retry is manual.
      const automaticAttemptId = await waitForNewCurrentAttempt(host, prestate.teamId, successor.id, firstDecisionAttemptId);
      const automaticMessage = await waitForSentPrompt(composition.state, directMessages, successorThreadId, successor.id);
      expect(directMessages.filter(message => message.threadId === successorThreadId && message.text.includes(successor.id))).toHaveLength(2);
      expect(workerHistory()).toHaveLength(baselineWorkerMessages.length + 2);
      expect(workerHistory().slice(0, baselineWorkerMessages.length)).toEqual(baselineWorkerMessages);
      const automaticTurn = await startTurn(host, composition.state, prestate.teamId, successor.id, automaticAttemptId, successorThreadId, automaticMessage.text, 'decision-retry-automatic-' + scenario.kind, automaticMessage.messageSequence);
      await failTurn(host, composition.state, successorThreadId, automaticTurn.turnId, automaticTurn.providerThreadId, prestate.teamId, successor.id, automaticAttemptId, 'controlled automatic retry failure');
      const failedAutomaticHistory = await attemptsPage(host, prestate.teamId, successor.id);
      expect(failedAutomaticHistory.items).toHaveLength(2);
      expect(failedAutomaticHistory.items.find(attempt => attempt.id === firstDecisionAttemptId)).toMatchObject({ origin: 'decision', status: 'failed', turnEnded: true });
      expect(failedAutomaticHistory.items.find(attempt => attempt.id === automaticAttemptId)).toMatchObject({ origin: 'automatic', status: 'failed', turnEnded: true });
      expect((await taskDetail(host, prestate.teamId, successor.id)).task).toMatchObject({ status: 'failed', currentAttemptId: automaticAttemptId, reviewRoundId: childRound?.id, waitReasonCode: 'team_limit' });

      const retryPlan = await teamSnapshot(host, prestate.teamId);
      const retry = await command(host, 'task.retry', {
        teamId: prestate.teamId, taskId: successor.id, expectedPlanVersion: retryPlan.version.planVersion,
        reason: 'Retry the same decision successor after its failed turn ended', requestKey: 'decision-successor-manual-retry-' + scenario.kind,
      });
      expect(retry).toMatchObject({ task: { id: successor.id, nextAttemptOrigin: 'manual' } });
      const manualAttemptId = await waitForNewCurrentAttempt(host, prestate.teamId, successor.id, automaticAttemptId);
      const retryMessage = await waitForSentPrompt(composition.state, directMessages, successorThreadId, successor.id);
      expect(directMessages.filter(message => message.threadId === successorThreadId && message.text.includes(successor.id))).toHaveLength(3);
      expect(workerHistory()).toHaveLength(baselineWorkerMessages.length + 3);
      expect(workerHistory().slice(0, baselineWorkerMessages.length)).toEqual(baselineWorkerMessages);
      const attemptsAfterRetry = await attemptsPage(host, prestate.teamId, successor.id);
      expect(attemptsAfterRetry.items).toHaveLength(3);
      expect(attemptsAfterRetry.items.find(attempt => attempt.id === firstDecisionAttemptId)).toMatchObject({ origin: 'decision', status: 'failed', turnEnded: true });
      expect(attemptsAfterRetry.items.find(attempt => attempt.id === automaticAttemptId)).toMatchObject({ origin: 'automatic', status: 'failed', turnEnded: true });
      expect(attemptsAfterRetry.items.find(attempt => attempt.id === manualAttemptId)).toMatchObject({ origin: 'manual', turnEnded: false });
      expect(host.harness.sdk.callsTo('threads.spawn')).toHaveLength(0);

      const manualTurn = await startTurn(host, composition.state, prestate.teamId, successor.id, manualAttemptId, successorThreadId, retryMessage.text, 'decision-retry-manual-' + scenario.kind, retryMessage.messageSequence);
      const manualResult: TaskResult = scenario.kind === 'repair'
        ? { outcome: 'succeeded', summary: 'The same decision repair now produces source B', evidence: ['source B'], checks: [], artifact: artifactB }
        : { outcome: 'succeeded', summary: 'The same decision review now approves source A', evidence: ['reviewed source A'], checks: [], artifact: artifactA, verdict: 'approved' };
      const manualReport = await reportAttempt(host, prestate.teamId, manualAttemptId, successorThreadId, manualResult);
      expect(manualReport).toMatchObject({ isError: false });

      if (scenario.kind === 'repair') {
        await completeTurn(host, composition.state, successorThreadId, manualTurn.turnId, manualTurn.providerThreadId, prestate.teamId, successor.id, manualAttemptId);
        expect((await taskDetail(host, prestate.teamId, successor.id)).task.status).toBe('succeeded');
        expect((await attemptsPage(host, prestate.teamId, successor.id)).items).toHaveLength(3);
        const freshReview = await waitForTask(host, prestate.teamId, task => task.kind === 'review' && task.gateId === prestate.gateId && task.id !== prestate.originReviewId);
        const freshReviewAttemptId = await waitForCurrentAttempt(host, prestate.teamId, freshReview.id);
        const freshReviewMessage = await waitForSentPrompt(composition.state, directMessages, prestate.reviewerThreadId, freshReview.id);
        expect((await taskDetail(host, prestate.teamId, prestate.consumerId)).task.currentAttemptId).toBeNull();
        const freshReviewTurn = await startTurn(host, composition.state, prestate.teamId, freshReview.id, freshReviewAttemptId, prestate.reviewerThreadId, freshReviewMessage.text, 'decision-retry-fresh-review', freshReviewMessage.messageSequence);
        const approved = await reportAttempt(host, prestate.teamId, freshReviewAttemptId, prestate.reviewerThreadId, {
          outcome: 'succeeded', summary: 'Fresh review approves the retried repair source', evidence: ['reviewed current repair artifact'], checks: [], artifact: artifactB, verdict: 'approved',
        });
        expect(approved).toMatchObject({ isError: false });
        await vi.waitFor(async () => expect((await taskDetail(host, prestate.teamId, prestate.consumerId)).task.currentAttemptId).toBeTruthy(), { timeout: 8000, interval: 25 });
        await completeTurn(host, composition.state, prestate.reviewerThreadId, freshReviewTurn.turnId, freshReviewTurn.providerThreadId, prestate.teamId, freshReview.id, freshReviewAttemptId);
      } else {
        await vi.waitFor(async () => expect((await taskDetail(host, prestate.teamId, prestate.consumerId)).task.currentAttemptId).toBeTruthy(), { timeout: 8000, interval: 25 });
        await completeTurn(host, composition.state, prestate.reviewerThreadId, manualTurn.turnId, manualTurn.providerThreadId, prestate.teamId, successor.id, manualAttemptId);
        expect((await taskDetail(host, prestate.teamId, successor.id)).task.status).toBe('succeeded');
        expect((await attemptsPage(host, prestate.teamId, successor.id)).items).toHaveLength(3);
      }

      const repairs = (await tasksPage(host, prestate.teamId)).items.filter(task => task.kind === 'repair' && task.gateId === prestate.gateId);
      expect(repairs).toHaveLength(scenario.kind === 'repair' ? 1 : 0);
      expect((await teamSnapshot(host, prestate.teamId)).team.limits.repairRounds).toBe(0);
      await vi.waitFor(async () => expect((await taskDetail(host, prestate.teamId, prestate.consumerId)).task.currentAttemptId).toBeTruthy(), { timeout: 8000, interval: 25 });
      expect(directMessages.some(message => message.threadId === prestate.consumerThreadId && message.text.includes(prestate.consumerId))).toBe(true);
      expect(host.harness.sdk.callsTo('threads.spawn')).toHaveLength(0);
    } finally {
      runtime.controller.abort();
      await runtime.done;
    }
  }, 45000);
});
