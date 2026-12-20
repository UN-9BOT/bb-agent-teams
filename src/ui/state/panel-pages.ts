import type {
  DecisionSummary, DependencyEdgeSummary, MemberSummary, PanelClient,
  PanelPageResult, PanelSnapshot, PanelVersion, ReviewGateSummary, SnapshotPage, TaskSummary,
} from '../../contracts/index.js';
import type { PanelPageProgress, PanelSnapshotView } from './types.js';

export interface PanelSummaryPages {
  tasks: TaskSummary[];
  members: MemberSummary[];
  dependencies: DependencyEdgeSummary[];
  gates: ReviewGateSummary[];
  decisions: DecisionSummary[];
}

type SummaryResource = 'tasks' | 'members' | 'dependencies' | 'gates' | 'decisions';
type SummaryPageMap = { [Resource in SummaryResource]: Extract<PanelPageResult, { resource: Resource }> };
type SummaryPage<Resource extends SummaryResource> = SummaryPageMap[Resource];
type SummaryItem<Resource extends SummaryResource> = SummaryPage<Resource>['items'][number];
type PageSlice<T> = { version: PanelVersion; items: T[]; total: number; nextCursor: string | null };
type SummaryPageLoader<T> = (cursor: string) => Promise<PageSlice<T>>;
interface PageCollection<T> {
  total: number;
  items: T[];
  nextCursor: string | null;
  seenCursors: Set<string>;
}

function versionMatches(left: PanelVersion, right: PanelVersion) {
  return left.planVersion === right.planVersion && left.eventCursor === right.eventCursor;
}

function snapshotChanged(): Error {
  return Object.assign(new Error('The team changed while summary pages were loading.'), {
    code: 'conflict', details: { reason: 'snapshot_changed' },
  });
}

export function pageProgress(page: SnapshotPage<unknown>): PanelPageProgress {
  return { loaded: page.items.length, total: page.total, complete: page.nextCursor === null && page.items.length === page.total };
}

export function panelSnapshotView(snapshot: PanelSnapshot): PanelSnapshotView {
  const pageProgressMap = {
    tasks: pageProgress(snapshot.tasks),
    members: pageProgress(snapshot.members),
    dependencies: pageProgress(snapshot.dependencyEdges),
    gates: pageProgress(snapshot.gates),
    decisions: pageProgress(snapshot.decisions),
  };
  const summaryState = Object.values(pageProgressMap).every(progress => progress.complete) ? 'ready' : 'loading';
  return {
    ...snapshot,
    tasks: snapshot.tasks.items,
    members: snapshot.members.items,
    dependencyEdges: snapshot.dependencyEdges.items,
    gates: snapshot.gates.items,
    decisions: snapshot.decisions.items,
    events: snapshot.events.items,
    pageProgress: pageProgressMap,
    summaryState,
    summaryError: null,
    eventsNextCursor: snapshot.events.nextCursor,
    eventsTotal: snapshot.events.total,
    eventsLoading: false,
    eventsError: null,
  };
}

function startPageCollection<T>(first: SnapshotPage<T>): PageCollection<T> {
  if (first.total < first.items.length || (first.nextCursor === null && first.items.length !== first.total)) throw new Error('Summary page count does not match its cursor.');
  return { total: first.total, items: [...first.items], nextCursor: first.nextCursor, seenCursors: new Set() };
}

function reservePageCursor<T>(collection: PageCollection<T>, cursor: string): void {
  if (collection.seenCursors.has(cursor)) throw new Error('Summary page cursor did not advance.');
  collection.seenCursors.add(cursor);
}

function appendSummaryPage<T>(collection: PageCollection<T>, page: PageSlice<T>, version: PanelVersion): void {
  if (!versionMatches(page.version, version) || page.total !== collection.total) throw snapshotChanged();
  if (page.items.length === 0 && page.nextCursor !== null) throw new Error('Summary page returned an empty nonterminal page.');
  collection.items.push(...page.items);
  if (collection.items.length > collection.total) throw new Error('Summary page exceeded its declared total.');
  collection.nextCursor = page.nextCursor;
}

function finishPageCollection<T>(collection: PageCollection<T>): T[] {
  if (collection.nextCursor !== null || collection.items.length !== collection.total) throw new Error('Summary pages ended before the declared total.');
  return collection.items;
}

async function collectPages<T>(first: SnapshotPage<T>, version: PanelVersion, loadPage: SummaryPageLoader<T>): Promise<T[]> {
  const collection = startPageCollection(first);
  while (collection.nextCursor !== null) {
    const cursor = collection.nextCursor;
    reservePageCursor(collection, cursor);
    appendSummaryPage(collection, await loadPage(cursor), version);
  }
  return finishPageCollection(collection);
}

function isSummaryPage<Resource extends SummaryResource>(
  page: PanelPageResult,
  resource: Resource,
): page is SummaryPage<Resource> {
  return page.resource === resource;
}

async function loadSummaryPage<Resource extends SummaryResource>(
  client: PanelClient,
  teamId: string,
  version: PanelVersion,
  resource: Resource,
  cursor: string,
): Promise<SummaryPage<Resource>> {
  const page = await client.page({ teamId, version, resource, cursor });
  if (!isSummaryPage(page, resource)) throw new Error('Unexpected page resource returned for ' + resource + '.');
  return page;
}

async function collectResourcePages<Resource extends SummaryResource>(
  client: PanelClient,
  teamId: string,
  version: PanelVersion,
  resource: Resource,
  first: SnapshotPage<SummaryItem<Resource>>,
): Promise<SummaryItem<Resource>[]> {
  return collectPages(first, version, cursor => loadSummaryPage(client, teamId, version, resource, cursor));
}

export async function loadPanelSummaryPages(client: PanelClient, snapshot: PanelSnapshot): Promise<PanelSummaryPages> {
  const { team, version } = snapshot;
  const [tasks, members, dependencies, gates, decisions] = await Promise.all([
    collectResourcePages(client, team.id, version, 'tasks', snapshot.tasks),
    collectResourcePages(client, team.id, version, 'members', snapshot.members),
    collectResourcePages(client, team.id, version, 'dependencies', snapshot.dependencyEdges),
    collectResourcePages(client, team.id, version, 'gates', snapshot.gates),
    collectResourcePages(client, team.id, version, 'decisions', snapshot.decisions),
  ]);
  return { tasks, members, dependencies, gates, decisions };
}

export function completedProgress(total: number): PanelPageProgress {
  return { loaded: total, total, complete: true };
}
