import { useMemo, useId, useState } from 'react';
import type { MemberSummary, TaskSummary } from '../contracts/index.js';
import type { PanelSnapshotView } from './state/types.js';
import { edgePath, formatTimestamp, graphLayout, TASK_STATUS_LABELS, type GraphEdge, type GraphNode } from './graph-model.js';
import { MemberName, StatusBadge, dependencyEdgeColor, gateStatusTone, taskCardStyle, taskStatusTone, workflowCardStyle, type DependencyDirection } from './workflow-presentation.js';

export type PanelSelection =
  | { kind: 'task'; id: string }
  | { kind: 'member'; id: string }
  | { kind: 'edge'; id: string }
  | { kind: 'gate'; id: string };

interface TaskGraphProps {
  snapshot: PanelSnapshotView;
  selection: PanelSelection | null;
  selectedMemberId: string | null;
  previewEdgeId: string | null;
  onSelect(selection: PanelSelection, opener: HTMLElement | SVGPathElement): void;
  onPreviewEdge(id: string | null): void;
}

function isSelectedTask(selection: PanelSelection | null, taskId: string) {
  return selection?.kind === 'task' && selection.id === taskId;
}

function dependencyDirection(edge: GraphEdge, selection: PanelSelection | null) {
  if (selection?.kind !== 'task') return undefined;
  if (edge.to === selection.id) return 'incoming';
  if (edge.from === selection.id) return 'outgoing';
  return undefined;
}

function taskDependencyDirection(snapshot: PanelSnapshotView, selection: PanelSelection | null, taskId: string): DependencyDirection | undefined {
  if (selection?.kind !== 'task') return undefined;
  if (snapshot.dependencyEdges.some(edge => edge.kind === 'task' && edge.taskId === selection.id && edge.dependencyId === taskId)) return 'incoming';
  if (snapshot.dependencyEdges.some(edge => edge.kind === 'task' && edge.taskId === taskId && edge.dependencyId === selection.id)) return 'outgoing';
  return undefined;
}

function taskCardLabel(task: TaskSummary, member: MemberSummary | undefined) {
  const statusLabel = TASK_STATUS_LABELS[task.status] ?? 'Статус уточняется';
  return [task.name, member?.name, statusLabel, task.waitReasonCode ? 'Ожидание: ' + task.waitReasonCode : undefined].filter(Boolean).join(' · ');
}

function memberMatch(selectedMemberId: string | null, memberId: string | null) {
  return selectedMemberId === null ? undefined : String(selectedMemberId === memberId);
}

function TaskWait({ code }: { code: string }) {
  const awaitingStart = code === 'awaiting_start';
  return <span className="at-node-wait" data-wait-tone={awaitingStart ? 'neutral' : 'error'}>{awaitingStart ? 'Ожидается подтверждение запуска' : 'Ожидание: ' + code}</span>;
}

function edgeLabel(edge: GraphEdge, snapshot: PanelSnapshotView) {
  const labels = new Map<string, string>(snapshot.tasks.map(task => [task.id, task.name]));
  snapshot.gates.forEach(gate => labels.set('gate:' + gate.id, 'Шлюз ревью'));
  return (labels.get(edge.from) ?? edge.from) + ' → ' + (labels.get(edge.to) ?? edge.to);
}

function TaskCard({ node, snapshot, selection, selectedMemberId, onSelect }: {
  node: GraphNode;
  snapshot: PanelSnapshotView;
  selection: PanelSelection | null;
  selectedMemberId: string | null;
  onSelect: TaskGraphProps['onSelect'];
}) {
  const task = node.task;
  if (!task) return null;
  const member = snapshot.members.find(value => value.id === task.memberId);
  const selected = isSelectedTask(selection, task.id);
  const direction = taskDependencyDirection(snapshot, selection, task.id);
  const assignmentMatch = selectedMemberId === null ? undefined : selectedMemberId === task.memberId;
  const statusLabel = TASK_STATUS_LABELS[task.status] ?? 'Статус уточняется';
  return <button type="button" className="at-task-node" data-task-id={task.id} data-position={node.x + ',' + node.y}
    data-selected-member-match={memberMatch(selectedMemberId, task.memberId)} data-related={direction ? 'true' : undefined}
    data-dependency-direction={direction} aria-pressed={selected} aria-label={taskCardLabel(task, member)} title={task.name}
    style={{ left: node.x, top: node.y, width: node.width, minHeight: node.height, ...taskCardStyle(task.status, selected, direction, false, assignmentMatch) }}
    onClick={event => onSelect({ kind: 'task', id: task.id }, event.currentTarget)}>
    <span className="at-node-name" style={{ fontWeight: selected ? 700 : 500 }}>{task.name}</span>
    <span className="at-node-assignee">{member ? <><MemberName member={member} members={snapshot.members} /> · {member.role}</> : 'Без исполнителя'}</span>
    <span className="at-node-meta"><StatusBadge tone={taskStatusTone(task.status)} label={statusLabel} /><time className="at-node-timestamp">{formatTimestamp(task.updatedAt)}</time></span>
    {task.waitReasonCode && <TaskWait code={task.waitReasonCode} />}
  </button>;
}

