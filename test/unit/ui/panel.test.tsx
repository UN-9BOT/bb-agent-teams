// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentTeamsPanel } from '../../../src/ui/index.js';
import { NOW, snapshot as makeSnapshot, task } from '../../fixtures/state.js';
import { fakePanel } from './fakes.js';

afterEach(cleanup);

describe('AgentTeamsPanel', () => {
  it('shows the selected team and its task summary after loading', async () => {
    const { client } = fakePanel();
    render(<AgentTeamsPanel client={client} projectId="project" originThreadId="captain-thread" environmentId="environment" width={1200} />);

    expect(await screen.findByRole('heading', { name: 'Fox team' })).toBeTruthy();
    expect((await screen.findByLabelText('Сводка задач')).textContent).toContain('0 / 2 задач выполнено');
  });

  it('shows the empty-graph message only after the task summary confirms zero tasks', async () => {
    const snapshot = makeSnapshot();
    snapshot.tasks.items = [];
    snapshot.tasks.total = 0;
    snapshot.counts.tasks = 0;
    const { client } = fakePanel({ snapshot });
    render(<AgentTeamsPanel client={client} projectId="project" originThreadId="captain-thread" environmentId="environment" width={1200} />);
    const graph = await screen.findByRole('region', { name: 'Граф задач' });
    expect(graph.textContent).toContain('В этой команде пока нет задач.');
  });

  it('refreshes a cursor gap without losing task selection or stable layout', async () => {
    const harness = fakePanel();
    render(<AgentTeamsPanel client={harness.client} projectId="project" originThreadId="captain-thread" environmentId="environment" width={1200} />);
    const graph = await screen.findByRole('region', { name: 'Граф задач' });
    const consumer = within(graph).getByRole('button', { name: /Consumer · Диагност/ });
    const originalPosition = consumer.getAttribute('data-position');
    fireEvent.click(consumer);
    expect(await screen.findByRole('heading', { name: 'Детали задачи' })).toBeTruthy();

    const refreshed = makeSnapshot();
    refreshed.version.eventCursor = 3;
    refreshed.tasks.items.push({ ...refreshed.tasks.items[0]!, id: 'diagnostic', name: 'Independent diagnosis', memberId: 'fox', status: 'pending', currentAttemptId: null, waitReasonCode: null, dependencyCount: 0, attemptCount: 0, gateId: null, reviewRoundId: null, resultOutcome: null, reviewVerdict: null, updatedAt: NOW + 1 });
    refreshed.tasks.total += 1;
    refreshed.counts.tasks += 1;
    harness.setSnapshot(refreshed);
    harness.emit('team', 4);

    await waitFor(() => expect(graph.querySelector('[data-task-id="diagnostic"]')).toBeTruthy());
    const added = graph.querySelector('[data-task-id="diagnostic"]') as HTMLButtonElement;
    const afterRefresh = within(screen.getByRole('region', { name: 'Граф задач' })).getByRole('button', { name: /Consumer · Диагност/ });
    expect(added).toBeTruthy();
    expect(afterRefresh.getAttribute('data-position')).toBe(originalPosition);
    expect(within(screen.getByRole('complementary', { name: 'Детали задачи' })).getByText('dependency')).toBeTruthy();
  });
});
