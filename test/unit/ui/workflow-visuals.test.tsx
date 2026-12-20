// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { TaskSummary } from '../../../src/contracts/index.js';
import { AgentTeamsPanel } from '../../../src/ui/index.js';
import { snapshot as makeSnapshot } from '../../fixtures/state.js';
import { fakePanel } from './fakes.js';

afterEach(cleanup);

function renderPanel(snapshot = makeSnapshot(), width = 1200) {
  const { client } = fakePanel({ snapshot });
  return render(<AgentTeamsPanel client={client} projectId="project" originThreadId="captain-thread" environmentId="environment" width={width} />);
}

describe('Workflow Graph visual parity', () => {
  it('presents a pending start as an ordinary wait instead of an error', async () => {
    const snapshot = makeSnapshot();
    snapshot.tasks.items[0]!.status = 'dispatching';
    snapshot.tasks.items[0]!.waitReasonCode = 'awaiting_start';
    renderPanel(snapshot);
    const graph = await screen.findByRole('region', { name: 'Граф задач' });
    const wait = graph.querySelector('[data-task-id="implementation"] .at-node-wait');
    expect(wait?.textContent).toBe('Ожидается подтверждение запуска');
    expect(wait?.getAttribute('data-wait-tone')).toBe('neutral');
  });
  it('uses compact cards and column spacing without changing dependency topology', async () => {
    renderPanel();
    const graph = await screen.findByRole('region', { name: 'Граф задач' });
    const implementation = within(graph).getByRole('button', { name: /Implement · Фокс/ });
    const consumer = within(graph).getByRole('button', { name: /Consumer · Диагност/ });

    expect(implementation.style.width).toBe('180px');
    expect(implementation.style.minHeight).toBe('108px');
    expect(consumer.style.left).toBe('216px');
    expect(graph.querySelector('[data-edge-from="implementation"][data-edge-to="consumer"]')).toBeTruthy();
  });

  it('keeps task status semantics in labeled tone badges, including cancelled and unknown as neutral', async () => {
    const snapshot = makeSnapshot();
    const template = snapshot.tasks.items[0];
    snapshot.tasks.items.push(
      { ...template, id: 'success-task', name: 'Success task', status: 'succeeded', currentAttemptId: null },
      { ...template, id: 'failed-task', name: 'Failed task', status: 'failed', currentAttemptId: null },
      { ...template, id: 'cancelled-task', name: 'Cancelled task', status: 'cancelled', currentAttemptId: null },
      { ...template, id: 'unknown-task', name: 'Unknown task', status: 'unknown' as TaskSummary['status'], currentAttemptId: null },
    );
    snapshot.tasks.total = snapshot.tasks.items.length;
    snapshot.counts.tasks = snapshot.tasks.items.length;
    renderPanel(snapshot);
    const graph = await screen.findByRole('region', { name: 'Граф задач' });

    const implementation = within(graph).getByRole('button', { name: /Implement · Фокс/ });
    expect(implementation.querySelector('[data-status-tone="active"]')?.textContent).toContain('В работе');
    const succeeded = graph.querySelector('[data-task-id="success-task"] [data-status-tone="success"]');
    expect(succeeded?.getAttribute('style')).toContain('var(--success, #24a36a)');
    const failed = graph.querySelector('[data-task-id="failed-task"]')!;
    expect(failed.querySelector('[data-status-tone="error"]')?.textContent).toContain('Ошибка');
    const cancelled = graph.querySelector('[data-task-id="cancelled-task"]')!;
    expect(cancelled.querySelector('[data-status-tone="neutral"]')?.textContent).toContain('Отменена');
    const unknown = graph.querySelector('[data-task-id="unknown-task"]')!;
    expect(unknown.querySelector('[data-status-tone="neutral"]')?.textContent).toContain('Статус уточняется');
  });

  it('preserves selected-card contrast, incoming/outgoing colors, and one participant accent across graph, roster, and inspector', async () => {
    renderPanel();
    const graph = await screen.findByRole('region', { name: 'Граф задач' });
    const implementation = within(graph).getByRole('button', { name: /Implement · Фокс/ });
    const consumer = within(graph).getByRole('button', { name: /Consumer · Диагност/ });
    const edge = graph.querySelector('[data-edge-from="implementation"][data-edge-to="consumer"]') as SVGPathElement;
    const graphMemberName = implementation.querySelector('.at-member-name');

    expect(graphMemberName?.getAttribute('data-member-tone')).toBe('#54a5ff');
    expect(graphMemberName?.getAttribute('style')).toContain('border-bottom: 2px solid');
    fireEvent.click(implementation);
    expect(implementation.getAttribute('aria-pressed')).toBe('true');
    expect(implementation.getAttribute('style')).toContain('inset 4px 0');
    expect(edge.getAttribute('data-dependency-direction')).toBe('outgoing');
    expect(edge.getAttribute('stroke')).toContain('#39c9b6');

    const taskInspector = screen.getByRole('complementary', { name: 'Детали задачи' });
    const taskAssignee = taskInspector.querySelector('.at-member-name');
    expect(taskAssignee?.getAttribute('data-member-tone')).toBe(graphMemberName?.getAttribute('data-member-tone'));

    fireEvent.click(consumer);
    expect(edge.getAttribute('data-dependency-direction')).toBe('incoming');
    expect(edge.getAttribute('stroke')).toContain('#ba8df5');

    const roster = screen.getByRole('region', { name: 'Состав команды' });
    const memberRow = roster.querySelector('li[data-member-id="fox"]')!;
    const rosterMemberName = memberRow.querySelector('.at-member-name');
    expect(rosterMemberName?.getAttribute('data-member-tone')).toBe(graphMemberName?.getAttribute('data-member-tone'));
    expect(rosterMemberName?.getAttribute('style')).toContain('border-bottom: 2px solid');
    fireEvent.click(within(roster).getByRole('button', { name: /Фокс/ }));
    const memberInspector = screen.getByRole('complementary', { name: 'Детали задачи' });
    const inspectorMemberName = within(memberInspector).getByRole('heading', { name: 'Фокс' }).querySelector('.at-member-name');
    expect(inspectorMemberName?.getAttribute('data-member-tone')).toBe(graphMemberName?.getAttribute('data-member-tone'));
    expect(inspectorMemberName?.getAttribute('style')).toContain('border-bottom: 2px solid');
  });

  it('uses a compact vertical roster and the reference wide/narrow panel proportions', async () => {
    const { container } = renderPanel();
    const roster = await screen.findByRole('region', { name: 'Состав команды' });
    expect(roster.querySelector('.at-roster-header')?.textContent).toContain('Команда · 3');
    expect(roster.querySelector('.at-roster-header')?.textContent).toContain('0/2 задач');
    expect(roster.querySelector('ul')?.getAttribute('data-layout')).toBe('rows');
    const foxRow = roster.querySelector('li[data-member-id="fox"]') as HTMLElement;
    expect(foxRow.querySelector('[data-status-tone="active"]')?.textContent).toContain('busy');
    expect(foxRow.querySelector('.at-roster-count')?.textContent).toBe('0/1');
    expect(within(foxRow).getByRole('button', { name: /model · thinking: medium/ })).toBeTruthy();
    expect(within(foxRow).getByRole('button', { name: 'Открыть тред' })).toBeTruthy();

    const stylesheet = container.querySelector('style')?.textContent ?? '';
    expect(stylesheet).toContain('--at-bg:var(--background,#fff)');
    expect(stylesheet).toContain('--at-fg:var(--foreground,#202124)');
    expect(stylesheet).toContain('.at-panel .at-workarea{flex:3 1 420px;min-width:0}');
    expect(stylesheet).toContain('.at-panel .at-inspector{flex:1 1 250px;min-width:250px;');
    expect(stylesheet).toContain('.at-roster ul{display:grid;grid-template-columns:minmax(0,1fr);gap:0');
    expect(stylesheet).toContain('.at-status-badge{');
    expect(stylesheet).toContain('prefers-reduced-motion:reduce');

    cleanup();
    const { container: narrowContainer } = renderPanel(makeSnapshot(), 420);
    expect(narrowContainer.querySelector('.at-panel')?.getAttribute('data-layout')).toBe('narrow');
    const narrowStylesheet = narrowContainer.querySelector('style')?.textContent ?? '';
    expect(narrowStylesheet).toContain('.at-panel[data-layout=narrow] .at-workspace,.at-panel[data-layout=narrow] .at-workspace[data-inspector=open]{display:block}');
    expect(await screen.findByRole('region', { name: 'Состав команды' })).toBeTruthy();
  });
});
