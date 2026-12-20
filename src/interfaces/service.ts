import * as path from 'node:path';
import type { Actor, Team } from '../contracts/model.js';
import type { Command, CommandName } from '../contracts/commands.js';
import type { CommandHandler, CommandService, Repository, Runtime } from '../contracts/ports.js';
import { COMMAND_NAMES, InterfaceError, parseCommand } from './validation.js';

export interface CommandServiceDependencies {
  domain: CommandHandler;
  collaboration: CommandHandler;
  runtime: Runtime;
  repository: Repository;
}

export const READ_COMMANDS:ReadonlySet<CommandName>=new Set<CommandName>(['team.list','team.get','team.page','task.get','events.list']);
export const WORKER_COMMANDS:ReadonlySet<CommandName>=new Set<CommandName>([
  'task.get','team.page','events.list','attempt.report','decision.request','message.send',
]);
const workerTaskPageResources=new Set(['taskDetail','attempts','attemptDetail']);
export function isWorkerCommandAllowed(command:Command):boolean {
  return WORKER_COMMANDS.has(command.type)&&(command.type!=='team.page'||workerTaskPageResources.has(command.input.resource));
}
const collaborationCommands=new Set<CommandName>(['attempt.report','decision.request','decision.answer','message.send']);
const writeCommands=new Set<CommandName>(COMMAND_NAMES.filter(commandName=>!READ_COMMANDS.has(commandName)));
const denied = () => new InterfaceError('forbidden','Access denied');
const missingTeam = () => new InterfaceError('not_found','Team not found');
const missingResource = () => new InterfaceError('not_found','Team resource not found');

function pathApiFor(root:string):typeof path.posix {
  return /^[A-Za-z]:[\/]/.test(root)||root.startsWith('\\')?path.win32:path.posix;
}

function pathWithinRoot(resource:string,root:string):boolean {
  if(!resource||!root||resource.includes('\0')||root.includes('\0'))return false;
  const pathApi=pathApiFor(root);
  if(!pathApi.isAbsolute(root)||!pathApi.isAbsolute(resource))return false;
  const safeRoot=pathApi.resolve(root);
  const target=pathApi.resolve(resource);
  return target===safeRoot||target.startsWith(safeRoot.endsWith(pathApi.sep)?safeRoot:safeRoot+pathApi.sep);
}

function pathIsWithin(resource:string,roots:string[]):boolean {
  return roots.some(root=>pathWithinRoot(resource,root));
}

function actorMember(teamId: string, actor: Actor, state: ReturnType<Repository['read']>) {
  if (actor.kind !== 'worker' || actor.threadId === null) return undefined;
  return state.members.find(member => member.teamId === teamId && member.threadId === actor.threadId && member.status !== 'retired');
}

function assertTeamAccess(team: Team, actor: Actor, state: ReturnType<Repository['read']>): void {
  if (team.projectId !== actor.projectId || team.createdBy !== actor.userId) throw missingTeam();
  if (actor.kind === 'user') return;
  if (actor.kind === 'captain' && team.originThreadId === actor.threadId) return;
  if (actor.kind === 'worker' && actorMember(team.id, actor, state)) return;
  throw missingTeam();
}

function requireManager(actor: Actor): void {
  if (!actor.canManage || actor.kind === 'worker') throw denied();
}

function requireEnvironment(environmentId: string | null | undefined, actor: Actor): void {
  if (environmentId && !actor.environmentIds.includes(environmentId)) throw denied();
}

function requireResource(resource: string | null | undefined, actor: Actor): void {
  if (resource && !pathIsWithin(resource, actor.resourceRoots)) throw denied();
}

function checkRootCommand(command: Extract<Command,{type:'team.list'|'team.create'}>, actor: Actor): void {
  if(command.type==='team.list'){
    if(command.input.projectId!==actor.projectId||actor.kind==='worker')throw denied();
    return;
  }
  requireManager(actor);
  if(command.input.projectId!==actor.projectId||command.input.originThreadId!==actor.threadId)throw denied();
  requireEnvironment(command.input.environmentId,actor);
}

function commandTeam(command: Command,state:ReturnType<Repository['read']>,actor:Actor):Team {
  const teamId='teamId' in command.input?command.input.teamId:undefined;
  if(!teamId)throw denied();
  const team=state.teams.find(candidate=>candidate.id===teamId);
  if(!team)throw missingTeam();
  assertTeamAccess(team,actor,state);
  return team;
}

