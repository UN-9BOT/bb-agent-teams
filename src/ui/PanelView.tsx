import type { Dispatch, RefObject, SetStateAction } from 'react';
import type { PanelProps, Team } from '../contracts/index.js';
import { DecisionsAndJournal, SelectedInspectorTools, TeamLifecycle, type ConfirmAction, type ExecuteCommand } from './Management.js';
import { Inspector } from './Inspector.js';
import { TEAM_STATUS_LABELS } from './graph-model.js';
import { TaskGraph, type PanelSelection } from './TaskGraph.js';
import { panelStyles } from './styles.js';
import type { PanelLoadState, PanelSnapshotView } from './state/index.js';
import { MemberName, StatusBadge, memberStatusTone, teamStatusTone } from './workflow-presentation.js';

type SelectItem = (selection: PanelSelection, opener: HTMLElement | SVGPathElement) => void;
type Confirmation = { message: string; action: () => void } | null;

interface PanelViewProps extends Pick<PanelProps, 'client' | 'projectId' | 'originThreadId' | 'environmentId'> {
  archived: boolean;
  setArchived: Dispatch<SetStateAction<boolean>>;
  teams: Team[];
  listState: PanelLoadState;
  listError: string | null;
  selectedTeam: Team | undefined;
  selectedTeamId: string | null;
  chooseTeam(id: string): void;
  snapshot: PanelSnapshotView | null;
  snapshotState: PanelLoadState;
  snapshotError: string | null;
  refreshing: boolean;
  canManage: boolean;
  commandPending: boolean;
  executeCommand: ExecuteCommand;
  requestConfirmation: ConfirmAction;
  refresh(): void;
  loadMoreEvents(): Promise<void>;
  isNarrow: boolean;
  mobileDetails: boolean;
  observedWidth: number;
  rootRef: RefObject<HTMLElement | null>;
  selection: PanelSelection | null;
  selectItem: SelectItem;
  closeInspector(): void;
  previewEdgeId: string | null;
  setPreviewEdgeId(id: string | null): void;
  confirmation: Confirmation;
  closeConfirmation(): void;
  confirmAction(): void;
}

function summaryCounts(snapshot: PanelSnapshotView) {
  return {
    done: snapshot.tasks.filter(task => task.status === 'succeeded').length,
    total: snapshot.counts.tasks,
    loaded: snapshot.tasks.length,
    active: snapshot.tasks.filter(task => task.status === 'dispatching' || task.status === 'running').length,
    blockers: snapshot.tasks.filter(task => task.status === 'blocked' || task.status === 'waiting_decision' || task.status === 'failed').length,
  };
}

function PanelHeader({ archived, setArchived, isNarrow, mobileDetails, refresh, refreshing }: Pick<PanelViewProps, 'archived' | 'setArchived' | 'isNarrow' | 'mobileDetails' | 'refresh' | 'refreshing'>) {
  return <header className="at-header" hidden={isNarrow && mobileDetails}>
    <h1>Agent Teams</h1>
    <div className="at-tabs" role="group" aria-label="Фильтр команд">
      <span className="at-refresh-slot" data-refreshing={refreshing} aria-hidden={!refreshing}>
        {refreshing && <>
          <svg className="at-refresh-spinner" aria-hidden="true" focusable="false" viewBox="0 0 16 16">
            <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeOpacity=".25" strokeWidth="2" />
            <path d="M14 8a6 6 0 0 0-6-6" fill="none" stroke="currentColor" strokeLinecap="round" strokeWidth="2" />
          </svg>
          <span className="at-visually-hidden" role="status" aria-label="Обновление данных">Обновление данных</span>
        </>}
      </span>
      <button type="button" aria-pressed={!archived} onClick={() => setArchived(false)}>Активные</button>
      <button type="button" aria-pressed={archived} onClick={() => setArchived(true)}>Архив</button>
    </div>
    <button type="button" className="at-button" onClick={refresh}>Обновить</button>
  </header>;
}

function ListFeedback({ state, error, archived }: { state: PanelLoadState; error: string | null; archived: boolean }) {
  if (state === 'loading') return <p role="status">Загружаем команды…</p>;
  if (state === 'empty') return <p role="status">{archived ? 'В архиве пока нет команд.' : 'Команд пока нет.'}</p>;
  if (state === 'error') return <p role="alert" className="at-refresh-error">Не удалось загрузить список команд. {error}</p>;
  if (state === 'forbidden') return <p role="alert">Нет доступа к списку команд. {error}</p>;
  return null;
}

