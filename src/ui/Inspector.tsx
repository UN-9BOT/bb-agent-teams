import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { TaskOutcome } from './task-outcome.js';
import { AttemptOutcome } from './attempt-outcome.js';
import { AttemptTiming } from './attempt-timing.js';
import { EvidenceText as EvidenceValue } from './detail-field.js';
import type { ReactNode } from 'react';
import type {
  Artifact, AttemptSummary, Dependency, Finding, Member, MemberProfile, MemberSummary, OutboxSummary,
  PanelClient, PanelPageRequest, PanelPageResult, PanelTextChunk, ReviewProofDetailItem, TaskDetailItem, TaskPanelDetail, TaskSummary,
} from '../contracts/index.js';
import type { PanelSnapshotView } from './state/index.js';
import { canLoadVersionedCursor, readVersionedPanelPage } from './panel-page-reader.js';
import { errorCodeOf } from './state/types.js';
import { formatTimestamp, graphLayout, TASK_STATUS_LABELS, type GraphEdge } from './graph-model.js';
import type { PanelSelection } from './TaskGraph.js';
import { MemberName, StatusBadge, memberStatusTone, taskStatusTone } from './workflow-presentation.js';

interface InspectorProps {
  client: PanelClient;
  snapshot: PanelSnapshotView;
  selection: PanelSelection;
  children?: ReactNode;
  onClose(): void;
  onSelect(selection: PanelSelection, opener: HTMLElement | SVGPathElement): void;
  onPreviewEdge(id: string | null): void;
  openThread(threadId: string): void;
  refresh(): void;
  isMobile: boolean;
}

export interface TaskInspectorReadState {
  summary: TaskSummary;
  detail: TaskPanelDetail | null;
  detailStale: boolean;
  fields: LoadedTaskFields;
  detailLoading: boolean;
  detailError: string | null;
  loadDetails(): Promise<void>;
  loadMoreField(field: TaskFieldPage): Promise<void>;
  attempts: AttemptSummary[];
  attemptVersion: PanelSnapshotView['version'] | null;
  attemptsStale: boolean;
  attemptTotal: number;
  attemptCursor: string | null;
  attemptsLoaded: boolean;
  attemptLoading: boolean;
  attemptError: string | null;
  loadAttempts(cursor?: string): Promise<void>;
  outbox: OutboxSummary[];
  outboxVersion: PanelSnapshotView['version'] | null;
  outboxStale: boolean;
  outboxTotal: number;
  outboxCursor: string | null;
  outboxLoaded: boolean;
  outboxLoading: boolean;
  outboxError: string | null;
  loadOutbox(cursor?: string): Promise<void>;
}

export interface MemberInspectorReadState {
  summary: MemberSummary;
  profile: MemberProfile | null;
  profileVersion: PanelSnapshotView['version'] | null;
  profileStale: boolean;
  profileLoading: boolean;
  profileError: string | null;
  loadProfile(): Promise<void>;
  sessions: Member['sessionHistory'];
  sessionsVersion: PanelSnapshotView['version'] | null;
  sessionsStale: boolean;
  sessionsLoaded: boolean;
  sessionCursor: string | null;
  sessionsLoading: boolean;
  sessionsError: string | null;
  loadSessions(cursor?: string): Promise<void>;
}

export interface PanelInspectorReads { task?: TaskInspectorReadState; member?: MemberInspectorReadState; }
const PanelInspectorReadsContext = createContext<PanelInspectorReads | null>(null);
export function usePanelInspectorReads() { return useContext(PanelInspectorReadsContext); }

export type TaskFieldPage = 'description' | 'acceptance' | 'dependencies' | 'inputArtifacts';
type LoadedTaskFields = {
  description: string;
  descriptionBytes: number;
  descriptionTotalBytes: number;
  descriptionCursor: string | null;
  acceptance: string[];
  acceptanceCursor: string | null;
  acceptanceTotal: number;
  dependencies: Dependency[];
  dependenciesCursor: string | null;
  dependenciesTotal: number;
  artifacts: Artifact[];
  artifactsCursor: string | null;
  artifactsTotal: number;
  writeResource: string | null;
  writeResourceLoaded: boolean;
};

function emptyTaskFields(): LoadedTaskFields {
  return { description: '', descriptionBytes: 0, descriptionTotalBytes: 0, descriptionCursor: null, acceptance: [], acceptanceCursor: null, acceptanceTotal: 0, dependencies: [], dependenciesCursor: null, dependenciesTotal: 0, artifacts: [], artifactsCursor: null, artifactsTotal: 0, writeResource: null, writeResourceLoaded: false };
}

function versionMatches(left: PanelSnapshotView['version'], right: PanelSnapshotView['version']) {
  return left.planVersion === right.planVersion && left.eventCursor === right.eventCursor;
}

function stalePageError(): Error {
  return Object.assign(new Error('Снимок команды изменился; обновите данные и повторите загрузку.'), { code: 'stale_page' });
}

function refreshIfConflict(cause: unknown, refresh: () => void) {
  if (errorCodeOf(cause) === 'conflict') refresh();
}

function assertPageVersion(page: PanelPageResult, snapshot: PanelSnapshotView, refresh: () => void) {
  if (versionMatches(page.version, snapshot.version)) return;
  refresh();
  throw stalePageError();
}

function taskFieldRequest(teamId: string, version: PanelSnapshotView['version'], taskId: string, field: TaskFieldPage, cursor?: string): PanelPageRequest {
  if (field === 'description') return { resource: 'taskDetail', teamId, version, taskId, field, ...(cursor !== undefined ? { cursor } : {}) };
  if (field === 'acceptance') return { resource: 'taskDetail', teamId, version, taskId, field, ...(cursor !== undefined ? { cursor } : {}) };
  return { resource: 'taskDetail', teamId, version, taskId, field, ...(cursor !== undefined ? { cursor } : {}) };
}

function appendTextChunk(previous: string, previousBytes: number, chunks: PanelTextChunk[]) {
  let text = previous;
  let offset = previousBytes;
  for (const chunk of chunks) {
    if (chunk.offsetBytes !== offset) throw new Error('Текстовая страница пропустила или повторила байтовый диапазон.');
    const bytes = new TextEncoder().encode(chunk.text).length;
    text += chunk.text;
    offset += bytes;
    if (offset > chunk.totalBytes) throw new Error('Текстовая страница превышает заявленную длину.');
  }
  return { text, bytes: offset, totalBytes: chunks[0]?.totalBytes ?? previousBytes };
}

