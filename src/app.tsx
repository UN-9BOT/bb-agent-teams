import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { definePluginApp, experimental_Icon as Icon, experimental_useAppPanel, useBbContext, useBbNavigate, useRealtime, useRealtimeConnectionState, useRpc } from '@get-bb/plugin-sdk/app';
import type { ExperimentalThreadTabProps } from '@get-bb/plugin-sdk/app';
import { createPanelClient, type PanelConnectionSource, type PanelRpcTransport } from './interfaces/client.js';
import { PANEL_REALTIME_CHANNEL } from './interfaces/realtime.js';
import type { PanelConnectionState } from './contracts/model.js';
import type { PanelRpcContract } from './interfaces/rpc.js';
import { AgentTeamsPanel } from './ui/index.js';

type PanelSignal = { teamId: string; cursor: number };
type SignalListener = (signal: PanelSignal) => void;

function toPanelConnectionState(state: ReturnType<typeof useRealtimeConnectionState>): PanelConnectionState {
  return state === 'connected' ? 'connected' : 'disconnected';
}

function isPanelSignal(value: unknown): value is PanelSignal {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.teamId === 'string' && candidate.teamId.trim() !== '' &&
    typeof candidate.cursor === 'number' && Number.isSafeInteger(candidate.cursor) && candidate.cursor >= 0;
}

function createRealtimeBridge(initialConnection: PanelConnectionState) {
  const listeners = new Set<SignalListener>();
  const connectionListeners = new Set<(state: PanelConnectionState) => void>();
  let connectionState = initialConnection;
  const connection: PanelConnectionSource = {
    current: () => connectionState,
    subscribe(listener) {
      connectionListeners.add(listener);
      return () => { connectionListeners.delete(listener); };
    },
  };
  return {
    connection,
    subscribe(listener: SignalListener): () => void {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    publish(value: unknown): void {
      if (!isPanelSignal(value)) return;
      for (const listener of [...listeners]) listener(value);
    },
    publishConnection(state: PanelConnectionState): void {
      if (connectionState === state) return;
      connectionState = state;
      for (const listener of [...connectionListeners]) listener(state);
    },
  };
}

function AgentTeamsThreadTab({ threadId, environment }: ExperimentalThreadTabProps) {
  const { projectId } = useBbContext();
  const rpc = useRpc<PanelRpcContract>();
  const navigate = useBbNavigate();
  const sdkConnectionState = useRealtimeConnectionState();
  const connectionState = toPanelConnectionState(sdkConnectionState);
  const [bridge] = useState(() => createRealtimeBridge(connectionState));
  useEffect(() => bridge.publishConnection(connectionState), [bridge, connectionState]);
  const rpcRef = useRef(rpc);
  const navigateRef = useRef(navigate);
  rpcRef.current = rpc;
  navigateRef.current = navigate;

  const call = useCallback<PanelRpcTransport['call']>((method, input) => rpcRef.current.call(method, input), []);
  const openThread = useCallback((id: string) => navigateRef.current.toThread(id, { split: true }), []);
  const onRealtime = useCallback((payload: unknown) => bridge.publish(payload), [bridge]);
  useRealtime(PANEL_REALTIME_CHANNEL, onRealtime);

  const client = useMemo(() => createPanelClient({ call, subscribe: bridge.subscribe, connection: bridge.connection, openThread }), [call, bridge, openThread]);

  if (environment === null) return <p role="alert">Для Agent Teams нужен тред с окружением BB.</p>;
  if (projectId === null) return <p role="alert">Не удалось определить проект текущего треда.</p>;
  return <AgentTeamsPanel client={client} projectId={projectId} originThreadId={threadId} environmentId={environment.id} />;
}

function AgentTeamsHeaderButton() {
  const panel = experimental_useAppPanel();
  return <button type="button" aria-label="Открыть Agent Teams" title="Agent Teams" className="at-header-launch"
    style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 28, height: 28, border: 0, borderRadius: 6, background: 'transparent', color: 'inherit', cursor: 'pointer' }}
    onClick={() => panel.openTab({ tab: { id: 'agent-teams', context: { kind: 'thread' }, availability: 'action' } })}>
    <Icon name="Users" style={{ width: 16, height: 16 }} />
  </button>;
}

export default definePluginApp(app => {
  // BB retains this legacy slot for the icon-only header area used by Diff Tree.
  const header = app.slots as unknown as { experimental_threadHeaderAction?: (registration: { id: string; title: string; component: typeof AgentTeamsHeaderButton }) => void };
  if (header.experimental_threadHeaderAction) header.experimental_threadHeaderAction({ id: 'open-agent-teams', title: 'Agent Teams', component: AgentTeamsHeaderButton });
  else app.slots.experimental_threadAction({
    id: 'open-agent-teams', title: 'Agent Teams', icon: 'Users', group: 'open', placement: 'header',
    item: ({ thread, panel }) => thread.environment === null ? null : {
      label: 'Agent Teams', icon: 'Users', detail: 'Открыть Agent Teams для этого треда',
      run: () => { panel.openTab({ tab: { id: 'agent-teams', context: { kind: 'thread' }, availability: 'action' } }); },
    },
  });
  app.slots.experimental_tab({
    context: { kind: 'thread' },
    availability: 'action',
    id: 'agent-teams',
    title: 'Agent Teams',
    icon: 'Users',
    tooltip: 'Открыть Agent Teams для этого треда',
    layout: 'flush',
    useVisible: ({ environment }) => environment !== null,
    component: AgentTeamsThreadTab,
  });
});
