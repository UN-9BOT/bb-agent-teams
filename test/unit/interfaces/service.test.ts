import { PrivateProofBuffer } from '../../../src/storage/private-proofs.js';
import { describe, expect, it, vi } from 'vitest';
import type { Actor, PluginState } from '../../../src/contracts/index.js';
import type { Command, PanelPageRequest } from '../../../src/contracts/commands.js';
import type { CommandHandler, Repository } from '../../../src/contracts/ports.js';
import { nextTaskPage, panelVersion, taskPageResult } from '../../fixtures/panel-contract.js';
import { createCommandService, pathIsWithin } from '../../../src/interfaces/service.js';
import { createDomainService } from '../../../src/domain/index.js';
import { actor, emptyState, scenario, team } from '../../fixtures/state.js';

function setup(state: PluginState = scenario(),domainFactory?:(repository:Repository)=>CommandHandler) {
  const repository = { read: () => state, readWithProofs: () => ({ state: structuredClone(state), proofs: new PrivateProofBuffer().snapshot() }), transaction: vi.fn(), close: vi.fn() };
  const domain = domainFactory?domainFactory(repository as Repository):{execute:vi.fn(async (_command:Command,_actor:Actor):Promise<unknown> => ({ ok: true }))};
  const collaboration = { execute: vi.fn(async () => ({ reported: true })) };
  const runtime = { start: vi.fn(async () => {}), tick: vi.fn(async () => {}), reconcile: vi.fn(async () => ({ status: 'absent' })), dispose: vi.fn() };
  return { service: createCommandService({ domain, collaboration, runtime, repository }), repository, domain, collaboration, runtime };
}

describe('resource path scope',()=>{
  it('uses platform-aware roots without accepting traversal or prefix siblings',()=>{
    expect(pathIsWithin('/project',['/project'])).toBe(true);
    expect(pathIsWithin('/project/src/file',['/project'])).toBe(true);
    expect(pathIsWithin('/project-other/file',['/project'])).toBe(false);
    expect(pathIsWithin('/project/../secret',['/project'])).toBe(false);
    expect(pathIsWithin('/project/\0escape',['/project'])).toBe(false);
    expect(pathIsWithin('C:/project/src',['C:/project'])).toBe(true);
    expect(pathIsWithin(String.raw`\\server\share\file`,[String.raw`\\server\share`])).toBe(true);
    expect(pathIsWithin('relative/file',['relative'])).toBe(false);
  });
});

