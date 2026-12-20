import { useCallback, useEffect, useRef, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import type { CommandInputs, PanelClient, PanelConnectionState, Team } from '../../contracts/index.js';
import { errorCodeOf, errorMessageOf, type PanelLoadState } from './types.js';

export interface UseTeamListOptions {
  client: PanelClient;
  projectId: string;
  archived: boolean;
}

interface TeamListScope { projectId: string; archived: boolean; }
interface TeamListData { scope: TeamListScope | null; teams: Team[]; }

export interface TeamListState {
  teams: Team[];
  state: PanelLoadState;
  error: string | null;
  refreshing: boolean;
  scopeReady: boolean;
  refresh(): void;
}

interface TeamListSetters {
  setData: Dispatch<SetStateAction<TeamListData>>;
  setState: Dispatch<SetStateAction<PanelLoadState>>;
  setError: Dispatch<SetStateAction<string | null>>;
  setRefreshingScope: Dispatch<SetStateAction<TeamListScope | null>>;
}

function sameScope(left: TeamListScope | null, right: TeamListScope): boolean {
  return left !== null && left.projectId === right.projectId && left.archived === right.archived;
}

function subscribeToReconnections(client: PanelClient, refresh: () => void): () => void {
  let live = true;
  let initial = true;
  let previous: PanelConnectionState = 'unknown';
  const unsubscribe = client.subscribeConnection(state => {
    if (!live) return;
    if (initial) {
      initial = false;
      previous = state;
      return;
    }
    const reconnected = state === 'connected' && previous !== 'connected';
    previous = state;
    if (reconnected) refresh();
  });
  return () => { live = false; unsubscribe(); };
}

async function collectTeamPages(
  client: PanelClient,
  projectId: string,
  archived: boolean,
  isCurrent: () => boolean,
): Promise<Team[] | undefined> {
  const teams: Team[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  while (true) {
    if (!isCurrent()) return undefined;
    const input: CommandInputs['team.list'] = cursor === undefined
      ? { projectId, archived, limit: 100 }
      : { projectId, archived, limit: 100, cursor };
    const page = await client.list(input);
    if (!isCurrent()) return undefined;
    teams.push(...page.items);
    if (page.nextCursor === null) return teams;
    if (seenCursors.has(page.nextCursor)) throw new Error('Team list cursor did not advance.');
    seenCursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
}

function beginTeamListRequest(existingData: TeamListData, scope: TeamListScope, setters: TeamListSetters): void {
  const keepCurrentList = sameScope(existingData.scope, scope) && existingData.teams.length > 0;
  setters.setState(keepCurrentList ? 'ready' : 'loading');
  setters.setError(null);
  setters.setRefreshingScope(scope);
}

function publishTeamList(teams: Team[], scope: TeamListScope, setters: TeamListSetters): void {
  setters.setData({ scope, teams });
  setters.setState(teams.length ? 'ready' : 'empty');
  setters.setError(null);
  setters.setRefreshingScope(null);
}

function reportTeamListFailure(cause: unknown, scope: TeamListScope, setters: TeamListSetters): void {
  const forbidden = errorCodeOf(cause) === 'forbidden';
  setters.setData(current => forbidden || !sameScope(current.scope, scope) ? { scope, teams: [] } : current);
  setters.setState(forbidden ? 'forbidden' : 'error');
  setters.setError(errorMessageOf(cause));
  setters.setRefreshingScope(null);
}

function loadTeamListPage(
  client: PanelClient,
  projectId: string,
  archived: boolean,
  request: number,
  currentRequest: () => number,
  existingData: TeamListData,
  setters: TeamListSetters,
): () => void {
  let live = true;
  const isCurrent = () => live && request === currentRequest();
  const scope = { projectId, archived };
  beginTeamListRequest(existingData, scope, setters);
  void collectTeamPages(client, projectId, archived, isCurrent).then(teams => {
    if (!isCurrent() || teams === undefined) return;
    publishTeamList(teams, scope, setters);
  }).catch(cause => {
    if (!isCurrent()) return;
    reportTeamListFailure(cause, scope, setters);
  });
  return () => { live = false; };
}
/** Loads the current project's filtered team page, ignoring stale project/filter responses. */
export function useTeamList({ client, projectId, archived }: UseTeamListOptions): TeamListState {
  const [data, setData] = useState<TeamListData>({ scope: null, teams: [] });
  const [state, setState] = useState<PanelLoadState>('loading');
  const [error, setError] = useState<string | null>(null);
  const [refreshingScope, setRefreshingScope] = useState<TeamListScope | null>(null);
  const [revision, setRevision] = useState(0);
  const requestSequence = useRef(0);
  const dataRef = useRef(data);
  dataRef.current = data;
  const scope = { projectId, archived };
  const scopeReady = sameScope(data.scope, scope);
  const teams = scopeReady ? data.teams : [];
  const refreshing = sameScope(refreshingScope, scope);

  const refresh = useCallback(() => setRevision(value => value + 1), []);

  useEffect(() => subscribeToReconnections(client, refresh), [client, refresh]);

  useEffect(() => {
    const request = ++requestSequence.current;
    return loadTeamListPage(client, projectId, archived, request, () => requestSequence.current, dataRef.current, {
      setData, setState, setError, setRefreshingScope,
    });
  }, [client, projectId, archived, revision]);

  return { teams, state: scopeReady ? state : 'loading', error, refreshing, scopeReady, refresh };
}