function SnapshotFeedback({ state, error }: { state: PanelLoadState; error: string | null }) {
  const messages: Partial<Record<PanelLoadState, { role: 'status' | 'alert'; className?: string; text: string }>> = {
    loading: { role: 'status', text: 'Загружаем снимок команды…' },
    error: { role: 'alert', className: 'at-refresh-error', text: 'Не удалось загрузить снимок команды.' },
    forbidden: { role: 'alert', text: 'Нет доступа к снимку команды.' },
    disconnected: { role: 'status', className: 'at-stale', text: 'Связь прервана — показан последний подтверждённый снимок.' },
  };
  const message = messages[state];
  if (message) return <p role={message.role} className={message.className}>{message.text} {error}</p>;
  return null;
}

function TeamDirectory({ teams, selectedTeamId, isHidden, chooseTeam }: Pick<PanelViewProps, 'teams' | 'selectedTeamId' | 'chooseTeam'> & { isHidden: boolean }) {
  if (teams.length === 0) return null;
  return <nav aria-label="Команды" className="at-team-list" hidden={isHidden}>
    {teams.map(team => <button key={team.id} type="button" aria-pressed={selectedTeamId === team.id}
      onClick={() => chooseTeam(team.id)} title={team.name}><span>{team.name}</span><small>{TEAM_STATUS_LABELS[team.status]}</small></button>)}
  </nav>;
}

function TeamHeading({ team, snapshot, hidden }: { team: Team; snapshot: PanelSnapshotView | null; hidden: boolean }) {
  const counts = snapshot ? summaryCounts(snapshot) : null;
  return <header className="at-team-heading" hidden={hidden}><div><h2>{team.name}</h2><p><StatusBadge tone={teamStatusTone(team.status)} label={TEAM_STATUS_LABELS[team.status]} /></p></div>
    {counts && <p aria-label="Сводка задач">{snapshot?.summaryState === 'ready'
      ? counts.done + ' / ' + counts.total + ' задач выполнено · ' + counts.active + ' активных · ' + counts.blockers + ' блокеров'
      : counts.loaded + ' из ' + counts.total + ' задач загружено · ' + counts.done + ' завершено среди загруженных'}</p>}
  </header>;
}

function MemberRoster({ snapshot, selection, selectItem, openThread }: { snapshot: PanelSnapshotView; selection: PanelSelection | null; selectItem: SelectItem; openThread(id: string): void }) {
  const completedTasks = snapshot.tasks.filter(task => task.status === 'succeeded').length;
  const progress = snapshot.summaryState === 'ready'
    ? completedTasks + '/' + snapshot.counts.tasks + ' задач'
    : snapshot.tasks.length + '/' + snapshot.counts.tasks + ' задач загружено';
  return <section className="at-roster" aria-label="Состав команды" aria-busy={snapshot.summaryState !== 'ready'}>
    <header className="at-roster-header"><h2>Команда · {snapshot.members.length}</h2><span className="at-roster-total">{progress}</span></header>
    {snapshot.summaryState !== 'ready' && <p role="status">Показаны {snapshot.members.length} из {snapshot.counts.members} участников.</p>}
    <ul data-layout="rows">{snapshot.members.map(member => {
      const assigned = snapshot.tasks.filter(task => task.memberId === member.id);
      const completed = assigned.filter(task => task.status === 'succeeded').length;
      const activeTask = assigned.find(task => task.status === 'dispatching' || task.status === 'running');
      const isSelected = selection?.kind === 'member' && selection.id === member.id;
      const statusLabel = member.status;
      return <li key={member.id} data-member-id={member.id}>
        <button type="button" className="at-roster-select" aria-pressed={isSelected} title={member.name}
          aria-label={member.name + ' · ' + member.role + ' · ' + statusLabel + ' · ' + completed + ' из ' + assigned.length + ' · ' + member.model + ' · thinking: ' + member.reasoning}
          onClick={event => selectItem({ kind: 'member', id: member.id }, event.currentTarget)}>
          <span className="at-roster-identity"><MemberName member={member} members={snapshot.members} /><span className="at-roster-role"> · {member.role}</span></span>
          <span className="at-roster-state"><StatusBadge tone={memberStatusTone(member.status)} label={statusLabel} />
            <strong className="at-roster-count" aria-label={'Готово: ' + completed + ' из ' + assigned.length}>{completed}/{assigned.length}</strong>
          </span>
          <span className="at-roster-task">{member.model} · thinking: {member.reasoning} · {activeTask?.name ?? 'Нет текущего поручения'}</span>
        </button>
        {member.threadId ? <button type="button" className="at-link-button at-roster-thread" onClick={() => openThread(member.threadId!)}>Открыть тред</button>
          : <span className="at-roster-no-thread">Тред не привязан</span>}
      </li>;
    })}</ul>
  </section>;
}