function SafeContent({ value }: { value: string }) {
  return <p className="at-safe-text">{value}</p>;
}


function taskPredecessor(snapshot: PanelSnapshotView, dependencyId: string) {
  const predecessor = snapshot.tasks.find(value => value.id === dependencyId);
  return { id: dependencyId, label: predecessor?.name ?? dependencyId, gate: false };
}

function gatePredecessor(snapshot: PanelSnapshotView, dependencyId: string) {
  const gate = snapshot.gates.find(value => value.id === dependencyId);
  return { id: 'gate:' + dependencyId, label: gate ? 'Шлюз ревью · ' + gate.status : 'Шлюз ревью ' + dependencyId, gate: true };
}

function taskPredecessors(snapshot: PanelSnapshotView, task: TaskSummary) {
  return snapshot.dependencyEdges.filter(edge => edge.taskId === task.id).sort((a, b) => a.index - b.index)
    .map(edge => edge.kind === 'task' ? taskPredecessor(snapshot, edge.dependencyId) : gatePredecessor(snapshot, edge.dependencyId));
}

function taskConsumers(snapshot: PanelSnapshotView, task: TaskSummary) {
  return snapshot.dependencyEdges.filter(edge => edge.kind === 'task' && edge.dependencyId === task.id)
    .map(edge => snapshot.tasks.find(candidate => candidate.id === edge.taskId)).filter((candidate): candidate is TaskSummary => candidate !== undefined);
}

function relatedEdgeId(edges: GraphEdge[], id: string, selectedTaskId: string) {
  return edges.find(edge => edge.from === id && edge.to === selectedTaskId)?.id ?? edges.find(edge => edge.from === selectedTaskId && edge.to === id)?.id;
}

function DependencyButton({ edges, id, label, selectedTaskId, onSelect, onPreviewEdge, gate = false }: {
  edges: GraphEdge[]; id: string; label: string; selectedTaskId: string; onSelect: InspectorProps['onSelect']; onPreviewEdge: InspectorProps['onPreviewEdge']; gate?: boolean;
}) {
  const relatedEdge = relatedEdgeId(edges, id, selectedTaskId);
  const target: PanelSelection = gate ? { kind: 'gate', id: id.slice(5) } : { kind: 'task', id };
  return <button type="button" className="at-link-button" onClick={event => onSelect(target, event.currentTarget)}
    onMouseEnter={() => onPreviewEdge(relatedEdge ?? null)} onMouseLeave={() => onPreviewEdge(null)}
    onFocus={() => onPreviewEdge(relatedEdge ?? null)} onBlur={() => onPreviewEdge(null)}>{label}</button>;
}

function TaskDependencies({ snapshot, task, onSelect, onPreviewEdge }: {
  snapshot: PanelSnapshotView; task: TaskSummary; onSelect: InspectorProps['onSelect']; onPreviewEdge: InspectorProps['onPreviewEdge'];
}) {
  const predecessors = taskPredecessors(snapshot, task);
  const consumers = taskConsumers(snapshot, task);
  const edges = graphLayout(snapshot).edges;
  return <section aria-label="Зависимости"><h4>Зависимости</h4>
    {predecessors.length ? <ul>{predecessors.map(item => <li key={item.id}><DependencyButton edges={edges} id={item.id} label={item.label} selectedTaskId={task.id} onSelect={onSelect} onPreviewEdge={onPreviewEdge} gate={item.gate} /></li>)}</ul> : <p>Нет предшественников.</p>}
    {consumers.length > 0 && <><h5>Задачи, ожидающие эту</h5><ul>{consumers.map(consumer => <li key={consumer.id}><DependencyButton edges={edges} id={consumer.id} label={consumer.name} selectedTaskId={task.id} onSelect={onSelect} onPreviewEdge={onPreviewEdge} /></li>)}</ul></>}
  </section>;
}

function taskDetailItems(page: PanelPageResult, field: TaskDetailItem['field']) {
  if (page.resource !== 'taskDetail') throw new Error('Сервер вернул неверный раздел деталей задачи.');
  return page.items.filter(item => item.field === field);
}

function writeResourceFromPage(page: PanelPageResult) {
  const items = taskDetailItems(page, 'writeResource').flatMap(item => item.field === 'writeResource' ? [item.value] : []);
  if (items.length !== 1 || page.total !== 1 || page.nextCursor !== null) throw new Error('Поле writeResource отсутствует в деталях задачи.');
  return items[0]!;
}

async function requestTaskFieldPage(client: PanelClient, snapshot: PanelSnapshotView, task: TaskSummary, field: TaskFieldPage, cursor: string | undefined, refresh: () => void) {
  const page = await client.page(taskFieldRequest(snapshot.team.id, snapshot.version, task.id, field, cursor));
  if (page.resource !== 'taskDetail') throw new Error('Сервер вернул неверный раздел деталей задачи.');
  assertPageVersion(page, snapshot, refresh);
  return page;
}

type TaskDetailPages = { description: PanelPageResult; acceptance: PanelPageResult; dependencies: PanelPageResult; artifacts: PanelPageResult; resource: PanelPageResult };

async function readTaskDetailPages(client: PanelClient, snapshot: PanelSnapshotView, task: TaskSummary, refresh: () => void): Promise<TaskDetailPages> {
  const [description, acceptance, dependencies, artifacts, resource] = await Promise.all([
    requestTaskFieldPage(client, snapshot, task, 'description', undefined, refresh),
    requestTaskFieldPage(client, snapshot, task, 'acceptance', undefined, refresh),
    requestTaskFieldPage(client, snapshot, task, 'dependencies', undefined, refresh),
    requestTaskFieldPage(client, snapshot, task, 'inputArtifacts', undefined, refresh),
    client.page({ teamId: snapshot.team.id, version: snapshot.version, resource: 'taskDetail', taskId: task.id, field: 'writeResource' }),
  ]);
  assertPageVersion(resource, snapshot, refresh);
  return { description, acceptance, dependencies, artifacts, resource };
}

