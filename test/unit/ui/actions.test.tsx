// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Artifact, DecisionSummary, PanelClient, PanelPageRequest, PanelPageResult, TeamEventSummary } from '../../../src/contracts/index.js';
import { AgentTeamsPanel } from '../../../src/ui/index.js';
import { NOW, snapshot as makeSnapshot } from '../../fixtures/state.js';
import { fakePanel } from './fakes.js';

afterEach(cleanup);

function renderPanel(options: Parameters<typeof fakePanel>[0] = {}) {
  const harness = fakePanel(options);
  render(<AgentTeamsPanel client={harness.client} projectId="project" originThreadId="captain-thread" environmentId="environment" width={1200} />);
  return harness;
}

function detailData(description: string, inputArtifacts: Artifact[] = [], writeResource: string | null = '/project/fox') {
  return { description, acceptance: ['Unit tests pass'], inputArtifacts, writeResource };
}

async function openTaskEditor(inspector: HTMLElement) {
  const loadButton = within(inspector).queryByRole('button', { name: 'Загрузить данные для редактирования' });
  if (loadButton) {
    fireEvent.click(loadButton);
    await waitFor(() => expect(within(inspector).getByRole('button', { name: 'Изменить задачу' })).toBeTruthy());
  }
  fireEvent.click(await within(inspector).findByRole('button', { name: 'Изменить задачу' }));
  return within(inspector).findByRole('form', { name: 'Форма изменения задачи' });
}

async function openImplementationTaskEditor(inputArtifacts: Artifact[] = []) {
  const snapshot = makeSnapshot();
  const task = snapshot.tasks.items.find(value => value.id === 'implementation')!;
  task.status = 'pending';
  task.currentAttemptId = null;
  task.attemptCount = 0;
  const harness = renderPanel({ snapshot, taskDetails: { implementation: detailData('Implement the change', inputArtifacts) } });
  const graph = await screen.findByRole('region', { name: 'Граф задач' });
  fireEvent.click(within(graph).getByRole('button', { name: /Implement · Фокс/ }));
  const inspector = screen.getByRole('complementary', { name: 'Детали задачи' });
  return { harness, form: await openTaskEditor(inspector) };
}

