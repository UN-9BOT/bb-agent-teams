import { describe, expect, it, vi } from 'vitest';
import type { CommandService, Repository } from '../../../src/contracts/ports.js';
import { registerInterfaces, parseCliCommand } from '../../../src/interfaces/registration.js';
import { createCommandService } from '../../../src/interfaces/service.js';
import { createDomainService } from '../../../src/domain/index.js';
import { createCollaborationService } from '../../../src/collaboration/index.js';
import { MAX_RESPONSE_BYTES } from '../../../src/interfaces/validation.js';
import { panelRpcContract } from '../../../src/interfaces/rpc.js';
import { PANEL_PAGE_MAX_BYTES, PANEL_SNAPSHOT_MAX_BYTES } from '../../../src/contracts/model.js';
import type { PanelPageResult, PanelSnapshot, PluginState } from '../../../src/contracts/model.js';
import type { Command } from '../../../src/contracts/commands.js';
import { scenario, team } from '../../fixtures/state.js';
import { nextTaskPage, panelSnapshot, panelVersion } from '../../fixtures/panel-contract.js';

function setup(state:PluginState=scenario(),serviceFactory?:(repository:Repository)=>CommandService) {
  const repository={read:vi.fn(()=>state),transaction:vi.fn(),close:vi.fn()} as unknown as Repository;
  const service=serviceFactory?serviceFactory(repository):{execute:vi.fn(async (command,actor)=>command.type==='team.list'?{items:[team()],nextCursor:null}:command.type==='team.create'?team():{ok:true})} as unknown as CommandService;
  const rows=new Map<string,unknown>();
  const rpc={handlers:undefined as any,contract:undefined as any};
  const cli={registration:undefined as any};
  const tools:any[]=[];
  const agents={configure:undefined as any};
  const bb:any={
    rpc:{register:(contract:any,handlers:any)=>{rpc.contract=contract;rpc.handlers=handlers;}},
    cli:{register:(registration:any)=>{cli.registration=registration;}},
    agents:{registerTool:(tool:any)=>tools.push(tool),configure:(configure:any)=>{agents.configure=configure;}},
    storage:{kv:{get:async(key:string)=>rows.get(key),set:async(key:string,value:unknown)=>{rows.set(key,value);},delete:async(key:string)=>{rows.delete(key);},list:async(prefix='')=>[...rows.keys()].filter(key=>key.startsWith(prefix))}},
    sdk:{
      projects:{get:async({projectId}:any)=>({id:projectId,sources:[{type:'local_path',path:'/project'}]})},
      environments:{list:async({offset}:any)=>offset===0?[{id:'environment',projectId:'project',path:'/project/env',additionalPaths:[]}]:[]},
      threads:{get:async()=>({projectId:'project',environmentId:'environment'})},
    },
    realtime:{publish:vi.fn()},
  };
  registerInterfaces(bb,service,repository);
  return {bb,state,repository,service,rows,rpc,cli,tools,agents};
}
const ctx=(kind:'client'|'plugin'='client')=>({experimental_user:{id:'owner'},experimental_caller:kind==='client'?{kind:'client'}:{kind:'plugin',pluginId:'caller'},experimental_signal:new AbortController().signal});

