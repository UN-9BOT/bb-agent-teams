// @vitest-environment jsdom
import { fireEvent, waitFor, within } from '@testing-library/react';
import { expect, it } from 'vitest';
import { loadPluginApp, renderSlot, type CapturedPluginApp } from '@get-bb/plugin-sdk/testing/app';
import type { AttemptSummary, PanelPageResult } from '../../../src/contracts/index.js';
import { team as fixtureTeam } from '../../fixtures/state.js';
import { panelSnapshot as fixturePanelSnapshot } from '../../fixtures/panel-contract.js';
import { PANEL_REALTIME_CHANNEL, panelRpcContract } from '../../../src/interfaces/rpc.js';
it('U06 GREEN control navigates historical current and null attempts through actual app SDK and retains task selection after refresh', async () => {
  const app = await loadPluginApp(() => import('../../../src/app.js'));
  type Action = Extract<CapturedPluginApp['tabs'][number], { context: { kind: 'thread' }; availability: 'action' }>;
  const tab = app.tabs.find((item): item is Action => item.id === 'agent-teams' && item.context.kind === 'thread' && item.availability === 'action');
  if (!tab) throw new Error('Thread action missing');
  const snapshot = structuredClone(fixturePanelSnapshot), task = snapshot.tasks.items[0]!;
  task.attemptCount = 3; snapshot.counts.attempts = 3; task.currentAttemptId = 'attempt-2';
  const attempts: AttemptSummary[] = [
    { id: 'attempt-1', taskId: task.id, memberId: 'fox', number: 1, status: 'succeeded', threadId: 'historical-worker', createdAt: 1, sentAt: 2, finishedAt: 3, turnEnded: false, hasSnapshot: false, hasResult: false, hasError: false },
    { id: 'attempt-2', taskId: task.id, memberId: 'fox', number: 2, status: 'running', threadId: 'current-worker', createdAt: 4, sentAt: 5, finishedAt: null, turnEnded: false, hasSnapshot: false, hasResult: false, hasError: false },
    { id: 'attempt-3', taskId: task.id, memberId: 'fox', number: 3, status: 'reserved', threadId: null, createdAt: 6, sentAt: null, finishedAt: null, turnEnded: false, hasSnapshot: false, hasResult: false, hasError: false },
  ];
  const rendered = renderSlot(tab, { threadId: 'captain-thread', environment: { id: 'environment' }, params: null }, {
    context: { projectId: 'project', threadId: 'captain-thread' }, experimental_rpcContract: panelRpcContract,
    rpc: { command: async input => {
      if (typeof input !== 'object' || input === null || !('type' in input)) throw new Error('Invalid command');
      if (input.type === 'team.list') return { ok: true, result: { items: [fixtureTeam()], nextCursor: null } };
      if (input.type === 'team.get') return { ok: true, result: snapshot };
      if (input.type === 'team.page') {
        const result: PanelPageResult = { resource: 'attempts', version: snapshot.version, items: attempts, total: 3, nextCursor: null };
        return { ok: true, result };
      }
      throw new Error('Unexpected non-lazy command');
    } },
  });
  try {
    const graph = await waitFor(() => rendered.getByRole('region', { name: 'Граф задач' }));
    fireEvent.click(within(graph).getByRole('button', { name: /Implement · Фокс/ }));
    await waitFor(() => expect(rendered.getByText('Попытка 3 · reserved')).toBeTruthy());
    fireEvent.click(rendered.getByRole('button', { name: 'Открыть тред попытки 1' }));
    fireEvent.click(rendered.getByRole('button', { name: 'Открыть тред попытки 2' }));
    const missing = rendered.getByRole('button', { name: 'Тред попытки 3 недоступен' });
    expect(missing.getAttribute('disabled')).not.toBeNull(); fireEvent.click(missing);
    expect(rendered.navigateCalls.filter(call => call.method === 'toThread').map(call => call.threadId)).toEqual(['historical-worker', 'current-worker']);
    snapshot.version = { ...snapshot.version, eventCursor: 45 };
    await rendered.behavior.emitRealtime(PANEL_REALTIME_CHANNEL, { teamId: 'team', cursor: 45 });
    await waitFor(() => expect(rendered.getByRole('button', { name: 'Перезагрузить историю попыток' })).toBeTruthy());
    expect(rendered.getByRole('complementary', { name: 'Детали задачи' })).toBeTruthy();
    fireEvent.click(rendered.getByRole('button', { name: 'Перезагрузить историю попыток' }));
    await waitFor(() => expect(rendered.getByText('Попытка 1 · succeeded')).toBeTruthy());
    expect(rendered.navigateCalls.filter(call => call.method === 'toThread')).toHaveLength(2);
  } finally { rendered.unmount(); }
});
