// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentTeamsPanel } from '../../../src/ui/index.js';
import { fakePanel } from './fakes.js';

afterEach(cleanup);

function renderPanel(width: number) {
  const { client } = fakePanel();
  const result = render(<AgentTeamsPanel client={client} projectId="project" originThreadId="captain-thread" environmentId="environment" width={width} />);
  return { ...result, client };
}

describe('keyboard and responsive panel navigation', () => {
  it('uses a compact details screen at 420px and returns focus on Escape', async () => {
    const { container } = renderPanel(420);
    const panel = container.querySelector('[aria-label="Agent Teams"]')!;
    const graph = await screen.findByRole('region', { name: 'Граф задач' });
    const task = within(graph).getByRole('button', { name: /Consumer · Диагност/ });
    fireEvent.click(task);
    expect(panel.getAttribute('data-layout')).toBe('narrow');
    expect(panel.getAttribute('data-screen')).toBe('details');
    expect(await screen.findByRole('button', { name: 'Назад к графу' })).toBeTruthy();
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(panel.getAttribute('data-screen')).toBe('overview'));
    await waitFor(() => expect(document.activeElement).toBe(task));
  });

  it('keeps task-list keyboard selection and member/edge inspection available at 1200px', async () => {
    const { container } = renderPanel(1200);
    const panel = container.querySelector('[aria-label="Agent Teams"]')!;
    const toggle = await screen.findByRole('button', { name: /Показать список задач/ });
    expect(screen.queryByRole('list', { name: 'Список задач' })).toBeNull();
    fireEvent.click(toggle);
    const list = screen.getByRole('list', { name: 'Список задач' });
    expect(within(list).getByText(/Диагност/)).toBeTruthy();
    fireEvent.click(within(list).getByRole('button', { name: /Consumer/ }));
    expect(panel.getAttribute('data-layout')).toBe('wide');
    expect(screen.getByRole('complementary', { name: 'Детали задачи' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Отменить задачу' }).hasAttribute('disabled')).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: /Фокс · implementer/ }));
    expect(screen.getByRole('complementary', { name: 'Детали задачи' }).textContent).toContain('Фокс');
    expect(screen.getByRole('region', { name: 'Граф задач' }).querySelector('[data-task-id="implementation"]')?.getAttribute('data-selected-member-match')).toBe('true');

    const edge = screen.getByRole('button', { name: 'Зависимость: Implement → Consumer' });
    fireEvent.focus(edge);
    expect(edge.getAttribute('data-highlighted')).toBe('true');
    fireEvent.keyDown(edge, { key: 'Enter' });
    expect(screen.getByRole('region', { name: 'Детали связи' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Скрыть список задач/ }));
    expect(screen.queryByRole('list', { name: 'Список задач' })).toBeNull();
  });
  it('observes the real width when the host does not supply a width prop', async () => {
    const { client } = fakePanel();
    const { container } = render(<AgentTeamsPanel client={client} projectId="project" originThreadId="captain-thread" environmentId="environment" />);
    const panel = container.querySelector('[aria-label="Agent Teams"]')!;
    expect(panel.getAttribute('data-layout')).toBe('wide');
    panel.getBoundingClientRect = () => ({ width: 420 }) as DOMRect;
    window.dispatchEvent(new Event('resize'));
    await waitFor(() => expect(panel.getAttribute('data-layout')).toBe('narrow'));
  });
});
