// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { Member, MemberProfile, PanelClient, PanelPageRequest, PanelPageResult } from '../../../src/contracts/index.js';
import { AgentTeamsPanel } from '../../../src/ui/index.js';
import { member, snapshot as makeSnapshot, team } from '../../fixtures/state.js';
import { fakePanel } from './fakes.js';

afterEach(cleanup);

function profile(value: Member): MemberProfile {
  const { sessionHistory: _history, ...result } = value;
  return result;
}

async function loadMemberForm(inspector: HTMLElement) {
  fireEvent.click(within(inspector).getByRole('button', { name: 'Загрузить профиль участника' }));
  return within(inspector).findByRole('form', { name: 'Изменить участника' });
}

describe('member update and lifecycle actions', () => {
  it('updates, replaces the session, and retires with task reassignment', async () => {
    const harness = fakePanel({ profiles: { fox: profile(member()), reviewer: profile(member({ id: 'reviewer', name: 'Reviewer', role: 'reviewer', permissionMode: 'read' })) } });
    render(<AgentTeamsPanel client={harness.client} projectId="project" originThreadId="captain-thread" environmentId="environment" width={1200} />);
    fireEvent.click(await screen.findByRole('button', { name: /Фокс · implementer/ }));
    const inspector = screen.getByRole('complementary', { name: 'Детали задачи' });
    const form = await loadMemberForm(inspector);
    fireEvent.change(within(form).getByLabelText('Имя'), { target: { value: 'Fox revised' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Сохранить участника' }));
    await waitFor(() => expect(harness.client.command).toHaveBeenCalledWith('member.update', expect.objectContaining({
      memberId: 'fox', expectedPlanVersion: 1, patch: expect.objectContaining({ name: 'Fox revised' }),
    })));

    fireEvent.click(within(inspector).getByRole('button', { name: 'Заменить тред' }));
    expect(await screen.findByRole('dialog', { name: 'Подтверждение действия' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Отмена' }));
    expect(harness.client.command).not.toHaveBeenCalledWith('member.replaceSession', expect.anything());
    fireEvent.click(within(inspector).getByRole('button', { name: 'Заменить тред' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Подтвердить' }));
    await waitFor(() => expect(harness.client.command).toHaveBeenCalledWith('member.replaceSession', expect.objectContaining({ memberId: 'fox', confirmed: true, patch: expect.objectContaining({ name: 'Fox revised' }) })));

    fireEvent.change(within(inspector).getByLabelText('Переназначить задачи на'), { target: { value: 'reviewer' } });
    fireEvent.click(within(inspector).getByRole('button', { name: 'Вывести из состава' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Подтвердить' }));
    await waitFor(() => expect(harness.client.command).toHaveBeenCalledWith('member.retire', expect.objectContaining({ memberId: 'fox', replacementMemberId: 'reviewer', expectedPlanVersion: 1 })));
  });

  it('starts a separate draft when the inspector selection moves from member A to B', async () => {
    const harness = fakePanel({ profiles: { fox: profile(member()), reviewer: profile(member({ id: 'reviewer', name: 'Reviewer', role: 'reviewer', permissionMode: 'read' })) } });
    render(<AgentTeamsPanel client={harness.client} projectId="project" originThreadId="captain-thread" environmentId="environment" width={1200} />);
    fireEvent.click(await screen.findByRole('button', { name: /Фокс · implementer/ }));
    const inspector = screen.getByRole('complementary', { name: 'Детали задачи' });
    const form = await loadMemberForm(inspector);
    fireEvent.change(within(form).getByLabelText('Имя'), { target: { value: 'Draft belonging to Fox' } });
    fireEvent.click(screen.getByRole('button', { name: /Reviewer · reviewer/ }));
    const reviewerForm = await loadMemberForm(inspector);
    expect((within(reviewerForm).getByLabelText('Имя') as HTMLInputElement).value).toBe('Reviewer');
  });

  it('keeps the edit-start plan version across refresh and leaves a stale draft conflicted', async () => {
    const snapshot = makeSnapshot();
    let latestProfile = profile(member());
    const page: PanelClient['page'] = async (input: PanelPageRequest): Promise<PanelPageResult> => {
      if (input.resource === 'memberDetail' && input.field === 'profile') return { resource: 'memberDetail', version: input.version, items: [{ field: 'profile', value: latestProfile }], total: 1, nextCursor: null };
      throw new Error('Unexpected member profile page.');
    };
    const harness = fakePanel({ snapshot, page });
    render(<AgentTeamsPanel client={harness.client} projectId="project" originThreadId="captain-thread" environmentId="environment" width={1200} />);
    fireEvent.click(await screen.findByRole('button', { name: /Фокс · implementer/ }));
    const inspector = screen.getByRole('complementary', { name: 'Детали задачи' });
    const form = await loadMemberForm(inspector);
    fireEvent.change(within(form).getByLabelText('Инструкции'), { target: { value: 'My local draft' } });
    const newerSnapshot = makeSnapshot();
    newerSnapshot.version.planVersion = 2;
    newerSnapshot.version.eventCursor = 2;
    latestProfile = profile(member({ instructions: 'Changed by another editor' }));
    harness.setSnapshot(newerSnapshot);
    const snapshotsBeforeRefresh = (harness.client.snapshot as unknown as { mock: { calls: unknown[] } }).mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Обновить' }));
    await waitFor(() => expect((harness.client.snapshot as unknown as { mock: { calls: unknown[] } }).mock.calls.length).toBeGreaterThan(snapshotsBeforeRefresh));
    harness.setCommandFailure({ code: 'conflict', message: 'plan version is stale' });
    fireEvent.click(within(form).getByRole('button', { name: 'Сохранить участника' }));
    await waitFor(() => expect(harness.client.command).toHaveBeenCalledWith('member.update', expect.objectContaining({ expectedPlanVersion: 1, patch: expect.objectContaining({ instructions: 'My local draft' }) })));
    expect((within(form).getByLabelText('Инструкции') as HTMLTextAreaElement).value).toBe('My local draft');
    expect((await screen.findByRole('alert')).textContent).toContain('plan version is stale');
    expect(within(form).getAllByRole('status')[0]?.textContent).toContain('версии 1');
    harness.setCommandFailure(null);
    fireEvent.click(within(form).getByRole('button', { name: 'Перезагрузить данные' }));
    await waitFor(() => {
      const reloaded = within(inspector).getByRole('form', { name: 'Изменить участника' });
      expect((within(reloaded).getByLabelText('Инструкции') as HTMLTextAreaElement).value).toBe('Changed by another editor');
    });
    const refreshedForm = within(inspector).getByRole('form', { name: 'Изменить участника' });
    fireEvent.change(within(refreshedForm).getByLabelText('Инструкции'), { target: { value: 'Rebased edit' } });
    fireEvent.click(within(refreshedForm).getByRole('button', { name: 'Сохранить участника' }));
    await waitFor(() => expect(harness.client.command).toHaveBeenCalledWith('member.update', expect.objectContaining({ expectedPlanVersion: 2, patch: expect.objectContaining({ instructions: 'Rebased edit' }) })));
  });

  it('discards the previous team draft before editing the same member in another team', async () => {
    const firstTeam = makeSnapshot();
    const secondTeam = makeSnapshot();
    secondTeam.team.id = 'team-b';
    secondTeam.team.name = 'Second team';
    const teams = [team(), team({ id: 'team-b', name: 'Second team' })];
    const harness = fakePanel({ teams, profiles: { 'team:fox': profile(member()), 'team-b:fox': profile(member({ instructions: 'Instructions from second team' })) }, snapshots: { team: firstTeam, 'team-b': secondTeam } });
    render(<AgentTeamsPanel client={harness.client} projectId="project" originThreadId="captain-thread" environmentId="environment" width={1200} />);
    fireEvent.click(await screen.findByRole('button', { name: /Фокс · implementer/ }));
    const inspector = screen.getByRole('complementary', { name: 'Детали задачи' });
    let form = await loadMemberForm(inspector);
    fireEvent.change(within(form).getByLabelText('Инструкции'), { target: { value: 'Draft from first team' } });
    fireEvent.click(screen.getByRole('button', { name: /Second team/ }));
    await waitFor(() => expect(harness.client.snapshot).toHaveBeenCalledWith('team-b'));
    fireEvent.click(await screen.findByRole('button', { name: /Фокс · implementer/ }));
    const secondInspector = screen.getByRole('complementary', { name: 'Детали задачи' });
    form = await loadMemberForm(secondInspector);
    expect((within(form).getByLabelText('Инструкции') as HTMLTextAreaElement).value).toBe('Instructions from second team');
  });
});
