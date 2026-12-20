import { afterEach, describe, expect, it } from 'vitest';
import { createFakePluginHost, makeQueueEntry, makeThreadResponse, type FakePluginHost, type FakeSdkOverrides } from '@get-bb/plugin-sdk/testing';
import { createBbHost } from '../../../src/bb-adapter/index.js';

const hosts: FakePluginHost[] = [];
afterEach(async () => { for (const host of hosts.splice(0)) await host.harness.lifecycle.dispose(); });

function availabilityHost(threads: NonNullable<FakeSdkOverrides['threads']>) {
  const host = createFakePluginHost({ sdk: { threads } });
  hosts.push(host);
  return createBbHost(host.bb);
}

const idleThread = () => makeThreadResponse({ id: 'worker', projectId: 'project', environmentId: 'environment', status: 'idle' });

describe('native current thread availability observation', () => {
  it('reports queue-free only from a complete empty queue read between stable native snapshots', async () => {
    let queueReads = 0;
    const host = availabilityHost({ get: async () => idleThread(), events: { list: async () => [] }, queuedMessages: { list: async () => { queueReads += 1; return []; } } });
    expect(await host.inspectThread('worker')).toMatchObject({ status: 'idle', pendingDelivery: false, cursor: 0 });
    expect(queueReads).toBeGreaterThan(0);
  });

  it('holds every live queued row, without filtering away waiting or dispatchable entries', async () => {
    const rows = Array.from({ length: 151 }, (_, index) => makeQueueEntry({ id: 'queued-' + index }));
    const host = availabilityHost({ get: async () => idleThread(), events: { list: async () => [] }, queuedMessages: { list: async () => rows } });
    expect(await host.inspectThread('worker')).toMatchObject({ pendingDelivery: true });
  });

  it('does not translate a failed queue read into queue-free availability', async () => {
    const host = availabilityHost({ get: async () => idleThread(), events: { list: async () => [] }, queuedMessages: { list: async () => { throw new Error('queue unavailable'); } } });
    await expect(host.inspectThread('worker')).rejects.toThrow('queue unavailable');
  });

  it('rejects a stale idle snapshot when native status changes during queue inspection', async () => {
    let busy = false;
    const host = availabilityHost({ get: async () => busy ? makeThreadResponse({ id: 'worker', projectId: 'project', environmentId: 'environment', status: 'active' }) : idleThread(), events: { list: async () => [] }, queuedMessages: { list: async () => { busy = true; return []; } } });
    expect(await host.inspectThread('worker')).toMatchObject({ status: 'busy', pendingDelivery: true });
  });

  it('does not certify queue-free idle when the native event cursor changes across inspection', async () => {
    let changed = false;
    const host = availabilityHost({ get: async () => idleThread(), events: { list: async () => changed ? [{ id: 'event-1', threadId: 'worker', seq: 1, type: 'thread/name/updated', scope: { kind: 'thread' }, data: { threadName: 'changed', providerThreadId: 'provider' }, createdAt: 1 }] : [] }, queuedMessages: { list: async () => { changed = true; return []; } } });
    expect(await host.inspectThread('worker')).toMatchObject({ status: 'idle', pendingDelivery: true, cursor: 1 });
  });
});
