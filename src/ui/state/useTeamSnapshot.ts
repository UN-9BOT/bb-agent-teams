import { useCallback, useEffect, useRef, useState } from 'react';
import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import type { PanelClient, PanelConnectionState, PanelPageResult, PanelSnapshot } from '../../contracts/index.js';
import { completedProgress, loadPanelSummaryPages, panelSnapshotView, type PanelSummaryPages } from './panel-pages.js';
import { errorCodeOf, errorMessageOf, type PanelLoadState, type PanelSnapshotView } from './types.js';

export interface UseTeamSnapshotOptions {
  client: PanelClient;
  teamId: string | null;
}

export interface TeamSnapshotState {
  snapshot: PanelSnapshotView | null;
  state: PanelLoadState;
  error: string | null;
  stale: boolean;
  refreshing: boolean;
  refresh(teamId?: string): Promise<PanelSnapshot | undefined>;
  loadMoreEvents(): Promise<void>;
}

interface SnapshotSession {
  activeTeamId: string | null;
  requestSequence: number;
  snapshot: PanelSnapshot | null;
  connectionState: PanelConnectionState;
}

interface SnapshotSetters {
  setSnapshot: Dispatch<SetStateAction<PanelSnapshotView | null>>;
  setState: Dispatch<SetStateAction<PanelLoadState>>;
  setError: Dispatch<SetStateAction<string | null>>;
  setStale: Dispatch<SetStateAction<boolean>>;
  setRefreshingTeamId: Dispatch<SetStateAction<string | null>>;
}

function isCurrentSnapshotRequest(session: SnapshotSession, teamId: string, request: number): boolean {
  return request === session.requestSequence && teamId === session.activeTeamId;
}

function activeTeamRequest(requested: string | undefined, active: string | null): string | null {
  const teamId = requested ?? active;
  return teamId === active ? teamId : null;
}

function hasCursorRegression(previous: PanelSnapshot | null, teamId: string, cursor: number): boolean {
  return previous?.team.id === teamId && cursor < previous.version.eventCursor;
}

function applySnapshotResponse(value: PanelSnapshot, teamId: string, request: number, session: SnapshotSession, setters: SnapshotSetters): boolean {
  if (!isCurrentSnapshotRequest(session, teamId, request)) return false;
  if (hasCursorRegression(session.snapshot, teamId, value.version.eventCursor)) {
    setters.setStale(true);
    return false;
  }
  const hasConfirmedSnapshot = session.snapshot?.team.id === teamId;
  if (!hasConfirmedSnapshot) setters.setSnapshot(panelSnapshotView(value));
  setters.setState(session.connectionState === 'disconnected' ? 'disconnected' : hasConfirmedSnapshot ? 'ready' : 'loading');
  setters.setStale(true);
  return true;
}

function applyCurrentSnapshotFailure(cause: unknown, teamId: string, request: number, session: SnapshotSession, setters: SnapshotSetters): void {
  if (isCurrentSnapshotRequest(session, teamId, request)) applySnapshotFailure(cause, teamId, session, setters);
}

function applySnapshotFailure(cause: unknown, teamId: string, session: SnapshotSession, setters: SnapshotSetters): void {
  setters.setError(errorMessageOf(cause));
  if (errorCodeOf(cause) === 'forbidden') {
    session.snapshot = null;
    setters.setSnapshot(null);
    setters.setState('forbidden');
    setters.setStale(false);
  } else if (session.connectionState === 'disconnected') {
    setters.setState('disconnected');
    setters.setStale(session.snapshot?.team.id === teamId);
  } else {
    setters.setState('error');
    setters.setStale(session.snapshot?.team.id === teamId);
  }
}

interface SnapshotLoadRequest { teamId: string; sequence: number; }

function beginSnapshotLoad(
  requestedTeamId: string | undefined,
  session: SnapshotSession,
  setters: SnapshotSetters,
): SnapshotLoadRequest | null {
  const teamId = activeTeamRequest(requestedTeamId, session.activeTeamId);
  if (!teamId) return null;
  const sequence = ++session.requestSequence;
  setters.setRefreshingTeamId(teamId);
  if (session.snapshot?.team.id === teamId) setters.setStale(true);
  else setters.setState(session.connectionState === 'disconnected' ? 'disconnected' : 'loading');
  setters.setError(null);
  return { teamId, sequence };
}

function isSameSnapshotView(current: PanelSnapshotView | null, teamId: string, value: PanelSnapshot): current is PanelSnapshotView {
  return current !== null
    && current.team.id === teamId
    && current.version.planVersion === value.version.planVersion
    && current.version.eventCursor === value.version.eventCursor;
}

