// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import type { AttemptSummary, PanelClient, PanelPageRequest, PanelPageResult } from '../../../src/contracts/index.js';
import { AgentTeamsPanel } from '../../../src/ui/index.js';
import { snapshot as makeSnapshot, NOW } from '../../fixtures/state.js';
import { fakePanel } from './fakes.js';
afterEach(() => { cleanup(); vi.restoreAllMocks(); });
it.each(['task', 'attempt'] as const)('U06 GREEN control keeps actual %s worker output literal and unsafe evidence inert', async owner => {
  const snapshot = makeSnapshot(), task = snapshot.tasks.items.find(item => item.id === 'implementation')!; task.resultOutcome = 'succeeded';
  const html = '<img src=x onerror=alert(1)>', summary = html + 'x'.repeat(10000);
  const unsafe = ['javascript:alert(1)', 'data:text/html,<script>alert(1)</script>'];
  const attempt: AttemptSummary = { id: 'historical-result', taskId: task.id, memberId: 'fox', number: 1, status: 'failed', threadId: 'old-worker', createdAt: NOW, sentAt: NOW, finishedAt: NOW, turnEnded: false, hasSnapshot: false, hasResult: true, hasError: false };
  const read: PanelClient['page'] = async (input: PanelPageRequest): Promise<PanelPageResult> => {
    if (input.resource === 'attempts') return { resource: 'attempts', version: snapshot.version, items: [attempt], total: 1, nextCursor: null };
    if (input.resource !== (owner === 'task' ? 'taskDetail' : 'attemptDetail')) throw new Error('Wrong output owner');
    if (input.resource !== 'taskDetail' && input.resource !== 'attemptDetail') throw new Error('Wrong output resource');
    const base = { resource: input.resource, version: snapshot.version, nextCursor: null };
    if (input.resource === 'attemptDetail' && input.field === 'resultMeta') return { ...base, resource: 'attemptDetail', items: [{ field: 'resultMeta', value: { outcome: 'failed', artifact: { kind: 'immutable', value: unsafe[0]!, resource: '/project' } } }], total: 1 };
    if (input.resource === 'taskDetail' && input.field === 'resultArtifact') return { ...base, resource: 'taskDetail', items: [{ field: 'resultArtifact', value: { kind: 'immutable', value: unsafe[0]!, resource: '/project' } }], total: 1 };
    switch (input.field) {
      case 'resultSummary': return { ...base, items: [{ field: 'resultSummary', value: { text: summary, offsetBytes: 0, totalBytes: new TextEncoder().encode(summary).length } }], total: 1 };
      case 'resultEvidence': return { ...base, items: [...unsafe, 'https://example.com/proof'].map((value, index) => ({ field: 'resultEvidence' as const, value, index })), total: 3 };
      case 'resultChecks': return { ...base, items: [{ field: 'resultChecks', index: 0, value: { command: html, status: 'passed', detail: html } }], total: 1 };
      case 'resultFindings': return { ...base, items: [{ field: 'resultFindings', index: 0, value: { id: 'finding', severity: 'high', location: html, reason: html, expectedCheck: html } }], total: 1 };
      default: throw new Error('Unexpected non-lazy output field');
    }
  };
  const page = vi.fn(read), h = fakePanel({ snapshot, page }), alert = vi.spyOn(window, 'alert').mockImplementation(() => {}), user = userEvent.setup();
  const rendered = render(<AgentTeamsPanel client={h.client} projectId="project" originThreadId="captain-thread" environmentId="environment" width={420} />);
  const graph = await screen.findByRole('region', { name: 'Граф задач' }); fireEvent.click(within(graph).getByRole('button', { name: /Implement · Фокс/ }));
  const suffix = owner === 'task' ? 'задачи' : 'попытки';
  if (owner === 'attempt') {
    await screen.findByText('Попытка 1 · failed');
    const summaryButton = screen.getByRole('button', { name: 'Загрузить: Сводка результата попытки' });
    summaryButton.focus(); await user.keyboard('{Enter}');
    expect(document.activeElement).toBe(summaryButton);
  }
  expect(await screen.findByText(summary)).toBeTruthy();
  if (owner === 'attempt') {
    for (const prefix of ['Доказательства ', 'Проверки ', 'Замечания ']) fireEvent.click(screen.getByRole('button', { name: 'Загрузить: ' + prefix + suffix }));
    fireEvent.click(screen.getByRole('button', { name: 'Загрузить: Метаданные результата попытки' }));
  }
  expect(await screen.findByRole('link', { name: 'https://example.com/proof' })).toBeTruthy();
  for (const value of unsafe) { const elements = await screen.findAllByText(value); for (const element of elements) { expect(element.closest('a')).toBeNull(); fireEvent.click(element); } }
  expect(rendered.container.querySelector('img,script')).toBeNull();
  expect(rendered.container.querySelector('a[href^="javascript:"],a[href^="data:"]')).toBeNull();
  expect(alert).not.toHaveBeenCalled(); expect(h.client.openThread).not.toHaveBeenCalled();
});
