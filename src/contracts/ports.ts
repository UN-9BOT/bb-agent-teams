import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { Actor, Artifact, Attempt, EventFeedPage, HostNoTurnSettlementProof, Json, Member, NativeDeliveryProof, Outbox, PanelConnectionState, PanelPageResult, PanelSnapshot, PluginState, TaskPanelDetail, Team, TeamEvent } from './model.js';
import type { PrivateProofReader, PrivateProofTransaction } from './private-proofs.js';
import type { Command, CommandInputs, CommandName, Page, PanelPageRequest } from './commands.js';
/** The only writer. Callbacks are synchronous, atomic, isolated; thrown errors roll back. Never await inside. */
export interface Repository { read():PluginState; readWithProofs():{state:PluginState;proofs:PrivateProofReader}; transaction<T>(change:(state:PluginState,proofs:PrivateProofTransaction)=>T):T; close():void; }
export interface Clock { now():number; }
export interface IdSource { next(prefix:string):string; }
export interface Services { repository:Repository; clock:Clock; ids:IdSource; }
export interface CommandHandler { execute(command:Command,actor:Actor):Promise<unknown>; }
export interface CommandService extends CommandHandler {}
export type BbDatabase = ReturnType<BbPluginApi['storage']['database']>;
export interface ThreadInfo { id:string; projectId:string; environmentId:string|null; status:'idle'|'busy'|'missing'|'archived'; cursor:number; /** Undefined means queue visibility is unavailable, never queue-free. */ pendingDelivery?:boolean; }
export interface DeliveryReceipt { threadId:string; queueId:string|null; requestId:string|null; turnId:string|null; proof:NativeDeliveryProof; }
export type Reconciliation = {status:'delivered';receipt:DeliveryReceipt;ended?:boolean}|{status:'absent';proof:HostNoTurnSettlementProof}|{status:'unknown';reason:string};
export interface DeliveryRequest { operationKey:string; text:string; team:Team; member:Member|null; threadId:string|null; mode:'enqueue'|'steer'; cursorBefore:number; }
/** requestSequence is the source client/turn/requested row seq; alone it is an observation, not delivery proof. */
export type HostEvent =
  | {type:'started';threadId:string;requestId:string;turnId:string|null;requestSequence?:number;operationKey?:string}
  | {type:'ended';threadId:string;requestId:string;turnId:string|null;requestSequence?:number;outcome:'completed'|'failed'|'cancelled';error?:string}
  | {type:'missing';threadId:string};
/** SDK dependence is isolated here. Missing observability returns unknown, never inferred absence. */
export interface HostPort { inspectThread(threadId:string):Promise<ThreadInfo>; deliver(request:DeliveryRequest):Promise<DeliveryReceipt>; reconcile(outbox:Outbox):Promise<Reconciliation>; cancel(attempt:Attempt):Promise<'confirmed'|'requested'|'unsupported'>; subscribe(listener:(event:HostEvent)=>void):()=>void; publish(teamId:string,cursor:number):void; verifyArtifact(artifact:Artifact,member:Member):Promise<boolean>; }
export interface Runtime { start():Promise<void>; tick():Promise<void>; reconcile(taskId:string,resolution?:CommandInputs['task.reconcile']):Promise<unknown>; dispose():void; }
export interface RuntimeOptions { intervalMs?:number; onError?:(error:unknown)=>void; }
/** UI talks only through this typed client, injected by app entrypoint. */
export interface PanelClient { list(input:CommandInputs['team.list']):Promise<Page<Team>>; snapshot(teamId:string):Promise<PanelSnapshot>; getTask(input:CommandInputs['task.get']):Promise<TaskPanelDetail>; page(input:PanelPageRequest):Promise<PanelPageResult>; listEvents(input:CommandInputs['events.list']):Promise<EventFeedPage>; command<K extends CommandName>(type:K,input:CommandInputs[K]):Promise<unknown>; subscribe(listener:(signal:{teamId:string;cursor:number})=>void):()=>void; /** Emits current state on subscribe and every connection transition. */ subscribeConnection(listener:(state:PanelConnectionState)=>void):()=>void; openThread(threadId:string):void; }
export interface PanelProps { client:PanelClient; projectId:string; originThreadId:string; environmentId:string; width?:number; }
export interface PluginErrorShape extends Error { code:string; details?:Json; }
