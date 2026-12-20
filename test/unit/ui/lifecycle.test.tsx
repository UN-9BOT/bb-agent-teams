// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentTeamsPanel } from '../../../src/ui/index.js';
import { snapshot as makeSnapshot, team } from '../../fixtures/state.js';
import { fakePanel } from './fakes.js';

afterEach(cleanup);

function renderStatus(status: 'draft'|'active'|'paused'|'stopped'|'completed'|'archived', tasksSettled = false) {
  const archivedTeam = team({ status, name: status === 'archived' ? 'Archived team' : 'Fox team' });
  const snapshot = makeSnapshot();
  snapshot.team = archivedTeam;
  if (tasksSettled) snapshot.tasks = { ...snapshot.tasks, items: snapshot.tasks.items.map(task => ({ ...task, status: 'succeeded' })) };
  const harness = fakePanel({ teams: [archivedTeam], snapshot });
  const view = render(<AgentTeamsPanel client={harness.client} projectId="project" originThreadId="captain-thread" environmentId="environment" width={1200} />);
  return { ...harness, ...view };
}

describe('lifecycle and archive read-only behavior', () => {
  it('starts, resumes, completes, and archives only in eligible states', async () => {
    const cases = [
      { status: 'draft' as const, label: 'Запустить', command: 'team.start' as const, confirm: false },
      { status: 'paused' as const, label: 'Продолжить', command: 'team.resume' as const, confirm: false },
      { status: 'active' as const, label: 'Завершить команду', command: 'team.complete' as const, confirm: true, tasksSettled: true },
      { status: 'stopped' as const, label: 'Архивировать', command: 'team.archive' as const, confirm: true },
    ];
    for (const item of cases) {
      const harness = renderStatus(item.status, item.tasksSettled);
      fireEvent.click(await screen.findByRole('button', { name: item.label }));
      if (item.confirm) {
        expect(await screen.findByRole('dialog', { name: 'Подтверждение действия' })).toBeTruthy();
        fireEvent.click(screen.getByRole('button', { name: 'Подтвердить' }));
      }
      await waitFor(() => expect(harness.client.command).toHaveBeenCalledWith(item.command, expect.objectContaining({ teamId: 'team', expectedPlanVersion: 1 })));
      harness.unmount();
    }
  });

  it('shows archived team details and disables all editing and lifecycle actions', async () => {
    const harness = renderStatus('archived');
    fireEvent.click(await screen.findByRole('button', { name: 'Архив' }));
    expect(await screen.findByRole('heading', { name: 'Archived team' })).toBeTruthy();
    expect(screen.getAllByText('В архиве').length).toBeGreaterThan(0);
    expect((await screen.findByLabelText('Сводка задач')).textContent).toContain('0 / 2 задач выполнено');
    expect(await screen.findByRole('region', { name: 'Граф задач' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Запустить' })).toBeNull();
    const graph = screen.getByRole('region', { name: 'Граф задач' });
    fireEvent.click(graph.querySelector('[data-task-id="consumer"]')!);
    expect(screen.getByRole('button', { name: 'Отменить задачу' }).hasAttribute('disabled')).toBe(true);
    expect(harness.client.command).not.toHaveBeenCalled();
  });
});
