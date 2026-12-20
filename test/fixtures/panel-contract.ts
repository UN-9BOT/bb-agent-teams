import type {
  AttemptDetailItem,
  DecisionSummary,
  DependencyEdgeSummary,
  MemberSummary,
  PanelCounts,
  PanelPageResult,
  PanelSnapshot,
  PanelVersion,
  ReviewGateSummary,
  TaskDetailItem,
  TaskPanelDetail,
  TaskSummary,
  TeamEventSummary,
} from '../../src/contracts/model.js';
import type { PanelPageRequest } from '../../src/contracts/commands.js';

export const panelVersion: PanelVersion = { planVersion: 7, eventCursor: 44 };

const team = {
  id: 'team', name: 'Fox team', projectId: 'project', originThreadId: 'captain-thread',
  createdBy: 'owner', environmentId: 'environment', status: 'active' as const,
  createdAt: 1, updatedAt: 2,
  limits: { parallel: 4, automaticAttempts: 2, repairRounds: 2, timeoutMs: 600_000 },
  notifications: { steer: false },
};

const task: TaskSummary = {
  id: 'task', kind: 'work', name: 'Implement', status: 'ready', memberId: 'fox', priority: 0,
  currentAttemptId: null, waitReasonCode: null, dependencyCount: 0, attemptCount: 0,
  gateId: null, reviewRoundId: null, resultOutcome: null, reviewVerdict: null, updatedAt: 2,
};
const member: MemberSummary = {
  id: 'fox', name: 'Фокс', role: 'implementer', status: 'ready', permissionMode: 'write',
  threadId: 'fox-thread', sessionCount: 0, model: 'gpt-6-luna', reasoning: 'medium',
};
const edge: DependencyEdgeSummary = { taskId: 'task', kind: 'task', dependencyId: 'source', index: 0 };
const gate: ReviewGateSummary = {
  id: 'gate', implementationTaskId: 'task', reviewerId: 'reviewer', status: 'waiting',
  currentRoundId: 'round', maxRepairRounds: 2, repairRoundCount: 0,
};
const decision: DecisionSummary = {
  id: 'decision', taskId: 'task', memberId: 'fox', status: 'open', questionPreview: 'Continue?',
  hasDetails: true, createdAt: 1, answeredAt: null,
};
const event: TeamEventSummary = {
  id: 'event', sequence: 44, subjectId: 'task', memberId: 'fox', type: 'task.ready',
  summaryPreview: 'Task ready', summaryTruncated: false, createdAt: 2,
};
const counts: PanelCounts = {
  members: 1, tasks: 1, dependencyEdges: 1, attempts: 0, events: 1,
  decisions: 1, gates: 1, rounds: 1, outbox: 0, messages: 0,
};

export const panelSnapshot: PanelSnapshot = {
  team, version: panelVersion, counts,
  tasks: { items: [task], total: 1, nextCursor: null },
  members: { items: [member], total: 1, nextCursor: null },
  dependencyEdges: { items: [edge], total: 1, nextCursor: null },
  gates: { items: [gate], total: 1, nextCursor: null },
  decisions: { items: [decision], total: 1, nextCursor: null },
  events: { items: [event], total: 1, nextCursor: null },
  permissions: { manage: true },
};

export const taskPanelDetail: TaskPanelDetail = {
  task, version: panelVersion,
  counts: { acceptance: 1, dependencies: 0, inputArtifacts: 0, attempts: 0, waitReasonRelatedIds: 0, resultEvidence: 0, resultChecks: 0, resultFindings: 0 },
};

export const nextTaskPage: PanelPageRequest = {
  teamId: 'team', version: panelVersion, resource: 'tasks', cursor: 'opaque-keyset', limit: 20,
};
export const attemptHistoryPage: PanelPageRequest = {
  teamId: 'team', version: panelVersion, resource: 'attempts', taskId: 'task', limit: 20,
};
export const taskAcceptancePage: PanelPageRequest = {
  teamId: 'team', version: panelVersion, resource: 'taskDetail', taskId: 'task', field: 'acceptance', limit: 20,
};
export const taskPageResult: PanelPageResult = {
  resource: 'tasks', version: panelVersion, items: [task], total: 1, nextCursor: null,
};
export const attemptDetailExample: AttemptDetailItem = {
  field: 'snapshot', value: {
    task, member, planVersion: panelVersion.planVersion,
    text: { text: 'exact assigned text', offsetBytes: 0, totalBytes: 19 },
  },
};

export const taskWriteResourcePage: PanelPageRequest = {
  teamId: 'team', version: panelVersion, resource: 'taskDetail', taskId: 'task', field: 'writeResource',
};
export const taskWriteResourceResult: PanelPageResult = {
  resource: 'taskDetail', version: panelVersion,
  items: [{ field: 'writeResource', value: '/project/fox' }], total: 1, nextCursor: null,
};
export const taskWriteResourceNullItem: TaskDetailItem = { field: 'writeResource', value: null };
