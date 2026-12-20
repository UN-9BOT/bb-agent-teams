import { cliCommand, defineCli, type BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import type { Command } from '../contracts/commands.js';
import type { Actor, ErrorCode, Json, PluginState } from '../contracts/model.js';
import type { CommandService, Repository } from '../contracts/ports.js';
import { issueCliCapability, resolveCliCapability, revokeCliCapability, type CapabilityKv, type CapabilityScope } from './capability.js';
import { COMMAND_NAMES, InterfaceError, parseCommand, safeJson } from './validation.js';
import { panelRpcContract, PANEL_REALTIME_CHANNEL } from './rpc.js';
import type { PanelRpcResponse } from './client.js';
import { isWorkerCommandAllowed, READ_COMMANDS } from './service.js';

const captainToolName='bb_agent_teams_captain';
const workerToolName='bb_agent_teams_worker';
const toolInputSchema=z.object({command:z.enum(COMMAND_NAMES),input:z.record(z.string().max(256),z.unknown())}).strict();

export function parseCliCommand(commandName:string,inputText:string) {
  if(new TextEncoder().encode(inputText).byteLength>256*1024)throw new InterfaceError('limit','Command payload exceeds limit');
  let input:unknown;
  try { input=JSON.parse(inputText); } catch { throw new InterfaceError('validation','CLI input must be valid JSON'); }
  return parseCommand({type:commandName,input});
}

const publicErrorCodes=new Set<ErrorCode>(['validation','forbidden','not_found','conflict','invalid_state','cycle','unsupported','delivery_unknown','limit']);

function normalizeErrorCode(value:unknown):{code:ErrorCode;trusted:boolean} {
  if(typeof value==='string'&&publicErrorCodes.has(value as ErrorCode))return {code:value as ErrorCode,trusted:true};
  return {code:'unsupported',trusted:false};
}

function safeErrorMessage(value:unknown,trusted:boolean):string {
  if(!trusted||typeof value!=='string'||value.length===0)return 'Request failed';
  return value.slice(0,2048);
}

function safeErrorDetails(value:unknown,trusted:boolean):Json|undefined {
  if(!trusted||value===undefined)return undefined;
  try{return safeJson(value);}catch{return undefined;}
}

function errorResponse(error:unknown):PanelRpcResponse {
  const candidate=typeof error==='object'&&error!==null?error as {code?:unknown;message?:unknown;details?:unknown}:{};
  const normalized=normalizeErrorCode(candidate.code);
  const message=safeErrorMessage(candidate.message,normalized.trusted);
  const details=safeErrorDetails(candidate.details,normalized.trusted);
  return {ok:false,error:{code:normalized.code,message,...(details===undefined?{}:{details})}};
}

function boundedResponse(response:unknown):PanelRpcResponse {
  try{return safeJson(response) as unknown as PanelRpcResponse;}
  catch(error){
    if(error instanceof InterfaceError)return {ok:false,error:{code:error.code,message:error.message.slice(0,2048)}};
    return {ok:false,error:{code:'unsupported',message:'Request failed'}};
  }
}

async function boundary(operation:()=>Promise<unknown>):Promise<PanelRpcResponse> {
  try{
    const result=await operation();
    return boundedResponse({ok:true,result:result===undefined?null:result});
  }catch(error){
    return boundedResponse(errorResponse(error));
  }
}

function scopeDenied():InterfaceError { return new InterfaceError('forbidden','Project scope is unavailable'); }

async function loadProject(bb:BbPluginApi,projectId:string,signal?:AbortSignal) {
  try{return await bb.sdk.projects.get({projectId,signal});}
  catch{throw scopeDenied();}
}

async function loadEnvironmentPage(bb:BbPluginApi,projectId:string,offset:number,signal?:AbortSignal) {
  try{return await bb.sdk.environments.list({projectId,limit:100,offset,signal});}
  catch{throw scopeDenied();}
}

interface ProjectEnvironmentScope { environmentIds:string[]; resourceRoots:string[]; }

async function collectProjectEnvironments(bb:BbPluginApi,projectId:string,signal?:AbortSignal):Promise<ProjectEnvironmentScope> {
  const environmentIds=new Set<string>();
  const resourceRoots:string[]=[];
  let offset=0;
  for(let pageNumber=0;pageNumber<10;pageNumber+=1){
    const rows=await loadEnvironmentPage(bb,projectId,offset,signal);
    for(const environment of rows){
      if(environment.projectId!==projectId)continue;
      environmentIds.add(environment.id);
      if(environment.path)resourceRoots.push(environment.path);
      for(const pathEntry of environment.additionalPaths)resourceRoots.push(pathEntry.path);
    }
    if(rows.length<100)return {environmentIds:[...environmentIds],resourceRoots};
    offset+=rows.length;
  }
  throw new InterfaceError('limit','Project environment scope exceeds limit');
}

async function resolveProjectScope(bb:BbPluginApi,userId:string,projectId:string,signal?:AbortSignal):Promise<CapabilityScope> {
  const project=await loadProject(bb,projectId,signal);
  if(project.id!==projectId)throw scopeDenied();
  const environmentScope=await collectProjectEnvironments(bb,projectId,signal);
  const projectRoots=project.sources.flatMap(source=>source.type==='local_path'?[source.path]:[]);
  return {
    userId,projectId,environmentIds:environmentScope.environmentIds,
    resourceRoots:[...new Set([...projectRoots,...environmentScope.resourceRoots])],
  };
}

async function verifyThread(bb:BbPluginApi,projectId:string,threadId:string,environmentIds:string[],signal?:AbortSignal):Promise<void>{
  let thread;
  try { thread=await bb.sdk.threads.get({threadId,signal}); } catch { throw scopeDenied(); }
  if(thread.projectId!==projectId || (thread.environmentId!==null&&!environmentIds.includes(thread.environmentId)))throw scopeDenied();
}

function threadRoles(state:PluginState,projectId:string,threadId:string):Array<'captain'|'worker'> {
  const roles:Array<'captain'|'worker'>=[];
  if(state.teams.some(team=>team.projectId===projectId&&team.originThreadId===threadId))roles.push('captain');
  if(state.members.some(member=>member.threadId===threadId&&member.status!=='retired'&&state.teams.some(team=>team.id===member.teamId&&team.projectId===projectId)))roles.push('worker');
  return roles;
}

function hasSingleCaptainPrincipal(state:PluginState,projectId:string,threadId:string):boolean {
  const captainTeams=state.teams.filter(team=>team.projectId===projectId&&team.originThreadId===threadId);
  return captainTeams.length>0&&new Set(captainTeams.map(team=>team.createdBy)).size===1;
}

function teamByIdForProject(state:PluginState,projectId:string,teamId:string):PluginState['teams'][number]|undefined {
  return state.teams.find(team=>team.id===teamId&&team.projectId===projectId);
}

function explicitAgentTarget(state:PluginState,projectId:string,threadId:string,teamId:string):PluginState['teams'][number]|undefined {
  const target=teamByIdForProject(state,projectId,teamId);
  if(!target)return undefined;
  if(target.originThreadId!==threadId)return target;
  return hasSingleCaptainPrincipal(state,projectId,threadId)?target:undefined;
}

function isCaptainRootCommand(command:Command):boolean {
  return command.type==='team.create'||command.type==='team.list';
}

function captainRootTarget(state:PluginState,projectId:string,threadId:string):PluginState['teams'][number]|undefined {
  if(!hasSingleCaptainPrincipal(state,projectId,threadId))return undefined;
  return state.teams.find(team=>team.projectId===projectId&&team.originThreadId===threadId);
}

function agentTargetTeam(state:PluginState,projectId:string,threadId:string,command:Command):PluginState['teams'][number]|undefined {
  const teamId='teamId' in command.input?command.input.teamId:undefined;
  if(teamId!==undefined)return explicitAgentTarget(state,projectId,threadId,teamId);
  return isCaptainRootCommand(command)?captainRootTarget(state,projectId,threadId):undefined;
}

async function resolveAgentActor(bb:BbPluginApi,repository:Repository,ctx:{projectId:string;threadId:string;signal?:AbortSignal},command:Command):Promise<Actor>{
  const state=repository.read();
  const team=agentTargetTeam(state,ctx.projectId,ctx.threadId,command);
  if(!team)throw new InterfaceError('forbidden','This thread has no authorization for the target team');
  const role=team.originThreadId===ctx.threadId?'captain':state.members.some(member=>member.teamId===team.id&&member.threadId===ctx.threadId&&member.status!=='retired')?'worker':null;
  if(!role)throw new InterfaceError('forbidden','This thread has no authorization for the target team');
  const scope=await resolveProjectScope(bb,team.createdBy,ctx.projectId,ctx.signal);
  await verifyThread(bb,ctx.projectId,ctx.threadId,scope.environmentIds,ctx.signal);
  return {...scope,kind:role,threadId:ctx.threadId,canManage:role==='captain'};
}

function rpcActorProject(command:ReturnType<typeof parseCommand>,state:PluginState,userId:string):string {
  if(command.type==='team.create'||command.type==='team.list')return command.input.projectId;
  const teamId='teamId' in command.input?command.input.teamId:null;
  const team=teamId===null?undefined:state.teams.find(row=>row.id===teamId);
  if(!team||team.createdBy!==userId)throw new InterfaceError('not_found','Team not found');
  return team.projectId;
}

async function resolveRpcActor(bb:BbPluginApi,repository:Repository,command:ReturnType<typeof parseCommand>,userId:string,signal?:AbortSignal):Promise<Actor>{
  if(!userId)throw new InterfaceError('forbidden','Authenticated user unavailable');
  const projectId=rpcActorProject(command,repository.read(),userId);
  const scope=await resolveProjectScope(bb,userId,projectId,signal);
  let threadId:string|null=null;
  if(command.type==='team.create'){
    await verifyThread(bb,projectId,command.input.originThreadId,scope.environmentIds,signal);
    threadId=command.input.originThreadId;
  }
  return {...scope,kind:'user',threadId,canManage:true};
}

function commandTeamId(command:ReturnType<typeof parseCommand>,result:unknown):string|null {
  if('teamId' in command.input)return command.input.teamId;
  if(command.type==='team.create'&&typeof result==='object'&&result!==null&&'id' in result&&typeof result.id==='string')return result.id;
  return null;
}
function mutates(command:ReturnType<typeof parseCommand>):boolean { return !READ_COMMANDS.has(command.type); }
function publishChange(bb:BbPluginApi,repository:Repository,teamId:string|null):void {
  if(!teamId)return;
  const cursor=repository.read().events.filter(event=>event.teamId===teamId).reduce((max,event)=>Math.max(max,event.sequence),0);
  try{bb.realtime.publish(PANEL_REALTIME_CHANNEL,{teamId,cursor});}catch{/* mutation already committed; reconnect performs a fresh read */}
}

type InterfaceExecutor=(raw:unknown,actor:Actor)=>Promise<unknown>;

function createExecutor(bb:BbPluginApi,service:CommandService,repository:Repository):InterfaceExecutor {
  return async(raw,actor)=>{
    const command=parseCommand(raw);
    const result=await service.execute(command,actor);
    if(mutates(command))publishChange(bb,repository,commandTeamId(command,result));
    return result;
  };
}

function clientRequired(context:{experimental_caller:{kind:string}}):void {
  if(context.experimental_caller.kind!=='client')throw new InterfaceError('forbidden','Authenticated client required');
}

function registerRpc(bb:BbPluginApi,repository:Repository,execute:InterfaceExecutor):void {
  const kv=bb.storage.kv;
  bb.rpc.register(panelRpcContract,{
    command:async(input,context)=>boundary(async()=>{
      clientRequired(context);
      const command=parseCommand(input);
      const actor=await resolveRpcActor(bb,repository,command,context.experimental_user.id,context.experimental_signal);
      return execute(command,actor);
    }),
    cliGrant:async(input,context)=>boundary(async()=>{
      clientRequired(context);
      const scope=await resolveProjectScope(bb,context.experimental_user.id,input.projectId,context.experimental_signal);
      return issueCliCapability(kv,scope,{...(input.ttlMs===undefined?{}:{ttlMs:input.ttlMs})});
    }),
    cliRevoke:async(input,context)=>boundary(async()=>{
      clientRequired(context);
      await resolveProjectScope(bb,context.experimental_user.id,input.projectId,context.experimental_signal);
      return {revoked:await revokeCliCapability(kv,input.token,{userId:context.experimental_user.id,projectId:input.projectId})};
    }),
  },{experimental_discoverable:true,experimental_description:'Scoped Agent Teams panel commands and short-lived CLI capabilities'});
}

async function executeCliCommand(
  bb:BbPluginApi,kv:CapabilityKv,execute:InterfaceExecutor,
  commandName:string,inputText:string,token:string,signal?:AbortSignal,
){
  const response=await boundary(async()=>{
    const command=parseCliCommand(commandName,inputText);
    const inputProject=command.type==='team.create'||command.type==='team.list'?command.input.projectId:undefined;
    const capability=await resolveCliCapability(kv,token,{...(inputProject===undefined?{}:{projectId:inputProject})});
    const actor:Actor={
      kind:'user',userId:capability.userId,projectId:capability.projectId,threadId:null,canManage:true,
      environmentIds:capability.environmentIds,resourceRoots:capability.resourceRoots,
    };
    if(command.type==='team.create'){
      await verifyThread(bb,capability.projectId,command.input.originThreadId,capability.environmentIds,signal);
      actor.threadId=command.input.originThreadId;
    }
    return execute(command,actor);
  });
  return {exitCode:response.ok?0:1,stdout:JSON.stringify(response)};
}

function registerCli(bb:BbPluginApi,execute:InterfaceExecutor):void {
  const kv=bb.storage.kv;
  const cli=defineCli({
    name:'agent-teams',
    summary:'Manage Agent Teams with scoped JSON commands',
    commands:{
      run:cliCommand({
        summary:'Execute one canonical command using a short-lived project grant',
        description:'Supported operations: '+COMMAND_NAMES.join(', ')+'. Pass a strict JSON object with --input.',
        positionals:[{name:'command',description:'Canonical operation name from the supported operations list',required:true}],
        options:{
          input:{type:'string',required:true,description:'Strict JSON object for the operation'},
          token:{type:'string',required:true,stdin:true,description:'Short-lived CLI grant; prefer --token-stdin to avoid shell history'},
          json:{type:'boolean',description:'Emit stable JSON output (the default)'}},
        run:async({positionals,options},ctx)=>executeCliCommand(bb,kv,execute,positionals.command,options.input,options.token,ctx.signal),
      }),
    },
  });
  bb.cli.register(cli);
}

function agentToolVisibility(repository:Repository,projectId:string,threadId:string){
  const roles=threadRoles(repository.read(),projectId,threadId);
  return {tools:[...(roles.includes('captain')?[captainToolName]:[]),...(roles.includes('worker')?[workerToolName]:[])],skills:[]};
}

function registerAgentTools(bb:BbPluginApi,repository:Repository,execute:InterfaceExecutor):void {
  bb.agents.registerTool({
    name:captainToolName,description:'Manage Agent Teams associated with this captain thread. Include the target teamId; never pass an actor or permission flag.',
    instructions:'Use canonical command names and JSON input. This server derives the target-team role from the verified SDK thread/project and server-owned team binding.',
    parameters:toolInputSchema,
    async execute(params,ctx){return agentToolExecution(bb,repository,execute,params,ctx,'captain');},
  });
  bb.agents.registerTool({
    name:workerToolName,description:'Read assigned task details/history, send messages or decisions, and report this worker thread’s own attempt.',
    instructions:[
      'Use task.get with both IDs from the assignment to obtain the task version.',
      'task.get input: {"teamId":"TEAM_ID","taskId":"TASK_ID"}',
      'For taskDetail on team.page, use the same IDs, pass the full result.version from task.get as version, and specify a field.',
      'team.page input: {"teamId":"TEAM_ID","taskId":"TASK_ID","version":{"planVersion":1,"eventCursor":1},"resource":"taskDetail","field":"description"}',
      'Replace the example IDs and version with the actual values. Workers can page only taskDetail, attempts, or attemptDetail of an assigned task.',
      'Workers can also use events.list, attempt.report, decision.request, or message.send. team.list, full team.get, and team-wide pages are unavailable to workers.',
      'The server rechecks task/attempt ownership on every page. For a review task, report verdict=needs_decision through attempt.report instead of decision.request. Never include an actor or permission flag.',
    ].join('\n'),
    parameters:toolInputSchema,
    async execute(params,ctx){return agentToolExecution(bb,repository,execute,params,ctx,'worker');},
  });
  bb.agents.configure(ctx=>agentToolVisibility(repository,ctx.project.id,ctx.thread.id));
}

export function registerInterfaces(bb:BbPluginApi,service:CommandService,repository:Repository):void {
  const execute=createExecutor(bb,service,repository);
  registerRpc(bb,repository,execute);
  registerCli(bb,execute);
  registerAgentTools(bb,repository,execute);
}

async function agentToolExecution(
  bb:BbPluginApi,repository:Repository,
  execute:(raw:unknown,actor:Actor)=>Promise<unknown>,
  params:{command:string;input:Record<string,unknown>},
  ctx:{threadId:string;projectId:string;signal:AbortSignal},
  role:'captain'|'worker',
){
  const response=await boundary(async()=>{
    const command=parseCommand({type:params.command,input:params.input});
    if(role==='worker'&&!isWorkerCommandAllowed(command))throw new InterfaceError('forbidden','Worker tool cannot execute this command');
    const actor=await resolveAgentActor(bb,repository,ctx,command);
    if(actor.kind!==role)throw new InterfaceError('forbidden','Tool is not available in this thread');
    const result=await execute(command,actor);
    return result;
  });
  return {content:[{type:'text' as const,text:JSON.stringify(response)}],isError:!response.ok};
}
