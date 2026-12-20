import type { PanelClient, PanelPageRequest, PanelPageResult } from '../contracts/index.js';
import type { PanelSnapshotView } from './state/index.js';

export type PanelPageVersionValidator = (page: PanelPageResult, snapshot: PanelSnapshotView, refresh: () => void) => void;

export function canLoadVersionedCursor(stale: boolean, cursor: string | undefined) {
  return !stale || cursor === undefined;
}

export async function readVersionedPanelPage<Request extends PanelPageRequest>(
  client: PanelClient,
  request: Request,
  snapshot: PanelSnapshotView,
  refresh: () => void,
  validateVersion: PanelPageVersionValidator,
  invalidResourceMessage: string,
): Promise<Extract<PanelPageResult, { resource: Request['resource'] }>> {
  const page = await client.page(request);
  if (page.resource !== request.resource) throw new Error(invalidResourceMessage);
  validateVersion(page, snapshot, refresh);
  return page as Extract<PanelPageResult, { resource: Request['resource'] }>;
}