function fieldsFromTaskDetailPages(pages: TaskDetailPages): LoadedTaskFields {
  const description = appendTextChunk('', 0, taskDetailItems(pages.description, 'description').flatMap(item => item.field === 'description' ? [item.value] : []));
  const acceptance = orderedTaskFieldValues(taskDetailItems(pages.acceptance, 'acceptance'), item => item.field === 'acceptance' ? { index: item.index, value: item.value } : undefined);
  const dependencies = orderedTaskFieldValues(taskDetailItems(pages.dependencies, 'dependencies'), item => item.field === 'dependencies' ? { index: item.index, value: item.value } : undefined);
  const artifacts = orderedTaskFieldValues(taskDetailItems(pages.artifacts, 'inputArtifacts'), item => item.field === 'inputArtifacts' ? { index: item.index, value: item.value } : undefined);
  return {
    ...emptyTaskFields(), description: description.text, descriptionBytes: description.bytes, descriptionTotalBytes: description.totalBytes, descriptionCursor: pages.description.nextCursor,
    acceptance, acceptanceCursor: pages.acceptance.nextCursor, acceptanceTotal: pages.acceptance.total,
    dependencies, dependenciesCursor: pages.dependencies.nextCursor, dependenciesTotal: pages.dependencies.total,
    artifacts, artifactsCursor: pages.artifacts.nextCursor, artifactsTotal: pages.artifacts.total,
    writeResource: writeResourceFromPage(pages.resource), writeResourceLoaded: true,
  };
}

async function readFullTaskDetail(client: PanelClient, snapshot: PanelSnapshotView, task: TaskSummary, refresh: () => void) {
  const detail = await client.getTask({ teamId: snapshot.team.id, taskId: task.id, version: snapshot.version });
  if (!versionMatches(detail.version, snapshot.version)) { refresh(); throw stalePageError(); }
  const pages = await readTaskDetailPages(client, snapshot, task, refresh);
  return { detail, fields: fieldsFromTaskDetailPages(pages) };
}

function taskFieldCursor(fields: LoadedTaskFields, field: TaskFieldPage) {
  return { description: fields.descriptionCursor, acceptance: fields.acceptanceCursor, dependencies: fields.dependenciesCursor, inputArtifacts: fields.artifactsCursor }[field];
}

function orderedTaskFieldValues<T>(items: TaskDetailItem[], select: (item: TaskDetailItem) => { index: number; value: T } | undefined): T[] {
  const ordered = items.flatMap(item => { const selected = select(item); return selected ? [selected] : []; }).sort((a, b) => a.index - b.index);
  return ordered.map(item => item.value);
}

function appendDescriptionTaskField(fields: LoadedTaskFields, page: PanelPageResult): LoadedTaskFields {
  const chunks = taskDetailItems(page, 'description').flatMap(item => item.field === 'description' ? [item.value] : []);
  const appended = appendTextChunk(fields.description, fields.descriptionBytes, chunks);
  return { ...fields, description: appended.text, descriptionBytes: appended.bytes, descriptionTotalBytes: appended.totalBytes, descriptionCursor: page.nextCursor };
}

type IndexedTaskField = 'acceptance' | 'dependencies' | 'inputArtifacts';

function indexedTaskFieldItem(item: TaskDetailItem, field: IndexedTaskField) {
  if (item.field !== field || !('index' in item)) return undefined;
  return { index: item.index, value: item.value };
}

function appendIndexedTaskField(fields: LoadedTaskFields, field: IndexedTaskField, page: PanelPageResult): LoadedTaskFields {
  const values = orderedTaskFieldValues(taskDetailItems(page, field), item => indexedTaskFieldItem(item, field));
  const update = field === 'acceptance'
    ? { acceptance: [...fields.acceptance, ...values] as string[], acceptanceCursor: page.nextCursor }
    : field === 'dependencies'
      ? { dependencies: [...fields.dependencies, ...values] as Dependency[], dependenciesCursor: page.nextCursor }
      : { artifacts: [...fields.artifacts, ...values] as Artifact[], artifactsCursor: page.nextCursor };
  return { ...fields, ...update };
}

function appendTaskFieldPage(fields: LoadedTaskFields, field: TaskFieldPage, page: PanelPageResult): LoadedTaskFields {
  if (field === 'description') return appendDescriptionTaskField(fields, page);
  return appendIndexedTaskField(fields, field, page);
}

type SetTaskFields = (update: LoadedTaskFields | ((current: LoadedTaskFields) => LoadedTaskFields)) => void;

async function loadTaskDetails(client: PanelClient, snapshot: PanelSnapshotView, task: TaskSummary, refresh: () => void, setDetail: (detail: TaskPanelDetail | null) => void, setFields: SetTaskFields, setLoading: (loading: boolean) => void, setError: (error: string | null) => void) {
  setLoading(true); setError(null);
  try {
    const loaded = await readFullTaskDetail(client, snapshot, task, refresh);
    setDetail(loaded.detail); setFields(loaded.fields);
  } catch (cause) { refreshIfConflict(cause, refresh); setError(cause instanceof Error ? cause.message : 'Не удалось загрузить детали задачи.'); }
  finally { setLoading(false); }
}

async function loadMoreTaskField(client: PanelClient, snapshot: PanelSnapshotView, task: TaskSummary, field: TaskFieldPage, cursor: string | null, stale: boolean, refresh: () => void, setFields: SetTaskFields, setError: (error: string | null) => void) {
  if (!cursor || !canLoadVersionedCursor(stale, cursor)) return;
  try {
    const page = await requestTaskFieldPage(client, snapshot, task, field, cursor, refresh);
    setFields(current => appendTaskFieldPage(current, field, page));
  } catch (cause) { refreshIfConflict(cause, refresh); setError(cause instanceof Error ? cause.message : 'Не удалось загрузить продолжение деталей.'); }
}

function useTaskDetailPages(client: PanelClient, snapshot: PanelSnapshotView, task: TaskSummary, refresh: () => void) {
  const [detail, setDetail] = useState<TaskPanelDetail | null>(null);
  const [fields, setFields] = useState<LoadedTaskFields>(emptyTaskFields);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const detailStale = detail !== null && !versionMatches(detail.version, snapshot.version);
  const detailSequence = useRef(0);
  useEffect(() => () => { detailSequence.current += 1; }, []);
  const loadDetails = () => {
    const sequence = ++detailSequence.current;
    return loadTaskDetails(client, snapshot, task, refresh,
      value => { if (sequence === detailSequence.current) setDetail(value); },
      value => { if (sequence === detailSequence.current) setFields(value); },
      value => { if (sequence === detailSequence.current) setDetailLoading(value); },
      value => { if (sequence === detailSequence.current) setDetailError(value); });
  };
  useEffect(() => { void loadDetails(); }, [client, snapshot.team.id, task.id]);
  const loadMoreField = (field: TaskFieldPage) => loadMoreTaskField(client, snapshot, task, field, taskFieldCursor(fields, field), detailStale, refresh, setFields, setDetailError);
  return { detail, fields, detailLoading, detailError, detailStale, loadDetails, loadMoreField };
}

