// @vitest-environment jsdom
import { fireEvent, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { loadPluginApp, renderSlot, type CapturedPluginApp } from '@get-bb/plugin-sdk/testing/app';
import { team as fixtureTeam } from '../../fixtures/state.js';
import { panelSnapshot as fixturePanelSnapshot } from '../../fixtures/panel-contract.js';
import type { PanelSnapshot } from '../../../src/contracts/model.js';
import { PANEL_REALTIME_CHANNEL, panelRpcContract } from '../../../src/interfaces/rpc.js';

type ThreadActionTab = Extract<CapturedPluginApp['tabs'][number], { context: { kind: 'thread' }; availability: 'action' }>;

function threadActionTab(app: CapturedPluginApp): ThreadActionTab {
  const tab = app.tabs.find((candidate): candidate is ThreadActionTab =>
    candidate.id === 'agent-teams' && candidate.context.kind === 'thread' && candidate.availability === 'action');
  if (!tab) throw new Error('Agent Teams thread action was not registered');
  return tab;
}

describe('app composition', () => {
  it('offers a header action that opens the current thread’s Agent Teams panel', async () => {
    const app = await loadPluginApp(() => import('../../../src/app.js'));
    const action = app.threadHeaderActions.find(value => value.id === 'open-agent-teams');
    expect(action).toBeTruthy();
    const rendered = renderSlot(action!, { threadId: 'captain-thread', projectId: 'project', isCompactViewport: false });
    try {
      fireEvent.click(rendered.getByRole('button', { name: 'Открыть Agent Teams' }));
      expect(rendered.experimental_panelCalls).toContainEqual(expect.objectContaining({ method: 'openTab', options: expect.objectContaining({ tab: { id: 'agent-teams', context: { kind: 'thread' }, availability: 'action' } }) }));
    } finally { rendered.unmount(); }
  });
  it('registers a thread action and scopes RPC/realtime/navigation to BB context', async () => {
    const app = await loadPluginApp(() => import('../../../src/app.js'));
    const tab = threadActionTab(app);

    expect(tab.context).toEqual({ kind: 'thread' });
    expect(tab.useVisible?.({ threadId: 'captain-thread', environment: null })).toBe(false);
    expect(tab.useVisible?.({ threadId: 'captain-thread', environment: { id: 'environment' } })).toBe(true);

    const currentTeam = fixtureTeam();
    const panelSnapshot: PanelSnapshot = structuredClone(fixturePanelSnapshot);
    panelSnapshot.members.items = panelSnapshot.members.items.map(member => ({
      ...member,
      id: 'worker',
      name: 'Worker',
      threadId: 'worker-thread',
    }));
    const rendered = renderSlot(tab, {
      threadId: 'captain-thread',
      environment: { id: 'environment' },
      params: null,
    }, {
      context: { projectId: 'project', threadId: 'captain-thread' },
      experimental_rpcContract: panelRpcContract,
      rpc: {
        command: async input => {
          const command = input as { type: string };
          if (command.type === 'team.list') return { ok: true, result: { items: [currentTeam], nextCursor: null } };
          if (command.type === 'team.get') return { ok: true, result: panelSnapshot };
          throw new Error('Unexpected panel command: ' + command.type);
        },
      },
    });

    try {
      await waitFor(() => expect(rendered.getByRole('button', { name: 'Открыть тред' })).toBeTruthy());
      expect(rendered.rpcCalls[0]).toMatchObject({
        method: 'command',
        input: { type: 'team.list', input: { projectId: 'project', archived: false, limit: 100 } },
      });

      fireEvent.click(rendered.getByRole('button', { name: 'Открыть тред' }));
      expect(rendered.navigateCalls).toContainEqual(expect.objectContaining({
        method: 'toThread',
        threadId: 'worker-thread',
        options: { split: true },
      }));

      const snapshotCalls = () => rendered.rpcCalls.filter(call => (call.input as { type?: string }).type === 'team.get').length;
      const snapshotCallsBeforeSignal = snapshotCalls();
      expect(snapshotCallsBeforeSignal).toBe(1);
      await rendered.behavior.emitRealtime(PANEL_REALTIME_CHANNEL, { teamId: currentTeam.id, cursor: '1' });
      expect(snapshotCalls()).toBe(snapshotCallsBeforeSignal);
      await rendered.behavior.emitRealtime(PANEL_REALTIME_CHANNEL, { teamId: currentTeam.id, cursor: 45 });
      await waitFor(() => expect(snapshotCalls()).toBe(snapshotCallsBeforeSignal + 1));

      const commandCalls = (type: string) => rendered.rpcCalls.filter(call => {
        const input = call.input;
        return typeof input === 'object' && input !== null && 'type' in input && input.type === type;
      }).length;
      const listsBeforeDisconnect = commandCalls('team.list');
      const snapshotsBeforeDisconnect = snapshotCalls();
      await rendered.behavior.setRealtimeConnectionState('reconnecting');
      await waitFor(() => expect(rendered.getByText(/Связь прервана/)).toBeTruthy());
      await rendered.behavior.setRealtimeConnectionState('connected');
      await waitFor(() => {
        expect(commandCalls('team.list')).toBe(listsBeforeDisconnect + 1);
        expect(snapshotCalls()).toBe(snapshotsBeforeDisconnect + 1);
      });
    } finally {
      rendered.unmount();
    }
  });
});
