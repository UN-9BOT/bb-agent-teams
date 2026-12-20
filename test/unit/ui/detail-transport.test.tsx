// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { PanelClient, PanelPageResult } from '../../../src/contracts/index.js';
import { DetailField, type DetailRequest } from '../../../src/ui/detail-field.js';
import { snapshot as makeSnapshot } from '../../fixtures/state.js';
import { fakePanel } from './fakes.js';
afterEach(cleanup);
const request: DetailRequest = { teamId: 'team', version: { planVersion: 1, eventCursor: 1 }, resource: 'taskDetail', taskId: 'task', field: 'resultSummary' };
function showField(read: PanelClient['page'], query: DetailRequest = request) {
  const page = vi.fn(read), h = fakePanel({ page }), refresh = vi.fn();
  const view = render(<DetailField client={h.client} request={query} label="Field" refresh={refresh} />);
  fireEvent.click(screen.getByRole('button', { name: 'Загрузить: Field' }));
  return { page, refresh, view, client: h.client };
}
it.each(['forbidden', 'unknown'] as const)('U06 permission/transport failures stay bounded and retryable (%s)', async kind => {
  const h = showField(async () => { if (kind === 'forbidden') throw Object.assign(new Error('Нет доступа'), { code: 'forbidden' }); throw 'offline'; });
  expect((await screen.findByRole('alert')).textContent).toBe(kind === 'forbidden' ? 'Нет доступа' : 'Не удалось прочитать детали.');
  expect(h.refresh).not.toHaveBeenCalled(); expect(screen.getByRole('button', { name: 'Загрузить: Field' }).getAttribute('disabled')).toBeNull(); expect(screen.queryByText('Нет данных.')).toBeNull();
});
const invalid: { label: string; response: PanelPageResult; refresh: number; message: string }[] = [
  { label: 'version', response: { resource: 'taskDetail', version: { planVersion: 1, eventCursor: 2 }, items: [], total: 0, nextCursor: null }, refresh: 1, message: 'Детали относятся к другой версии; обновите снимок.' },
  { label: 'resource', response: { resource: 'attemptDetail', version: request.version, items: [], total: 0, nextCursor: null }, refresh: 0, message: 'Получена другая область деталей.' },
  { label: 'field', response: { resource: 'taskDetail', version: request.version, items: [{ field: 'description', value: { text: 'wrong field must not leak', offsetBytes: 0, totalBytes: 25 } }], total: 1, nextCursor: null }, refresh: 0, message: 'Получено другое поле деталей.' },
];
it.each(invalid)('U06 rejects mismatched $label pages before rendering', async item => {
  const h = showField(async () => item.response); expect((await screen.findByRole('alert')).textContent).toBe(item.message); expect(h.refresh).toHaveBeenCalledTimes(item.refresh); expect(screen.queryByText('wrong field must not leak')).toBeNull();
});
it('U06 distinguishes a loaded empty field from an error and from not-yet-loaded', async () => {
  showField(async () => ({ resource: 'taskDetail', version: request.version, items: [], total: 0, nextCursor: null }));
  expect(await screen.findByText('Нет данных.')).toBeTruthy(); expect(screen.getByText('Показано 0 / 0')).toBeTruthy(); expect(screen.queryByRole('alert')).toBeNull();
});
it.each(['normal', 'gap', 'size', 'oversize', 'cursor'] as const)('U06 preserves UTF8 continuation without accepting corrupt partial text (%s)', async kind => {
  showField(async input => {
    const chunk = input.cursor === undefined ? { text: '✓ ', offsetBytes: 0, totalBytes: 8 } : { text: 'done', offsetBytes: kind === 'gap' ? 1 : 4, totalBytes: kind === 'size' ? 9 : kind === 'oversize' ? 7 : 8 };
    return { resource: 'taskDetail', version: input.version, items: [{ field: 'resultSummary', value: chunk }], total: 1, nextCursor: input.cursor === undefined || kind === 'cursor' ? 'next' : null };
  });
  expect(await screen.findByText('✓')).toBeTruthy(); fireEvent.click(screen.getByRole('button', { name: 'Загрузить ещё: Field' }));
  if (kind === 'normal') { expect(await screen.findByText('✓ done')).toBeTruthy(); expect(screen.queryByRole('button', { name: 'Загрузить ещё: Field' })).toBeNull(); }
  else { expect(await screen.findByRole('alert')).toBeTruthy(); expect(screen.queryByText('✓ done')).toBeNull(); expect(screen.getByText('✓')).toBeTruthy(); }
});
it('U06 marks old version partial data stale and forbids its continuation until explicit reload', async () => {
  const h = showField(async input => ({ resource: 'taskDetail', version: input.version, items: [{ field: 'resultSummary', value: { text: '✓ ', offsetBytes: 0, totalBytes: 8 } }], total: 1, nextCursor: 'opaque-next' }));
  expect(await screen.findByText('✓')).toBeTruthy(); const version = { planVersion: 2, eventCursor: 2 };
  h.view.rerender(<DetailField client={h.client} request={{ ...request, version }} label="Field" refresh={h.refresh} />);
  expect(screen.getByRole('status').textContent).toContain('предыдущей версии'); expect(screen.queryByRole('button', { name: 'Загрузить ещё: Field' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Загрузить: Field' }));
  expect(await screen.findByText('✓')).toBeTruthy(); expect(h.page).toHaveBeenLastCalledWith({ ...request, version });
});
it.each(['owner', 'immutable'] as const)('U06 never combines a snapshot for a different owner or changed historical profile (%s)', async kind => {
  const snapshot = makeSnapshot(), task = snapshot.tasks.items[0]!, member = snapshot.members.items[0]!;
  const query: DetailRequest = { teamId: 'team', version: request.version, resource: 'attemptDetail', attemptId: 'attempt', field: 'snapshot' };
  const h = fakePanel({ page: async input => ({ resource: 'attemptDetail', version: input.version, items: [{ field: 'snapshot', value: { task: { ...task, id: kind === 'owner' ? 'another-task' : task.id }, member: { ...member, role: input.cursor === undefined ? 'historical' : 'changed' }, planVersion: 1, text: input.cursor === undefined ? { text: '✓ ', offsetBytes: 0, totalBytes: 8 } : { text: 'done', offsetBytes: 4, totalBytes: 8 } } }], total: 1, nextCursor: input.cursor === undefined ? 'next' : null }) });
  render(<DetailField client={h.client} request={query} label="Snapshot" snapshotOwner={{ taskId: task.id, memberId: member.id }} refresh={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: 'Загрузить: Snapshot' }));
  if (kind === 'immutable') { expect(await screen.findByText('✓')).toBeTruthy(); fireEvent.click(screen.getByRole('button', { name: 'Загрузить ещё: Snapshot' })); }
  expect(await screen.findByRole('alert')).toBeTruthy(); expect(screen.queryByText('✓ done')).toBeNull();
});
