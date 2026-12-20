import type { CommandInputs, CommandName, Page, PanelPageRequest } from '../contracts/commands.js';
import type { EventFeedPage, Json, PanelConnectionState, PanelPageResult, PanelSnapshot, TaskPanelDetail, Team } from '../contracts/model.js';
import type { PanelClient, PluginErrorShape } from '../contracts/ports.js';
export type { PluginErrorShape } from '../contracts/ports.js';

export type PanelRpcResponse =
  | {ok:true;result:Json}
  | {ok:false;error:{code:string;message:string;details?:Json}};
export interface PanelRpcTransport {
  call(method:'command',input:{type:CommandName;input:unknown}):Promise<PanelRpcResponse>;
}
export interface PanelConnectionSource {
  current():PanelConnectionState;
  subscribe(listener:(state:PanelConnectionState)=>void):()=>void;
}
export interface PanelClientDependencies {
  call:PanelRpcTransport['call'];
  subscribe(listener:(signal:{teamId:string;cursor:number})=>void):()=>void;
  connection?:PanelConnectionSource;
  openThread(threadId:string):void;
}
export class PluginError extends Error implements PluginErrorShape {
  readonly code:string;
  readonly details?:Json;
  constructor(error:{code:string;message:string;details?:Json}) {
    super(error.message);
    this.name='PluginError';
    this.code=error.code;
    if(error.details!==undefined)this.details=error.details;
  }
}

async function invoke(call:PanelRpcTransport['call'],type:CommandName,input:unknown):Promise<Json> {
  const response=await call('command',{type,input});
  if(!response.ok)throw new PluginError(response.error);
  return response.result;
}

export function createPanelClient({call,subscribe,connection,openThread}:PanelClientDependencies):PanelClient {
  const subscribeConnection=(listener:(state:PanelConnectionState)=>void):()=>void=>{
    if(!connection){listener('unknown');return ()=>{};}
    let last:PanelConnectionState|undefined;
    const publish=(state:PanelConnectionState)=>{
      if(state===last)return;
      last=state;
      listener(state);
    };
    const unsubscribe=connection.subscribe(publish);
    publish(connection.current());
    return unsubscribe;
  };
  return {
    async list(input:CommandInputs['team.list']):Promise<Page<Team>> {
      return await invoke(call,'team.list',input) as unknown as Page<Team>;
    },
    async snapshot(teamId:string):Promise<PanelSnapshot> {
      return await invoke(call,'team.get',{teamId,eventOrder:'newest'}) as unknown as PanelSnapshot;
    },
    async getTask(input:CommandInputs['task.get']):Promise<TaskPanelDetail> {
      return await invoke(call,'task.get',input) as unknown as TaskPanelDetail;
    },
    async page(input:PanelPageRequest):Promise<PanelPageResult> {
      return await invoke(call,'team.page',input) as unknown as PanelPageResult;
    },
    async listEvents(input:CommandInputs['events.list']):Promise<EventFeedPage> {
      return await invoke(call,'events.list',input) as unknown as EventFeedPage;
    },
    async command<K extends CommandName>(type:K,input:CommandInputs[K]):Promise<unknown> {
      return invoke(call,type,input);
    },
    subscribe,
    subscribeConnection,
    openThread,
  };
}

export interface CliGrantResult { token:string; expiresAt:number; projectId:string; }
export interface CliGrantRpcTransport {
  call(method:'cliGrant',input:{projectId:string;ttlMs?:number}):Promise<PanelRpcResponse>;
  call(method:'cliRevoke',input:{projectId:string;token:string}):Promise<PanelRpcResponse>;
}
export function createCliGrantClient(call:CliGrantRpcTransport['call']) {
  return {
    async grant(projectId:string,ttlMs?:number):Promise<CliGrantResult> {
      const response=await call('cliGrant',{projectId,...(ttlMs===undefined?{}:{ttlMs})});
      if(!response.ok)throw new PluginError(response.error);
      return response.result as unknown as CliGrantResult;
    },
    async revoke(projectId:string,token:string):Promise<{revoked:boolean}> {
      const response=await call('cliRevoke',{projectId,token});
      if(!response.ok)throw new PluginError(response.error);
      return response.result as unknown as {revoked:boolean};
    },
  };
}