function applySummaryPages(
  pages: PanelSummaryPages,
  value: PanelSnapshot,
  teamId: string,
  session: SnapshotSession,
  setters: SnapshotSetters,
): void {
  const progress = {
    tasks: completedProgress(value.tasks.total),
    members: completedProgress(value.members.total),
    dependencies: completedProgress(value.dependencyEdges.total),
    gates: completedProgress(value.gates.total),
    decisions: completedProgress(value.decisions.total),
  };
  session.snapshot = value;
  setters.setSnapshot({
    ...panelSnapshotView(value),
    tasks: pages.tasks,
    members: pages.members,
    dependencyEdges: pages.dependencies,
    gates: pages.gates,
    decisions: pages.decisions,
    pageProgress: progress,
    summaryState: 'ready',
    summaryError: null,
  });
  setters.setState(session.connectionState === 'disconnected' ? 'disconnected' : 'ready');
  setters.setStale(session.connectionState === 'disconnected');
}

function retryChangedSummaryVersion(
  teamId: string,
  changedVersionRetries: number,
  client: PanelClient,
  session: SnapshotSession,
  setters: SnapshotSetters,
): Promise<PanelSnapshot | undefined> {
  const hasConfirmedSnapshot = session.snapshot?.team.id === teamId;
  setters.setState(session.connectionState === 'disconnected' ? 'disconnected' : hasConfirmedSnapshot ? 'ready' : 'loading');
  setters.setStale(true);
  return loadTeamSnapshot(client, session, setters, teamId, changedVersionRetries + 1);
}

function recordSummaryPageFailure(
  cause: unknown,
  value: PanelSnapshot,
  teamId: string,
  session: SnapshotSession,
  setters: SnapshotSetters,
): undefined {
  const message = errorMessageOf(cause);
  setters.setSnapshot(current => isSameSnapshotView(current, teamId, value) && current.summaryState === 'loading'
    ? { ...current, summaryState: 'error', summaryError: message }
    : current);
  setters.setError(message);
  setters.setState(session.connectionState === 'disconnected' ? 'disconnected' : 'error');
  setters.setStale(true);
  return undefined;
}

async function handleSummaryPageFailure(
  cause: unknown,
  value: PanelSnapshot,
  teamId: string,
  sequence: number,
  changedVersionRetries: number,
  client: PanelClient,
  session: SnapshotSession,
  setters: SnapshotSetters,
): Promise<PanelSnapshot | undefined> {
  if (!isCurrentSnapshotRequest(session, teamId, sequence)) return undefined;
  if (errorCodeOf(cause) === 'conflict' && changedVersionRetries < 1) {
    return retryChangedSummaryVersion(teamId, changedVersionRetries, client, session, setters);
  }
  return recordSummaryPageFailure(cause, value, teamId, session, setters);
}

async function loadSnapshotSummary(
  client: PanelClient,
  teamId: string,
  sequence: number,
  changedVersionRetries: number,
  session: SnapshotSession,
  setters: SnapshotSetters,
): Promise<PanelSnapshot | undefined> {
  const value = await client.snapshot(teamId);
  if (!applySnapshotResponse(value, teamId, sequence, session, setters)) return undefined;
  try {
    const pages = await loadPanelSummaryPages(client, value);
    if (!isCurrentSnapshotRequest(session, teamId, sequence)) return undefined;
    applySummaryPages(pages, value, teamId, session, setters);
    return value;
  } catch (cause) {
    return handleSummaryPageFailure(cause, value, teamId, sequence, changedVersionRetries, client, session, setters);
  }
}

async function loadTeamSnapshot(
  client: PanelClient,
  session: SnapshotSession,
  setters: SnapshotSetters,
  requestedTeamId: string | undefined,
  changedVersionRetries = 0,
): Promise<PanelSnapshot | undefined> {
  const request = beginSnapshotLoad(requestedTeamId, session, setters);
  if (!request) return undefined;
  try {
    return await loadSnapshotSummary(client, request.teamId, request.sequence, changedVersionRetries, session, setters);
  } catch (cause) {
    applyCurrentSnapshotFailure(cause, request.teamId, request.sequence, session, setters);
    return undefined;
  } finally {
    if (isCurrentSnapshotRequest(session, request.teamId, request.sequence)) setters.setRefreshingTeamId(null);
  }
}

function clearSelectedSnapshot(session: SnapshotSession, setters: SnapshotSetters): void {
  session.requestSequence++;
  session.snapshot = null;
  setters.setSnapshot(null);
  setters.setState('empty');
  setters.setStale(false);
  setters.setRefreshingTeamId(null);
}