function TaskInspector({ snapshot, selection, isNarrow, mobileDetails, closeInspector, selectItem, previewEdge, openThread, client, refresh, canManage, busy, executeCommand, requestConfirmation }: {
  snapshot: PanelSnapshotView;
  selection: PanelSelection | null;
  isNarrow: boolean;
  mobileDetails: boolean;
  closeInspector(): void;
  selectItem: SelectItem;
  previewEdge(id: string | null): void;
  openThread(id: string): void;
  client: PanelProps['client'];
  refresh(): void;
  canManage: boolean;
  busy: boolean;
  executeCommand: ExecuteCommand;
  requestConfirmation: ConfirmAction;
}) {
  if (!selection || (isNarrow && !mobileDetails)) return null;
  return <Inspector client={client} snapshot={snapshot} selection={selection} onClose={closeInspector} onSelect={selectItem}
    onPreviewEdge={previewEdge} openThread={openThread} refresh={refresh} isMobile={isNarrow}>
    <SelectedInspectorTools client={client} snapshot={snapshot} selection={selection} refresh={refresh} canManage={canManage} busy={busy}
      execute={executeCommand} confirm={requestConfirmation} openThread={openThread} />
  </Inspector>;
}

function TeamWorkspace({ snapshot, isNarrow, mobileDetails, selection, previewEdgeId, selectItem, setPreviewEdgeId, closeInspector, client, refresh, loadMoreEvents, canManage, commandPending, executeCommand, requestConfirmation }: {
  snapshot: PanelSnapshotView | null;
  isNarrow: boolean;
  mobileDetails: boolean;
  selection: PanelSelection | null;
  previewEdgeId: string | null;
  selectItem: SelectItem;
  setPreviewEdgeId(id: string | null): void;
  closeInspector(): void;
  client: PanelProps['client'];
  refresh(): void;
  loadMoreEvents(): Promise<void>;
  canManage: boolean;
  commandPending: boolean;
  executeCommand: ExecuteCommand;
  requestConfirmation: ConfirmAction;
}) {
  if (!snapshot) return null;
  const openThread = (threadId: string) => client.openThread(threadId);
  return <>
    <div hidden={isNarrow && mobileDetails}>
      <TeamLifecycle snapshot={snapshot} canManage={canManage} busy={commandPending} execute={executeCommand} confirm={requestConfirmation} />
    </div>
    <div className="at-workspace" data-inspector={selection ? 'open' : 'closed'}>
      <div className="at-workarea" hidden={isNarrow && mobileDetails}>
        <TaskGraph snapshot={snapshot} selection={selection} selectedMemberId={selection?.kind === 'member' ? selection.id : null}
          previewEdgeId={previewEdgeId} onSelect={selectItem} onPreviewEdge={setPreviewEdgeId} />
        <MemberRoster snapshot={snapshot} selection={selection} selectItem={selectItem} openThread={openThread} />
        <DecisionsAndJournal snapshot={snapshot} client={client} refresh={refresh} canManage={canManage} busy={commandPending} execute={executeCommand}
          onSelectTask={(id, opener) => selectItem({ kind: 'task', id }, opener)} loadMoreEvents={loadMoreEvents} />
      </div>
      <TaskInspector snapshot={snapshot} selection={selection} isNarrow={isNarrow} mobileDetails={mobileDetails}
        closeInspector={closeInspector} selectItem={selectItem} previewEdge={setPreviewEdgeId} openThread={openThread}
        client={client} refresh={refresh} canManage={canManage} busy={commandPending} executeCommand={executeCommand} requestConfirmation={requestConfirmation} />
    </div>
  </>;
}

