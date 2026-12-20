import { REVIEW_ARTIFACT_A } from '../../fixtures/review-artifact.js';
import type { PrivateProofRow, PrivateProofTransaction } from '../../../src/contracts/private-proofs.js';
import { PrivateProofBuffer } from '../../../src/storage/private-proofs.js';
import type { PluginState, Services, Task, TaskResult } from '../../../src/contracts/index.js';
import { createCollaborationService } from '../../../src/collaboration/index.js';
import { NOW, attempt, emptyState, member, scenario, task, team } from '../../fixtures/state.js';

export function reviewScenario(): PluginState {
  const state = scenario();
  state.events = [];
  state.outbox = [];
  state.sequence = 0;
  const implementation = state.tasks.find(item => item.id === 'implementation')!;
  implementation.gateId = 'gate-1';
  implementation.reviewRoundId = 'round-1';
  const review = task({
    id: 'review-1', teamId: 'team', kind: 'review', name: 'Review implementation',
    description: 'Read only review', acceptance: ['Check implementation'], memberId: 'reviewer',
    priority: 0, dependencies: [{ kind: 'task', id: 'implementation' }], writeResource: null,
    inputArtifacts: [], status: 'blocked', currentAttemptId: null, attemptIds: [],
    waitReason: { code: 'review_input', message: 'Waiting for immutable artifact', relatedIds: ['round-1'] },
    result: null, gateId: 'gate-1', reviewRoundId: 'round-1', createdAt: NOW, updatedAt: NOW,
  });
  state.tasks.push(review);
  state.tasks.push(task({
    id: 'gate-consumer', teamId: 'team', kind: 'work', name: 'Gate consumer', description: 'Wait for review',
    acceptance: ['Gate approved'], memberId: 'diagnostician', priority: 0,
    dependencies: [{ kind: 'gate', id: 'gate-1' }], writeResource: null, inputArtifacts: [],
    status: 'blocked', currentAttemptId: null, attemptIds: [],
    waitReason: { code: 'dependency', message: 'Waiting for review gate', relatedIds: ['gate-1'] },
    result: null, gateId: null, reviewRoundId: null, createdAt: NOW, updatedAt: NOW,
  }));
  state.tasks.push(task({
    id: 'independent', teamId: 'team', kind: 'work', name: 'Independent branch', description: 'Runs separately',
    memberId: 'diagnostician', priority: 0, dependencies: [], writeResource: null, inputArtifacts: [],
    status: 'ready', currentAttemptId: null, attemptIds: [], waitReason: null, result: null, gateId: null, reviewRoundId: null,
    createdAt: NOW, updatedAt: NOW,
  }));
  state.gates = [{
    id: 'gate-1', teamId: 'team', implementationTaskId: 'implementation',
    originalMemberId: 'fox', reviewerId: 'reviewer', status: 'waiting',
    currentRoundId: 'round-1', maxRepairRounds: 2,
  }];
  state.rounds = [{
    id: 'round-1', teamId: 'team', gateId: 'gate-1', number: 1,
    implementationTaskId: 'implementation', reviewTaskId: 'review-1', repairTaskId: null,
    artifact: null, verdict: null, findings: [], nextRoundId: null,
  }];
  const currentAttempt = state.attempts.find(item => item.id === 'attempt')!;
  currentAttempt.snapshot = {
    ...currentAttempt.snapshot,
    task: structuredClone(implementation),
    member: structuredClone(state.members.find(item => item.id === 'fox')!),
  };
  return state;
}

