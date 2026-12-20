// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OutboxSummary, PanelClient, PanelPageRequest, PanelPageResult } from '../../../src/contracts/index.js';
import { AgentTeamsPanel } from '../../../src/ui/index.js';
import { snapshot as makeSnapshot } from '../../fixtures/state.js';
import { fakePanel } from './fakes.js';

afterEach(cleanup);

function renderPanel(snapshot: ReturnType<typeof makeSnapshot>, page?: PanelClient['page']) {
  const harness = fakePanel({ snapshot, ...(page ? { page } : {}) });
  render(<AgentTeamsPanel client={harness.client} projectId="project" originThreadId="captain-thread" environmentId="environment" width={1200} />);
  return harness;
}

describe('task retry, cancellation, and delivery reconciliation', () => {
  it('retries with a reason and requires confirmation for a delivery resolution', async () => {
    const snapshot = makeSnapshot();
    snapshot.tasks.items[0]!.status = 'failed';
    const outbox: OutboxSummary = { id: 'outbox', taskId: 'implementation', attemptId: 'attempt', eventId: null, kind: 'assignment', recipientId: 'fox', status: 'delivery_unknown', threadId: 'fox-thread', createdAt: 1_800_000_000_000, hasError: true, hasText: true };
    const deliveryError = 'Confirmation lost';
    const page: PanelClient['page'] = async (input: PanelPageRequest): Promise<PanelPageResult> => {
      if (input.resource === 'outbox') return { resource: 'outbox', version: snapshot.version, items: [outbox], total: 1, nextCursor: null };
      if (input.resource === 'outboxDetail' && input.field === 'error') return { resource: 'outboxDetail', version: snapshot.version, items: [{ field: 'error', value: { text: deliveryError, offsetBytes: 0, totalBytes: new TextEncoder().encode(deliveryError).length } }], total: 1, nextCursor: null };
      throw new Error('Unexpected non-outbox page.');
    };
    const pageMock = vi.fn(page);
    const harness = renderPanel(snapshot, pageMock);
    const graph = await screen.findByRole('region', { name: 'Граф задач' });
    fireEvent.click(within(graph).getByRole('button', { name: /Implement · Фокс/ }));
    const inspector = screen.getByRole('complementary', { name: 'Детали задачи' });
    expect(await within(inspector).findByText(/Состояние доставки: Результат доставки неизвестен/)).toBeTruthy();
    expect(pageMock.mock.calls.filter(([input]) => input.resource === 'outbox')).toHaveLength(1);
    fireEvent.click(within(inspector).getByRole('button', { name: 'Загрузить ошибку доставки' }));
    expect(await within(inspector).findByText(deliveryError)).toBeTruthy();
    expect(pageMock).toHaveBeenCalledWith({ teamId: 'team', version: snapshot.version, resource: 'outboxDetail', outboxId: 'outbox', field: 'error' });
    fireEvent.click(within(inspector).getByRole('button', { name: 'Открыть тред доставки' }));
    expect(harness.client.openThread).toHaveBeenCalledWith('fox-thread');
    fireEvent.change(within(inspector).getByLabelText('Причина повтора'), { target: { value: 'Inputs were corrected' } });
    fireEvent.click(within(inspector).getByRole('button', { name: 'Повторить задачу' }));
    await waitFor(() => expect(harness.client.command).toHaveBeenCalledWith('task.retry', expect.objectContaining({ taskId: 'implementation', reason: 'Inputs were corrected', expectedPlanVersion: 1 })));

    fireEvent.click(within(inspector).getByRole('button', { name: 'Проверить доставку' }));
    await waitFor(() => expect(harness.client.command).toHaveBeenCalledWith('task.reconcile', expect.objectContaining({ taskId: 'implementation', resolution: 'retry_check', confirmed: false, threadId: 'fox-thread' })));
    fireEvent.click(within(inspector).getByRole('button', { name: 'Подтвердить отсутствие' }));
    expect(await screen.findByRole('dialog', { name: 'Подтверждение действия' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Отмена' }));
    expect(harness.client.command).not.toHaveBeenCalledWith('task.reconcile', expect.objectContaining({ resolution: 'confirm_absent' }));
    fireEvent.click(within(inspector).getByRole('button', { name: 'Подтвердить отсутствие' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Подтвердить' }));
    await waitFor(() => expect(harness.client.command).toHaveBeenCalledWith('task.reconcile', expect.objectContaining({ taskId: 'implementation', resolution: 'confirm_absent', confirmed: true })));
  });

  it('opens the assignment thread when a notification shares the attempt', async () => {
    const snapshot = makeSnapshot();
    const assignment: OutboxSummary = { id: 'z-assignment', taskId: null, attemptId: 'attempt', eventId: null, kind: 'assignment', recipientId: 'fox', status: 'delivered', threadId: 'worker-thread', createdAt: 1, hasError: false, hasText: false };
    const notification: OutboxSummary = { ...assignment, id: 'a-notification', kind: 'notification', threadId: 'captain-thread' };
    const page: PanelClient['page'] = async input => {
      if (input.resource === 'outbox') return { resource: 'outbox', version: snapshot.version, items: [notification, assignment], total: 2, nextCursor: null };
      throw new Error('Other page unavailable');
    };
    const harness = renderPanel(snapshot, page);
    const graph = await screen.findByRole('region', { name: 'Граф задач' });
    fireEvent.click(within(graph).getByRole('button', { name: /Implement · Фокс/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Открыть тред доставки' }));
    expect(harness.client.openThread).toHaveBeenCalledWith('worker-thread');
  });

  it('continues outbox summaries before displaying a matching delivery', async () => {
    const snapshot = makeSnapshot();
    const unrelated: OutboxSummary = { id: 'other-outbox', taskId: 'consumer', attemptId: 'other-attempt', eventId: null, kind: 'assignment', recipientId: 'diagnostician', status: 'pending', threadId: null, createdAt: 1_800_000_000_000, hasError: false, hasText: false };
    const matching: OutboxSummary = { ...unrelated, id: 'outbox', taskId: 'implementation', attemptId: 'attempt', recipientId: 'fox', threadId: 'fox-thread' };
    const page: PanelClient['page'] = async (input: PanelPageRequest): Promise<PanelPageResult> => {
      if (input.resource === 'outbox' && input.cursor === undefined) return { resource: 'outbox', version: snapshot.version, items: [], total: 1, nextCursor: 'outbox-next' };
      if (input.resource === 'outbox' && input.cursor === 'outbox-next') return { resource: 'outbox', version: snapshot.version, items: [matching], total: 1, nextCursor: null };
      throw new Error('Unexpected non-outbox summary page.');
    };
    const pageMock = vi.fn(page);
    const harness = renderPanel(snapshot, pageMock);
    const graph = await screen.findByRole('region', { name: 'Граф задач' });
    fireEvent.click(within(graph).getByRole('button', { name: /Implement · Фокс/ }));
    const inspector = screen.getByRole('complementary', { name: 'Детали задачи' });
    expect(await within(inspector).findByRole('button', { name: 'Загрузить ещё записи доставки' })).toBeTruthy();
    expect(within(inspector).queryByText(/Состояние доставки/)).toBeNull();
    fireEvent.click(within(inspector).getByRole('button', { name: 'Загрузить ещё записи доставки' }));
    expect(await within(inspector).findByText(/Состояние доставки: Ожидает отправки/)).toBeTruthy();
    expect(pageMock).toHaveBeenCalledWith({ teamId: 'team', version: snapshot.version, resource: 'outbox', taskId: 'implementation', cursor: 'outbox-next' });
    expect(harness.client.command).not.toHaveBeenCalled();
  });

  it('loads outbox text and its continuation only when requested', async () => {
    const snapshot = makeSnapshot();
    const outbox: OutboxSummary = { id: 'outbox', taskId: 'implementation', attemptId: 'attempt', eventId: null, kind: 'assignment', recipientId: 'fox', status: 'delivery_unknown', threadId: 'fox-thread', createdAt: 1_800_000_000_000, hasError: false, hasText: true };
    const message = 'hello world';
    const head = 'hello ';
    const page: PanelClient['page'] = async (input: PanelPageRequest): Promise<PanelPageResult> => {
      if (input.resource === 'outbox') return { resource: 'outbox', version: snapshot.version, items: [outbox], total: 1, nextCursor: null };
      if (input.resource === 'outboxDetail' && input.field === 'text' && input.cursor === undefined) return { resource: 'outboxDetail', version: snapshot.version, items: [{ field: 'text', value: { text: head, offsetBytes: 0, totalBytes: new TextEncoder().encode(message).length } }], total: 1, nextCursor: 'text-next' };
      if (input.resource === 'outboxDetail' && input.field === 'text' && input.cursor === 'text-next') return { resource: 'outboxDetail', version: snapshot.version, items: [{ field: 'text', value: { text: 'world', offsetBytes: new TextEncoder().encode(head).length, totalBytes: new TextEncoder().encode(message).length } }], total: 1, nextCursor: null };
      throw new Error('Unexpected non-outbox text request.');
    };
    const pageMock = vi.fn(page);
    const harness = renderPanel(snapshot, pageMock);
    const graph = await screen.findByRole('region', { name: 'Граф задач' });
    fireEvent.click(within(graph).getByRole('button', { name: /Implement · Фокс/ }));
    const inspector = screen.getByRole('complementary', { name: 'Детали задачи' });
    expect(await within(inspector).findByText(/Состояние доставки/)).toBeTruthy();
    expect(pageMock.mock.calls.filter(([input]) => input.resource === 'outbox')).toHaveLength(1);
    fireEvent.click(within(inspector).getByRole('button', { name: 'Загрузить отправленный текст' }));
    expect(await within(inspector).findByText('hello')).toBeTruthy();
    fireEvent.click(within(inspector).getByRole('button', { name: 'Показать продолжение текста' }));
    expect(await within(inspector).findByText(message)).toBeTruthy();
    expect(pageMock).toHaveBeenCalledWith({ teamId: 'team', version: snapshot.version, resource: 'outboxDetail', outboxId: 'outbox', field: 'text', cursor: 'text-next' });
    expect(harness.client.command).not.toHaveBeenCalled();
  });

  it('omits an unchanged negative priority when editing another task field', async () => {
    const snapshot = makeSnapshot();
    const task = snapshot.tasks.items.find(value => value.id === 'implementation')!;
    task.status = 'pending';
    task.currentAttemptId = null;
    task.attemptCount = 0;
    task.priority = -1;
    const harness = fakePanel({ snapshot, taskDetails: { implementation: { description: 'Existing task description', acceptance: ['Unit tests pass'], inputArtifacts: [], writeResource: null } } });
    render(<AgentTeamsPanel client={harness.client} projectId="project" originThreadId="captain-thread" environmentId="environment" width={1200} />);
    const graph = await screen.findByRole('region', { name: 'Граф задач' });
    fireEvent.click(within(graph).getByRole('button', { name: /Implement · Фокс/ }));
    const inspector = screen.getByRole('complementary', { name: 'Детали задачи' });
    await waitFor(() => expect(within(inspector).getByRole('button', { name: 'Изменить задачу' })).toBeTruthy());
    fireEvent.click(await within(inspector).findByRole('button', { name: 'Изменить задачу' }));
    const form = await within(inspector).findByRole('form', { name: 'Форма изменения задачи' });
    expect((within(form).getByLabelText('Приоритет') as HTMLInputElement).value).toBe('-1');
    fireEvent.change(within(form).getByLabelText('Название'), { target: { value: 'Renamed implementation' } });
    fireEvent.submit(form);
    await waitFor(() => expect(harness.client.command).toHaveBeenCalledTimes(1));
    expect(harness.client.command).toHaveBeenCalledWith('plan.apply', expect.objectContaining({
      expectedPlanVersion: 1, update: [{ taskId: 'implementation', name: 'Renamed implementation' }],
    }));
  });

  it('cancels a pending task only after explicit confirmation', async () => {
    const snapshot = makeSnapshot();
    snapshot.tasks.items[1]!.status = 'pending';
    const harness = renderPanel(snapshot);
    const graph = await screen.findByRole('region', { name: 'Граф задач' });
    fireEvent.click(within(graph).getByRole('button', { name: /Consumer · Диагност/ }));
    const inspector = screen.getByRole('complementary', { name: 'Детали задачи' });
    fireEvent.click(within(inspector).getByRole('button', { name: 'Отменить задачу' }));
    expect(await screen.findByRole('dialog', { name: 'Подтверждение действия' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Подтвердить' }));
    await waitFor(() => expect(harness.client.command).toHaveBeenCalledWith('task.cancel', expect.objectContaining({ taskId: 'consumer', teamId: 'team', expectedPlanVersion: 1 })));
  });
});
