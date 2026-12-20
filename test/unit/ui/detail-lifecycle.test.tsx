// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { PanelClient, PanelPageRequest, PanelPageResult } from '../../../src/contracts/index.js';
import { DetailField } from '../../../src/ui/detail-field.js';
import { fakePanel } from './fakes.js';
afterEach(cleanup);
it('U06 never presents another team field as current even when entity and version IDs coincide', async () => {
  const read: PanelClient['page'] = async (input: PanelPageRequest): Promise<PanelPageResult> => ({ resource: 'taskDetail', version: input.version, items: [{ field: 'resultEvidence', index: 0, value: input.teamId + '-evidence' }], total: 1, nextCursor: null });
  const h = fakePanel({ page: read }), refresh = vi.fn(), request = { resource: 'taskDetail' as const, field: 'resultEvidence' as const, teamId: 'old-team', taskId: 'same-local-id', version: { planVersion: 1, eventCursor: 1 } };
  const view = render(<DetailField client={h.client} request={request} label="Evidence" refresh={refresh} />);
  fireEvent.click(screen.getByRole('button', { name: 'Загрузить: Evidence' }));
  expect(await screen.findByText('old-team-evidence')).toBeTruthy();
  view.rerender(<DetailField client={h.client} request={{ ...request, teamId: 'new-team' }} label="Evidence" refresh={refresh} />);
  expect(screen.queryByText('old-team-evidence')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Загрузить: Evidence' }));
  expect(await screen.findByText('new-team-evidence')).toBeTruthy();
  expect(screen.queryByText('old-team-evidence')).toBeNull();
});
it('U06 a stale in-flight field never locks the new version or overwrites its output', async () => {
  const deferred: { finish?: (value: PanelPageResult) => void } = {};
  const old = new Promise<PanelPageResult>(resolve => { deferred.finish = resolve; });
  const read: PanelClient['page'] = async input => input.version.eventCursor === 1 ? old : { resource: 'taskDetail', version: input.version, items: [{ field: 'resultEvidence', index: 0, value: 'fresh-version' }], total: 1, nextCursor: null };
  const h = fakePanel({ page: read }), refresh = vi.fn(), request = { resource: 'taskDetail' as const, field: 'resultEvidence' as const, teamId: 'team', taskId: 'task', version: { planVersion: 1, eventCursor: 1 } };
  const view = render(<DetailField client={h.client} request={request} label="Evidence" refresh={refresh} />);
  fireEvent.click(screen.getByRole('button', { name: 'Загрузить: Evidence' }));
  expect(screen.getByRole('status').textContent).toContain('Загрузка');
  view.rerender(<DetailField client={h.client} request={{ ...request, version: { planVersion: 1, eventCursor: 2 } }} label="Evidence" refresh={refresh} />);
  const reload = screen.getByRole('button', { name: 'Загрузить: Evidence' });
  expect(reload.getAttribute('disabled')).toBeNull();
  fireEvent.click(reload); expect(await screen.findByText('fresh-version')).toBeTruthy();
  if (!deferred.finish) throw new Error('Pending boundary was not reached');
  await act(async () => { deferred.finish?.({ resource: 'taskDetail', version: request.version, items: [{ field: 'resultEvidence', index: 0, value: 'stale-version' }], total: 1, nextCursor: null }); });
  expect(screen.queryByText('stale-version')).toBeNull(); expect(screen.getByText('fresh-version')).toBeTruthy(); expect(screen.queryByRole('status')).toBeNull();
});
it('U06 uses canonical conflict disposition instead of localized error text to request a fresh snapshot', async () => {
  const h = fakePanel({ page: async () => { throw Object.assign(new Error('Plan version changed'), { code: 'conflict' }); } }), refresh = vi.fn();
  render(<DetailField client={h.client} request={{ teamId: 'team', version: { planVersion: 1, eventCursor: 1 }, resource: 'taskDetail', taskId: 'task', field: 'resultEvidence' }} label="Evidence" refresh={refresh} />);
  fireEvent.click(screen.getByRole('button', { name: 'Загрузить: Evidence' }));
  expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Plan version changed');
  expect(refresh).toHaveBeenCalledTimes(1);
});