function TeamScreen({ team, snapshot, snapshotState, snapshotError, isNarrow, mobileDetails, selection, previewEdgeId, selectItem, setPreviewEdgeId, closeInspector, client, refresh, loadMoreEvents, canManage, commandPending, executeCommand, requestConfirmation }: Omit<PanelViewProps, 'archived' | 'setArchived' | 'teams' | 'listState' | 'listError' | 'selectedTeam' | 'selectedTeamId' | 'chooseTeam' | 'observedWidth' | 'rootRef' | 'confirmation' | 'closeConfirmation' | 'confirmAction' | 'projectId' | 'originThreadId' | 'environmentId' | 'refreshing'> & { team: Team }) {
  return <main className="at-team-main">
    <TeamHeading team={team} snapshot={snapshot} hidden={isNarrow && mobileDetails} />
    <SnapshotFeedback state={snapshotState} error={snapshotError} />
    {snapshot?.summaryState === 'loading' && <p role="status">Загружаем граф и состав: {snapshot.tasks.length} из {snapshot.counts.tasks} задач, {snapshot.members.length} из {snapshot.counts.members} участников.</p>}
    {snapshot?.summaryState === 'error' && <p role="alert">Граф, состав или список решений загружены не полностью. {snapshot.summaryError}</p>}
    <TeamWorkspace snapshot={snapshot} isNarrow={isNarrow} mobileDetails={mobileDetails} selection={selection}
      previewEdgeId={previewEdgeId} selectItem={selectItem} setPreviewEdgeId={setPreviewEdgeId} closeInspector={closeInspector}
      client={client} refresh={refresh} loadMoreEvents={loadMoreEvents} canManage={canManage} commandPending={commandPending} executeCommand={executeCommand} requestConfirmation={requestConfirmation} />
  </main>;
}

function PanelOverview(props: PanelViewProps) {
  const { listState, listError, archived, teams, selectedTeam, selectedTeamId,
    chooseTeam, snapshot, snapshotState, snapshotError, canManage, commandPending, executeCommand, requestConfirmation,
    isNarrow, mobileDetails, selection, selectItem, closeInspector, previewEdgeId, setPreviewEdgeId, client, refresh, loadMoreEvents } = props;
  const hidden = isNarrow && mobileDetails;
  return <div className="at-overview">
    <ListFeedback state={listState} error={listError} archived={archived} />
    <TeamDirectory teams={teams} selectedTeamId={selectedTeamId} isHidden={hidden} chooseTeam={chooseTeam} />
    {selectedTeam && <TeamScreen team={selectedTeam} snapshot={snapshot} snapshotState={snapshotState} snapshotError={snapshotError}
      isNarrow={isNarrow} mobileDetails={mobileDetails} selection={selection} previewEdgeId={previewEdgeId} selectItem={selectItem}
      setPreviewEdgeId={setPreviewEdgeId} closeInspector={closeInspector} client={client} refresh={refresh} loadMoreEvents={loadMoreEvents} canManage={canManage}
      commandPending={commandPending} executeCommand={executeCommand} requestConfirmation={requestConfirmation} />}
  </div>;
}

function ConfirmationDialog({ confirmation, closeConfirmation, confirmAction }: Pick<PanelViewProps, 'confirmation' | 'closeConfirmation' | 'confirmAction'>) {
  if (!confirmation) return null;
  return <div className="at-confirm-backdrop"><div className="at-confirm" role="dialog" aria-modal="true" aria-labelledby="at-confirm-title">
    <h2 id="at-confirm-title">Подтверждение действия</h2><p>{confirmation.message}</p>
    <div className="at-form-actions"><button type="button" onClick={closeConfirmation}>Отмена</button><button type="button" className="at-danger" autoFocus onClick={confirmAction}>Подтвердить</button></div>
  </div></div>;
}

export function PanelView(props: PanelViewProps) {
  const { rootRef, observedWidth, isNarrow, mobileDetails } = props;
  return <section ref={rootRef} className="at-panel" aria-label="Agent Teams" data-width={observedWidth || 'auto'}
    data-layout={isNarrow ? 'narrow' : 'wide'} data-screen={isNarrow && mobileDetails ? 'details' : 'overview'}>
    <style>{panelStyles}</style>
    <PanelHeader archived={props.archived} setArchived={props.setArchived} isNarrow={isNarrow} mobileDetails={mobileDetails} refresh={props.refresh} refreshing={props.refreshing} />
    <PanelOverview {...props} />
    <ConfirmationDialog confirmation={props.confirmation} closeConfirmation={props.closeConfirmation} confirmAction={props.confirmAction} />
  </section>;
}