type SummaryReadPage<T> = { items: T[]; version: PanelSnapshotView['version']; total: number; nextCursor: string | null };

function applyCurrentRead(sequence: { current: number }, request: number, apply: () => void) {
  if (request === sequence.current) apply();
}

function useSummaryPageRead<T>(snapshot: PanelSnapshotView, readPage: (cursor?: string) => Promise<SummaryReadPage<T>>, refresh: () => void, fallbackError: string) {
  const [items, setItems] = useState<T[]>([]);
  const [version, setVersion] = useState<PanelSnapshotView['version'] | null>(null);
  const [total, setTotal] = useState(0);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const stale = loaded && version !== null && !versionMatches(version, snapshot.version);
  const sequence = useRef(0);
  useEffect(() => () => { sequence.current += 1; }, []);
  const load = async (nextCursor?: string) => {
    if (!canLoadVersionedCursor(stale, nextCursor)) return;
    const request = ++sequence.current;
    setLoading(true); setError(null);
    try {
      const page = await readPage(nextCursor);
      applyCurrentRead(sequence, request, () => {
        setItems(current => nextCursor !== undefined ? [...current, ...page.items] : page.items);
        setVersion(page.version); setTotal(page.total); setCursor(page.nextCursor); setLoaded(true);
      });
    } catch (cause) {
      applyCurrentRead(sequence, request, () => {
        refreshIfConflict(cause, refresh); setError(cause instanceof Error ? cause.message : fallbackError);
      });
    } finally { applyCurrentRead(sequence, request, () => setLoading(false)); }
  };
  return { items, version, total, cursor, loaded, loading, stale, error, load };
}

function useTaskOutboxPages(client: PanelClient, snapshot: PanelSnapshotView, task: TaskSummary, refresh: () => void) {
  const read = useSummaryPageRead(snapshot,
    cursor => readVersionedPanelPage(client, { teamId: snapshot.team.id, version: snapshot.version, resource: 'outbox', taskId: task.id, ...(cursor !== undefined ? { cursor } : {}) }, snapshot, refresh, assertPageVersion, 'Сервер вернул неверную историю доставки.'),
    refresh, 'Не удалось загрузить историю доставки.');
  useEffect(() => { void read.load(); }, [client, snapshot.team.id, task.id]);
  return { outbox: read.items, outboxVersion: read.version, outboxTotal: read.total, outboxCursor: read.cursor, outboxLoaded: read.loaded, outboxLoading: read.loading, outboxStale: read.stale, outboxError: read.error, loadOutbox: read.load };
}

function useTaskAttemptPages(client: PanelClient, snapshot: PanelSnapshotView, task: TaskSummary, refresh: () => void) {
  const read = useSummaryPageRead(snapshot,
    cursor => readVersionedPanelPage(client, { teamId: snapshot.team.id, version: snapshot.version, resource: 'attempts', taskId: task.id, ...(cursor !== undefined ? { cursor } : {}) }, snapshot, refresh, assertPageVersion, 'Сервер вернул неверную историю попыток.'),
    refresh, 'Не удалось загрузить историю попыток.');
  useEffect(() => { if (task.attemptCount > 0) void read.load(); }, [client, snapshot.team.id, task.id, task.attemptCount > 0]);
  return { attempts: read.items, attemptVersion: read.version, attemptTotal: read.total, attemptCursor: read.cursor, attemptsLoaded: read.loaded, attemptLoading: read.loading, attemptsStale: read.stale, attemptError: read.error, loadAttempts: read.load };
}

function TaskDescriptionContent({ fields, stale, loadMore }: { fields: LoadedTaskFields; stale: boolean; loadMore(field: TaskFieldPage): Promise<void> }) {
  return <section><h5>Постановка</h5><pre className="at-code-block at-task-description">{fields.description}</pre>{!stale && fields.descriptionCursor && <button type="button" onClick={() => void loadMore('description')}>Показать продолжение описания</button>}</section>;
}

function TaskAcceptanceContent({ fields, stale, loadMore }: { fields: LoadedTaskFields; stale: boolean; loadMore(field: TaskFieldPage): Promise<void> }) {
  return <section><h5>Критерии приёмки</h5><ul>{fields.acceptance.map((criterion, index) => <li key={index}><SafeContent value={criterion} /></li>)}</ul>{!stale && fields.acceptanceCursor && <button type="button" onClick={() => void loadMore('acceptance')}>Загрузить ещё критерии</button>}</section>;
}

function TaskDependenciesContent({ fields, stale, loadMore }: { fields: LoadedTaskFields; stale: boolean; loadMore(field: TaskFieldPage): Promise<void> }) {
  return <section><h5>Зависимости задачи</h5><ul>{fields.dependencies.map((dependency, index) => <li key={index}>{dependency.kind === 'gate' ? 'gate:' : ''}{dependency.id}</li>)}</ul>{!stale && fields.dependenciesCursor && <button type="button" onClick={() => void loadMore('dependencies')}>Загрузить ещё зависимости</button>}</section>;
}

function TaskArtifactsContent({ fields, stale, loadMore }: { fields: LoadedTaskFields; stale: boolean; loadMore(field: TaskFieldPage): Promise<void> }) {
  return <section><h5>Входные артефакты</h5><ul>{fields.artifacts.map((artifact, index) => <li key={index}>{artifact.kind} · <EvidenceValue value={artifact.value} /> · {artifact.resource}{artifact.path ? ' · ' + artifact.path : ''}</li>)}</ul>{!stale && fields.artifactsCursor && <button type="button" onClick={() => void loadMore('inputArtifacts')}>Загрузить ещё артефакты</button>}</section>;
}

function TaskDetailContent({ detail, fields, stale, loadMore }: { detail: TaskPanelDetail; fields: LoadedTaskFields; stale: boolean; loadMore(field: TaskFieldPage): Promise<void> }) {
  return <>
    <p>Деталей: {detail.counts.acceptance} критериев, {detail.counts.inputArtifacts} артефактов.</p>
    <TaskDescriptionContent fields={fields} stale={stale} loadMore={loadMore} />
    <TaskAcceptanceContent fields={fields} stale={stale} loadMore={loadMore} />
    <TaskDependenciesContent fields={fields} stale={stale} loadMore={loadMore} />
    <TaskArtifactsContent fields={fields} stale={stale} loadMore={loadMore} />
  </>;
}