function GateCard({ node, snapshot, selection, onSelect }: {
  node: GraphNode;
  snapshot: PanelSnapshotView;
  selection: PanelSelection | null;
  onSelect: TaskGraphProps['onSelect'];
}) {
  const gate = snapshot.gates.find(value => value.id === node.gateId);
  if (!gate) return null;
  const selected = selection?.kind === 'gate' && selection.id === gate.id;
  const statusLabel = gate.status;
  return <button type="button" className="at-task-node at-gate-node" data-gate-id={gate.id} data-position={node.x + ',' + node.y}
    aria-pressed={selected} aria-label={'Шлюз ревью · ' + gate.status} title={'Шлюз ревью · ' + gate.status}
    style={{ left: node.x, top: node.y, width: node.width, minHeight: node.height, ...workflowCardStyle(gateStatusTone(gate.status), selected) }}
    onClick={event => onSelect({ kind: 'gate', id: gate.id }, event.currentTarget)}>
    <span className="at-node-name" style={{ fontWeight: selected ? 700 : 500 }}>Шлюз независимого ревью</span>
    <span className="at-node-meta"><StatusBadge tone={gateStatusTone(gate.status)} label={statusLabel} /></span>
  </button>;
}

function edgeAppearance(edge: GraphEdge, direction: 'incoming' | 'outgoing' | undefined, selected: boolean, previewEdgeId: string | null) {
  const highlighted = selected || previewEdgeId === edge.id;
  const emphasized = highlighted || Boolean(direction);
  return { highlighted, stroke: dependencyEdgeColor(direction, highlighted), strokeOpacity: emphasized ? 1 : 0.62, strokeWidth: highlighted ? 5 : direction ? 3 : 1.7 };
}

function selectEdgeByKeyboard(event: React.KeyboardEvent<SVGPathElement>, edge: GraphEdge, onSelect: TaskGraphProps['onSelect']) {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  event.preventDefault();
  onSelect({ kind: 'edge', id: edge.id }, event.currentTarget);
}

function GraphEdgePath({ edge, layout, snapshot, selection, previewEdgeId, markerId, onSelect, onPreviewEdge }: {
  edge: GraphEdge; layout: GraphNode[]; snapshot: PanelSnapshotView; selection: PanelSelection | null; previewEdgeId: string | null; markerId: string;
  onSelect: TaskGraphProps['onSelect']; onPreviewEdge(id: string | null): void;
}) {
  const from = layout.find(node => node.id === edge.from);
  const to = layout.find(node => node.id === edge.to);
  if (!from || !to) return null;
  const direction = dependencyDirection(edge, selection);
  const selected = selection?.kind === 'edge' && selection.id === edge.id;
  const appearance = edgeAppearance(edge, direction, selected, previewEdgeId);
  return <path d={edgePath(from, to)} fill="none" role="button" tabIndex={0} aria-pressed={selected}
    aria-label={'Зависимость: ' + edgeLabel(edge, snapshot)} data-edge-from={edge.from} data-edge-to={edge.to}
    data-dependency-direction={direction} data-highlighted={appearance.highlighted ? 'true' : undefined}
    stroke={appearance.stroke} strokeOpacity={appearance.strokeOpacity} strokeWidth={appearance.strokeWidth}
    markerEnd={'url(#' + markerId + ')'} className="at-graph-edge"
    onMouseEnter={() => onPreviewEdge(edge.id)} onMouseLeave={() => onPreviewEdge(null)}
    onFocus={() => onPreviewEdge(edge.id)} onBlur={() => onPreviewEdge(null)}
    onClick={event => onSelect({ kind: 'edge', id: edge.id }, event.currentTarget)}
    onKeyDown={event => selectEdgeByKeyboard(event, edge, onSelect)} />;
}
function EmptyTaskGraph({ snapshot }: { snapshot: PanelSnapshotView }) {
  const confirmedEmpty = snapshot.counts.tasks === 0 && snapshot.summaryState === 'ready';
  return <section aria-label="Граф задач" className="at-graph-section"><p className="at-empty-graph" role="status">{confirmedEmpty ? 'В этой команде пока нет задач.' : 'Загружаются страницы графа задач…'}</p></section>;
}

