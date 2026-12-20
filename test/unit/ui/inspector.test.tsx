// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AttemptDetailItem, AttemptSummary, Artifact, PanelClient, PanelPageRequest, PanelPageResult, PanelTextChunk, ReviewGateSummary, TaskPanelDetail, TaskSummary } from '../../../src/contracts/index.js';
import { AgentTeamsPanel } from '../../../src/ui/index.js';
import { artifact, member, NOW, snapshot as makeSnapshot } from '../../fixtures/state.js';
import { fakePanel } from './fakes.js';

afterEach(cleanup);

function renderPanel(client: PanelClient) {
  render(<AgentTeamsPanel client={client} projectId="project" originThreadId="captain-thread" environmentId="environment" width={1200} />);
}

function emptyCounts(task: TaskSummary): TaskPanelDetail['counts'] {
  return { acceptance: 1, dependencies: task.dependencyCount, inputArtifacts: 1, attempts: task.attemptCount, waitReasonRelatedIds: 0, resultEvidence: 0, resultChecks: 0, resultFindings: 0 };
}

function taskDetailPages(snapshot: ReturnType<typeof makeSnapshot>, description: PanelTextChunk): PanelClient['page'] {
  return async (input: PanelPageRequest): Promise<PanelPageResult> => {
    if (input.resource !== 'taskDetail') throw new Error('Unexpected non-task-detail page.');
    if (input.field === 'description') return { resource: 'taskDetail', version: snapshot.version, items: [{ field: 'description', value: description }], total: 1, nextCursor: null };
    if (input.field === 'acceptance') return { resource: 'taskDetail', version: snapshot.version, items: [], total: 0, nextCursor: null };
    if (input.field === 'dependencies') return { resource: 'taskDetail', version: snapshot.version, items: [], total: 0, nextCursor: null };
    if (input.field === 'inputArtifacts') return { resource: 'taskDetail', version: snapshot.version, items: [], total: 0, nextCursor: null };
    if (input.field === 'writeResource') return { resource: 'taskDetail', version: snapshot.version, items: [{ field: 'writeResource', value: null }], total: 1, nextCursor: null };
    throw new Error('Unexpected task-detail field.');
  };
}