describe('registered BB interfaces',()=>{
  it('uses the defineRpcContract contract and exposes scoped tool visibility',()=>{
    const h=setup();
    expect(h.rpc.contract).toBe(panelRpcContract);
    expect(Object.keys(h.rpc.contract)).toEqual(['command','cliGrant','cliRevoke']);
    expect(h.rpc.contract.command.input.safeParse({type:'unknown.operation',input:{}}).success).toBe(false);
    expect(h.cli.registration.name).toBe('agent-teams');
    expect(h.tools.map(tool=>tool.name)).toEqual(['bb_agent_teams_captain','bb_agent_teams_worker']);
    expect(h.agents.configure({thread:{id:'captain-thread'},project:{id:'project'}}).tools).toEqual(['bb_agent_teams_captain']);
    expect(h.agents.configure({thread:{id:'fox-thread'},project:{id:'project'}}).tools).toEqual(['bb_agent_teams_worker']);
    expect(h.agents.configure({thread:{id:'unrelated'},project:{id:'project'}}).tools).toEqual([]);
  });

  it('shows worker task reads that pass the command parser',()=>{
    const {tools}=setup();
    const worker=tools.find(tool=>tool.name==='bb_agent_teams_worker');
    const instructions:string=worker.instructions;
    const taskGet=instructions.match(/^task\.get input: (.+)$/m);
    const taskDetail=instructions.match(/^team\.page input: (.+)$/m);

    expect(taskGet?.[1]).toBeDefined();
    expect(taskDetail?.[1]).toBeDefined();
    expect(parseCliCommand('task.get',taskGet![1])).toMatchObject({
      input:{teamId:'TEAM_ID',taskId:'TASK_ID'},
    });
    expect(parseCliCommand('team.page',taskDetail![1])).toMatchObject({
      input:{teamId:'TEAM_ID',taskId:'TASK_ID',resource:'taskDetail',field:'description'},
    });
    expect(instructions).toContain('full result.version from task.get');
  });

  it('scopes the needs_decision verdict hint to formal review tasks',()=>{
    const {tools}=setup();
    const worker=tools.find(tool=>tool.name==='bb_agent_teams_worker');
    expect(worker.instructions).toContain('For a review task, report verdict=needs_decision');
  });

  it('keeps captain tooling available across multiple teams and resolves the target team',async()=>{
    const h=setup();
    h.state.teams.push(team({id:'archived-team',status:'archived'}));
    expect(h.agents.configure({thread:{id:'captain-thread'},project:{id:'project'}}).tools).toEqual(['bb_agent_teams_captain']);
    const result=await h.tools[0].execute({command:'team.get',input:{teamId:'archived-team'}},{threadId:'captain-thread',projectId:'project',signal:new AbortController().signal});
    expect(result.isError).toBe(false);
    expect(h.service.execute).toHaveBeenCalledWith({type:'team.get',input:{teamId:'archived-team'}},expect.objectContaining({kind:'captain',userId:'owner',projectId:'project',threadId:'captain-thread'}));
  });

  it('fails closed when a target team would switch captain owner identity',async()=>{
    const h=setup();
    h.state.teams.push(team({id:'other-owner-team',createdBy:'other-owner'}));
    const result=await h.tools[0].execute({command:'team.get',input:{teamId:'other-owner-team'}},{threadId:'captain-thread',projectId:'project',signal:new AbortController().signal});
    expect(result.isError).toBe(true);
    expect(h.service.execute).not.toHaveBeenCalled();
  });

  it('routes root captain commands using one established owner identity',async()=>{
    const h=setup();
    const context={threadId:'captain-thread',projectId:'project',signal:new AbortController().signal};
    const list=await h.tools[0].execute({command:'team.list',input:{projectId:'project'}},context);
    const create=await h.tools[0].execute({command:'team.create',input:{requestKey:'agent-create',name:'New team',projectId:'project',originThreadId:'captain-thread',environmentId:'environment'}},context);
    expect(list.isError).toBe(false);
    expect(create.isError).toBe(false);
    expect(h.service.execute).toHaveBeenNthCalledWith(1,{type:'team.list',input:{projectId:'project'}},expect.objectContaining({kind:'captain',userId:'owner',threadId:'captain-thread'}));
    expect(h.service.execute).toHaveBeenNthCalledWith(2,{type:'team.create',input:{requestKey:'agent-create',name:'New team',projectId:'project',originThreadId:'captain-thread',environmentId:'environment'}},expect.objectContaining({kind:'captain',userId:'owner',threadId:'captain-thread'}));
  });

  it('does not bootstrap root agent commands without a bound team owner',async()=>{
    const h=setup();
    h.state.teams=[];
    const context={threadId:'captain-thread',projectId:'project',signal:new AbortController().signal};
    expect(h.agents.configure({thread:{id:'captain-thread'},project:{id:'project'}}).tools).toEqual([]);
    const result=await h.tools[0].execute({command:'team.create',input:{requestKey:'unbound-create',name:'Forged',projectId:'project',originThreadId:'captain-thread',environmentId:'environment'}},context);
    expect(result.isError).toBe(true);
    expect(h.service.execute).not.toHaveBeenCalled();
  });

  it('denies missing and foreign-project explicit agent teams',async()=>{
    const h=setup();
    h.state.teams.push(team({id:'foreign-project-team',projectId:'other-project'}));
    const context={threadId:'captain-thread',projectId:'project',signal:new AbortController().signal};
    for(const teamId of ['missing-team','foreign-project-team']){
      const result=await h.tools[0].execute({command:'team.get',input:{teamId}},context);
      expect(result.isError).toBe(true);
    }
    expect(h.service.execute).not.toHaveBeenCalled();
  });

  it('rejects an agent command when the SDK thread is outside its project context',async()=>{
    const h=setup();
    h.bb.sdk.threads.get=async()=>({projectId:'foreign-project',environmentId:'environment'});
    const result=await h.tools[0].execute({command:'team.get',input:{teamId:'team'}},{threadId:'captain-thread',projectId:'project',signal:new AbortController().signal});
    expect(result.isError).toBe(true);
    expect(h.service.execute).not.toHaveBeenCalled();
  });

  it('does not let a worker tool retarget a foreign team or create a team',async()=>{
    const h=setup();
    h.state.teams.push(team({id:'foreign-team',originThreadId:'other-captain-thread'}));
    const context={threadId:'fox-thread',projectId:'project',signal:new AbortController().signal};
    const foreign=await h.tools[1].execute({command:'team.get',input:{teamId:'foreign-team'}},context);
    const create=await h.tools[1].execute({command:'team.create',input:{requestKey:'worker-create',name:'Forged',projectId:'project',originThreadId:'captain-thread',environmentId:'environment'}},context);
    expect(foreign.isError).toBe(true);
    expect(create.isError).toBe(true);
    expect(h.service.execute).not.toHaveBeenCalled();
  });

  it('routes worker task-detail pages but rejects team-wide history pages',async()=>{
    const h=setup();
    const context={threadId:'fox-thread',projectId:'project',signal:new AbortController().signal};
    const taskPage={teamId:'team',version:panelVersion,resource:'taskDetail',taskId:'implementation',field:'description'};
    const allowed=await h.tools[1].execute({command:'team.page',input:taskPage},context);
    expect(allowed.isError).toBe(false);
    expect(h.service.execute).toHaveBeenCalledWith({type:'team.page',input:taskPage},expect.objectContaining({kind:'worker',threadId:'fox-thread'}));
    const fullSnapshot=await h.tools[1].execute({command:'team.get',input:{teamId:'team'}},context);
    const teamWide=await h.tools[1].execute({command:'team.page',input:nextTaskPage},context);
    expect(fullSnapshot.isError).toBe(true);
    expect(teamWide.isError).toBe(true);
    expect(h.service.execute).toHaveBeenCalledTimes(1);
  });

  it('resolves a trusted worker and delegates child ownership to the real domain service',async()=>{
    const state=scenario();
    state.teams.push(team({id:'foreign-team',projectId:'project',createdBy:'owner',originThreadId:'other-captain'}));
    const sourceMember=state.members[0]!;
    state.members.push({...sourceMember,id:'foreign-member',teamId:'foreign-team',threadId:'foreign-thread'});
    const sourceTask=state.tasks[0]!;
    state.tasks.push({...sourceTask,id:'foreign-task',teamId:'foreign-team',memberId:'foreign-member',currentAttemptId:'foreign-attempt',attemptIds:['foreign-attempt']});
    const before=structuredClone(state);
    const h=setup(state,repository=>{
      const services={repository,clock:{now:()=>1},ids:{next:(prefix:string)=>prefix+'-test'}};
      const domain=createDomainService(services);
      const collaboration=createCollaborationService(services);
      const runtime={start:async()=>{},tick:async()=>{},reconcile:async()=>({status:'absent'}),dispose:()=>{}};
      return createCommandService({domain,collaboration,runtime,repository});
    });
    expect(h.agents.configure({thread:{id:'fox-thread'},project:{id:'project'}}).tools).toEqual(['bb_agent_teams_worker']);
    const version={planVersion:state.teams[0]!.planVersion,eventCursor:state.events.filter(event=>event.teamId==='team').reduce((cursor,event)=>Math.max(cursor,event.sequence),0)};
    const result=await h.tools[1].execute({command:'team.page',input:{teamId:'team',version,resource:'taskDetail',taskId:'foreign-task',field:'acceptance',limit:20}},{threadId:'fox-thread',projectId:'project',signal:new AbortController().signal});
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toEqual({ok:false,error:{code:'not_found',message:'task not found'}});
    expect(state).toEqual(before);
    expect(h.repository.transaction).not.toHaveBeenCalled();
    expect(h.bb.realtime.publish).not.toHaveBeenCalled();
  });

  it('roundtrips bounded snapshots and large pages unchanged across public channels',async()=>{
    const makeId=(prefix:string,index:number)=>prefix+'-'+String(index).padStart(3,'0')+'-'+'x'.repeat(232);
    const taskSeed=panelSnapshot.tasks.items[0]!;
    const memberSeed=panelSnapshot.members.items[0]!;
    const edgeSeed=panelSnapshot.dependencyEdges.items[0]!;
    const gateSeed=panelSnapshot.gates.items[0]!;
    const decisionSeed=panelSnapshot.decisions.items[0]!;
    const eventSeed=panelSnapshot.events.items[0]!;
    const taskAt=(index:number)=>({...taskSeed,id:makeId('task',index),name:'N'.repeat(512),memberId:makeId('member',index%10),currentAttemptId:makeId('attempt',index),gateId:makeId('gate',index%10),reviewRoundId:makeId('round',index%10)});
    const tasks=Array.from({length:10},(_,index)=>taskAt(index));
    const members=Array.from({length:10},(_,index)=>({...memberSeed,id:makeId('member',index),name:'M'.repeat(128),role:'R'.repeat(128),threadId:makeId('thread',index),sessionCount:8}));
    const dependencyEdges=Array.from({length:10},(_,index)=>({...edgeSeed,taskId:makeId('task',index),dependencyId:makeId('task',(index+1)%10),index}));
    const gates=Array.from({length:10},(_,index)=>({...gateSeed,id:makeId('gate',index),implementationTaskId:makeId('task',index),reviewerId:makeId('member',index),currentRoundId:makeId('round',index)}));
    const decisions=Array.from({length:10},(_,index)=>({...decisionSeed,id:makeId('decision',index),taskId:makeId('task',index),memberId:makeId('member',index),questionPreview:'Q'.repeat(512),createdAt:index,answeredAt:null}));
    const events=Array.from({length:10},(_,index)=>({...eventSeed,id:makeId('event',index),sequence:45+index,subjectId:makeId('task',index),memberId:makeId('member',index),summaryPreview:'E'.repeat(512),createdAt:index}));
    const snapshot:PanelSnapshot={
      ...panelSnapshot,team:{...panelSnapshot.team,name:'T'.repeat(256)},
      counts:{members:10,tasks:75,dependencyEdges:20,attempts:160,events:140,decisions:10,gates:10,rounds:20,outbox:160,messages:0},
      tasks:{items:tasks,total:75,nextCursor:'snapshot-tasks-next'},
      members:{items:members,total:10,nextCursor:null},
      dependencyEdges:{items:dependencyEdges,total:20,nextCursor:'snapshot-edges-next'},
      gates:{items:gates,total:10,nextCursor:null},
      decisions:{items:decisions,total:10,nextCursor:null},
      events:{items:events,total:140,nextCursor:'snapshot-events-next'},
    };
    const page:PanelPageResult={resource:'tasks',version:panelVersion,items:Array.from({length:50},(_,index)=>taskAt(index)),total:75,nextCursor:'opaque-next-page'};
    const pageInput={teamId:'team',version:panelVersion,resource:'tasks' as const,cursor:'opaque-current-page',limit:50};
    const snapshotBytes=new TextEncoder().encode(JSON.stringify(snapshot)).byteLength;
    const pageBytes=new TextEncoder().encode(JSON.stringify(page)).byteLength;
    expect(snapshot.tasks.items).toHaveLength(10);
    expect(Object.keys(snapshot)).not.toContain('attempts');
    expect(Object.keys(snapshot)).not.toContain('rounds');
    expect(Object.keys(snapshot)).not.toContain('outbox');
    expect(snapshotBytes).toBeLessThan(PANEL_SNAPSHOT_MAX_BYTES);
    expect(page.items).toHaveLength(50);
    expect(pageBytes).toBeLessThan(PANEL_PAGE_MAX_BYTES);

    const h=setup();
    h.service.execute=vi.fn(async(command:Command)=>command.type==='team.get'?snapshot:command.type==='team.page'?page:{ok:true});
    const grant=await h.rpc.handlers.cliGrant({projectId:'project'},ctx());
    const token=(grant as any).result.token as string;
    const snapshotCommand={type:'team.get',input:{teamId:'team'}};
    const pageCommand={type:'team.page',input:pageInput};
    const snapshotRpc=await h.rpc.handlers.command(snapshotCommand,ctx());
    const snapshotCli=await h.cli.registration.run(['run','team.get','--input',JSON.stringify(snapshotCommand.input),'--token',token],{});
    const snapshotTool=await h.tools[0].execute({command:'team.get',input:snapshotCommand.input},{threadId:'captain-thread',projectId:'project',signal:new AbortController().signal});
    const pageRpc=await h.rpc.handlers.command(pageCommand,ctx());
    const pageCli=await h.cli.registration.run(['run','team.page','--input',JSON.stringify(pageInput),'--token',token],{});
    const pageTool=await h.tools[0].execute({command:'team.page',input:pageInput},{threadId:'captain-thread',projectId:'project',signal:new AbortController().signal});
    const expectedSnapshot={ok:true,result:snapshot};
    const expectedPage={ok:true,result:page};
    expect(snapshotRpc).toEqual(expectedSnapshot);
    expect(JSON.parse(snapshotCli.stdout)).toEqual(expectedSnapshot);
    expect(JSON.parse(snapshotTool.content[0].text)).toEqual(expectedSnapshot);
    expect(pageRpc).toEqual(expectedPage);
    expect(JSON.parse(pageCli.stdout)).toEqual(expectedPage);
    expect(JSON.parse(pageTool.content[0].text)).toEqual(expectedPage);
    expect(page.nextCursor).toBe('opaque-next-page');
    expect(h.bb.realtime.publish).not.toHaveBeenCalled();
  });

  it('bounds the complete response envelope consistently across RPC CLI and tools',async()=>{
    const h=setup();
    const payload={value:'x'.repeat(MAX_RESPONSE_BYTES-12)};
    expect(new TextEncoder().encode(JSON.stringify(payload)).byteLength).toBe(MAX_RESPONSE_BYTES);
    expect(new TextEncoder().encode(JSON.stringify({ok:true,result:payload})).byteLength).toBeGreaterThan(MAX_RESPONSE_BYTES);
    h.service.execute=vi.fn(async()=>payload);
    const input={teamId:'team'};
    const rpc=await h.rpc.handlers.command({type:'team.get',input},ctx());
    const grant=await h.rpc.handlers.cliGrant({projectId:'project'},ctx());
    const token=(grant as any).result.token as string;
    const cli=await h.cli.registration.run(['run','team.get','--input',JSON.stringify(input),'--token',token],{});
    const tool=await h.tools[0].execute({command:'team.get',input},{threadId:'captain-thread',projectId:'project',signal:new AbortController().signal});
    expect(rpc).toMatchObject({ok:false,error:{code:'limit'}});
    expect(JSON.parse(cli.stdout)).toMatchObject({ok:false,error:{code:'limit'}});
    expect(JSON.parse(tool.content[0].text)).toMatchObject({ok:false,error:{code:'limit'}});
  });

  it('serializes an undefined command result as JSON null',async()=>{
    const h=setup();
    h.service.execute=vi.fn(async()=>undefined);
    await expect(h.rpc.handlers.command({type:'team.get',input:{teamId:'team'}},ctx())).resolves.toEqual({ok:true,result:null});
  });

  it('rejects command calls from a plugin RPC caller',async()=>{
    const h=setup();
    const response=await h.rpc.handlers.command({type:'team.start',input:{teamId:'team',requestKey:'start',expectedPlanVersion:1}},ctx('plugin'));
    expect(response).toMatchObject({ok:false,error:{code:'forbidden'}});
    expect(h.service.execute).not.toHaveBeenCalled();
  });

  it('issues CLI capabilities only to authenticated client RPCs',async()=>{
    const h=setup();
    const response=await h.rpc.handlers.cliGrant({projectId:'project'},ctx('plugin'));
    expect(response).toMatchObject({ok:false,error:{code:'forbidden'}});
    expect(h.rows.size).toBe(0);
  });

  it('revokes capabilities only for their authenticated grant owner',async()=>{
    const h=setup();
    const issued=await h.rpc.handlers.cliGrant({projectId:'project'},ctx());
    const token=(issued as any).result.token as string;
    const stranger={...ctx(),experimental_user:{id:'stranger'}};
    await expect(h.rpc.handlers.cliRevoke({projectId:'project',token},stranger)).resolves.toMatchObject({ok:false,error:{code:'forbidden'}});
    expect(h.rows.size).toBe(1);
    await expect(h.rpc.handlers.cliRevoke({projectId:'project',token},ctx())).resolves.toEqual({ok:true,result:{revoked:true}});
    expect(h.rows.size).toBe(0);
  });

  it('ignores forged CLI context and denies a command outside the granted project',async()=>{
    const h=setup();
    const issued=await h.rpc.handlers.cliGrant({projectId:'project'},ctx());
    expect(issued.ok).toBe(true);
    const token=(issued as any).result.token as string;
    const args=['run','team.list','--input','{"projectId":"project"}','--token',token,'--json'];
    const allowed=await h.cli.registration.run(args,{projectId:'forged-project',threadId:'forged-thread'});
    expect(JSON.parse(allowed.stdout).ok).toBe(true);
    expect(h.service.execute).toHaveBeenCalledWith({type:'team.list',input:{projectId:'project'}},expect.objectContaining({userId:'owner',projectId:'project',kind:'user'}));
    const denied=await h.cli.registration.run(['run','team.list','--input','{"projectId":"other-project"}','--token',token],{projectId:'project',threadId:'captain-thread'});
    expect(JSON.parse(denied.stdout)).toMatchObject({ok:false,error:{code:'forbidden'}});
  });

  it('dispatches the same paged event command through RPC, CLI, captain, and worker tools',async()=>{
    const h=setup();
    const input={teamId:'team',cursor:1,limit:20};
    const rpc=await h.rpc.handlers.command({type:'events.list',input},ctx());
    const issued=await h.rpc.handlers.cliGrant({projectId:'project'},ctx());
    const token=(issued as any).result.token as string;
    const cli=await h.cli.registration.run(['run','events.list','--input',JSON.stringify(input),'--token',token],{projectId:'forged',threadId:'forged'});
    const captainTool=await h.tools[0].execute({command:'events.list',input},{threadId:'captain-thread',projectId:'project',signal:new AbortController().signal});
    const workerTool=await h.tools[1].execute({command:'events.list',input},{threadId:'fox-thread',projectId:'project',signal:new AbortController().signal});
    expect(rpc.ok).toBe(true);
    expect(JSON.parse(cli.stdout).ok).toBe(true);
    expect(captainTool.isError).toBe(false);
    expect(workerTool.isError).toBe(false);
    expect(h.service.execute).toHaveBeenCalledTimes(4);
    for(const [index,kind] of ['user','user','captain','worker'].entries()){
      expect(h.service.execute).toHaveBeenNthCalledWith(index+1,{type:'events.list',input},expect.objectContaining({kind,projectId:'project'}));
    }
  });

  it('roundtrips Artifact.path through RPC, CLI, and both agent tools',async()=>{
    const h=setup();
    const proof={kind:'sha',value:'0123456789abcdef0123456789abcdef01234567',resource:'/project/env',path:'src/feature.ts'};
    const reportInput={teamId:'team',attemptId:'attempt',result:{outcome:'succeeded',summary:'Proof report',evidence:[],checks:[],artifact:proof}};
    const planInput={teamId:'team',requestKey:'apply-proof',expectedPlanVersion:1,update:[],add:[{
      key:'review',kind:'review',name:'Review',description:'Review pinned source',acceptance:['proof verified'],memberId:'reviewer',priority:0,dependencies:[],writeResource:null,inputArtifacts:[proof],
    }]};
    const rpc=await h.rpc.handlers.command({type:'attempt.report',input:reportInput},ctx());
    const grant=await h.rpc.handlers.cliGrant({projectId:'project'},ctx());
    const token=(grant as any).result.token as string;
    const cli=await h.cli.registration.run(['run','attempt.report','--input',JSON.stringify(reportInput),'--token',token],{projectId:'forged',threadId:'forged'});
    const captainTool=await h.tools[0].execute({command:'plan.apply',input:planInput},{threadId:'captain-thread',projectId:'project',signal:new AbortController().signal});
    const workerTool=await h.tools[1].execute({command:'attempt.report',input:reportInput},{threadId:'fox-thread',projectId:'project',signal:new AbortController().signal});
    expect(rpc.ok).toBe(true);
    expect(JSON.parse(cli.stdout).ok).toBe(true);
    expect(captainTool.isError).toBe(false);
    expect(workerTool.isError).toBe(false);
    expect(h.service.execute).toHaveBeenCalledTimes(4);
    expect(h.service.execute).toHaveBeenNthCalledWith(1,{type:'attempt.report',input:reportInput},expect.objectContaining({kind:'user'}));
    expect(h.service.execute).toHaveBeenNthCalledWith(2,{type:'attempt.report',input:reportInput},expect.objectContaining({kind:'user'}));
    expect(h.service.execute).toHaveBeenNthCalledWith(3,{type:'plan.apply',input:planInput},expect.objectContaining({kind:'captain'}));
    expect(h.service.execute).toHaveBeenNthCalledWith(4,{type:'attempt.report',input:reportInput},expect.objectContaining({kind:'worker',threadId:'fox-thread'}));
  });

  it('rejects traversing artifact paths before RPC, CLI, or worker dispatch',async()=>{
    const h=setup();
    const grant=await h.rpc.handlers.cliGrant({projectId:'project'},ctx());
    const token=(grant as any).result.token as string;
    const input={teamId:'team',attemptId:'attempt',result:{outcome:'succeeded',summary:'Unsafe path',evidence:[],checks:[],artifact:{kind:'sha',value:'0123456789abcdef0123456789abcdef01234567',resource:'/project/env',path:'src/../../private/secret.ts'}}};
    const rpc=await h.rpc.handlers.command({type:'attempt.report',input},ctx());
    const cli=await h.cli.registration.run(['run','attempt.report','--input',JSON.stringify(input),'--token',token],{});
    const worker=await h.tools[1].execute({command:'attempt.report',input},{threadId:'fox-thread',projectId:'project',signal:new AbortController().signal});
    expect(rpc).toMatchObject({ok:false,error:{code:'validation'}});
    expect(JSON.parse(cli.stdout)).toMatchObject({ok:false,error:{code:'validation'}});
    expect(worker.isError).toBe(true);
    expect(h.service.execute).not.toHaveBeenCalled();
    expect(h.bb.realtime.publish).not.toHaveBeenCalled();
  });

  it('passes server-owned retry intent through read-only task output',async()=>{
    const h=setup();
    h.service.execute=vi.fn(async()=>({id:'implementation',nextAttemptOrigin:'manual'}));
    const response=await h.rpc.handlers.command({type:'task.get',input:{teamId:'team',taskId:'implementation'}},ctx());
    expect(response).toMatchObject({ok:true,result:{id:'implementation',nextAttemptOrigin:'manual'}});
  });

  it('checks create-thread scope before dispatch and publishes the committed team cursor',async()=>{
    const h=setup();
    const input={requestKey:'create-team',name:'New team',projectId:'project',originThreadId:'captain-thread',environmentId:'environment'};
    const created=await h.rpc.handlers.command({type:'team.create',input},ctx());
    expect(created).toMatchObject({ok:true,result:{id:'team'}});
    expect(h.bb.realtime.publish).toHaveBeenCalledWith('agent-teams',{teamId:'team',cursor:1});
    expect(h.service.execute).toHaveBeenCalledWith({type:'team.create',input},expect.objectContaining({kind:'user',threadId:'captain-thread'}));

    const deniedHarness=setup();
    deniedHarness.bb.sdk.threads.get=async()=>({projectId:'other-project',environmentId:'environment'});
    const denied=await deniedHarness.rpc.handlers.command({type:'team.create',input},ctx());
    expect(denied).toMatchObject({ok:false,error:{code:'forbidden'}});
    expect(deniedHarness.service.execute).not.toHaveBeenCalled();
  });

  it('preserves team-list cursors and bounds through the CLI JSON boundary',async()=>{
    const h=setup();
    const issued=await h.rpc.handlers.cliGrant({projectId:'project'},ctx());
    const token=(issued as any).result.token as string;
    const input={projectId:'project',cursor:'team-cursor-1',limit:25};
    const result=await h.cli.registration.run(['run','team.list','--input',JSON.stringify(input),'--token',token],{});
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ok:true,result:{items:[{id:'team'}],nextCursor:null}});
    expect(h.service.execute).toHaveBeenCalledWith({type:'team.list',input},expect.objectContaining({kind:'user',projectId:'project'}));
  });

  it('executes CLI team creation using only the captured grant and BB thread',async()=>{
    const h=setup();
    const issued=await h.rpc.handlers.cliGrant({projectId:'project'},ctx());
    const token=(issued as any).result.token as string;
    const input={requestKey:'cli-create',name:'CLI team',projectId:'project',originThreadId:'captain-thread',environmentId:'environment'};
    const result=await h.cli.registration.run(['run','team.create','--input',JSON.stringify(input),'--token',token],{projectId:'forged',threadId:'forged'});
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ok:true,result:{id:'team'}});
    expect(h.service.execute).toHaveBeenCalledWith({type:'team.create',input},expect.objectContaining({kind:'user',threadId:'captain-thread'}));
  });

  it('captures only project environments and roots across pages',async()=>{
    const h=setup();
    const first=Array.from({length:99},(_,index)=>({id:'env-'+index,projectId:'project',path:'/env/'+index,additionalPaths:index===0?[{path:'/extra'}]:[]}));
    first.push({id:'foreign',projectId:'foreign-project',path:'',additionalPaths:[]});
    const second=[{id:'env-final',projectId:'project',path:'/final',additionalPaths:[]}];
    h.bb.sdk.environments.list=vi.fn(async({offset}:any)=>offset===0?first:second);
    const response=await h.rpc.handlers.cliGrant({projectId:'project'},ctx());
    expect(response.ok).toBe(true);
    expect(h.bb.sdk.environments.list.mock.calls.map(([arg]:any)=>arg.offset)).toEqual([0,100]);
    const stored=[...h.rows.values()][0] as {scope:{environmentIds:string[];resourceRoots:string[]}};
    expect(stored.scope.environmentIds).toHaveLength(100);
    expect(stored.scope.environmentIds).not.toContain('foreign');
    expect(stored.scope.resourceRoots).toContain('/extra');
    expect(stored.scope.resourceRoots).toContain('/final');
    expect(stored.scope.resourceRoots).not.toContain('/foreign');
  });

  it('fails closed on unavailable or unbounded project scope',async()=>{
    const mismatch=setup();
    mismatch.bb.sdk.projects.get=async()=>({id:'other-project',sources:[]});
    await expect(mismatch.rpc.handlers.cliGrant({projectId:'project'},ctx())).resolves.toMatchObject({ok:false,error:{code:'forbidden'}});
    expect(mismatch.rows.size).toBe(0);

    const failedPage=setup();
    failedPage.bb.sdk.environments.list=async()=>{throw new Error('unavailable');};
    await expect(failedPage.rpc.handlers.cliGrant({projectId:'project'},ctx())).resolves.toMatchObject({ok:false,error:{code:'forbidden'}});
    expect(failedPage.rows.size).toBe(0);

    const unbounded=setup();
    unbounded.bb.sdk.environments.list=vi.fn(async()=>Array.from({length:100},(_,index)=>({id:'env-'+index,projectId:'project',path:null,additionalPaths:[]})));
    await expect(unbounded.rpc.handlers.cliGrant({projectId:'project'},ctx())).resolves.toMatchObject({ok:false,error:{code:'limit'}});
    expect(unbounded.bb.sdk.environments.list).toHaveBeenCalledTimes(10);
    expect(unbounded.rows.size).toBe(0);
  });

  it('publishes the addressed team after a team mutation',async()=>{
    const h=setup();
    const input={teamId:'team',requestKey:'start',expectedPlanVersion:1};
    await h.rpc.handlers.command({type:'team.start',input},ctx());
    expect(h.bb.realtime.publish).toHaveBeenCalledWith('agent-teams',{teamId:'team',cursor:1});
  });

  it('normalizes known errors and hides untrusted diagnostic details',async()=>{
    const known=setup();
    known.service.execute=async()=>{throw {code:'conflict',message:'Plan version conflict',details:{currentPlanVersion:3}};};
    await expect(known.rpc.handlers.command({type:'team.start',input:{teamId:'team',requestKey:'start',expectedPlanVersion:2}},ctx()))
      .resolves.toEqual({ok:false,error:{code:'conflict',message:'Plan version conflict',details:{currentPlanVersion:3}}});

    const unknown=setup();
    unknown.service.execute=async()=>{throw {code:'secret',message:'internal path /private/project',details:1n};};
    await expect(unknown.rpc.handlers.command({type:'team.start',input:{teamId:'team',requestKey:'start',expectedPlanVersion:2}},ctx()))
      .resolves.toEqual({ok:false,error:{code:'unsupported',message:'Request failed'}});
  });

  it('derives RPC identity from the authenticated user and rejects injected actor fields',async()=>{
    const h=setup();
    const valid=await h.rpc.handlers.command({type:'team.list',input:{projectId:'project'}},ctx());
    expect(valid.ok).toBe(true);
    expect(h.service.execute).toHaveBeenCalledWith({type:'team.list',input:{projectId:'project'}},expect.objectContaining({userId:'owner',projectId:'project',kind:'user'}));
    const forged=await h.rpc.handlers.command({type:'team.list',input:{projectId:'project',userId:'intruder',canManage:true}},ctx());
    expect(forged).toMatchObject({ok:false,error:{code:'validation'}});
    expect(h.service.execute).toHaveBeenCalledOnce();
  });

  it('derives worker identity from the registered thread and rejects actor injection',async()=>{
    const h=setup();
    const worker=h.tools[1];
    const payload={command:'attempt.report',input:{teamId:'team',attemptId:'attempt',result:{outcome:'succeeded',summary:'Done',evidence:[],checks:[]}}};
    expect(worker.parameters.safeParse({...payload,actor:{kind:'captain',canManage:true}}).success).toBe(false);
    const result=await worker.execute(payload,{threadId:'fox-thread',projectId:'project',signal:new AbortController().signal});
    expect(result.isError).toBe(false);
    expect(h.service.execute).toHaveBeenCalledWith({type:'attempt.report',input:payload.input},expect.objectContaining({kind:'worker',threadId:'fox-thread',userId:'owner'}));
  });

  it('renders CLI help without requiring a grant',async()=>{
    const h=setup();
    const help=await h.cli.registration.run(['run','--help'],{});
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain('run');
    expect(help.stdout).toContain('--token-stdin');
    expect(help.stdout).toContain('team.create');
    expect(help.stdout).toContain('task.reconcile');
    expect(help.stdout).toContain('attempt.report');
  });

  it('parses documented JSON command examples without a host',()=>{
    expect(parseCliCommand('team.create',JSON.stringify({requestKey:'create',name:'Fox',projectId:'project',originThreadId:'captain-thread',environmentId:'environment'}))).toMatchObject({type:'team.create'});
    expect(()=>parseCliCommand('team.create','{not-json')).toThrow('CLI input must be valid JSON');
  });
});
