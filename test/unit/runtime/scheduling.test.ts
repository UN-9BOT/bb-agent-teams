import { describe, expect, it } from 'vitest';
import { createRuntime } from '../../../src/runtime/index.js';
import { createCollaborationService } from '../../../src/collaboration/index.js';
import { producerReviewHarness } from '../../fixtures/producer-review.js';
import { SOURCE_REPORT_A, REVIEW_ARTIFACT_A } from '../../fixtures/review-artifact.js';
import { activeReviewScenario } from '../collaboration/fakes.js';
import { artifact, emptyState, member, outbox, task, team, NOW } from '../../fixtures/state.js';
import { activeState, FakeHost, makeServices } from './fakes.js';

const approvedReviewResult = {
  outcome: 'succeeded' as const, summary: 'Approved current snapshot', evidence: [], checks: [],
  artifact: REVIEW_ARTIFACT_A, verdict: 'approved' as const,
};

function settledApprovedGateState() {
  const state = activeReviewScenario();
  state.tasks = state.tasks.filter((item) => item.id !== 'independent' && item.id !== 'consumer');
  const review = state.tasks.find((item) => item.id === 'review-1')!;
  review.status = 'succeeded'; review.result = structuredClone(approvedReviewResult);
  const attempt = state.attempts.find((item) => item.id === 'review-attempt')!;
  attempt.status = 'succeeded'; attempt.turnEnded = true; attempt.result = structuredClone(approvedReviewResult); attempt.finishedAt = NOW + 2;
  state.members.find((item) => item.id === 'reviewer')!.status = 'ready';
  state.gates[0]!.status = 'approved'; state.rounds[0]!.verdict = 'approved';
  const consumer = state.tasks.find((item) => item.id === 'gate-consumer')!;
  consumer.status = 'ready'; consumer.waitReason = null;
  return state;
}

