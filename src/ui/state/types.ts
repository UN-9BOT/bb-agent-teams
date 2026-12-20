import type { CommandInputs, CommandName, DependencyEdgeSummary, DecisionSummary, MemberSummary, PanelSnapshot, ReviewGateSummary, TaskSummary, TeamEventSummary } from '../../contracts/index.js';

/** Async states shared by the panel's list and selected-team views. */
export type PanelLoadState = 'loading' | 'ready' | 'empty' | 'error' | 'forbidden' | 'disconnected';

export type PanelSummaryResource = 'tasks' | 'members' | 'dependencies' | 'gates' | 'decisions';
export interface PanelPageProgress { loaded: number; total: number; complete: boolean; }
export type PanelPageProgressMap = Record<PanelSummaryResource, PanelPageProgress>;

/** Complete lightweight projections for graph, roster, assignment selectors, and decision inbox. */
export type PanelSnapshotView = Omit<PanelSnapshot, 'tasks' | 'members' | 'dependencyEdges' | 'gates' | 'decisions' | 'events'> & {
  tasks: TaskSummary[];
  members: MemberSummary[];
  dependencyEdges: DependencyEdgeSummary[];
  gates: ReviewGateSummary[];
  decisions: DecisionSummary[];
  events: TeamEventSummary[];
  pageProgress: PanelPageProgressMap;
  summaryState: 'loading' | 'ready' | 'error';
  summaryError: string | null;
  eventsNextCursor: string | null;
  eventsTotal: number;
  eventsLoading: boolean;
  eventsError: string | null;
};

export type PanelCommandError = { code: string; message: string; details?: unknown };
export type PanelCommandResult = { ok: true; value: unknown } | { ok: false; error: PanelCommandError };
export type PanelExecuteCommand = <K extends CommandName>(type: K, input: CommandInputs[K]) => Promise<PanelCommandResult>;

function stringPropertyOf(value: unknown, key: string): string | undefined {
  if (typeof value !== 'object' || value === null || !(key in value)) return undefined;
  const property = (value as Record<string, unknown>)[key];
  return typeof property === 'string' ? property : undefined;
}

export function errorCodeOf(cause: unknown): string | undefined {
  return stringPropertyOf(cause, 'code');
}

export function errorMessageOf(cause: unknown): string {
  return stringPropertyOf(cause, 'message') ?? (cause instanceof Error ? cause.message : 'Не удалось выполнить запрос.');
}

export function commandErrorOf(cause: unknown): PanelCommandError {
  const code = errorCodeOf(cause) ?? 'unknown';
  const message = errorMessageOf(cause);
  const details = typeof cause === 'object' && cause !== null && 'details' in cause ? cause.details : undefined;
  return details === undefined ? { code, message } : { code, message, details };
}

export function createdTeamId(value: unknown): string | null {
  return stringPropertyOf(value, 'id') ?? null;
}
