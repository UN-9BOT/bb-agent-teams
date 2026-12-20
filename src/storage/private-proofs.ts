import type { PrivateProofReader, PrivateProofRow, PrivateProofTransaction } from '../contracts/private-proofs.js';

/** A transaction-local buffer: a failed projection commit never publishes its proof writes. */
export class PrivateProofBuffer implements PrivateProofTransaction {
  private readonly existing: PrivateProofRow[];
  private readonly appended: PrivateProofRow[] = [];
  private readonly replaced: { expected: PrivateProofRow; next: PrivateProofRow }[] = [];
  constructor(rows: readonly PrivateProofRow[] = []) { this.existing = structuredClone([...rows]); }
  get(kind: string, entityId: string, generation = 0): PrivateProofRow | null {
    const row = [...this.existing, ...this.appended].find(item => item.kind === kind && item.entityId === entityId && item.generation === generation);
    return row ? structuredClone(row) : null;
  }
  latest(kind: string, entityId: string): PrivateProofRow | null {
    const rows = [...this.existing, ...this.appended].filter(item => item.kind === kind && item.entityId === entityId);
    const row = rows.sort((left, right) => right.generation - left.generation)[0];
    return row ? structuredClone(row) : null;
  }
  insert(row: PrivateProofRow): void {
    if (this.get(row.kind, row.entityId, row.generation)) throw new Error('Immutable private proof already exists');
    this.appended.push(structuredClone(row));
  }
  compareAndSwapOrigin(expected: PrivateProofRow, body: string): boolean {
    if (expected.kind !== 'assignment-origin') throw new Error('Only assignment origin phases support compare-and-swap');
    const row = [...this.existing, ...this.appended].find(item => item.kind === expected.kind && item.entityId === expected.entityId && item.generation === expected.generation);
    if (!row || row.version !== expected.version || row.body !== expected.body) return false;
    if (this.existing.includes(row)) {
      this.replaced.push({ expected: structuredClone(expected), next: { ...row, body } });
    }
    row.body = body;
    return true;
  }
  changes(): { expected: PrivateProofRow; next: PrivateProofRow }[] { return structuredClone(this.replaced); }
  snapshot(): PrivateProofReader {
    const captured = new PrivateProofBuffer(this.rows());
    return { get: (kind, entityId, generation) => captured.get(kind, entityId, generation), latest: (kind, entityId) => captured.latest(kind, entityId) };
  }
  rows(): PrivateProofRow[] { return structuredClone([...this.existing, ...this.appended]); }
  additions(): PrivateProofRow[] { return structuredClone(this.appended); }
}
