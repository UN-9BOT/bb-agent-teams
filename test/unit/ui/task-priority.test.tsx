// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentTeamsPanel } from '../../../src/ui/index.js';
import { snapshot as makeSnapshot } from '../../fixtures/state.js';
import { fakePanel } from './fakes.js';

afterEach(cleanup);

function renderPriorityEditor(priority: number) {
  const snapshot = makeSnapshot();
  const task = snapshot.tasks.items.find(value => value.id === 'implementation')!;
  task.status = 'pending';
  task.currentAttemptId = null;
  task.attemptCount = 0;
  task.priority = priority;
  const harness = fakePanel({ snapshot, taskDetails: { implementation: {
    description: 'Existing task description', acceptance: ['Unit tests pass'], inputArtifacts: [], writeResource: null,
  } } });
  render(<AgentTeamsPanel client={harness.client} projectId="project" originThreadId="captain-thread" environmentId="environment" width={1200} />);
  return harness;
}

async function openPriorityForm() {
  const graph = await screen.findByRole('region', { name: 'Граф задач' });
  fireEvent.click(within(graph).getByRole('button', { name: /Implement · Фокс/ }));
  const inspector = screen.getByRole('complementary', { name: 'Детали задачи' });
  const loadDetails = within(inspector).queryByRole('button', { name: 'Загрузить данные для редактирования' });
  if (loadDetails) {
    fireEvent.click(loadDetails);
    await waitFor(() => expect(within(inspector).getByRole('button', { name: 'Изменить задачу' })).toBeTruthy());
  }
  fireEvent.click(await within(inspector).findByRole('button', { name: 'Изменить задачу' }));
  return within(inspector).findByRole('form', { name: 'Форма изменения задачи' });
}

describe('signed task priority editing', () => {
  it('emits a supported signed priority edit through the public task editor', async () => {
    const harness = renderPriorityEditor(-1);
    const form = await openPriorityForm();
    const priority = within(form).getByLabelText('Приоритет') as HTMLInputElement;
    expect(priority.value).toBe('-1');
    expect(priority.min).toBe('-100000');
    expect(priority.max).toBe('100000');
    fireEvent.change(priority, { target: { value: '-100000' } });
    fireEvent.submit(form);
    await waitFor(() => expect(harness.client.command).toHaveBeenCalledTimes(1));
    expect(harness.client.command).toHaveBeenCalledWith('plan.apply', expect.objectContaining({
      expectedPlanVersion: 1, update: [{ taskId: 'implementation', priority: -100000 }],
    }));
  });

  it.each([
    ['empty', ''],
    ['below the contract range', '-100001'],
    ['above the contract range', '100001'],
    ['fractional', '-0.5'],
  ])('does not save other edits with a %s priority', async (_label, invalidPriority) => {
    const harness = renderPriorityEditor(-1);
    const form = await openPriorityForm();
    const name = within(form).getByLabelText('Название') as HTMLInputElement;
    fireEvent.change(name, { target: { value: 'A separate name draft' } });
    fireEvent.change(within(form).getByLabelText('Приоритет'), { target: { value: invalidPriority } });
    fireEvent.submit(form);
    expect((await within(form).findByRole('alert')).textContent).toContain('Приоритет');
    expect(name.value).toBe('A separate name draft');
    expect(harness.client.command).not.toHaveBeenCalled();
  });
});