function TaskDetailPanel({ detail, fields, loading, error, stale, loadDetails, loadMore }: {
  detail: TaskPanelDetail | null; fields: LoadedTaskFields; loading: boolean; error: string | null; stale: boolean; loadDetails(): Promise<void>; loadMore(field: TaskFieldPage): Promise<void>;
}) {
  return <section aria-label="Подробности задачи"><h4>Детали задачи</h4>
    {(error || stale) && <button type="button" disabled={loading} onClick={() => void loadDetails()}>Повторить загрузку деталей</button>}
    {loading && <p role="status">Загружаем детали задачи…</p>}{error && <p role="alert">{error}</p>}
    {stale && <p role="status">Детали основаны на предыдущей версии; перезагрузите их перед действием.</p>}
    {detail && <TaskDetailContent detail={detail} fields={fields} stale={stale} loadMore={loadMore} />}
  </section>;
}

function TaskAttemptControls({ error, loading, stale, loadAttempts }: { error: string | null; loading: boolean; stale: boolean; loadAttempts(cursor?: string): Promise<void> }) {
  return <>
    {stale && <p role="status">История попыток относится к предыдущей версии; перезагрузите её перед просмотром деталей.</p>}
    {(stale || error) && <button type="button" disabled={loading} onClick={() => void loadAttempts()}>{loading ? 'Загружаем…' : stale ? 'Перезагрузить историю попыток' : 'Загрузить историю попыток'}</button>}
  </>;
}

function TaskAttemptRows({ attempts, cursor, loaded, loading, error, stale, loadAttempts, client, snapshot, refresh, openThread }: {
  attempts: AttemptSummary[]; cursor: string | null; loaded: boolean; loading: boolean; error: string | null; stale: boolean;
  loadAttempts(cursor?: string): Promise<void>; client: PanelClient; snapshot: PanelSnapshotView; refresh(): void; openThread: InspectorProps['openThread'];
}) {
  return <>
    {loaded && !stale && attempts.length === 0 && <p>Попыток пока нет.</p>}{error && <p role="alert">{error}</p>}
    {!stale && attempts.map(attempt => <AttemptSummaryRow key={attempt.id} attempt={attempt} openThread={openThread} client={client} snapshot={snapshot} refresh={refresh} />)}
    {!stale && cursor && <button type="button" disabled={loading} onClick={() => void loadAttempts(cursor)}>Загрузить ещё попытки</button>}
  </>;
}

function TaskAttemptPanel({ task, attempts, total, cursor, loaded, loading, error, stale, loadAttempts, client, snapshot, refresh, openThread }: {
  task: TaskSummary; attempts: AttemptSummary[]; total: number; cursor: string | null; loaded: boolean; loading: boolean; error: string | null; stale: boolean;
  loadAttempts(cursor?: string): Promise<void>; client: PanelClient; snapshot: PanelSnapshotView; refresh(): void; openThread: InspectorProps['openThread'];
}) {
  return <section aria-label="История попыток"><h4>История попыток ({loaded && !stale ? total : task.attemptCount})</h4>
    <TaskAttemptControls error={error} loading={loading} stale={stale} loadAttempts={loadAttempts} />
    <TaskAttemptRows attempts={attempts} cursor={cursor} loaded={loaded} loading={loading} error={error} stale={stale} loadAttempts={loadAttempts} client={client} snapshot={snapshot} refresh={refresh} openThread={openThread} />
  </section>;
}

function TaskDetails({ client, snapshot, task, onSelect, onPreviewEdge, openThread, refresh, children }: {
  client: PanelClient; snapshot: PanelSnapshotView; task: TaskSummary; onSelect: InspectorProps['onSelect']; onPreviewEdge: InspectorProps['onPreviewEdge']; openThread: InspectorProps['openThread']; refresh: InspectorProps['refresh']; children?: ReactNode;
}) {
  const member = snapshot.members.find(value => value.id === task.memberId);
  const detail = useTaskDetailPages(client, snapshot, task, refresh);
  const outbox = useTaskOutboxPages(client, snapshot, task, refresh);
  const history = useTaskAttemptPages(client, snapshot, task, refresh);
  const reads: TaskInspectorReadState = { summary: task, ...detail, ...history, ...outbox };
  return <PanelInspectorReadsContext.Provider value={{ task: reads }}><>
    <h3 title={task.name}>{task.name}</h3>
    <p className="at-status-line"><StatusBadge tone={taskStatusTone(task.status)} label={TASK_STATUS_LABELS[task.status] ?? 'Статус уточняется'} />{task.waitReasonCode && <> · Ожидание: {task.waitReasonCode}</>}</p>
    {task.waitReasonCode && <section aria-label="Причина ожидания"><h4>Причина ожидания</h4><p>{task.waitReasonCode}</p></section>}
    <section><h4>Исполнитель</h4><span>{member ? <><MemberName member={member} members={snapshot.members} /> · {member.role}</> : 'Без исполнителя'}</span></section>
    <TaskDependencies snapshot={snapshot} task={task} onSelect={onSelect} onPreviewEdge={onPreviewEdge} />
    <TaskDetailPanel detail={detail.detail} fields={detail.fields} loading={detail.detailLoading} error={detail.detailError} stale={detail.detailStale} loadDetails={detail.loadDetails} loadMore={detail.loadMoreField} />
    <TaskOutcome client={client} task={task} teamId={snapshot.team.id} version={snapshot.version} refresh={refresh} />
    <TaskAttemptPanel task={task} attempts={history.attempts} total={history.attemptTotal} cursor={history.attemptCursor} loaded={history.attemptsLoaded} loading={history.attemptLoading} error={history.attemptError} stale={history.attemptsStale} loadAttempts={history.loadAttempts} client={client} snapshot={snapshot} refresh={refresh} openThread={openThread} />
    {children}
  </></PanelInspectorReadsContext.Provider>;
}



function AttemptThreadButton({ attempt, openThread }: { attempt: AttemptSummary; openThread: InspectorProps['openThread'] }) {
  return attempt.threadId ? <button type="button" onClick={() => openThread(attempt.threadId!)}>Открыть тред попытки {attempt.number}</button>
    : <button type="button" disabled>Тред попытки {attempt.number} недоступен</button>;
}

