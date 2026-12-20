import { makeQueueEntry, makeThreadResponse, type FakeSdkOverrides } from '@get-bb/plugin-sdk/testing';

export type FakeThreadScope = { kind: 'thread' } | { kind: 'turn'; turnId: string };
export interface FakeThreadEventRow {
  id: string;
  threadId: string;
  seq: number;
  type: string;
  scope: FakeThreadScope;
  data: Record<string, unknown>;
  createdAt: number;
}

export interface CompositionSdkState {
  threads: Map<string, ReturnType<typeof makeThreadResponse>>;
  queuedMessages: Map<string, ReturnType<typeof makeQueueEntry>[]>;
  events: Map<string, FakeThreadEventRow[]>;
  spawned: Array<{ threadId: string; prompt: string; operationKey: string | null; memberId: string | null }>;
  sent: Array<{ threadId: string; text: string }>;
}

export function threadEventRow(threadId: string, seq: number, type: string, scope: FakeThreadScope, data: Record<string, unknown>): FakeThreadEventRow {
  return { id: 'event-' + seq, threadId, seq, type, scope, data, createdAt: seq };
}

function jsonStringField(value: unknown, key: string): string | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const field = (value as Record<string, unknown>)[key];
  return typeof field === 'string' ? field : null;
}

export function createCompositionSdk(): { sdk: FakeSdkOverrides; state: CompositionSdkState } {
  const state: CompositionSdkState = {
    threads: new Map(),
    queuedMessages: new Map(),
    events: new Map(),
    spawned: [],
    sent: [],
  };
  state.threads.set('captain-thread', makeThreadResponse({ id: 'captain-thread', projectId: 'project', environmentId: 'environment' }));
  const sdk: FakeSdkOverrides = {
    projects: {
      get: async ({ projectId }) => ({ id: projectId, sources: [{ type: 'local_path', path: '/project' }] }),
    },
    environments: {
      list: async ({ projectId }) => [{ id: 'environment', projectId, path: '/project/fox', additionalPaths: [] }],
    },
    threads: {
      get: async ({ threadId }) => state.threads.get(threadId) ?? makeThreadResponse({ id: threadId, projectId: 'project', environmentId: 'environment' }),
      spawn: async request => {
        const threadId = 'worker-thread-' + (state.spawned.length + 1);
        const environmentId = request.environment.type === 'reuse' ? request.environment.environmentId : 'environment';
        const prompt = typeof request.prompt === 'string' ? request.prompt : '';
        const thread = makeThreadResponse({ id: threadId, projectId: request.projectId, environmentId });
        state.threads.set(threadId, thread);
        const id = 'spawn-queue-' + (state.spawned.length + 1);
        state.queuedMessages.set(threadId, [makeQueueEntry({ id, content: [{ type: 'text', text: prompt, mentions: [] }] })]);
        state.spawned.push({
          threadId,
          prompt,
          operationKey: jsonStringField(request.pluginMetadata, 'operationKey'),
          memberId: jsonStringField(request.pluginMetadata, 'memberId'),
        });
        return thread;
      },
      send: async ({ threadId, input }) => {
        const id = 'send-queue-' + (state.sent.length + 1);
        const text = input.filter(item => item.type === 'text').map(item => item.text).join('\n');
        state.sent.push({ threadId, text });
        state.queuedMessages.set(threadId, [makeQueueEntry({ id, content: [{ type: 'text', text, mentions: [] }] })]);
        return { delivery: 'queued', queuedMessage: { id } };
      },
      events: {
        list: async ({ threadId, afterSeq = 0, limit = 100, order }) => {
          const rows = [...(state.events.get(threadId) ?? [])].sort((left, right) => left.seq - right.seq);
          const pageLimit = Number(limit);
          if (order === 'desc') return rows.slice(-pageLimit).reverse();
          const cursor = Number(afterSeq);
          return rows.filter(row => row.seq > cursor).slice(0, pageLimit);
        },
      },
      queuedMessages: { list: async ({ threadId }) => state.queuedMessages.get(threadId) ?? [] },
    },
  };
  return { sdk, state };
}
