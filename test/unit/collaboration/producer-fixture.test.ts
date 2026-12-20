import { describe, expect, it } from 'vitest';
import type { TaskResult } from '../../../src/contracts/index.js';
import { producerReviewHarness } from '../../fixtures/producer-review.js';
import { dependencyBlocker } from '../../../src/runtime/selection.js';
import { SOURCE_REPORT_A, REVIEW_ARTIFACT_A } from '../../fixtures/review-artifact.js';
import { artifact } from '../../fixtures/state.js';

describe('producer-backed pre-bound unit fixture (not fresh-start E2E)', () => {
  it('keeps actual prior repair producer identities after later outgoing repair slots change', async () => {
    const h = await producerReviewHarness(SOURCE_REPORT_A, false);
    const changes: TaskResult = { outcome: 'succeeded', summary: 'Actual repair required', evidence: [], checks: [], artifact: REVIEW_ARTIFACT_A, verdict: 'changes_requested', findings: [{ id: 'real-fix', location: 'src/index.ts', severity: 'medium', reason: 'One real missing case', expectedCheck: 'Add the case' }] };
    await h.automaticRepair(changes, { ...SOURCE_REPORT_A, artifact: { ...REVIEW_ARTIFACT_A, value: 'b'.repeat(40) } });
    const second = h.state();
    const round2 = second.rounds.find(item => item.id === second.gates[0]!.currentRoundId)!;
    await h.automaticRepair({ ...changes, artifact: round2.artifact! }, { ...SOURCE_REPORT_A, artifact: { ...REVIEW_ARTIFACT_A, value: 'c'.repeat(40) } });
    const third = h.state();
    const round3 = third.rounds.find(item => item.id === third.gates[0]!.currentRoundId)!;
    const currentReview = third.tasks.find(item => item.id === round3.reviewTaskId)!;
    if (!currentReview.currentAttemptId || !round3.artifact) throw new Error('Actual third reviewer has not been dispatched');
    await h.report(currentReview.currentAttemptId, { outcome: 'succeeded', summary: 'Fresh C approval', evidence: [], checks: [], artifact: round3.artifact, verdict: 'approved', findings: [] });
    const snapshot = h.repository.readWithProofs();
    expect(snapshot.state.gates[0]?.status).toBe('approved');
    expect(snapshot.state.rounds.find(item => item.id === round2.id)?.implementationTaskId).toBe(round2.implementationTaskId);
    expect(dependencyBlocker(snapshot.state, [{ kind: 'gate', id: 'gate-1' }], snapshot.proofs)).toBeNull();
    expect(h.host.listeners.size).toBe(0);
  });

  it('creates source receipt, genuine settlement and fresh readonly assignment only through actual writers', async () => {
    const output: TaskResult = { outcome: 'succeeded', summary: 'Initial implementation', evidence: [], checks: [], artifact: artifact() };
    const h = await producerReviewHarness(output);
    const snapshot = h.repository.readWithProofs();
    expect(snapshot.state.tasks.find(task => task.id === 'implementation')?.result).toEqual(output);
    expect(snapshot.state.attempts.find(attempt => attempt.id === 'attempt')).toMatchObject({ result: output, turnEnded: true });
    expect(snapshot.proofs.get('report-acceptance', 'attempt')).not.toBeNull();
    expect(snapshot.state.attempts.find(attempt => attempt.id === 'review-attempt')).toMatchObject({ memberId: 'reviewer', result: null, turnEnded: false });
    expect(snapshot.proofs.get('report-acceptance', 'review-attempt')).toBeNull();
    expect(h.host.verifiedArtifacts).toContainEqual(artifact());
    expect(h.host.listeners.size).toBe(0);
  });
});
