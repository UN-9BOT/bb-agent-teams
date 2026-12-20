import { vi } from 'vitest';
import type { Artifact, CommandInputs, CommandName, EventFeedPage, MemberProfile, MemberSummary, PanelClient, PanelConnectionState, PanelPageRequest, PanelPageResult, PanelSnapshot, PanelTeamSummary, TaskPanelDetail, Team } from '../../../src/contracts/index.js';
import { snapshot as makeSnapshot, team } from '../../fixtures/state.js';

type TaskDetailFixture = { description: string; acceptance: string[]; inputArtifacts: Artifact[]; writeResource: string | null };

type FakeOptions = {
  teams?: Team[];
  snapshot?: PanelSnapshot;
  snapshots?: Record<string, PanelSnapshot>;
  listFailure?: unknown;
  snapshotFailure?: unknown;
  commandFailure?: unknown;
  connectionState?: PanelConnectionState;
  page?: PanelClient['page'];
  getTask?: PanelClient['getTask'];
  profiles?: Record<string, MemberProfile>;
  taskDetails?: Record<string, TaskDetailFixture>;
  listEvents?: PanelClient['listEvents'];
};

function emptyPage(input: PanelPageRequest): PanelPageResult {
  const base = { version: input.version, total: 0, nextCursor: null };
  switch (input.resource) {
    case 'tasks': return { ...base, resource: 'tasks', items: [] };
    case 'members': return { ...base, resource: 'members', items: [] };
    case 'dependencies': return { ...base, resource: 'dependencies', items: [] };
    case 'gates': return { ...base, resource: 'gates', items: [] };
    case 'decisions': return { ...base, resource: 'decisions', items: [] };
    case 'events': return { ...base, resource: 'events', items: [] };
    case 'rounds': return { ...base, resource: 'rounds', items: [] };
    case 'outbox': return { ...base, resource: 'outbox', items: [] };
    case 'attempts': return { ...base, resource: 'attempts', items: [] };
    case 'taskDetail': return { ...base, resource: 'taskDetail', items: [] };
    case 'memberDetail': return { ...base, resource: 'memberDetail', items: [] };
    case 'attemptDetail': return { ...base, resource: 'attemptDetail', items: [] };
    case 'decisionDetail': return { ...base, resource: 'decisionDetail', items: [] };
    case 'eventDetail': return { ...base, resource: 'eventDetail', items: [] };
    case 'outboxDetail': return { ...base, resource: 'outboxDetail', items: [] };
    case 'proofDetail': return { ...base, resource: 'proofDetail', items: [] };
  }
}

function toTeamSummary(value: Team): PanelTeamSummary {
  const { planVersion: _planVersion, ...summary } = value;
  return summary;
}