function shouldRefreshFromSignal(signal: { teamId: string; cursor: number }, teamId: string, snapshot: PanelSnapshot | null): boolean {
  return signal.teamId === teamId
    && (snapshot?.team.id !== teamId || signal.cursor > snapshot.version.eventCursor);
}

function subscribeToSnapshotSignals(
  client: PanelClient,
  teamId: string,
  session: SnapshotSession,
  refresh: (teamId?: string) => Promise<PanelSnapshot | undefined>,
  isLive: () => boolean,
): () => void {
  return client.subscribe(signal => {
    if (isLive() && shouldRefreshFromSignal(signal, teamId, session.snapshot)) void refresh(teamId);
  });
}

type ConnectionAction = 'none' | 'disconnected' | 'reconnected';

function connectionAction(previous: PanelConnectionState, state: PanelConnectionState, initial: boolean): ConnectionAction {
  if (state === 'disconnected') return 'disconnected';
  return !initial && state === 'connected' && previous !== 'connected' ? 'reconnected' : 'none';
}

function applyConnectionAction(
  action: ConnectionAction,
  teamId: string,
  session: SnapshotSession,
  setters: SnapshotSetters,
  refresh: (teamId?: string) => Promise<PanelSnapshot | undefined>,
): void {
  if (action === 'disconnected') {
    setters.setState('disconnected');
    setters.setStale(session.snapshot?.team.id === teamId);
  } else if (action === 'reconnected') {
    setters.setStale(true);
    void refresh(teamId);
  }
}

function subscribeToSnapshotConnection(
  client: PanelClient,
  teamId: string,
  session: SnapshotSession,
  setters: SnapshotSetters,
  refresh: (teamId?: string) => Promise<PanelSnapshot | undefined>,
  isLive: () => boolean,
): () => void {
  let initial = true;
  let previous: PanelConnectionState = 'unknown';
  return client.subscribeConnection(state => {
    if (!isLive()) return;
    const action = connectionAction(previous, state, initial);
    initial = false;
    previous = state;
    session.connectionState = state;
    applyConnectionAction(action, teamId, session, setters, refresh);
  });
}

function subscribeToTeamSnapshots(
  client: PanelClient,
  teamId: string | null,
  session: SnapshotSession,
  refresh: (teamId?: string) => Promise<PanelSnapshot | undefined>,
  setters: SnapshotSetters,
): (() => void) | undefined {
  if (!teamId) {
    clearSelectedSnapshot(session, setters);
    return undefined;
  }

  let live = true;
  const isLive = () => live;
  const unsubscribeSignals = subscribeToSnapshotSignals(client, teamId, session, refresh, isLive);
  const unsubscribeConnection = subscribeToSnapshotConnection(client, teamId, session, setters, refresh, isLive);
  void refresh(teamId);
  return () => {
    live = false;
    unsubscribeSignals();
    unsubscribeConnection();
    session.requestSequence++;
  };
}

type EventPage = Extract<PanelPageResult, { resource: 'events' }>;
type SnapshotWithNextEvent = PanelSnapshotView & { eventsNextCursor: string; eventsLoading: false };
interface EventPageRequest {
  teamId: string;
  version: PanelSnapshotView['version'];
  cursor: string;
  total: number;
  sequence: number;
}

function canLoadMoreEvents(current: PanelSnapshotView | null, session: SnapshotSession): current is SnapshotWithNextEvent {
  return current !== null && session.snapshot !== null && !current.eventsLoading && current.eventsNextCursor !== null;
}

function beginEventPageRequest(
  current: PanelSnapshotView | null,
  session: SnapshotSession,
  sequence: MutableRefObject<number>,
): EventPageRequest | null {
  if (!canLoadMoreEvents(current, session)) return null;
  return { teamId: current.team.id, version: current.version, cursor: current.eventsNextCursor, total: current.eventsTotal, sequence: ++sequence.current };
}

function isCurrentEventRequest(request: EventPageRequest, sequence: MutableRefObject<number>, session: SnapshotSession): boolean {
  return request.sequence === sequence.current && session.activeTeamId === request.teamId;
}

function samePanelVersion(left: PanelSnapshotView['version'], right: PanelSnapshotView['version']): boolean {
  return left.planVersion === right.planVersion && left.eventCursor === right.eventCursor;
}

function eventPageMatchesSnapshot(page: EventPage, request: EventPageRequest, confirmed: PanelSnapshot | null): boolean {
  return confirmed !== null
    && samePanelVersion(confirmed.version, request.version)
    && samePanelVersion(page.version, request.version)
    && page.total === request.total;
}

function eventPageFrom(page: PanelPageResult): EventPage {
  if (page.resource !== 'events') throw new Error('Unexpected page resource returned for events.');
  return page;
}

