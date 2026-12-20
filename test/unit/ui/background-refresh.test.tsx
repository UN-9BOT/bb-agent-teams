// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { PanelClient, PanelPageRequest, PanelPageResult, PanelSnapshot } from '../../../src/contracts/index.js';
import { AgentTeamsPanel } from '../../../src/ui/index.js';
import { NOW, snapshot as makeSnapshot, team } from '../../fixtures/state.js';
import { fakePanel } from './fakes.js';

afterEach(cleanup);

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

type TeamListPage = Awaited<ReturnType<PanelClient['list']>>;

function renderPanel(client: Parameters<typeof AgentTeamsPanel>[0]['client'], projectId = 'project') {
  return render(<AgentTeamsPanel client={client} projectId={projectId} originThreadId="captain-thread" environmentId="environment" width={1200} />);
}

function snapshotForTeam(teamId: string, name: string, projectId: string, implementationName: string): PanelSnapshot {
  const value = makeSnapshot();
  value.team = { ...value.team, id: teamId, name, projectId };
  value.tasks.items = value.tasks.items.map(task => task.id === 'implementation' ? { ...task, name: implementationName } : task);
  return value;
}

describe('same-team background snapshot refresh', () => {
  it('keeps the complete graph, selection, and details mounted until version-bound summary pages finish', async () => {
    const initial = makeSnapshot();
    const refreshed = makeSnapshot();
    refreshed.version = { planVersion: 2, eventCursor: 3 };
    const refreshedImplementation = { ...refreshed.tasks.items.find(value => value.id === 'implementation')!, name: 'Implementation refreshed' };
    const refreshedConsumer = { ...refreshed.tasks.items.find(value => value.id === 'consumer')!, name: 'Consumer refreshed', updatedAt: NOW + 1 };
    refreshed.tasks = { items: [refreshedImplementation], total: 2, nextCursor: 'tasks-next' };
    refreshed.counts.tasks = 2;

    const headerResponse = deferred<PanelSnapshot>();
    const taskContinuation = deferred<PanelPageResult>();
    const pageRequests: PanelPageRequest[] = [];
    const harness = fakePanel({ snapshot: initial, page: async input => {
      if (input.resource === 'tasks') pageRequests.push(input);
      if (input.resource === 'tasks' && input.cursor === 'tasks-next') return taskContinuation.promise;
      throw new Error('Unexpected refresh page request.');
    } });
    let snapshotCalls = 0;
    harness.client.snapshot = async () => {
      snapshotCalls += 1;
      return snapshotCalls === 1 ? initial : headerResponse.promise;
    };
    renderPanel(harness.client);

    const graph = await screen.findByRole('region', { name: 'Граф задач' });
    const consumer = within(graph).getByRole('button', { name: /Consumer · Диагност/ });
    fireEvent.click(consumer);
    const inspector = screen.getByRole('complementary', { name: 'Детали задачи' });
    expect(await within(inspector).findByText('Consumer')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Обновить' }));
    await waitFor(() => expect(snapshotCalls).toBe(2));
    await act(async () => {
      headerResponse.resolve(refreshed);
      await headerResponse.promise;
    });
    await waitFor(() => expect(pageRequests).toHaveLength(1));
    expect(pageRequests[0]).toMatchObject({ resource: 'tasks', cursor: 'tasks-next', version: refreshed.version });
    expect(screen.getByRole('region', { name: 'Граф задач' })).toBe(graph);
    expect(graph.querySelector('[data-task-id="consumer"]')).toBe(consumer);
    expect(consumer.isConnected).toBe(true);
    expect(within(inspector).getByText('Consumer')).toBeTruthy();
    expect(screen.queryByText(/Обновляем снимок/)).toBeNull();

    await act(async () => {
      taskContinuation.resolve({ resource: 'tasks', version: refreshed.version, items: [refreshedConsumer], total: 2, nextCursor: null });
      await taskContinuation.promise;
    });
    await waitFor(() => expect(graph.querySelector('[data-task-id="consumer"]')?.getAttribute('aria-label')).toContain('Consumer refreshed'));
    expect(screen.getByRole('region', { name: 'Граф задач' })).toBe(graph);
    const refreshedConsumerNode = graph.querySelector('[data-task-id="consumer"]') as HTMLButtonElement;
    expect(refreshedConsumerNode.getAttribute('aria-label')).toContain('Consumer refreshed');
    expect(refreshedConsumerNode.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('complementary', { name: 'Детали задачи' })).toBe(inspector);
  });

  it('reserves the header status slot and keeps it active until list and snapshot refreshes succeed', async () => {
    const initial = makeSnapshot();
    const refreshed = makeSnapshot();
    refreshed.version = { planVersion: 2, eventCursor: 3 };
    refreshed.tasks.items = refreshed.tasks.items.map(value => value.id === 'implementation' ? { ...value, name: 'Implementation refreshed' } : value);
    const harness = fakePanel({ snapshot: initial });
    const originalList = harness.client.list;
    const listRefresh = deferred<Awaited<ReturnType<typeof harness.client.list>>>();
    const snapshotRefresh = deferred<PanelSnapshot>();
    let listCalls = 0;
    let snapshotCalls = 0;
    harness.client.list = async input => {
      listCalls += 1;
      return listCalls === 1 ? originalList(input) : listRefresh.promise;
    };
    harness.client.snapshot = async () => {
      snapshotCalls += 1;
      return snapshotCalls === 1 ? initial : snapshotRefresh.promise;
    };
    renderPanel(harness.client);

    const graph = await screen.findByRole('region', { name: 'Граф задач' });
    const tabs = screen.getByRole('group', { name: 'Фильтр команд' });
    const active = within(tabs).getByRole('button', { name: 'Активные' });
    const slot = tabs.querySelector('.at-refresh-slot') as HTMLElement | null;
    expect(slot).toBeTruthy();
    expect(slot!.nextElementSibling).toBe(active);
    fireEvent.click(screen.getByRole('button', { name: 'Обновить' }));
    await waitFor(() => { expect(listCalls).toBe(2); expect(snapshotCalls).toBe(2); });
    expect(await within(tabs).findByRole('status', { name: 'Обновление данных' })).toBeTruthy();
    expect(tabs.querySelector('.at-refresh-slot')).toBe(slot);
    expect(within(tabs).getByRole('button', { name: 'Активные' })).toBe(active);
    expect(screen.queryByText(/Обновляем снимок/)).toBeNull();
    expect(screen.getByRole('region', { name: 'Граф задач' })).toBe(graph);

    await act(async () => {
      snapshotRefresh.resolve(refreshed);
      await snapshotRefresh.promise;
    });
    await waitFor(() => expect(graph.querySelector('[data-task-id="implementation"]')?.getAttribute('aria-label')).toContain('Implementation refreshed'));
    expect(within(tabs).getByRole('status', { name: 'Обновление данных' })).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Граф задач' })).toBe(graph);

    await act(async () => {
      listRefresh.resolve({ items: [team(), team({ id: 'archived', name: 'Archived team', status: 'archived' })], nextCursor: null });
      await listRefresh.promise;
    });
    await waitFor(() => expect(within(tabs).queryByRole('status', { name: 'Обновление данных' })).toBeNull());
    expect(tabs.querySelector('.at-refresh-slot')).toBe(slot);
    expect(within(tabs).getByRole('button', { name: 'Активные' })).toBe(active);
  });

  it('clears the compact header status after a refresh error while preserving the last graph', async () => {
    const initial = makeSnapshot();
    const snapshotRefresh = deferred<PanelSnapshot>();
    const harness = fakePanel({ snapshot: initial });
    let snapshotCalls = 0;
    harness.client.snapshot = async () => {
      snapshotCalls += 1;
      return snapshotCalls === 1 ? initial : snapshotRefresh.promise;
    };
    renderPanel(harness.client);
    const graph = await screen.findByRole('region', { name: 'Граф задач' });
    const implementation = graph.querySelector('[data-task-id="implementation"]') as HTMLButtonElement;
    fireEvent.click(screen.getByRole('button', { name: 'Обновить' }));
    await waitFor(() => expect(snapshotCalls).toBe(2));
    expect(await screen.findByRole('status', { name: 'Обновление данных' })).toBeTruthy();
    await act(async () => {
      snapshotRefresh.reject(new Error('temporary snapshot failure'));
      await snapshotRefresh.promise.catch(() => undefined);
    });
    const refreshError = await screen.findByText(/Не удалось загрузить снимок команды/);
    expect(refreshError.textContent).toContain('Не удалось загрузить снимок команды.');
    expect(refreshError.classList.contains('at-refresh-error')).toBe(true);
    expect(screen.queryByRole('status', { name: 'Обновление данных' })).toBeNull();
    expect(screen.queryByText(/Обновляем снимок/)).toBeNull();
    expect(screen.getByRole('region', { name: 'Граф задач' })).toBe(graph);
    expect(graph.querySelector('[data-task-id="implementation"]')).toBe(implementation);
  });

  it('uses the initial loading state while the first real list and snapshot requests are pending', async () => {
    const initial = makeSnapshot();
    const listResponse = deferred<TeamListPage>();
    const snapshotResponse = deferred<PanelSnapshot>();
    const harness = fakePanel({ snapshot: initial });
    let listCalls = 0;
    let snapshotCalls = 0;
    harness.client.list = async () => { listCalls += 1; return listResponse.promise; };
    harness.client.snapshot = async () => { snapshotCalls += 1; return snapshotResponse.promise; };
    renderPanel(harness.client);

    const tabs = screen.getByRole('group', { name: 'Фильтр команд' });
    const slot = tabs.querySelector('.at-refresh-slot') as HTMLElement | null;
    expect(slot).toBeTruthy();
    expect(slot!.nextElementSibling).toBe(within(tabs).getByRole('button', { name: 'Активные' }));
    expect(screen.queryByRole('region', { name: 'Граф задач' })).toBeNull();
    await waitFor(() => expect(listCalls).toBe(1));
    expect(await within(tabs).findByRole('status', { name: 'Обновление данных' })).toBeTruthy();
    expect(screen.getByText('Загружаем команды…')).toBeTruthy();

    await act(async () => {
      listResponse.resolve({ items: [team()], nextCursor: null });
      await listResponse.promise;
    });
    await waitFor(() => expect(snapshotCalls).toBe(1));
    expect(screen.getByText('Загружаем снимок команды…')).toBeTruthy();
    expect(within(tabs).getByRole('status', { name: 'Обновление данных' })).toBeTruthy();

    await act(async () => {
      snapshotResponse.resolve(initial);
      await snapshotResponse.promise;
    });
    const graph = await screen.findByRole('region', { name: 'Граф задач' });
    await waitFor(() => expect(within(tabs).queryByRole('status', { name: 'Обновление данных' })).toBeNull());
    expect(graph.querySelector('[data-task-id="implementation"]')).toBeTruthy();
  });

  it('keeps the graph through reconnect and repeated updates while rejecting an older snapshot response', async () => {
    const initial = snapshotForTeam('team', 'Fox team', 'project', 'Initial implementation');
    const late = snapshotForTeam('team', 'Fox team', 'project', 'Late implementation');
    late.version = { planVersion: 2, eventCursor: 2 };
    const latest = snapshotForTeam('team', 'Fox team', 'project', 'Latest implementation');
    latest.version = { planVersion: 3, eventCursor: 3 };
    const reconnectResponse = deferred<PanelSnapshot>();
    const latestResponse = deferred<PanelSnapshot>();
    const harness = fakePanel({ snapshot: initial });
    let snapshotCalls = 0;
    harness.client.snapshot = async () => {
      snapshotCalls += 1;
      if (snapshotCalls === 1) return initial;
      return snapshotCalls === 2 ? reconnectResponse.promise : latestResponse.promise;
    };
    renderPanel(harness.client);

    const graph = await screen.findByRole('region', { name: 'Граф задач' });
    const implementation = graph.querySelector('[data-task-id="implementation"]') as HTMLButtonElement;
    const tabs = screen.getByRole('group', { name: 'Фильтр команд' });
    act(() => harness.setConnectionState('disconnected'));
    expect(screen.getByText(/Связь прервана/)).toBeTruthy();
    expect(within(tabs).queryByRole('status', { name: 'Обновление данных' })).toBeNull();
    act(() => harness.setConnectionState('connected'));
    await waitFor(() => expect(snapshotCalls).toBe(2));
    expect(within(tabs).getByRole('status', { name: 'Обновление данных' })).toBeTruthy();

    act(() => harness.emit('team', initial.version.eventCursor + 1));
    await waitFor(() => expect(snapshotCalls).toBe(3));
    await act(async () => {
      reconnectResponse.resolve(late);
      await reconnectResponse.promise;
    });
    expect(graph.querySelector('[data-task-id="implementation"]')).toBe(implementation);
    expect(implementation.getAttribute('aria-label')).toContain('Initial implementation');
    expect(within(tabs).getByRole('status', { name: 'Обновление данных' })).toBeTruthy();

    await act(async () => {
      latestResponse.resolve(latest);
      await latestResponse.promise;
    });
    await waitFor(() => expect(implementation.getAttribute('aria-label')).toContain('Latest implementation'));
    await waitFor(() => expect(within(tabs).queryByRole('status', { name: 'Обновление данных' })).toBeNull());
    expect(screen.getByRole('region', { name: 'Граф задач' })).toBe(graph);
    expect(screen.queryByText(/Обновляем снимок/)).toBeNull();
  });

  it('hides the previous graph immediately when switching teams', async () => {
    const firstTeam = team({ id: 'team-a', name: 'Project A team' });
    const secondTeam = team({ id: 'team-b', name: 'Project B team' });
    const firstSnapshot = snapshotForTeam(firstTeam.id, firstTeam.name, 'project', 'Project A task');
    const secondSnapshot = snapshotForTeam(secondTeam.id, secondTeam.name, 'project', 'Project B task');
    const secondResponse = deferred<PanelSnapshot>();
    const harness = fakePanel({ teams: [firstTeam, secondTeam], snapshot: firstSnapshot });
    harness.client.snapshot = async teamId => teamId === firstTeam.id ? firstSnapshot : secondResponse.promise;
    renderPanel(harness.client);

    const firstGraph = await screen.findByRole('region', { name: 'Граф задач' });
    fireEvent.click(screen.getByRole('button', { name: /Project B team/ }));
    expect(screen.queryByRole('region', { name: 'Граф задач' })).toBeNull();
    expect(screen.queryByText('Project A task')).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Project A team' })).toBeNull();
    const tabs = screen.getByRole('group', { name: 'Фильтр команд' });
    expect(await within(tabs).findByRole('status', { name: 'Обновление данных' })).toBeTruthy();

    await act(async () => {
      secondResponse.resolve(secondSnapshot);
      await secondResponse.promise;
    });
    const secondGraph = await screen.findByRole('region', { name: 'Граф задач' });
    expect(secondGraph).not.toBe(firstGraph);
    expect(secondGraph.querySelector('[data-task-id="implementation"]')?.getAttribute('aria-label')).toContain('Project B task');
    expect(screen.queryByText('Project A task')).toBeNull();
  });

  it('hides old-project data and ignores its pending snapshot after a project switch', async () => {
    const firstTeam = team({ id: 'team-a', name: 'Project A team', projectId: 'project-a' });
    const secondTeam = team({ id: 'team-b', name: 'Project B team', projectId: 'project-b' });
    const firstSnapshot = snapshotForTeam(firstTeam.id, firstTeam.name, 'project-a', 'Project A task');
    const lateSnapshot = snapshotForTeam(firstTeam.id, firstTeam.name, 'project-a', 'Late Project A task');
    lateSnapshot.version = { planVersion: 2, eventCursor: 2 };
    const secondSnapshot = snapshotForTeam(secondTeam.id, secondTeam.name, 'project-b', 'Project B task');
    const projectBPage = deferred<TeamListPage>();
    const lateResponse = deferred<PanelSnapshot>();
    const harness = fakePanel({ teams: [firstTeam, secondTeam], snapshot: firstSnapshot });
    let projectBCalls = 0;
    harness.client.list = async input => {
      if (input.projectId === 'project-a') return { items: [firstTeam], nextCursor: null };
      projectBCalls += 1;
      return projectBPage.promise;
    };
    let firstTeamSnapshots = 0;
    harness.client.snapshot = async teamId => {
      if (teamId === firstTeam.id) {
        firstTeamSnapshots += 1;
        return firstTeamSnapshots === 1 ? firstSnapshot : lateResponse.promise;
      }
      return secondSnapshot;
    };
    const view = renderPanel(harness.client, 'project-a');

    const firstGraph = await screen.findByRole('region', { name: 'Граф задач' });
    fireEvent.click(screen.getByRole('button', { name: 'Обновить' }));
    await waitFor(() => expect(firstTeamSnapshots).toBe(2));
    view.rerender(<AgentTeamsPanel client={harness.client} projectId="project-b" originThreadId="captain-thread" environmentId="environment" width={1200} />);
    await waitFor(() => expect(projectBCalls).toBe(1));
    expect(screen.queryByRole('region', { name: 'Граф задач' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Project A team' })).toBeNull();
    const tabs = screen.getByRole('group', { name: 'Фильтр команд' });
    expect(within(tabs).getByRole('status', { name: 'Обновление данных' })).toBeTruthy();

    await act(async () => {
      lateResponse.resolve(lateSnapshot);
      await lateResponse.promise;
    });
    expect(screen.queryByRole('region', { name: 'Граф задач' })).toBeNull();
    expect(screen.queryByText('Late Project A task')).toBeNull();

    await act(async () => {
      projectBPage.resolve({ items: [secondTeam], nextCursor: null });
      await projectBPage.promise;
    });
    const secondGraph = await screen.findByRole('region', { name: 'Граф задач' });
    expect(secondGraph).not.toBe(firstGraph);
    expect(secondGraph.querySelector('[data-task-id="implementation"]')?.getAttribute('aria-label')).toContain('Project B task');
    expect(screen.queryByText('Late Project A task')).toBeNull();
  });

  it('hides the active team graph immediately when the archive filter changes', async () => {
    const activeTeam = team({ id: 'active-team', name: 'Active team', projectId: 'project' });
    const archivedTeam = team({ id: 'archived-team', name: 'Archived team', projectId: 'project', status: 'archived' });
    const activeSnapshot = snapshotForTeam(activeTeam.id, activeTeam.name, 'project', 'Active task');
    const archivedSnapshot = snapshotForTeam(archivedTeam.id, archivedTeam.name, 'project', 'Archived task');
    const archivedPage = deferred<TeamListPage>();
    const harness = fakePanel({ teams: [activeTeam, archivedTeam], snapshot: activeSnapshot });
    harness.client.list = async input => input.archived ? archivedPage.promise : { items: [activeTeam], nextCursor: null };
    harness.client.snapshot = async teamId => teamId === activeTeam.id ? activeSnapshot : archivedSnapshot;
    renderPanel(harness.client);

    await screen.findByRole('region', { name: 'Граф задач' });
    fireEvent.click(screen.getByRole('button', { name: 'Архив' }));
    expect(screen.queryByRole('region', { name: 'Граф задач' })).toBeNull();
    expect(screen.queryByText('Active task')).toBeNull();
    const tabs = screen.getByRole('group', { name: 'Фильтр команд' });
    expect(await within(tabs).findByRole('status', { name: 'Обновление данных' })).toBeTruthy();

    await act(async () => {
      archivedPage.resolve({ items: [archivedTeam], nextCursor: null });
      await archivedPage.promise;
    });
    const archivedGraph = await screen.findByRole('region', { name: 'Граф задач' });
    expect(archivedGraph.querySelector('[data-task-id="implementation"]')?.getAttribute('aria-label')).toContain('Archived task');
    expect(screen.queryByText('Active task')).toBeNull();
  });

  it('keeps the previous complete graph and disables mutations when new summary pages fail', async () => {
    const initial = makeSnapshot();
    const refreshed = makeSnapshot();
    refreshed.version = { planVersion: 2, eventCursor: 3 };
    refreshed.tasks = { items: [{ ...refreshed.tasks.items[0]!, name: 'Partial implementation' }], total: 2, nextCursor: 'tasks-next' };
    const pageFailure = deferred<PanelPageResult>();
    let pageCalls = 0;
    const harness = fakePanel({ snapshot: initial, page: async input => {
      if (input.resource === 'tasks') pageCalls += 1;
      if (input.resource === 'tasks' && input.cursor === 'tasks-next') return pageFailure.promise;
      throw new Error('Unexpected refresh page request.');
    } });
    let snapshotCalls = 0;
    harness.client.snapshot = async () => ++snapshotCalls === 1 ? initial : refreshed;
    renderPanel(harness.client);

    const graph = await screen.findByRole('region', { name: 'Граф задач' });
    const consumer = graph.querySelector('[data-task-id="consumer"]') as HTMLButtonElement;
    fireEvent.click(consumer);
    const inspector = screen.getByRole('complementary', { name: 'Детали задачи' });
    fireEvent.click(screen.getByRole('button', { name: 'Обновить' }));
    await waitFor(() => expect(snapshotCalls).toBe(2));
    await waitFor(() => expect(pageCalls).toBe(1));

    const tabs = screen.getByRole('group', { name: 'Фильтр команд' });
    expect(within(tabs).getByRole('status', { name: 'Обновление данных' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Приостановить' }).hasAttribute('disabled')).toBe(true);
    expect(graph.querySelector('[data-task-id="consumer"]')).toBe(consumer);
    expect(screen.queryByText(/Загружаем граф и состав/)).toBeNull();

    await act(async () => {
      pageFailure.reject(new Error('summary page unavailable'));
      await pageFailure.promise.catch(() => undefined);
    });
    const refreshError = await screen.findByText(/Не удалось загрузить снимок команды/);
    expect(refreshError.textContent).toContain('Не удалось загрузить снимок команды.');
    expect(refreshError.textContent).toContain('summary page unavailable');
    expect(refreshError.classList.contains('at-refresh-error')).toBe(true);
    expect(within(tabs).queryByRole('status', { name: 'Обновление данных' })).toBeNull();
    expect(screen.getByRole('region', { name: 'Граф задач' })).toBe(graph);
    expect(graph.querySelector('[data-task-id="consumer"]')).toBe(consumer);
    expect(screen.getByRole('complementary', { name: 'Детали задачи' })).toBe(inspector);
    expect(screen.getByRole('button', { name: 'Приостановить' }).hasAttribute('disabled')).toBe(true);
  });
});
