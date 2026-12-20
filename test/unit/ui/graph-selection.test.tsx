// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentTeamsPanel } from '../../../src/ui/index.js';
import { snapshot as makeSnapshot } from '../../fixtures/state.js';
import { fakePanel } from './fakes.js';

afterEach(cleanup);

describe('graph selection and dependency highlighting', () => {
  it('selects an SVG dependency with the keyboard', async () => {
    const snapshot = makeSnapshot();
    snapshot.tasks.items.find(task => task.id === 'consumer')!.waitReasonCode = null;
    const { client } = fakePanel({ snapshot });
    render(<AgentTeamsPanel client={client} projectId="project" originThreadId="captain-thread" environmentId="environment" width={1200} />);
    const graph = await screen.findByRole('region', { name: 'Граф задач' });
    const edge = graph.querySelector('[data-edge-from="implementation"][data-edge-to="consumer"]');
    expect(edge).toBeTruthy();
    fireEvent.keyDown(edge!, { key: 'Enter' });
    expect(screen.getByRole('region', { name: 'Детали связи' })).toBeTruthy();
    expect(screen.getByText('implementation → consumer')).toBeTruthy();
  });
  it('highlights an inspector dependency and closes when the selected node is toggled', async () => {
    const { client } = fakePanel();
    render(<AgentTeamsPanel client={client} projectId="project" originThreadId="captain-thread" environmentId="environment" width={1200} />);
    const graph = await screen.findByRole('region', { name: 'Граф задач' });
    const consumer = within(graph).getByRole('button', { name: /Consumer · Диагност/ });
    fireEvent.click(consumer);
    const inspector = screen.getByRole('complementary', { name: 'Детали задачи' });
    fireEvent.focus(within(inspector).getByRole('button', { name: 'Implement' }));
    const edge = graph.querySelector('[data-edge-from="implementation"][data-edge-to="consumer"]');
    expect(edge?.getAttribute('data-highlighted')).toBe('true');
    fireEvent.click(consumer);
    expect(screen.queryByRole('complementary', { name: 'Детали задачи' })).toBeNull();
  });
  it('opens review gate details from its graph node', async () => {
    const snapshot = makeSnapshot();
    snapshot.gates = { items: [{ id: 'review-gate', implementationTaskId: 'implementation', reviewerId: 'reviewer', status: 'waiting', currentRoundId: 'round', maxRepairRounds: 1, repairRoundCount: 0 }], total: 1, nextCursor: null };
    snapshot.counts = { ...snapshot.counts, gates: 1 };
    const { client } = fakePanel({ snapshot });
    render(<AgentTeamsPanel client={client} projectId="project" originThreadId="captain-thread" environmentId="environment" width={1200} />);
    const graph = await screen.findByRole('region', { name: 'Граф задач' });
    fireEvent.click(within(graph).getByRole('button', { name: 'Шлюз ревью · waiting' }));
    const inspector = screen.getByRole('region', { name: 'Детали шлюза ревью' });
    expect(inspector.textContent).toContain('Раунд: round');
    expect(within(inspector).getByRole('button', { name: 'Открыть реализацию' })).toBeTruthy();
  });
});