describe('task inspector lazy details', () => {
  it('loads attempt summaries and the assigned prompt only after the user expands history', async () => {
    const snapshot = makeSnapshot();
    const task = snapshot.tasks.items.find(value => value.id === 'implementation')!;
    const memberSummary = snapshot.members.items.find(value => value.id === 'fox')!;
    const attemptSummary: AttemptSummary = { id: 'attempt', taskId: task.id, memberId: memberSummary.id, number: 1, origin: 'automatic', status: 'running', threadId: 'fox-thread', createdAt: NOW, sentAt: NOW, finishedAt: null, turnEnded: false, hasSnapshot: true, hasResult: false, hasError: false };
    const page: PanelClient['page'] = async (input: PanelPageRequest): Promise<PanelPageResult> => {
      if (input.resource === 'attempts') return { resource: 'attempts', version: snapshot.version, items: [attemptSummary], total: 1, nextCursor: null };
      if (input.resource === 'attemptDetail' && input.field === 'snapshot') {
        const detail: AttemptDetailItem = { field: 'snapshot', value: { task, member: memberSummary, planVersion: snapshot.version.planVersion, text: { text: 'exact assigned prompt', offsetBytes: 0, totalBytes: 21 } } };
        return { resource: 'attemptDetail', version: snapshot.version, items: [detail], total: 1, nextCursor: null };
      }
      throw new Error('Unexpected non-lazy attempt page.');
    };
    const pageMock = vi.fn(page);
    const harness = fakePanel({ snapshot, page: pageMock });
    renderPanel(harness.client);
    const graph = await screen.findByRole('region', { name: 'Граф задач' });
    fireEvent.click(within(graph).getByRole('button', { name: /Implement · Фокс/ }));
    const inspector = screen.getByRole('complementary', { name: 'Детали задачи' });

    expect(await within(inspector).findByText('Попытка 1 · running')).toBeTruthy();
    expect(pageMock).toHaveBeenCalledWith({ teamId: 'team', version: snapshot.version, resource: 'attempts', taskId: task.id });
    fireEvent.click(within(inspector).getByRole('button', { name: 'Загрузить снимок попытки' }));
    expect(await within(inspector).findByText('exact assigned prompt')).toBeTruthy();
    expect(pageMock).toHaveBeenCalledWith({ teamId: 'team', version: snapshot.version, resource: 'attemptDetail', attemptId: attemptSummary.id, field: 'snapshot' });
  });

  it('shows a bounded error when an attempt snapshot is unavailable', async () => {
    const snapshot = makeSnapshot();
    const task = snapshot.tasks.items.find(value => value.id === 'implementation')!;
    const memberSummary = snapshot.members.items.find(value => value.id === 'fox')!;
    const attempt: AttemptSummary = { id: 'attempt', taskId: task.id, memberId: memberSummary.id, number: 1, origin: 'automatic', status: 'failed', threadId: 'fox-thread', createdAt: NOW, sentAt: NOW, finishedAt: NOW, turnEnded: true, hasSnapshot: true, hasResult: false, hasError: true };
    const page: PanelClient['page'] = async (input: PanelPageRequest): Promise<PanelPageResult> => {
      if (input.resource === 'attempts') return { resource: 'attempts', version: snapshot.version, items: [attempt], total: 1, nextCursor: null };
      if (input.resource === 'attemptDetail') throw new Error('attempt snapshot unavailable');
      throw new Error('Unexpected non-attempt page.');
    };
    const harness = fakePanel({ snapshot, page });
    renderPanel(harness.client);
    const graph = await screen.findByRole('region', { name: 'Граф задач' });
    fireEvent.click(within(graph).getByRole('button', { name: /Implement · Фокс/ }));
    const inspector = screen.getByRole('complementary', { name: 'Детали задачи' });
    expect(await within(inspector).findByText('Попытка 1 · failed')).toBeTruthy();
    fireEvent.click(within(inspector).getByRole('button', { name: 'Загрузить снимок попытки' }));
    expect((await within(inspector).findByText('attempt snapshot unavailable')).textContent).toContain('attempt snapshot unavailable');
  });

  it('loads description, acceptance, and artifact paths when the task opens', async () => {
    const snapshot = makeSnapshot();
    const task = snapshot.tasks.items.find(value => value.id === 'implementation')!;
    const profileArtifact = artifact({ path: 'src/assigned.ts', value: 'abc123' });
    const html = '<img src=x onerror=alert(1)>';
    const bytes = new TextEncoder().encode(html).length;
    const page: PanelClient['page'] = async (input: PanelPageRequest): Promise<PanelPageResult> => {
      if (input.resource === 'taskDetail' && input.field === 'description') return { resource: 'taskDetail', version: snapshot.version, items: [{ field: 'description', value: { text: html, offsetBytes: 0, totalBytes: bytes } }], total: 1, nextCursor: null };
      if (input.resource === 'taskDetail' && input.field === 'acceptance') return { resource: 'taskDetail', version: snapshot.version, items: [{ field: 'acceptance', index: 0, value: 'Tests pass' }], total: 1, nextCursor: null };
      if (input.resource === 'taskDetail' && input.field === 'dependencies') return { resource: 'taskDetail', version: snapshot.version, items: [], total: 0, nextCursor: null };
      if (input.resource === 'taskDetail' && input.field === 'inputArtifacts') return { resource: 'taskDetail', version: snapshot.version, items: [{ field: 'inputArtifacts', index: 0, value: profileArtifact }], total: 1, nextCursor: null };
      if (input.resource === 'taskDetail' && input.field === 'writeResource') return { resource: 'taskDetail', version: snapshot.version, items: [{ field: 'writeResource', value: '/project/fox' }], total: 1, nextCursor: null };
      throw new Error('Unexpected task-detail request.');
    };
    const pageMock = vi.fn(page);
    const getTask: PanelClient['getTask'] = async input => ({ task, version: input.version ?? snapshot.version, counts: emptyCounts(task) });
    const getTaskMock = vi.fn(getTask);
    const harness = fakePanel({ snapshot, page: pageMock, getTask: getTaskMock });
    renderPanel(harness.client);
    const graph = await screen.findByRole('region', { name: 'Граф задач' });
    fireEvent.click(within(graph).getByRole('button', { name: /Implement · Фокс/ }));
    const inspector = screen.getByRole('complementary', { name: 'Детали задачи' });
    expect(within(inspector).getByText('Implement')).toBeTruthy();
    expect(await within(inspector).findByText('Tests pass')).toBeTruthy();
    expect(getTaskMock).toHaveBeenCalledWith({ teamId: 'team', taskId: task.id, version: snapshot.version });
    expect(within(inspector).getByText(html)).toBeTruthy();
    expect(inspector.querySelector('img')).toBeNull();
    expect(within(inspector).getByText(content => content.includes('src/assigned.ts'))).toBeTruthy();
    expect(pageMock).toHaveBeenCalledWith({ teamId: 'team', version: snapshot.version, resource: 'taskDetail', taskId: task.id, field: 'dependencies' });
    expect(pageMock).toHaveBeenCalledWith({ teamId: 'team', version: snapshot.version, resource: 'taskDetail', taskId: task.id, field: 'writeResource' });
    expect(pageMock.mock.calls.filter(([input]) => input.resource === 'taskDetail')).toHaveLength(5);
  });

  it('loads a member profile and session pages only when requested', async () => {
    const snapshot = makeSnapshot();
    const value = member({ id: 'fox', instructions: 'Private implementation instructions' });
    const { sessionHistory: _history, ...profile } = value;
    const session = { threadId: 'old-thread', role: 'implementer', model: 'old-model', replacedAt: NOW };
    const nextSession = { threadId: 'new-thread', role: 'implementer', model: 'new-model', replacedAt: NOW };
    const page: PanelClient['page'] = async (input: PanelPageRequest): Promise<PanelPageResult> => {
      if (input.resource === 'memberDetail' && input.field === 'profile') return { resource: 'memberDetail', version: snapshot.version, items: [{ field: 'profile', value: profile }], total: 1, nextCursor: null };
      if (input.resource === 'memberDetail' && input.field === 'sessionHistory' && input.cursor === undefined) return { resource: 'memberDetail', version: snapshot.version, items: [{ field: 'sessionHistory', index: 0, value: session }], total: 2, nextCursor: 'session-next' };
      if (input.resource === 'memberDetail' && input.field === 'sessionHistory' && input.cursor === 'session-next') return { resource: 'memberDetail', version: snapshot.version, items: [{ field: 'sessionHistory', index: 1, value: nextSession }], total: 2, nextCursor: null };
      throw new Error('Unexpected member-detail request.');
    };
    const pageMock = vi.fn(page);
    const harness = fakePanel({ snapshot, page: pageMock });
    renderPanel(harness.client);
    const roster = await screen.findByRole('region', { name: 'Состав команды' });
    fireEvent.click(within(roster).getByRole('button', { name: /Фокс · implementer/ }));
    const inspector = screen.getByRole('complementary', { name: 'Детали задачи' });
    expect(pageMock).not.toHaveBeenCalled();
    fireEvent.click(within(inspector).getByRole('button', { name: 'Загрузить профиль участника' }));
    await waitFor(() => expect(pageMock).toHaveBeenCalledTimes(1));
    expect(await within(inspector).findAllByText('Private implementation instructions')).toHaveLength(2);
    expect(pageMock).toHaveBeenCalledWith({ teamId: 'team', version: snapshot.version, resource: 'memberDetail', memberId: 'fox', field: 'profile' });
    expect(pageMock).toHaveBeenCalledTimes(1);
    fireEvent.click(within(inspector).getByRole('button', { name: 'Загрузить историю сессий' }));
    expect(await within(inspector).findByText(/old-thread/)).toBeTruthy();
    expect(pageMock).toHaveBeenCalledTimes(2);
    fireEvent.click(within(inspector).getByRole('button', { name: 'Загрузить ещё сессии' }));
    expect(await within(inspector).findByText(/new-thread/)).toBeTruthy();
    expect(pageMock).toHaveBeenCalledWith({ teamId: 'team', version: snapshot.version, resource: 'memberDetail', memberId: 'fox', field: 'sessionHistory', cursor: 'session-next' });
    expect(pageMock).toHaveBeenCalledTimes(3);
  });

  it('reports an empty member profile page as a bounded detail error', async () => {
    const snapshot = makeSnapshot();
    const page: PanelClient['page'] = async (input: PanelPageRequest): Promise<PanelPageResult> => {
      if (input.resource === 'memberDetail' && input.field === 'profile') return { resource: 'memberDetail', version: snapshot.version, items: [], total: 0, nextCursor: null };
      throw new Error('Unexpected non-profile page.');
    };
    const harness = fakePanel({ snapshot, page });
    renderPanel(harness.client);
    const roster = await screen.findByRole('region', { name: 'Состав команды' });
    fireEvent.click(within(roster).getByRole('button', { name: /Фокс · implementer/ }));
    const inspector = screen.getByRole('complementary', { name: 'Детали задачи' });
    fireEvent.click(within(inspector).getByRole('button', { name: 'Загрузить профиль участника' }));
    const alerts = await within(inspector).findAllByRole('alert');
    expect(alerts.some(alert => alert.textContent?.includes('Профиль участника не найден'))).toBe(true);
  });

  it('loads review proof only after opening the proof control', async () => {
    const snapshot = makeSnapshot();
    const gate: ReviewGateSummary = { id: 'gate-1', implementationTaskId: 'implementation', reviewerId: 'reviewer', status: 'waiting', currentRoundId: 'round-1', maxRepairRounds: 2, repairRoundCount: 0 };
    snapshot.gates = { items: [gate], total: 1, nextCursor: null };
    snapshot.counts = { ...snapshot.counts, gates: 1 };
    const proof: Artifact = artifact({ value: 'proof-sha', resource: '/project/review', path: 'src/reviewed.ts' });
    const page: PanelClient['page'] = async (input: PanelPageRequest): Promise<PanelPageResult> => {
      if (input.resource === 'proofDetail' && input.field === 'artifact') return { resource: 'proofDetail', version: snapshot.version, items: [{ field: 'artifact', value: proof }], total: 1, nextCursor: null };
      throw new Error('Unexpected proof page.');
    };
    const pageMock = vi.fn(page);
    const harness = fakePanel({ snapshot, page: pageMock });
    renderPanel(harness.client);
    const graph = await screen.findByRole('region', { name: 'Граф задач' });
    fireEvent.click(within(graph).getByRole('button', { name: /Шлюз ревью · waiting/ }));
    const inspector = screen.getByRole('complementary', { name: 'Детали задачи' });
    expect(pageMock).not.toHaveBeenCalled();
    fireEvent.click(within(inspector).getByRole('button', { name: 'Загрузить доказательство ревью' }));
    expect(await within(inspector).findByText('proof-sha')).toBeTruthy();
    expect(pageMock).toHaveBeenCalledWith({ teamId: 'team', version: snapshot.version, resource: 'proofDetail', roundId: 'round-1', field: 'artifact' });
  });

  it('shows when the review proof page has no artifact', async () => {
    const snapshot = makeSnapshot();
    const gate: ReviewGateSummary = { id: 'gate-1', implementationTaskId: 'implementation', reviewerId: 'reviewer', status: 'waiting', currentRoundId: 'round-1', maxRepairRounds: 2, repairRoundCount: 0 };
    snapshot.gates = { items: [gate], total: 1, nextCursor: null };
    snapshot.counts = { ...snapshot.counts, gates: 1 };
    const page: PanelClient['page'] = async () => ({ resource: 'proofDetail', version: snapshot.version, items: [], total: 0, nextCursor: null });
    const pageMock = vi.fn(page);
    const harness = fakePanel({ snapshot, page: pageMock });
    renderPanel(harness.client);
    const graph = await screen.findByRole('region', { name: 'Граф задач' });
    fireEvent.click(within(graph).getByRole('button', { name: /Шлюз ревью · waiting/ }));
    const inspector = screen.getByRole('complementary', { name: 'Детали задачи' });
    fireEvent.click(within(inspector).getByRole('button', { name: 'Загрузить доказательство ревью' }));
    expect(await within(inspector).findByText('Артефакт доказательства отсутствует.')).toBeTruthy();
    expect(pageMock).toHaveBeenCalledTimes(1);
  });

  it('shows a bounded error when proof artifact cannot be loaded', async () => {
    const snapshot = makeSnapshot();
    const gate: ReviewGateSummary = { id: 'gate-1', implementationTaskId: 'implementation', reviewerId: 'reviewer', status: 'waiting', currentRoundId: 'round-1', maxRepairRounds: 2, repairRoundCount: 0 };
    snapshot.gates = { items: [gate], total: 1, nextCursor: null };
    snapshot.counts = { ...snapshot.counts, gates: 1 };
    const page: PanelClient['page'] = async () => { throw new Error('proof artifact unavailable'); };
    const pageMock = vi.fn(page);
    const harness = fakePanel({ snapshot, page: pageMock });
    renderPanel(harness.client);
    const graph = await screen.findByRole('region', { name: 'Граф задач' });
    fireEvent.click(within(graph).getByRole('button', { name: /Шлюз ревью · waiting/ }));
    const inspector = screen.getByRole('complementary', { name: 'Детали задачи' });
    fireEvent.click(within(inspector).getByRole('button', { name: 'Загрузить доказательство ревью' }));
    expect((await within(inspector).findByRole('alert')).textContent).toContain('proof artifact unavailable');
    expect(pageMock).toHaveBeenCalledTimes(1);
  });

  it('loads proof findings lazily and continues the version-bound page', async () => {
    const snapshot = makeSnapshot();
    const gate: ReviewGateSummary = { id: 'gate-1', implementationTaskId: 'implementation', reviewerId: 'reviewer', status: 'waiting', currentRoundId: 'round-1', maxRepairRounds: 2, repairRoundCount: 0 };
    snapshot.gates = { items: [gate], total: 1, nextCursor: null };
    snapshot.counts = { ...snapshot.counts, gates: 1 };
    const first = { id: 'finding-1', severity: 'high' as const, location: 'src/first.ts', reason: 'First finding reason', expectedCheck: 'first test' };
    const second = { id: 'finding-2', severity: 'medium' as const, location: 'src/second.ts', reason: 'Second finding reason', expectedCheck: 'second test' };
    const page: PanelClient['page'] = async (input: PanelPageRequest): Promise<PanelPageResult> => {
      if (input.resource === 'proofDetail' && input.field === 'findings' && input.cursor === undefined) return { resource: 'proofDetail', version: snapshot.version, items: [{ field: 'findings', index: 0, value: first }], total: 2, nextCursor: 'findings-next' };
      if (input.resource === 'proofDetail' && input.field === 'findings' && input.cursor === 'findings-next') return { resource: 'proofDetail', version: snapshot.version, items: [{ field: 'findings', index: 1, value: second }], total: 2, nextCursor: null };
      throw new Error('Unexpected review-proof request.');
    };
    const pageMock = vi.fn(page);
    const harness = fakePanel({ snapshot, page: pageMock });
    renderPanel(harness.client);
    const graph = await screen.findByRole('region', { name: 'Граф задач' });
    fireEvent.click(within(graph).getByRole('button', { name: /Шлюз ревью · waiting/ }));
    const inspector = screen.getByRole('complementary', { name: 'Детали задачи' });
    expect(pageMock).not.toHaveBeenCalled();
    fireEvent.click(within(inspector).getByRole('button', { name: 'Загрузить замечания ревью' }));
    expect(await within(inspector).findByText((_, element) => element?.tagName === 'LI' && element.textContent?.includes(first.reason) === true)).toBeTruthy();
    fireEvent.click(within(inspector).getByRole('button', { name: 'Загрузить ещё замечания' }));
    expect(await within(inspector).findByText((_, element) => element?.tagName === 'LI' && element.textContent?.includes(second.reason) === true)).toBeTruthy();
    expect(pageMock).toHaveBeenCalledWith({ teamId: 'team', version: snapshot.version, resource: 'proofDetail', roundId: 'round-1', field: 'findings', cursor: 'findings-next' });
  });

  it('renders the empty review findings result', async () => {
    const snapshot = makeSnapshot();
    const gate: ReviewGateSummary = { id: 'gate-1', implementationTaskId: 'implementation', reviewerId: 'reviewer', status: 'waiting', currentRoundId: 'round-1', maxRepairRounds: 2, repairRoundCount: 0 };
    snapshot.gates = { items: [gate], total: 1, nextCursor: null };
    snapshot.counts = { ...snapshot.counts, gates: 1 };
    const page: PanelClient['page'] = async () => ({ resource: 'proofDetail', version: snapshot.version, items: [], total: 0, nextCursor: null });
    const harness = fakePanel({ snapshot, page });
    renderPanel(harness.client);
    const graph = await screen.findByRole('region', { name: 'Граф задач' });
    fireEvent.click(within(graph).getByRole('button', { name: /Шлюз ревью · waiting/ }));
    const inspector = screen.getByRole('complementary', { name: 'Детали задачи' });
    fireEvent.click(within(inspector).getByRole('button', { name: 'Загрузить замечания ревью' }));
    expect(await within(inspector).findByText('Замечаний нет.')).toBeTruthy();
  });

  it('shows a bounded error when proof findings cannot be loaded', async () => {
    const snapshot = makeSnapshot();
    const gate: ReviewGateSummary = { id: 'gate-1', implementationTaskId: 'implementation', reviewerId: 'reviewer', status: 'waiting', currentRoundId: 'round-1', maxRepairRounds: 2, repairRoundCount: 0 };
    snapshot.gates = { items: [gate], total: 1, nextCursor: null };
    snapshot.counts = { ...snapshot.counts, gates: 1 };
    const page: PanelClient['page'] = async () => { throw new Error('proof service unavailable'); };
    const pageMock = vi.fn(page);
    const harness = fakePanel({ snapshot, page: pageMock });
    renderPanel(harness.client);
    const graph = await screen.findByRole('region', { name: 'Граф задач' });
    fireEvent.click(within(graph).getByRole('button', { name: /Шлюз ревью · waiting/ }));
    const inspector = screen.getByRole('complementary', { name: 'Детали задачи' });
    fireEvent.click(within(inspector).getByRole('button', { name: 'Загрузить замечания ревью' }));
    const alert = await within(inspector).findByRole('alert');
    expect(alert.textContent).toContain('proof service unavailable');
    expect(pageMock).toHaveBeenCalledTimes(1);
  });

  it('appends every task detail field from its version-bound cursor', async () => {
    const snapshot = makeSnapshot();
    const task = snapshot.tasks.items[0]!;
    const description = 'First description';
    const descriptionHead = 'First ';
    const descriptionTail = 'description';
    const descriptionBytes = new TextEncoder().encode(description).length;
    const firstArtifact = artifact({ path: 'src/one.ts', value: 'one' });
    const secondArtifact = artifact({ path: 'src/two.ts', value: 'two' });
    const page: PanelClient['page'] = async (input: PanelPageRequest): Promise<PanelPageResult> => {
      if (input.resource === 'taskDetail' && input.field === 'description' && input.cursor === undefined) return { resource: 'taskDetail', version: snapshot.version, items: [{ field: 'description', value: { text: descriptionHead, offsetBytes: 0, totalBytes: descriptionBytes } }], total: 1, nextCursor: 'description-next' };
      if (input.resource === 'taskDetail' && input.field === 'description' && input.cursor === 'description-next') return { resource: 'taskDetail', version: snapshot.version, items: [{ field: 'description', value: { text: descriptionTail, offsetBytes: new TextEncoder().encode(descriptionHead).length, totalBytes: descriptionBytes } }], total: 1, nextCursor: null };
      if (input.resource === 'taskDetail' && input.field === 'acceptance' && input.cursor === undefined) return { resource: 'taskDetail', version: snapshot.version, items: [{ field: 'acceptance', index: 0, value: 'First criterion' }], total: 2, nextCursor: 'acceptance-next' };
      if (input.resource === 'taskDetail' && input.field === 'acceptance' && input.cursor === 'acceptance-next') return { resource: 'taskDetail', version: snapshot.version, items: [{ field: 'acceptance', index: 1, value: 'Second criterion' }], total: 2, nextCursor: null };
      if (input.resource === 'taskDetail' && input.field === 'dependencies' && input.cursor === undefined) return { resource: 'taskDetail', version: snapshot.version, items: [{ field: 'dependencies', index: 0, value: { kind: 'task', id: 'implementation' } }], total: 2, nextCursor: 'dependencies-next' };
      if (input.resource === 'taskDetail' && input.field === 'dependencies' && input.cursor === 'dependencies-next') return { resource: 'taskDetail', version: snapshot.version, items: [{ field: 'dependencies', index: 1, value: { kind: 'gate', id: 'review-gate' } }], total: 2, nextCursor: null };
      if (input.resource === 'taskDetail' && input.field === 'inputArtifacts' && input.cursor === undefined) return { resource: 'taskDetail', version: snapshot.version, items: [{ field: 'inputArtifacts', index: 0, value: firstArtifact }], total: 2, nextCursor: 'artifacts-next' };
      if (input.resource === 'taskDetail' && input.field === 'inputArtifacts' && input.cursor === 'artifacts-next') return { resource: 'taskDetail', version: snapshot.version, items: [{ field: 'inputArtifacts', index: 1, value: secondArtifact }], total: 2, nextCursor: null };
      if (input.resource === 'taskDetail' && input.field === 'writeResource') return { resource: 'taskDetail', version: snapshot.version, items: [{ field: 'writeResource', value: null }], total: 1, nextCursor: null };
      throw new Error('Unexpected paginated task-detail request.');
    };
    const pageMock = vi.fn(page);
    const harness = fakePanel({ snapshot, page: pageMock });
    renderPanel(harness.client);
    const graph = await screen.findByRole('region', { name: 'Граф задач' });
    fireEvent.click(graph.querySelector('[data-task-id="implementation"]') as HTMLButtonElement);
    const inspector = screen.getByRole('complementary', { name: 'Детали задачи' });
    expect(await within(inspector).findByText('First')).toBeTruthy();
    fireEvent.click(within(inspector).getByRole('button', { name: 'Показать продолжение описания' }));
    expect(await within(inspector).findByText(description)).toBeTruthy();
    fireEvent.click(within(inspector).getByRole('button', { name: 'Загрузить ещё критерии' }));
    expect(await within(inspector).findByText('Second criterion')).toBeTruthy();
    fireEvent.click(within(inspector).getByRole('button', { name: 'Загрузить ещё зависимости' }));
    expect(await within(inspector).findByText('gate:review-gate')).toBeTruthy();
    fireEvent.click(within(inspector).getByRole('button', { name: 'Загрузить ещё артефакты' }));
    expect(await within(inspector).findByText('two')).toBeTruthy();
    expect(pageMock).toHaveBeenCalledWith({ teamId: 'team', version: snapshot.version, resource: 'taskDetail', taskId: task.id, field: 'description', cursor: 'description-next' });
    expect(pageMock).toHaveBeenCalledWith({ teamId: 'team', version: snapshot.version, resource: 'taskDetail', taskId: task.id, field: 'acceptance', cursor: 'acceptance-next' });
    expect(pageMock).toHaveBeenCalledWith({ teamId: 'team', version: snapshot.version, resource: 'taskDetail', taskId: task.id, field: 'dependencies', cursor: 'dependencies-next' });
    expect(pageMock).toHaveBeenCalledWith({ teamId: 'team', version: snapshot.version, resource: 'taskDetail', taskId: task.id, field: 'inputArtifacts', cursor: 'artifacts-next' });
  });

  it('rejects a description page with a skipped byte range', async () => {
    const snapshot = makeSnapshot();
    const page = taskDetailPages(snapshot, { text: 'bad', offsetBytes: 1, totalBytes: 3 });
    const harness = fakePanel({ snapshot, page });
    renderPanel(harness.client);
    const graph = await screen.findByRole('region', { name: 'Граф задач' });
    fireEvent.click(within(graph).getByRole('button', { name: /Implement · Фокс/ }));
    const inspector = screen.getByRole('complementary', { name: 'Детали задачи' });
    const alert = await within(within(inspector).getByRole('region', { name: 'Подробности задачи' })).findByRole('alert');
    expect(alert.textContent).toContain('пропустила или повторила байтовый диапазон');
  });

  it('rejects a description page longer than its declared byte count', async () => {
    const snapshot = makeSnapshot();
    const harness = fakePanel({ snapshot, page: taskDetailPages(snapshot, { text: 'too long', offsetBytes: 0, totalBytes: 2 }) });
    renderPanel(harness.client);
    const graph = await screen.findByRole('region', { name: 'Граф задач' });
    fireEvent.click(within(graph).getByRole('button', { name: /Implement · Фокс/ }));
    const inspector = screen.getByRole('complementary', { name: 'Детали задачи' });
    expect((await within(within(inspector).getByRole('region', { name: 'Подробности задачи' })).findByRole('alert')).textContent).toContain('превышает заявленную длину');
  });

  it('keeps task labels complete and accessible with long names', async () => {
    const snapshot = makeSnapshot();
    const task = snapshot.tasks.items[0]!;
    const fullName = 'A very long task name that may be visually truncated but must remain fully accessible';
    snapshot.tasks.items = snapshot.tasks.items.map(value => value.id === task.id ? { ...value, name: fullName } : value);
    const harness = fakePanel({ snapshot });
    renderPanel(harness.client);
    const graph = await screen.findByRole('region', { name: 'Граф задач' });
    const node = graph.querySelector('[data-task-id="implementation"]') as HTMLButtonElement;
    expect(node.getAttribute('title')).toBe(fullName);
    expect(node.querySelector('.at-node-name')?.textContent).toBe(fullName);
  });
});

