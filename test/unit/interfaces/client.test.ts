import { describe, expect, it, vi } from 'vitest';
import { createCliGrantClient, createPanelClient, type PanelRpcResponse } from '../../../src/interfaces/client.js';
import { panelRpcContract } from '../../../src/interfaces/rpc.js';
import type { PluginRpcClient } from '@get-bb/plugin-sdk';
import type { Json, PanelPageResult } from '../../../src/contracts/model.js';
import { nextTaskPage, panelVersion, taskPageResult, taskPanelDetail } from '../../fixtures/panel-contract.js';

function appSdkContractTypeCheck(rpc:PluginRpcClient<typeof panelRpcContract>) {
  const panel=createPanelClient({call:rpc.call,subscribe:()=>()=>{},openThread:()=>{}});
  return {panel,grants:createCliGrantClient(rpc.call)};
}

function setup(response: PanelRpcResponse) {
  const call = vi.fn(async (_method: 'command', _input: {type:string;input:unknown}) => response);
  const listener = vi.fn();
  const subscribe = vi.fn((_handler: typeof listener) => () => {});
  const openThread = vi.fn();
  return { client:createPanelClient({call,subscribe,openThread}),call,listener,subscribe,openThread };
}

describe('PanelClient RPC adapter', () => {
  it('uses the canonical command envelope and unwraps list/snapshot results', async () => {
    const page = {items:[],nextCursor:null};
    const harness = setup({ok:true,result:page});
    await expect(harness.client.list({projectId:'project'})).resolves.toEqual(page);
    expect(harness.call).toHaveBeenCalledWith('command',{type:'team.list',input:{projectId:'project'}});
    await expect(harness.client.snapshot('team')).resolves.toEqual(page);
    expect(harness.call).toHaveBeenLastCalledWith('command',{type:'team.get',input:{teamId:'team',eventOrder:'newest'}});
  });

  it('loads typed versioned task details through the canonical command',async()=>{
    const harness=setup({ok:true,result:taskPanelDetail as unknown as Json});
    const input={teamId:'team',taskId:'task',version:panelVersion};
    await expect(harness.client.getTask(input)).resolves.toEqual(taskPanelDetail);
    expect(harness.call).toHaveBeenCalledWith('command',{type:'task.get',input});
  });

  it('loads a typed resource page without rewriting its version cursor',async()=>{
    const harness=setup({ok:true,result:taskPageResult as unknown as Json});
    await expect(harness.client.page(nextTaskPage)).resolves.toEqual(taskPageResult);
    expect(harness.call).toHaveBeenCalledWith('command',{type:'team.page',input:nextTaskPage});
  });

  it('roundtrips nullable task writeResource detail items without loss',async()=>{
    const page:PanelPageResult={resource:'taskDetail',version:panelVersion,items:[{field:'writeResource',value:null}],total:1,nextCursor:null};
    const harness=setup({ok:true,result:page as unknown as Json});
    const input={teamId:'team',version:panelVersion,resource:'taskDetail',taskId:'task',field:'writeResource'} as const;
    await expect(harness.client.page(input)).resolves.toEqual(page);
    expect(harness.call).toHaveBeenCalledWith('command',{type:'team.page',input});
  });

  it('loads the typed event feed through the legacy list command',async()=>{
    const page={items:[],nextCursor:52,eventCursor:52};
    const harness=setup({ok:true,result:page});
    const input={teamId:'team',cursor:44,limit:8};
    await expect(harness.client.listEvents(input)).resolves.toEqual(page);
    expect(harness.call).toHaveBeenCalledWith('command',{type:'events.list',input});
  });

  it('publishes the injected current connection state and each transition',()=>{
    let state:'unknown'|'connected'|'disconnected'='unknown';
    const listeners=new Set<(value:'unknown'|'connected'|'disconnected')=>void>();
    const connection={current:()=>state,subscribe:(listener:(value:'unknown'|'connected'|'disconnected')=>void)=>{
      listeners.add(listener);return ()=>{listeners.delete(listener);};
    }};
    const call=vi.fn(async()=>({ok:true as const,result:null}));
    const client=createPanelClient({call:call as never,subscribe:()=>()=>{},openThread:()=>{},connection});
    const listener=vi.fn();
    const unsubscribe=client.subscribeConnection(listener);
    expect(listener).toHaveBeenNthCalledWith(1,'unknown');
    state='connected';for(const notify of listeners)notify(state);
    expect(listener).toHaveBeenNthCalledWith(2,'connected');
    state='disconnected';for(const notify of listeners)notify(state);
    expect(listener).toHaveBeenNthCalledWith(3,'disconnected');
    unsubscribe();
    state='connected';for(const notify of listeners)notify(state);
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it('reports unknown when no connection source is injected',()=>{
    const harness=setup({ok:true,result:null});
    harness.client.subscribeConnection(harness.listener);
    expect(harness.listener).toHaveBeenCalledWith('unknown');
  });

  it('preserves stable structured command errors', async () => {
    const details = {currentPlanVersion:7};
    const harness = setup({ok:false,error:{code:'conflict',message:'Plan version conflict',details}});
    await expect(harness.client.command('team.pause',{teamId:'team',requestKey:'pause',expectedPlanVersion:6}))
      .rejects.toMatchObject({name:'PluginError',code:'conflict',details});
  });

  it('uses the scoped CLI grant and revoke RPC methods',async()=>{
    const issued={token:'opaque-token',expiresAt:123,projectId:'project'};
    const call=vi.fn(async(method:'cliGrant'|'cliRevoke')=>method==='cliGrant'
      ?{ok:true as const,result:issued}
      :{ok:true as const,result:{revoked:true}});
    const grants=createCliGrantClient(call as never);
    await expect(grants.grant('project',300_000)).resolves.toEqual(issued);
    await expect(grants.revoke('project','opaque-token')).resolves.toEqual({revoked:true});
    expect(call).toHaveBeenNthCalledWith(1,'cliGrant',{projectId:'project',ttlMs:300_000});
    expect(call).toHaveBeenNthCalledWith(2,'cliRevoke',{projectId:'project',token:'opaque-token'});
  });

  it('converts grant and revoke failures into stable plugin errors',async()=>{
    const call=vi.fn(async()=>({ok:false as const,error:{code:'forbidden',message:'Access denied'}}));
    const grants=createCliGrantClient(call as never);
    await expect(grants.grant('project')).rejects.toMatchObject({name:'PluginError',code:'forbidden'});
    await expect(grants.revoke('project','opaque-token')).rejects.toMatchObject({name:'PluginError',code:'forbidden'});
  });

  it('delegates realtime subscriptions and thread navigation', () => {
    const harness = setup({ok:true,result:null});
    harness.client.subscribe(harness.listener);
    harness.client.openThread('fox-thread');
    expect(harness.subscribe).toHaveBeenCalledWith(harness.listener);
    expect(harness.openThread).toHaveBeenCalledWith('fox-thread');
  });
});
