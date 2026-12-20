import type { PluginState, ReviewGate, ReviewRound, Task } from '../contracts/model.js';

/** Unique own chain coordinates only; report/source/assignment authority is constructed separately. */
export interface ReviewChainTaskContext { gate: ReviewGate; round: ReviewRound; }

export function reviewChainTaskContext(state: PluginState, task: Task): ReviewChainTaskContext | null {
  const gates = state.gates.filter(item => item.id === task.gateId && item.teamId === task.teamId);
  if (gates.length !== 1) return null;
  const gate = gates[0]!;
  const rounds = state.rounds.filter(item => item.id === task.reviewRoundId && item.teamId === task.teamId && item.gateId === gate.id);
  return rounds.length === 1 ? { gate, round: rounds[0]! } : null;
}
