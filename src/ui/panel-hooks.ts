import { useCallback, useEffect, useRef, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import type { PanelSnapshot, Team } from '../contracts/index.js';
import type { PanelSnapshotView } from './state/types.js';
import type { ConfirmAction } from './Management.js';
import type { PanelSelection } from './TaskGraph.js';

type RefreshSnapshot = (teamId: string) => Promise<PanelSnapshot | undefined>;

export function useTeamCreationHandler(preferTeam: (teamId: string | null) => void, setArchived: Dispatch<SetStateAction<boolean>>) {
  return useCallback((teamId: string | null) => {
    preferTeam(teamId);
    setArchived(false);
  }, [preferTeam, setArchived]);
}

export function usePanelRefresh(selectedTeamId: string | null, refreshTeams: () => void, refreshSnapshot: RefreshSnapshot) {
  return useCallback(() => {
    refreshTeams();
    if (selectedTeamId) void refreshSnapshot(selectedTeamId);
  }, [refreshTeams, refreshSnapshot, selectedTeamId]);
}

export function useTeamChooser(selectedTeamId: string | null, selectTeam: (id: string) => void, resetSelection: () => void) {
  return useCallback((teamId: string) => {
    if (teamId === selectedTeamId) return;
    selectTeam(teamId);
    resetSelection();
  }, [selectedTeamId, selectTeam, resetSelection]);
}

export function selectedTeamFor(teams: Team[], snapshot: PanelSnapshotView | null, selectedTeamId: string | null) {
  const listedTeam = teams.find(team => team.id === selectedTeamId);
  if (listedTeam) return listedTeam;
  return snapshot?.team.id === selectedTeamId ? { ...snapshot.team, planVersion: snapshot.version.planVersion } : undefined;
}

export function visibleSnapshotFor(snapshot: PanelSnapshotView | null, selectedTeamId: string | null) {
  return snapshot?.team.id === selectedTeamId ? snapshot : null;
}

export function teamCanBeManaged(snapshot: PanelSnapshotView | null, stale: boolean) {
  return Boolean(snapshot?.permissions.manage) && snapshot?.team.status !== 'archived' && !stale;
}

function nextTeamId(teams: Team[], current: string | null, preferred: string | null) {
  if (preferred && teams.some(team => team.id === preferred)) return preferred;
  return teams.some(team => team.id === current) ? current : (teams[0]?.id ?? null);
}

export function useTeamSelection(teams: Team[]) {
  const [selectedTeamId, setSelectedTeamId] = useState<string | null>(null);
  const preferredTeamId = useRef<string | null>(null);
  useEffect(() => {
    setSelectedTeamId(current => {
      const next = nextTeamId(teams, current, preferredTeamId.current);
      if (next === preferredTeamId.current) preferredTeamId.current = null;
      return next;
    });
  }, [teams]);
  const selectTeam = useCallback((teamId: string) => setSelectedTeamId(teamId), []);
  const preferTeam = useCallback((teamId: string | null) => { preferredTeamId.current = teamId; }, []);
  return { selectedTeamId, selectTeam, preferTeam };
}

function observePanelWidth(root: HTMLElement, onWidth: (width: number) => void) {
  const measure = () => onWidth(root.getBoundingClientRect().width || root.clientWidth);
  measure();
  const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
  observer?.observe(root);
  window.addEventListener('resize', measure);
  return () => {
    observer?.disconnect();
    window.removeEventListener('resize', measure);
  };
}

export function usePanelLayout(width?: number) {
  const rootRef = useRef<HTMLElement | null>(null);
  const [observedWidth, setObservedWidth] = useState(width ?? 0);
  useEffect(() => {
    if (width !== undefined) {
      setObservedWidth(width);
      return;
    }
    const root = rootRef.current;
    if (root) return observePanelWidth(root, setObservedWidth);
  }, [width]);
  return { rootRef, observedWidth, isNarrow: observedWidth > 0 && observedWidth <= 760 };
}
type SelectionSetter = Dispatch<SetStateAction<PanelSelection | null>>;
type FocusReturn = { current: HTMLElement | SVGPathElement | null };

function useMobileDetails(isNarrow: boolean, selection: PanelSelection | null, setMobileDetails: Dispatch<SetStateAction<boolean>>) {
  useEffect(() => {
    if (selection && isNarrow) setMobileDetails(true);
    else if (!isNarrow) setMobileDetails(false);
  }, [selection, isNarrow]);
}

function closeInspectorOnEscape(event: KeyboardEvent, closeInspector: () => void) {
  if (event.key !== 'Escape') return;
  event.preventDefault();
  closeInspector();
}

function useInspectorEscape(selection: PanelSelection | null, closeInspector: () => void) {
  useEffect(() => {
    if (!selection) return;
    const onKeyDown = (event: KeyboardEvent) => closeInspectorOnEscape(event, closeInspector);
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [selection, closeInspector]);
}

function useSelectionActions(selection: PanelSelection | null, isNarrow: boolean, setSelection: SelectionSetter,
  setMobileDetails: Dispatch<SetStateAction<boolean>>, setPreviewEdgeId: Dispatch<SetStateAction<string | null>>, focusReturnRef: FocusReturn) {
  const selectItem = useCallback((next: PanelSelection, opener: HTMLElement | SVGPathElement) => {
    const isSame = selection?.kind === next.kind && selection.id === next.id;
    focusReturnRef.current = opener;
    setSelection(isSame ? null : next);
    setMobileDetails(!isSame && isNarrow);
    setPreviewEdgeId(null);
  }, [selection, isNarrow]);
  const closeInspector = useCallback(() => {
    setSelection(null);
    setMobileDetails(false);
    setPreviewEdgeId(null);
    window.setTimeout(() => focusReturnRef.current?.focus(), 0);
  }, []);
  const resetForTeamChange = useCallback(() => {
    setSelection(null);
    setMobileDetails(false);
    setPreviewEdgeId(null);
  }, []);
  useInspectorEscape(selection, closeInspector);
  return { selectItem, closeInspector, resetForTeamChange };
}

export function useSelectionNavigation(isNarrow: boolean) {
  const [selection, setSelection] = useState<PanelSelection | null>(null);
  const [previewEdgeId, setPreviewEdgeId] = useState<string | null>(null);
  const [mobileDetails, setMobileDetails] = useState(false);
  const focusReturnRef = useRef<HTMLElement | SVGPathElement | null>(null);
  useMobileDetails(isNarrow, selection, setMobileDetails);
  const actions = useSelectionActions(selection, isNarrow, setSelection, setMobileDetails, setPreviewEdgeId, focusReturnRef);
  return { selection, previewEdgeId, setPreviewEdgeId, mobileDetails, ...actions };
}

function rememberDialogFocus(returnFocus: { current: HTMLElement | null }) {
  const active = document.activeElement;
  if (active instanceof HTMLElement) returnFocus.current = active;
}

function restoreDialogFocus(returnFocus: { current: HTMLElement | null }) {
  window.setTimeout(() => returnFocus.current?.focus(), 0);
}

function handleConfirmationEscape(event: KeyboardEvent, closeConfirmation: () => void) {
  if (event.key !== 'Escape') return;
  event.preventDefault();
  closeConfirmation();
}

function useConfirmationEscape(open: boolean, closeConfirmation: () => void) {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => handleConfirmationEscape(event, closeConfirmation);
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, closeConfirmation]);
}

export function useConfirmationDialog() {
  const [confirmation, setConfirmation] = useState<{ message: string; action: () => void } | null>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const requestConfirmation: ConfirmAction = useCallback((message, action) => {
    rememberDialogFocus(returnFocus);
    setConfirmation({ message, action });
  }, []);
  const closeConfirmation = useCallback(() => {
    setConfirmation(null);
    restoreDialogFocus(returnFocus);
  }, []);
  const confirmAction = useCallback(() => {
    const action = confirmation?.action;
    setConfirmation(null);
    action?.();
    restoreDialogFocus(returnFocus);
  }, [confirmation]);
  useConfirmationEscape(Boolean(confirmation), closeConfirmation);
  return { confirmation, requestConfirmation, closeConfirmation, confirmAction };
}