export function fakePanel(options: FakeOptions = {}) {
  const teams = options.teams ?? [team(), team({ id: 'archived', name: 'Archived team', status: 'archived' })];
  let currentSnapshot = options.snapshot ?? makeSnapshot();
  let listFailure = options.listFailure;
  let snapshotFailure = options.snapshotFailure;
  let commandFailure = options.commandFailure;
  let connectionState = options.connectionState ?? 'connected';
  const subscribers = new Set<Parameters<PanelClient['subscribe']>[0]>();
  const connectionListeners = new Set<Parameters<PanelClient['subscribeConnection']>[0]>();
  const command = vi.fn(async (_type: CommandName, _input: CommandInputs[CommandName]) => {
    if (commandFailure) throw commandFailure;
    return undefined;
  }) as unknown as PanelClient['command'];
  const snapshotFor = (teamId: string) => {
    const base = options.snapshots?.[teamId] ?? currentSnapshot;
    const selectedTeam = teams.find(value => value.id === teamId);
    if (!selectedTeam) return base;
    return { ...base, team: toTeamSummary(selectedTeam), version: { ...base.version, planVersion: selectedTeam.planVersion } };
  };
  const getTask = options.getTask ?? (async input => {
    const snapshot = snapshotFor(input.teamId);
    const task = snapshot.tasks.items.find(value => value.id === input.taskId);
    if (!task) throw Object.assign(new Error('task not found'), { code: 'not_found' });
    const detail = options.taskDetails?.[input.taskId];
    const dependencies = snapshot.dependencyEdges.items.filter(edge => edge.taskId === task.id).length;
    return { task, version: snapshot.version, counts: { acceptance: detail?.acceptance.length ?? 0, dependencies, inputArtifacts: detail?.inputArtifacts.length ?? 0, attempts: task.attemptCount, waitReasonRelatedIds: 0, resultEvidence: 0, resultChecks: 0, resultFindings: 0 } } satisfies TaskPanelDetail;
  });
  const client: PanelClient = {
    list: vi.fn(async input => {
      if (listFailure) throw listFailure;
      return { items: teams.filter(value => input.archived ? value.status === 'archived' : value.status !== 'archived'), nextCursor: null };
    }),
    snapshot: vi.fn(async teamId => {
      if (snapshotFailure) throw snapshotFailure;
      return snapshotFor(teamId);
    }),
    getTask,
    page: options.page ?? (async input => {
      if (input.resource === 'taskDetail') {
        const detail = options.taskDetails?.[input.taskId];
        if (detail) {
          if (input.field === 'description') {
            const bytes = new TextEncoder().encode(detail.description).length;
            return { resource: 'taskDetail', version: input.version, items: detail.description ? [{ field: 'description', value: { text: detail.description, offsetBytes: 0, totalBytes: bytes } }] : [], total: detail.description ? 1 : 0, nextCursor: null };
          }
          if (input.field === 'acceptance') return { resource: 'taskDetail', version: input.version, items: detail.acceptance.map((value, index) => ({ field: 'acceptance' as const, index, value })), total: detail.acceptance.length, nextCursor: null };
          if (input.field === 'dependencies') {
            const dependencies = snapshotFor(input.teamId).dependencyEdges.items.filter(edge => edge.taskId === input.taskId).sort((a, b) => a.index - b.index)
              .map(edge => ({ kind: edge.kind, id: edge.dependencyId }));
            return { resource: 'taskDetail', version: input.version, items: dependencies.map((value, index) => ({ field: 'dependencies' as const, index, value })), total: dependencies.length, nextCursor: null };
          }
          if (input.field === 'inputArtifacts') return { resource: 'taskDetail', version: input.version, items: detail.inputArtifacts.map((value, index) => ({ field: 'inputArtifacts' as const, index, value })), total: detail.inputArtifacts.length, nextCursor: null };
          if (input.field === 'writeResource') return { resource: 'taskDetail', version: input.version, items: [{ field: 'writeResource', value: detail.writeResource }], total: 1, nextCursor: null };
        }
      }
      if (input.resource === 'memberDetail' && input.field === 'profile') {
        const profile = options.profiles?.[input.teamId + ':' + input.memberId] ?? options.profiles?.[input.memberId];
        if (profile) return { resource: 'memberDetail', version: input.version, items: [{ field: 'profile', value: profile }], total: 1, nextCursor: null };
      }
      return emptyPage(input);
    }),
    listEvents: options.listEvents ?? (async input => {
      const snapshot = snapshotFor(input.teamId);
      return { items: snapshot.events.items, nextCursor: null, eventCursor: snapshot.version.eventCursor } satisfies EventFeedPage;
    }),
    command,
    subscribe: vi.fn(listener => {
      subscribers.add(listener);
      return () => subscribers.delete(listener);
    }),
    subscribeConnection: vi.fn(listener => {
      connectionListeners.add(listener);
      listener(connectionState);
      return () => connectionListeners.delete(listener);
    }),
    openThread: vi.fn(),
  };
  return {
    client,
    setSnapshot(value: PanelSnapshot) {
      currentSnapshot = value;
      const index = teams.findIndex(candidate => candidate.id === value.team.id);
      if (index >= 0) teams[index] = { ...teams[index]!, planVersion: value.version.planVersion };
    },
    setListFailure(value: unknown) { listFailure = value; },
    setSnapshotFailure(value: unknown) { snapshotFailure = value; },
    setCommandFailure(value: unknown) { commandFailure = value; },
    setConnectionState(value: PanelConnectionState) {
      if (connectionState === value) return;
      connectionState = value;
      connectionListeners.forEach(listener => listener(value));
    },
    emit(teamId: string, cursor: number) { subscribers.forEach(listener => listener({ teamId, cursor })); },
  };
}
