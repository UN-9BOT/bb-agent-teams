// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentTeamsPanel } from '../../../src/ui/index.js';
import { snapshot as makeSnapshot } from '../../fixtures/state.js';
import { fakePanel } from './fakes.js';

afterEach(cleanup);

const creationSummaries = new Set(['Создать команду', 'Добавить участника', 'Добавить пакет задач']);
const creationFormNames = new Set(['Создать команду', 'Добавить участника', 'Пакет задач']);

function creationSections(container: HTMLElement) {
  const summaries = Array.from(container.querySelectorAll('summary'))
    .map(summary => summary.textContent?.trim() ?? '')
    .filter(summary => creationSummaries.has(summary));
  const forms = Array.from(container.querySelectorAll('form[aria-label]'))
    .map(form => form.getAttribute('aria-label') ?? '')
    .filter(name => creationFormNames.has(name));
  return { summaries, forms };
}

function renderPanel(client: Parameters<typeof AgentTeamsPanel>[0]['client']) {
  return render(<AgentTeamsPanel client={client} projectId="project" originThreadId="captain-thread" environmentId="environment" width={1200} />);
}

describe('manual creation sections are absent from the panel', () => {
  it('omits all creation disclosures and forms for an empty project', async () => {
    const harness = fakePanel({ teams: [] });
    const view = renderPanel(harness.client);
    expect(await screen.findByText('Команд пока нет.')).toBeTruthy();
    expect(creationSections(view.container)).toEqual({ summaries: [], forms: [] });
    expect(harness.client.command).not.toHaveBeenCalled();
  });

  it('keeps existing editing and lifecycle actions while removing creation sections', async () => {
    const snapshot = makeSnapshot();
    expect(snapshot.permissions.manage).toBe(true);
    const task = snapshot.tasks.items.find(value => value.id === 'implementation')!;
    task.status = 'pending';
    task.currentAttemptId = null;
    task.attemptCount = 0;
    const harness = fakePanel({ snapshot, taskDetails: { implementation: {
      description: 'Existing task description', acceptance: ['Unit tests pass'], inputArtifacts: [], writeResource: null,
    } } });
    const view = renderPanel(harness.client);
    const graph = await screen.findByRole('region', { name: 'Граф задач' });
    expect(creationSections(view.container)).toEqual({ summaries: [], forms: [] });
    expect(screen.getByRole('region', { name: 'Жизненный цикл команды' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Приостановить' })).toBeTruthy();
    expect(harness.client.command).not.toHaveBeenCalled();

    fireEvent.click(within(graph).getByRole('button', { name: /Implement · Фокс/ }));
    const inspector = screen.getByRole('complementary', { name: 'Детали задачи' });
    const loadDetails = within(inspector).queryByRole('button', { name: 'Загрузить данные для редактирования' });
    if (loadDetails) {
      fireEvent.click(loadDetails);
      await waitFor(() => expect(within(inspector).getByRole('button', { name: 'Изменить задачу' })).toBeTruthy());
    }
    fireEvent.click(await within(inspector).findByRole('button', { name: 'Изменить задачу' }));
    const editForm = await within(inspector).findByRole('form', { name: 'Форма изменения задачи' });
    fireEvent.change(within(editForm).getByLabelText('Название'), { target: { value: 'Renamed existing task' } });
    fireEvent.submit(editForm);
    await waitFor(() => expect(harness.client.command).toHaveBeenCalledWith('plan.apply', expect.objectContaining({
      update: [{ taskId: 'implementation', name: 'Renamed existing task' }],
    })));

    fireEvent.click(screen.getByRole('button', { name: 'Приостановить' }));
    await waitFor(() => expect(harness.client.command).toHaveBeenCalledWith('team.pause', expect.objectContaining({ teamId: 'team', expectedPlanVersion: 1 })));
  });
});