describe('runtime scheduling constraints', () => {
  it('U02.01 dispatches independent ready work to two free members', async () => {
    const state = activeState();
    state.members = [member({ id: 'm1', threadId: null }), member({ id: 'm2', name: 'Diagnostician', threadId: null })];
    state.tasks = [task({ id: 'one', memberId: 'm1', status: 'ready', writeResource: '/repo/one' }), task({ id: 'two', memberId: 'm2', status: 'ready', writeResource: '/repo/two' })];
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    const runtime = createRuntime(services, host);

    await runtime.tick();

    expect(repository.read().attempts.map((item) => item.taskId).sort()).toEqual(['one', 'two']);
    expect(host.deliveries).toHaveLength(2);
    runtime.dispose();
  });

  it('U02.02 chooses priority then creation time under the team limit', async () => {
    const state = emptyState();
    state.teams = [team({ limits: { parallel: 1, automaticAttempts: 1, repairRounds: 2, timeoutMs: 600_000 } })];
    state.members = [member({ id: 'm1', threadId: null }), member({ id: 'm2', name: 'Diagnostician', threadId: null })];
    state.tasks = [task({ id: 'later', memberId: 'm2', priority: 1, createdAt: 20, writeResource: '/repo/b', status: 'ready' }), task({ id: 'priority', memberId: 'm1', priority: 9, createdAt: 30, writeResource: '/repo/a', status: 'ready' })];
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    const runtime = createRuntime(services, host);

    await runtime.tick();

    expect(repository.read().attempts.map((item) => item.taskId)).toEqual(['priority']);
    expect(repository.read().tasks.find((item) => item.id === 'later')?.waitReason?.code).toBe('team_limit');
    runtime.dispose();
  });

  it('U02.03 dispatches a dependency only after a successful predecessor result', async () => {
    const state = activeState();
    state.members[0].threadId = null;
    state.tasks = [
      task({ id: 'source', memberId: null, status: 'pending', writeResource: null }),
      task({ id: 'dependent', status: 'ready', dependencies: [{ kind: 'task', id: 'source' }] }),
    ];
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    const runtime = createRuntime(services, host);

    await runtime.tick();
    expect(host.deliveries).toHaveLength(0);
    expect(repository.read().tasks[1].waitReason?.relatedIds).toEqual(['source']);

    repository.transaction((current) => {
      current.tasks[0].status = 'succeeded';
      current.tasks[0].result = { outcome: 'succeeded', summary: 'Complete', evidence: [], checks: [] };
    });
    await runtime.tick();
    expect(host.deliveries).toHaveLength(1);
    expect(repository.read().attempts[0].taskId).toBe('dependent');
    runtime.dispose();
  });

  it('U02.03 blocks a task until its review gate is approved', async () => {
    const state = activeState();
    state.tasks[0] = task({ status: 'ready', dependencies: [{ kind: 'gate', id: 'review-gate' }] });
    state.gates = [{ id: 'review-gate', teamId: 'team', implementationTaskId: 'implementation', originalMemberId: 'fox', reviewerId: 'reviewer', status: 'waiting', currentRoundId: 'round', maxRepairRounds: 2 }];
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    const runtime = createRuntime(services, host);

    await runtime.tick();

    expect(host.deliveries).toHaveLength(0);
    expect(repository.read().tasks[0].waitReason?.relatedIds).toEqual(['review-gate']);
    runtime.dispose();
  });

  it('H05 opens gate dependencies on approval report while reviewer occupancy remains held', async () => {
    const h = await producerReviewHarness(SOURCE_REPORT_A, false);
    const { services, repository, host } = h;
    repository.transaction(state => { state.tasks.push(task({ id: 'gate-consumer', kind: 'work', memberId: 'diagnostician', writeResource: null, dependencies: [{ kind: 'gate', id: 'gate-1' }], status: 'blocked' })); });
    const priorDeliveries = structuredClone(host.deliveries);
    expect(priorDeliveries).toHaveLength(2);
    await h.report('review-attempt', approvedReviewResult);
    const afterReport = repository.read();
    expect(afterReport.gates[0]?.status).toBe('approved');
    expect(afterReport.rounds[0]?.verdict).toBe('approved');
    expect(afterReport.attempts.find(item => item.id === 'review-attempt')).toMatchObject({ status: 'succeeded', turnEnded: false });
    expect(afterReport.tasks.find(item => item.id === 'gate-consumer')?.status).toBe('ready');
    const runtime = createRuntime(services, host);
    await runtime.start();
    expect(host.deliveries).toHaveLength(3);
    expect(host.deliveries.slice(0, 2)).toEqual(priorDeliveries);
    expect(repository.read().tasks.find(item => item.id === 'gate-consumer')?.currentAttemptId).not.toBeNull();
    expect(repository.read().members.find(item => item.id === 'reviewer')?.status).toBe('busy');
    const review = afterReport.attempts.find(item => item.id === 'review-attempt')!;
    if (!review.threadId || !review.requestId || !review.turnId) throw new Error('Actual review native correlation is missing');
    host.emit({ type: 'ended', threadId: review.threadId, requestId: review.requestId, turnId: review.turnId, outcome: 'completed' });
    await runtime.tick();
    const saved = repository.read();
    expect(saved.attempts.find(item => item.id === 'review-attempt')).toMatchObject({ status: 'succeeded', turnEnded: true });
    expect(saved.tasks.find(item => item.id === 'gate-consumer')?.currentAttemptId).not.toBeNull();
    expect(host.deliveries).toHaveLength(3);
    expect(host.deliveries.slice(0, 2)).toEqual(priorDeliveries);
    runtime.dispose();
  });

  it('U02.03 dispatches a gate dependent from a historically approved, exactly settled review attempt', async () => {
    const h = await producerReviewHarness(SOURCE_REPORT_A, false);
    await h.report('review-attempt', approvedReviewResult);
    await h.settle('review-attempt');
    const { services, repository, host } = h;
    repository.transaction(state => { state.tasks.push(task({ id: 'gate-consumer', kind: 'work', memberId: 'diagnostician', writeResource: null, dependencies: [{ kind: 'gate', id: 'gate-1' }], status: 'ready' })); });
    const prior = structuredClone(host.deliveries);
    expect(prior).toHaveLength(2);
    const runtime = createRuntime(services, host);
    await runtime.tick();
    expect(host.deliveries).toHaveLength(3);
    expect(host.deliveries.slice(0, 2)).toEqual(prior);
    expect(host.deliveries[2]?.text).toContain('gate-consumer');
    expect(repository.read().tasks.find(item => item.id === 'gate-consumer')?.currentAttemptId).not.toBeNull();
    runtime.dispose();
  });

  it.each(['failed', 'cancelled'] as const)('U02.03 blocks dependents after a %s predecessor', async (status) => {
    const state = activeState();
    state.members[0].threadId = null;
    state.tasks = [task({ id: 'source', memberId: null, status, writeResource: null }), task({ id: 'dependent', status: 'ready', dependencies: [{ kind: 'task', id: 'source' }] })];
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    const runtime = createRuntime(services, host);

    await runtime.tick();

    expect(host.deliveries).toHaveLength(0);
    expect(repository.read().tasks[1].waitReason?.relatedIds).toContain('source');
    runtime.dispose();
  });

  it('U02.05 holds a writable task with no assigned resource', async () => {
    const state = activeState();
    state.tasks[0] = task({ status: 'ready', writeResource: null });
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    const runtime = createRuntime(services, host);

    await runtime.tick();

    expect(host.deliveries).toHaveLength(0);
    expect(repository.read().tasks[0].waitReason?.code).toBe('missing_resource');
    runtime.dispose();
  });

  it('U02.04 prevents a second assignment while the same worker thread is busy', async () => {
    const state = activeState();
    state.tasks = [task({ id: 'first', status: 'ready' }), task({ id: 'second', status: 'ready', createdAt: 20 })];
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'busy', cursor: 9 });
    const runtime = createRuntime(services, host);

    await runtime.tick();

    expect(host.deliveries).toHaveLength(0);
    expect(repository.read().tasks.every((item) => item.waitReason?.code === 'member_busy')).toBe(true);
    runtime.dispose();
  });

  it('U02.05 serializes overlapping write resources across teams', async () => {
    const state = activeState();
    state.teams.push(team({ id: 'team-two', name: 'Second', projectId: 'project-two', originThreadId: 'captain-two', environmentId: 'environment-two' }));
    state.members.push(member({ id: 'm-two', teamId: 'team-two', environmentId: 'environment-two', threadId: null }));
    state.tasks = [task({ id: 'first', status: 'ready', priority: 1, writeResource: '/repo/tree' }), task({ id: 'second', teamId: 'team-two', memberId: 'm-two', status: 'ready', priority: 2, writeResource: '/repo/tree/subdir' })];
    const { services, repository } = makeServices(state);
    const runtime = createRuntime(services, new FakeHost());

    await runtime.tick();

    expect(repository.read().attempts).toHaveLength(1);
    expect(repository.read().attempts[0].taskId).toBe('second');
    expect(repository.read().tasks.find((item) => item.id === 'first')?.waitReason?.code).toBe('resource_busy');
    runtime.dispose();
  });

  it('U02.06 does not dispatch while the team is paused', async () => {
    const state = activeState();
    state.teams[0].status = 'paused';
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    const runtime = createRuntime(services, host);

    await runtime.tick();

    expect(host.deliveries).toHaveLength(0);
    expect(repository.read().tasks[0].waitReason?.code).toBe('paused');
    runtime.dispose();
  });

  it('U02.07 includes the verified repository path and pinned revision in the review snapshot and assignment', async () => {
    const state = activeState();
    state.members[0].threadId = null;
    state.members[0].permissionMode = 'read';
    const pinnedArtifact = artifact({ resource: '/project/fox', path: 'src/index.ts' });
    state.tasks[0] = task({ kind: 'review', status: 'ready', writeResource: null, inputArtifacts: [pinnedArtifact] });
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    const runtime = createRuntime(services, host);

    await runtime.tick();

    expect(host.deliveries).toHaveLength(1);
    expect(host.deliveries[0].text).toContain('read-only');
    expect(host.deliveries[0].text).toContain(pinnedArtifact.value);
    expect(host.deliveries[0].text).toContain(pinnedArtifact.resource);
    expect(host.deliveries[0].text).toContain(pinnedArtifact.path);
    expect(repository.read().attempts[0].snapshot.task.inputArtifacts).toEqual([pinnedArtifact]);
    runtime.dispose();
  });

  it('U02.07 leaves no attempt, outbox, or delivery when the verifier rejects review input', async () => {
    const state = activeState();
    state.members[0].permissionMode = 'read';
    const pinnedArtifact = artifact({ resource: '/project/fox', path: 'src/index.ts' });
    state.tasks[0] = task({ kind: 'review', status: 'ready', writeResource: null, inputArtifacts: [pinnedArtifact] });
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.artifactVerifier = () => false;
    const runtime = createRuntime(services, host);

    await runtime.tick();

    expect(host.verifiedArtifacts).toEqual([pinnedArtifact]);
    expect(repository.read().attempts).toHaveLength(0);
    expect(repository.read().outbox).toHaveLength(0);
    expect(repository.read().tasks[0].waitReason?.code).toBe('review_input');
    expect(host.deliveries).toHaveLength(0);
    runtime.dispose();
  });

  it('U02.07 refuses reservation if review input changes after proof verification', async () => {
    const state = activeState();
    state.members[0].threadId = null;
    state.members[0].permissionMode = 'read';
    const pinnedArtifact = artifact({ resource: '/project/fox', path: 'src/index.ts' });
    state.tasks[0] = task({ kind: 'review', status: 'ready', writeResource: null, inputArtifacts: [pinnedArtifact] });
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    host.artifactVerifier = () => {
      repository.transaction((current) => { current.tasks[0].inputArtifacts[0].value = 'b'.repeat(40); });
      return true;
    };
    const runtime = createRuntime(services, host);

    await runtime.tick();

    expect(repository.read().attempts).toHaveLength(0);
    expect(repository.read().outbox).toHaveLength(0);
    expect(repository.read().tasks[0].waitReason?.code).toBe('review_input');
    expect(host.deliveries).toHaveLength(0);
    runtime.dispose();
  });

  it('U02.07 blocks a typed child-round continuation when its pinned review input cannot be reverified', async () => {
    const h = await producerReviewHarness(SOURCE_REPORT_A, false);
    const current = await h.continueReview({ ...SOURCE_REPORT_A, verdict: 'needs_decision' });
    const { services, repository, host } = h;
    const prior = repository.read();
    const deliveries = structuredClone(host.deliveries);
    expect(prior.attempts).toHaveLength(2);
    expect(deliveries).toHaveLength(2);
    let verifierCalls = 0;
    host.artifactVerifier = () => { verifierCalls += 1; return false; };
    const runtime = createRuntime(services, host);
    await runtime.tick();
    const saved = repository.read();
    expect(verifierCalls).toBeGreaterThan(0);
    expect(saved.attempts).toHaveLength(2);
    expect(saved.attempts).toEqual(prior.attempts);
    expect(saved.outbox).toEqual(prior.outbox);
    expect(saved.tasks.find(item => item.id === current.childId)?.status).toBe('blocked');
    expect(saved.tasks.find(item => item.id === current.childId)?.waitReason?.code).toBe('review_input');
    expect(saved.decisions.find(item => item.id === current.decisionId)?.continuationAttemptId ?? null).toBeNull();
    expect(host.deliveries).toEqual(deliveries);
    runtime.dispose();
  });

  it('U02.07 blocks a review without an immutable input', async () => {
    const state = activeState();
    state.members[0].permissionMode = 'read';
    state.tasks[0] = task({ kind: 'review', writeResource: null, status: 'ready', inputArtifacts: [] });
    const { services, repository } = makeServices(state);
    const host = new FakeHost();
    const runtime = createRuntime(services, host);

    await runtime.tick();

    expect(host.deliveries).toHaveLength(0);
    expect(repository.read().tasks[0].waitReason?.code).toBe('review_input');
    runtime.dispose();
  });
});