function AttemptSummaryRow({ attempt, openThread, client, snapshot, refresh }: { attempt: AttemptSummary; openThread: InspectorProps['openThread']; client: PanelClient; snapshot: PanelSnapshotView; refresh(): void }) {
  return <details>
    <summary title="Отдельный запуск задачи. Раскройте, чтобы увидеть время, назначение и отчёт.">Попытка {attempt.number} · {attempt.status}</summary>
    <AttemptTiming attempt={attempt} />
    <p>Поток: {attempt.threadId ?? 'Тред не привязан'}</p>
    <AttemptOutcome client={client} attempt={attempt} teamId={snapshot.team.id} version={snapshot.version} refresh={refresh} />
    <AttemptThreadButton attempt={attempt} openThread={openThread} />
  </details>;
}

async function readMemberProfilePage(client: PanelClient, snapshot: PanelSnapshotView, member: MemberSummary, refresh: () => void) {
  const page = await readVersionedPanelPage(client, { teamId: snapshot.team.id, version: snapshot.version, resource: 'memberDetail', memberId: member.id, field: 'profile' }, snapshot, refresh, assertPageVersion, 'Сервер вернул неверный профиль участника.');
  const item = page.items.find(value => value.field === 'profile');
  if (!item) throw new Error('Профиль участника не найден.');
  return { profile: item.value, version: page.version };
}

function useMemberProfilePage(client: PanelClient, snapshot: PanelSnapshotView, member: MemberSummary, refresh: () => void) {
  const [profile, setProfile] = useState<MemberProfile | null>(null);
  const [version, setVersion] = useState<PanelSnapshotView['version'] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const stale = profile !== null && version !== null && !versionMatches(version, snapshot.version);
  const load = async () => {
    setLoading(true); setError(null);
    try {
      const page = await readMemberProfilePage(client, snapshot, member, refresh);
      setProfile(page.profile); setVersion(page.version);
    } catch (cause) { refreshIfConflict(cause, refresh); setError(cause instanceof Error ? cause.message : 'Не удалось загрузить профиль.'); }
    finally { setLoading(false); }
  };
  return { profile, version, stale, loading, error, load };
}

async function readMemberSessionPage(client: PanelClient, snapshot: PanelSnapshotView, member: MemberSummary, cursor: string | undefined, refresh: () => void) {
  const page = await client.page({ teamId: snapshot.team.id, version: snapshot.version, resource: 'memberDetail', memberId: member.id, field: 'sessionHistory', ...(cursor !== undefined ? { cursor } : {}) });
  if (page.resource !== 'memberDetail') throw new Error('Сервер вернул неверную историю сессий.');
  assertPageVersion(page, snapshot, refresh);
  const sessions = page.items.flatMap(item => item.field === 'sessionHistory' ? [{ index: item.index, value: item.value }] : []).sort((a, b) => a.index - b.index).map(item => item.value);
  return { sessions, version: page.version, cursor: page.nextCursor };
}

function useMemberSessionPages(client: PanelClient, snapshot: PanelSnapshotView, member: MemberSummary, refresh: () => void) {
  const [sessions, setSessions] = useState<Member['sessionHistory']>([]);
  const [version, setVersion] = useState<PanelSnapshotView['version'] | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const stale = loaded && version !== null && !versionMatches(version, snapshot.version);
  const load = async (nextCursor?: string) => {
    if (!canLoadVersionedCursor(stale, nextCursor)) return;
    setLoading(true); setError(null);
    try {
      const page = await readMemberSessionPage(client, snapshot, member, nextCursor, refresh);
      setSessions(current => nextCursor !== undefined ? [...current, ...page.sessions] : page.sessions);
      setVersion(page.version); setLoaded(true); setCursor(page.cursor);
    } catch (cause) { refreshIfConflict(cause, refresh); setError(cause instanceof Error ? cause.message : 'Не удалось загрузить историю сессий.'); }
    finally { setLoading(false); }
  };
  return { sessions, version, loaded, cursor, stale, loading, error, load };
}

function MemberProfilePanel({ read }: { read: ReturnType<typeof useMemberProfilePage> }) {
  return <>
    {(!read.profile || read.stale) && <button type="button" disabled={read.loading} onClick={() => void read.load()}>{read.loading ? 'Загружаем профиль…' : read.profile ? 'Обновить профиль участника' : 'Загрузить профиль участника'}</button>}
    {read.stale && <p role="status">Профиль основан на предыдущей версии; обновите его перед действием.</p>}
    {read.error && <p role="alert">{read.error}</p>}
    {read.profile && !read.stale && <section aria-label="Профиль участника"><dl><dt>Модель</dt><dd>{read.profile.provider} · {read.profile.model} · {read.profile.reasoning}</dd><dt>Окружение</dt><dd>{read.profile.environmentId}</dd><dt>Инструкции</dt><dd><SafeContent value={read.profile.instructions} /></dd></dl></section>}
  </>;
}

function MemberSessionControls({ read }: { read: ReturnType<typeof useMemberSessionPages> }) {
  return <>
    {read.stale && <p role="status">История сессий относится к предыдущей версии; перезагрузите её перед просмотром деталей.</p>}
    {(!read.loaded || read.stale) && <button type="button" disabled={read.loading} onClick={() => void read.load()}>{read.loading ? 'Загружаем…' : read.stale ? 'Перезагрузить историю сессий' : 'Загрузить историю сессий'}</button>}
    {read.error && <p role="alert">{read.error}</p>}
  </>;
}

function MemberSessionRows({ read, openThread }: { read: ReturnType<typeof useMemberSessionPages>; openThread(threadId: string): void }) {
  if (read.stale) return null;
  return <ul>{read.sessions.map((session, index) => <li key={session.threadId + index}>{session.role} · {session.model} · {formatTimestamp(session.replacedAt)} · {session.threadId}<button type="button" onClick={() => openThread(session.threadId)}>Открыть</button></li>)}</ul>;
}

function MemberSessionContinuation({ read }: { read: ReturnType<typeof useMemberSessionPages> }) {
  if (read.stale || !read.cursor) return null;
  return <button type="button" disabled={read.loading} onClick={() => void read.load(read.cursor ?? undefined)}>Загрузить ещё сессии</button>;
}

function MemberSessionPanel({ read, openThread }: { read: ReturnType<typeof useMemberSessionPages>; openThread(threadId: string): void }) {
  return <section aria-label="История сессий"><h4>История сессий</h4>
    <MemberSessionControls read={read} />
    <MemberSessionRows read={read} openThread={openThread} />
    <MemberSessionContinuation read={read} />
  </section>;
}