it('keeps task navigation responsive while task details are loading', async () => {
  const snapshot = makeSnapshot();
  const getTask: PanelClient['getTask'] = () => new Promise(() => {});
  const harness = fakePanel({ snapshot, getTask });
  const page = vi.fn(harness.client.page);
  harness.client.page = page;
  renderPanel(harness.client);
  const graph = await screen.findByRole('region', { name: 'Граф задач' });
  fireEvent.click(within(graph).getByRole('button', { name: /Implement · Фокс/ }));
  expect(screen.getByRole('heading', { name: 'Implement' })).toBeTruthy();
  expect(screen.getByText('Загружаем детали задачи…')).toBeTruthy();
  fireEvent.click(within(graph).getByRole('button', { name: /Consumer · Диагност/ }));
  expect(screen.getByRole('heading', { name: 'Consumer' })).toBeTruthy();
  expect(page).not.toHaveBeenCalledWith(expect.objectContaining({ resource: 'attempts', taskId: 'consumer' }));
});

it('loads the first attempt when it appears while the task is open', async () => {
  const snapshot = makeSnapshot();
  const harness = fakePanel({ snapshot });
  const fallback = harness.client.page;
  const attempt: AttemptSummary = { id: 'new-attempt', taskId: 'consumer', memberId: 'diagnostician', number: 1, origin: 'automatic', status: 'running', threadId: null, createdAt: NOW, sentAt: NOW, finishedAt: null, turnEnded: false, hasSnapshot: false, hasResult: false, hasError: false };
  harness.client.page = async input => input.resource === 'attempts'
    ? { resource: 'attempts', version: input.version, items: [attempt], total: 1, nextCursor: null }
    : fallback(input);
  renderPanel(harness.client);
  const graph = await screen.findByRole('region', { name: 'Граф задач' });
  fireEvent.click(within(graph).getByRole('button', { name: /Consumer · Диагност/ }));
  const next = makeSnapshot();
  next.version.eventCursor += 1;
  next.tasks.items.find(task => task.id === 'consumer')!.attemptCount = 1;
  harness.setSnapshot(next);
  fireEvent.click(screen.getByRole('button', { name: 'Обновить' }));
  expect(await screen.findByText('Попытка 1 · running')).toBeTruthy();
});
