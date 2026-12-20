import { describe, expect, it } from 'vitest';
import { MAX_RESPONSE_BYTES, parseCommand, safeJson } from '../../../src/interfaces/validation.js';
import { nextTaskPage, taskAcceptancePage } from '../../fixtures/panel-contract.js';

describe('parseCommand', () => {
  it('accepts newest event ordering only for event reads',()=>{
    const snapshot={teamId:'team',eventOrder:'newest'};
    const page={teamId:'team',version:nextTaskPage.version,resource:'events',eventOrder:'newest'};
    expect(parseCommand({type:'team.get',input:snapshot})).toEqual({type:'team.get',input:snapshot});
    expect(parseCommand({type:'team.page',input:page})).toEqual({type:'team.page',input:page});
    expect(()=>parseCommand({type:'team.page',input:{...page,resource:'tasks'}})).toThrow();
  });
  it('accepts a version-bound summary page request',()=>{
    expect(parseCommand({type:'team.page',input:nextTaskPage})).toEqual({type:'team.page',input:nextTaskPage});
  });

  it('accepts an optional task filter for delivery pages',()=>{
    const input={teamId:'team',version:nextTaskPage.version,resource:'outbox',taskId:'task'};
    expect(parseCommand({type:'team.page',input})).toEqual({type:'team.page',input});
  });

  it('accepts a bounded typed detail-list page request',()=>{
    expect(parseCommand({type:'team.page',input:taskAcceptancePage})).toEqual({type:'team.page',input:taskAcceptancePage});
  });

  it('accepts scalar writeResource detail requests without a list limit',()=>{
    const input={teamId:'team',version:nextTaskPage.version,resource:'taskDetail',taskId:'task',field:'writeResource'};
    expect(parseCommand({type:'team.page',input})).toEqual({type:'team.page',input});
    expect(()=>parseCommand({type:'team.page',input:{...input,limit:1}})).toThrow();
  });

  it.each([
    ['missing version',{teamId:'team',resource:'tasks'}],
    ['negative version',{...nextTaskPage,version:{planVersion:-1,eventCursor:0}}],
    ['summary limit above 50',{...nextTaskPage,limit:51}],
    ['unrelated task id on summary list',{...nextTaskPage,taskId:'task'}],
    ['missing task owner for attempts',{teamId:'team',version:nextTaskPage.version,resource:'attempts',limit:20}],
    ['missing owner for task detail',{teamId:'team',version:nextTaskPage.version,resource:'taskDetail',field:'acceptance',limit:20}],
    ['detail list limit above 20',{...taskAcceptancePage,limit:21}],
    ['limit on scalar detail',{...taskAcceptancePage,field:'description',limit:20}],
    ['overlong opaque cursor',{...nextTaskPage,cursor:'x'.repeat(4097)}],
    ['unknown page input field',{...nextTaskPage,unexpected:true}],
  ])('rejects invalid strict page requests (%s)',(_label,input)=>{
    expect(()=>parseCommand({type:'team.page',input})).toThrow();
  });

  it('preserves optional version data on task.get while keeping legacy reads valid',()=>{
    const version={planVersion:7,eventCursor:44};
    expect(parseCommand({type:'task.get',input:{teamId:'team',taskId:'task',version}})).toEqual({type:'task.get',input:{teamId:'team',taskId:'task',version}});
    expect(parseCommand({type:'task.get',input:{teamId:'team',taskId:'task'}})).toEqual({type:'task.get',input:{teamId:'team',taskId:'task'}});
  });
  it('preserves a repo-relative artifact path in immutable evidence',()=>{
    const path='src/feature.ts';
    const parsed=parseCommand({type:'attempt.report',input:{
      teamId:'team',attemptId:'attempt',result:{
        outcome:'succeeded',summary:'Reviewed source',evidence:[],checks:[],
        artifact:{kind:'sha',value:'0123456789abcdef0123456789abcdef01234567',resource:'/environment/root',path},
      },
    }});
    expect(parsed).toMatchObject({type:'attempt.report',input:{result:{artifact:{
      kind:'sha',value:'0123456789abcdef0123456789abcdef01234567',resource:'/environment/root',path,
    }}}});
  });

  it('keeps legacy artifacts without path readable without manufacturing a proof path',()=>{
    const parsed=parseCommand({type:'attempt.report',input:{
      teamId:'team',attemptId:'legacy-attempt',result:{outcome:'succeeded',summary:'Legacy result',evidence:[],checks:[],
        artifact:{kind:'immutable',value:'opaque-legacy-ref',resource:'/environment/root'}},
    }});
    expect(parsed).toMatchObject({type:'attempt.report',input:{result:{artifact:{kind:'immutable',resource:'/environment/root'}}}});
    expect(parsed).not.toHaveProperty('input.result.artifact.path');
  });

  it('preserves proof paths in plan inputArtifacts',()=>{
    const path='docs/design.md';
    const parsed=parseCommand({type:'plan.apply',input:{
      teamId:'team',requestKey:'apply-plan',expectedPlanVersion:1,update:[],
      add:[{key:'review',kind:'review',name:'Review',description:'Review source',acceptance:['proof verified'],memberId:'reviewer',priority:0,dependencies:[],writeResource:null,
        inputArtifacts:[{kind:'sha',value:'0123456789abcdef0123456789abcdef01234567',resource:'/environment/root',path}]}],
    }});
    expect(parsed).toMatchObject({type:'plan.apply',input:{add:[{inputArtifacts:[{path}]}]}});
  });

  it.each([
    ['empty path',''],
    ['blank path','   '],
    ['absolute POSIX path','/etc/passwd'],
    ['drive path','C:/repo/secret.ts'],
    ['drive-relative path','C:secret.ts'],
    ['UNC path',String.raw`\\server\share\secret.ts`],
    ['backslash path',String.raw`src\secret.ts`],
    ['parent traversal','../secret.ts'],
    ['nested traversal','src/../secret.ts'],
    ['dot segment','src/./secret.ts'],
    ['empty segment','src//secret.ts'],
    ['directory path','src/'],
    ['NUL character','src/'+String.fromCharCode(0)+'secret.ts'],
    ['overlong path','a'.repeat(2049)],
    ['array path',[]],
    ['object path',{}],
  ])('rejects unsafe Artifact.path (%s)',(_label,path)=>{
    const command={type:'attempt.report',input:{
      teamId:'team',attemptId:'attempt',result:{outcome:'succeeded',summary:'Proof',evidence:[],checks:[],
        artifact:{kind:'sha',value:'0123456789abcdef0123456789abcdef01234567',resource:'/environment/root',path}},
    }};
    expect(()=>parseCommand(command)).toThrowError(expect.objectContaining({code:'validation'}));
  });

  it('accepts a canonical team.create input', () => {
    expect(parseCommand({ type: 'team.create', input: {
      requestKey: 'create-1', name: 'Fox team', projectId: 'project',
      originThreadId: 'captain-thread', environmentId: 'environment',
    } })).toEqual({ type: 'team.create', input: {
      requestKey: 'create-1', name: 'Fox team', projectId: 'project',
      originThreadId: 'captain-thread', environmentId: 'environment',
    } });
  });

  it('accepts reviewer needs-decision reports through attempt.report',()=>{
    const parsed=parseCommand({type:'attempt.report',input:{
      teamId:'team',attemptId:'review-attempt',result:{outcome:'blocked',summary:'Needs clarification',evidence:[],checks:[],verdict:'needs_decision'},
    }});
    expect(parsed).toMatchObject({type:'attempt.report',input:{result:{verdict:'needs_decision'}}});
  });

  it('rejects unknown fields with a stable validation error', () => {
    try {
      parseCommand({ type: 'team.create', input: {
        requestKey: 'create-1', name: 'Fox team', projectId: 'project',
        originThreadId: 'captain-thread', environmentId: 'environment', canManage: true,
      } });
      throw new Error('expected parseCommand to reject');
    } catch (error) {
      expect(error).toMatchObject({ code: 'validation', message: 'Invalid command input' });
    }
  });

  it('rejects payloads above the shared byte bound', () => {
    try {
      parseCommand({ type: 'team.create', input: {
        requestKey: 'create-1', name: 'x'.repeat(270_000), projectId: 'project',
        originThreadId: 'captain-thread', environmentId: 'environment',
      } });
      throw new Error('expected oversized input to reject');
    } catch (error) {
      expect(error).toMatchObject({ code: 'limit', message: 'Command payload exceeds limit' });
    }
  });

  it('preserves the independent 256-KiB response bound without truncation',()=>{
    const atLimit={value:'x'.repeat(MAX_RESPONSE_BYTES-12)};
    expect(safeJson(atLimit)).toEqual(atLimit);
    const overLimit={value:'x'.repeat(MAX_RESPONSE_BYTES-11)};
    expect(()=>safeJson(overLimit)).toThrow('Response payload exceeds limit');
  });
});