function MemberTaskList({ tasks, onSelect }: { tasks: TaskSummary[]; onSelect: InspectorProps['onSelect'] }) {
  return <section aria-label="Задачи участника"><h4>Назначенные задачи</h4><ul>
    {tasks.map(task => <li key={task.id}><button type="button" onClick={event => onSelect({ kind: 'task', id: task.id }, event.currentTarget)}>{task.name} · {TASK_STATUS_LABELS[task.status]}</button></li>)}
  </ul></section>;
}

function MemberDetails({ client, snapshot, member, onSelect, openThread, refresh, children }: {
  client: PanelClient; snapshot: PanelSnapshotView; member: MemberSummary; onSelect: InspectorProps['onSelect']; openThread: InspectorProps['openThread']; refresh: InspectorProps['refresh']; children?: ReactNode;
}) {
  const profile = useMemberProfilePage(client, snapshot, member, refresh);
  const sessions = useMemberSessionPages(client, snapshot, member, refresh);
  const tasks = snapshot.tasks.filter(task => task.memberId === member.id);
  const active = tasks.find(task => task.status === 'running' || task.status === 'dispatching');
  const reads: MemberInspectorReadState = { summary: member, profile: profile.profile, profileVersion: profile.version, profileStale: profile.stale, profileLoading: profile.loading, profileError: profile.error, loadProfile: profile.load,
    sessions: sessions.sessions, sessionsVersion: sessions.version, sessionsStale: sessions.stale, sessionsLoaded: sessions.loaded, sessionCursor: sessions.cursor, sessionsLoading: sessions.loading, sessionsError: sessions.error, loadSessions: sessions.load };
  const completed = tasks.filter(task => task.status === 'succeeded').length;
  return <PanelInspectorReadsContext.Provider value={{ member: reads }}><>
    <h3 title={member.name}><MemberName member={member} members={snapshot.members} /></h3>
    <p>{member.role} · <StatusBadge tone={memberStatusTone(member.status)} label={member.status} /> · {completed} / {tasks.length} загруженных задач выполнено</p>
    <dl><dt>Права</dt><dd>{member.permissionMode}</dd><dt>Тред</dt><dd>{member.threadId ?? 'Не привязан'}</dd><dt>Сессий</dt><dd>{member.sessionCount}</dd></dl>
    {active && <p>Текущее поручение: {active.name}</p>}
    {member.threadId && <button type="button" onClick={() => openThread(member.threadId!)}>Открыть тред участника</button>}
    <MemberProfilePanel read={profile} />
    <MemberSessionPanel read={sessions} openThread={openThread} />
    <MemberTaskList tasks={tasks} onSelect={onSelect} />
    {children}
  </></PanelInspectorReadsContext.Provider>;
}

function EdgeSelectionDetails({ snapshot, selection, onSelect }: InspectorProps) {
  if (selection.kind !== 'edge') return null;
  const edge = graphLayout(snapshot).edges.find(value => value.id === selection.id);
  if (!edge) return <p role="status">Связь отсутствует в текущем снимке графа; выбор сохранён.</p>;
  const reasonCode = snapshot.tasks.find(value => value.id === edge.to)?.waitReasonCode;
  return <section aria-label="Детали связи"><h3>Зависимость</h3><p>{edge.from} → {edge.to}</p>{reasonCode && <p>Причина ожидания: {reasonCode}</p>}
    <button type="button" onClick={event => onSelect({ kind: 'task', id: edge.from }, event.currentTarget)}>Открыть предшественника</button>
    <button type="button" onClick={event => onSelect({ kind: 'task', id: edge.to }, event.currentTarget)}>Открыть потребителя</button>
  </section>;
}

async function readProofArtifact(client: PanelClient, snapshot: PanelSnapshotView, roundId: string, refresh: () => void) {
  const page = await client.page({ teamId: snapshot.team.id, version: snapshot.version, resource: 'proofDetail', roundId, field: 'artifact' });
  if (page.resource !== 'proofDetail') throw new Error('Сервер вернул неверное доказательство ревью.');
  assertPageVersion(page, snapshot, refresh);
  return { artifact: page.items.find(item => item.field === 'artifact')?.value ?? null, version: page.version };
}

function useProofArtifact(client: PanelClient, snapshot: PanelSnapshotView, roundId: string, refresh: () => void) {
  const [artifact, setArtifact] = useState<Artifact | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [version, setVersion] = useState<PanelSnapshotView['version'] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const stale = loaded && version !== null && !versionMatches(version, snapshot.version);
  const load = async () => {
    setLoading(true); setError(null);
    try {
      const page = await readProofArtifact(client, snapshot, roundId, refresh);
      setArtifact(page.artifact); setVersion(page.version); setLoaded(true);
    } catch (cause) { refreshIfConflict(cause, refresh); setError(cause instanceof Error ? cause.message : 'Не удалось загрузить доказательство.'); }
    finally { setLoading(false); }
  };
  return { artifact, loaded, stale, loading, error, load };
}

function LazyReadControls({ stale, loaded, loading, error, staleMessage, loadingText, loadText, reloadText, load }: {
  stale: boolean; loaded: boolean; loading: boolean; error: string | null; staleMessage: string; loadingText: string; loadText: string; reloadText: string; load(): void;
}) {
  return <>
    {stale && <p role="status">{staleMessage}</p>}
    {(!loaded || stale) && <button type="button" disabled={loading} onClick={load}>{loading ? loadingText : stale ? reloadText : loadText}</button>}
    {error && <p role="alert">{error}</p>}
  </>;
}

function ProofArtifactContent({ proof }: { proof: ReturnType<typeof useProofArtifact> }) {
  if (!proof.loaded || proof.stale) return null;
  if (!proof.artifact) return <p>Артефакт доказательства отсутствует.</p>;
  return <p>{proof.artifact.kind} · <EvidenceValue value={proof.artifact.value} /> · {proof.artifact.resource}{proof.artifact.path ? ' · ' + proof.artifact.path : ''}</p>;
}

function ReviewLazySection({ label, title, controls, children }: { label: string; title: string; controls: ReactNode; children: ReactNode }) {
  return <section aria-label={label}><h4>{title}</h4>{controls}{children}</section>;
}