function assertCommandAuthority(command:Command,actor:Actor):void {
  const workerWrite=actor.kind==='worker'&&isWorkerCommandAllowed(command)&&!READ_COMMANDS.has(command.type);
  if(writeCommands.has(command.type)&&!workerWrite)requireManager(actor);
  if(actor.kind==='worker'&&!isWorkerCommandAllowed(command))throw denied();
}

function assertReviewerDecisionReport(command:Command,team:Team,actor:Actor,state:ReturnType<Repository['read']>):void {
  if(command.type!=='decision.request'||actor.kind!=='worker')return;
  if(actorMember(team.id,actor,state)?.role==='reviewer')throw denied();
}

function assertAttemptReference(command:Command,team:Team,actor:Actor,state:ReturnType<Repository['read']>):void {
  if(command.type!=='attempt.report')return;
  if(actor.kind!=='worker')throw denied();
  const member=actorMember(team.id,actor,state);
  const attempt=state.attempts.find(candidate=>candidate.id===command.input.attemptId&&candidate.teamId===team.id);
  if(!member||!attempt||attempt.memberId!==member.id||attempt.threadId!==actor.threadId)throw missingResource();
}

function assertTaskReference(command:Command,team:Team,state:ReturnType<Repository['read']>):void {
  const taskId=command.type==='task.get'||command.type==='task.retry'||command.type==='task.cancel'||command.type==='task.reconcile'
    ?command.input.taskId
    :command.type==='decision.request'?command.input.taskId:undefined;
  if(taskId&&!state.tasks.some(task=>task.id===taskId&&task.teamId===team.id))throw missingResource();
}

function assertDecisionReference(command:Command,team:Team,state:ReturnType<Repository['read']>):void {
  if(command.type==='decision.answer'&&!state.decisions.some(decision=>decision.id===command.input.decisionId&&decision.teamId===team.id))throw missingResource();
}

function hasTeamRecord<T extends {id:string;teamId:string}>(records:readonly T[],recordId:string,teamId:string):boolean {
  return records.some(record=>record.id===recordId&&record.teamId===teamId);
}

function memberBelongsToTeam(memberId:string,team:Team,state:ReturnType<Repository['read']>):boolean {
  return hasTeamRecord(state.members,memberId,team.id);
}

function assertMemberReferences(command:Command,team:Team,state:ReturnType<Repository['read']>):void {
  const memberId=command.type==='member.update'||command.type==='member.retire'||command.type==='member.replaceSession'
    ?command.input.memberId:undefined;
  if(memberId&&!memberBelongsToTeam(memberId,team,state))throw missingResource();
  const replacementId=command.type==='member.retire'?command.input.replacementMemberId:undefined;
  if(replacementId&&!memberBelongsToTeam(replacementId,team,state))throw missingResource();
}

function assertWriteScope(command:Command,actor:Actor):void {
  if(command.type==='member.add')requireEnvironment(command.input.environmentId,actor);
  if(command.type==='member.update'||command.type==='member.replaceSession')requireEnvironment(command.input.patch?.environmentId,actor);
  if(command.type==='plan.apply'){
    for(const draft of command.input.add)requireResource(draft.writeResource,actor);
    for(const patch of command.input.update)requireResource(patch.writeResource,actor);
  }
}

function assertMessageRecipient(command:Command,team:Team,state:ReturnType<Repository['read']>):void {
  if(command.type==='message.send'&&command.input.to!=='captain'&&!state.members.some(member=>member.id===command.input.to&&member.teamId===team.id))throw missingResource();
}

function checkTeamCommand(command:Command,actor:Actor,state:ReturnType<Repository['read']>):Team|undefined {
  if(command.type==='team.list'||command.type==='team.create'){
    checkRootCommand(command,actor);
    return undefined;
  }
  const team=commandTeam(command,state,actor);
  assertCommandAuthority(command,actor);
  assertReviewerDecisionReport(command,team,actor,state);
  assertAttemptReference(command,team,actor,state);
  assertTaskReference(command,team,state);
  assertDecisionReference(command,team,state);
  assertMemberReferences(command,team,state);
  assertWriteScope(command,actor);
  assertMessageRecipient(command,team,state);
  return team;
}

export function createCommandService({ domain, collaboration, runtime, repository }: CommandServiceDependencies): CommandService {
  return {
    async execute(value: Command, actor: Actor): Promise<unknown> {
      const command = parseCommand(value);
      const state = repository.read();
      checkTeamCommand(command, actor, state);
      if (command.type === 'task.reconcile') return runtime.reconcile(command.input.taskId, command.input);
      if (collaborationCommands.has(command.type)) return collaboration.execute(command, actor);
      return domain.execute(command, actor);
    },
  };
}

export { pathIsWithin };
