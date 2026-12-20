import { useEffect, useRef, useState } from 'react';
import type { AttemptDetailItem, PanelClient, PanelPageRequest, PanelPageResult, PanelTextChunk, TaskDetailItem } from '../contracts/index.js';
import { errorCodeOf } from './state/types.js';
export type DetailRequest = Extract<PanelPageRequest, { resource: 'taskDetail' | 'attemptDetail' }>;
export type Item = TaskDetailItem | AttemptDetailItem;
type DataPage = { owner: string; binding: string; items: Item[]; cursor: string | null; total: number; loaded: boolean };
export const emptyPage = (): DataPage => ({ owner: '', binding: '', items: [], cursor: null, total: 0, loaded: false });
function ownerKey(request: DetailRequest): string { return JSON.stringify([request.teamId, request.resource, 'taskId' in request ? request.taskId : request.attemptId, request.field]); }
export function textChunk(item: Item): PanelTextChunk[] {
  if (item.field === 'snapshot') return [item.value.text];
  if (item.field === 'resultSummary' || item.field === 'error' || item.field === 'waitReasonMessage') return [item.value];
  return [];
}
function checkText(previous: Item[], next: Item[]): void {
  const before = previous.flatMap(textChunk), after = next.flatMap(textChunk);
  let offset = before.reduce((sum, item) => sum + new TextEncoder().encode(item.text).length, 0);
  for (const item of after) {
    if (item.offsetBytes !== offset) throw new Error('Нарушена последовательность текстовой страницы.');
    if (before[0] && item.totalBytes !== before[0].totalBytes) throw new Error('Изменился размер текстовой страницы.');
    offset += new TextEncoder().encode(item.text).length;
    if (offset > item.totalBytes) throw new Error('Страница превышает объявленный размер.');
  }
}
function detailItems(page: PanelPageResult, request: DetailRequest): Item[] {
  if (page.resource !== 'taskDetail' && page.resource !== 'attemptDetail') throw new Error('Получена другая область деталей.');
  if (page.resource !== request.resource) throw new Error('Получена другая область деталей.');
  if (page.version.planVersion !== request.version.planVersion || page.version.eventCursor !== request.version.eventCursor) throw Object.assign(new Error('Детали относятся к другой версии; обновите снимок.'), { code: 'conflict' });
  if (page.items.some(item => item.field !== request.field)) throw new Error('Получено другое поле деталей.');
  return page.items;
}
export type SnapshotOwner = { taskId: string; memberId: string };
function checkSnapshot(before: Item[], next: Item[], owner?: SnapshotOwner) {
  const snapshots = [...before, ...next].filter(item => item.field === 'snapshot');
  const identity = snapshots.map(item => JSON.stringify([item.value.task, item.value.member, item.value.planVersion]));
  if (identity.some(value => value !== identity[0])) throw new Error('Изменилось неизменяемое назначение.');
  if (owner && snapshots.some(item => item.value.task.id !== owner.taskId || item.value.member.id !== owner.memberId)) throw new Error('Снимок относится к другой задаче или участнику.');
}
type ReadToken = { binding: string; sequence: number };
function sameRead(left: ReadToken, right: ReadToken) { return left.binding === right.binding && left.sequence === right.sequence; }
async function readDetailPage(client: PanelClient, request: DetailRequest, previous: DataPage, cursor?: string, snapshotOwner?: SnapshotOwner): Promise<DataPage> {
  const response = await client.page({ ...request, ...(cursor === undefined ? {} : { cursor }) });
  const items = detailItems(response, request), before = cursor === undefined ? [] : previous.items;
  checkText(before, items); checkSnapshot(before, items, snapshotOwner);
  if (cursor !== undefined && response.nextCursor === cursor) throw new Error('Курсор деталей не продвинулся.');
  const owner = ownerKey(request), binding = owner + ':' + request.version.planVersion + ':' + request.version.eventCursor;
  return { owner, binding, items: [...before, ...items], cursor: response.nextCursor, total: response.total, loaded: true };
}
export function useDetailRead(client: PanelClient, request: DetailRequest, refresh: () => void, snapshotOwner?: SnapshotOwner, autoLoad = false) {
  const owner = ownerKey(request), binding = owner + ':' + request.version.planVersion + ':' + request.version.eventCursor;
  const generation = useRef<ReadToken>({ binding, sequence: 0 }); generation.current.binding = binding;
  const [page, setPage] = useState<DataPage>(emptyPage);
  const [pending, setPending] = useState<string | null>(null);
  const [failure, setFailure] = useState<{ binding: string; message: string } | null>(null);
  useEffect(() => () => { generation.current.sequence += 1; }, []);
  async function load(cursor?: string) {
    const token = { binding, sequence: ++generation.current.sequence }; setPending(binding); setFailure(null);
    try {
      const loaded = await readDetailPage(client, request, page, cursor, snapshotOwner);
      if (sameRead(token, generation.current)) setPage(loaded);
    } catch (reason) {
      if (!sameRead(token, generation.current)) return;
      setFailure({ binding, message: reason instanceof Error ? reason.message : 'Не удалось прочитать детали.' });
      if (errorCodeOf(reason) === 'conflict') refresh();
    } finally { if (sameRead(token, generation.current)) setPending(null); }
  }
  useEffect(() => {
    if (autoLoad) void load();
  }, [autoLoad, client, owner]);
  return { owner, binding, page, pending, failure, load };
}