async function readProofFindings(client: PanelClient, snapshot: PanelSnapshotView, roundId: string, cursor: string | undefined, refresh: () => void) {
  const page = await client.page({ teamId: snapshot.team.id, version: snapshot.version, resource: 'proofDetail', roundId, field: 'findings', ...(cursor !== undefined ? { cursor } : {}) });
  if (page.resource !== 'proofDetail') throw new Error('Сервер вернул неверные замечания ревью.');
  assertPageVersion(page, snapshot, refresh);
  const findings = page.items.flatMap((item: ReviewProofDetailItem) => item.field === 'findings' ? [{ index: item.index, value: item.value }] : []).sort((a, b) => a.index - b.index).map(item => item.value);
  return { findings, version: page.version, cursor: page.nextCursor, total: page.total };
}

function useReviewFindings(client: PanelClient, snapshot: PanelSnapshotView, roundId: string, refresh: () => void) {
  const [findings, setFindings] = useState<Finding[]>([]);
  const [version, setVersion] = useState<PanelSnapshotView['version'] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [total, setTotal] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const stale = loaded && version !== null && !versionMatches(version, snapshot.version);
  const load = async (nextCursor?: string) => {
    if (!canLoadVersionedCursor(stale, nextCursor)) return;
    setLoading(true); setError(null);
    try {
      const page = await readProofFindings(client, snapshot, roundId, nextCursor, refresh);
      setFindings(current => nextCursor !== undefined ? [...current, ...page.findings] : page.findings);
      setVersion(page.version); setCursor(page.cursor); setTotal(page.total); setLoaded(true);
    } catch (cause) { refreshIfConflict(cause, refresh); setError(cause instanceof Error ? cause.message : 'Не удалось загрузить замечания ревью.'); }
    finally { setLoading(false); }
  };
  return { findings, cursor, total, loaded, stale, loading, error, load };
}

function ReviewFindingsResults({ review }: { review: ReturnType<typeof useReviewFindings> }) {
  return <>
    {!review.stale && review.loaded && review.findings.length === 0 && review.total === 0 && <p>Замечаний нет.</p>}
    {!review.stale && <ul>{review.findings.map((finding, index) => <li key={finding.id + ':' + index}><strong>{finding.severity}</strong> · {finding.location} · {finding.reason} · Проверка: {finding.expectedCheck}</li>)}</ul>}
    {!review.stale && review.cursor && <button type="button" disabled={review.loading} onClick={() => void review.load(review.cursor ?? undefined)}>Загрузить ещё замечания</button>}
  </>;
}

function GateSelectionDetails({ snapshot, selection, client, onSelect, refresh }: {
  snapshot: PanelSnapshotView; selection: PanelSelection; client: PanelClient; onSelect: InspectorProps['onSelect']; refresh: InspectorProps['refresh'];
}) {
  if (selection.kind !== 'gate') return null;
  const gate = snapshot.gates.find(value => value.id === selection.id);
  const roundId = gate?.currentRoundId ?? '';
  const proof = useProofArtifact(client, snapshot, roundId, refresh);
  const review = useReviewFindings(client, snapshot, roundId, refresh);
  if (!gate) return <p role="status">Шлюз отсутствует в загруженном графе; выбор сохранён.</p>;
  return <section aria-label="Детали шлюза ревью"><h3>Шлюз независимого ревью</h3><p>{gate.status}</p><p>Раунд: {gate.currentRoundId}</p><p>Реализация: {gate.implementationTaskId}</p>
    <button type="button" onClick={event => onSelect({ kind: 'task', id: gate.implementationTaskId }, event.currentTarget)}>Открыть реализацию</button>
    <ReviewLazySection label="Доказательство ревью" title="Доказательство" controls={
      <LazyReadControls stale={proof.stale} loaded={proof.loaded} loading={proof.loading} error={proof.error}
        staleMessage="Доказательство относится к предыдущей версии; перезагрузите его." loadingText="Загружаем…"
        loadText="Загрузить доказательство ревью" reloadText="Перезагрузить доказательство ревью" load={() => void proof.load()} />
    }><ProofArtifactContent proof={proof} /></ReviewLazySection>
    <ReviewLazySection label="Замечания ревью" title="Замечания" controls={
      <LazyReadControls stale={review.stale} loaded={review.loaded} loading={review.loading} error={review.error}
        staleMessage="Замечания относятся к предыдущей версии; перезагрузите список." loadingText="Загружаем…"
        loadText="Загрузить замечания ревью" reloadText="Перезагрузить замечания ревью" load={() => void review.load()} />
    }><ReviewFindingsResults review={review} /></ReviewLazySection>
  </section>;
}

function SelectionDetails(props: InspectorProps) {
  if (props.selection.kind === 'task') {
    const task = props.snapshot.tasks.find(value => value.id === props.selection.id);
    if (!task) return <p role="status">Загружаем выбранную задачу; идентификатор сохранён.</p>;
    return <TaskDetails key={props.snapshot.team.id + ':task:' + task.id} client={props.client} snapshot={props.snapshot} task={task} onSelect={props.onSelect} onPreviewEdge={props.onPreviewEdge} openThread={props.openThread} refresh={props.refresh}>{props.children}</TaskDetails>;
  }
  if (props.selection.kind === 'member') {
    const member = props.snapshot.members.find(value => value.id === props.selection.id);
    return member ? <MemberDetails key={props.snapshot.team.id + ':member:' + member.id} snapshot={props.snapshot} member={member} client={props.client} onSelect={props.onSelect} openThread={props.openThread} refresh={props.refresh}>{props.children}</MemberDetails>
      : <p role="status">Загружаем выбранного участника; идентификатор сохранён.</p>;
  }
  if (props.selection.kind === 'edge') return <><EdgeSelectionDetails {...props} />{props.children}</>;
  const gate = props.snapshot.gates.find(value => value.id === props.selection.id);
  return <><GateSelectionDetails key={props.snapshot.team.id + ':gate:' + props.selection.id + ':' + (gate?.currentRoundId ?? 'missing')} snapshot={props.snapshot} selection={props.selection} client={props.client} onSelect={props.onSelect} refresh={props.refresh} />{props.children}</>;
}

function InspectorHeader({ isMobile, onClose }: Pick<InspectorProps, 'isMobile' | 'onClose'>) {
  return <header className="at-inspector-header"><h2>Детали</h2>
    {isMobile && <button type="button" className="at-mobile-back" onClick={onClose}>Назад к графу</button>}
    <button type="button" aria-label="Закрыть детали" onClick={onClose}>Закрыть</button>
  </header>;
}

export function Inspector(props: InspectorProps) {
  return <aside aria-label="Детали задачи" className="at-inspector">
    <InspectorHeader isMobile={props.isMobile} onClose={props.onClose} />
    <SelectionDetails {...props} />
  </aside>;
}