function sameTeamPlan(current: PanelSnapshotView | null, teamId: string, version: PanelSnapshotView['version']): current is PanelSnapshotView {
  return current !== null && current.team.id === teamId && current.version.planVersion === version.planVersion;
}

function appendEventPage(page: EventPage, request: EventPageRequest, setSnapshot: SnapshotSetters['setSnapshot']): void {
  setSnapshot(current => sameTeamPlan(current, request.teamId, request.version) && samePanelVersion(current.version, request.version)
    ? { ...current, events: [...current.events, ...page.items], eventsNextCursor: page.nextCursor, eventsLoading: false, eventsError: null }
    : current);
}

function refreshStaleEventSnapshot(teamId: string, setStale: SnapshotSetters['setStale'], refresh: (teamId?: string) => Promise<PanelSnapshot | undefined>): void {
  setStale(true);
  void refresh(teamId);
}

function applyEventPageFailure(
  cause: unknown,
  request: EventPageRequest,
  sequence: MutableRefObject<number>,
  session: SnapshotSession,
  setSnapshot: SnapshotSetters['setSnapshot'],
  setStale: SnapshotSetters['setStale'],
  refresh: (teamId?: string) => Promise<PanelSnapshot | undefined>,
): void {
  if (!isCurrentEventRequest(request, sequence, session)) return;
  if (errorCodeOf(cause) === 'conflict') {
    refreshStaleEventSnapshot(request.teamId, setStale, refresh);
    return;
  }
  const message = errorMessageOf(cause);
  setSnapshot(current => sameTeamPlan(current, request.teamId, request.version)
    ? { ...current, eventsLoading: false, eventsError: message }
    : current);
}

async function loadMoreSnapshotEvents(
  client: PanelClient,
  current: PanelSnapshotView | null,
  session: SnapshotSession,
  sequence: MutableRefObject<number>,
  setSnapshot: SnapshotSetters['setSnapshot'],
  setStale: SnapshotSetters['setStale'],
  refresh: (teamId?: string) => Promise<PanelSnapshot | undefined>,
): Promise<void> {
  const request = beginEventPageRequest(current, session, sequence);
  if (!request) return;
  setSnapshot(value => sameTeamPlan(value, request.teamId, request.version)
    ? { ...value, eventsLoading: true, eventsError: null }
    : value);
  try {
    const page = eventPageFrom(await client.page({ teamId: request.teamId, version: request.version, resource: 'events', eventOrder: 'newest', cursor: request.cursor }));
    if (!isCurrentEventRequest(request, sequence, session)) return;
    if (!eventPageMatchesSnapshot(page, request, session.snapshot)) {
      refreshStaleEventSnapshot(request.teamId, setStale, refresh);
      return;
    }
    appendEventPage(page, request, setSnapshot);
  } catch (cause) {
    applyEventPageFailure(cause, request, sequence, session, setSnapshot, setStale, refresh);
  }
}

/** Synchronizes one selected team from full snapshots and cursor-change signals. */
export function useTeamSnapshot({ client, teamId }: UseTeamSnapshotOptions): TeamSnapshotState {
  const [snapshot, setSnapshot] = useState<PanelSnapshotView | null>(null);
  const [state, setState] = useState<PanelLoadState>(teamId ? 'loading' : 'empty');
  const [error, setError] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  const [refreshingTeamId, setRefreshingTeamId] = useState<string | null>(null);
  const session = useRef<SnapshotSession>({ activeTeamId: teamId, requestSequence: 0, snapshot: null, connectionState: 'unknown' });
  session.current.activeTeamId = teamId;
  const setters: SnapshotSetters = { setSnapshot, setState, setError, setStale, setRefreshingTeamId };

  const refresh = useCallback((requestedTeamId?: string) =>
    loadTeamSnapshot(client, session.current, setters, requestedTeamId),
  [client, setSnapshot, setState, setError, setStale, setRefreshingTeamId]);

  const eventRequestSequence = useRef(0);
  const loadMoreEvents = useCallback(
    () => loadMoreSnapshotEvents(client, snapshot, session.current, eventRequestSequence, setSnapshot, setStale, refresh),
    [client, snapshot, refresh, setSnapshot, setStale],
  );

  useEffect(() => {
    const unsubscribe = subscribeToTeamSnapshots(client, teamId, session.current, refresh, setters);
    return () => {
      unsubscribe?.();
      setRefreshingTeamId(current => current === teamId ? null : current);
    };
  }, [client, teamId, refresh, setRefreshingTeamId]);

  return { snapshot, state, error, stale, refreshing: refreshingTeamId === teamId, refresh, loadMoreEvents };
}