function TaskGraphLoadingStatus({ snapshot }: { snapshot: PanelSnapshotView }) {
  if (snapshot.summaryState !== 'loading') return null;
  return <p role="status">Показаны {snapshot.tasks.length} из {snapshot.counts.tasks} задач; загружаем страницы графа.</p>;
}

function TaskGraphCanvas({ layout, snapshot, selection, selectedMemberId, previewEdgeId, markerId, onSelect, onPreviewEdge }: {
  layout: ReturnType<typeof graphLayout>; snapshot: PanelSnapshotView; selection: PanelSelection | null; selectedMemberId: string | null; previewEdgeId: string | null; markerId: string;
  onSelect: TaskGraphProps['onSelect']; onPreviewEdge: TaskGraphProps['onPreviewEdge'];
}) {
  return <div className="at-graph-scroll" tabIndex={0} aria-label="Холст графа задач">
    <div className="at-graph-canvas" style={{ width: layout.width, height: layout.height }}>
      <svg className="at-graph-links" width={layout.width} height={layout.height} viewBox={'0 0 ' + layout.width + ' ' + layout.height}
        role="group" aria-label="Связи задач">
        <defs><marker id={markerId} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" markerUnits="userSpaceOnUse" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="context-stroke" /></marker></defs>
        {layout.edges.map(edge => <GraphEdgePath key={edge.id} edge={edge} layout={layout.nodes} snapshot={snapshot} selection={selection}
          previewEdgeId={previewEdgeId} markerId={markerId} onSelect={onSelect} onPreviewEdge={onPreviewEdge} />)}
      </svg>
      {layout.nodes.map(node => node.kind === 'task'
        ? <TaskCard key={node.id} node={node} snapshot={snapshot} selection={selection} selectedMemberId={selectedMemberId} onSelect={onSelect} />
        : <GateCard key={node.id} node={node} snapshot={snapshot} selection={selection} onSelect={onSelect} />)}
    </div>
  </div>;
}

function TaskGraphList({ snapshot, selection, onSelect }: { snapshot: PanelSnapshotView; selection: PanelSelection | null; onSelect: TaskGraphProps['onSelect'] }) {
  const [open, setOpen] = useState(false);
  return <div className="at-task-list-section">
    <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? 'Скрыть список задач' : 'Показать список задач'} · {snapshot.tasks.length}</button>
    {open && <ul className="at-task-list" aria-label="Список задач">
    {snapshot.tasks.map(task => <li key={task.id}>
      <button type="button" aria-pressed={selection?.kind === 'task' && selection.id === task.id}
        onClick={event => onSelect({ kind: 'task', id: task.id }, event.currentTarget)}>
        <span><strong>{task.name}</strong><small>{snapshot.members.find(member => member.id === task.memberId)?.name ?? 'Без исполнителя'} · {formatTimestamp(task.updatedAt)}{task.waitReasonCode ? ' · Ожидание: ' + task.waitReasonCode : ''}</small></span><StatusBadge tone={taskStatusTone(task.status)} label={TASK_STATUS_LABELS[task.status] ?? 'Статус уточняется'} />
      </button>
    </li>)}
  </ul>}</div>;
}

export function TaskGraph({ snapshot, selection, selectedMemberId, previewEdgeId, onSelect, onPreviewEdge }: TaskGraphProps) {
  const layout = useMemo(() => graphLayout(snapshot), [snapshot]);
  const markerId = 'agent-teams-arrow-' + useId().replace(/[^a-zA-Z0-9_-]/g, '');
  if (snapshot.tasks.length === 0) return <EmptyTaskGraph snapshot={snapshot} />;
  return <section aria-label="Граф задач" className="at-graph-section" aria-busy={snapshot.summaryState !== 'ready'}>
    <TaskGraphLoadingStatus snapshot={snapshot} />
    <TaskGraphCanvas layout={layout} snapshot={snapshot} selection={selection} selectedMemberId={selectedMemberId} previewEdgeId={previewEdgeId} markerId={markerId} onSelect={onSelect} onPreviewEdge={onPreviewEdge} />
    <TaskGraphList snapshot={snapshot} selection={selection} onSelect={onSelect} />
  </section>;
}
