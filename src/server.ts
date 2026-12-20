import { randomUUID } from 'node:crypto';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { Services } from './contracts/ports.js';
import { createBbHost } from './bb-adapter/index.js';
import { createCollaborationService } from './collaboration/index.js';
import { createDomainService } from './domain/index.js';
import { createCommandService } from './interfaces/service.js';
import { registerInterfaces } from './interfaces/registration.js';
import { createRuntime } from './runtime/index.js';
import { createSqliteRepository, migrations } from './storage/index.js';

const RUNTIME_SERVICE = 'agent-teams-runtime';

function waitForAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const onAbort = () => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
}

async function runRuntimeService(runtime: ReturnType<typeof createRuntime>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  await runtime.start();
  await waitForAbort(signal);
}

export default function registerAgentTeams(bb: BbPluginApi): void {
  const database = bb.storage.database();
  bb.storage.migrate(database, migrations);
  const repository = createSqliteRepository(database);
  bb.onDispose(() => repository.close());

  const services: Services = {
    repository,
    clock: { now: () => Date.now() },
    ids: { next: prefix => prefix + '_' + randomUUID() },
  };
  const runtime = createRuntime(services, createBbHost(bb));
  // Hooks run LIFO: stop the runtime before closing the repository.
  bb.onDispose(() => runtime.dispose());

  const commandService = createCommandService({
    domain: createDomainService(services),
    collaboration: createCollaborationService(services),
    runtime,
    repository,
  });
  registerInterfaces(bb, commandService, repository);

  // Keep the process-lifetime runtime alive across SDK service restarts. The
  // single onDispose hook owns its cleanup after the host aborts this service.
  bb.background.service(RUNTIME_SERVICE, {
    start: signal => runRuntimeService(runtime, signal),
  });
}
