import { useCallback, useState } from 'react';
import type { PanelProps } from '../contracts/index.js';
import { usePanelCommands, useTeamList, useTeamSnapshot } from './state/index.js';
import {
  selectedTeamFor,
  teamCanBeManaged,
  useConfirmationDialog,
  usePanelLayout,
  usePanelRefresh,
  useSelectionNavigation,
  useTeamChooser,
  useTeamCreationHandler,
  useTeamSelection,
  visibleSnapshotFor,
} from './panel-hooks.js';
import { PanelView } from './PanelView.js';

/** A fully typed panel surface. BB access is injected; this component has no direct host imports. */
export function AgentTeamsPanel({ client, projectId, originThreadId, environmentId, width }: PanelProps) {
  const [archived, setArchived] = useState(false);
  const { teams, state: listState, error: listError, refresh: refreshTeams, refreshing: listRefreshing, scopeReady } = useTeamList({ client, projectId, archived });
  const teamSelection = useTeamSelection(teams);
  const { selectedTeamId: currentSelectedTeamId, selectTeam, preferTeam } = teamSelection;
  const selectedTeamId = scopeReady ? currentSelectedTeamId : null;
  const onTeamCreated = useTeamCreationHandler(preferTeam, setArchived);
  const onTeamArchived = useCallback(() => setArchived(true), []);
  const teamSnapshot = useTeamSnapshot({ client, teamId: selectedTeamId });
  const { snapshot, state: snapshotState, error: snapshotError, stale, refreshing: snapshotRefreshing, refresh: refreshSnapshot, loadMoreEvents } = teamSnapshot;
  const refreshing = listRefreshing || snapshotRefreshing;
  const commands = usePanelCommands({ client, selectedTeamId, refreshTeams, refreshSnapshot, onTeamCreated, onTeamArchived });
  const { rootRef, observedWidth, isNarrow } = usePanelLayout(width);
  const navigation = useSelectionNavigation(isNarrow);
  const confirmation = useConfirmationDialog();
  const selectedTeam = selectedTeamFor(teams, snapshot, selectedTeamId);
  const visibleSnapshot = visibleSnapshotFor(snapshot, selectedTeamId);
  const canManage = teamCanBeManaged(snapshot, stale);
  const refresh = usePanelRefresh(selectedTeamId, refreshTeams, refreshSnapshot);
  const chooseTeam = useTeamChooser(selectedTeamId, selectTeam, navigation.resetForTeamChange);

  return <PanelView client={client} projectId={projectId} originThreadId={originThreadId} environmentId={environmentId}
    archived={archived} setArchived={setArchived} teams={teams} listState={listState} listError={listError}
    selectedTeam={selectedTeam} selectedTeamId={selectedTeamId} chooseTeam={chooseTeam} snapshot={visibleSnapshot}
    snapshotState={snapshotState} snapshotError={snapshotError} refreshing={refreshing} canManage={canManage}
    commandPending={commands.pending} executeCommand={commands.executeCommand} requestConfirmation={confirmation.requestConfirmation}
    refresh={refresh} loadMoreEvents={loadMoreEvents} isNarrow={isNarrow} mobileDetails={navigation.mobileDetails} observedWidth={observedWidth} rootRef={rootRef}
    selection={navigation.selection} selectItem={navigation.selectItem} closeInspector={navigation.closeInspector}
    previewEdgeId={navigation.previewEdgeId} setPreviewEdgeId={navigation.setPreviewEdgeId}
    confirmation={confirmation.confirmation} closeConfirmation={confirmation.closeConfirmation} confirmAction={confirmation.confirmAction} />;
}
