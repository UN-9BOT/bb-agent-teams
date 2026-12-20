import type { PrivateProofRow, PrivateProofTransaction } from '../../../src/contracts/private-proofs.js';
import { PrivateProofBuffer } from '../../../src/storage/private-proofs.js';
import { describe, expect, it } from 'vitest';
import type { Actor, Attempt, Command, CommandInputs, CommandName, Member, PanelPageResult, PanelSnapshot, PanelTextChunk, PluginState, Repository, Task, TaskPanelDetail, Team, TeamEvent } from '../../../src/contracts/index.js';
import { artifact as artifactFixture, attempt as attemptFixture, actor, emptyState, NOW, outbox as outboxFixture, scenario, task as taskFixture, team as teamFixture } from '../../fixtures/state.js';
import { notificationOperationKey, PANEL_CURSOR_MAX_CHARS, PANEL_SNAPSHOT_PAGE_SIZE, PANEL_SNAPSHOT_MAX_BYTES, PANEL_PAGE_MAX_BYTES, PANEL_PAGE_MAX_ITEMS, PANEL_DETAIL_PAGE_MAX_ITEMS, PANEL_TEXT_CHUNK_MAX_BYTES } from '../../../src/contracts/index.js';
import { createDomainService } from '../../../src/domain/index.js';
import { createRuntime } from '../../../src/runtime/index.js';
import { renderAssignment } from '../../../src/runtime/selection.js';
import { activeState, FakeHost, makeServices, runningState } from '../runtime/fakes.js';

class MemoryRepository implements Repository {
  private state:PluginState;
  private proofRows:PrivateProofRow[]=[];
  constructor(initial:PluginState=emptyState()){this.state=structuredClone(initial);}
  read():PluginState{return structuredClone(this.state);}
  readWithProofs(){return {state:this.read(),proofs:new PrivateProofBuffer(this.proofRows).snapshot()};}
  transaction<T>(change:(state:PluginState,proofs:PrivateProofTransaction)=>T):T {
    const proofs=new PrivateProofBuffer(this.proofRows);
    const next=structuredClone(this.state);const result=change(next,proofs);
    if(result!==null&&(typeof result==='object'||typeof result==='function')&&typeof (result as {then?:unknown}).then==='function')throw new Error('transaction must remain synchronous');
    this.state=next;this.proofRows=proofs.rows();return structuredClone(result);
  }
  close():void{}
}
class FixedIds {private value=0;next(prefix:string):string{return prefix+'-'+(++this.value);}}
class FailingOutboxIds extends FixedIds {next(prefix:string):string{if(prefix==='outbox')throw new Error('outbox id allocation failed');return super.next(prefix);}}
function harness(initial:PluginState=emptyState(),ids:FixedIds=new FixedIds()) {
  const repository=new MemoryRepository(initial);const services={repository,clock:{now:()=>NOW},ids};const service=createDomainService(services);
  const execute=<K extends CommandName>(type:K,input:CommandInputs[K],who:Actor=actor):Promise<unknown>=>service.execute({type,input} as Command,who);
  return {repository,execute,services};
}
function panelReadState():PluginState {
  const state=scenario();const team=state.teams[0]!;const implementation=state.tasks.find(item=>item.id==='implementation')!;const attempt=state.attempts[0]!;const outbox=state.outbox[0]!;
  const proof=artifactFixture({value:'proof-sha',path:'src/index.ts'});const finding={id:'finding-1',location:'src/index.ts:1',reason:'Handle the edge case',severity:'medium' as const,expectedCheck:'pnpm test'};
  const result={outcome:'failed' as const,summary:'Detailed result summary',evidence:['proof evidence'],checks:[{command:'pnpm test',status:'passed' as const}],artifact:proof,verdict:'changes_requested' as const,findings:[finding]};
  implementation.status='failed';implementation.inputArtifacts=[proof];implementation.result=result;attempt.status='failed';attempt.finishedAt=NOW;attempt.turnEnded=true;attempt.result=result;attempt.error='attempt error';
  state.members.find(item=>item.id==='fox')!.status='ready';state.members.find(item=>item.id==='fox')!.sessionHistory=[{threadId:'fox-old',role:'implementer',model:'model',replacedAt:NOW-10}];outbox.text='assignment notification text';outbox.error='delivery error';
  const gate={id:'gate-1',teamId:team.id,implementationTaskId:implementation.id,originalMemberId:'fox',reviewerId:'reviewer',status:'waiting' as const,currentRoundId:'round-1',maxRepairRounds:2};
  const round={id:'round-1',teamId:team.id,gateId:gate.id,number:1,implementationTaskId:implementation.id,reviewTaskId:'review-task',repairTaskId:null,artifact:proof,verdict:'changes_requested' as const,findings:[finding],nextRoundId:null};
  state.gates.push(gate);state.rounds.push(round);state.decisions.push({id:'decision-1',teamId:team.id,taskId:implementation.id,memberId:'fox',requestedBy:'owner',question:'Q'.repeat(700),reason:'Need approval',options:['approve','revise'],status:'answered',answer:'approve',answeredBy:'owner',createdAt:NOW,answeredAt:NOW});
  state.messages.push({id:'message-1',teamId:team.id,from:'owner',to:'fox',text:'Please review',createdAt:NOW,outboxId:outbox.id});state.sequence+=1;state.events.push({id:'event-2',sequence:state.sequence,teamId:team.id,subjectId:implementation.id,memberId:'fox',type:'result',summary:'A second event',createdAt:NOW});return state;
}
function createInput(requestKey='create',patch:Partial<CommandInputs['team.create']>={}):CommandInputs['team.create'] {
  return {requestKey,name:'Fox team',projectId:'project',originThreadId:'captain-thread',environmentId:'environment',...patch};
}
async function createTeam(h:ReturnType<typeof harness>,requestKey='create'):Promise<Team>{return await h.execute('team.create',createInput(requestKey)) as Team;}
async function activeTeam(h:ReturnType<typeof harness>,key='create'):Promise<Team>{
  const created=await createTeam(h,key);return await h.execute('team.start',{requestKey:key+'-start',expectedPlanVersion:created.planVersion,teamId:created.id}) as Team;
}
function memberDraft(patch:Partial<CommandInputs['member.add']>={}):CommandInputs['member.add'] {
  return {requestKey:'add',expectedPlanVersion:1,teamId:'team-1',name:'Fox',role:'implementer',instructions:'Deliver a tested revision',provider:'provider',model:'model',reasoning:'medium',environmentId:'environment',permissionMode:'write',...patch};
}
async function addMember(h:ReturnType<typeof harness>,teamId:string,requestKey:string,name:string,permissionMode:'read'|'write'='write'):Promise<Member>{
  const current=h.repository.read().teams.find(item=>item.id===teamId)!;
  const result=await h.execute('member.add',memberDraft({requestKey,expectedPlanVersion:current.planVersion,teamId,name,role:permissionMode==='read'?'reviewer':'implementer',permissionMode})) as {member:Member};return result.member;
}
function draft(key:string,memberId:string|null,patch:Partial<CommandInputs['plan.apply']['add'][number]>={}):CommandInputs['plan.apply']['add'][number] {
  return {key,kind:'implementation',name:key,description:'Implement '+key,acceptance:['Unit tests pass'],memberId,priority:0,dependencies:[],writeResource:memberId===null?null:'/project/fox',inputArtifacts:[],...patch};
}
async function apply(h:ReturnType<typeof harness>,teamId:string,requestKey:string,add:CommandInputs['plan.apply']['add'],update:CommandInputs['plan.apply']['update']=[],reviewChains?:CommandInputs['plan.apply']['reviewChains']):Promise<unknown>{
  const current=h.repository.read().teams.find(item=>item.id===teamId)!;
  return h.execute('plan.apply',{requestKey,expectedPlanVersion:current.planVersion,teamId,add,update,...reviewChains===undefined?{}:{reviewChains}});
}
function seedRunningAttempt(h:ReturnType<typeof harness>,teamId:string,taskId:string,memberId:string):Attempt {
  return h.repository.transaction(state=>{
    const task=state.tasks.find(item=>item.id===taskId)!;const member=state.members.find(item=>item.id===memberId)!;
    task.status='running';task.currentAttemptId='active-attempt';task.attemptIds=['active-attempt'];member.status='busy';
    const current=attemptFixture({id:'active-attempt',teamId,taskId,memberId,status:'running',operationKey:'dispatch:active-attempt',threadId:member.threadId,
      snapshot:{task:structuredClone(task),member:structuredClone(member),text:'queued assignment',planVersion:state.teams.find(item=>item.id===teamId)!.planVersion}});
    state.attempts.push(current);state.locks.push({resource:task.writeResource!,teamId,attemptId:current.id});return current;
  });
}
async function expectCode(promise:Promise<unknown>,code:string):Promise<void>{await expect(promise).rejects.toMatchObject({code});}
async function settleActualLocalNoTurnCancellation() {
  const { services, repository } = makeServices(activeState());
  const domain = createDomainService(services);
  const host = new FakeHost();
  host.threads.set('fox-thread', { id: 'fox-thread', projectId: 'project', environmentId: 'environment', status: 'idle', cursor: 0 });
  const publish = host.publish.bind(host);
  let faults = 0;
  host.publish = (teamId, cursor) => { publish(teamId, cursor); if (repository.read().attempts.some(item => item.status === 'reserved')) { faults += 1; throw new Error('External publish fault after actual local origin commit'); } };
  const runtime = createRuntime(services, host);
  await runtime.tick();
  host.publish = publish;
  const prepared = repository.readWithProofs();
  expect(faults).toBe(1);
  expect(prepared.state.attempts).toHaveLength(1);
  const attempt = prepared.state.attempts[0]!;
  const task = prepared.state.tasks.find(item => item.id === attempt.taskId)!;
  const operation = prepared.state.outbox.find(item => item.kind === 'assignment' && item.attemptId === attempt.id)!;
  const team = prepared.state.teams[0]!;
  expect(task.currentAttemptId).toBe(attempt.id);
  expect(prepared.state.locks).toHaveLength(1);
  expect(JSON.parse(prepared.proofs.latest('assignment-origin', operation.id)!.body)).toMatchObject({ attemptId: attempt.id, operationKey: attempt.operationKey, phase: { kind: 'prepared' } });
  expect(host.deliverInvocations).toBe(0);
  await domain.execute({ type: 'task.cancel', input: { requestKey: 'cancel-real-local-prepared', teamId: team.id, expectedPlanVersion: team.planVersion, taskId: task.id } }, actor);
  await runtime.start();
  const closed = repository.readWithProofs();
  expect(closed.state.attempts[0]?.snapshot).toEqual(attempt.snapshot);
  expect(closed.state.tasks[0]?.currentAttemptId).toBe(attempt.id);
  expect(closed.state.attempts).toHaveLength(1);
  expect(host.cancellations).toHaveLength(0);
  expect(host.deliverInvocations).toBe(0);
  expect(JSON.parse(closed.proofs.latest('assignment-origin', operation.id)!.body)).toMatchObject({ phase: { kind: 'closed-unsent', proof: { source: 'local_pending' } } });
  return { domain, repository, host, runtime, taskId: task.id, teamId: team.id, attemptId: attempt.id, source: 'local_pending' };
}

