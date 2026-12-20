// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CommandInputs, CommandName, DecisionSummary, DependencyEdgeSummary, EventFeedPage, MemberSummary, Page, PanelClient, PanelConnectionState, PanelPageRequest, PanelPageResult, PanelSnapshot, ReviewGateSummary, TaskPanelDetail, TaskSummary, Team } from '../../../src/contracts/index.js';
import { usePanelCommands, useTeamList, useTeamSnapshot } from '../../../src/ui/state/index.js';
import { snapshot as makeSnapshot, team } from '../../fixtures/state.js';

afterEach(cleanup);

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(reason?: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

type ListRequest = { input: CommandInputs['team.list']; response: Deferred<Page<Team>> };
type SnapshotRequest = { teamId: string; response: Deferred<PanelSnapshot> };
type PanelPageRequestRecord = { input: PanelPageRequest; response: Deferred<PanelPageResult> };
type CommandCall = { type: CommandName; input: CommandInputs[CommandName] };

/** A typed, manually-driven client keeps async ordering deterministic without network access. */
class DeferredPanelClient implements PanelClient {
  readonly listRequests: ListRequest[] = [];
  readonly snapshotRequests: SnapshotRequest[] = [];
  readonly pageRequests: PanelPageRequestRecord[] = [];
  readonly commandCalls: CommandCall[] = [];
  readonly commandResponses: Promise<unknown>[] = [];
  readonly unsubscribeCalls: (() => void)[] = [];
  private readonly subscribers = new Set<Parameters<PanelClient['subscribe']>[0]>();
  private readonly connectionListeners = new Set<Parameters<PanelClient['subscribeConnection']>[0]>();
  private connectionState: PanelConnectionState = 'connected';

  list(input: CommandInputs['team.list']): Promise<Page<Team>> {
    const response = deferred<Page<Team>>();
    this.listRequests.push({ input, response });
    return response.promise;
  }

  snapshot(teamId: string): Promise<PanelSnapshot> {
    const response = deferred<PanelSnapshot>();
    this.snapshotRequests.push({ teamId, response });
    return response.promise;
  }

  getTask(_input: CommandInputs['task.get']): Promise<TaskPanelDetail> { return Promise.reject(new Error('getTask not configured')); }

  page(input: PanelPageRequest): Promise<PanelPageResult> {
    const response = deferred<PanelPageResult>();
    this.pageRequests.push({ input, response });
    return response.promise;
  }

  listEvents(_input: CommandInputs['events.list']): Promise<EventFeedPage> { return Promise.resolve({ items: [], nextCursor: null, eventCursor: 0 }); }

  subscribeConnection(listener: Parameters<PanelClient['subscribeConnection']>[0]): () => void {
    this.connectionListeners.add(listener);
    listener(this.connectionState);
    return () => this.connectionListeners.delete(listener);
  }

  setConnectionState(state: PanelConnectionState): void {
    if (state === this.connectionState) return;
    this.connectionState = state;
    for (const listener of this.connectionListeners) listener(state);
  }

  command<K extends CommandName>(type: K, input: CommandInputs[K]): Promise<unknown> {
    this.commandCalls.push({ type, input });
    return this.commandResponses.shift() ?? Promise.resolve({ id: 'created-team' });
  }

  subscribe(listener: Parameters<PanelClient['subscribe']>[0]): () => void {
    this.subscribers.add(listener);
    const unsubscribe = () => {
      this.unsubscribeCalls.push(unsubscribe);
      this.subscribers.delete(listener);
    };
    return unsubscribe;
  }

  openThread(_threadId: string): void {}

  enqueueCommand(response: Promise<unknown>): void { this.commandResponses.push(response); }

  emit(teamId: string, cursor: number): void {
    for (const listener of this.subscribers) listener({ teamId, cursor });
  }

  get subscriberCount(): number { return this.subscribers.size; }
}

function page(items: Team[]): Page<Team> { return { items, nextCursor: null }; }

function snapshotAt(teamId: string, eventCursor: number): PanelSnapshot {
  const currentTeam = team({ id: teamId });
  const { planVersion, ...teamSummary } = currentTeam;
  return { ...makeSnapshot(), team: teamSummary, version: { planVersion, eventCursor } };
}

function snapshotWithTaskCursor(teamId: string, eventCursor: number, cursor = 'tasks-cursor'): PanelSnapshot {
  const value = snapshotAt(teamId, eventCursor);
  const firstTask = value.tasks.items[0]!;
  value.tasks = { items: [firstTask], total: 3, nextCursor: cursor };
  value.counts = { ...value.counts, tasks: 3 };
  return value;
}

function snapshotWithEventCursor(teamId: string, eventCursor: number, cursor = 'event-cursor') {
  const value = snapshotAt(teamId, eventCursor);
  const first = value.events.items[0]!;
  const next = { ...first, id: 'event-next', sequence: first.sequence + 1 };
  value.events = { items: [first], total: 2, nextCursor: cursor };
  value.counts = { ...value.counts, events: 2 };
  return { value, first, next };
}

function mutation(teamId: string): CommandInputs['team.start'] {
  return { requestKey: 'request-' + teamId, expectedPlanVersion: 1, teamId };
}

describe('team list state', () => {
  it('ignores an older project response after switching projects', async () => {
    const client = new DeferredPanelClient();
    const { result, rerender } = renderHook(({ projectId }: { projectId: string }) =>
      useTeamList({ client, projectId, archived: false }), { initialProps: { projectId: 'project-a' } });
    await waitFor(() => expect(client.listRequests).toHaveLength(1));
    expect(result.current.state).toBe('loading');

    rerender({ projectId: 'project-b' });
    await waitFor(() => expect(client.listRequests).toHaveLength(2));
    expect(client.listRequests[1].input.projectId).toBe('project-b');
    await act(async () => {
      client.listRequests[1].response.resolve(page([team({ id: 'team-b', projectId: 'project-b' })]));
      await client.listRequests[1].response.promise;
    });
    await waitFor(() => expect(result.current.state).toBe('ready'));
    await act(async () => {
      client.listRequests[0].response.resolve(page([team({ id: 'stale-team', projectId: 'project-a' })]));
      await client.listRequests[0].response.promise;
    });

    expect(result.current.teams.map(value => value.id)).toEqual(['team-b']);
    expect(result.current.state).toBe('ready');
  });

  it('distinguishes an empty list from a forbidden list request', async () => {
    const client = new DeferredPanelClient();
    const { result } = renderHook(() => useTeamList({ client, projectId: 'project', archived: true }));
    await waitFor(() => expect(client.listRequests).toHaveLength(1));
    await act(async () => {
      client.listRequests[0].response.resolve(page([]));
      await client.listRequests[0].response.promise;
    });
    await waitFor(() => expect(result.current.state).toBe('empty'));
    expect(result.current.teams).toEqual([]);

    act(() => result.current.refresh());
    await waitFor(() => expect(client.listRequests).toHaveLength(2));
    await act(async () => {
      client.listRequests[1].response.reject(Object.assign(new Error('access denied'), { code: 'forbidden' }));
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current.state).toBe('forbidden'));
    expect(result.current.error).toBe('access denied');

    act(() => result.current.refresh());
    await waitFor(() => expect(client.listRequests).toHaveLength(3));
    await act(async () => {
      client.listRequests[2].response.reject('offline');
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current.state).toBe('error'));
    expect(result.current.error).toBe('Не удалось выполнить запрос.');
  });
});

describe('team list cursor pages', () => {
  it('loads every authorized team page and keeps the last team available', async () => {
    const client = new DeferredPanelClient();
    const teams = Array.from({ length: 250 }, (_, index) => team({
      id: 'team-' + index, name: 'Team ' + index, projectId: 'project-r2',
    }));
    const { result } = renderHook(() => useTeamList({ client, projectId: 'project-r2', archived: true }));
    await waitFor(() => expect(client.listRequests).toHaveLength(1));
    expect(client.listRequests[0].input).toEqual({ projectId: 'project-r2', archived: true, limit: 100 });
    await act(async () => {
      client.listRequests[0].response.resolve({ items: teams.slice(0, 100), nextCursor: 'opaque-page-2' });
      await client.listRequests[0].response.promise;
    });
    expect(result.current.teams).toEqual([]);
    expect(result.current.state).toBe('loading');
    await waitFor(() => expect(client.listRequests).toHaveLength(2));
    expect(client.listRequests[1].input).toEqual({ projectId: 'project-r2', archived: true, limit: 100, cursor: 'opaque-page-2' });
    await act(async () => {
      client.listRequests[1].response.resolve({ items: teams.slice(100, 200), nextCursor: 'opaque-page-3' });
      await client.listRequests[1].response.promise;
    });
    expect(result.current.teams).toEqual([]);
    expect(result.current.state).toBe('loading');
    await waitFor(() => expect(client.listRequests).toHaveLength(3));
    expect(client.listRequests[2].input).toEqual({ projectId: 'project-r2', archived: true, limit: 100, cursor: 'opaque-page-3' });
    await act(async () => {
      client.listRequests[2].response.resolve({ items: teams.slice(200), nextCursor: null });
      await client.listRequests[2].response.promise;
    });
    await waitFor(() => expect(result.current.state).toBe('ready'));
    expect(result.current.teams).toHaveLength(250);
    expect(result.current.teams[249]?.id).toBe('team-249');
  });

  it('keeps the previous complete list and reports a later-page error', async () => {
    const client = new DeferredPanelClient();
    const previous = [team({ id: 'previous-team', projectId: 'project' })];
    const { result } = renderHook(() => useTeamList({ client, projectId: 'project', archived: false }));
    await waitFor(() => expect(client.listRequests).toHaveLength(1));
    await act(async () => {
      client.listRequests[0].response.resolve(page(previous));
      await client.listRequests[0].response.promise;
    });
    await waitFor(() => expect(result.current.state).toBe('ready'));
    act(() => result.current.refresh());
    await waitFor(() => expect(client.listRequests).toHaveLength(2));
    const partial = Array.from({ length: 100 }, (_, index) => team({ id: 'partial-' + index, projectId: 'project' }));
    await act(async () => {
      client.listRequests[1].response.resolve({ items: partial, nextCursor: 'second-page' });
      await client.listRequests[1].response.promise;
    });
    await waitFor(() => expect(client.listRequests).toHaveLength(3));
    expect(result.current.teams).toEqual(previous);
    expect(result.current.state).toBe('ready');
    await act(async () => {
      client.listRequests[2].response.reject(new Error('second page unavailable'));
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current.state).toBe('error'));
    expect(result.current.error).toBe('second page unavailable');
    expect(result.current.teams).toEqual(previous);
    expect(client.listRequests).toHaveLength(3);
  });

  it('stops a repeated list cursor without retrying or publishing partial items', async () => {
    const client = new DeferredPanelClient();
    const { result } = renderHook(() => useTeamList({ client, projectId: 'project', archived: false }));
    await waitFor(() => expect(client.listRequests).toHaveLength(1));
    await act(async () => {
      client.listRequests[0].response.resolve({ items: [team({ id: 'partial-one' })], nextCursor: 'repeat-cursor' });
      await client.listRequests[0].response.promise;
    });
    await waitFor(() => expect(client.listRequests).toHaveLength(2));
    await act(async () => {
      client.listRequests[1].response.resolve({ items: [team({ id: 'partial-two' })], nextCursor: 'repeat-cursor' });
      await client.listRequests[1].response.promise;
    });
    await waitFor(() => expect(result.current.state).toBe('error'));
    expect(result.current.error).toBe('Team list cursor did not advance.');
    expect(result.current.teams).toEqual([]);
    expect(client.listRequests).toHaveLength(2);
  });

  it('ignores a pending page after project and archive filter change', async () => {
    const client = new DeferredPanelClient();
    const firstProjectPage = Array.from({ length: 100 }, (_, index) => team({ id: 'old-' + index, projectId: 'project-a' }));
    const { result, rerender } = renderHook(({ projectId, archived }: { projectId: string; archived: boolean }) =>
      useTeamList({ client, projectId, archived }), { initialProps: { projectId: 'project-a', archived: false } });
    await waitFor(() => expect(client.listRequests).toHaveLength(1));
    await act(async () => {
      client.listRequests[0].response.resolve({ items: firstProjectPage, nextCursor: 'old-page-2' });
      await client.listRequests[0].response.promise;
    });
    await waitFor(() => expect(client.listRequests).toHaveLength(2));
    rerender({ projectId: 'project-b', archived: true });
    await waitFor(() => expect(client.listRequests).toHaveLength(3));
    expect(client.listRequests[2].input).toEqual({ projectId: 'project-b', archived: true, limit: 100 });
    await act(async () => {
      client.listRequests[1].response.resolve({ items: [team({ id: 'stale-project-team', projectId: 'project-a' })], nextCursor: null });
      await client.listRequests[1].response.promise;
    });
    expect(result.current.teams).toEqual([]);
    const newTeam = team({ id: 'new-archived-team', projectId: 'project-b', status: 'archived' });
    await act(async () => {
      client.listRequests[2].response.resolve(page([newTeam]));
      await client.listRequests[2].response.promise;
    });
    await waitFor(() => expect(result.current.state).toBe('ready'));
    expect(result.current.teams).toEqual([newTeam]);
    expect(client.listRequests).toHaveLength(3);
  });

  it('ignores a pending page from a replaced client', async () => {
    const oldClient = new DeferredPanelClient();
    const newClient = new DeferredPanelClient();
    const oldFirstPage = Array.from({ length: 100 }, (_, index) => team({ id: 'client-old-' + index, projectId: 'project' }));
    const { result, rerender } = renderHook(({ client }: { client: DeferredPanelClient }) =>
      useTeamList({ client, projectId: 'project', archived: false }), { initialProps: { client: oldClient } });
    await waitFor(() => expect(oldClient.listRequests).toHaveLength(1));
    await act(async () => {
      oldClient.listRequests[0].response.resolve({ items: oldFirstPage, nextCursor: 'old-client-page-2' });
      await oldClient.listRequests[0].response.promise;
    });
    await waitFor(() => expect(oldClient.listRequests).toHaveLength(2));
    rerender({ client: newClient });
    await waitFor(() => expect(newClient.listRequests).toHaveLength(1));
    await act(async () => {
      oldClient.listRequests[1].response.resolve({ items: [team({ id: 'stale-client-team' })], nextCursor: null });
      await oldClient.listRequests[1].response.promise;
    });
    const currentTeam = team({ id: 'current-client-team' });
    await act(async () => {
      newClient.listRequests[0].response.resolve(page([currentTeam]));
      await newClient.listRequests[0].response.promise;
    });
    await waitFor(() => expect(result.current.state).toBe('ready'));
    expect(result.current.teams).toEqual([currentTeam]);
    expect(oldClient.listRequests).toHaveLength(2);
  });

  it('restarts full list traversal after reconnect', async () => {
    const client = new DeferredPanelClient();
    const previous = team({ id: 'before-reconnect' });
    const refreshedFirst = team({ id: 'after-reconnect-one' });
    const refreshedSecond = team({ id: 'after-reconnect-two' });
    const { result } = renderHook(() => useTeamList({ client, projectId: 'project', archived: false }));
    await waitFor(() => expect(client.listRequests).toHaveLength(1));
    await act(async () => {
      client.listRequests[0].response.resolve(page([previous]));
      await client.listRequests[0].response.promise;
    });
    await waitFor(() => expect(result.current.state).toBe('ready'));
    act(() => {
      client.setConnectionState('disconnected');
      client.setConnectionState('connected');
    });
    await waitFor(() => expect(client.listRequests).toHaveLength(2));
    await act(async () => {
      client.listRequests[1].response.resolve({ items: [refreshedFirst], nextCursor: 'reconnect-page-2' });
      await client.listRequests[1].response.promise;
    });
    await waitFor(() => expect(client.listRequests).toHaveLength(3));
    expect(client.listRequests[2].input.cursor).toBe('reconnect-page-2');
    await act(async () => {
      client.listRequests[2].response.resolve(page([refreshedSecond]));
      await client.listRequests[2].response.promise;
    });
    await waitFor(() => expect(result.current.teams).toEqual([refreshedFirst, refreshedSecond]));
    expect(result.current.state).toBe('ready');
  });
});

describe('team snapshot synchronization', () => {
  it('rejects responses from the previous team and unsubscribes each listener', async () => {
    const client = new DeferredPanelClient();
    const { result, rerender, unmount } = renderHook(({ teamId }: { teamId: string | null }) =>
      useTeamSnapshot({ client, teamId }), { initialProps: { teamId: 'team-a' } });
    await waitFor(() => expect(client.snapshotRequests).toHaveLength(1));
    expect(client.subscriberCount).toBe(1);

    rerender({ teamId: 'team-b' });
    await waitFor(() => expect(client.snapshotRequests).toHaveLength(2));
    expect(client.unsubscribeCalls).toHaveLength(1);
    expect(client.subscriberCount).toBe(1);
    await act(async () => {
      client.snapshotRequests[1].response.resolve(snapshotAt('team-b', 2));
      await client.snapshotRequests[1].response.promise;
    });
    await waitFor(() => expect(result.current.snapshot?.team.id).toBe('team-b'));
    await act(async () => {
      client.snapshotRequests[0].response.resolve(snapshotAt('team-a', 99));
      await client.snapshotRequests[0].response.promise;
    });
    expect(result.current.snapshot?.team.id).toBe('team-b');
    expect(result.current.snapshot?.version.eventCursor).toBe(2);

    act(() => client.emit('team-a', 100));
    expect(client.snapshotRequests).toHaveLength(2);
    unmount();
    expect(client.unsubscribeCalls).toHaveLength(2);
    expect(client.subscriberCount).toBe(0);
  });

  it('clears the snapshot and ignores an in-flight response after deselection', async () => {
    const client = new DeferredPanelClient();
    const { result, rerender } = renderHook(({ teamId }: { teamId: string | null }) =>
      useTeamSnapshot({ client, teamId }), { initialProps: { teamId: 'team' as string | null } });
    await waitFor(() => expect(client.snapshotRequests).toHaveLength(1));
    expect(client.subscriberCount).toBe(1);

    rerender({ teamId: null });
    await waitFor(() => expect(result.current.state).toBe('empty'));
    expect(result.current.snapshot).toBeNull();
    expect(client.unsubscribeCalls).toHaveLength(1);
    expect(client.subscriberCount).toBe(0);
    await act(async () => {
      client.snapshotRequests[0].response.resolve(snapshotAt('team', 1));
      await client.snapshotRequests[0].response.promise;
    });
    expect(result.current.state).toBe('empty');
    expect(result.current.snapshot).toBeNull();
  });

  it('refreshes on cursor gaps and never regresses a confirmed cursor', async () => {
    const client = new DeferredPanelClient();
    const { result } = renderHook(() => useTeamSnapshot({ client, teamId: 'team' }));
    await waitFor(() => expect(client.snapshotRequests).toHaveLength(1));
    await act(async () => {
      client.snapshotRequests[0].response.resolve(snapshotAt('team', 5));
      await client.snapshotRequests[0].response.promise;
    });
    await waitFor(() => expect(result.current.snapshot?.version.eventCursor).toBe(5));

    act(() => { client.emit('team', 5); client.emit('team', 4); });
    expect(client.snapshotRequests).toHaveLength(1);
    act(() => client.emit('team', 8));
    await waitFor(() => expect(client.snapshotRequests).toHaveLength(2));
    await waitFor(() => expect(result.current.stale).toBe(true));
    await act(async () => {
      client.snapshotRequests[1].response.resolve(snapshotAt('team', 3));
      await client.snapshotRequests[1].response.promise;
    });
    expect(result.current.snapshot?.version.eventCursor).toBe(5);
    expect(result.current.stale).toBe(true);

    act(() => client.emit('team', 9));
    await waitFor(() => expect(client.snapshotRequests).toHaveLength(3));
    await act(async () => {
      client.snapshotRequests[2].response.resolve(snapshotAt('team', 9));
      await client.snapshotRequests[2].response.promise;
    });
    await waitFor(() => expect(result.current.snapshot?.version.eventCursor).toBe(9));
    expect(result.current.stale).toBe(false);
  });

  it('separates initial errors, stale disconnects, and forbidden access', async () => {
    const client = new DeferredPanelClient();
    const { result } = renderHook(() => useTeamSnapshot({ client, teamId: 'team' }));
    await waitFor(() => expect(client.snapshotRequests).toHaveLength(1));
    await act(async () => {
      client.snapshotRequests[0].response.reject(new Error('initial offline'));
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current.state).toBe('error'));
    expect(result.current.snapshot).toBeNull();

    let initialRefresh!: Promise<PanelSnapshot | undefined>;
    act(() => { initialRefresh = result.current.refresh(); });
    await waitFor(() => expect(client.snapshotRequests).toHaveLength(2));
    await act(async () => {
      client.snapshotRequests[1].response.resolve(snapshotAt('team', 1));
      await client.snapshotRequests[1].response.promise;
      await initialRefresh;
    });
    expect(result.current.state).toBe('ready');

    act(() => client.setConnectionState('disconnected'));
    act(() => client.emit('team', 2));
    await waitFor(() => expect(client.snapshotRequests).toHaveLength(3));
    await waitFor(() => expect(result.current.stale).toBe(true));
    await act(async () => {
      client.snapshotRequests[2].response.reject(new Error('socket closed'));
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current.state).toBe('disconnected'));
    expect(result.current.snapshot?.version.eventCursor).toBe(1);
    expect(result.current.stale).toBe(true);

    let forbiddenRefresh!: Promise<PanelSnapshot | undefined>;
    act(() => { forbiddenRefresh = result.current.refresh(); });
    await waitFor(() => expect(client.snapshotRequests).toHaveLength(4));
    await act(async () => {
      client.snapshotRequests[3].response.reject(Object.assign(new Error('access denied'), { code: 'forbidden' }));
      await Promise.resolve();
      await forbiddenRefresh;
    });
    expect(result.current.state).toBe('forbidden');
    expect(result.current.snapshot).toBeNull();
    expect(result.current.stale).toBe(false);
  });

  it('marks confirmed data disconnected and reloads list plus selected snapshot after reconnect without an event', async () => {
    const client = new DeferredPanelClient();
    const { result } = renderHook(() => ({
      list: useTeamList({ client, projectId: 'project', archived: false }),
      snapshot: useTeamSnapshot({ client, teamId: 'team' }),
    }));
    await waitFor(() => {
      expect(client.listRequests).toHaveLength(1);
      expect(client.snapshotRequests).toHaveLength(1);
    });
    await act(async () => {
      client.listRequests[0].response.resolve(page([team()]));
      client.snapshotRequests[0].response.resolve(snapshotAt('team', 5));
      await Promise.all([client.listRequests[0].response.promise, client.snapshotRequests[0].response.promise]);
    });
    await waitFor(() => expect(result.current.snapshot.state).toBe('ready'));
    expect(result.current.snapshot.snapshot?.version.eventCursor).toBe(5);
    const listCount = client.listRequests.length;
    const snapshotCount = client.snapshotRequests.length;

    act(() => client.setConnectionState('disconnected'));
    await waitFor(() => expect(result.current.snapshot.state).toBe('disconnected'));
    expect(result.current.snapshot.stale).toBe(true);

    act(() => client.setConnectionState('connected'));
    await waitFor(() => {
      expect(client.listRequests).toHaveLength(listCount + 1);
      expect(client.snapshotRequests).toHaveLength(snapshotCount + 1);
    });
    expect(result.current.snapshot.stale).toBe(true);
    await act(async () => {
      client.listRequests[listCount].response.resolve(page([team()]));
      client.snapshotRequests[snapshotCount].response.resolve(snapshotAt('team', 5));
      await Promise.all([client.listRequests[listCount].response.promise, client.snapshotRequests[snapshotCount].response.promise]);
    });
    await waitFor(() => expect(result.current.snapshot.state).toBe('ready'));
    expect(result.current.snapshot.snapshot?.version.eventCursor).toBe(5);
    expect(result.current.snapshot.stale).toBe(false);
  });

  it('ignores an in-flight reconnect snapshot after switching the selected team', async () => {
    const client = new DeferredPanelClient();
    const { result, rerender } = renderHook(({ teamId }: { teamId: string }) =>
      useTeamSnapshot({ client, teamId }), { initialProps: { teamId: 'team-a' } });
    await waitFor(() => expect(client.snapshotRequests).toHaveLength(1));
    await act(async () => {
      client.snapshotRequests[0].response.resolve(snapshotAt('team-a', 5));
      await client.snapshotRequests[0].response.promise;
    });
    await waitFor(() => expect(result.current.snapshot?.version.eventCursor).toBe(5));
    act(() => client.setConnectionState('disconnected'));
    await waitFor(() => expect(result.current.stale).toBe(true));
    act(() => client.setConnectionState('connected'));
    await waitFor(() => expect(client.snapshotRequests).toHaveLength(2));

    rerender({ teamId: 'team-b' });
    await waitFor(() => expect(client.snapshotRequests).toHaveLength(3));
    await act(async () => {
      client.snapshotRequests[1].response.resolve(snapshotAt('team-a', 99));
      await client.snapshotRequests[1].response.promise;
    });
    await act(async () => {
      client.snapshotRequests[2].response.resolve(snapshotAt('team-b', 1));
      await client.snapshotRequests[2].response.promise;
    });
    await waitFor(() => expect(result.current.snapshot?.team.id).toBe('team-b'));
    expect(result.current.snapshot?.version.eventCursor).toBe(1);
  });

  it('loads all graph, roster, and decision summary pages without capping totals at ten', async () => {
    const client = new DeferredPanelClient();
    const snapshot = snapshotAt('team', 50);
    const task = snapshot.tasks.items[0]!;
    const member = snapshot.members.items[0]!;
    const edge = snapshot.dependencyEdges.items[0]!;
    const gate: ReviewGateSummary = { id: 'gate-0', implementationTaskId: task.id, reviewerId: member.id, status: 'waiting', currentRoundId: 'round-0', maxRepairRounds: 2, repairRoundCount: 0 };
    const decision: DecisionSummary = { id: 'decision-0', taskId: task.id, memberId: member.id, status: 'open', questionPreview: 'Continue?', hasDetails: false, createdAt: 1, answeredAt: null };
    const makeTasks = (prefix: string): TaskSummary[] => Array.from({ length: 10 }, (_, index) => ({ ...task, id: prefix + index, name: prefix + index }));
    const makeMembers = (prefix: string): MemberSummary[] => Array.from({ length: 10 }, (_, index) => ({ ...member, id: prefix + index, name: prefix + index }));
    const makeEdges = (prefix: string): DependencyEdgeSummary[] => Array.from({ length: 10 }, (_, index) => ({ ...edge, taskId: prefix + index }));
    const makeGates = (prefix: string): ReviewGateSummary[] => Array.from({ length: 10 }, (_, index) => ({ ...gate, id: prefix + index }));
    const makeDecisions = (prefix: string): DecisionSummary[] => Array.from({ length: 10 }, (_, index) => ({ ...decision, id: prefix + index }));
    snapshot.tasks = { items: makeTasks('task-'), total: 11, nextCursor: 'tasks-cursor' };
    snapshot.members = { items: makeMembers('member-'), total: 11, nextCursor: 'members-cursor' };
    snapshot.dependencyEdges = { items: makeEdges('edge-'), total: 11, nextCursor: 'dependencies-cursor' };
    snapshot.gates = { items: makeGates('gate-'), total: 11, nextCursor: 'gates-cursor' };
    snapshot.decisions = { items: makeDecisions('decision-'), total: 11, nextCursor: 'decisions-cursor' };
    snapshot.counts = { ...snapshot.counts, tasks: 11, members: 11, dependencyEdges: 11, gates: 11, decisions: 11 };
    const { result } = renderHook(() => useTeamSnapshot({ client, teamId: 'team' }));
    await waitFor(() => expect(client.snapshotRequests).toHaveLength(1));
    await act(async () => {
      client.snapshotRequests[0].response.resolve(snapshot);
      await client.snapshotRequests[0].response.promise;
    });
    await waitFor(() => expect(client.pageRequests).toHaveLength(5));
    const expectedCursors: Record<string, string> = { tasks: 'tasks-cursor', members: 'members-cursor', dependencies: 'dependencies-cursor', gates: 'gates-cursor', decisions: 'decisions-cursor' };
    for (const request of client.pageRequests) {
      expect(request.input.teamId).toBe('team');
      expect(request.input.version).toEqual(snapshot.version);
      expect(request.input.cursor).toBe(expectedCursors[request.input.resource]);
    }
    const pageFor = (request: PanelPageRequest): PanelPageResult => {
      if (request.resource === 'tasks') return { resource: 'tasks', version: snapshot.version, items: [{ ...task, id: 'task-10', name: 'task-10' }], total: 11, nextCursor: null };
      if (request.resource === 'members') return { resource: 'members', version: snapshot.version, items: [{ ...member, id: 'member-10', name: 'member-10' }], total: 11, nextCursor: null };
      if (request.resource === 'dependencies') return { resource: 'dependencies', version: snapshot.version, items: [{ ...edge, taskId: 'edge-10' }], total: 11, nextCursor: null };
      if (request.resource === 'gates') return { resource: 'gates', version: snapshot.version, items: [{ ...gate, id: 'gate-10' }], total: 11, nextCursor: null };
      if (request.resource === 'decisions') return { resource: 'decisions', version: snapshot.version, items: [{ ...decision, id: 'decision-10' }], total: 11, nextCursor: null };
      throw new Error('Unexpected non-summary page: ' + request.resource);
    };
    await act(async () => {
      for (const request of client.pageRequests) request.response.resolve(pageFor(request.input));
      await Promise.all(client.pageRequests.map(request => request.response.promise));
    });
    await waitFor(() => expect(result.current.snapshot?.summaryState).toBe('ready'));
    expect(result.current.snapshot?.tasks).toHaveLength(11);
    expect(result.current.snapshot?.members).toHaveLength(11);
    expect(result.current.snapshot?.dependencyEdges).toHaveLength(11);
    expect(result.current.snapshot?.gates).toHaveLength(11);
    expect(result.current.snapshot?.decisions).toHaveLength(11);
    expect(Object.values(result.current.snapshot!.pageProgress).every(progress => progress.loaded === 11 && progress.total === 11 && progress.complete)).toBe(true);
  });

});

describe('summary page consistency', () => {
  it('restarts from a snapshot whose version matches the paged summary', async () => {
    const client = new DeferredPanelClient();
    const stale = snapshotWithTaskCursor('team', 5);
    const task = stale.tasks.items[0]!;
    const { result } = renderHook(() => useTeamSnapshot({ client, teamId: 'team' }));
    await waitFor(() => expect(client.snapshotRequests).toHaveLength(1));
    await act(async () => {
      client.snapshotRequests[0].response.resolve(stale);
      await client.snapshotRequests[0].response.promise;
    });
    await waitFor(() => expect(client.pageRequests).toHaveLength(1));
    await act(async () => {
      client.pageRequests[0].response.resolve({
        resource: 'tasks', version: { ...stale.version, eventCursor: 6 }, items: [{ ...task, id: 'stale-task' }], total: 3, nextCursor: null,
      });
      await client.pageRequests[0].response.promise;
    });
    await waitFor(() => expect(client.snapshotRequests).toHaveLength(2));
    const current = snapshotAt('team', 6);
    await act(async () => {
      client.snapshotRequests[1].response.resolve(current);
      await client.snapshotRequests[1].response.promise;
    });
    await waitFor(() => expect(result.current.snapshot?.summaryState).toBe('ready'));
    expect(result.current.snapshot?.version).toEqual(current.version);
    expect(result.current.snapshot?.tasks).toHaveLength(2);
    expect(client.snapshotRequests).toHaveLength(2);
  });

  it('limits a repeated summary-version conflict to one refresh', async () => {
    const client = new DeferredPanelClient();
    const first = snapshotWithTaskCursor('team', 5, 'first-cursor');
    const firstTask = first.tasks.items[0]!;
    const { result } = renderHook(() => useTeamSnapshot({ client, teamId: 'team' }));
    await waitFor(() => expect(client.snapshotRequests).toHaveLength(1));
    await act(async () => {
      client.snapshotRequests[0].response.resolve(first);
      await client.snapshotRequests[0].response.promise;
    });
    await waitFor(() => expect(client.pageRequests).toHaveLength(1));
    await act(async () => {
      client.pageRequests[0].response.resolve({ resource: 'tasks', version: { ...first.version, eventCursor: 6 }, items: [{ ...firstTask, id: 'stale-1' }], total: 3, nextCursor: null });
      await client.pageRequests[0].response.promise;
    });
    await waitFor(() => expect(client.snapshotRequests).toHaveLength(2));
    const second = snapshotWithTaskCursor('team', 6, 'second-cursor');
    const secondTask = second.tasks.items[0]!;
    await act(async () => {
      client.snapshotRequests[1].response.resolve(second);
      await client.snapshotRequests[1].response.promise;
    });
    await waitFor(() => expect(client.pageRequests).toHaveLength(2));
    await act(async () => {
      client.pageRequests[1].response.resolve({ resource: 'tasks', version: { ...second.version, eventCursor: 7 }, items: [{ ...secondTask, id: 'stale-2' }], total: 3, nextCursor: null });
      await client.pageRequests[1].response.promise;
    });
    await waitFor(() => expect(result.current.snapshot?.summaryState).toBe('error'));
    expect(result.current.snapshot?.summaryError).toBe('The team changed while summary pages were loading.');
    expect(client.snapshotRequests).toHaveLength(2);
  });

  it('rejects a repeated cursor before issuing another page request', async () => {
    const client = new DeferredPanelClient();
    const snapshot = snapshotWithTaskCursor('team', 5, 'repeat-cursor');
    const task = snapshot.tasks.items[0]!;
    const { result } = renderHook(() => useTeamSnapshot({ client, teamId: 'team' }));
    await waitFor(() => expect(client.snapshotRequests).toHaveLength(1));
    await act(async () => {
      client.snapshotRequests[0].response.resolve(snapshot);
      await client.snapshotRequests[0].response.promise;
    });
    await waitFor(() => expect(client.pageRequests).toHaveLength(1));
    await act(async () => {
      client.pageRequests[0].response.resolve({ resource: 'tasks', version: snapshot.version, items: [{ ...task, id: 'task-next' }], total: 3, nextCursor: 'repeat-cursor' });
      await client.pageRequests[0].response.promise;
    });
    await waitFor(() => expect(result.current.snapshot?.summaryState).toBe('error'));
    expect(result.current.snapshot?.summaryError).toBe('Summary page cursor did not advance.');
    expect(client.pageRequests).toHaveLength(1);
  });

  it('ignores a summary page conflict after switching the selected team', async () => {
    const client = new DeferredPanelClient();
    const first = snapshotWithTaskCursor('team-a', 5);
    const { result, rerender } = renderHook(({ teamId }: { teamId: string }) => useTeamSnapshot({ client, teamId }), { initialProps: { teamId: 'team-a' } });
    await waitFor(() => expect(client.snapshotRequests).toHaveLength(1));
    await act(async () => {
      client.snapshotRequests[0].response.resolve(first);
      await client.snapshotRequests[0].response.promise;
    });
    await waitFor(() => expect(client.pageRequests).toHaveLength(1));
    rerender({ teamId: 'team-b' });
    await waitFor(() => expect(client.snapshotRequests).toHaveLength(2));
    await act(async () => {
      client.pageRequests[0].response.reject(Object.assign(new Error('old page version'), { code: 'conflict' }));
      await Promise.resolve();
    });
    const second = snapshotAt('team-b', 1);
    await act(async () => {
      client.snapshotRequests[1].response.resolve(second);
      await client.snapshotRequests[1].response.promise;
    });
    await waitFor(() => expect(result.current.snapshot?.team.id).toBe('team-b'));
    expect(result.current.snapshot?.summaryState).toBe('ready');
    expect(client.snapshotRequests).toHaveLength(2);
  });
});

describe('lazy event cursor recovery', () => {
  it('invalidates an event cursor and refreshes the snapshot after a version conflict', async () => {
    const client = new DeferredPanelClient();
    const first = snapshotAt('team', 5);
    const event = first.events.items[0]!;
    first.events = { items: [event], total: 2, nextCursor: 'opaque-event-cursor' };
    const { result } = renderHook(() => useTeamSnapshot({ client, teamId: 'team' }));
    await waitFor(() => expect(client.snapshotRequests).toHaveLength(1));
    await act(async () => {
      client.snapshotRequests[0].response.resolve(first);
      await client.snapshotRequests[0].response.promise;
    });
    await waitFor(() => expect(result.current.snapshot?.summaryState).toBe('ready'));
    expect(client.pageRequests).toHaveLength(0);
    let loadMore!: Promise<void>;
    act(() => { loadMore = result.current.loadMoreEvents(); });
    await waitFor(() => expect(client.pageRequests).toHaveLength(1));
    expect(client.pageRequests[0].input).toMatchObject({ teamId: 'team', version: first.version, resource: 'events', eventOrder: 'newest', cursor: 'opaque-event-cursor' });
    await act(async () => {
      client.pageRequests[0].response.reject(Object.assign(new Error('snapshot changed'), { code: 'conflict', details: { reason: 'snapshot_changed' } }));
      await Promise.resolve();
      await loadMore;
    });
    await waitFor(() => expect(client.snapshotRequests).toHaveLength(2));
    const refreshed = snapshotAt('team', 6);
    refreshed.events = { items: [event], total: 1, nextCursor: null };
    await act(async () => {
      client.snapshotRequests[1].response.resolve(refreshed);
      await client.snapshotRequests[1].response.promise;
    });
    await waitFor(() => expect(result.current.snapshot?.version.eventCursor).toBe(6));
    expect(result.current.snapshot?.eventsNextCursor).toBeNull();
    expect(result.current.snapshot?.events).toEqual([event]);
    expect(result.current.stale).toBe(false);
  });
});

describe('event page state', () => {
  it('appends a matching event page and closes the cursor at the end', async () => {
    const client = new DeferredPanelClient();
    const { value, first, next } = snapshotWithEventCursor('team', 5);
    const { result } = renderHook(() => useTeamSnapshot({ client, teamId: 'team' }));
    await waitFor(() => expect(client.snapshotRequests).toHaveLength(1));
    await act(async () => {
      client.snapshotRequests[0].response.resolve(value);
      await client.snapshotRequests[0].response.promise;
    });
    await waitFor(() => expect(result.current.snapshot?.summaryState).toBe('ready'));
    let loadMore!: Promise<void>;
    act(() => { loadMore = result.current.loadMoreEvents(); });
    await waitFor(() => expect(client.pageRequests).toHaveLength(1));
    expect(client.pageRequests[0].input).toMatchObject({ resource: 'events', cursor: 'event-cursor', version: value.version });
    await act(async () => {
      client.pageRequests[0].response.resolve({ resource: 'events', version: value.version, items: [next], total: 2, nextCursor: null });
      await loadMore;
    });
    expect(result.current.snapshot?.events).toEqual([first, next]);
    expect(result.current.snapshot?.eventsNextCursor).toBeNull();
    expect(result.current.snapshot?.eventsLoading).toBe(false);
    expect(result.current.stale).toBe(false);
  });

  it('refreshes instead of appending an event page from a different snapshot version', async () => {
    const client = new DeferredPanelClient();
    const { value, first, next } = snapshotWithEventCursor('team', 5);
    const { result } = renderHook(() => useTeamSnapshot({ client, teamId: 'team' }));
    await waitFor(() => expect(client.snapshotRequests).toHaveLength(1));
    await act(async () => {
      client.snapshotRequests[0].response.resolve(value);
      await client.snapshotRequests[0].response.promise;
    });
    await waitFor(() => expect(result.current.snapshot?.summaryState).toBe('ready'));
    let loadMore!: Promise<void>;
    act(() => { loadMore = result.current.loadMoreEvents(); });
    await waitFor(() => expect(client.pageRequests).toHaveLength(1));
    await act(async () => {
      client.pageRequests[0].response.resolve({ resource: 'events', version: { ...value.version, eventCursor: 6 }, items: [next], total: 2, nextCursor: null });
      await loadMore;
    });
    await waitFor(() => expect(client.snapshotRequests).toHaveLength(2));
    expect(result.current.snapshot?.events).toEqual([first]);
    expect(result.current.stale).toBe(true);
    const refreshed = snapshotAt('team', 6);
    refreshed.events = { items: [first, next], total: 2, nextCursor: null };
    refreshed.counts = { ...refreshed.counts, events: 2 };
    await act(async () => {
      client.snapshotRequests[1].response.resolve(refreshed);
      await client.snapshotRequests[1].response.promise;
    });
    await waitFor(() => expect(result.current.snapshot?.version.eventCursor).toBe(6));
    expect(result.current.snapshot?.events).toEqual([first, next]);
    expect(result.current.stale).toBe(false);
  });

  it('ignores a pending event page after switching the selected team', async () => {
    const client = new DeferredPanelClient();
    const { value: firstTeam, next } = snapshotWithEventCursor('team-a', 5);
    const { result, rerender } = renderHook(({ teamId }: { teamId: string }) => useTeamSnapshot({ client, teamId }), { initialProps: { teamId: 'team-a' } });
    await waitFor(() => expect(client.snapshotRequests).toHaveLength(1));
    await act(async () => {
      client.snapshotRequests[0].response.resolve(firstTeam);
      await client.snapshotRequests[0].response.promise;
    });
    await waitFor(() => expect(result.current.snapshot?.summaryState).toBe('ready'));
    let loadMore!: Promise<void>;
    act(() => { loadMore = result.current.loadMoreEvents(); });
    await waitFor(() => expect(client.pageRequests).toHaveLength(1));
    rerender({ teamId: 'team-b' });
    await waitFor(() => expect(client.snapshotRequests).toHaveLength(2));
    await act(async () => {
      client.pageRequests[0].response.resolve({ resource: 'events', version: firstTeam.version, items: [next], total: 2, nextCursor: null });
      await loadMore;
    });
    const secondTeam = snapshotAt('team-b', 1);
    await act(async () => {
      client.snapshotRequests[1].response.resolve(secondTeam);
      await client.snapshotRequests[1].response.promise;
    });
    await waitFor(() => expect(result.current.snapshot?.team.id).toBe('team-b'));
    expect(result.current.snapshot?.events).toEqual(secondTeam.events.items);
  });

  it('uses only the latest of overlapping event-page requests', async () => {
    const client = new DeferredPanelClient();
    const { value, first, next } = snapshotWithEventCursor('team', 5);
    const { result } = renderHook(() => useTeamSnapshot({ client, teamId: 'team' }));
    await waitFor(() => expect(client.snapshotRequests).toHaveLength(1));
    await act(async () => {
      client.snapshotRequests[0].response.resolve(value);
      await client.snapshotRequests[0].response.promise;
    });
    await waitFor(() => expect(result.current.snapshot?.summaryState).toBe('ready'));
    let older!: Promise<void>;
    let newer!: Promise<void>;
    act(() => {
      older = result.current.loadMoreEvents();
      newer = result.current.loadMoreEvents();
    });
    await waitFor(() => expect(client.pageRequests).toHaveLength(2));
    await act(async () => {
      client.pageRequests[0].response.resolve({ resource: 'events', version: value.version, items: [{ ...next, id: 'old-event' }], total: 2, nextCursor: null });
      await older;
    });
    expect(result.current.snapshot?.events).toEqual([first]);
    await act(async () => {
      client.pageRequests[1].response.resolve({ resource: 'events', version: value.version, items: [next], total: 2, nextCursor: null });
      await newer;
    });
    expect(result.current.snapshot?.events).toEqual([first, next]);
  });

  it('does not request events before selection or after the cursor is exhausted', async () => {
    const client = new DeferredPanelClient();
    const { result } = renderHook(() => useTeamSnapshot({ client, teamId: 'team' }));
    await act(async () => { await result.current.loadMoreEvents(); });
    expect(client.pageRequests).toHaveLength(0);
    await waitFor(() => expect(client.snapshotRequests).toHaveLength(1));
    await act(async () => {
      client.snapshotRequests[0].response.resolve(snapshotAt('team', 5));
      await client.snapshotRequests[0].response.promise;
    });
    await waitFor(() => expect(result.current.snapshot?.summaryState).toBe('ready'));
    await act(async () => { await result.current.loadMoreEvents(); });
    expect(client.pageRequests).toHaveLength(0);
  });

  it('keeps only one event page in flight after loading state renders', async () => {
    const client = new DeferredPanelClient();
    const { value, next } = snapshotWithEventCursor('team', 5);
    const { result } = renderHook(() => useTeamSnapshot({ client, teamId: 'team' }));
    await waitFor(() => expect(client.snapshotRequests).toHaveLength(1));
    await act(async () => {
      client.snapshotRequests[0].response.resolve(value);
      await client.snapshotRequests[0].response.promise;
    });
    await waitFor(() => expect(result.current.snapshot?.summaryState).toBe('ready'));
    let loadMore!: Promise<void>;
    act(() => { loadMore = result.current.loadMoreEvents(); });
    await waitFor(() => expect(result.current.snapshot?.eventsLoading).toBe(true));
    await act(async () => { await result.current.loadMoreEvents(); });
    expect(client.pageRequests).toHaveLength(1);
    await act(async () => {
      client.pageRequests[0].response.resolve({ resource: 'events', version: value.version, items: [next], total: 2, nextCursor: null });
      await loadMore;
    });
    expect(result.current.snapshot?.eventsLoading).toBe(false);
  });

  it('records a non-conflict event-page error without discarding confirmed data', async () => {
    const client = new DeferredPanelClient();
    const { value, first } = snapshotWithEventCursor('team', 5);
    const { result } = renderHook(() => useTeamSnapshot({ client, teamId: 'team' }));
    await waitFor(() => expect(client.snapshotRequests).toHaveLength(1));
    await act(async () => {
      client.snapshotRequests[0].response.resolve(value);
      await client.snapshotRequests[0].response.promise;
    });
    await waitFor(() => expect(result.current.snapshot?.summaryState).toBe('ready'));
    let loadMore!: Promise<void>;
    act(() => { loadMore = result.current.loadMoreEvents(); });
    await waitFor(() => expect(client.pageRequests).toHaveLength(1));
    await act(async () => {
      client.pageRequests[0].response.reject(new Error('event page unavailable'));
      await Promise.resolve();
      await loadMore;
    });
    expect(result.current.snapshot?.events).toEqual([first]);
    expect(result.current.snapshot?.eventsError).toBe('event page unavailable');
    expect(result.current.snapshot?.eventsLoading).toBe(false);
  });

  it('reports an unexpected event resource as a page error', async () => {
    const client = new DeferredPanelClient();
    const { value, first } = snapshotWithEventCursor('team', 5);
    const task = value.tasks.items[0]!;
    const { result } = renderHook(() => useTeamSnapshot({ client, teamId: 'team' }));
    await waitFor(() => expect(client.snapshotRequests).toHaveLength(1));
    await act(async () => {
      client.snapshotRequests[0].response.resolve(value);
      await client.snapshotRequests[0].response.promise;
    });
    await waitFor(() => expect(result.current.snapshot?.summaryState).toBe('ready'));
    let loadMore!: Promise<void>;
    act(() => { loadMore = result.current.loadMoreEvents(); });
    await waitFor(() => expect(client.pageRequests).toHaveLength(1));
    await act(async () => {
      client.pageRequests[0].response.resolve({ resource: 'tasks', version: value.version, items: [task], total: 2, nextCursor: null });
      await loadMore;
    });
    expect(result.current.snapshot?.events).toEqual([first]);
    expect(result.current.snapshot?.eventsError).toBe('Unexpected page resource returned for events.');
    expect(result.current.snapshot?.eventsLoading).toBe(false);
  });
});

describe('controlled panel commands', () => {
  it('blocks overlapping commands and refreshes the team selected at completion', async () => {
    const client = new DeferredPanelClient();
    const response = deferred<unknown>();
    client.enqueueCommand(response.promise);
    const refreshTeams = vi.fn();
    const refreshSnapshot = vi.fn(async (_teamId: string) => undefined);
    const onTeamCreated = vi.fn();
    const onTeamArchived = vi.fn();
    const { result, rerender } = renderHook(({ selectedTeamId }: { selectedTeamId: string | null }) =>
      usePanelCommands({ client, selectedTeamId, refreshTeams, refreshSnapshot, onTeamCreated, onTeamArchived }),
    { initialProps: { selectedTeamId: 'team-a' } });

    let first!: Promise<Awaited<ReturnType<typeof result.current.executeCommand>>>;
    act(() => { first = result.current.executeCommand('team.start', mutation('team-a')); });
    expect(result.current.pending).toBe(true);
    const duplicate = await result.current.executeCommand('team.pause', mutation('team-a'));
    expect(duplicate).toEqual({ ok: false, error: { code: 'busy', message: 'Дождитесь завершения текущей команды.' } });
    expect(client.commandCalls).toHaveLength(1);

    rerender({ selectedTeamId: 'team-b' });
    await act(async () => {
      response.resolve({ started: true });
      await first;
    });
    expect(refreshTeams).toHaveBeenCalledTimes(1);
    expect(refreshSnapshot).toHaveBeenCalledWith('team-b');
    expect(result.current.pending).toBe(false);
    expect(onTeamCreated).not.toHaveBeenCalled();
    expect(onTeamArchived).not.toHaveBeenCalled();
  });

  it('runs create/archive callbacks and refreshes the appropriate views only after success', async () => {
    const client = new DeferredPanelClient();
    const refreshTeams = vi.fn();
    const refreshSnapshot = vi.fn(async (_teamId: string) => undefined);
    const onTeamCreated = vi.fn();
    const onTeamArchived = vi.fn();
    const { result } = renderHook(() => usePanelCommands({
      client, selectedTeamId: 'team', refreshTeams, refreshSnapshot, onTeamCreated, onTeamArchived,
    }));

    await act(async () => {
      await result.current.executeCommand('team.create', {
        requestKey: 'create', name: 'New team', projectId: 'project', originThreadId: 'captain', environmentId: 'environment',
      });
    });
    expect(onTeamCreated).toHaveBeenCalledWith('created-team');
    expect(refreshTeams).toHaveBeenCalledTimes(1);
    expect(refreshSnapshot).not.toHaveBeenCalled();

    await act(async () => {
      await result.current.executeCommand('team.archive', mutation('team'));
    });
    expect(onTeamArchived).toHaveBeenCalledTimes(1);
    expect(refreshTeams).toHaveBeenCalledTimes(2);
    expect(refreshSnapshot).toHaveBeenCalledWith('team');
  });

  it('refreshes the selected snapshot after a plan conflict and preserves error details', async () => {
    const client = new DeferredPanelClient();
    const response = deferred<unknown>();
    client.enqueueCommand(response.promise);
    const refreshTeams = vi.fn();
    const refreshSnapshot = vi.fn(async (_teamId: string) => undefined);
    const { result } = renderHook(() => usePanelCommands({
      client, selectedTeamId: 'team', refreshTeams, refreshSnapshot,
      onTeamCreated: vi.fn(), onTeamArchived: vi.fn(),
    }));

    let command!: Promise<Awaited<ReturnType<typeof result.current.executeCommand>>>;
    act(() => { command = result.current.executeCommand('team.start', mutation('team')); });
    await act(async () => {
      response.reject(Object.assign(new Error('plan changed'), { code: 'conflict', details: { planVersion: 2 } }));
      await Promise.resolve();
      await command;
    });

    await expect(command).resolves.toEqual({
      ok: false, error: { code: 'conflict', message: 'plan changed', details: { planVersion: 2 } },
    });
    expect(refreshSnapshot).toHaveBeenCalledWith('team');
    expect(refreshTeams).not.toHaveBeenCalled();
  });
});