describe('team command workflows', () => {

  it('shows the newest journal events first and loads older events below them', async () => {
    const snapshot = makeSnapshot();
    const base = snapshot.events.items[0]!;
    const newest = { ...base, id: 'newest', sequence: 3, summaryPreview: 'Newest event' };
    const middle = { ...base, id: 'middle', sequence: 2, summaryPreview: 'Middle event' };
    const oldest = { ...base, id: 'oldest', sequence: 1, summaryPreview: 'Oldest event' };
    snapshot.events = { items: [newest, middle], total: 3, nextCursor: 'older-events' };
    snapshot.counts.events = 3;
    const page = vi.fn(async (input: PanelPageRequest): Promise<PanelPageResult> => {
      if (input.resource === 'events' && input.cursor === 'older-events' && input.eventOrder === 'newest') return { resource: 'events', version: input.version, items: [oldest], total: 3, nextCursor: null };
      throw new Error('Unexpected page request');
    });
    renderPanel({ snapshot, page });
    const journal = await screen.findByRole('region', { name: 'Журнал команды' });
    await waitFor(() => expect(journal.textContent).toContain('Newest event'));
    fireEvent.click(within(journal).getByRole('button', { name: 'Загрузить ещё события' }));
    await waitFor(() => expect(journal.textContent).toContain('Oldest event'));
    const items = within(journal).getAllByRole('listitem');
    expect(items.map(item => item.textContent)).toEqual([
      expect.stringContaining('Newest event'), expect.stringContaining('Middle event'), expect.stringContaining('Oldest event'),
    ]);
  });

  it('loads an answered decision response only when requested', async () => {
    const snapshot = makeSnapshot();
    const decision: DecisionSummary = { id: 'answered', taskId: null, memberId: 'diagnostician', status: 'answered', questionPreview: 'Choose a path', hasDetails: true, createdAt: NOW, answeredAt: NOW + 1000 };
    snapshot.decisions = { items: [decision], total: 1, nextCursor: null };
    snapshot.counts.decisions = 1;
    const page: PanelClient['page'] = async (input: PanelPageRequest): Promise<PanelPageResult> => {
      if (input.resource === 'decisionDetail' && input.field === 'answer') return { resource: 'decisionDetail', version: snapshot.version, items: [{ field: 'answer', value: { text: 'B', offsetBytes: 0, totalBytes: 1 } }], total: 1, nextCursor: null };
      throw new Error('Unexpected non-answer detail page.');
    };
    const pageMock = vi.fn(page);
    renderPanel({ snapshot, page: pageMock });
    const decisions = await screen.findByRole('region', { name: 'Решения' });
    fireEvent.click(within(decisions).getByText('История решений (1)', { selector: 'summary' }));
    expect(within(decisions).queryByRole('form', { name: 'Ответить на решение answered' })).toBeNull();
    expect(pageMock).not.toHaveBeenCalled();
    fireEvent.click(within(decisions).getByRole('button', { name: 'Загрузить текст ответа' }));
    expect(await within(decisions).findByText('B')).toBeTruthy();
    expect(pageMock).toHaveBeenCalledWith({ teamId: 'team', version: snapshot.version, resource: 'decisionDetail', decisionId: 'answered', field: 'answer' });
  });
  it('confirms destructive lifecycle actions and sends versioned pause/stop mutations', async () => {
    const harness = renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Приостановить' }));
    await waitFor(() => expect(harness.client.command).toHaveBeenCalledWith('team.pause', expect.objectContaining({ teamId: 'team', expectedPlanVersion: 1 })));
    fireEvent.click(screen.getByRole('button', { name: 'Остановить' }));
    expect(await screen.findByRole('dialog', { name: 'Подтверждение действия' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Отмена' }));
    expect(harness.client.command).not.toHaveBeenCalledWith('team.stop', expect.anything());
    fireEvent.click(screen.getByRole('button', { name: 'Остановить' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Подтвердить' }));
    await waitFor(() => expect(harness.client.command).toHaveBeenCalledWith('team.stop', expect.objectContaining({ teamId: 'team', expectedPlanVersion: 1, requestKey: expect.any(String) })));
  });

  it('preserves task drafts and refreshes the authoritative plan after CAS conflict', async () => {
    const snapshot = makeSnapshot();
    snapshot.tasks.items[1]!.status = 'pending';
    const harness = renderPanel({ snapshot, taskDetails: { consumer: detailData('Consumer baseline', [], null) }, commandFailure: Object.assign(new Error('Plan version changed'), { code: 'conflict', details: { planVersion: 2 } }) });
    await screen.findByRole('region', { name: 'Граф задач' });
    fireEvent.click(within(screen.getByRole('region', { name: 'Граф задач' })).getByRole('button', { name: /Consumer · Диагност/ }));
    const inspector = screen.getByRole('complementary', { name: 'Детали задачи' });
    const form = await openTaskEditor(inspector);
    fireEvent.change(within(form).getByLabelText('Название'), { target: { value: 'Draft retained' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Сохранить правки' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect((within(form).getByLabelText('Название') as HTMLInputElement).value).toBe('Draft retained');
    await waitFor(() => expect(harness.client.command).toHaveBeenCalledWith('plan.apply', expect.objectContaining({
      expectedPlanVersion: 1, add: [], update: [expect.objectContaining({ taskId: 'consumer', name: 'Draft retained' })],
    })));
    const firstCall = (harness.client.command as unknown as { mock: { calls: [string, { requestKey: string }][] } }).mock.calls[0];
    harness.setCommandFailure(null);
    await waitFor(() => expect((within(form).getByRole('button', { name: 'Сохранить правки' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(within(form).getByRole('button', { name: 'Сохранить правки' }));
    await waitFor(() => expect((harness.client.command as unknown as { mock: { calls: unknown[] } }).mock.calls).toHaveLength(2));
    const secondCall = (harness.client.command as unknown as { mock: { calls: [string, { requestKey: string }][] } }).mock.calls[1];
    expect(secondCall[1].requestKey).not.toBe(firstCall[1].requestKey);
  });

  it('answers a decision from lazy options and filters summary events', async () => {
    const snapshot = makeSnapshot();
    const decision: DecisionSummary = { id: 'decision', taskId: 'consumer', memberId: 'diagnostician', status: 'open', questionPreview: 'Choose a path', hasDetails: true, createdAt: NOW, answeredAt: null };
    snapshot.decisions = { items: [decision], total: 1, nextCursor: null };
    snapshot.counts.decisions = 1;
    const event: TeamEventSummary = { id: 'other', sequence: 2, subjectId: 'consumer', memberId: 'diagnostician', type: 'result', summaryPreview: 'Consumer updated', summaryTruncated: false, createdAt: NOW + 1 };
    snapshot.events.items.push(event); snapshot.events.total += 1; snapshot.counts.events += 1; snapshot.version.eventCursor = 2;
    const page: PanelClient['page'] = async (input: PanelPageRequest): Promise<PanelPageResult> => {
      if (input.resource === 'decisionDetail' && input.field === 'question') return { resource: 'decisionDetail', version: snapshot.version, items: [{ field: 'question', value: { text: 'Choose a path', offsetBytes: 0, totalBytes: 13 } }], total: 1, nextCursor: null };
      if (input.resource === 'decisionDetail' && input.field === 'reason') return { resource: 'decisionDetail', version: snapshot.version, items: [{ field: 'reason', value: { text: 'Two safe options', offsetBytes: 0, totalBytes: 16 } }], total: 1, nextCursor: null };
      if (input.resource === 'decisionDetail' && input.field === 'options' && input.cursor === undefined) return { resource: 'decisionDetail', version: snapshot.version, items: [{ field: 'options', index: 0, value: 'A' }, { field: 'options', index: 1, value: 'B' }], total: 3, nextCursor: 'options-next' };
      if (input.resource === 'decisionDetail' && input.field === 'options' && input.cursor === 'options-next') return { resource: 'decisionDetail', version: snapshot.version, items: [{ field: 'options', index: 2, value: 'C' }], total: 3, nextCursor: null };
      throw new Error('Unexpected decision detail page.');
    };
    const pageMock = vi.fn(page);
    const harness = renderPanel({ snapshot, page: pageMock });
    const decisions = await screen.findByRole('region', { name: 'Решения' });
    const decisionForm = await within(decisions).findByRole('form', { name: 'Ответить на решение decision' });
    expect(pageMock).not.toHaveBeenCalled();
    fireEvent.click(within(decisions).getByRole('button', { name: 'Загрузить детали решения' }));
    fireEvent.click(await within(decisionForm).findByRole('button', { name: 'Загрузить ещё варианты' }));
    const continueOption = await within(decisionForm).findByRole('button', { name: 'C' });
    fireEvent.click(continueOption);
    const operatorText = '  c  ';
    fireEvent.change(within(decisionForm).getByLabelText('Ваш ответ'), { target: { value: operatorText } });
    expect(continueOption.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(within(decisionForm).getByRole('button', { name: 'Отправить ответ' }));
    await waitFor(() => expect(harness.client.command).toHaveBeenCalledWith('decision.answer', expect.objectContaining({ decisionId: 'decision', answer: operatorText, teamId: 'team' })));
    expect(pageMock).toHaveBeenCalledTimes(4);
    expect(pageMock).toHaveBeenCalledWith({ teamId: 'team', version: snapshot.version, resource: 'decisionDetail', decisionId: 'decision', field: 'options', cursor: 'options-next' });
    const journal = screen.getByRole('region', { name: 'Журнал команды' });
    fireEvent.change(within(journal).getByLabelText('Фильтр журнала: задача'), { target: { value: 'consumer' } });
    expect(journal.textContent).toContain('Consumer updated');
    expect(journal.textContent).not.toContain('Result received');
    fireEvent.change(within(journal).getByLabelText('Фильтр журнала: участник'), { target: { value: 'diagnostician' } });
    expect(journal.textContent).toContain('Consumer updated');
    expect(journal.textContent).not.toContain('Result received');
  });
  it('reloads stale event details before using their cursor', async () => {
    const snapshot = makeSnapshot();
    snapshot.events.items[0]!.summaryTruncated = true;
    let pageVersion = snapshot.version;
    const first = 'First segment ';
    const second = 'and continuation';
    const totalBytes = new TextEncoder().encode(first + second).length;
    const page: PanelClient['page'] = async (input: PanelPageRequest): Promise<PanelPageResult> => {
      if (input.resource === 'eventDetail' && input.field === 'summary' && input.cursor === undefined) return { resource: 'eventDetail', version: pageVersion, items: [{ field: 'summary', value: { text: first, offsetBytes: 0, totalBytes } }], total: 1, nextCursor: 'event-next' };
      if (input.resource === 'eventDetail' && input.field === 'summary' && input.cursor === 'event-next') return { resource: 'eventDetail', version: pageVersion, items: [{ field: 'summary', value: { text: second, offsetBytes: new TextEncoder().encode(first).length, totalBytes } }], total: 1, nextCursor: null };
      throw new Error('Unexpected non-event-detail page.');
    };
    const pageMock = vi.fn(page);
    const harness = renderPanel({ snapshot, page: pageMock });
    const journal = await screen.findByRole('region', { name: 'Журнал команды' });
    expect(pageMock).not.toHaveBeenCalled();
    fireEvent.click(within(journal).getByRole('button', { name: 'Прочитать полное событие' }));
    expect(await within(journal).findByText(content => content.includes('First segment'))).toBeTruthy();
    expect(pageMock).toHaveBeenCalledWith({ teamId: 'team', version: snapshot.version, resource: 'eventDetail', eventId: 'event', field: 'summary' });

    const refreshed = makeSnapshot();
    refreshed.version.planVersion = 2; refreshed.version.eventCursor = 2;
    refreshed.events.items[0]!.summaryTruncated = true;
    pageVersion = refreshed.version;
    harness.setSnapshot(refreshed); harness.emit('team', 3);
    expect(await within(journal).findByText(/предыдущей версии/)).toBeTruthy();
    expect(within(journal).queryByRole('button', { name: 'Показать продолжение события' })).toBeNull();
    expect(pageMock).toHaveBeenCalledTimes(1);

    fireEvent.click(within(journal).getByRole('button', { name: 'Перезагрузить полное событие' }));
    expect(await within(journal).findByText(content => content.includes('First segment'))).toBeTruthy();
    expect(pageMock).toHaveBeenCalledTimes(2);
    fireEvent.click(within(journal).getByRole('button', { name: 'Показать продолжение события' }));
    expect(await within(journal).findByText(content => content.includes(first + second))).toBeTruthy();
    expect(pageMock).toHaveBeenCalledWith({ teamId: 'team', version: refreshed.version, resource: 'eventDetail', eventId: 'event', field: 'summary', cursor: 'event-next' });
  });

  it('updates a pending task through its inspector editor', async () => {
    const snapshot = makeSnapshot();
    snapshot.tasks.items[0]!.status = 'pending';
    snapshot.tasks.items[0]!.currentAttemptId = null;
    snapshot.tasks.items[0]!.attemptCount = 0;
    const harness = renderPanel({ snapshot, taskDetails: { implementation: detailData('Implement the change') } });
    const graph = await screen.findByRole('region', { name: 'Граф задач' });
    fireEvent.click(within(graph).getByRole('button', { name: /Implement · Фокс/ }));
    const inspector = screen.getByRole('complementary', { name: 'Детали задачи' });
    const form = await openTaskEditor(inspector);
    fireEvent.change(within(form).getByLabelText('Название'), { target: { value: 'Renamed implementation' } });
    fireEvent.submit(form);
    await waitFor(() => expect(harness.client.command).toHaveBeenCalledWith('plan.apply', expect.objectContaining({
      teamId: 'team', expectedPlanVersion: 1, add: [], update: [expect.objectContaining({ taskId: 'implementation', name: 'Renamed implementation' })],
    })));
    expect(screen.queryByRole('form', { name: 'Форма изменения задачи' })).toBeNull();
  });

  it('updates writeResource from the typed lazy task detail', async () => {
    const snapshot = makeSnapshot();
    snapshot.tasks.items[0]!.status = 'pending';
    snapshot.tasks.items[0]!.currentAttemptId = null;
    snapshot.tasks.items[0]!.attemptCount = 0;
    const harness = renderPanel({ snapshot, taskDetails: { implementation: detailData('Implement the change', [], '/project/original') } });
    const graph = await screen.findByRole('region', { name: 'Граф задач' });
    fireEvent.click(graph.querySelector('[data-task-id="implementation"]') as HTMLButtonElement);
    const inspector = screen.getByRole('complementary', { name: 'Детали задачи' });
    const form = await openTaskEditor(inspector);
    expect((within(form).getByLabelText('Ресурс записи') as HTMLInputElement).value).toBe('/project/original');
    fireEvent.change(within(form).getByLabelText('Ресурс записи'), { target: { value: '/project/updated' } });
    fireEvent.submit(form);
    await waitFor(() => expect(harness.client.command).toHaveBeenCalledWith('plan.apply', expect.objectContaining({
      expectedPlanVersion: 1, update: [{ taskId: 'implementation', writeResource: '/project/updated' }],
    })));
  });

  it('rejects incomplete artifact input while editing an existing task', async () => {
    const { harness, form } = await openImplementationTaskEditor();
    fireEvent.change(within(form).getByLabelText('Артефакты (kind|value|resource|path)'), { target: { value: 'sha|abc123' } });
    fireEvent.submit(form);
    expect((await within(form).findByRole('alert')).textContent).toContain('Артефакт задаётся как');
    expect(harness.client.command).not.toHaveBeenCalled();
  });

  it('rejects extra artifact segments while editing an existing task', async () => {
    const { harness, form } = await openImplementationTaskEditor();
    fireEvent.change(within(form).getByLabelText('Артефакты (kind|value|resource|path)'), { target: { value: 'sha|abc123|/project|src/main.ts|ignored' } });
    fireEvent.submit(form);
    expect((await within(form).findByRole('alert')).textContent).toContain('Артефакт задаётся как');
    expect(harness.client.command).not.toHaveBeenCalled();
  });


  it('starts a new task draft when the inspector selection moves from task A to B', async () => {
    const snapshot = makeSnapshot();
    snapshot.tasks.items[0]!.status = 'pending';
    snapshot.tasks.items[0]!.currentAttemptId = null;
    snapshot.tasks.items[0]!.attemptCount = 0;
    snapshot.tasks.items[1]!.status = 'pending';
    snapshot.tasks.items[1]!.currentAttemptId = null;
    snapshot.tasks.items[1]!.attemptCount = 0;
    renderPanel({ snapshot, taskDetails: { implementation: detailData('Implement the change'), consumer: detailData('Consumer baseline', [], null) } });
    const graph = await screen.findByRole('region', { name: 'Граф задач' });
    fireEvent.click(within(graph).getByRole('button', { name: /Implement · Фокс/ }));
    const inspector = screen.getByRole('complementary', { name: 'Детали задачи' });
    const form = await openTaskEditor(inspector);
    fireEvent.change(within(form).getByLabelText('Описание'), { target: { value: 'Draft of implementation' } });
    fireEvent.click(within(graph).getByRole('button', { name: /Consumer · Диагност/ }));
    const consumerForm = await openTaskEditor(inspector);
    expect((within(consumerForm).getByLabelText('Описание') as HTMLTextAreaElement).value).toBe('Consumer baseline');
  });

  it('allows editing an unassigned blocked task before its first attempt', async () => {
    const snapshot = makeSnapshot();
    snapshot.tasks.items[0]!.status = 'blocked';
    snapshot.tasks.items[0]!.memberId = null;
    snapshot.tasks.items[0]!.waitReasonCode = 'unassigned';
    snapshot.tasks.items[0]!.currentAttemptId = null;
    snapshot.tasks.items[0]!.attemptCount = 0;
    const harness = renderPanel({ snapshot, taskDetails: { implementation: detailData('Implement the change') } });
    const graph = await screen.findByRole('region', { name: 'Граф задач' });
    fireEvent.click(graph.querySelector('[data-task-id="implementation"]') as HTMLButtonElement);
    const inspector = screen.getByRole('complementary', { name: 'Детали задачи' });
    const form = await openTaskEditor(inspector);
    fireEvent.change(within(form).getByLabelText('Участник'), { target: { value: 'reviewer' } });
    fireEvent.submit(form);
    await waitFor(() => expect(harness.client.command).toHaveBeenCalledWith('plan.apply', expect.objectContaining({
      expectedPlanVersion: 1, update: [expect.objectContaining({ taskId: 'implementation', memberId: 'reviewer' })],
    })));
  });

  it('omits controlled review artifacts when editing an allowed field', async () => {
    const snapshot = makeSnapshot();
    const review = snapshot.tasks.items[1]!;
    review.kind = 'review';
    review.name = 'Review implementation';
    review.status = 'pending';
    review.waitReasonCode = null;
    review.memberId = 'reviewer';
    snapshot.dependencyEdges = { items: [{ taskId: 'consumer', kind: 'task', dependencyId: 'implementation', index: 0 }], total: 1, nextCursor: null };
    snapshot.counts.dependencyEdges = 1;
    review.gateId = 'review-gate';
    review.reviewRoundId = 'round';
    review.currentAttemptId = null;
    review.attemptCount = 0;
    snapshot.gates = { items: [{ id: 'review-gate', implementationTaskId: 'implementation', reviewerId: 'reviewer', status: 'waiting', currentRoundId: 'round', maxRepairRounds: 1, repairRoundCount: 0 }], total: 1, nextCursor: null };
    snapshot.counts.gates = 1;
    const harness = renderPanel({ snapshot, taskDetails: { consumer: detailData('Review implementation', [{ kind: 'sha', value: 'abc123', resource: '/project', path: 'src/main.ts' }], null) } });
    const graph = await screen.findByRole('region', { name: 'Граф задач' });
    fireEvent.click(graph.querySelector('[data-task-id="consumer"]') as HTMLButtonElement);
    const inspector = screen.getByRole('complementary', { name: 'Детали задачи' });
    const form = await openTaskEditor(inspector);
    expect((within(form).getByLabelText('Артефакты (kind|value|resource|path)') as HTMLTextAreaElement).disabled).toBe(true);
    fireEvent.change(within(form).getByLabelText('Приоритет'), { target: { value: '9' } });
    fireEvent.submit(form);
    await waitFor(() => expect(harness.client.command).toHaveBeenCalledWith('plan.apply', expect.objectContaining({ update: expect.any(Array) })));
    const command = (harness.client.command as unknown as { mock: { calls: [string, { update?: Record<string, unknown>[] }][] } }).mock.calls.find(([type]) => type === 'plan.apply');
    expect(command?.[1].update?.[0]).toEqual({ taskId: 'consumer', priority: 9 });
  });



  it('labels three-field legacy artifacts as incomplete evidence while editing a task', async () => {
    const { form } = await openImplementationTaskEditor();
    expect(form.textContent).toContain('без пути');
    expect(form.textContent).toContain('неполное доказательство');
  });


  it('does not drop a stored artifact path when another task field changes', async () => {
    const snapshot = makeSnapshot();
    snapshot.tasks.items[0]!.status = 'pending';
    snapshot.tasks.items[0]!.currentAttemptId = null;
    snapshot.tasks.items[0]!.attemptCount = 0;
    const harness = renderPanel({ snapshot, taskDetails: { implementation: detailData('Implement the change', [{ kind: 'sha', value: 'abc123', resource: '/project', path: 'src/original.ts' }]) } });
    const graph = await screen.findByRole('region', { name: 'Граф задач' });
    fireEvent.click(graph.querySelector('[data-task-id="implementation"]') as HTMLButtonElement);
    const inspector = screen.getByRole('complementary', { name: 'Детали задачи' });
    const form = await openTaskEditor(inspector);
    fireEvent.change(within(form).getByLabelText('Приоритет'), { target: { value: '7' } });
    fireEvent.submit(form);
    await waitFor(() => expect(harness.client.command).toHaveBeenCalledWith('plan.apply', expect.objectContaining({ update: expect.any(Array) })));
    const command = (harness.client.command as unknown as { mock: { calls: [string, { update?: Record<string, unknown>[] }][] } }).mock.calls.find(([type]) => type === 'plan.apply');
    expect(command?.[1].update?.[0]).toEqual({ taskId: 'implementation', priority: 7 });
  });

  it('round-trips an edited artifact path from the task inspector', async () => {
    const snapshot = makeSnapshot();
    snapshot.tasks.items[0]!.status = 'pending';
    snapshot.tasks.items[0]!.currentAttemptId = null;
    snapshot.tasks.items[0]!.attemptCount = 0;
    const harness = renderPanel({ snapshot, taskDetails: { implementation: detailData('Implement the change', [{ kind: 'sha', value: 'abc123', resource: '/project', path: 'src/original.ts' }]) } });
    const graph = await screen.findByRole('region', { name: 'Граф задач' });
    fireEvent.click(graph.querySelector('[data-task-id="implementation"]') as HTMLButtonElement);
    const inspector = screen.getByRole('complementary', { name: 'Детали задачи' });
    const form = await openTaskEditor(inspector);
    fireEvent.change(within(form).getByLabelText('Артефакты (kind|value|resource|path)'), { target: { value: 'sha|abc123|/project|src/new.ts' } });
    fireEvent.submit(form);
    await waitFor(() => expect(harness.client.command).toHaveBeenCalledWith('plan.apply', expect.objectContaining({ update: expect.any(Array) })));
    const command = (harness.client.command as unknown as { mock: { calls: [string, { update?: Record<string, unknown>[] }][] } }).mock.calls.find(([type]) => type === 'plan.apply');
    expect(command?.[1].update?.[0]).toEqual({ taskId: 'implementation', inputArtifacts: [{ kind: 'sha', value: 'abc123', resource: '/project', path: 'src/new.ts' }] });
  });

  it.each(['dependency', 'resource_busy'] as const)('allows editing a pre-attempt task blocked by %s', async waitCode => {
    const snapshot = makeSnapshot();
    const task = snapshot.tasks.items[1]!;
    task.status = 'blocked';
    task.currentAttemptId = null;
    task.attemptCount = 0;
    task.waitReasonCode = waitCode;
    const harness = renderPanel({ snapshot, taskDetails: { consumer: detailData('Consumer baseline', [], null) } });
    const graph = await screen.findByRole('region', { name: 'Граф задач' });
    fireEvent.click(graph.querySelector('[data-task-id="consumer"]') as HTMLButtonElement);
    const inspector = screen.getByRole('complementary', { name: 'Детали задачи' });
    const form = await openTaskEditor(inspector);
    expect(form).toBeTruthy();
    expect(harness.client.command).not.toHaveBeenCalled();
  });

  it('keeps task edit-start version on refresh until the draft is explicitly reloaded', async () => {
    const snapshot = makeSnapshot();
    snapshot.tasks.items[1]!.status = 'pending';
    snapshot.tasks.items[1]!.currentAttemptId = null;
    snapshot.tasks.items[1]!.attemptCount = 0;
    const harness = renderPanel({ snapshot, taskDetails: { consumer: detailData('Consumer baseline', [], null) } });
    const graph = await screen.findByRole('region', { name: 'Граф задач' });
    fireEvent.click(graph.querySelector('[data-task-id="consumer"]') as HTMLButtonElement);
    const inspector = screen.getByRole('complementary', { name: 'Детали задачи' });
    const form = await openTaskEditor(inspector);
    fireEvent.change(within(form).getByLabelText('Название'), { target: { value: 'Local draft' } });
    const newerSnapshot = makeSnapshot();
    newerSnapshot.version.planVersion = 2;
    newerSnapshot.version.eventCursor = 2;
    newerSnapshot.tasks.items[1]!.status = 'pending';
    newerSnapshot.tasks.items[1]!.currentAttemptId = null;
    newerSnapshot.tasks.items[1]!.attemptCount = 0;
    newerSnapshot.tasks.items[1]!.name = 'Server title';
    harness.setSnapshot(newerSnapshot);
    const callsBeforeRefresh = (harness.client.snapshot as unknown as { mock: { calls: unknown[] } }).mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Обновить' }));
    await waitFor(() => expect((harness.client.snapshot as unknown as { mock: { calls: unknown[] } }).mock.calls.length).toBeGreaterThan(callsBeforeRefresh));
    harness.setCommandFailure({ code: 'conflict', message: 'plan version is stale' });
    fireEvent.submit(form);
    await waitFor(() => expect(harness.client.command).toHaveBeenCalledWith('plan.apply', expect.objectContaining({
      expectedPlanVersion: 1, update: [expect.objectContaining({ taskId: 'consumer', name: 'Local draft' })],
    })));
    expect((await screen.findByRole('alert')).textContent).toContain('plan version is stale');
    expect((within(form).getByLabelText('Название') as HTMLInputElement).value).toBe('Local draft');
    harness.setCommandFailure(null);
    fireEvent.click(within(form).getByRole('button', { name: 'Перезагрузить черновик' }));
    await waitFor(() => expect((screen.getByRole('form', { name: 'Форма изменения задачи' }).querySelector('input') as HTMLInputElement).value).toBe('Server title'));
    const rebasedForm = screen.getByRole('form', { name: 'Форма изменения задачи' });
    fireEvent.change(within(rebasedForm).getByLabelText('Название'), { target: { value: 'Rebased task' } });
    fireEvent.submit(rebasedForm);
    await waitFor(() => expect(harness.client.command).toHaveBeenCalledWith('plan.apply', expect.objectContaining({
      expectedPlanVersion: 2, update: [expect.objectContaining({ taskId: 'consumer', name: 'Rebased task' })],
    })));
  });
});