async function settleNoTurnCancellation(source:'local_pending'|'host_verified_absence') {
  if (source === 'local_pending') return settleActualLocalNoTurnCancellation();
  const state=runningState();const task=state.tasks[0]!;const attempt=state.attempts[0]!;let outbox=state.outbox[0]!;
  task.status='running';attempt.status='sending';attempt.sentAt=null;attempt.requestId=null;attempt.queueId=null;attempt.turnId=null;attempt.turnEnded=false;
  outbox.status='sending';outbox.requestId=null;outbox.queueId=null;outbox.leaseToken=null;
  const {services,repository}=makeServices(state);const domain=createDomainService(services);const team=state.teams[0]!;
  await domain.execute({type:'task.cancel',input:{requestKey:'cancel-no-turn-'+source,teamId:team.id,expectedPlanVersion:team.planVersion,taskId:task.id}} as Command,actor);
  const host=new FakeHost();host.threads.set('fox-thread',{id:'fox-thread',projectId:'project',environmentId:'environment',status:'idle',cursor:0});
  if(source==='host_verified_absence')host.reconciliations.set(outbox.operationKey,{status:'absent',proof:{kind:'never_dispatched',source:'host_verified_absence',outboxId:outbox.id,operationKey:outbox.operationKey}});
  const runtime=createRuntime(services,host);await runtime.start();return {domain,repository,host,runtime,taskId:task.id,teamId:team.id,attemptId:attempt.id,source};
}

 describe('domain command service U01',()=>{
  it('pages the newest journal events first without changing the existing ascending API',async()=>{
    const initial=scenario();const team=initial.teams[0]!;
    initial.events=Array.from({length:25},(_,index)=>({id:'journal-'+(index+1),sequence:index+1,teamId:team.id,subjectId:team.id,memberId:null,type:'journal',summary:'Event '+(index+1),createdAt:NOW+index}));initial.sequence=25;
    const h=harness(initial);
    const snapshot=await h.execute('team.get',{teamId:team.id,eventOrder:'newest'} as never) as PanelSnapshot;
    expect(snapshot.events.items.map(event=>event.sequence)).toEqual([25,24,23,22,21,20,19,18,17,16]);
    const page=await h.execute('team.page',{teamId:team.id,version:snapshot.version,resource:'events',eventOrder:'newest',cursor:snapshot.events.nextCursor,limit:10} as never) as Extract<PanelPageResult,{resource:'events'}>;
    expect(page.items.map(event=>event.sequence)).toEqual([15,14,13,12,11,10,9,8,7,6]);
    const last=await h.execute('team.page',{teamId:team.id,version:snapshot.version,resource:'events',eventOrder:'newest',cursor:page.nextCursor,limit:10} as never) as Extract<PanelPageResult,{resource:'events'}>;
    expect(last.items.map(event=>event.sequence)).toEqual([5,4,3,2,1]);expect(last.nextCursor).toBeNull();
    const legacy=await h.execute('team.get',{teamId:team.id}) as PanelSnapshot;
    expect(legacy.events.items.map(event=>event.sequence)).toEqual([1,2,3,4,5,6,7,8,9,10]);
    await expectCode(h.execute('team.page',{teamId:team.id,version:snapshot.version,resource:'events',cursor:snapshot.events.nextCursor} as never),'conflict');
  });
  it('U01.01 creates a draft bound to the trusted project, thread, and environment',async()=>{
    const h=harness();const created=await createTeam(h) as Team;
    expect(created).toMatchObject({id:'team-1',name:'Fox team',projectId:'project',originThreadId:'captain-thread',createdBy:'owner',environmentId:'environment',status:'draft',planVersion:1});
    expect(((await h.execute('team.list',{projectId:'project'})) as {items:Team[];nextCursor:string|null}).items).toEqual([created]);
    const snapshot=await h.execute('team.get',{teamId:created.id}) as PanelSnapshot;
    expect(snapshot.team).toMatchObject({id:created.id,name:created.name,projectId:created.projectId,originThreadId:created.originThreadId,createdBy:created.createdBy,environmentId:created.environmentId,status:created.status,createdAt:created.createdAt,updatedAt:created.updatedAt,limits:created.limits,notifications:created.notifications});expect(snapshot.team).not.toHaveProperty('planVersion');
    expect(snapshot.version).toEqual({planVersion:created.planVersion,eventCursor:1});expect(snapshot.tasks).toEqual({items:[],total:0,nextCursor:null});expect(snapshot.counts).toMatchObject({members:0,tasks:0,dependencyEdges:0,attempts:0,events:1,decisions:0,gates:0,rounds:0,outbox:0});
    const captain:Actor={...actor,kind:'captain',canManage:false,threadId:'captain-thread'};
    expect(await h.execute('team.get',{teamId:created.id},captain)).toMatchObject({team:{id:created.id,createdBy:actor.userId},version:{planVersion:created.planVersion}});
    await expectCode(h.execute('team.get',{teamId:created.id},{...captain,threadId:'other-thread'}),'not_found');
    await expectCode(h.execute('team.create',createInput('forged-thread',{originThreadId:'other-thread'})),'forbidden');
    await expectCode(h.execute('team.create',createInput('forged-environment',{environmentId:'other-env'})),'forbidden');
    expect(h.repository.read().teams).toHaveLength(1);
  });

  it('U01.01 replays the saved create result before state checks and paginates without duplicates',async()=>{
    const h=harness();const input=createInput('stable-create');const created=await h.execute('team.create',input) as Team;
    await h.execute('team.start',{requestKey:'start-created',teamId:created.id,expectedPlanVersion:1});
    expect(await h.execute('team.create',input)).toEqual(created);
    await expectCode(h.execute('team.create',{...input,name:'different payload'}),'conflict');
    await h.execute('team.create',createInput('second',{name:'Second team'}));await h.execute('team.create',createInput('third',{name:'Third team'}));
    const first=await h.execute('team.list',{projectId:'project',limit:1}) as {items:Team[];nextCursor:string|null};
    const second=await h.execute('team.list',{projectId:'project',limit:1,cursor:first.nextCursor!}) as {items:Team[];nextCursor:string|null};
    const third=await h.execute('team.list',{projectId:'project',limit:1,cursor:second.nextCursor!}) as {items:Team[];nextCursor:string|null};
    expect(new Set([first.items[0].id,second.items[0].id,third.items[0].id]).size).toBe(3);
    expect(third.nextCursor).toBeNull();await expectCode(h.execute('team.list',{projectId:'project',cursor:'not-a-cursor'}),'validation');
  });

  it('U01.01 filters teams by trusted creator before stable cursor pagination',async()=>{
    const h=harness();const first=await createTeam(h,'owned-first');const foreignActor:Actor={...actor,userId:'other-owner'};
    const foreign=await h.execute('team.create',createInput('foreign-owner',{name:'Foreign team'}),foreignActor) as Team;const second=await createTeam(h,'owned-second');const third=await createTeam(h,'owned-third');
    const listed:Team[]=[];let cursor:string|undefined;
    for(let pageNumber=0;pageNumber<4;pageNumber++){const page=await h.execute('team.list',{projectId:'project',limit:1,...cursor===undefined?{}:{cursor}}) as {items:Team[];nextCursor:string|null};listed.push(...page.items);cursor=page.nextCursor??undefined;if(cursor===undefined)break;}
    expect(listed.map(item=>item.id)).toEqual([first.id,second.id,third.id]);expect(new Set(listed.map(item=>item.id)).size).toBe(3);expect(foreign.createdBy).toBe('other-owner');
    const captain:Actor={...actor,kind:'captain',canManage:false,threadId:'captain-thread'};
    expect(((await h.execute('team.list',{projectId:'project',limit:10},captain)) as {items:Team[]}).items.map(item=>item.id)).toEqual([first.id,second.id,third.id]);
    expect(((await h.execute('team.list',{projectId:'project',limit:10},{...captain,threadId:'wrong-thread'})) as {items:Team[]}).items).toEqual([]);
  });

  it('U01.01 denies another creator even when project and captain thread match',async()=>{
    const h=harness();const own=await createTeam(h,'own');const foreignActor:Actor={...actor,userId:'other-owner'};
    const foreign=await h.execute('team.create',createInput('foreign',{name:'Foreign team'}),foreignActor) as Team;
    await expectCode(h.execute('team.get',{teamId:foreign.id}),'not_found');
    const captain:Actor={...actor,kind:'captain',canManage:false,threadId:own.originThreadId};
    await expectCode(h.execute('team.get',{teamId:foreign.id},captain),'not_found');
    await expectCode(h.execute('team.pause',{requestKey:'foreign-pause',teamId:foreign.id,expectedPlanVersion:1}),'not_found');
    await expectCode(h.execute('team.get',{teamId:own.id},{...actor,projectId:'other-project'}),'not_found');
    await expectCode(h.execute('team.list',{projectId:'project'}, {...actor,kind:'worker',threadId:'worker-thread',canManage:false}),'forbidden');
  });

  it('U01.01 treats legacy cursors as filtered positions and scopes new cursors',async()=>{
    const h=harness();const first=await createTeam(h,'cursor-owned-first');const foreignActor:Actor={...actor,userId:'other-owner'};
    await h.execute('team.create',createInput('cursor-foreign',{name:'Foreign team'}),foreignActor);const second=await createTeam(h,'cursor-owned-second');const third=await createTeam(h,'cursor-owned-third');
    const ownerPage=await h.execute('team.list',{projectId:'project',limit:1}) as {items:Team[];nextCursor:string|null};expect(ownerPage.nextCursor).not.toBeNull();
    const legacyCursor=Buffer.from(JSON.stringify({createdAt:first.createdAt,id:first.id})).toString('base64url');
    const legacyPage=await h.execute('team.list',{projectId:'project',limit:10,cursor:legacyCursor}) as {items:Team[];nextCursor:string|null};
    expect(legacyPage.items.map(item=>item.id)).toEqual([second.id,third.id]);expect(legacyPage.items.every(item=>item.createdBy==='owner')).toBe(true);
    await expectCode(h.execute('team.list',{projectId:'project',limit:1,cursor:ownerPage.nextCursor!},foreignActor),'conflict');
    await expectCode(h.execute('team.list',{projectId:'project',archived:true,limit:1,cursor:ownerPage.nextCursor!}),'conflict');
    const captain:Actor={...actor,kind:'captain',canManage:false,threadId:'captain-thread'};const captainPage=await h.execute('team.list',{projectId:'project',limit:1},captain) as {items:Team[];nextCursor:string|null};
    await expectCode(h.execute('team.list',{projectId:'project',limit:1,cursor:captainPage.nextCursor!},{...captain,threadId:'wrong-thread'}),'conflict');
  });

  it('R18 keeps snapshots bounded and pages a 256 KiB runtime assignment without loss',async()=>{
    const h=harness();const team=await activeTeam(h,'large-panel');const instructions='🧪'.repeat(8192);
    const memberInput=memberDraft({requestKey:'long-member',teamId:team.id,expectedPlanVersion:team.planVersion,name:'Fox',instructions});
    expect(Buffer.byteLength(JSON.stringify({type:'member.add',input:memberInput}),'utf8')).toBeLessThan(256*1024);
    const memberResult=await h.execute('member.add',memberInput) as {member:Member;planVersion:number};
    const acceptance=Array.from({length:96},()=> 'a'.repeat(2048));const artifacts=Array.from({length:2},(_,index)=>({kind:'sha' as const,value:'v'.repeat(8192),resource:'/project/fox',path:'src/proof-'+index+'.ts'}));
    const large=draft('large',memberResult.member.id,{kind:'work',name:'Large task',description:'d'.repeat(20000),acceptance,inputArtifacts:artifacts,writeResource:'/project/fox'});
    const small=Array.from({length:18},(_,index)=>draft('small-'+index,memberResult.member.id,{kind:'work',name:'Small '+index,description:'small task'}));
    const planInput:CommandInputs['plan.apply']={requestKey:'large-plan',teamId:team.id,expectedPlanVersion:memberResult.planVersion,add:[large,...small],update:[]};
    expect(Buffer.byteLength(JSON.stringify({type:'plan.apply',input:planInput}),'utf8')).toBeLessThan(256*1024);
    const plan=await h.execute('plan.apply',planInput) as {taskIds:Record<string,string>;planVersion:number};const largeTaskId=plan.taskIds.large;
    const largeTask=h.repository.read().tasks.find(item=>item.id===largeTaskId)!;const rendered=renderAssignment({task:largeTask,member:memberResult.member,attemptId:'large-attempt',operationKey:'attempt:large'});
    const renderedBytes=Buffer.byteLength(rendered,'utf8');expect(renderedBytes).toBeGreaterThan(256*1024);
    const result={outcome:'failed' as const,summary:'r'.repeat(20000),evidence:[],checks:[]};
    const attempt=attemptFixture({id:'large-attempt',teamId:team.id,taskId:largeTaskId,memberId:memberResult.member.id,number:1,status:'failed',snapshot:{task:largeTask,member:memberResult.member,planVersion:plan.planVersion,text:rendered},threadId:'fox-thread',operationKey:'attempt:large',turnEnded:true,finishedAt:NOW,result});
    await h.repository.transaction(state=>{
      const task=state.tasks.find(item=>item.id===largeTaskId)!;task.status='failed';task.currentAttemptId=attempt.id;task.attemptIds.push(attempt.id);task.result=result;task.updatedAt=NOW;
      const member=state.members.find(item=>item.id===memberResult.member.id)!;member.threadId='fox-thread';member.status='ready';state.attempts.push(attempt);state.sequence+=1;
      state.events.push({id:'large-attempt-event',sequence:state.sequence,teamId:team.id,subjectId:task.id,memberId:member.id,type:'attempt.failed',summary:'Long assignment failed',createdAt:NOW});
      state.outbox.push(outboxFixture({id:'large-outbox',teamId:team.id,kind:'assignment',recipientId:member.id,taskId:task.id,attemptId:attempt.id,operationKey:attempt.operationKey,text:rendered,status:'delivered',threadId:attempt.threadId}));
    });
    expect(Buffer.byteLength(JSON.stringify(h.repository.read()),'utf8')).toBeGreaterThan(256*1024);
    const snapshot=await h.execute('team.get',{teamId:team.id}) as PanelSnapshot;
    expect(Buffer.byteLength(JSON.stringify(snapshot),'utf8')).toBeLessThanOrEqual(PANEL_SNAPSHOT_MAX_BYTES);
    expect(snapshot.counts).toMatchObject({members:1,tasks:19,attempts:1,outbox:1});expect(snapshot.tasks.total).toBe(19);expect(snapshot.tasks.items).toHaveLength(PANEL_SNAPSHOT_PAGE_SIZE);expect(snapshot.tasks.nextCursor).not.toBeNull();
    expect(snapshot).not.toHaveProperty('attempts');expect(snapshot).not.toHaveProperty('outbox');expect(snapshot.tasks.items.every(item=>!('description' in item))).toBe(true);
    const expectedTaskIds=Object.values(plan.taskIds);const summaries=[...snapshot.tasks.items];let taskCursor=snapshot.tasks.nextCursor;
    for(let pageNumber=0;taskCursor!==null&&pageNumber<10;pageNumber++){
      const page=await h.execute('team.page',{teamId:team.id,version:snapshot.version,resource:'tasks',cursor:taskCursor,limit:5}) as Extract<PanelPageResult,{resource:'tasks'}>;
      expect(page.total).toBe(expectedTaskIds.length);expect(page.version).toEqual(snapshot.version);expect(Buffer.byteLength(JSON.stringify(page),'utf8')).toBeLessThanOrEqual(PANEL_PAGE_MAX_BYTES);summaries.push(...page.items);taskCursor=page.nextCursor;
    }
    expect(taskCursor).toBeNull();expect(new Set(summaries.map(item=>item.id)).size).toBe(expectedTaskIds.length);expect(summaries.map(item=>item.id).sort()).toEqual(expectedTaskIds.sort());expect(summaries.find(item=>item.id===largeTaskId)).not.toHaveProperty('description');
    const detail=await h.execute('task.get',{teamId:team.id,taskId:largeTaskId}) as TaskPanelDetail;
    expect(detail).toMatchObject({task:{id:largeTaskId,resultOutcome:'failed'},version:snapshot.version,counts:{attempts:1}});expect(detail.task).not.toHaveProperty('description');expect(Buffer.byteLength(JSON.stringify(detail),'utf8')).toBeLessThanOrEqual(PANEL_SNAPSHOT_MAX_BYTES);
    const attemptPage=await h.execute('team.page',{teamId:team.id,version:snapshot.version,resource:'attempts',taskId:largeTaskId,limit:20}) as Extract<PanelPageResult,{resource:'attempts'}>;expect(attemptPage.items.map(item=>item.id)).toEqual([attempt.id]);
    await expectCode(h.execute('team.page',{teamId:team.id,version:snapshot.version,resource:'tasks'}, {...actor,userId:'foreign-owner'}),'not_found');
    await expectCode(h.execute('team.page',{teamId:team.id,version:snapshot.version,resource:'tasks'}, {...actor,projectId:'other-project'}),'not_found');
    const captain:Actor={...actor,kind:'captain',canManage:false,threadId:team.originThreadId};await expectCode(h.execute('team.page',{teamId:team.id,version:snapshot.version,resource:'tasks',cursor:snapshot.tasks.nextCursor!},captain),'conflict');
    const attemptChunks:PanelTextChunk[]=[];let attemptCursor:string|undefined;let firstAttemptCursor:string|null=null;let attemptOffset=0;
    for(let pageNumber=0;pageNumber<10;pageNumber++){
      const page=await h.execute('team.page',{teamId:team.id,version:snapshot.version,resource:'attemptDetail',attemptId:attempt.id,field:'snapshot',...(attemptCursor===undefined?{}:{cursor:attemptCursor})},actor) as Extract<PanelPageResult,{resource:'attemptDetail'}>;
      expect(page.total).toBe(1);const item=page.items[0]!;if(item.field!=='snapshot')throw new Error('expected attempt snapshot chunk');const chunk=item.value.text;
      if(pageNumber===0)firstAttemptCursor=page.nextCursor;expect(chunk.offsetBytes).toBe(attemptOffset);expect(chunk.totalBytes).toBe(renderedBytes);expect(Buffer.byteLength(chunk.text,'utf8')).toBeLessThanOrEqual(PANEL_TEXT_CHUNK_MAX_BYTES);expect(Buffer.byteLength(JSON.stringify(page),'utf8')).toBeLessThanOrEqual(PANEL_PAGE_MAX_BYTES);
      attemptChunks.push(chunk);attemptOffset+=Buffer.byteLength(chunk.text,'utf8');attemptCursor=page.nextCursor??undefined;if(attemptCursor===undefined)break;
    }
    expect(attemptCursor).toBeUndefined();expect(attemptOffset).toBe(renderedBytes);expect(Buffer.concat(attemptChunks.map(chunk=>Buffer.from(chunk.text,'utf8'))).toString('utf8')).toBe(rendered);expect(firstAttemptCursor).not.toBeNull();
    await expectCode(h.execute('team.page',{teamId:team.id,version:snapshot.version,resource:'outboxDetail',outboxId:'large-outbox',field:'text',cursor:firstAttemptCursor!},actor),'conflict');
    const outboxChunks:PanelTextChunk[]=[];let outboxCursor:string|undefined;let outboxOffset=0;
    for(let pageNumber=0;pageNumber<10;pageNumber++){
      const page=await h.execute('team.page',{teamId:team.id,version:snapshot.version,resource:'outboxDetail',outboxId:'large-outbox',field:'text',...(outboxCursor===undefined?{}:{cursor:outboxCursor})},actor) as Extract<PanelPageResult,{resource:'outboxDetail'}>;
      expect(page.total).toBe(1);const item=page.items[0]!;if(item.field!=='text')throw new Error('expected outbox text chunk');outboxChunks.push(item.value);expect(item.value.offsetBytes).toBe(outboxOffset);expect(item.value.totalBytes).toBe(renderedBytes);outboxOffset+=Buffer.byteLength(item.value.text,'utf8');outboxCursor=page.nextCursor??undefined;if(outboxCursor===undefined)break;
    }
    expect(outboxCursor).toBeUndefined();expect(outboxOffset).toBe(renderedBytes);expect(Buffer.concat(outboxChunks.map(chunk=>Buffer.from(chunk.text,'utf8'))).toString('utf8')).toBe(rendered);
    await apply(h,team.id,'plan-after-snapshot',[draft('after-snapshot',memberResult.member.id)]);
    await expect(h.execute('team.page',{teamId:team.id,version:snapshot.version,resource:'tasks',cursor:snapshot.tasks.nextCursor!},actor)).rejects.toMatchObject({code:'conflict',details:{reason:'snapshot_changed'}});
  });

  it('R3 P04 returns bounded lossless chunks across a mixed UTF-8 envelope threshold',async()=>{
    const h=harness();const created=await h.execute('team.create',createInput('p04-team')) as Team;
    const started=await h.execute('team.start',{requestKey:'p04-start',teamId:created.id,expectedPlanVersion:created.planVersion}) as Team;
    const instructions='role'+ '\0'.repeat(14_990);const memberInput=memberDraft({requestKey:'p04-member',teamId:created.id,expectedPlanVersion:started.planVersion,name:'Boundary',instructions});
    expect(Buffer.byteLength(JSON.stringify({type:'member.add',input:memberInput}),'utf8')).toBeLessThan(256*1024);
    const added=await h.execute('member.add',memberInput) as {member:Member;planVersion:number};
    const description='description'+ '\0'.repeat(15_990)+'é€😀'.repeat(1_536)+'\0'.repeat(8_000);
    const planInput:CommandInputs['plan.apply']={requestKey:'p04-plan',teamId:created.id,expectedPlanVersion:added.planVersion,add:[draft('p04-task',added.member.id,{name:'Mixed UTF-8 envelope',description})],update:[]};
    expect(Buffer.byteLength(JSON.stringify({type:'plan.apply',input:planInput}),'utf8')).toBeLessThan(256*1024);
    const applied=await h.execute('plan.apply',planInput) as {taskIds:Record<string,string>;planVersion:number};const task=h.repository.read().tasks.find(item=>item.id===applied.taskIds['p04-task'])!;
    expect(task.description).toBe(description);expect(added.member.instructions).toBe(instructions);
    const host=new FakeHost();const runtime=createRuntime(h.services,host);
    try {
      await runtime.tick();const saved=h.repository.read();const attempt=saved.attempts.find(item=>item.taskId===task.id)!;
      expect(host.deliveries).toHaveLength(1);expect(attempt.status).toBe('delivery_unknown');expect(attempt.turnEnded).toBe(false);
      const rendered=renderAssignment({task:attempt.snapshot.task,member:attempt.snapshot.member,attemptId:attempt.id,operationKey:attempt.operationKey});expect(attempt.snapshot.text).toBe(rendered);
      const renderedBuffer=Buffer.from(rendered,'utf8');const totalBytes=renderedBuffer.length;const multiStart=Buffer.byteLength(rendered.slice(0,rendered.indexOf('é')),'utf8');const multiEnd=multiStart+Buffer.byteLength('é€😀'.repeat(1_536),'utf8');
      expect(multiStart).toBeGreaterThan(30_000);expect(multiStart).toBeLessThan(33_000);expect(totalBytes).toBeLessThan(PANEL_TEXT_CHUNK_MAX_BYTES);
      const snapshot=await h.execute('team.get',{teamId:created.id}) as PanelSnapshot;let cursor:string|undefined;let offset=0;let pageCount=0;let firstPageEnd=0;const chunks:string[]=[];const seenCursors=new Set<string>();
      while(pageCount<10){
        process.stderr.write('P04_PUBLIC_TEAM_PAGE_CALL\n');
        const page=await h.execute('team.page',{teamId:created.id,version:snapshot.version,resource:'attemptDetail',attemptId:attempt.id,field:'snapshot',...(cursor===undefined?{}:{cursor})}) as Extract<PanelPageResult,{resource:'attemptDetail'}>;
        const item=page.items[0]!;if(item.field!=='snapshot')throw new Error('expected public attempt snapshot chunk');const chunk=item.value.text;const chunkBytes=Buffer.byteLength(chunk.text,'utf8');const end=offset+chunkBytes;
        expect(page.total).toBe(1);expect(chunk.offsetBytes).toBe(offset);expect(chunk.totalBytes).toBe(totalBytes);expect(chunkBytes).toBeLessThanOrEqual(PANEL_TEXT_CHUNK_MAX_BYTES);expect(Buffer.byteLength(JSON.stringify(page),'utf8')).toBeLessThanOrEqual(PANEL_PAGE_MAX_BYTES);
        expect(Buffer.from(chunk.text,'utf8').equals(renderedBuffer.subarray(offset,end))).toBe(true);if(offset>0)expect((renderedBuffer[offset]!&0xc0)!==0x80).toBe(true);if(end<totalBytes)expect((renderedBuffer[end]!&0xc0)!==0x80).toBe(true);
        if(pageCount===0)firstPageEnd=end;chunks.push(chunk.text);offset=end;pageCount+=1;
        if(page.nextCursor===null){cursor=undefined;break;}expect(seenCursors.has(page.nextCursor)).toBe(false);seenCursors.add(page.nextCursor);cursor=page.nextCursor;
      }
      expect(cursor).toBeUndefined();expect(pageCount).toBeGreaterThan(1);expect(offset).toBe(totalBytes);expect(chunks.join('')).toBe(rendered);expect(firstPageEnd).toBeGreaterThan(multiStart);expect(firstPageEnd).toBeLessThan(multiEnd);
      const empty=await h.execute('team.page',{teamId:created.id,version:snapshot.version,resource:'attemptDetail',attemptId:attempt.id,field:'resultSummary'}) as Extract<PanelPageResult,{resource:'attemptDetail'}>;
      expect(empty.items).toMatchObject([{field:'resultSummary',value:{text:'',offsetBytes:0,totalBytes:0}}]);expect(empty.nextCursor).toBeNull();
    } finally {runtime.dispose();}
  },60_000);
  it('R18 keeps independently valid NUL assignment text within serialized page budgets',async()=>{
    const h=harness();const team=await activeTeam(h,'nul-page');const instructions='x'+'\0'.repeat(15_000);
    const memberInput=memberDraft({requestKey:'nul-member',teamId:team.id,expectedPlanVersion:team.planVersion,name:'Nul',instructions});
    expect(Buffer.byteLength(JSON.stringify({type:'member.add',input:memberInput}),'utf8')).toBeLessThan(256*1024);
    const memberResult=await h.execute('member.add',memberInput) as {member:Member;planVersion:number};expect(memberResult.member.instructions).toBe(instructions);
    const description='y'+'\0'.repeat(24_000);const planInput:CommandInputs['plan.apply']={requestKey:'nul-plan',teamId:team.id,expectedPlanVersion:memberResult.planVersion,add:[draft('nul-task',memberResult.member.id,{kind:'work',name:'NUL assignment',description,writeResource:'/project/fox'})],update:[]};
    expect(Buffer.byteLength(JSON.stringify({type:'plan.apply',input:planInput}),'utf8')).toBeLessThan(256*1024);
    const plan=await h.execute('plan.apply',planInput) as {taskIds:Record<string,string>;planVersion:number};const task=h.repository.read().tasks.find(item=>item.id===plan.taskIds['nul-task'])!;expect(task.description).toBe(description);
    const rendered=renderAssignment({task,member:memberResult.member,attemptId:'nul-attempt',operationKey:'attempt:nul'});const renderedBytes=Buffer.byteLength(rendered,'utf8');
    expect((rendered.match(/\0/g)??[]).length).toBe(39_000);expect(renderedBytes).toBeLessThan(PANEL_TEXT_CHUNK_MAX_BYTES);
    const result={outcome:'failed' as const,summary:'NUL assignment ended',evidence:[],checks:[]};
    const attempt=attemptFixture({id:'nul-attempt',teamId:team.id,taskId:task.id,memberId:memberResult.member.id,number:1,status:'failed',snapshot:{task,member:memberResult.member,planVersion:plan.planVersion,text:rendered},threadId:'fox-thread',operationKey:'attempt:nul',turnEnded:true,finishedAt:NOW,result});
    await h.repository.transaction(state=>{
      const currentTask=state.tasks.find(item=>item.id===task.id)!;currentTask.status='failed';currentTask.currentAttemptId=attempt.id;currentTask.attemptIds.push(attempt.id);currentTask.result=result;currentTask.updatedAt=NOW;
      const currentMember=state.members.find(item=>item.id===memberResult.member.id)!;currentMember.threadId='fox-thread';currentMember.status='ready';state.attempts.push(attempt);state.sequence+=1;
      state.events.push({id:'nul-attempt-event',sequence:state.sequence,teamId:team.id,subjectId:currentTask.id,memberId:currentMember.id,type:'attempt.failed',summary:'NUL assignment failed',createdAt:NOW});
    });
    const snapshot=await h.execute('team.get',{teamId:team.id}) as PanelSnapshot;let cursor:string|undefined;let offset=0;let pages=0;const chunks:string[]=[];const seenCursors=new Set<string>();
    for(let pageNumber=0;pageNumber<10;pageNumber++){
      const page=await h.execute('team.page',{teamId:team.id,version:snapshot.version,resource:'attemptDetail',attemptId:attempt.id,field:'snapshot',...(cursor===undefined?{}:{cursor})}) as Extract<PanelPageResult,{resource:'attemptDetail'}>;
      const item=page.items[0]!;if(item.field!=='snapshot')throw new Error('expected attempt snapshot text chunk');const chunk=item.value.text;pages+=1;
      expect(Buffer.byteLength(JSON.stringify(page),'utf8')).toBeLessThanOrEqual(PANEL_PAGE_MAX_BYTES);expect(page.total).toBe(1);expect(chunk.offsetBytes).toBe(offset);expect(chunk.totalBytes).toBe(renderedBytes);
      expect(Buffer.byteLength(chunk.text,'utf8')).toBeLessThanOrEqual(PANEL_TEXT_CHUNK_MAX_BYTES);expect(chunk.text.length).toBeGreaterThan(0);chunks.push(chunk.text);offset+=Buffer.byteLength(chunk.text,'utf8');
      if(page.nextCursor===null){cursor=undefined;break;}expect(seenCursors.has(page.nextCursor)).toBe(false);seenCursors.add(page.nextCursor);cursor=page.nextCursor;
    }
    expect(cursor).toBeUndefined();expect(pages).toBeGreaterThan(1);expect(offset).toBe(renderedBytes);expect(chunks.join('')).toBe(rendered);
  });
  it('R18 preserves normal maximum summary page count and cursor progression',async()=>{
    const h=harness();const team=await activeTeam(h,'max-summary-pages');const tasks=Array.from({length:PANEL_PAGE_MAX_ITEMS+2},(_,index)=>draft('max-'+index,null,{kind:'message',name:'Message '+index,description:'Short summary '+index,writeResource:null}));
    await apply(h,team.id,'max-summary-first',tasks.slice(0,PANEL_PAGE_MAX_ITEMS));await apply(h,team.id,'max-summary-last',tasks.slice(PANEL_PAGE_MAX_ITEMS));
    const snapshot=await h.execute('team.get',{teamId:team.id}) as PanelSnapshot;
    const first=await h.execute('team.page',{teamId:team.id,version:snapshot.version,resource:'tasks',limit:PANEL_PAGE_MAX_ITEMS}) as Extract<PanelPageResult,{resource:'tasks'}>;
    expect(first.total).toBe(PANEL_PAGE_MAX_ITEMS+2);expect(first.items).toHaveLength(PANEL_PAGE_MAX_ITEMS);expect(first.nextCursor).not.toBeNull();expect(Buffer.byteLength(JSON.stringify(first),'utf8')).toBeLessThanOrEqual(PANEL_PAGE_MAX_BYTES);
    const second=await h.execute('team.page',{teamId:team.id,version:snapshot.version,resource:'tasks',limit:PANEL_PAGE_MAX_ITEMS,cursor:first.nextCursor!}) as Extract<PanelPageResult,{resource:'tasks'}>;
    expect(second.total).toBe(PANEL_PAGE_MAX_ITEMS+2);expect(second.items).toHaveLength(2);expect(second.nextCursor).toBeNull();expect(Buffer.byteLength(JSON.stringify(second),'utf8')).toBeLessThanOrEqual(PANEL_PAGE_MAX_BYTES);
    const ids=[...first.items,...second.items].map(item=>item.id);expect(new Set(ids).size).toBe(PANEL_PAGE_MAX_ITEMS+2);
  });
  it('R18 limits worker pages to the verified task and its own attempt history',async()=>{
    const h=harness();const team=await activeTeam(h,'worker-pages');const fox=await addMember(h,team.id,'worker-fox','Фокс');const rat=await addMember(h,team.id,'worker-rat','Рат');
    const plan=await apply(h,team.id,'worker-plan',[draft('fox-task',fox.id),draft('rat-task',rat.id,{writeResource:'/project/rat'})]) as {taskIds:Record<string,string>};
    const result={outcome:'failed' as const,summary:'attempt result',evidence:[],checks:[]};const foxTask=h.repository.read().tasks.find(item=>item.id===plan.taskIds['fox-task'])!;const ratTask=h.repository.read().tasks.find(item=>item.id===plan.taskIds['rat-task'])!;
    const priorRat=attemptFixture({id:'rat-prior',teamId:team.id,taskId:foxTask.id,memberId:rat.id,number:1,status:'failed',snapshot:{task:foxTask,member:rat,planVersion:team.planVersion,text:'private prior-assignee text'},threadId:'rat-thread',operationKey:'attempt:rat-prior',turnEnded:true,finishedAt:NOW,result});
    const foxFirst=attemptFixture({id:'fox-first',teamId:team.id,taskId:foxTask.id,memberId:fox.id,number:2,status:'failed',snapshot:{task:foxTask,member:fox,planVersion:team.planVersion,text:'fox first text'},threadId:'fox-thread',operationKey:'attempt:fox-first',turnEnded:true,finishedAt:NOW,result});
    const foxLast=attemptFixture({id:'fox-last',teamId:team.id,taskId:foxTask.id,memberId:fox.id,number:3,status:'failed',snapshot:{task:foxTask,member:fox,planVersion:team.planVersion,text:'fox current text'},threadId:'fox-thread',operationKey:'attempt:fox-last',turnEnded:true,finishedAt:NOW,result});
    const ratAttempt=attemptFixture({id:'rat-task-attempt',teamId:team.id,taskId:ratTask.id,memberId:rat.id,number:1,status:'failed',snapshot:{task:ratTask,member:rat,planVersion:team.planVersion,text:'rat task text'},threadId:'rat-thread',operationKey:'attempt:rat-task',turnEnded:true,finishedAt:NOW,result});
    await h.repository.transaction(state=>{
      const foxState=state.members.find(item=>item.id===fox.id)!;foxState.threadId='fox-thread';foxState.status='ready';const ratState=state.members.find(item=>item.id===rat.id)!;ratState.threadId='rat-thread';ratState.status='ready';
      const currentFoxTask=state.tasks.find(item=>item.id===foxTask.id)!;currentFoxTask.status='failed';currentFoxTask.attemptIds=[priorRat.id,foxFirst.id,foxLast.id];currentFoxTask.currentAttemptId=foxLast.id;currentFoxTask.result=result;
      const currentRatTask=state.tasks.find(item=>item.id===ratTask.id)!;currentRatTask.status='failed';currentRatTask.attemptIds=[ratAttempt.id];currentRatTask.currentAttemptId=ratAttempt.id;currentRatTask.result=result;
      state.attempts.push(priorRat,foxFirst,foxLast,ratAttempt);for(const attempt of [priorRat,foxFirst,foxLast,ratAttempt]){state.sequence+=1;state.events.push({id:'event-'+attempt.id,sequence:state.sequence,teamId:team.id,subjectId:attempt.taskId,memberId:attempt.memberId,type:'attempt.failed',summary:'attempt ended',createdAt:NOW});}
    });
    const worker:Actor={...actor,kind:'worker',userId:'worker-fox',canManage:false,threadId:'fox-thread'};
    const detail=await h.execute('task.get',{teamId:team.id,taskId:foxTask.id},worker) as TaskPanelDetail;expect(detail).toMatchObject({task:{id:foxTask.id,attemptCount:2},counts:{attempts:2}});
    const description=await h.execute('team.page',{teamId:team.id,version:detail.version,resource:'taskDetail',taskId:foxTask.id,field:'description'},worker) as Extract<PanelPageResult,{resource:'taskDetail'}>;
    expect(description.items).toMatchObject([{field:'description',value:{text:foxTask.description,offsetBytes:0,totalBytes:Buffer.byteLength(foxTask.description,'utf8')}}]);
    const first=await h.execute('team.page',{teamId:team.id,version:detail.version,resource:'attempts',taskId:foxTask.id,limit:1},worker) as Extract<PanelPageResult,{resource:'attempts'}>;
    expect(first.total).toBe(2);expect(first.items.map(item=>item.id)).toEqual([foxFirst.id]);expect(first.nextCursor).not.toBeNull();
    const second=await h.execute('team.page',{teamId:team.id,version:detail.version,resource:'attempts',taskId:foxTask.id,limit:1,cursor:first.nextCursor!},worker) as Extract<PanelPageResult,{resource:'attempts'}>;
    expect(second.total).toBe(2);expect(second.items.map(item=>item.id)).toEqual([foxLast.id]);expect(second.nextCursor).toBeNull();
    const ownSnapshot=await h.execute('team.page',{teamId:team.id,version:detail.version,resource:'attemptDetail',attemptId:foxLast.id,field:'snapshot'},worker) as Extract<PanelPageResult,{resource:'attemptDetail'}>;
    expect(ownSnapshot.items).toMatchObject([{field:'snapshot',value:{text:{text:'fox current text',offsetBytes:0,totalBytes:16}}}]);
    await expectCode(h.execute('team.page',{teamId:team.id,version:detail.version,resource:'attemptDetail',attemptId:priorRat.id,field:'snapshot'},worker),'not_found');
    await expectCode(h.execute('team.page',{teamId:team.id,version:detail.version,resource:'taskDetail',taskId:ratTask.id,field:'description'},worker),'not_found');
    await expectCode(h.execute('team.page',{teamId:team.id,version:detail.version,resource:'tasks'},worker),'forbidden');
    await expectCode(h.execute('team.page',{teamId:team.id,version:detail.version,resource:'memberDetail',memberId:fox.id,field:'profile'},worker),'forbidden');
    const captain:Actor={...actor,kind:'captain',canManage:false,threadId:team.originThreadId};await expectCode(h.execute('team.page',{teamId:team.id,version:detail.version,resource:'attempts',taskId:foxTask.id,limit:1,cursor:first.nextCursor!},captain),'conflict');
  });

  it('R18 builds bounded snapshots and all summary resource pages from full team counts',async()=>{
    const initial=scenario();const team=initial.teams[0]!;const implementation=initial.tasks.find(item=>item.id==='implementation')!;const attempt=initial.attempts[0]!;const outbox=initial.outbox[0]!;
    const proof=artifactFixture({value:'proof-sha',path:'src/index.ts'});const finding={id:'finding-1',location:'src/index.ts:1',reason:'Handle the edge case',severity:'medium' as const,expectedCheck:'pnpm test'};
    const result={outcome:'failed' as const,summary:'Detailed result summary',evidence:['proof evidence'],checks:[{command:'pnpm test',status:'passed' as const}],artifact:proof,verdict:'changes_requested' as const,findings:[finding]};
    implementation.status='failed';implementation.inputArtifacts=[proof];implementation.result=result;attempt.status='failed';attempt.finishedAt=NOW;attempt.turnEnded=true;attempt.result=result;attempt.error='attempt error';initial.members[0].sessionHistory=[{threadId:'fox-old',role:'implementer',model:'model',replacedAt:NOW-10}];
    outbox.text='assignment notification text';outbox.error='delivery error';
    const gate={id:'gate-1',teamId:team.id,implementationTaskId:implementation.id,originalMemberId:'fox',reviewerId:'reviewer',status:'waiting' as const,currentRoundId:'round-1',maxRepairRounds:2};
    const round={id:'round-1',teamId:team.id,gateId:gate.id,number:1,implementationTaskId:implementation.id,reviewTaskId:'review-task',repairTaskId:null,artifact:proof,verdict:'changes_requested' as const,findings:[finding],nextRoundId:null};
    initial.gates.push(gate);initial.rounds.push(round);initial.decisions.push({id:'decision-1',teamId:team.id,taskId:implementation.id,memberId:'fox',requestedBy:'owner',question:'Q'.repeat(700),reason:'Need approval',options:['approve','revise'],status:'answered',answer:'approve',answeredBy:'owner',createdAt:NOW,answeredAt:NOW});
    initial.messages.push({id:'message-1',teamId:team.id,from:'owner',to:'fox',text:'Please review',createdAt:NOW,outboxId:outbox.id});initial.sequence+=1;initial.events.push({id:'event-2',sequence:initial.sequence,teamId:team.id,subjectId:implementation.id,memberId:'fox',type:'result',summary:'A second event',createdAt:NOW});
    const h=harness(initial);const snapshot=await h.execute('team.get',{teamId:team.id}) as PanelSnapshot;
    expect(snapshot.counts).toMatchObject({members:3,tasks:2,dependencyEdges:1,attempts:1,events:2,decisions:1,gates:1,rounds:1,outbox:1,messages:1});
    expect(snapshot.tasks.total).toBe(2);expect(snapshot.members.total).toBe(3);expect(snapshot.dependencyEdges.items).toMatchObject([{taskId:'consumer',kind:'task',dependencyId:'implementation',index:0}]);
    expect(snapshot.gates.items).toMatchObject([{id:gate.id,implementationTaskId:implementation.id,currentRoundId:round.id,repairRoundCount:0}]);expect(snapshot.decisions.items).toMatchObject([{id:'decision-1',questionPreview:'Q'.repeat(512),hasDetails:true}]);expect(snapshot.events.total).toBe(2);
    const members=await h.execute('team.page',{teamId:team.id,version:snapshot.version,resource:'members'}) as Extract<PanelPageResult,{resource:'members'}>;
    expect(members.total).toBe(3);
    expect(members.items).toContainEqual(expect.objectContaining({id:'fox',model:'model',reasoning:'medium'}));
    const dependencies=await h.execute('team.page',{teamId:team.id,version:snapshot.version,resource:'dependencies'}) as Extract<PanelPageResult,{resource:'dependencies'}>;expect(dependencies.items).toMatchObject([{taskId:'consumer',dependencyId:'implementation'}]);
    const gates=await h.execute('team.page',{teamId:team.id,version:snapshot.version,resource:'gates'}) as Extract<PanelPageResult,{resource:'gates'}>;expect(gates.items.map(item=>item.id)).toEqual([gate.id]);
    const decisions=await h.execute('team.page',{teamId:team.id,version:snapshot.version,resource:'decisions'}) as Extract<PanelPageResult,{resource:'decisions'}>;expect(decisions.items.map(item=>item.id)).toEqual(['decision-1']);
    const events=await h.execute('team.page',{teamId:team.id,version:snapshot.version,resource:'events'}) as Extract<PanelPageResult,{resource:'events'}>;expect(events.items.map(item=>item.sequence)).toEqual([1,2]);
    const rounds=await h.execute('team.page',{teamId:team.id,version:snapshot.version,resource:'rounds'}) as Extract<PanelPageResult,{resource:'rounds'}>;expect(rounds.items).toMatchObject([{id:round.id,gateId:gate.id,hasArtifact:true,findingsCount:1}]);
    const outboxes=await h.execute('team.page',{teamId:team.id,version:snapshot.version,resource:'outbox'}) as Extract<PanelPageResult,{resource:'outbox'}>;expect(outboxes.items).toMatchObject([{id:outbox.id,kind:'assignment',taskId:null,attemptId:'attempt',hasText:true,hasError:true}]);
    const attempts=await h.execute('team.page',{teamId:team.id,version:snapshot.version,resource:'attempts',taskId:implementation.id}) as Extract<PanelPageResult,{resource:'attempts'}>;expect(attempts.items).toMatchObject([{id:attempt.id,taskId:implementation.id,hasSnapshot:true,hasResult:true,hasError:true}]);
  });

  it('filters delivery pages by task, including legacy attempt-linked records', async () => {
    const initial = scenario();
    const existing = initial.outbox[0]!;
    initial.outbox.push({ ...existing, id: 'unrelated', attemptId: null, taskId: 'consumer' });
    initial.outbox.push({ ...existing, id: 'second', taskId: 'implementation' });
    const h = harness(initial);
    const version = (await h.execute('team.get', { teamId: 'team' }) as PanelSnapshot).version;
    const result = await h.execute('team.page', { teamId: 'team', version, resource: 'outbox', taskId: 'implementation' }) as Extract<PanelPageResult, {resource:'outbox'}>;
    expect(result.items.map(item => item.id)).toEqual([existing.id, 'second']);
    const first = await h.execute('team.page', { teamId: 'team', version, resource: 'outbox', taskId: 'implementation', limit: 1 }) as Extract<PanelPageResult, {resource:'outbox'}>;
    expect(first.nextCursor).not.toBeNull();
    await expectCode(h.execute('team.page', { teamId: 'team', version, resource: 'outbox', taskId: 'consumer', cursor: first.nextCursor! }), 'conflict');
  });

  it('R18 pages task fields with independent cursors and the 20-item detail bound',async()=>{
    const initial=panelReadState();const consumer=initial.tasks.find(item=>item.id==='consumer')!;consumer.acceptance=Array.from({length:25},(_,index)=>'criterion-'+index);const h=harness(initial);const version=(await h.execute('team.get',{teamId:'team'}) as PanelSnapshot).version;
    const first=await h.execute('team.page',{teamId:'team',version,resource:'taskDetail',taskId:'consumer',field:'acceptance'}) as Extract<PanelPageResult,{resource:'taskDetail'}>;
    expect(first.total).toBe(25);expect(first.items).toHaveLength(PANEL_DETAIL_PAGE_MAX_ITEMS);expect(first.items.slice(0,2)).toMatchObject([{field:'acceptance',index:0,value:'criterion-0'},{field:'acceptance',index:1,value:'criterion-1'}]);expect(first.nextCursor).not.toBeNull();
    const second=await h.execute('team.page',{teamId:'team',version,resource:'taskDetail',taskId:'consumer',field:'acceptance',cursor:first.nextCursor!}) as Extract<PanelPageResult,{resource:'taskDetail'}>;
    expect(second.total).toBe(25);expect(second.items).toHaveLength(5);expect(second.items.map(item=>'index' in item?item.index:-1)).toEqual([20,21,22,23,24]);expect(second.nextCursor).toBeNull();
    await expectCode(h.execute('team.page',{teamId:'team',version,resource:'taskDetail',taskId:'consumer',field:'acceptance',limit:PANEL_DETAIL_PAGE_MAX_ITEMS+1}),'validation');
    await expectCode(h.execute('team.page',{teamId:'team',version,resource:'taskDetail',taskId:'consumer',field:'dependencies',cursor:first.nextCursor!}),'conflict');
    const dependencies=await h.execute('team.page',{teamId:'team',version,resource:'taskDetail',taskId:'consumer',field:'dependencies'}) as Extract<PanelPageResult,{resource:'taskDetail'}>;expect(dependencies.items).toMatchObject([{field:'dependencies',index:0,value:{kind:'task',id:'implementation'}}]);
    const waitCode=await h.execute('team.page',{teamId:'team',version,resource:'taskDetail',taskId:'consumer',field:'waitReasonCode'}) as Extract<PanelPageResult,{resource:'taskDetail'}>;expect(waitCode.items).toMatchObject([{field:'waitReasonCode',value:'dependency'}]);
    const waitMessage=await h.execute('team.page',{teamId:'team',version,resource:'taskDetail',taskId:'consumer',field:'waitReasonMessage'}) as Extract<PanelPageResult,{resource:'taskDetail'}>;expect(waitMessage.items).toMatchObject([{field:'waitReasonMessage',value:{text:'Waiting for implementation'}}]);
    const related=await h.execute('team.page',{teamId:'team',version,resource:'taskDetail',taskId:'consumer',field:'waitReasonRelatedIds'}) as Extract<PanelPageResult,{resource:'taskDetail'}>;expect(related.items).toMatchObject([{field:'waitReasonRelatedIds',index:0,value:'implementation'}]);
    const implementation=initial.tasks.find(item=>item.id==='implementation')!;
    const artifactPage=await h.execute('team.page',{teamId:'team',version,resource:'taskDetail',taskId:implementation.id,field:'inputArtifacts'}) as Extract<PanelPageResult,{resource:'taskDetail'}>;expect(artifactPage.items).toMatchObject([{field:'inputArtifacts',index:0,value:{value:'proof-sha',path:'src/index.ts'}}]);
    const resultText=await h.execute('team.page',{teamId:'team',version,resource:'taskDetail',taskId:implementation.id,field:'resultSummary'}) as Extract<PanelPageResult,{resource:'taskDetail'}>;expect(resultText.items).toMatchObject([{field:'resultSummary',value:{text:'Detailed result summary'}}]);
    const evidence=await h.execute('team.page',{teamId:'team',version,resource:'taskDetail',taskId:implementation.id,field:'resultEvidence'}) as Extract<PanelPageResult,{resource:'taskDetail'}>;expect(evidence.items).toMatchObject([{field:'resultEvidence',index:0,value:'proof evidence'}]);
    const checks=await h.execute('team.page',{teamId:'team',version,resource:'taskDetail',taskId:implementation.id,field:'resultChecks'}) as Extract<PanelPageResult,{resource:'taskDetail'}>;expect(checks.items).toMatchObject([{field:'resultChecks',index:0,value:{command:'pnpm test',status:'passed'}}]);
    const findings=await h.execute('team.page',{teamId:'team',version,resource:'taskDetail',taskId:implementation.id,field:'resultFindings'}) as Extract<PanelPageResult,{resource:'taskDetail'}>;expect(findings.items).toMatchObject([{field:'resultFindings',index:0,value:{id:'finding-1',severity:'medium'}}]);
    const artifact=await h.execute('team.page',{teamId:'team',version,resource:'taskDetail',taskId:implementation.id,field:'resultArtifact'}) as Extract<PanelPageResult,{resource:'taskDetail'}>;expect(artifact.items).toMatchObject([{field:'resultArtifact',value:{value:'proof-sha'}}]);
    const writeResource=await h.execute('team.page',{teamId:'team',version,resource:'taskDetail',taskId:implementation.id,field:'writeResource'}) as Extract<PanelPageResult,{resource:'taskDetail'}>;expect(writeResource.items).toMatchObject([{field:'writeResource',value:'/project/fox'}]);
    const noWriteResource=await h.execute('team.page',{teamId:'team',version,resource:'taskDetail',taskId:'consumer',field:'writeResource'}) as Extract<PanelPageResult,{resource:'taskDetail'}>;expect(noWriteResource.items).toMatchObject([{field:'writeResource',value:null}]);
  });

  it('R18 pages member, attempt, decision, event, outbox, and proof details',async()=>{
    const h=harness(panelReadState());const version=(await h.execute('team.get',{teamId:'team'}) as PanelSnapshot).version;
    const profile=await h.execute('team.page',{teamId:'team',version,resource:'memberDetail',memberId:'fox',field:'profile'}) as Extract<PanelPageResult,{resource:'memberDetail'}>;expect(profile.items).toMatchObject([{field:'profile',value:{id:'fox',instructions:'Deliver a tested revision'}}]);expect(profile.items[0]!.value).not.toHaveProperty('sessionHistory');
    const sessions=await h.execute('team.page',{teamId:'team',version,resource:'memberDetail',memberId:'fox',field:'sessionHistory'}) as Extract<PanelPageResult,{resource:'memberDetail'}>;expect(sessions.items).toMatchObject([{field:'sessionHistory',index:0,value:{threadId:'fox-old'}}]);
    const snapshot=await h.execute('team.page',{teamId:'team',version,resource:'attemptDetail',attemptId:'attempt',field:'snapshot'}) as Extract<PanelPageResult,{resource:'attemptDetail'}>;expect(snapshot.items).toMatchObject([{field:'snapshot',value:{task:{id:'implementation'},member:{id:'fox'},text:{text:'[bb-agent-teams:attempt] Implement the change'}}}]);
    const meta=await h.execute('team.page',{teamId:'team',version,resource:'attemptDetail',attemptId:'attempt',field:'resultMeta'}) as Extract<PanelPageResult,{resource:'attemptDetail'}>;expect(meta.items).toMatchObject([{field:'resultMeta',value:{outcome:'failed',verdict:'changes_requested',artifact:{value:'proof-sha'}}}]);
    const attemptSummary=await h.execute('team.page',{teamId:'team',version,resource:'attemptDetail',attemptId:'attempt',field:'resultSummary'}) as Extract<PanelPageResult,{resource:'attemptDetail'}>;expect(attemptSummary.items).toMatchObject([{field:'resultSummary',value:{text:'Detailed result summary'}}]);
    const attemptError=await h.execute('team.page',{teamId:'team',version,resource:'attemptDetail',attemptId:'attempt',field:'error'}) as Extract<PanelPageResult,{resource:'attemptDetail'}>;expect(attemptError.items).toMatchObject([{field:'error',value:{text:'attempt error'}}]);
    const attemptEvidence=await h.execute('team.page',{teamId:'team',version,resource:'attemptDetail',attemptId:'attempt',field:'resultEvidence'}) as Extract<PanelPageResult,{resource:'attemptDetail'}>;expect(attemptEvidence.items).toMatchObject([{field:'resultEvidence',index:0,value:'proof evidence'}]);
    const attemptChecks=await h.execute('team.page',{teamId:'team',version,resource:'attemptDetail',attemptId:'attempt',field:'resultChecks'}) as Extract<PanelPageResult,{resource:'attemptDetail'}>;expect(attemptChecks.items).toMatchObject([{field:'resultChecks',index:0,value:{command:'pnpm test',status:'passed'}}]);
    const attemptFindings=await h.execute('team.page',{teamId:'team',version,resource:'attemptDetail',attemptId:'attempt',field:'resultFindings'}) as Extract<PanelPageResult,{resource:'attemptDetail'}>;expect(attemptFindings.items).toMatchObject([{field:'resultFindings',index:0,value:{id:'finding-1'}}]);
    const decisionQuestion=await h.execute('team.page',{teamId:'team',version,resource:'decisionDetail',decisionId:'decision-1',field:'question'}) as Extract<PanelPageResult,{resource:'decisionDetail'}>;expect(decisionQuestion.items).toMatchObject([{field:'question',value:{totalBytes:700}}]);
    const decisionReason=await h.execute('team.page',{teamId:'team',version,resource:'decisionDetail',decisionId:'decision-1',field:'reason'}) as Extract<PanelPageResult,{resource:'decisionDetail'}>;expect(decisionReason.items).toMatchObject([{field:'reason',value:{text:'Need approval'}}]);
    const decisionAnswer=await h.execute('team.page',{teamId:'team',version,resource:'decisionDetail',decisionId:'decision-1',field:'answer'}) as Extract<PanelPageResult,{resource:'decisionDetail'}>;expect(decisionAnswer.items).toMatchObject([{field:'answer',value:{text:'approve'}}]);
    const options=await h.execute('team.page',{teamId:'team',version,resource:'decisionDetail',decisionId:'decision-1',field:'options'}) as Extract<PanelPageResult,{resource:'decisionDetail'}>;expect(options.items).toMatchObject([{field:'options',index:0,value:'approve'},{field:'options',index:1,value:'revise'}]);
    const event=await h.execute('team.page',{teamId:'team',version,resource:'eventDetail',eventId:'event',field:'summary'}) as Extract<PanelPageResult,{resource:'eventDetail'}>;expect(event.items).toMatchObject([{field:'summary',value:{text:'Result received'}}]);
    const outboxText=await h.execute('team.page',{teamId:'team',version,resource:'outboxDetail',outboxId:'outbox',field:'text'}) as Extract<PanelPageResult,{resource:'outboxDetail'}>;expect(outboxText.items).toMatchObject([{field:'text',value:{text:'assignment notification text'}}]);
    const outboxError=await h.execute('team.page',{teamId:'team',version,resource:'outboxDetail',outboxId:'outbox',field:'error'}) as Extract<PanelPageResult,{resource:'outboxDetail'}>;expect(outboxError.items).toMatchObject([{field:'error',value:{text:'delivery error'}}]);
    const proof=await h.execute('team.page',{teamId:'team',version,resource:'proofDetail',roundId:'round-1',field:'artifact'}) as Extract<PanelPageResult,{resource:'proofDetail'}>;expect(proof.items).toMatchObject([{field:'artifact',value:{value:'proof-sha'}}]);
    const proofFindings=await h.execute('team.page',{teamId:'team',version,resource:'proofDetail',roundId:'round-1',field:'findings'}) as Extract<PanelPageResult,{resource:'proofDetail'}>;expect(proofFindings.items).toMatchObject([{field:'findings',index:0,value:{id:'finding-1'}}]);
    await expectCode(h.execute('team.page',{teamId:'team',version,resource:'tasks',limit:PANEL_PAGE_MAX_ITEMS+1}),'validation');
  });

  it('R18 represents absent task and attempt results as empty or null detail pages',async()=>{
    const h=harness(panelReadState());const version=(await h.execute('team.get',{teamId:'team'}) as PanelSnapshot).version;
    const noWaitCode=await h.execute('team.page',{teamId:'team',version,resource:'taskDetail',taskId:'implementation',field:'waitReasonCode'}) as Extract<PanelPageResult,{resource:'taskDetail'}>;expect(noWaitCode.items).toMatchObject([{field:'waitReasonCode',value:null}]);
    const noWaitMessage=await h.execute('team.page',{teamId:'team',version,resource:'taskDetail',taskId:'implementation',field:'waitReasonMessage'}) as Extract<PanelPageResult,{resource:'taskDetail'}>;expect(noWaitMessage.items).toMatchObject([{field:'waitReasonMessage',value:{text:'',totalBytes:0}}]);
    const noWaitIds=await h.execute('team.page',{teamId:'team',version,resource:'taskDetail',taskId:'implementation',field:'waitReasonRelatedIds'}) as Extract<PanelPageResult,{resource:'taskDetail'}>;expect(noWaitIds).toMatchObject({items:[],total:0,nextCursor:null});
    const noResultSummary=await h.execute('team.page',{teamId:'team',version,resource:'taskDetail',taskId:'consumer',field:'resultSummary'}) as Extract<PanelPageResult,{resource:'taskDetail'}>;expect(noResultSummary.items).toMatchObject([{field:'resultSummary',value:{text:'',totalBytes:0}}]);
    const noResultEvidence=await h.execute('team.page',{teamId:'team',version,resource:'taskDetail',taskId:'consumer',field:'resultEvidence'}) as Extract<PanelPageResult,{resource:'taskDetail'}>;expect(noResultEvidence).toMatchObject({items:[],total:0,nextCursor:null});
    const noResultArtifact=await h.execute('team.page',{teamId:'team',version,resource:'taskDetail',taskId:'consumer',field:'resultArtifact'}) as Extract<PanelPageResult,{resource:'taskDetail'}>;expect(noResultArtifact.items).toMatchObject([{field:'resultArtifact',value:null}]);
    const scenarioHarness=harness(scenario());const scenarioVersion=(await scenarioHarness.execute('team.get',{teamId:'team'}) as PanelSnapshot).version;
    const noAttemptMeta=await scenarioHarness.execute('team.page',{teamId:'team',version:scenarioVersion,resource:'attemptDetail',attemptId:'attempt',field:'resultMeta'}) as Extract<PanelPageResult,{resource:'attemptDetail'}>;expect(noAttemptMeta).toMatchObject({items:[],total:0,nextCursor:null});
    const noAttemptEvidence=await scenarioHarness.execute('team.page',{teamId:'team',version:scenarioVersion,resource:'attemptDetail',attemptId:'attempt',field:'resultEvidence'}) as Extract<PanelPageResult,{resource:'attemptDetail'}>;expect(noAttemptEvidence).toMatchObject({items:[],total:0,nextCursor:null});
    const noAttemptSummary=await scenarioHarness.execute('team.page',{teamId:'team',version:scenarioVersion,resource:'attemptDetail',attemptId:'attempt',field:'resultSummary'}) as Extract<PanelPageResult,{resource:'attemptDetail'}>;expect(noAttemptSummary.items).toMatchObject([{field:'resultSummary',value:{text:'',totalBytes:0}}]);
    const noAttemptError=await scenarioHarness.execute('team.page',{teamId:'team',version:scenarioVersion,resource:'attemptDetail',attemptId:'attempt',field:'error'}) as Extract<PanelPageResult,{resource:'attemptDetail'}>;expect(noAttemptError.items).toMatchObject([{field:'error',value:{text:'',totalBytes:0}}]);
  });

  it('R18 rejects malformed opaque page cursors before reading page positions',async()=>{
    const h=harness(panelReadState());const version=(await h.execute('team.get',{teamId:'team'}) as PanelSnapshot).version;const invalid=['','Zh','e30=',Buffer.from('{').toString('base64url'),Buffer.from('[]').toString('base64url'),Buffer.from(JSON.stringify({cursorVersion:2,kind:'items',lastKey:'key'})).toString('base64url'),'a'.repeat(PANEL_CURSOR_MAX_CHARS+1)];
    for(const cursor of invalid)await expectCode(h.execute('team.page',{teamId:'team',version,resource:'tasks',cursor}),'validation');
  });

  it('R18 rejects UTF-8 continuation and exhausted text chunk offsets',async()=>{
    const initial=panelReadState();const task=initial.tasks.find(item=>item.id==='implementation')!;const longText='界'.repeat(22000);task.description=longText;const h=harness(initial);const version=(await h.execute('team.get',{teamId:'team'}) as PanelSnapshot).version;
    const first=await h.execute('team.page',{teamId:'team',version,resource:'taskDetail',taskId:task.id,field:'description'}) as Extract<PanelPageResult,{resource:'taskDetail'}>;expect(first.nextCursor).not.toBeNull();
    const cursorPayload=JSON.parse(Buffer.from(first.nextCursor!,'base64url').toString('utf8')) as Record<string,unknown>;const totalBytes=Buffer.byteLength(longText,'utf8');
    for(const offsetBytes of [1,totalBytes,totalBytes+1]){const cursor=Buffer.from(JSON.stringify({...cursorPayload,offsetBytes})).toString('base64url');await expectCode(h.execute('team.page',{teamId:'team',version,resource:'taskDetail',taskId:task.id,field:'description',cursor}),'validation');}
  });

  it('R18 refuses malformed UTF-16 instead of silently replacing persisted text',async()=>{
    const initial=panelReadState();initial.tasks.find(item=>item.id==='implementation')!.description=String.fromCharCode(0xd800);const h=harness(initial);const version=(await h.execute('team.get',{teamId:'team'}) as PanelSnapshot).version;
    await expectCode(h.execute('team.page',{teamId:'team',version,resource:'taskDetail',taskId:'implementation',field:'description'}),'validation');
  });

  it('U01.02 follows lifecycle transitions while an empty queue stays active',async()=>{
    const h=harness();const created=await createTeam(h);const started=await h.execute('team.start',{requestKey:'start',teamId:created.id,expectedPlanVersion:1}) as Team;
    expect(started.status).toBe('active');expect((await h.execute('team.get',{teamId:created.id}) as PanelSnapshot).tasks.items).toEqual([]);
    await expectCode(h.execute('team.start',{requestKey:'start-again',teamId:created.id,expectedPlanVersion:1}),'invalid_state');
    expect(h.repository.read().teams[0].status).toBe('active');
    expect((await h.execute('team.pause',{requestKey:'pause',teamId:created.id,expectedPlanVersion:1}) as Team).status).toBe('paused');
    expect((await h.execute('team.resume',{requestKey:'resume',teamId:created.id,expectedPlanVersion:1}) as Team).status).toBe('active');
  });

  it('U01.03 completes atomically with one captain notification and archives resolved history',async()=>{
    const h=harness();const team=await activeTeam(h);const fox=await addMember(h,team.id,'fox','Фокс');
    const plan=await apply(h,team.id,'work-plan',[draft('work',fox.id)] ) as {taskIds:Record<string,string>};
    const completionInput={requestKey:'complete',teamId:team.id,expectedPlanVersion:3};const beforeRejectedCompletion=h.repository.read();
    await expectCode(h.execute('team.complete',{...completionInput,requestKey:'complete-too-early'}),'invalid_state');expect(h.repository.read()).toEqual(beforeRejectedCompletion);
    await h.execute('task.cancel',{requestKey:'cancel-work',teamId:team.id,expectedPlanVersion:3,taskId:plan.taskIds.work});
    const completed=await h.execute('team.complete',completionInput) as Team;expect(completed.status).toBe('completed');
    const pendingCompletion=h.repository.read();const completionEvent=pendingCompletion.events.filter(item=>item.teamId===team.id&&item.type==='team.completed').at(-1)!;
    expect(completionEvent.summary).toBe('Team completed');const notifications=pendingCompletion.outbox.filter(item=>item.teamId===team.id&&item.kind==='notification');expect(notifications).toHaveLength(1);
    expect(notifications[0]).toMatchObject({recipientId:'captain',attemptId:null,taskId:null,eventId:completionEvent.id,operationKey:notificationOperationKey(completionEvent.id),threadId:team.originThreadId,status:'pending'});expect(notifications[0].text).toContain(team.id);
    await h.repository.transaction(state=>{state.outbox.find(item=>item.eventId===completionEvent.id)!.status='delivered';});const savedCompletion=h.repository.read();
    await expect(h.execute('team.complete',completionInput)).resolves.toEqual(completed);expect(h.repository.read()).toEqual(savedCompletion);
    const archived=await h.execute('team.archive',{requestKey:'archive',teamId:team.id,expectedPlanVersion:3}) as Team;
    expect(archived.status).toBe('archived');expect(((await h.execute('team.list',{projectId:'project',archived:true})) as {items:Team[]}).items).toEqual([archived]);
    await expectCode(apply(h,team.id,'late-plan',[draft('late',fox.id)]),'invalid_state');
    expect((await h.execute('team.get',{teamId:team.id}) as PanelSnapshot).tasks.items[0].status).toBe('cancelled');
  });

  it('rolls back team.complete event when captain notification cannot be created',async()=>{
    const h=harness(emptyState(),new FailingOutboxIds());const team=await activeTeam(h);const before=h.repository.read();
    await expect(h.execute('team.complete',{requestKey:'complete',teamId:team.id,expectedPlanVersion:1})).rejects.toThrow('outbox id allocation failed');
    expect(h.repository.read()).toEqual(before);
  });

  it('team.complete reuses an exact notification already stored for its event id',async()=>{
    const h=harness();const team=await activeTeam(h,'dedupe-completion');const existing=outboxFixture({id:'existing-completion',teamId:team.id,kind:'notification',recipientId:'captain',attemptId:null,taskId:null,eventId:'event-4',operationKey:notificationOperationKey('event-4'),threadId:team.originThreadId,status:'delivered'});await h.repository.transaction(state=>state.outbox.push(existing));
    const completed=await h.execute('team.complete',{requestKey:'complete',teamId:team.id,expectedPlanVersion:1}) as Team;const saved=h.repository.read();const event=saved.events.at(-1)!;
    expect(completed.status).toBe('completed');expect(event.id).toBe('event-4');expect(saved.outbox.filter(item=>item.eventId===event.id)).toEqual([existing]);
  });

  it('team.complete rolls back when the existing event notification has a different thread',async()=>{
    const h=harness();const team=await activeTeam(h,'conflicting-completion');const existing=outboxFixture({id:'conflicting-completion',teamId:team.id,kind:'notification',recipientId:'captain',attemptId:null,taskId:null,eventId:'event-4',operationKey:notificationOperationKey('event-4'),threadId:'other-thread'});await h.repository.transaction(state=>state.outbox.push(existing));const before=h.repository.read();
    await expectCode(h.execute('team.complete',{requestKey:'complete',teamId:team.id,expectedPlanVersion:1}),'conflict');expect(h.repository.read()).toEqual(before);
  });

  it('team.complete refuses notification operation-key collisions before appending history',async()=>{
    const h=harness();const team=await activeTeam(h,'key-collision');const existing=outboxFixture({id:'assignment-collision',teamId:team.id,kind:'assignment',recipientId:'fox',attemptId:null,taskId:null,eventId:null,operationKey:notificationOperationKey('event-4')});await h.repository.transaction(state=>state.outbox.push(existing));const before=h.repository.read();
    await expectCode(h.execute('team.complete',{requestKey:'complete',teamId:team.id,expectedPlanVersion:1}),'conflict');expect(h.repository.read()).toEqual(before);
  });

  it('team.complete refuses generated outbox id collisions atomically',async()=>{
    const h=harness();const team=await activeTeam(h,'id-collision');const existing=outboxFixture({id:'outbox-5',teamId:team.id,kind:'assignment',recipientId:'fox',attemptId:null,taskId:null,eventId:null,operationKey:'other-operation'});await h.repository.transaction(state=>state.outbox.push(existing));const before=h.repository.read();
    await expectCode(h.execute('team.complete',{requestKey:'complete',teamId:team.id,expectedPlanVersion:1}),'conflict');expect(h.repository.read()).toEqual(before);
  });

  it('U01.04 adds unique members with validated profiles and independent team namespaces',async()=>{
    const h=harness();const first=await createTeam(h);const fox=await addMember(h,first.id,'fox','Фокс');
    expect(fox).toMatchObject({teamId:first.id,name:'Фокс',role:'implementer',model:'model',environmentId:'environment',permissionMode:'write',threadId:null});
    const updated=await h.execute('member.update',{requestKey:'update-profile',teamId:first.id,expectedPlanVersion:2,memberId:fox.id,patch:{model:'model-v2',instructions:'Updated work instructions'}}) as {member:Member;planVersion:number};
    expect(updated).toMatchObject({planVersion:3,member:{model:'model-v2',instructions:'Updated work instructions'}});
    const beforeInvalid=h.repository.read();await expectCode(h.execute('member.update',{requestKey:'outside-env',teamId:first.id,expectedPlanVersion:3,memberId:fox.id,patch:{environmentId:'other-env'}}),'forbidden');expect(h.repository.read()).toEqual(beforeInvalid);
    await expectCode(addMember(h,first.id,'duplicate','фокс'),'conflict');
    const second=await h.execute('team.create',createInput('other-team',{name:'Other team'})) as Team;
    expect((await addMember(h,second.id,'same-name','Фокс')).teamId).toBe(second.id);
  });

  it('U01.05 preserves session history and leaves an explicitly replaced ready member spawnable',async()=>{
    const h=harness();const team=await activeTeam(h);const fox=await addMember(h,team.id,'fox','Фокс');
    const plan=await apply(h,team.id,'impl',[draft('impl',fox.id)]) as {taskIds:Record<string,string>};
    h.repository.transaction(state=>{state.members.find(item=>item.id===fox.id)!.threadId='fox-thread';});seedRunningAttempt(h,team.id,plan.taskIds.impl,fox.id);
    await expectCode(h.execute('member.update',{requestKey:'unsafe-model',expectedPlanVersion:3,teamId:team.id,memberId:fox.id,patch:{model:'new-model'}}),'invalid_state');
    await expectCode(h.execute('member.replaceSession',{requestKey:'unconfirmed',expectedPlanVersion:3,teamId:team.id,memberId:fox.id,confirmed:false,patch:{model:'new-model'}}),'invalid_state');
    const before=h.repository.read().attempts[0].snapshot.member;
    const saved=h.repository.read();const liveTask=saved.tasks[0];liveTask.status='failed';saved.members[0].status='ready';saved.attempts[0].status='failed';saved.attempts[0].finishedAt=NOW;saved.attempts[0].turnEnded=true;saved.locks=[];h.repository.transaction(state=>Object.assign(state,saved));
    const replacedResult=await h.execute('member.replaceSession',{requestKey:'replace',expectedPlanVersion:3,teamId:team.id,memberId:fox.id,confirmed:true,patch:{model:'new-model',role:'architect'}}) as {member:Member};const replaced=replacedResult.member;
    expect(replaced).toMatchObject({model:'new-model',role:'architect',threadId:null,status:'ready'});
    expect(replaced.sessionHistory).toContainEqual({threadId:'fox-thread',role:'implementer',model:'model',replacedAt:NOW});
    expect(h.repository.read().attempts[0].snapshot.member).toEqual(before);
    const next=await apply(h,team.id,'next-generation',[draft('next-generation',fox.id)]) as {taskIds:Record<string,string>};
    expect(h.repository.read().tasks.find(item=>item.id===next.taskIds['next-generation'])).toMatchObject({memberId:fox.id,status:'pending',waitReason:null});
  });

  it('U01.06 keeps busy owners until release and reassigns or explains pending work',async()=>{
    const h=harness();const team=await activeTeam(h);const fox=await addMember(h,team.id,'fox','Фокс');const diag=await addMember(h,team.id,'diag','Диагност');
    const plan=await apply(h,team.id,'two-work-items',[draft('active',fox.id),draft('waiting',fox.id,{priority:1}),draft('diagnose',diag.id,{kind:'work'})]) as {taskIds:Record<string,string>};
    seedRunningAttempt(h,team.id,plan.taskIds.active,fox.id);
    await expectCode(h.execute('member.retire',{requestKey:'retire-busy',teamId:team.id,expectedPlanVersion:4,memberId:fox.id}),'invalid_state');
    expect(h.repository.read().tasks.find(item=>item.id===plan.taskIds.active)?.memberId).toBe(fox.id);
    await h.repository.transaction(state=>{const task=state.tasks.find(item=>item.id===plan.taskIds.active)!;task.status='succeeded';task.currentAttemptId=null;state.attempts[0].status='succeeded';state.attempts[0].finishedAt=NOW;state.members.find(item=>item.id===fox.id)!.status='ready';state.locks=[];});
    await h.execute('member.retire',{requestKey:'retire-after-release',teamId:team.id,expectedPlanVersion:4,memberId:fox.id,replacementMemberId:diag.id});
    expect(h.repository.read().members.find(item=>item.id===fox.id)?.status).toBe('retired');
    expect(h.repository.read().tasks.find(item=>item.id===plan.taskIds.waiting)?.memberId).toBe(diag.id);
    await h.execute('member.retire',{requestKey:'retire-last-owner',teamId:team.id,expectedPlanVersion:5,memberId:diag.id});
    expect(h.repository.read().tasks.find(item=>item.id===plan.taskIds.waiting)).toMatchObject({memberId:null,status:'blocked',waitReason:{code:'unassigned'}});
  });

  it('U01.06 keeps writing work visible when replacement permission is read-only',async()=>{
    const h=harness();const team=await activeTeam(h);const fox=await addMember(h,team.id,'fox','Фокс');const reviewer=await addMember(h,team.id,'reviewer','Reviewer','read');
    const plan=await apply(h,team.id,'write-work',[draft('write',fox.id)]) as {taskIds:Record<string,string>};
    await h.execute('member.retire',{requestKey:'retire-writer',teamId:team.id,expectedPlanVersion:4,memberId:fox.id,replacementMemberId:reviewer.id});
    expect(h.repository.read().tasks.find(item=>item.id===plan.taskIds.write)).toMatchObject({memberId:null,status:'blocked',waitReason:{code:'unassigned'}});
  });

  it('U01.07 maps temporary task keys and applies one version/event for an atomic DAG',async()=>{
    const h=harness();const team=await activeTeam(h);const fox=await addMember(h,team.id,'fox','Фокс');
    const result=await apply(h,team.id,'dag',[draft('base',fox.id),draft('consumer',fox.id,{dependencies:[{kind:'task',id:'base'}],priority:2}),draft('sibling',fox.id,{dependencies:[{kind:'task',id:'base'}]})]) as {teamId:string;planVersion:number;taskIds:Record<string,string>};
    expect(result).toMatchObject({teamId:team.id,planVersion:3});expect(Object.keys(result.taskIds).sort()).toEqual(['base','consumer','sibling']);
    const saved=h.repository.read();expect(saved.teams[0].planVersion).toBe(3);expect(saved.tasks.find(item=>item.id===result.taskIds.consumer)?.dependencies).toEqual([{kind:'task',id:result.taskIds.base}]);expect(saved.tasks.find(item=>item.id===result.taskIds.sibling)?.dependencies).toEqual([{kind:'task',id:result.taskIds.base}]);
    expect(saved.events.at(-1)?.type).toBe('plan.applied');expect(saved.events.filter(item=>item.type==='plan.applied')).toHaveLength(1);
  });

  it('normalizes temporary task keys before resolving intra-plan links',async()=>{
    const h=harness();const team=await activeTeam(h);const fox=await addMember(h,team.id,'fox','Фокс');
    const plan=await apply(h,team.id,'trimmed-key',[draft(' base ',fox.id),draft('consumer',fox.id,{dependencies:[{kind:'task',id:'base'}]})]) as {taskIds:Record<string,string>};
    expect(Object.keys(plan.taskIds).sort()).toEqual(['base','consumer']);
    expect(h.repository.read().tasks.find(item=>item.id===plan.taskIds.consumer)?.dependencies).toEqual([{kind:'task',id:plan.taskIds.base}]);
  });

  it('resolves dependencies to existing tasks and review gates',async()=>{
    const h=harness();const team=await activeTeam(h);const fox=await addMember(h,team.id,'fox','Фокс');const reviewer=await addMember(h,team.id,'reviewer','Reviewer','read');
    const base=await apply(h,team.id,'base',[draft('base',fox.id)]) as {taskIds:Record<string,string>};
    await apply(h,team.id,'gate',[],[],[{implementationKey:base.taskIds.base,reviewerId:reviewer.id}]);
    const gateId=h.repository.read().gates[0].id;
    const consumerPlan=await apply(h,team.id,'depend-on-both',[draft('consumer',fox.id,{dependencies:[{kind:'task',id:base.taskIds.base},{kind:'gate',id:gateId}]})]) as {taskIds:Record<string,string>};
    const consumer=h.repository.read().tasks.find(item=>item.id===consumerPlan.taskIds.consumer);
    expect(consumer?.dependencies).toEqual([{kind:'task',id:base.taskIds.base},{kind:'gate',id:gateId}]);
  });

  it('rejects malformed and empty plan changes atomically',async()=>{
    const h=harness();const team=await activeTeam(h);const before=h.repository.read();
    const malformed={requestKey:'malformed',expectedPlanVersion:team.planVersion,teamId:team.id,add:null,update:[]} as unknown as CommandInputs['plan.apply'];
    await expectCode(h.execute('plan.apply',malformed),'validation');
    await expectCode(apply(h,team.id,'empty-plan',[]),'validation');
    const malformedReviews={requestKey:'malformed-reviews',expectedPlanVersion:team.planVersion,teamId:team.id,add:[],update:[],reviewChains:{}} as unknown as CommandInputs['plan.apply'];
    await expectCode(h.execute('plan.apply',malformedReviews),'validation');
    expect(h.repository.read()).toEqual(before);
  });

  it('U01.08 rejects cycles, foreign references, and unsafe write paths atomically',async()=>{
    const h=harness();const team=await activeTeam(h);const fox=await addMember(h,team.id,'fox','Фокс');const reviewer=await addMember(h,team.id,'reviewer','Reviewer','read');
    h.repository.transaction(state=>state.tasks.push(taskFixture({id:'foreign-task',teamId:'foreign-team'})));const before=h.repository.read();
    await expectCode(apply(h,team.id,'cycle',[draft('a',fox.id,{dependencies:[{kind:'task',id:'b'}]}),draft('b',fox.id,{dependencies:[{kind:'task',id:'a'}]})]),'cycle');
    await expectCode(apply(h,team.id,'self',[draft('self',fox.id,{dependencies:[{kind:'task',id:'self'}]})]),'cycle');
    await expectCode(apply(h,team.id,'missing',[draft('missing',fox.id,{dependencies:[{kind:'task',id:'absent'}]})]),'validation');
    await expectCode(apply(h,team.id,'foreign',[draft('foreign-ref',fox.id,{dependencies:[{kind:'task',id:'foreign-task'}]})]),'validation');
    await expectCode(apply(h,team.id,'duplicate-dependency',[draft('base',fox.id),draft('duplicate',fox.id,{dependencies:[{kind:'task',id:'base'},{kind:'task',id:'base'}]})]),'validation');
    await expectCode(apply(h,team.id,'path',[draft('outside',fox.id,{writeResource:'/project/../secret'})]),'forbidden');
    await expectCode(apply(h,team.id,'missing-resource',[draft('missing-resource',null)]),'validation');
    await expectCode(apply(h,team.id,'review-writer',[draft('review-writer',fox.id,{kind:'review',writeResource:null})]),'forbidden');
    await expectCode(apply(h,team.id,'read-only-write',[draft('read-only-write',reviewer.id,{kind:'work'})]),'forbidden');
    await expectCode(apply(h,team.id,'bad-artifact',[draft('bad-artifact',fox.id,{inputArtifacts:[{kind:'sha',value:'sha',resource:' '} ]})]),'validation');
    expect(h.repository.read()).toEqual(before);
    const artifact={kind:'sha' as const,value:'expected-sha',resource:'/project/fox'};
    const normalized=await apply(h,team.id,'normalized',[draft('normalized',fox.id,{writeResource:'/project//fox',inputArtifacts:[artifact]})]) as {taskIds:Record<string,string>};
    expect(h.repository.read().tasks.find(item=>item.id===normalized.taskIds.normalized)).toMatchObject({writeResource:'/project/fox',inputArtifacts:[artifact]});
  });

  it('blocks work for missing and unassigned members with visible reasons',async()=>{
    const h=harness();const team=await activeTeam(h);const fox=await addMember(h,team.id,'fox','Фокс');
    await h.repository.transaction(state=>{state.members.find(item=>item.id===fox.id)!.status='missing';});
    const result=await apply(h,team.id,'missing-and-unassigned',[draft('missing-worker',fox.id),draft('unassigned-message',null,{kind:'message'})]) as {taskIds:Record<string,string>};
    expect(h.repository.read().tasks.find(item=>item.id===result.taskIds['missing-worker'])).toMatchObject({status:'blocked',waitReason:{code:'thread_missing'}});
    expect(h.repository.read().tasks.find(item=>item.id===result.taskIds['unassigned-message'])).toMatchObject({status:'blocked',waitReason:{code:'unassigned'}});
    await apply(h,team.id,'assign-missing',[],[{taskId:result.taskIds['unassigned-message'],memberId:fox.id}]);
    expect(h.repository.read().tasks.find(item=>item.id===result.taskIds['unassigned-message'])).toMatchObject({status:'blocked',waitReason:{code:'thread_missing'}});
    h.repository.transaction(state=>{state.members.find(item=>item.id===fox.id)!.status='ready';});
    await apply(h,team.id,'restore-missing',[],[{taskId:result.taskIds['unassigned-message'],memberId:fox.id}]);
    expect(h.repository.read().tasks.find(item=>item.id===result.taskIds['unassigned-message'])).toMatchObject({status:'pending',waitReason:null});
  });

  it('U01.09 allows live edits without changing a reserved assignment snapshot',async()=>{
    const h=harness();const team=await activeTeam(h);const fox=await addMember(h,team.id,'fox','Фокс');
    const first=await apply(h,team.id,'first-task',[draft('fox-work',fox.id)]) as {taskIds:Record<string,string>};
    const original=seedRunningAttempt(h,team.id,first.taskIds['fox-work'],fox.id);
    const diag=await addMember(h,team.id,'diag','Диагност','read');
    const second=await apply(h,team.id,'parallel-diagnostic',[draft('diagnose',diag.id,{kind:'work',writeResource:null}),draft('future',fox.id,{kind:'work'})]) as {taskIds:Record<string,string>};
    expect(h.repository.read().tasks.find(item=>item.id===second.taskIds.future)).toMatchObject({status:'blocked',waitReason:{code:'member_busy'}});
    const beforeEdit=h.repository.read().teams[0].planVersion;
    await apply(h,team.id,'busy-reassign',[],[{taskId:second.taskIds.future,memberId:fox.id}]);
    expect(h.repository.read().tasks.find(item=>item.id===second.taskIds.future)).toMatchObject({status:'blocked',waitReason:{code:'member_busy'}});
    const artifact={kind:'sha' as const,value:'diagnostic-input',resource:'/project/fox'};
    await apply(h,team.id,'edit-pending',[],[{taskId:second.taskIds.future,name:'Diagnose later',description:'Narrowed scope',acceptance:['Do not mutate'],priority:9,memberId:diag.id,writeResource:null,inputArtifacts:[artifact],dependencies:[]}]);
    await apply(h,team.id,'unassign-pending',[],[{taskId:second.taskIds.diagnose,memberId:null}]);
    const saved=h.repository.read();expect(saved.tasks.find(item=>item.id===second.taskIds.future)).toMatchObject({name:'Diagnose later',description:'Narrowed scope',acceptance:['Do not mutate'],priority:9,memberId:diag.id,writeResource:null,inputArtifacts:[artifact],dependencies:[],status:'pending',waitReason:null});
    expect(saved.tasks.find(item=>item.id===second.taskIds.diagnose)).toMatchObject({status:'blocked',memberId:null,waitReason:{code:'unassigned'}});
    expect(saved.tasks.find(item=>item.id===first.taskIds['fox-work'])?.status).toBe('running');expect(saved.attempts[0].snapshot).toEqual(original.snapshot);expect(saved.teams[0].planVersion).toBe(beforeEdit+3);
  });

  it('U01.10 checks idempotency before stale CAS and never edits a reserved snapshot',async()=>{
    const h=harness();const team=await activeTeam(h);const fox=await addMember(h,team.id,'fox','Фокс');
    const input:CommandInputs['plan.apply']={requestKey:'stable-plan',expectedPlanVersion:2,teamId:team.id,add:[draft('first',fox.id)],update:[]};
    const first=await h.execute('plan.apply',input) as {planVersion:number;taskIds:Record<string,string>};
    await apply(h,team.id,'next-plan',[draft('second',fox.id)]);
    expect(await h.execute('plan.apply',input)).toEqual(first);
    await expectCode(h.execute('plan.apply',{...input,add:[draft('changed',fox.id)]}),'conflict');
    await expectCode(h.execute('plan.apply',{requestKey:'stale-new-key',expectedPlanVersion:2,teamId:team.id,add:[draft('stale',fox.id)],update:[]}), 'conflict');
    const current=h.repository.read();const taskId=first.taskIds.first;const task=current.tasks.find(item=>item.id===taskId)!;task.status='running';task.currentAttemptId='attempt-1';task.attemptIds=['attempt-1'];current.attempts.push(attemptFixture({id:'attempt-1',teamId:team.id,taskId,memberId:fox.id,status:'running',operationKey:'dispatch:attempt-1'}));h.repository.transaction(state=>Object.assign(state,current));
    const locked=h.repository.read();
    await expectCode(apply(h,team.id,'edit-reserved',[],[{taskId,name:'changed after reservation'}]),'invalid_state');
    expect(h.repository.read()).toEqual(locked);
  });

  it('keeps review gates independent and protects their immutable input',async()=>{
    const h=harness();const team=await activeTeam(h);const fox=await addMember(h,team.id,'fox','Фокс');const reviewer=await addMember(h,team.id,'reviewer','Reviewer','read');const backup=await addMember(h,team.id,'backup','Backup reviewer','read');
    const result=await apply(h,team.id,'review-chain',[draft('implementation',fox.id)],[],[{implementationKey:'implementation',reviewerId:reviewer.id}]) as {taskIds:Record<string,string>};
    const saved=h.repository.read();const implementation=saved.tasks.find(task=>task.id===result.taskIds.implementation)!;const review=saved.tasks.find(task=>task.kind==='review')!;const gate=saved.gates[0];const round=saved.rounds[0];
    expect(saved.gates).toHaveLength(1);expect(gate).toMatchObject({status:'waiting',implementationTaskId:implementation.id,originalMemberId:fox.id,reviewerId:reviewer.id,currentRoundId:round.id,maxRepairRounds:2});
    expect(round).toMatchObject({number:1,gateId:gate.id,implementationTaskId:implementation.id,reviewTaskId:review.id,artifact:null,verdict:null,findings:[],repairTaskId:null,nextRoundId:null});
    expect(implementation).toMatchObject({gateId:gate.id,reviewRoundId:round.id});expect(review).toMatchObject({kind:'review',memberId:reviewer.id,status:'blocked',gateId:gate.id,reviewRoundId:round.id,inputArtifacts:[],dependencies:[{kind:'task',id:implementation.id}],waitReason:{code:'review_input'}});
    await expectCode(h.execute('member.update',{requestKey:'upgrade-reviewer',teamId:team.id,expectedPlanVersion:5,memberId:reviewer.id,patch:{permissionMode:'write'}}),'invalid_state');
    await expectCode(h.execute('member.replaceSession',{requestKey:'replace-reviewer-mode',teamId:team.id,expectedPlanVersion:5,memberId:reviewer.id,confirmed:true,patch:{permissionMode:'write'}}),'invalid_state');
    await expectCode(h.execute('member.retire',{requestKey:'retire-reviewer',teamId:team.id,expectedPlanVersion:5,memberId:reviewer.id,replacementMemberId:backup.id}),'invalid_state');
    await expectCode(h.execute('member.retire',{requestKey:'retire-author',teamId:team.id,expectedPlanVersion:5,memberId:fox.id,replacementMemberId:backup.id}),'invalid_state');
    await apply(h,team.id,'reassign-reviewer',[],[{taskId:review.id,memberId:backup.id}]);
    expect(h.repository.read().gates[0].reviewerId).toBe(backup.id);expect(h.repository.read().tasks.find(task=>task.id===review.id)?.memberId).toBe(backup.id);
    await expectCode(h.execute('plan.apply',{requestKey:'rewrite-review-input',expectedPlanVersion:6,teamId:team.id,add:[],update:[{taskId:review.id,inputArtifacts:[{kind:'sha',value:'immutable-sha',resource:'/project/fox'}]}]}),'invalid_state');
    await h.execute('member.retire',{requestKey:'retire-old-reviewer',teamId:team.id,expectedPlanVersion:6,memberId:reviewer.id});
    await expectCode(h.execute('member.retire',{requestKey:'retire-author-again',teamId:team.id,expectedPlanVersion:7,memberId:fox.id}),'invalid_state');
  });

  it.each([{taskStatus:'failed' as const,attemptStatus:'failed' as const,summary:'provider error'},{taskStatus:'failed' as const,attemptStatus:'timed_out' as const,summary:'provider timeout'},{taskStatus:'cancelled' as const,attemptStatus:'cancelled' as const,summary:'operator cancellation'}])('allows retry after confirmed $attemptStatus end for $taskStatus tasks',async({taskStatus,attemptStatus,summary})=>{
    const h=harness();const team=await activeTeam(h);const fox=await addMember(h,team.id,'fox','Фокс');const result=await apply(h,team.id,'work',[draft('work',fox.id)]) as {taskIds:Record<string,string>};
    const seeded=seedRunningAttempt(h,team.id,result.taskIds.work,fox.id);
    const reason='  fixed provider\n  preserve this exactly  ';
    const retryInput={requestKey:'retry',teamId:team.id,expectedPlanVersion:3,taskId:result.taskIds.work,reason,nextAttemptOrigin:'automatic',origin:'decision'};
    const beforeRejectedRetry=h.repository.read();
    await expectCode(h.execute('task.retry',retryInput),'invalid_state');
    expect(h.repository.read()).toEqual(beforeRejectedRetry);
    const taskDetail=await h.execute('task.get',{teamId:team.id,taskId:result.taskIds.work}) as TaskPanelDetail;expect(taskDetail).toMatchObject({task:{id:result.taskIds.work,status:'running'},counts:{attempts:1}});
    const activePage=await h.execute('team.page',{teamId:team.id,version:taskDetail.version,resource:'attempts',taskId:result.taskIds.work,limit:10}) as Extract<PanelPageResult,{resource:'attempts'}>;expect(activePage.items.map(item=>item.id)).toEqual([seeded.id]);
    await h.repository.transaction(state=>{
      const task=state.tasks.find(item=>item.id===result.taskIds.work)!;const attempt=state.attempts.find(item=>item.id===seeded.id)!;
      task.status=taskStatus;task.result=taskStatus==='failed'?{outcome:'failed',summary,evidence:[],checks:[]}:null;attempt.status=attemptStatus;attempt.finishedAt=NOW;state.members.find(item=>item.id===fox.id)!.status='ready';
      state.outbox.push(outboxFixture({id:'dispatch-outbox',teamId:team.id,kind:'assignment',recipientId:fox.id,taskId:task.id,attemptId:attempt.id,status:'delivery_unknown',threadId:attempt.threadId}));
    });
    const beforeUnconfirmedEnd=h.repository.read();await expectCode(h.execute('task.retry',retryInput),'invalid_state');expect(h.repository.read()).toEqual(beforeUnconfirmedEnd);
    await h.repository.transaction(state=>{state.attempts[0].turnEnded=true;});
    const beforeHeldLock=h.repository.read();await expectCode(h.execute('task.retry',retryInput),'invalid_state');expect(h.repository.read()).toEqual(beforeHeldLock);
    await h.repository.transaction(state=>{state.locks=[];});
    const beforeUnknownDelivery=h.repository.read();await expectCode(h.execute('task.retry',retryInput),'invalid_state');expect(h.repository.read()).toEqual(beforeUnknownDelivery);
    await h.repository.transaction(state=>{state.outbox[0].status='delivered';});
    const retryResult=await h.execute('task.retry',retryInput) as {task:Task;planVersion:number};
    expect(retryResult.task).toMatchObject({status:'pending',currentAttemptId:null,attemptIds:['active-attempt'],result:null});
    expect((retryResult.task as Task & {nextAttemptOrigin?:string}).nextAttemptOrigin).toBe('manual');
    expect((h.repository.read().tasks[0] as Task & {nextAttemptOrigin?:string}).nextAttemptOrigin).toBe('manual');
    expect(h.repository.read().events.at(-1)).toMatchObject({type:'task.retry_requested',summary:'Task retry requested: '+reason});
    const eventCount=h.repository.read().events.length;
    await h.repository.transaction(state=>{delete state.tasks[0].nextAttemptOrigin;});
    const consumedIntent=h.repository.read();await expect(h.execute('task.retry',retryInput)).resolves.toEqual(retryResult);
    expect(h.repository.read()).toEqual(consumedIntent);expect(h.repository.read().events).toHaveLength(eventCount);expect(h.repository.read().attempts).toHaveLength(1);
  });

  it.each(['local_pending','host_verified_absence'] as const)('R2 accepts runtime proof-backed no-turn retry: %s',async source=>{
    const context=await settleNoTurnCancellation(source);
    try {
      const before=context.repository.read();const attempt=before.attempts.find(item=>item.id===context.attemptId)!;const outbox=before.outbox.find(item=>item.attemptId===attempt.id)!;
      expect(before.tasks.find(item=>item.id===context.taskId)).toMatchObject({status:'cancelled',currentAttemptId:attempt.id,attemptIds:[attempt.id]});
      expect(attempt).toMatchObject({status:'cancelled',turnEnded:false,turnId:null,result:null,noTurnSettlement:{kind:'never_dispatched',source,outboxId:outbox.id,operationKey:outbox.operationKey}});
      expect(outbox).toMatchObject({kind:'assignment',status:'cancelled',leaseToken:null});expect(before.locks.filter(lock=>lock.attemptId===attempt.id)).toHaveLength(0);expect(before.members[0].status).toBe('ready');
      expect(before.events.some(event=>event.type==='attempt.ended')).toBe(false);expect(context.host.deliveries).toHaveLength(0);expect(context.host.deliverInvocations).toBe(0);
      const team=before.teams.find(item=>item.id===context.teamId)!;const reason='retry after verified no-turn cancellation';
      const result=await context.domain.execute({type:'task.retry',input:{requestKey:'retry-no-turn-'+source,teamId:team.id,expectedPlanVersion:team.planVersion,taskId:context.taskId,reason}} as Command,actor) as {task:Task;planVersion:number};
      expect(result.task).toMatchObject({id:context.taskId,status:'pending',currentAttemptId:null,attemptIds:[attempt.id],nextAttemptOrigin:'manual'});
      const after=context.repository.read();expect(after.attempts).toEqual(before.attempts);expect(after.outbox).toEqual(before.outbox);expect(after.attempts).toHaveLength(1);expect(after.outbox).toHaveLength(1);
      expect(after.events.at(-1)).toMatchObject({type:'task.retry_requested',summary:'Task retry requested: '+reason});expect(after.events.some(event=>event.type==='attempt.ended')).toBe(false);
      const detail=await context.domain.execute({type:'task.get',input:{teamId:team.id,taskId:context.taskId}} as Command,actor) as TaskPanelDetail;
      const page=await context.domain.execute({type:'team.page',input:{teamId:team.id,version:detail.version,resource:'attempts',taskId:context.taskId,limit:10}} as Command,actor) as Extract<PanelPageResult,{resource:'attempts'}>;
      expect(page.items).toMatchObject([{id:attempt.id,status:'cancelled',turnEnded:false}]);expect(context.host.deliveries).toHaveLength(0);
    } finally {context.runtime.dispose();}
  });
  it.each(['missing_proof','wrong_outbox_id','wrong_operation_key','wrong_attempt_link','held_lease','live_turn','unconfirmed_outbox'] as const)('R2 rejects retry when no-turn release evidence is %s',async condition=>{
    const context=await settleNoTurnCancellation('host_verified_absence');
    try {
      await context.repository.transaction(state=>{
        const attempt=state.attempts.find(item=>item.id===context.attemptId)!;const outbox=state.outbox.find(item=>item.attemptId===attempt.id)!;const proof=attempt.noTurnSettlement;
        if(condition==='missing_proof'){delete attempt.noTurnSettlement;return;}if(proof===undefined)throw new Error('runtime did not persist no-turn proof');
        if(condition==='wrong_outbox_id')attempt.noTurnSettlement={...proof,outboxId:'another-outbox'};
        else if(condition==='wrong_operation_key')attempt.noTurnSettlement={...proof,operationKey:'another-operation'};
        else if(condition==='wrong_attempt_link')outbox.attemptId='another-attempt';
        else if(condition==='held_lease')outbox.leaseToken='unreleased-lease';
        else if(condition==='live_turn')attempt.turnId='live-turn';
        else if(condition==='unconfirmed_outbox')outbox.status='delivery_unknown';
      });
      const before=context.repository.read();const team=before.teams.find(item=>item.id===context.teamId)!;
      await expectCode(context.domain.execute({type:'task.retry',input:{requestKey:'reject-no-turn-'+condition,teamId:team.id,expectedPlanVersion:team.planVersion,taskId:context.taskId,reason:'unsafe retry'}} as Command,actor),'invalid_state');
      expect(context.repository.read()).toEqual(before);expect(context.host.deliveries).toHaveLength(0);
    } finally {context.runtime.dispose();}
  });
  it('leaves no retry intent or side effect after forbidden and stale-CAS retry attempts',async()=>{
    const h=harness();const team=await activeTeam(h);const fox=await addMember(h,team.id,'fox','Фокс');const result=await apply(h,team.id,'retry-denied',[draft('work',fox.id)]) as {taskIds:Record<string,string>};
    await h.repository.transaction(state=>{const task=state.tasks.find(item=>item.id===result.taskIds.work)!;task.status='failed';task.result={outcome:'failed',summary:'provider error',evidence:[],checks:[]};});
    const before=h.repository.read();const retryInput={requestKey:'forbidden-retry',teamId:team.id,expectedPlanVersion:3,taskId:result.taskIds.work,reason:'explicit rerun'};
    const forbiddenActor:Actor={...actor,canManage:false};await expectCode(h.execute('task.retry',retryInput,forbiddenActor),'forbidden');expect(h.repository.read()).toEqual(before);
    await expectCode(h.execute('task.retry',{...retryInput,requestKey:'stale-retry',expectedPlanVersion:2}),'conflict');expect(h.repository.read()).toEqual(before);
  });

  it('clears manual retry intent when the pending task is cancelled',async()=>{
    const h=harness();const team=await activeTeam(h);const fox=await addMember(h,team.id,'fox','Фокс');const result=await apply(h,team.id,'retry-cancel',[draft('work',fox.id)]) as {taskIds:Record<string,string>};
    await h.repository.transaction(state=>{const task=state.tasks.find(item=>item.id===result.taskIds.work)!;task.status='failed';task.result={outcome:'failed',summary:'provider error',evidence:[],checks:[]};});
    const retryInput={requestKey:'manual-retry-before-cancel',teamId:team.id,expectedPlanVersion:3,taskId:result.taskIds.work,reason:'explicit rerun'};
    await h.execute('task.retry',retryInput);
    const cancelled=await h.execute('task.cancel',{requestKey:'cancel-retried-task',teamId:team.id,expectedPlanVersion:3,taskId:result.taskIds.work}) as {task:Task;planVersion:number};
    expect(cancelled.task.status).toBe('cancelled');expect(cancelled.task).not.toHaveProperty('nextAttemptOrigin');
    expect(h.repository.read().tasks.find(item=>item.id===result.taskIds.work)).not.toHaveProperty('nextAttemptOrigin');
    const cancelledState=h.repository.read();await expect(h.execute('task.retry',retryInput)).resolves.toMatchObject({task:{status:'pending',nextAttemptOrigin:'manual'}});
    expect(h.repository.read()).toEqual(cancelledState);
  });

  it('rejects retry when the current attempt pointer diverges from durable history',async()=>{
    const h=harness();const team=await activeTeam(h,'retry-pointer');const member=await addMember(h,team.id,'retry-pointer-member','Фокс');const plan=await apply(h,team.id,'retry-pointer-plan',[draft('work',member.id)]) as {taskIds:Record<string,string>};
    const attempt=attemptFixture({id:'recorded-attempt',teamId:team.id,taskId:plan.taskIds.work,memberId:member.id,number:1,status:'failed',threadId:'fox-thread',operationKey:'attempt:recorded',turnEnded:true,finishedAt:NOW});
    await h.repository.transaction(state=>{const task=state.tasks.find(item=>item.id===plan.taskIds.work)!;task.status='failed';task.attemptIds=[attempt.id];task.currentAttemptId='missing-attempt';task.result={outcome:'failed',summary:'provider error',evidence:[],checks:[]};state.attempts.push(attempt);});
    const before=h.repository.read();await expectCode(h.execute('task.retry',{requestKey:'retry-mismatch',teamId:team.id,expectedPlanVersion:3,taskId:plan.taskIds.work,reason:'explicit rerun'}),'invalid_state');expect(h.repository.read()).toEqual(before);
  });

  it('abandons a gated task atomically while retaining its active lease',async()=>{
    const h=harness();const team=await activeTeam(h);const fox=await addMember(h,team.id,'fox','Фокс');const reviewer=await addMember(h,team.id,'reviewer','Reviewer','read');
    const result=await apply(h,team.id,'gated-work',[draft('implementation',fox.id)],[],[{implementationKey:'implementation',reviewerId:reviewer.id}]) as {taskIds:Record<string,string>};
    const gateId=h.repository.read().gates[0].id;const taskId=result.taskIds.implementation;seedRunningAttempt(h,team.id,taskId,fox.id);
    const before=h.repository.read().tasks.find(item=>item.id===taskId)!.dependencies;
    await h.execute('task.cancel',{requestKey:'cancel-gated',teamId:team.id,expectedPlanVersion:4,taskId});
    const saved=h.repository.read();expect(saved.gates.find(item=>item.id===gateId)?.status).toBe('abandoned');
    expect(saved.tasks.find(item=>item.id===taskId)).toMatchObject({status:'cancelled',currentAttemptId:'active-attempt',dependencies:before,waitReason:{code:'stopped'}});
    expect(saved.attempts[0].status).toBe('running');expect(saved.members[0].status).toBe('busy');expect(saved.locks).toEqual([{resource:'/project/fox',teamId:team.id,attemptId:'active-attempt'}]);
  });

  it('marks active cancellation without freeing attempt, member, or write lock',async()=>{
    const h=harness();const team=await activeTeam(h);const fox=await addMember(h,team.id,'fox','Фокс');const result=await apply(h,team.id,'work',[draft('work',fox.id)]) as {taskIds:Record<string,string>};
    seedRunningAttempt(h,team.id,result.taskIds.work,fox.id);
    const cancelResult=await h.execute('task.cancel',{requestKey:'cancel-active',teamId:team.id,expectedPlanVersion:3,taskId:result.taskIds.work}) as {task:Task;planVersion:number};const cancelled=cancelResult.task;
    const saved=h.repository.read();expect(cancelled).toMatchObject({status:'cancelled',currentAttemptId:'active-attempt',waitReason:{code:'stopped'}});
    expect(saved.attempts[0].status).toBe('running');expect(saved.members[0].status).toBe('busy');expect(saved.locks).toEqual([{resource:'/project/fox',teamId:team.id,attemptId:'active-attempt'}]);
  });

  it('paginates events by cursor and applies task/member filters',async()=>{
    const h=harness();const team=await activeTeam(h);const fox=await addMember(h,team.id,'fox','Фокс');const one=await apply(h,team.id,'one',[draft('one',fox.id)]) as {taskIds:Record<string,string>};await apply(h,team.id,'two',[draft('two',fox.id)]);
    const first=await h.execute('events.list',{teamId:team.id,limit:2}) as {items:{sequence:number;type:string}[];nextCursor:number|null};
    expect(first.items.map(item=>item.sequence)).toEqual([1,2]);expect(first.nextCursor).toBe(2);
    const second=await h.execute('events.list',{teamId:team.id,cursor:first.nextCursor!,limit:2}) as {items:{sequence:number;type:string}[];nextCursor:number|null};
    expect(second.items.map(item=>item.sequence)).toEqual([3,4]);expect(second.nextCursor).toBe(4);
    const third=await h.execute('events.list',{teamId:team.id,cursor:second.nextCursor!,limit:2}) as {items:{sequence:number}[];nextCursor:number|null};expect(third.items.map(item=>item.sequence)).toEqual([5]);expect(third.nextCursor).toBeNull();
    await h.execute('task.cancel',{requestKey:'cancel-one',teamId:team.id,expectedPlanVersion:4,taskId:one.taskIds.one});
    expect(((await h.execute('events.list',{teamId:team.id,taskId:one.taskIds.one})) as {items:{type:string}[]}).items.map(item=>item.type)).toEqual(['task.cancel_requested']);
    expect(((await h.execute('events.list',{teamId:team.id,memberId:fox.id})) as {items:TeamEvent[]}).items.some(item=>item.type==='task.cancel_requested')).toBe(true);
  });

  it('team.stop clears retry intent on pending and terminal tasks atomically',async()=>{
    const h=harness();const team=await activeTeam(h);const fox=await addMember(h,team.id,'fox','Фокс');const plan=await apply(h,team.id,'stop-retry-intents',[draft('pending-retry',fox.id),draft('failed-retry',fox.id)]) as {taskIds:Record<string,string>};
    await h.repository.transaction(state=>{const pending=state.tasks.find(item=>item.id===plan.taskIds['pending-retry'])!;pending.nextAttemptOrigin='manual';const failed=state.tasks.find(item=>item.id===plan.taskIds['failed-retry'])!;failed.status='failed';failed.result={outcome:'failed',summary:'provider error',evidence:[],checks:[]};failed.nextAttemptOrigin='automatic';});
    const stopped=await h.execute('team.stop',{requestKey:'stop-retry-intents',teamId:team.id,expectedPlanVersion:3}) as Team;
    const saved=h.repository.read();const pending=saved.tasks.find(item=>item.id===plan.taskIds['pending-retry'])!;const failed=saved.tasks.find(item=>item.id===plan.taskIds['failed-retry'])!;
    expect(stopped.status).toBe('stopped');expect(pending.status).toBe('cancelled');expect(pending).not.toHaveProperty('nextAttemptOrigin');
    expect(failed.status).toBe('failed');expect(failed).not.toHaveProperty('nextAttemptOrigin');
  });

  it('stops only after active attempts are confirmed terminal',async()=>{
    const h=harness();const team=await activeTeam(h);const fox=await addMember(h,team.id,'fox','Фокс');const result=await apply(h,team.id,'work',[draft('work',fox.id)]) as {taskIds:Record<string,string>};
    seedRunningAttempt(h,team.id,result.taskIds.work,fox.id);
    const stopping=await h.execute('team.stop',{requestKey:'stop',teamId:team.id,expectedPlanVersion:3}) as Team;
    expect(stopping.status).toBe('stopping');expect(h.repository.read().locks).toHaveLength(1);expect(h.repository.read().attempts[0].status).toBe('running');
    await h.repository.transaction(state=>{state.attempts[0].status='cancelled';state.attempts[0].finishedAt=NOW;state.tasks[0].currentAttemptId=null;state.members[0].status='ready';state.locks=[];});
    const stopped=await h.execute('team.stop',{requestKey:'confirm-stop',teamId:team.id,expectedPlanVersion:3}) as Team;
    expect(stopped.status).toBe('stopped');expect(h.repository.read().locks).toEqual([]);
  });

  it('scopes worker event streams to the worker member and assigned tasks',async()=>{
    const h=harness();const team=await activeTeam(h);const fox=await addMember(h,team.id,'fox','Фокс');const other=await addMember(h,team.id,'other','Другой');
    const plan=await apply(h,team.id,'two-members',[draft('own-task',fox.id),draft('other-task',other.id)]) as {taskIds:Record<string,string>};
    h.repository.transaction(state=>{state.members.find(item=>item.id===fox.id)!.threadId='fox-thread';state.members.find(item=>item.id===other.id)!.threadId='other-thread';});
    const worker:Actor={...actor,kind:'worker',canManage:false,threadId:'fox-thread'};
    await expectCode(h.execute('events.list',{teamId:team.id,memberId:other.id},worker),'not_found');
    await expectCode(h.execute('events.list',{teamId:team.id,taskId:plan.taskIds['other-task']},worker),'not_found');
    await h.execute('task.cancel',{requestKey:'cancel-own',teamId:team.id,expectedPlanVersion:4,taskId:plan.taskIds['own-task']});
    const ownEvents=await h.execute('events.list',{teamId:team.id,taskId:plan.taskIds['own-task']},worker) as {items:TeamEvent[];nextCursor:number|null};
    expect(ownEvents.items.map(item=>item.type)).toEqual(['task.cancel_requested']);
    const allVisible=await h.execute('events.list',{teamId:team.id},worker) as {items:TeamEvent[]};
    expect(allVisible.items.every(item=>item.memberId===fox.id||item.subjectId===plan.taskIds['own-task'])).toBe(true);
  });

  it('team.stop abandons open gates without releasing leases or rewriting dependencies',async()=>{
    const h=harness();const team=await activeTeam(h);const fox=await addMember(h,team.id,'fox','Фокс');const reviewer=await addMember(h,team.id,'reviewer','Reviewer','read');
    const plan=await apply(h,team.id,'gated-stop',[draft('first',fox.id),draft('second',fox.id)],[],[{implementationKey:'first',reviewerId:reviewer.id},{implementationKey:'second',reviewerId:reviewer.id}]) as {taskIds:Record<string,string>};
    h.repository.transaction(state=>{state.gates[0].status='waiting_decision';state.gates[1].status='approved';});
    const firstId=plan.taskIds.first;const reviewTask=h.repository.read().tasks.find(item=>item.kind==='review')!;const dependencies=structuredClone(reviewTask.dependencies);seedRunningAttempt(h,team.id,firstId,fox.id);
    const stopping=await h.execute('team.stop',{requestKey:'stop-gates',teamId:team.id,expectedPlanVersion:4}) as Team;
    const saved=h.repository.read();expect(stopping.status).toBe('stopping');expect(saved.gates.map(item=>item.status)).toEqual(['abandoned','approved']);
    expect(saved.tasks.find(item=>item.id===firstId)).toMatchObject({status:'cancelled',currentAttemptId:'active-attempt'});
    expect(saved.attempts[0].status).toBe('running');expect(saved.members.find(item=>item.id===fox.id)?.status).toBe('busy');expect(saved.locks).toEqual([{resource:'/project/fox',teamId:team.id,attemptId:'active-attempt'}]);
    expect(saved.tasks.find(item=>item.id===reviewTask.id)?.dependencies).toEqual(dependencies);
  });

  it('prevents another project or worker from reading or mutating this team',async()=>{
    const h=harness();const team=await createTeam(h);
    const foreign:Actor={...actor,userId:'intruder',projectId:'other-project',threadId:'captain-thread'};
    await expectCode(h.execute('team.get',{teamId:team.id},foreign),'not_found');
    await expectCode(h.execute('team.pause',{requestKey:'foreign',teamId:team.id,expectedPlanVersion:1},foreign),'not_found');
    const worker:Actor={...actor,kind:'worker',canManage:false,threadId:'worker-thread'};
    await expectCode(h.execute('team.start',{requestKey:'worker-start',teamId:team.id,expectedPlanVersion:1},worker),'forbidden');
    await expectCode(h.execute('team.list',{projectId:'project'},worker),'forbidden');await expectCode(h.execute('team.get',{teamId:team.id},worker),'forbidden');
    await expectCode(h.execute('task.reconcile',{teamId:team.id,taskId:'unknown'},actor),'unsupported');
  });
});