export function activeReviewScenario(): PluginState {
  const state = reviewScenario();
  const review = state.tasks.find(item => item.id === 'review-1')!;
  const artifact = REVIEW_ARTIFACT_A;
  const reviewer = state.members.find(item => item.id === 'reviewer')!;
  reviewer.status = 'busy';
  review.status = 'running';
  review.currentAttemptId = 'review-attempt';
  review.attemptIds = ['review-attempt'];
  review.inputArtifacts = [artifact];
  review.waitReason = null;
  state.rounds[0]!.artifact = artifact;
  const initialResult: TaskResult = { outcome: 'succeeded', summary: 'Initial implementation', evidence: [], checks: [], artifact };
  const implementation = state.tasks.find(item => item.id === 'implementation')!;
  implementation.status = 'succeeded';
  implementation.currentAttemptId = null;
  implementation.result = initialResult;
  const initialAttempt = state.attempts.find(item => item.id === 'attempt')!;
  initialAttempt.status = 'succeeded';
  initialAttempt.result = initialResult;
  initialAttempt.turnEnded = true;
  initialAttempt.finishedAt = NOW + 1;
  state.members.find(item => item.id === 'fox')!.status = 'ready';
  state.locks = [];
  state.attempts.push(attempt({
    id: 'review-attempt', taskId: review.id, memberId: reviewer.id, threadId: reviewer.threadId,
    status: 'running', snapshot: { task: structuredClone(review), member: structuredClone(reviewer), text: 'review', planVersion: 1 },
  }));
  return state;
}

export function messageScenario(recipientStatus: 'ready' | 'busy' = 'ready'): PluginState {
  const state = scenario();
  state.events = [];
  state.outbox = [];
  state.sequence = 0;
  const recipient = state.members.find(item => item.id === 'diagnostician')!;
  recipient.threadId = 'diagnostician-thread';
  recipient.status = recipientStatus;
  if (recipientStatus === 'busy') {
    const busyTask = task({ id: 'diagnostician-work', memberId: recipient.id, status: 'running', currentAttemptId: 'diagnostician-attempt', attemptIds: ['diagnostician-attempt'], writeResource: '/project/diagnostician' });
    const busyAttempt = attempt({
      id: 'diagnostician-attempt', taskId: busyTask.id, memberId: recipient.id, threadId: recipient.threadId,
      snapshot: { task: structuredClone(busyTask), member: structuredClone(recipient), text: 'busy work', planVersion: 1 },
    });
    state.tasks.push(busyTask);
    state.attempts.push(busyAttempt);
    state.locks.push({ resource: '/project/diagnostician', teamId: 'team', attemptId: busyAttempt.id });
  }
  return state;
}

export function noReviewScenario(): PluginState {
  const state = emptyState();
  state.teams = [team()];
  state.members = [member({ status: 'busy' })];
  const implementation: Task = task({ status: 'running', currentAttemptId: 'attempt', attemptIds: ['attempt'] });
  state.tasks = [implementation];
  state.attempts = [attempt({ snapshot: { task: structuredClone(implementation), member: structuredClone(state.members[0]!), text: 'work', planVersion: 1 } })];
  state.locks = [{ resource: '/project/fox', teamId: 'team', attemptId: 'attempt' }];
  return state;
}

export function collaborationHarness(seed = reviewScenario()) {
  let current = structuredClone(seed);
  let proofRows: PrivateProofRow[] = [];
  let nextId = 0;
  const services: Services = {
    repository: {
      read: () => structuredClone(current),
      readWithProofs: () => ({ state: structuredClone(current), proofs: new PrivateProofBuffer(proofRows).snapshot() }),
      transaction: change => {
        const draft = structuredClone(current);
        const proofs = new PrivateProofBuffer(proofRows);
        const result = change(draft, proofs);
        current = draft;
        proofRows = proofs.rows();
        return result;
      },
      close: () => undefined,
    },
    clock: { now: () => NOW + 1 },
    ids: { next: prefix => {
      const existing = new Set([
        ...current.teams.map(item => item.id), ...current.members.map(item => item.id), ...current.tasks.map(item => item.id),
        ...current.attempts.map(item => item.id), ...current.gates.map(item => item.id), ...current.rounds.map(item => item.id),
        ...current.decisions.map(item => item.id), ...current.events.map(item => item.id), ...current.outbox.map(item => item.id),
        ...current.messages.map(item => item.id),
      ]);
      let id = '';
      do { id = prefix + '-' + (++nextId); } while (existing.has(id));
      return id;
    } },
  };
  return {
    service: createCollaborationService(services),
    state: () => structuredClone(current),
    replaceState: (next: PluginState) => { current = structuredClone(next); },
  };
}
