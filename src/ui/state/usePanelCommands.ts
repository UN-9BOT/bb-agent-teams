import { useCallback, useEffect, useRef, useState } from 'react';
import type { MutableRefObject } from 'react';
import type { CommandInputs, CommandName, PanelClient, PanelSnapshot } from '../../contracts/index.js';
import { commandErrorOf, createdTeamId, type PanelCommandResult } from './types.js';

export interface UsePanelCommandsOptions {
  client: PanelClient;
  selectedTeamId: string | null;
  refreshTeams(): void;
  refreshSnapshot(teamId: string): Promise<PanelSnapshot | undefined>;
  onTeamCreated(teamId: string | null): void;
  onTeamArchived(): void;
}

export interface PanelCommandsState {
  pending: boolean;
  executeCommand: <K extends CommandName>(type: K, input: CommandInputs[K]) => Promise<PanelCommandResult>;
}

function applyTeamTransition(type: CommandName, value: unknown, options: UsePanelCommandsOptions): void {
  if (type === 'team.create') options.onTeamCreated(createdTeamId(value));
  else if (type === 'team.archive') options.onTeamArchived();
}

function refreshTeamList(type: CommandName, options: UsePanelCommandsOptions): void {
  if (type.startsWith('team.') && type !== 'team.list' && type !== 'team.get') options.refreshTeams();
}

async function refreshSelectedSnapshot(type: CommandName, optionsRef: MutableRefObject<UsePanelCommandsOptions>): Promise<void> {
  const { selectedTeamId, refreshSnapshot } = optionsRef.current;
  if (selectedTeamId && type !== 'team.create') await refreshSnapshot(selectedTeamId);
}

async function refreshConflictedSnapshot(error: { code: string }, optionsRef: MutableRefObject<UsePanelCommandsOptions>): Promise<void> {
  const { selectedTeamId, refreshSnapshot } = optionsRef.current;
  if (error.code === 'conflict' && selectedTeamId) await refreshSnapshot(selectedTeamId);
}

async function runPanelCommand<K extends CommandName>(
  type: K,
  input: CommandInputs[K],
  optionsRef: MutableRefObject<UsePanelCommandsOptions>,
): Promise<PanelCommandResult> {
  try {
    const value = await optionsRef.current.client.command(type, input);
    applyTeamTransition(type, value, optionsRef.current);
    refreshTeamList(type, optionsRef.current);
    await refreshSelectedSnapshot(type, optionsRef);
    return { ok: true, value };
  } catch (cause) {
    const error = commandErrorOf(cause);
    await refreshConflictedSnapshot(error, optionsRef);
    return { ok: false, error };
  }
}

/** Serializes panel mutations and refreshes authoritative views after success or CAS conflict. */
export function usePanelCommands(options: UsePanelCommandsOptions): PanelCommandsState {
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const executeCommand = useCallback(async <K extends CommandName,>(
    type: K,
    input: CommandInputs[K],
  ): Promise<PanelCommandResult> => {
    if (pendingRef.current) return { ok: false, error: { code: 'busy', message: 'Дождитесь завершения текущей команды.' } };
    pendingRef.current = true;
    if (mounted.current) setPending(true);
    try {
      return await runPanelCommand(type, input, optionsRef);
    } finally {
      pendingRef.current = false;
      if (mounted.current) setPending(false);
    }
  }, []);

  return { pending, executeCommand };
}
