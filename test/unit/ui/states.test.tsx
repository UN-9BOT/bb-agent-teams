// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PanelSnapshot } from '../../../src/contracts/index.js';
import { AgentTeamsPanel } from '../../../src/ui/index.js';
import { snapshot as makeSnapshot } from '../../fixtures/state.js';
import { fakePanel } from './fakes.js';

afterEach(cleanup);

function props(client: ReturnType<typeof fakePanel>['client']) {
  return { client, projectId: 'project', originThreadId: 'captain-thread', environmentId: 'environment', width: 1200 };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

describe('panel connection states', () => {
  it('distinguishes loading from an empty teams list', async () => {
    const request = deferred<{ items: []; nextCursor: null }>();
    const harness = fakePanel();
    harness.client.list = vi.fn(() => request.promise);
    render(<AgentTeamsPanel {...props(harness.client)} />);
    expect(screen.getByText('Загружаем команды…')).toBeTruthy();
    await act(async () => request.resolve({ items: [], nextCursor: null }));
    expect(await screen.findByText('Команд пока нет.')).toBeTruthy();
  });

  it('shows a recoverable error separately from forbidden access', async () => {
    const disconnected = fakePanel({ listFailure: new Error('offline') });
    const first = render(<AgentTeamsPanel {...props(disconnected.client)} />);
    expect((await screen.findByRole('alert')).textContent).toContain('Не удалось загрузить список команд');
    first.unmount();
    const forbidden = fakePanel({ listFailure: Object.assign(new Error('access denied'), { code: 'forbidden' }) });
    render(<AgentTeamsPanel {...props(forbidden.client)} />);
    expect((await screen.findByRole('alert')).textContent).toContain('Нет доступа');
  });

  it('keeps the last confirmed snapshot marked stale after a disconnect', async () => {
    const harness = fakePanel();
    render(<AgentTeamsPanel {...props(harness.client)} />);
    const graph = await screen.findByRole('region', { name: 'Граф задач' });
    fireEvent.click(graph.querySelector('[data-task-id="consumer"]')!);
    act(() => harness.setConnectionState('disconnected'));
    harness.setSnapshotFailure(new Error('socket closed'));
    act(() => harness.emit('team', 2));
    expect(await screen.findByText(/Связь прервана — показан последний подтверждённый снимок/)).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Граф задач' })).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Граф задач' }).querySelector('[data-task-id="consumer"]')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Отменить задачу' }).hasAttribute('disabled')).toBe(true);
  });

  it('does not let an older async snapshot overwrite a newer response', async () => {
    const harness = fakePanel();
    const older = deferred<PanelSnapshot>();
    const initial = makeSnapshot();
    const current = makeSnapshot();
    current.version.eventCursor = 3;
    current.tasks.items[1]!.name = 'Latest response';
    const stale = makeSnapshot();
    stale.version.eventCursor = 2;
    stale.tasks.items[1]!.name = 'Stale response';
    let calls = 0;
    harness.client.snapshot = vi.fn(async () => {
      calls += 1;
      if (calls === 1) return initial;
      if (calls === 2) return older.promise;
      return current;
    });
    render(<AgentTeamsPanel {...props(harness.client)} />);
    expect(await screen.findByRole('region', { name: 'Граф задач' })).toBeTruthy();
    await act(async () => harness.emit('team', 2));
    await waitFor(() => expect(calls).toBe(2));
    await act(async () => harness.emit('team', 3));
    const graph = screen.getByRole('region', { name: 'Граф задач' });
    await waitFor(() => expect(graph.querySelector('[data-task-id="consumer"]')?.getAttribute('aria-label')).toContain('Latest response'));
    await act(async () => older.resolve(stale));
    expect(graph.querySelector('[data-task-id="consumer"]')?.getAttribute('aria-label')).toContain('Latest response');
    expect(graph.querySelector('[data-task-id="consumer"]')?.getAttribute('aria-label')).not.toContain('Stale response');
  });
});
