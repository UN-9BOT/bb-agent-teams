// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { AttemptSummary, PanelClient, PanelPageRequest, PanelPageResult } from '../../../src/contracts/index.js';
import { AgentTeamsPanel } from '../../../src/ui/index.js';
import { snapshot as makeSnapshot, NOW } from '../../fixtures/state.js';
import { fakePanel } from './fakes.js';
afterEach(cleanup);
async function historicalPanel(timing: Partial<Pick<AttemptSummary, 'sentAt' | 'finishedAt'>> = {}, emptyError = false) {
  const snapshot = makeSnapshot(), task = snapshot.tasks.items.find(item => item.id === 'implementation')!, member = snapshot.members.items.find(item => item.id === 'fox')!;
  task.resultOutcome = 'succeeded';
  const old: AttemptSummary = { id: 'old-attempt', taskId: task.id, memberId: member.id, number: 1, status: 'failed', threadId: 'old-worker-thread', createdAt: NOW - 5000, sentAt: NOW - 4000, finishedAt: NOW - 1000, turnEnded: false, hasSnapshot: true, hasResult: true, hasError: true, ...timing };
  const read: PanelClient['page'] = async (input: PanelPageRequest): Promise<PanelPageResult> => {
    if (input.resource === 'attempts') return { resource: 'attempts', version: snapshot.version, items: [old], total: 1, nextCursor: null };
    if (input.resource !== 'attemptDetail' || input.attemptId !== old.id) throw new Error('Must read only selected immutable attempt, never current task/member output');
    const base = { resource: 'attemptDetail' as const, version: snapshot.version, nextCursor: null };
    switch (input.field) {
      case 'snapshot': return { ...base, items: [{ field: 'snapshot', value: { task: { ...task, name: 'Old assignment' }, member: { ...member, role: 'Historical reviewer' }, planVersion: 1, text: input.cursor === undefined ? { text: 'А🙂', offsetBytes: 0, totalBytes: 8 } : { text: 'Б', offsetBytes: 6, totalBytes: 8 } } }], total: 1, nextCursor: input.cursor === undefined ? 'snapshot-next' : null };
      case 'error': return { ...base, items: [{ field: 'error', value: emptyError ? { text: '', offsetBytes: 0, totalBytes: 0 } : input.cursor === undefined ? { text: 'Ж🙂', offsetBytes: 0, totalBytes: 8 } : { text: 'Я', offsetBytes: 6, totalBytes: 8 } }], total: 1, nextCursor: !emptyError && input.cursor === undefined ? 'error-next' : null };
      case 'resultMeta': return { ...base, items: [{ field: 'resultMeta', value: { outcome: 'failed' } }], total: 1 };
      case 'resultSummary': return { ...base, items: [{ field: 'resultSummary', value: { text: 'OLD-only-result', offsetBytes: 0, totalBytes: 15 } }], total: 1 };
      case 'resultEvidence': return { ...base, items: [{ field: 'resultEvidence', index: 0, value: 'old-evidence' }], total: 1 };
      case 'resultChecks': return { ...base, items: [{ field: 'resultChecks', index: 0, value: { command: 'old-check', status: 'failed' } }], total: 1 };
      default: throw new Error('Unexpected non-lazy attempt field');
    }
  };
  const page = vi.fn(read), h = fakePanel({ snapshot, page });
  render(<AgentTeamsPanel client={h.client} projectId="project" originThreadId="captain-thread" environmentId="environment" width={1200} />);
  const graph = await screen.findByRole('region', { name: 'Граф задач' }); fireEvent.click(within(graph).getByRole('button', { name: /Implement · Фокс/ }));
  const title = await screen.findByText('Попытка 1 · failed'), row = title.closest('details'); if (!row) throw new Error('Attempt row absent');
  return { page, row, snapshot, old };
}
it('U06 continues the selected immutable snapshot and shows its historical role instead of current member role', async () => {
  const h = await historicalPanel();
  fireEvent.click(within(h.row).getByRole('button', { name: 'Загрузить снимок попытки' }));
  expect(await within(h.row).findByText('А🙂')).toBeTruthy();
  expect(within(h.row).getByText('Показано 6 / 8 байт · данные неполные')).toBeTruthy();
  expect(await within(h.row).findByText('Роль в назначении: Historical reviewer')).toBeTruthy();
  fireEvent.click(within(h.row).getByRole('button', { name: 'Загрузить ещё: Снимок назначения' }));
  expect(await within(h.row).findByText('А🙂Б')).toBeTruthy();
  expect(within(h.row).getByText('Показано 8 / 8 байт')).toBeTruthy();
  expect(h.page).toHaveBeenLastCalledWith({ teamId: 'team', version: h.snapshot.version, resource: 'attemptDetail', attemptId: h.old.id, field: 'snapshot', cursor: 'snapshot-next' });
});
it('shows paged attempt error text progress in bytes and retains its opaque cursor', async () => {
  const h = await historicalPanel();
  const error = within(h.row).getByRole('region', { name: 'Ошибка попытки' });
  fireEvent.click(within(error).getByRole('button', { name: 'Загрузить: Ошибка попытки' }));
  expect(await within(error).findByText('Ж🙂')).toBeTruthy();
  expect(within(error).getByText('Показано 6 / 8 байт · данные неполные')).toBeTruthy();
  fireEvent.click(within(error).getByRole('button', { name: 'Загрузить ещё: Ошибка попытки' }));
  expect(await within(error).findByText('Ж🙂Я')).toBeTruthy();
  expect(within(error).getByText('Показано 8 / 8 байт')).toBeTruthy();
  expect(h.page).toHaveBeenLastCalledWith({ teamId: 'team', version: h.snapshot.version, resource: 'attemptDetail', attemptId: h.old.id, field: 'error', cursor: 'error-next' });
});
it('shows a canonical empty error as zero bytes', async () => {
  const h = await historicalPanel({}, true);
  const error = within(h.row).getByRole('region', { name: 'Ошибка попытки' });
  fireEvent.click(within(error).getByRole('button', { name: 'Загрузить: Ошибка попытки' }));
  expect(await within(error).findByText('Показано 0 / 0 байт')).toBeTruthy();
  expect(within(error).queryByRole('button', { name: 'Загрузить ещё: Ошибка попытки' })).toBeNull();
});
it('U06 loads historical attempt result metadata checks and evidence only from that attempt', async () => {
  const h = await historicalPanel();
  for (const label of ['Метаданные результата попытки', 'Сводка результата попытки', 'Доказательства попытки', 'Проверки попытки']) fireEvent.click(within(h.row).getByRole('button', { name: 'Загрузить: ' + label }));
  expect(await within(h.row).findByText('OLD-only-result')).toBeTruthy();
  expect(await within(h.row).findByText(/Исход попытки: failed/)).toBeTruthy();
  expect(await within(h.row).findByText('old-evidence')).toBeTruthy();
  expect(await within(h.row).findByText('old-check')).toBeTruthy();
  expect(h.page.mock.calls.filter(([request]) => request.resource === 'attemptDetail').every(([request]) => request.resource === 'attemptDetail' && request.attemptId === h.old.id)).toBe(true);
});
it('U06 distinguishes creation sending logical completion and execution interval without implying native end', async () => {
  const h = await historicalPanel();
  const timing = within(h.row).getByRole('group', { name: 'Время попытки' });
  const value = (label: string) => within(timing).getByText(label).nextElementSibling;
  expect(value('Создана')?.querySelector('time')?.getAttribute('datetime')).toBe('2027-01-15T07:59:55.000Z');
  expect(value('Отправлена')?.querySelector('time')?.getAttribute('datetime')).toBe('2027-01-15T07:59:56.000Z');
  expect(value('Логически завершена')?.querySelector('time')?.getAttribute('datetime')).toBe('2027-01-15T07:59:59.000Z');
  expect(value('Время выполнения')?.textContent).toBe('3 с');
  expect(within(h.row).getByText('Логическое завершение не подтверждает конец треда или освобождение слота.')).toBeTruthy();
});
it.each([{ sentAt: null, finishedAt: null }, { sentAt: NOW - 4000, finishedAt: null }, { sentAt: null, finishedAt: NOW - 1000 }])('U06 retains unknown timing without fabricating a sent interval (%j)', async timing => {
  const h = await historicalPanel(timing);
  const group = within(h.row).getByRole('group', { name: 'Время попытки' });
  const value = (label: string) => within(group).getByText(label).nextElementSibling;
  expect(value('Время выполнения')?.textContent).toBe('Неизвестно');
  if (timing.sentAt === null) expect(value('Отправлена')?.textContent).toBe('Неизвестно');
  if (timing.finishedAt === null) expect(value('Логически завершена')?.textContent).toBe('Не завершена');
});
