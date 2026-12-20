import type { DependencyEdgeSummary, TaskSummary, TeamStatus } from '../contracts/index.js';
import type { PanelSnapshotView } from './state/types.js';

export const TASK_STATUS_LABELS: Record<TaskSummary['status'], string> = {
  pending: 'Ожидает', ready: 'Готова', dispatching: 'Отправляется', running: 'В работе',
  blocked: 'Заблокирована', waiting_decision: 'Ожидает решения', succeeded: 'Завершена',
  failed: 'Ошибка', cancelled: 'Отменена',
};

export const TEAM_STATUS_LABELS: Record<TeamStatus, string> = {
  draft: 'Черновик', active: 'Работает', paused: 'На паузе', stopping: 'Останавливается',
  stopped: 'Остановлена', completed: 'Завершена', archived: 'В архиве',
};

export interface GraphNode {
  id: string;
  kind: 'task' | 'gate';
  task?: TaskSummary;
  gateId?: string;
  depth: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface GraphEdge {
  id: string;
  from: string;
  to: string;
  kind: 'task' | 'gate';
}

export interface GraphLayout {
  nodes: GraphNode[];
  edges: GraphEdge[];
  width: number;
  height: number;
}

const CARD_WIDTH = 180;
const CARD_HEIGHT = 108;
const COLUMN_GAP = 24;
const ROW_GAP = 8;
const CANVAS_PADDING = 12;

function nodeOrder(a: { id: string; updatedAt?: number }, b: { id: string; updatedAt?: number }) {
  return (a.updatedAt ?? Number.MAX_SAFE_INTEGER) - (b.updatedAt ?? Number.MAX_SAFE_INTEGER) || a.id.localeCompare(b.id);
}

function graphNodes(snapshot: Pick<PanelSnapshotView, 'tasks' | 'gates'>): GraphNode[] {
  const tasks = [...snapshot.tasks].sort(nodeOrder);
  const gates = [...snapshot.gates].sort((a, b) => a.id.localeCompare(b.id));
  return [
    ...tasks.map(task => ({ id: task.id, kind: 'task' as const, task, width: CARD_WIDTH, height: CARD_HEIGHT, depth: 0, x: 0, y: 0 })),
    ...gates.map(gate => ({ id: 'gate:' + gate.id, kind: 'gate' as const, gateId: gate.id, width: CARD_WIDTH, height: CARD_HEIGHT, depth: 0, x: 0, y: 0 })),
  ];
}

type AddGraphEdge = (from: string, to: string, kind: GraphEdge['kind']) => void;

function addGraphEdge(edges: GraphEdge[], nodeIds: Set<string>, from: string, to: string, kind: GraphEdge['kind']) {
  if (!nodeIds.has(from) || !nodeIds.has(to) || from === to) return;
  if (!edges.some(edge => edge.from === from && edge.to === to)) edges.push({ id: from + '→' + to, from, to, kind });
}

function appendTaskEdges(edges: DependencyEdgeSummary[], add: AddGraphEdge) {
  for (const edge of edges) add(edge.kind === 'task' ? edge.dependencyId : 'gate:' + edge.dependencyId, edge.taskId, edge.kind);
}

function appendReviewEdges(snapshot: Pick<PanelSnapshotView, 'gates' | 'tasks'>, add: AddGraphEdge) {
  for (const gate of snapshot.gates) {
    const reviewTask = snapshot.tasks.find(task => task.kind === 'review' && task.gateId === gate.id && task.reviewRoundId === gate.currentRoundId);
    add(reviewTask?.id ?? gate.implementationTaskId, 'gate:' + gate.id, 'gate');
  }
}

function graphEdges(snapshot: Pick<PanelSnapshotView, 'tasks' | 'gates' | 'dependencyEdges'>, nodes: GraphNode[]): GraphEdge[] {
  const nodeIds = new Set(nodes.map(node => node.id));
  const edges: GraphEdge[] = [];
  const add: AddGraphEdge = (from, to, kind) => addGraphEdge(edges, nodeIds, from, to, kind);
  appendTaskEdges(snapshot.dependencyEdges, add);
  appendReviewEdges(snapshot, add);
  return edges.sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
}

type GraphDepthState = { indegree: Map<string, number>; outgoing: Map<string, GraphEdge[]>; depth: Map<string, number>; visited: Set<string>; ready: string[]; order: Map<string, number> };

function createDepthState(nodes: GraphNode[], edges: GraphEdge[]): GraphDepthState {
  const indegree = new Map(nodes.map(node => [node.id, 0]));
  const outgoing = new Map(nodes.map(node => [node.id, [] as GraphEdge[]]));
  for (const edge of edges) {
    indegree.set(edge.to, indegree.get(edge.to)! + 1);
    outgoing.get(edge.from)!.push(edge);
  }
  const order = new Map(nodes.map((node, index) => [node.id, index]));
  const byOrder = (a: string, b: string) => order.get(a)! - order.get(b)!;
  return { indegree, outgoing, depth: new Map(nodes.map(node => [node.id, 0])), visited: new Set(), ready: nodes.filter(node => indegree.get(node.id) === 0).map(node => node.id).sort(byOrder), order };
}

function updateOutgoingDepths(current: string, state: GraphDepthState) {
  for (const edge of state.outgoing.get(current)!) {
    state.depth.set(edge.to, Math.max(state.depth.get(edge.to)!, state.depth.get(current)! + 1));
    const remaining = state.indegree.get(edge.to)! - 1;
    state.indegree.set(edge.to, remaining);
    if (remaining === 0) { state.ready.push(edge.to); state.ready.sort((a, b) => state.order.get(a)! - state.order.get(b)!); }
  }
}

function processReadyDepths(state: GraphDepthState) {
  while (state.ready.length > 0) {
    const current = state.ready.shift()!;
    state.visited.add(current);
    updateOutgoingDepths(current, state);
  }
}

function resetCyclicDepths(nodes: GraphNode[], state: GraphDepthState) {
  for (const node of nodes) if (!state.visited.has(node.id)) state.depth.set(node.id, 0);
}

function graphDepths(nodes: GraphNode[], edges: GraphEdge[]): Map<string, number> {
  const state = createDepthState(nodes, edges);
  processReadyDepths(state);
  resetCyclicDepths(nodes, state);
  return state.depth;
}

function positionGraph(nodes: GraphNode[], depth: Map<string, number>) {
  const groups = new Map<number, GraphNode[]>();
  for (const node of nodes) {
    const column = depth.get(node.id) ?? 0;
    const group = groups.get(column) ?? [];
    group.push(node);
    groups.set(column, group);
  }
  let maxRows = 0;
  let maxDepth = 0;
  for (const [column, group] of groups) {
    maxDepth = Math.max(maxDepth, column);
    maxRows = Math.max(maxRows, group.length);
    group.forEach((node, row) => {
      node.depth = column;
      node.x = CANVAS_PADDING + column * (CARD_WIDTH + COLUMN_GAP);
      node.y = CANVAS_PADDING + row * (CARD_HEIGHT + ROW_GAP);
    });
  }
  return {
    width: CANVAS_PADDING * 2 + (maxDepth + 1) * (CARD_WIDTH + COLUMN_GAP),
    height: CANVAS_PADDING * 2 + maxRows * (CARD_HEIGHT + ROW_GAP),
  };
}

export function graphLayout(snapshot: Pick<PanelSnapshotView, 'tasks' | 'gates' | 'dependencyEdges'>): GraphLayout {
  const nodes = graphNodes(snapshot);
  const edges = graphEdges(snapshot, nodes);
  const dimensions = positionGraph(nodes, graphDepths(nodes, edges));
  return { nodes, edges, ...dimensions };
}

export function edgePath(from: GraphNode, to: GraphNode) {
  const forward = to.x > from.x;
  const startX = forward ? from.x + from.width : from.x;
  const endX = forward ? to.x : to.x + to.width;
  const startY = from.y + from.height / 2;
  const endY = to.y + to.height / 2;
  const middleX = forward ? (startX + endX) / 2 : Math.max(startX, endX) + 24;
  return 'M ' + startX + ' ' + startY + ' C ' + middleX + ' ' + startY + ', ' + middleX + ' ' + endY + ', ' + endX + ' ' + endY;
}

export function formatTimestamp(value: number | null) {
  if (value === null || !Number.isFinite(value)) return '—';
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value));
}

export function formatDuration(start: number, end: number) {
  const seconds = Math.max(0, Math.floor((end - start) / 1000));
  if (seconds < 60) return seconds + ' с';
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  return minutes + ' мин ' + remainder + ' с';
}

export function safeHttpsHref(value: string) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}
