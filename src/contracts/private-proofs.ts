/** Server-owned persistence only. Never part of PluginState or public JSON. */
export interface PrivateProofRow { kind: string; entityId: string; generation: number; version: number; body: string; }
export interface PrivateProofReader {
  get(kind: string, entityId: string, generation?: number): PrivateProofRow | null;
  latest(kind: string, entityId: string): PrivateProofRow | null;
}
export interface PrivateProofTransaction extends PrivateProofReader {
  insert(row: PrivateProofRow): void;
  /** Only the operation-origin phase is mutable; report/attachment/request evidence remains immutable. */
  compareAndSwapOrigin(expected: PrivateProofRow, body: string): boolean;
}
