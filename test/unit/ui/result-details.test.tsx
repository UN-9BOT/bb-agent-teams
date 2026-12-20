// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { PanelClient, PanelPageRequest, PanelPageResult } from '../../../src/contracts/index.js';
import { AgentTeamsPanel } from '../../../src/ui/index.js';
import { snapshot as makeSnapshot } from '../../fixtures/state.js';
import { fakePanel } from './fakes.js';
afterEach(cleanup);
it('U06 loads actual task result and full wait independently with field-bound continuation', async () => {
  const snapshot = makeSnapshot();
  const task = snapshot.tasks.items.find(item => item.id === 'implementation')!;
  task.resultOutcome = 'succeeded'; task.waitReasonCode = 'dependency';
  const read: PanelClient['page'] = async (input: PanelPageRequest): Promise<PanelPageResult> => {
    if (input.resource !== 'taskDetail' || input.taskId !== task.id) throw new Error('Wrong selected task');
    const base = { resource: 'taskDetail' as const, version: snapshot.version, nextCursor: null };
    switch (input.field) {
      case 'resultSummary': return { ...base, items: [{ field: 'resultSummary', value: input.cursor === undefined ? { text: 'А🙂', offsetBytes: 0, totalBytes: 8 } : { text: 'Б', offsetBytes: 6, totalBytes: 8 } }], total: 1, nextCursor: input.cursor === undefined ? 'summary-next' : null };
      case 'resultEvidence': return input.cursor === undefined
        ? { ...base, items: [{ field: 'resultEvidence', index: 0, value: 'evidence-one' }], total: 2, nextCursor: 'evidence-next' }
        : { ...base, items: [{ field: 'resultEvidence', index: 1, value: 'evidence-two' }], total: 2 };
      case 'resultChecks': return { ...base, items: [{ field: 'resultChecks', index: 0, value: { command: 'node actual-check', status: 'passed' } }], total: 1 };
      case 'waitReasonMessage': return { ...base, items: [{ field: 'waitReasonMessage', value: input.cursor === undefined ? { text: 'Ж🙂', offsetBytes: 0, totalBytes: 8 } : { text: 'Я', offsetBytes: 6, totalBytes: 8 } }], total: 1, nextCursor: input.cursor === undefined ? 'wait-next' : null };
      case 'waitReasonRelatedIds': return { ...base, items: [{ field: 'waitReasonRelatedIds', index: 0, value: 'dependency-42' }], total: 1 };
      case 'resultArtifact': return { ...base, items: [{ field: 'resultArtifact', value: null }], total: 1 };
      case 'resultFindings': return { ...base, items: [], total: 0 };
      default: throw new Error('Unexpected non-lazy result field');
    }
  };
  const page = vi.fn(read), h = fakePanel({ snapshot, page });
  render(<AgentTeamsPanel client={h.client} projectId="project" originThreadId="captain-thread" environmentId="environment" width={1200} />);
  const graph = await screen.findByRole('region', { name: 'Граф задач' });
  fireEvent.click(within(graph).getByRole('button', { name: /Implement · Фокс/ }));
  expect(await screen.findByText('А🙂')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Загрузить: Доказательства задачи' })).toBeNull();
  const summary = screen.getByRole('region', { name: 'Сводка результата задачи' });
  expect(within(summary).getByText('Показано 6 / 8 байт · данные неполные')).toBeTruthy();
  fireEvent.click(within(summary).getByRole('button', { name: 'Загрузить ещё: Сводка результата задачи' }));
  expect(await within(summary).findByText('А🙂Б')).toBeTruthy();
  expect(within(summary).getByText('Показано 8 / 8 байт')).toBeTruthy();
  expect(await screen.findByText('node actual-check')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Развернуть команду проверки' }));
  const dialog = screen.getByRole('dialog', { name: 'Команда проверки' });
  expect(within(dialog).getByText('node actual-check')).toBeTruthy();
  fireEvent.click(within(dialog).getByRole('button', { name: 'Закрыть' }));
  expect(screen.queryByRole('dialog', { name: 'Команда проверки' })).toBeNull();
  const prototype = HTMLDialogElement.prototype;
  Object.defineProperty(prototype, 'showModal', { configurable: true, value() { this.setAttribute('open', ''); } });
  Object.defineProperty(prototype, 'close', { configurable: true, value() { this.removeAttribute('open'); } });
  try {
    fireEvent.click(screen.getByRole('button', { name: 'Развернуть команду проверки' }));
    const reopened = screen.getByRole('dialog', { name: 'Команда проверки' });
    fireEvent.keyDown(reopened, { key: 'Escape' });
    fireEvent(reopened, new Event('cancel', { bubbles: false, cancelable: true }));
    expect(screen.queryByRole('dialog', { name: 'Команда проверки' })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Развернуть команду проверки' }));
  } finally {
    delete (prototype as { showModal?: unknown }).showModal;
    delete (prototype as { close?: unknown }).close;
  }
  await waitFor(() => {
    expect(screen.queryByRole('region', { name: 'Замечания задачи' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Артефакт результата задачи' })).toBeNull();
  });
  const wait = screen.getByRole('region', { name: 'Полная причина ожидания' });
  expect(await within(wait).findByText('Ж🙂')).toBeTruthy();
  expect(within(wait).getByText('Показано 6 / 8 байт · данные неполные')).toBeTruthy();
  fireEvent.click(within(wait).getByRole('button', { name: 'Загрузить ещё: Полная причина ожидания' }));
  expect(await within(wait).findByText('Ж🙂Я')).toBeTruthy();
  expect(within(wait).getByText('Показано 8 / 8 байт')).toBeTruthy();
  expect(page).toHaveBeenCalledWith({ teamId: 'team', version: snapshot.version, resource: 'taskDetail', taskId: task.id, field: 'waitReasonMessage', cursor: 'wait-next' });
  expect(await screen.findByText('dependency-42')).toBeTruthy();
  expect(await screen.findByText('evidence-one')).toBeTruthy();
  const evidence = screen.getByRole('region', { name: 'Доказательства задачи' });
  expect(within(evidence).getByText('Показано 1 / 2 · данные неполные')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Загрузить ещё: Доказательства задачи' }));
  expect(await screen.findByText('evidence-two')).toBeTruthy();
  expect(within(evidence).getByText('Показано 2 / 2')).toBeTruthy();
  expect(screen.getByText('evidence-one')).toBeTruthy();
  expect(page).toHaveBeenCalledWith({ teamId: 'team', version: snapshot.version, resource: 'taskDetail', taskId: task.id, field: 'resultEvidence', cursor: 'evidence-next' });
});