describe('CommandService boundaries', () => {
  it('does not disclose or dispatch a team outside the actor project', async () => {
    const state = emptyState();
    state.teams.push(team({ id: 'secret-team', projectId: 'private-project', createdBy: 'other-user', name: 'Secret' }));
    const harness = setup(state);
    await expect(harness.service.execute({ type: 'team.get', input: { teamId: 'secret-team' } }, actor))
      .rejects.toMatchObject({ code: 'not_found', message: 'Team not found' });
    expect(harness.domain.execute).not.toHaveBeenCalled();
  });

  it('rejects a project-scoped list before invoking domain handlers', async () => {
    const harness = setup();
    await expect(harness.service.execute({ type: 'team.list', input: { projectId: 'other-project' } }, actor))
      .rejects.toMatchObject({ code: 'forbidden' });
    expect(harness.domain.execute).not.toHaveBeenCalled();
  });

  it('checks create permission against project thread and environment scope',async()=>{
    const harness=setup();
    const input={requestKey:'create',name:'New team',projectId:'project',originThreadId:'captain-thread',environmentId:'environment'};
    await harness.service.execute({type:'team.create',input},actor);
    expect(harness.domain.execute).toHaveBeenCalledOnce();
    await expect(harness.service.execute({type:'team.create',input:{...input,projectId:'foreign-project'}},actor)).rejects.toMatchObject({code:'forbidden'});
    await expect(harness.service.execute({type:'team.create',input:{...input,originThreadId:'foreign-thread'}},actor)).rejects.toMatchObject({code:'forbidden'});
    await expect(harness.service.execute({type:'team.create',input:{...input,environmentId:'foreign-environment'}},actor)).rejects.toMatchObject({code:'forbidden'});
    const worker:Actor={...actor,kind:'worker',canManage:false,threadId:'fox-thread'};
    await expect(harness.service.execute({type:'team.create',input},worker)).rejects.toMatchObject({code:'forbidden'});
    expect(harness.domain.execute).toHaveBeenCalledOnce();
  });

  it('delegates captain team-list pages without truncating to the first owned team',async()=>{
    const state=scenario();
    const archived=team({id:'archived-team',status:'archived'});
    state.teams.push(archived);
    const command={type:'team.list' as const,input:{projectId:'project',archived:true,cursor:'team-cursor',limit:20}};
    const page={items:[archived],nextCursor:'next-team-cursor'};
    const domain={execute:vi.fn(async(_command:Command,_actor:Actor)=>page)};
    const harness=setup(state,()=>domain);
    const captain:Actor={...actor,kind:'captain',threadId:'captain-thread'};
    await expect(harness.service.execute(command,captain)).resolves.toEqual(page);
    expect(domain.execute).toHaveBeenCalledWith(command,captain);
  });

  it('dispatches a versioned resource page unchanged after team scope checks',async()=>{
    const domain={execute:vi.fn(async(_command:Command,_actor:Actor)=>taskPageResult)};
    const harness=setup(scenario(),()=>domain);
    const captain:Actor={...actor,kind:'captain',threadId:'captain-thread'};
    await expect(harness.service.execute({type:'team.page',input:nextTaskPage},captain)).resolves.toEqual(taskPageResult);
    expect(domain.execute).toHaveBeenCalledWith({type:'team.page',input:nextTaskPage},captain);
  });

  it.each([
    ['attempt history',{resource:'attempts',taskId:'foreign-task',limit:20},'task not found'],
    ['task field',{resource:'taskDetail',taskId:'foreign-task',field:'acceptance',limit:20},'task not found'],
    ['member field',{resource:'memberDetail',memberId:'foreign-member',field:'profile'},'member not found'],
    ['attempt field',{resource:'attemptDetail',attemptId:'foreign-attempt',field:'snapshot'},'attempt not found'],
    ['decision field',{resource:'decisionDetail',decisionId:'foreign-decision',field:'question'},'decision not found'],
    ['event field',{resource:'eventDetail',eventId:'foreign-event',field:'summary'},'event not found'],
    ['outbox field',{resource:'outboxDetail',outboxId:'foreign-outbox',field:'text'},'outbox item not found'],
    ['proof field',{resource:'proofDetail',roundId:'foreign-round',field:'artifact'},'review round not found'],
  ] as const)('rejects %s same-project child ids through the canonical domain handler',async(_name,request,domainMessage)=>{
    const state=scenario();
    state.teams.push(team({id:'foreign-team',projectId:'project',createdBy:'owner',originThreadId:'foreign-captain'}));
    const sourceTask=state.tasks[0]!;const sourceMember=state.members[0]!;const sourceAttempt=state.attempts[0]!;
    const foreignMember={...sourceMember,id:'foreign-member',teamId:'foreign-team',threadId:'foreign-thread'};
    const foreignTask={...sourceTask,id:'foreign-task',teamId:'foreign-team',memberId:foreignMember.id,currentAttemptId:'foreign-attempt',attemptIds:['foreign-attempt']};
    const foreignAttempt={...sourceAttempt,id:'foreign-attempt',teamId:'foreign-team',taskId:foreignTask.id,memberId:foreignMember.id,threadId:foreignMember.threadId};
    state.members.push(foreignMember);state.tasks.push(foreignTask);state.attempts.push(foreignAttempt);
    state.decisions.push({id:'foreign-decision',teamId:'foreign-team',taskId:foreignTask.id,memberId:foreignMember.id,requestedBy:'owner',question:'Foreign question',reason:'Foreign reason',options:[],status:'open',answer:null,answeredBy:null,createdAt:1,answeredAt:null});
    state.events.push({...state.events[0]!,id:'foreign-event',teamId:'foreign-team',sequence:45});
    state.outbox.push({...state.outbox[0]!,id:'foreign-outbox',teamId:'foreign-team',recipientId:foreignMember.id,attemptId:foreignAttempt.id,taskId:foreignTask.id});
    state.rounds.push({id:'foreign-round',teamId:'foreign-team',gateId:'foreign-gate',number:1,implementationTaskId:foreignTask.id,reviewTaskId:'foreign-review',repairTaskId:null,artifact:null,verdict:null,findings:[],nextRoundId:null});
    state.teams[0]!.planVersion=panelVersion.planVersion;
    state.events.find(event=>event.teamId==='team')!.sequence=panelVersion.eventCursor;
    const before=structuredClone(state);
    const harness=setup(state,repository=>createDomainService({repository,clock:{now:()=>1},ids:{next:(prefix:string)=>prefix+'-test'}}));
    const input={teamId:'team',version:panelVersion,...request} as PanelPageRequest;
    await expect(harness.service.execute({type:'team.page',input},actor)).rejects.toMatchObject({code:'not_found',message:domainMessage});
    expect(harness.repository.transaction).not.toHaveBeenCalled();
    expect(harness.collaboration.execute).not.toHaveBeenCalled();
    expect(harness.runtime.reconcile).not.toHaveBeenCalled();
    expect(state).toEqual(before);
  });

  it('passes task-scoped worker pages to the canonical domain authorization',async()=>{
    const worker:Actor={...actor,kind:'worker',canManage:false,threadId:'fox-thread'};
    const requests:PanelPageRequest[]=[
      {teamId:'team',version:panelVersion,resource:'taskDetail',taskId:'implementation',field:'description'},
      {teamId:'team',version:panelVersion,resource:'attempts',taskId:'implementation',limit:20},
      {teamId:'team',version:panelVersion,resource:'attemptDetail',attemptId:'attempt',field:'snapshot'},
    ];
    const domain={execute:vi.fn(async(_command:Command,_actor:Actor)=>({ok:true}))};
    const harness=setup(scenario(),()=>domain);
    for(const input of requests)await expect(harness.service.execute({type:'team.page',input},worker)).resolves.toEqual({ok:true});
    expect(domain.execute).toHaveBeenCalledTimes(3);
  });

  it('denies workers full team snapshots and team-wide pages before dispatch',async()=>{
    const harness=setup();
    const worker:Actor={...actor,kind:'worker',canManage:false,threadId:'fox-thread'};
    await expect(harness.service.execute({type:'team.get',input:{teamId:'team'}},worker)).rejects.toMatchObject({code:'forbidden'});
    await expect(harness.service.execute({type:'team.page',input:nextTaskPage},worker)).rejects.toMatchObject({code:'forbidden'});
    expect(harness.domain.execute).not.toHaveBeenCalled();
  });

  it('denies worker team enumeration before domain dispatch',async()=>{
    const harness=setup();
    const worker:Actor={...actor,kind:'worker',canManage:false,threadId:'fox-thread'};
    await expect(harness.service.execute({type:'team.list',input:{projectId:'project'}},worker)).rejects.toMatchObject({code:'forbidden'});
    expect(harness.domain.execute).not.toHaveBeenCalled();
  });

  it('allows member creation only in a captured project environment',async()=>{
    const harness=setup();
    const base={teamId:'team',requestKey:'add-member',expectedPlanVersion:1,name:'New member',role:'implementer',instructions:'',provider:'provider',model:'model',reasoning:'medium',permissionMode:'write' as const};
    await harness.service.execute({type:'member.add',input:{...base,environmentId:'environment'}},actor);
    expect(harness.domain.execute).toHaveBeenCalledOnce();
    await expect(harness.service.execute({type:'member.add',input:{...base,environmentId:'foreign-environment'}},actor)).rejects.toMatchObject({code:'forbidden'});
    expect(harness.domain.execute).toHaveBeenCalledOnce();
  });

  it('requires reviewers to report a needs-decision verdict instead of requesting a duplicate decision',async()=>{
    const harness=setup();
    const reviewer:Actor={...actor,kind:'worker',canManage:false,threadId:'review-thread'};
    const input={teamId:'team',taskId:'implementation',question:'Review needs input',reason:'The change is ambiguous',options:['A','B'],requestKey:'review-question'};
    await expect(harness.service.execute({type:'decision.request',input},reviewer)).rejects.toMatchObject({code:'forbidden'});
    expect(harness.collaboration.execute).not.toHaveBeenCalled();

    const implementer:Actor={...actor,kind:'worker',canManage:false,threadId:'fox-thread'};
    await harness.service.execute({type:'decision.request',input},implementer);
    expect(harness.collaboration.execute).toHaveBeenCalledOnce();
  });

  it('scopes member update, replacement, and retirement references to the team',async()=>{
    const harness=setup();
    const mutation={teamId:'team',requestKey:'member-mutation',expectedPlanVersion:1};
    await harness.service.execute({type:'member.update',input:{...mutation,memberId:'fox',patch:{name:'Fox 2'}}},actor);
    await harness.service.execute({type:'member.replaceSession',input:{...mutation,memberId:'fox',confirmed:true}},actor);
    await harness.service.execute({type:'member.retire',input:{...mutation,memberId:'fox',replacementMemberId:'reviewer'}},actor);
    expect(harness.domain.execute).toHaveBeenCalledTimes(3);
    await expect(harness.service.execute({type:'member.retire',input:{...mutation,memberId:'fox',replacementMemberId:'foreign-member'}},actor)).rejects.toMatchObject({code:'not_found'});
    expect(harness.domain.execute).toHaveBeenCalledTimes(3);
  });

  it('accepts writes inside project roots and rejects sibling path prefixes',async()=>{
    const harness=setup();
    const draft={key:'safe',kind:'work' as const,name:'Safe task',description:'',acceptance:['pass'],memberId:null,priority:0,dependencies:[],inputArtifacts:[]};
    await harness.service.execute({type:'plan.apply',input:{teamId:'team',requestKey:'safe-plan',expectedPlanVersion:1,update:[],add:[{...draft,writeResource:'/project/safe'}]}},actor);
    expect(harness.domain.execute).toHaveBeenCalledOnce();
    await expect(harness.service.execute({type:'plan.apply',input:{teamId:'team',requestKey:'unsafe-plan',expectedPlanVersion:1,update:[],add:[{...draft,writeResource:'/project-other/safe'}]}},actor)).rejects.toMatchObject({code:'forbidden'});
    expect(harness.domain.execute).toHaveBeenCalledOnce();
  });

  it('routes captain-addressed worker messages only within the worker’s own team',async()=>{
    const harness=setup();
    const worker:Actor={...actor,kind:'worker',canManage:false,threadId:'fox-thread'};
    const command:Command={type:'message.send',input:{teamId:'team',requestKey:'captain-note',to:'captain',text:'Please review the delivery.'}};
    await harness.service.execute(command,worker);
    expect(harness.collaboration.execute).toHaveBeenCalledWith(command,worker);
    const memberCommand:Command={type:'message.send',input:{teamId:'team',requestKey:'member-note',to:'fox',text:'The task is ready.'}};
    await harness.service.execute(memberCommand,worker);
    expect(harness.collaboration.execute).toHaveBeenNthCalledWith(2,memberCommand,worker);
    await expect(harness.service.execute({type:'message.send',input:{teamId:'team',requestKey:'unknown-recipient',to:'not-a-member',text:'No route'}},worker))
      .rejects.toMatchObject({code:'not_found'});
    expect(harness.collaboration.execute).toHaveBeenCalledTimes(2);
    expect(harness.domain.execute).not.toHaveBeenCalled();
    expect(harness.runtime.reconcile).not.toHaveBeenCalled();

    const foreignState=emptyState();
    foreignState.teams.push(team({id:'foreign-team',originThreadId:'foreign-captain-thread'}));
    const foreign=setup(foreignState);
    await expect(foreign.service.execute({type:'message.send',input:{teamId:'foreign-team',requestKey:'foreign-captain-note',to:'captain',text:'Do not leak'}},worker))
      .rejects.toMatchObject({code:'not_found'});
    expect(foreign.collaboration.execute).not.toHaveBeenCalled();
  });

  it('routes a worker report only for its own attempt', async () => {
    const harness = setup();
    const worker: Actor = { ...actor, kind: 'worker', canManage: false, threadId: 'fox-thread' };
    await harness.service.execute({ type: 'attempt.report', input: {
      teamId: 'team', attemptId: 'attempt', result: {
        outcome: 'succeeded', summary: 'Done', evidence: [], checks: [],
      },
    } }, worker);
    expect(harness.collaboration.execute).toHaveBeenCalledOnce();
    expect(harness.domain.execute).not.toHaveBeenCalled();
  });

  it('preserves repo-relative proof paths when routing a worker report',async()=>{
    const harness=setup();
    const worker:Actor={...actor,kind:'worker',canManage:false,threadId:'fox-thread'};
    const command:Command={type:'attempt.report',input:{teamId:'team',attemptId:'attempt',result:{
      outcome:'succeeded',summary:'Done',evidence:[],checks:[],
      artifact:{kind:'sha',value:'0123456789abcdef0123456789abcdef01234567',resource:'/project/env',path:'src/feature.ts'},
    }}};
    await harness.service.execute(command,worker);
    expect(harness.collaboration.execute).toHaveBeenCalledWith(command,worker);
  });

  it('rejects traversing proof paths before collaboration dispatch',async()=>{
    const harness=setup();
    const worker:Actor={...actor,kind:'worker',canManage:false,threadId:'fox-thread'};
    const command={type:'attempt.report',input:{teamId:'team',attemptId:'attempt',result:{
      outcome:'succeeded',summary:'Forged path',evidence:[],checks:[],
      artifact:{kind:'sha',value:'0123456789abcdef0123456789abcdef01234567',resource:'/project/env',path:'src/../../private/secret.ts'},
    }}} as unknown as Command;
    await expect(harness.service.execute(command,worker)).rejects.toMatchObject({code:'validation'});
    expect(harness.collaboration.execute).not.toHaveBeenCalled();
  });

  it('rejects server-owned retry origins from public mutations before reading or dispatch',async()=>{
    const harness=setup();
    const read=vi.spyOn(harness.repository,'read');
    const forgedCommands:unknown[]=[
      {type:'plan.apply',input:{teamId:'team',requestKey:'add-forged-origin',expectedPlanVersion:1,update:[],add:[{
        key:'task',kind:'work',name:'Task',description:'',acceptance:['pass'],memberId:null,priority:0,dependencies:[],writeResource:null,inputArtifacts:[],nextAttemptOrigin:'manual',
      }]}},
      {type:'plan.apply',input:{teamId:'team',requestKey:'patch-forged-origin',expectedPlanVersion:1,add:[],update:[{taskId:'implementation',nextAttemptOrigin:'decision'}]}},
      {type:'attempt.report',input:{teamId:'team',attemptId:'attempt',origin:'automatic',result:{outcome:'succeeded',summary:'Forged',evidence:[],checks:[]}}},
    ];
    for(const command of forgedCommands)await expect(harness.service.execute(command as Command,actor)).rejects.toMatchObject({code:'validation'});
    expect(read).not.toHaveBeenCalled();
    expect(harness.domain.execute).not.toHaveBeenCalled();
    expect(harness.collaboration.execute).not.toHaveBeenCalled();
    expect(harness.runtime.reconcile).not.toHaveBeenCalled();
  });

  it('rejects a worker trying to report another thread’s attempt', async () => {
    const harness=setup();
    const otherWorker:Actor={...actor,kind:'worker',canManage:false,threadId:'review-thread'};
    await expect(harness.service.execute({type:'attempt.report',input:{
      teamId:'team',attemptId:'attempt',result:{outcome:'succeeded',summary:'forged',evidence:[],checks:[]},
    }},otherWorker)).rejects.toMatchObject({code:'not_found'});
    expect(harness.collaboration.execute).not.toHaveBeenCalled();
  });

  it('rejects plan resources outside the actor’s captured project roots', async () => {
    const harness=setup();
    await expect(harness.service.execute({type:'plan.apply',input:{
      teamId:'team',requestKey:'outside-path',expectedPlanVersion:1,update:[],add:[{
        key:'external',kind:'work',name:'External write',description:'Not allowed',acceptance:['pass'],memberId:'fox',priority:0,
        dependencies:[],writeResource:'/private/other-project',inputArtifacts:[],
      }],
    }},actor)).rejects.toMatchObject({code:'forbidden'});
    expect(harness.domain.execute).not.toHaveBeenCalled();
  });

  it('routes reconcile through the runtime after team scope validation', async () => {
    const harness = setup();
    await harness.service.execute({ type: 'task.reconcile', input: {
      teamId: 'team', taskId: 'implementation', resolution: 'retry_check',
    } }, actor);
    expect(harness.runtime.reconcile).toHaveBeenCalledWith('implementation', {
      teamId: 'team', taskId: 'implementation', resolution: 'retry_check',
    });
    expect(harness.domain.execute).not.toHaveBeenCalled();
  });
});
