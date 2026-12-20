// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import type { DependencyEdgeSummary, ReviewGateSummary, TaskSummary } from '../../../src/contracts/index.js';
import { graphLayout, safeHttpsHref } from '../../../src/ui/graph-model.js';
import { panelSnapshotView } from '../../../src/ui/state/panel-pages.js';
import { NOW, snapshot as makeSnapshot } from '../../fixtures/state.js';

function summaryTask(id: string, patch: Partial<TaskSummary> = {}): TaskSummary {
  return {
    id, kind: 'work', name: id, status: 'pending', memberId: 'fox', priority: 0,
    currentAttemptId: null, waitReasonCode: null, dependencyCount: 0, attemptCount: 0,
    gateId: null, reviewRoundId: null, resultOutcome: null, reviewVerdict: null, updatedAt: NOW,
    ...patch,
  };
}

function gate(id: string, implementationTaskId: string, currentRoundId: string): ReviewGateSummary {
  return { id, implementationTaskId, reviewerId: 'reviewer', status: 'waiting', currentRoundId, maxRepairRounds: 1, repairRoundCount: 0 };
}

function view(tasks: TaskSummary[], dependencyEdges: DependencyEdgeSummary[], gates: ReviewGateSummary[] = []) {
  const base = panelSnapshotView(makeSnapshot());
  return { ...base, tasks, dependencyEdges, gates, counts: { ...base.counts, tasks: tasks.length, dependencyEdges: dependencyEdges.length, gates: gates.length } };
}

function taskEdge(taskId: string, dependencyId: string, index = 0): DependencyEdgeSummary {
  return { taskId, kind: 'task', dependencyId, index };
}

function gateEdge(taskId: string, dependencyId: string, index = 0): DependencyEdgeSummary {
  return { taskId, kind: 'gate', dependencyId, index };
}

describe('DAG layout', () => {
  it('orders dependency and review-gate edges into deterministic columns', () => {
    const snapshot = view([
      summaryTask('implementation', { updatedAt: 1 }),
      summaryTask('review', { kind: 'review', updatedAt: 2, gateId: 'review-gate', reviewRoundId: 'round' }),
      summaryTask('consumer', { updatedAt: 3 }),
    ], [taskEdge('review', 'implementation'), gateEdge('consumer', 'review-gate')], [gate('review-gate', 'implementation', 'round')]);

    const layout = graphLayout(snapshot);
    expect(layout.edges.map(edge => edge.id)).toEqual([
      'gate:review-gate→consumer', 'implementation→review', 'review→gate:review-gate',
    ]);
    expect(Object.fromEntries(layout.nodes.map(node => [node.id, node.depth]))).toEqual({ implementation: 0, review: 1, consumer: 3, 'gate:review-gate': 2 });
    expect(layout.nodes.find(node => node.id === 'consumer')).toMatchObject({ width: 180, height: 108, x: 624 });
    expect(layout.width).toBe(840);
  });

  it('drops missing and self edges, deduplicates dependencies, and leaves cyclic nodes in the root column', () => {
    const snapshot = view([
      summaryTask('a', { updatedAt: 1 }),
      summaryTask('b', { updatedAt: 2 }),
    ], [taskEdge('a', 'b'), taskEdge('a', 'missing', 1), taskEdge('a', 'a', 2), taskEdge('b', 'a'), taskEdge('b', 'a', 1)]);
    const layout = graphLayout(snapshot);
    expect(layout.edges.map(edge => edge.id)).toEqual(['a→b', 'b→a']);
    expect(layout.nodes.map(node => node.depth)).toEqual([0, 0]);
    expect(layout.nodes[1].y - layout.nodes[0].y).toBe(116);
  });

  it('layers joins after every predecessor and falls back to implementation without a current review task', () => {
    const snapshot = view([
      summaryTask('root', { updatedAt: 1 }),
      summaryTask('left', { updatedAt: 2 }),
      summaryTask('right', { updatedAt: 3 }),
      summaryTask('join', { updatedAt: 4 }),
    ], [taskEdge('left', 'root'), taskEdge('right', 'root'), taskEdge('join', 'left'), taskEdge('join', 'right')], [gate('pending-review', 'root', 'missing-round')]);
    const layout = graphLayout(snapshot);
    expect(Object.fromEntries(layout.nodes.map(node => [node.id, node.depth]))).toEqual({ root: 0, left: 1, right: 1, join: 2, 'gate:pending-review': 1 });
    expect(layout.edges).toContainEqual(expect.objectContaining({ id: 'root→gate:pending-review' }));
  });

  it('returns a stable empty canvas when there are no graph nodes', () => {
    expect(graphLayout(view([], []))).toMatchObject({ nodes: [], edges: [], width: 228, height: 24 });
  });
});

describe('safe HTTPS evidence links', () => {
  it.each([
    ['canonical HTTPS', 'https://example.com/path?item=1', 'https://example.com/path?item=1'],
    ['plain HTTP', 'http://example.com/path', null],
    ['embedded credentials', 'https://user:secret@example.com/path', null],
    ['malformed input', 'not a URL', null],
  ])('handles %s links', (_label, input, expected) => {
    expect(safeHttpsHref(input)).toBe(expected);
  });
});
