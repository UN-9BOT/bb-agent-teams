import { createHash } from 'node:crypto';
import type { PrivateProofReader, PrivateProofTransaction } from '../contracts/private-proofs.js';
import { recordSourceAttachment } from './source-evidence.js';
import { ClosedUnsentAssignmentOrigin } from './assignment-origin.js';
import { canonicalJson } from './accepted-report.js';
import { reviewChainTaskProblem } from './review-chain-policy.js';
import { isExecutionOutstanding, reportedIdleAssignmentIsSettled } from './attempt-execution.js';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { notificationOperationKey, PANEL_CURSOR_MAX_CHARS, PANEL_SNAPSHOT_PAGE_SIZE, PANEL_PAGE_DEFAULT_LIMIT, PANEL_PAGE_MAX_ITEMS, PANEL_DETAIL_PAGE_MAX_ITEMS, PANEL_SUMMARY_PREVIEW_MAX_CHARS, PANEL_TEXT_CHUNK_MAX_BYTES, PANEL_SNAPSHOT_MAX_BYTES, PANEL_PAGE_MAX_BYTES } from '../contracts/index.js';
import type { Actor, Artifact, Attempt, AttemptDetailItem, AttemptSummary, Command, CommandHandler, CommandInputs, CommandName, Decision, DecisionDetailItem, DecisionSummary, Dependency, DependencyEdgeSummary, ErrorCode, EventDetailItem, Json, Member, MemberSummary, Mutation, Outbox, OutboxDetailItem, OutboxSummary, PanelCounts, PanelPage, PanelPageItemMap, PanelPageRequest, PanelPageResource, PanelPageResult, PanelSnapshot, PanelTextChunk, PanelVersion, ReviewGate, ReviewGateSummary, ReviewRound, ReviewRoundSummary, Services, Task, TaskDetailField, TaskDetailItem, TaskPanelCounts, TaskPanelDetail, TaskSummary, Team, TeamEvent, TeamEventSummary } from '../contracts/index.js';
import type { MemberDraft, Page, TaskDraft, TaskPatch } from '../contracts/commands.js';

export class DomainError extends Error {
  readonly code:ErrorCode;
  readonly details?:Json;
  constructor(code:ErrorCode,message:string,details?:Json){super(message);this.name='DomainError';this.code=code;this.details=details;}
}
function fail(code:ErrorCode,message:string,details?:Json):never{throw new DomainError(code,message,details);}
const copy=<T>(value:T):T=>structuredClone(value);
const text=(value:unknown,label:string,max=4096):string=>{
  if(typeof value!=='string')fail('validation',label+' must be text');
  const normalized=value.trim();if(normalized.length===0||normalized.length>max)fail('validation',label+' is empty or too long');return normalized;
};
const safeInteger=(value:unknown,label:string,min=0,max=Number.MAX_SAFE_INTEGER):number=>{
  if(typeof value!=='number'||!Number.isSafeInteger(value)||value<min||value>max)fail('validation',label+' must be an integer in range');return value;
};
function canonical(value:unknown):string {
  if(value===null||typeof value!=='object')return JSON.stringify(value)??'null';
  if(Array.isArray(value))return '['+value.map(canonical).join(',')+']';
  const object=value as Record<string,unknown>;return '{'+Object.keys(object).sort().map(key=>JSON.stringify(key)+':'+canonical(object[key])).join(',')+'}';
}
function receiptScope(command:CommandName,resourceId:string,actor:Actor):string{return JSON.stringify([command,resourceId,actor.kind,actor.userId,actor.projectId,actor.threadId]);}
function validateRequestKey(key:unknown):string{return text(key,'requestKey',256);}
function payloadHash(input:unknown):string{return createHash('sha256').update(canonical(input)).digest('hex');}
function replay<T>(state:PluginStateView,key:string,scope:string,hash:string):{found:false}|{found:true;result:T} {
  const prior=state.receipts.find(item=>item.scope===scope&&item.key===key);if(prior===undefined)return {found:false};
  if(prior.payloadHash!==hash)fail('conflict','requestKey was already used with a different payload',{requestKey:key});
  return {found:true,result:copy(prior.result as T)};
}
function saveReceipt(state:PluginStateView,key:string,scope:string,hash:string,result:unknown):void {
  const json=JSON.parse(JSON.stringify(result)) as Json;state.receipts.push({key,scope,payloadHash:hash,result:json});
}
type PluginStateView=ReturnType<Services['repository']['read']>;
function requireEntity<T>(value:T|undefined,message:string):T {
  if(value===undefined)fail('not_found',message);return value;
}
function findTeam(state:PluginStateView,teamId:string,actor:Actor):Team {
  return requireEntity(state.teams.find(candidate=>candidate.id===teamId&&candidate.projectId===actor.projectId),'team not found');
}
function workerMember(state:PluginStateView,teamId:string,actor:Actor):Member {
  return requireEntity(state.members.find(candidate=>candidate.teamId===teamId&&candidate.threadId!==null&&candidate.threadId===actor.threadId&&candidate.status!=='retired'),'team member not found');
}
function canRead(team:Team,actor:Actor):boolean {
  if(team.projectId!==actor.projectId||team.createdBy!==actor.userId)return false;
  if(actor.kind==='user')return true;
  return actor.kind==='captain'&&actor.threadId===team.originThreadId;
}
function requireRead(team:Team,actor:Actor):void {
  if(actor.kind==='worker')return;
  if(!canRead(team,actor))fail('not_found','team not found');
}
function requireManage(team:Team,actor:Actor):void {
  if(team.projectId!==actor.projectId||team.createdBy!==actor.userId)fail('not_found','team not found');
  if(actor.kind==='user'&&actor.canManage)return;
  if(actor.kind==='captain'&&actor.threadId===team.originThreadId)return;
  fail('forbidden','actor cannot manage this team');
}
function requireCreation(actor:Actor,input:CommandInputs['team.create']):void {
  if(actor.projectId!==input.projectId)fail('not_found','project not found');
  if(actor.kind==='worker'||(actor.kind==='user'&&!actor.canManage))fail('forbidden','actor cannot create teams');
  if(actor.threadId===null||actor.threadId!==input.originThreadId)fail('forbidden','origin thread must match the trusted caller thread');
  if(!actor.environmentIds.includes(input.environmentId))fail('forbidden','environment is not available to the caller');
}
function findWorkerMember(state:PluginStateView,teamId:string,actor:Actor):Member {
  if(actor.kind!=='worker')fail('forbidden','worker context required');return workerMember(state,teamId,actor);
}
function assertExpectedVersion(team:Team,version:number):void {
  safeInteger(version,'expectedPlanVersion');
  if(version!==team.planVersion)fail('conflict','plan version is stale',{expectedPlanVersion:version,currentPlanVersion:team.planVersion});
}
function assertPlanMutable(team:Team):void {
  if(team.status!=='draft'&&team.status!=='active'&&team.status!=='paused')fail('invalid_state','team plan is not editable in its current state');
}
function assertOperational(team:Team):void {
  if(team.status!=='draft'&&team.status!=='active'&&team.status!=='paused')fail('invalid_state','team does not accept task operations');
}
function assertEnvironment(actor:Actor,environmentId:string):void {
  if(!actor.environmentIds.includes(environmentId))fail('forbidden','environment is not available to the caller');
}
function withinRoot(path:string,root:string):boolean {
  const difference=relative(resolve(root),resolve(path));return difference===''||(difference!=='..'&&!difference.startsWith('..'+sep)&&!isAbsolute(difference));
}
function normalizeResource(resource:string|null,actor:Actor):string|null {
  if(resource===null)return null;
  if(typeof resource!=='string'||resource.length===0||resource.includes('\0')||!isAbsolute(resource))fail('validation','writeResource must be an absolute path');
  if(resource.split(/[\/]+/).includes('..'))fail('forbidden','writeResource cannot traverse parent directories');
  const canonicalResource=resolve(resource);if(!actor.resourceRoots.some(root=>isAbsolute(root)&&withinRoot(canonicalResource,root)))fail('forbidden','writeResource is outside the caller resource roots');return canonicalResource;
}
function assertMemberDraft(actor:Actor,input:MemberDraft):MemberDraft {
  if(input.permissionMode!=='read'&&input.permissionMode!=='write')fail('validation','permissionMode must be read or write');
  const environmentId=text(input.environmentId,'environmentId',256);assertEnvironment(actor,environmentId);
  return {name:text(input.name,'member name',128).normalize('NFC'),role:text(input.role,'member role',128),instructions:text(input.instructions,'member instructions',16_384),provider:text(input.provider,'provider',128),model:text(input.model,'model',256),reasoning:text(input.reasoning,'reasoning',64),environmentId,permissionMode:input.permissionMode};
}
function normalizedName(name:string):string{return name.trim().normalize('NFC').toLocaleLowerCase('en-US');}
function assertUniqueMemberName(state:PluginStateView,teamId:string,name:string,exceptId?:string):void {
  if(state.members.some(member=>member.teamId===teamId&&member.id!==exceptId&&normalizedName(member.name)===normalizedName(name)))fail('conflict','member name is already used in this team');
}
function getMember(state:PluginStateView,teamId:string,memberId:string):Member {
  const member=state.members.find(candidate=>candidate.id===memberId&&candidate.teamId===teamId);if(member===undefined)fail('not_found','member not found');return member;
}
function assertMemberCanOwn(member:Member|null,resource:string|null):void {
  if(member===null)return;
  if(member.status==='retired')fail('invalid_state','retired members cannot receive new tasks');
  if(member.permissionMode==='read'&&resource!==null)fail('forbidden','read-only member cannot receive a writing task');
}
function validateArtifact(artifact:Artifact):void {
  if(artifact===null||typeof artifact!=='object'||(artifact.kind!=='sha'&&artifact.kind!=='immutable'))fail('validation','invalid artifact kind');
  text(artifact.value,'artifact value',8192);text(artifact.resource,'artifact resource',4096);
}
function assertDependencyShape(dependency:Dependency):void {
  if(dependency===null||typeof dependency!=='object')fail('validation','invalid dependency');
  if(dependency.kind!=='task'&&dependency.kind!=='gate')fail('validation','invalid dependency');
}
function resolveDependencyId(dependency:Dependency,temporaryIds:Map<string,string>):{id:string;resolved:string;temporary:boolean} {
  const id=text(dependency.id,'dependency id',256);const temporary=dependency.kind==='task'&&temporaryIds.has(id);
  return {id,resolved:dependency.kind==='task'?(temporaryIds.get(id)??id):id,temporary};
}
function dependencyTargetExists(state:PluginStateView,teamId:string,dependency:Dependency,resolved:string,temporary:boolean):boolean {
  if(temporary)return true;
  if(dependency.kind==='task')return state.tasks.some(item=>item.id===resolved&&item.teamId===teamId);
  return state.gates.some(item=>item.id===resolved&&item.teamId===teamId);
}
function resolveOneDependency(state:PluginStateView,teamId:string,dependency:Dependency,temporaryIds:Map<string,string>):Dependency {
  assertDependencyShape(dependency);const reference=resolveDependencyId(dependency,temporaryIds);
  if(!dependencyTargetExists(state,teamId,dependency,reference.resolved,reference.temporary))fail('validation','dependency must refer to an entity in this team',{kind:dependency.kind,id:reference.id});
  return {kind:dependency.kind,id:reference.resolved} as Dependency;
}
function resolveDependencies(state:PluginStateView,teamId:string,dependencies:Dependency[],temporaryIds:Map<string,string>):Dependency[] {
  if(!Array.isArray(dependencies))fail('validation','dependencies must be an array');
  const seen=new Set<string>();return dependencies.map(dependency=>{
    const resolved=resolveOneDependency(state,teamId,dependency,temporaryIds);const key=resolved.kind+':'+resolved.id;
    if(seen.has(key))fail('validation','duplicate dependency');seen.add(key);return resolved;
  });
}
type DependencyGraph=Map<string,string[]>;
function addTaskGraphNodes(graph:DependencyGraph,state:PluginStateView,teamId:string):void {
  for(const task of state.tasks.filter(item=>item.teamId===teamId))graph.set('task:'+task.id,task.dependencies.map(dependency=>dependency.kind+':'+dependency.id));
}
function addGateGraphNodes(graph:DependencyGraph,state:PluginStateView,teamId:string):void {
  for(const gate of state.gates.filter(item=>item.teamId===teamId)){
    const round=state.rounds.find(item=>item.id===gate.currentRoundId&&item.gateId===gate.id);
    graph.set('gate:'+gate.id,round===undefined?[]:['task:'+round.reviewTaskId]);
  }
}
function dependencyGraph(state:PluginStateView,teamId:string):DependencyGraph {
  const graph:DependencyGraph=new Map();addTaskGraphNodes(graph,state,teamId);addGateGraphNodes(graph,state,teamId);return graph;
}
function visitDependencyNode(graph:DependencyGraph,colors:Map<string,number>,node:string):void {
  const color=colors.get(node)??0;if(color===1)fail('cycle','plan dependencies contain a cycle');if(color===2)return;
  colors.set(node,1);for(const edge of graph.get(node)??[]){if(!graph.has(edge))fail('validation','dependency target is missing',{target:edge});visitDependencyNode(graph,colors,edge);}colors.set(node,2);
}
function assertAcyclic(state:PluginStateView,teamId:string):void {
  const graph=dependencyGraph(state,teamId);const colors=new Map<string,number>();
  for(const node of graph.keys())visitDependencyNode(graph,colors,node);
}
function appendEvent(services:Services,state:PluginStateView,teamId:string,subjectId:string,memberId:string|null,type:string,summary:string):TeamEvent {
  state.sequence+=1;const event:TeamEvent={id:services.ids.next('event'),sequence:state.sequence,teamId,subjectId,memberId,type,summary,createdAt:services.clock.now()};state.events.push(event);return event;
}
function existingCompletionNotification(state:PluginStateView,team:Team,event:TeamEvent):Outbox|undefined {
  return state.outbox.find(item=>item.teamId===team.id&&item.kind==='notification'&&item.eventId===event.id);
}
function completionNotificationMatchesThread(item:Outbox,team:Team):boolean {
  return item.recipientId==='captain'&&item.attemptId===null&&item.taskId===null&&item.threadId===team.originThreadId;
}
function assertCompletionNotificationCompatible(item:Outbox|undefined,team:Team):void {
  if(item===undefined||completionNotificationMatchesThread(item,team))return;fail('conflict','team completion event already has a conflicting notification');
}
function assertCompletionOperationKeyAvailable(state:PluginStateView,team:Team,operationKey:string):void {
  if(state.outbox.some(item=>item.teamId===team.id&&item.operationKey===operationKey))fail('conflict','team completion notification key is already in use');
}
function makeCompletionNotification(services:Services,team:Team,event:TeamEvent,operationKey:string):Outbox {
  const message='Team '+team.name+' ('+team.id+') completed. Open the Agent Teams panel to review final status and history.';return {id:services.ids.next('outbox'),teamId:team.id,kind:'notification',recipientId:'captain',attemptId:null,taskId:null,eventId:event.id,operationKey,text:message,status:'pending',threadId:team.originThreadId,queueId:null,requestId:null,cursorBefore:0,createdAt:event.createdAt,error:null,leaseToken:null};
}
function assertOutboxIdAvailable(state:PluginStateView,notification:Outbox):void {
  if(state.outbox.some(item=>item.id===notification.id))fail('conflict','generated outbox ID is not unique');
}
function appendTeamCompletionNotification(services:Services,state:PluginStateView,team:Team,event:TeamEvent):void {
  const operationKey=notificationOperationKey(event.id);const prior=existingCompletionNotification(state,team,event);assertCompletionNotificationCompatible(prior,team);if(prior!==undefined)return;
  assertCompletionOperationKeyAvailable(state,team,operationKey);const notification=makeCompletionNotification(services,team,event,operationKey);assertOutboxIdAvailable(state,notification);state.outbox.push(notification);
}
function currentAttempt(state:PluginStateView,task:Task):Attempt|undefined {
  if(task.currentAttemptId===null)return undefined;return state.attempts.find(attempt=>attempt.id===task.currentAttemptId&&attempt.taskId===task.id&&attempt.teamId===task.teamId);
}
const terminalAttempt=(attempt:Attempt):boolean=>attempt.status==='succeeded'||attempt.status==='failed'||attempt.status==='cancelled'||attempt.status==='timed_out';
const terminalTask=(task:Task):boolean=>task.status==='succeeded'||task.status==='failed'||task.status==='cancelled';
function reviewRoles(state:PluginStateView,teamId:string,memberId:string):{author:boolean;reviewer:boolean} {
  const gates=state.gates.filter(gate=>gate.teamId===teamId&&gate.status!=='approved'&&gate.status!=='abandoned');
  return {author:gates.some(gate=>gate.originalMemberId===memberId),reviewer:gates.some(gate=>gate.reviewerId===memberId)};
}
function assertReviewRoleProfile(state:PluginStateView,teamId:string,member:Member,permissionMode:Member['permissionMode']):void {
  const roles=reviewRoles(state,teamId,member.id);
  if(roles.reviewer&&permissionMode!=='read')fail('invalid_state','an open review gate requires a read-only reviewer');
  if(roles.author&&permissionMode!==member.permissionMode)fail('invalid_state','implementation permission cannot change until the review gate is resolved');
}
function hasActiveAttempt(state:PluginStateView,task:Task):boolean {
  if(task.currentAttemptId===null)return false;const attempt=currentAttempt(state,task);return attempt===undefined||isExecutionOutstanding(attempt);
}
function validateLimits(limits:CommandInputs['team.create']['limits']):Team['limits'] {
  const defaults:Team['limits']={parallel:4,automaticAttempts:1,repairRounds:2,timeoutMs:600_000};const candidate={...defaults,...limits};
  candidate.parallel=safeInteger(candidate.parallel,'parallel',1,128);candidate.automaticAttempts=safeInteger(candidate.automaticAttempts,'automaticAttempts',1,32);candidate.repairRounds=safeInteger(candidate.repairRounds,'repairRounds',0,32);candidate.timeoutMs=safeInteger(candidate.timeoutMs,'timeoutMs',1,86_400_000);return candidate;
}
function checkMutation(state:PluginStateView,actor:Actor,command:CommandName,input:Mutation):{team:Team;key:string;scope:string;hash:string;repeat:{found:false}|{found:true;result:unknown}} {
  const key=validateRequestKey(input.requestKey);const team=findTeam(state,input.teamId,actor);requireManage(team,actor);
  const scope=receiptScope(command,team.id,actor);const hash=payloadHash(input);const prior=replay(state,key,scope,hash);
  if(prior.found)return {team,key,scope,hash,repeat:prior};
  assertExpectedVersion(team,input.expectedPlanVersion);return {team,key,scope,hash,repeat:{found:false}};
}
function mutate<T>(services:Services,actor:Actor,command:CommandName,input:Mutation,effect:(state:PluginStateView,team:Team,proofs:PrivateProofTransaction)=>T,options:{planChange?:boolean;allowStopping?:boolean;mutablePlan?:boolean;operational?:boolean}={}):T {
  return services.repository.transaction((state,proofs)=>{
    const checked=checkMutation(state,actor,command,input);if(checked.repeat.found)return checked.repeat.result as T;
    if(options.mutablePlan)assertPlanMutable(checked.team);else if(options.operational)assertOperational(checked.team);else if(!options.allowStopping&&(checked.team.status==='archived'||checked.team.status==='completed'))fail('invalid_state','team is closed');
    if(options.planChange){checked.team.planVersion+=1;checked.team.updatedAt=services.clock.now();}
    else checked.team.updatedAt=services.clock.now();
    const result=effect(state,checked.team,proofs);saveReceipt(state,checked.key,checked.scope,checked.hash,result);return copy(result);
  });
}
function validateTaskKind(kind:TaskDraft['kind']):void {
  if(!['work','implementation','review','repair','message'].includes(kind))fail('validation','invalid task kind');
}
function validateTaskAcceptance(items:TaskDraft['acceptance']):string[] {
  if(!Array.isArray(items)||items.length===0)fail('validation','task acceptance must contain at least one criterion');
  return items.map(item=>text(item,'acceptance criterion',2048));
}
function resolveTaskMember(state:PluginStateView,team:Team,memberId:string|null):Member|null {
  return memberId===null?null:getMember(state,team.id,memberId);
}
function taskMemberId(draft:TaskDraft):string|null {
  return draft.memberId===null?null:text(draft.memberId,'memberId',256);
}
function taskWriteResource(draft:TaskDraft,actor:Actor):string|null {
  return draft.writeResource===null?null:normalizeResource(text(draft.writeResource,'writeResource',4096),actor);
}
function assertTaskWritePolicy(kind:Task['kind'],member:Member|null,resource:string|null):void {
  assertMemberCanOwn(member,resource);
  if((kind==='implementation'||kind==='repair')&&resource===null)fail('validation','implementation and repair tasks require a write resource');
  if(kind==='review'&&(member===null||member.permissionMode!=='read'||resource!==null))fail('forbidden','review tasks require a read-only reviewer and no write resource');
}
function validateTaskArtifacts(artifacts:TaskDraft['inputArtifacts']):void {
  if(!Array.isArray(artifacts))fail('validation','inputArtifacts must be an array');
  artifacts.forEach(validateArtifact);
}
function taskAvailability(member:Member|null):{status:Task['status'];waitReason:Task['waitReason']} {
  if(member===null)return {status:'blocked',waitReason:{code:'unassigned',message:'Task requires an assignee before dispatch',relatedIds:[]}};
  if(member.status==='missing')return {status:'blocked',waitReason:{code:'thread_missing',message:'Assigned member thread must be replaced before dispatch',relatedIds:[member.id]}};
  if(member.status==='busy')return {status:'blocked',waitReason:{code:'member_busy',message:'Assigned member already owns active work',relatedIds:[member.id]}};
  return {status:'pending',waitReason:null};
}
function createTask(state:PluginStateView,services:Services,team:Team,draft:TaskDraft,actor:Actor,temporaryIds:Map<string,string>):Task {
  validateTaskKind(draft.kind);
  const name=text(draft.name,'task name',256);const description=text(draft.description,'task description',32_768);const acceptance=validateTaskAcceptance(draft.acceptance);const priority=safeInteger(draft.priority,'priority',-1_000_000,1_000_000);
  const memberId=taskMemberId(draft);const member=resolveTaskMember(state,team,memberId);const writeResource=taskWriteResource(draft,actor);assertTaskWritePolicy(draft.kind,member,writeResource);validateTaskArtifacts(draft.inputArtifacts);
  const dependencies=resolveDependencies(state,team.id,draft.dependencies,temporaryIds);const id=temporaryIds.get(text(draft.key,'temporary task key',256));if(id===undefined)fail('validation','unknown temporary task key');
  const availability=taskAvailability(member);const task:Task={id,teamId:team.id,kind:draft.kind,name,description,acceptance,memberId,priority,dependencies,writeResource,inputArtifacts:copy(draft.inputArtifacts),status:availability.status,currentAttemptId:null,attemptIds:[],waitReason:availability.waitReason,result:null,gateId:null,reviewRoundId:null,createdAt:services.clock.now(),updatedAt:services.clock.now()};
  state.tasks.push(task);return task;
}
function hasTaskPatch(patch:TaskPatch,key:keyof TaskPatch):boolean {return Object.prototype.hasOwnProperty.call(patch,key);}
function taskHasAttemptHistory(state:PluginStateView,task:Task):boolean {
  return task.attemptIds.length>0||task.currentAttemptId!==null||state.attempts.some(attempt=>attempt.taskId===task.id);
}
function assertTaskStatusEditable(task:Task):void {
  if(!['pending','ready','blocked','waiting_decision'].includes(task.status))fail('invalid_state','task is not an editable pending task');
}
function assertTaskEditable(state:PluginStateView,team:Team,task:Task):void {
  if(task.teamId!==team.id)fail('not_found','task not found');
  if(taskHasAttemptHistory(state,task))fail('invalid_state','reserved or previously attempted tasks cannot be edited');
  assertTaskStatusEditable(task);
}
function applyTaskDescriptionPatch(task:Task,patch:TaskPatch,has:(key:keyof TaskPatch)=>boolean):void {
  if(has('name'))task.name=text(patch.name,'task name',256);
  if(has('description'))task.description=text(patch.description,'task description',32_768);
  if(has('acceptance')){if(!Array.isArray(patch.acceptance)||patch.acceptance.length===0)fail('validation','task acceptance must contain at least one criterion');task.acceptance=patch.acceptance.map(item=>text(item,'acceptance criterion',2048));}
  if(has('priority'))task.priority=safeInteger(patch.priority,'priority',-1_000_000,1_000_000);
}
function patchedMemberId(task:Task,patch:TaskPatch,has:(key:keyof TaskPatch)=>boolean):string|null {
  return has('memberId')?(patch.memberId===null?null:text(patch.memberId,'memberId',256)):task.memberId;
}
function patchedWriteResource(task:Task,patch:TaskPatch,actor:Actor,has:(key:keyof TaskPatch)=>boolean):string|null {
  return has('writeResource')?(patch.writeResource===null?null:normalizeResource(text(patch.writeResource,'writeResource',4096),actor)):task.writeResource;
}
function reviewGateForPatch(state:PluginStateView,team:Team,task:Task):ReviewGate|undefined {
  const gate=task.kind==='review'&&task.gateId!==null?state.gates.find(item=>item.id===task.gateId&&item.teamId===team.id):undefined;
  if(task.kind==='review'&&task.gateId!==null&&gate===undefined)fail('invalid_state','review task gate is missing');
  return gate;
}
function assertReviewPatch(gate:ReviewGate|undefined,patch:TaskPatch,member:Member|null,has:(key:keyof TaskPatch)=>boolean):void {
  if(gate===undefined)return;
  if(has('inputArtifacts'))fail('invalid_state','review input is controlled by the immutable review report');
  if(member===null||member.id===gate.originalMemberId||member.status==='retired'||member.status==='missing')fail('forbidden','reviewer must remain independent and available');
}
function patchedDependencies(state:PluginStateView,team:Team,task:Task,patch:TaskPatch,temporaryIds:Map<string,string>,has:(key:keyof TaskPatch)=>boolean):Dependency[] {
  return has('dependencies')?resolveDependencies(state,team.id,patch.dependencies!,temporaryIds):task.dependencies;
}
function assertReviewDependency(gate:ReviewGate|undefined,dependencies:Dependency[],has:(key:keyof TaskPatch)=>boolean):void {
  if(gate!==undefined&&has('dependencies')&&!dependencies.some(item=>item.kind==='task'&&item.id===gate.implementationTaskId))fail('invalid_state','review must retain its implementation dependency');
}
function bindTaskMember(task:Task,memberId:string|null,gate:ReviewGate|undefined):void {
  task.memberId=memberId;if(gate!==undefined)gate.reviewerId=memberId!;
}
function memberWaitReason(member:Member|null):Task['waitReason'] {
  if(member===null)return {code:'unassigned',message:'Choose an assignee before dispatch',relatedIds:[]};
  if(member.status==='missing')return {code:'thread_missing',message:'Assigned member thread must be replaced before dispatch',relatedIds:[member.id]};
  if(member.status==='busy')return {code:'member_busy',message:'Assigned member already owns active work',relatedIds:[member.id]};
  return null;
}
function setMemberAvailability(task:Task,member:Member|null):void {
  const reason=memberWaitReason(member);if(reason!==null){task.status='blocked';task.waitReason=reason;return;}
  if(task.waitReason?.code==='unassigned'||task.waitReason?.code==='thread_missing'||task.waitReason?.code==='member_busy'){task.status='pending';task.waitReason=null;}
}
function applyTaskMemberPatch(task:Task,memberId:string|null,member:Member|null,gate:ReviewGate|undefined):void {
  bindTaskMember(task,memberId,gate);setMemberAvailability(task,member);
}
function applyTaskArtifactPatch(task:Task,patch:TaskPatch,has:(key:keyof TaskPatch)=>boolean):void {
  if(!has('inputArtifacts'))return;
  if(!Array.isArray(patch.inputArtifacts))fail('validation','inputArtifacts must be an array');
  patch.inputArtifacts.forEach(validateArtifact);task.inputArtifacts=copy(patch.inputArtifacts);
}
function applyPatch(state:PluginStateView,team:Team,task:Task,patch:TaskPatch,actor:Actor,temporaryIds:Map<string,string>,now:number):void {
  assertTaskEditable(state,team,task);const has=(key:keyof TaskPatch):boolean=>hasTaskPatch(patch,key);
  if(Object.keys(patch).length===1)fail('validation','task patch is empty');
  applyTaskDescriptionPatch(task,patch,has);
  const memberId=patchedMemberId(task,patch,has);const resource=patchedWriteResource(task,patch,actor,has);const member=resolveTaskMember(state,team,memberId);assertTaskWritePolicy(task.kind,member,resource);
  const gate=reviewGateForPatch(state,team,task);assertReviewPatch(gate,patch,member,has);
  const dependencies=patchedDependencies(state,team,task,patch,temporaryIds,has);assertReviewDependency(gate,dependencies,has);
  if(has('memberId'))applyTaskMemberPatch(task,memberId,member,gate);
  if(has('writeResource'))task.writeResource=resource;
  applyTaskArtifactPatch(task,patch,has);if(has('dependencies'))task.dependencies=dependencies;
  task.updatedAt=now;
}
function validatePlanArrayShape(input:CommandInputs['plan.apply']):void {
  if(!Array.isArray(input.add)||!Array.isArray(input.update)||(input.reviewChains!==undefined&&!Array.isArray(input.reviewChains)))fail('validation','plan additions, updates, and reviewChains must be arrays');
}
function assertPlanHasChanges(input:CommandInputs['plan.apply']):void {
  if(input.add.length===0&&input.update.length===0&&(input.reviewChains??[]).length===0)fail('validation','plan.apply requires at least one change');
}
function validatePlanInput(input:CommandInputs['plan.apply']):void {
  validatePlanArrayShape(input);assertPlanHasChanges(input);
}
function validateTemporaryTaskKeys(state:PluginStateView,team:Team,drafts:TaskDraft[]):void {
  const keys=new Set<string>();
  for(const draft of drafts){const key=text(draft.key,'temporary task key',256);if(keys.has(key)||state.tasks.some(task=>task.id===key&&task.teamId===team.id))fail('conflict','temporary task key is duplicated or shadows an existing id');keys.add(key);}
}
function allocateTemporaryTaskIds(services:Services,state:PluginStateView,drafts:TaskDraft[]):Map<string,string> {
  const ids=new Map<string,string>();
  for(const draft of drafts){const key=text(draft.key,'temporary task key',256);const id=services.ids.next('task');if(state.tasks.some(task=>task.id===id))fail('conflict','generated task id is not unique');ids.set(key,id);}
  return ids;
}
function createPlanTasks(state:PluginStateView,services:Services,team:Team,drafts:TaskDraft[],actor:Actor,ids:Map<string,string>):void {
  for(const draft of drafts)createTask(state,services,team,draft,actor,ids);
}
function applyOneTaskUpdate(state:PluginStateView,services:Services,team:Team,patch:TaskPatch,actor:Actor,ids:Map<string,string>,seen:Set<string>):void {
  const id=text(patch.taskId,'taskId',256);if(seen.has(id))fail('validation','a task can only be updated once per plan');seen.add(id);
  const task=state.tasks.find(candidate=>candidate.id===id&&candidate.teamId===team.id);if(task===undefined)fail('not_found','task not found');
  applyPatch(state,team,task,patch,actor,ids,services.clock.now());
}
function applyPlanUpdates(state:PluginStateView,services:Services,team:Team,patches:TaskPatch[],actor:Actor,ids:Map<string,string>):void {
  const seen=new Set<string>();for(const patch of patches)applyOneTaskUpdate(state,services,team,patch,actor,ids,seen);
}
function reviewImplementation(state:PluginStateView,team:Team,chain:NonNullable<CommandInputs['plan.apply']['reviewChains']>[number],ids:Map<string,string>,reviewed:Set<string>):Task {
  const key=text(chain.implementationKey,'implementationKey',256);const implementationId=ids.get(key)??key;const implementation=state.tasks.find(task=>task.id===implementationId&&task.teamId===team.id);
  if(implementation===undefined||implementation.kind!=='implementation'||implementation.memberId===null)fail('validation','review chain requires an implementation task with an assigned executor');
  if(reviewed.has(implementation.id)||implementation.gateId!==null)fail('conflict','implementation task already has a review chain');reviewed.add(implementation.id);return implementation;
}
function reviewAssignee(state:PluginStateView,team:Team,implementation:Task,chain:NonNullable<CommandInputs['plan.apply']['reviewChains']>[number]):Member {
  const reviewer=getMember(state,team.id,text(chain.reviewerId,'reviewerId',256));
  if(reviewer.id===implementation.memberId||reviewer.permissionMode!=='read'||reviewer.status==='retired'||reviewer.status==='missing')fail('forbidden','reviewer must be a distinct available read-only member');
  return reviewer;
}
function makeReviewGate(team:Team,implementation:Task,reviewer:Member,gateId:string,roundId:string,maxRepairRounds:number):ReviewGate {
  return {id:gateId,teamId:team.id,implementationTaskId:implementation.id,originalMemberId:implementation.memberId!,reviewerId:reviewer.id,status:'waiting',currentRoundId:roundId,maxRepairRounds};
}
function makeReviewRound(team:Team,implementation:Task,gateId:string,roundId:string,reviewTaskId:string,artifact:Artifact|null):ReviewRound {
  return {id:roundId,teamId:team.id,gateId,number:1,implementationTaskId:implementation.id,reviewTaskId,repairTaskId:null,artifact:artifact===null?null:copy(artifact),verdict:null,findings:[],nextRoundId:null};
}
function reviewAvailability(implementation:Task,artifact:Artifact|null):Pick<Task,'inputArtifacts'|'status'|'waitReason'> {
  return artifact===null?{inputArtifacts:[],status:'blocked',waitReason:{code:'review_input',message:'Waiting for the implementation result artifact',relatedIds:[implementation.id]}}:{inputArtifacts:[copy(artifact)],status:'pending',waitReason:null};
}
function makeReviewTask(services:Services,team:Team,implementation:Task,reviewer:Member,gateId:string,roundId:string,reviewTaskId:string,artifact:Artifact|null):Task {
  const availability=reviewAvailability(implementation,artifact);
  return {id:reviewTaskId,teamId:team.id,kind:'review',name:'Review: '+implementation.name,description:'Independently review the immutable result of '+implementation.name,acceptance:['Return an approved, changes_requested, or needs_decision review verdict.'],memberId:reviewer.id,priority:implementation.priority,dependencies:[{kind:'task',id:implementation.id}],writeResource:null,inputArtifacts:availability.inputArtifacts,status:availability.status,currentAttemptId:null,attemptIds:[],waitReason:availability.waitReason,result:null,gateId,reviewRoundId:roundId,createdAt:services.clock.now(),updatedAt:services.clock.now()};
}
function applyReviewChain(state:PluginStateView,services:Services,team:Team,chain:NonNullable<CommandInputs['plan.apply']['reviewChains']>[number],ids:Map<string,string>,reviewed:Set<string>,proofs:PrivateProofTransaction,actor:Actor):void {
  const implementation=reviewImplementation(state,team,chain,ids,reviewed);const reviewer=reviewAssignee(state,team,implementation,chain);
  const maxRepairRounds=chain.maxRepairRounds===undefined?team.limits.repairRounds:safeInteger(chain.maxRepairRounds,'maxRepairRounds',0,team.limits.repairRounds);
  const gateId=services.ids.next('gate');const roundId=services.ids.next('round');const reviewTaskId=services.ids.next('task');const artifact=implementation.result?.artifact??null;
  const gate=makeReviewGate(team,implementation,reviewer,gateId,roundId,maxRepairRounds);const round=makeReviewRound(team,implementation,gateId,roundId,reviewTaskId,artifact);const reviewTask=makeReviewTask(services,team,implementation,reviewer,gateId,roundId,reviewTaskId,artifact);
  implementation.gateId=gateId;implementation.reviewRoundId=roundId;implementation.updatedAt=services.clock.now();state.gates.push(gate);state.rounds.push(round);state.tasks.push(reviewTask);
  recordSourceAttachment(state,proofs,implementation,gate,round,actor,team.planVersion);
}
function applyReviewChains(state:PluginStateView,services:Services,team:Team,chains:CommandInputs['plan.apply']['reviewChains'],ids:Map<string,string>,proofs:PrivateProofTransaction,actor:Actor):void {
  const reviewed=new Set<string>();for(const chain of chains??[])applyReviewChain(state,services,team,chain,ids,reviewed,proofs,actor);
}
function applyPlan(services:Services,actor:Actor,input:CommandInputs['plan.apply']):unknown {
  return mutate(services,actor,'plan.apply',input,(state,team,proofs)=>{
    validatePlanInput(input);validateTemporaryTaskKeys(state,team,input.add);
    const temporaryIds=allocateTemporaryTaskIds(services,state,input.add);
    createPlanTasks(state,services,team,input.add,actor,temporaryIds);applyPlanUpdates(state,services,team,input.update,actor,temporaryIds);
    applyReviewChains(state,services,team,input.reviewChains,temporaryIds,proofs,actor);assertAcyclic(state,team.id);
    appendEvent(services,state,team.id,team.id,null,'plan.applied','Plan changed');
    return {teamId:team.id,planVersion:team.planVersion,taskIds:Object.fromEntries(temporaryIds)};
  },{planChange:true,mutablePlan:true});
}
function memberResult(member:Member,team:Team):{member:Member;planVersion:number}{return {member:copy(member),planVersion:team.planVersion};}
function teamMutate(services:Services,actor:Actor,command:CommandName,input:Mutation,transition:(state:PluginStateView,team:Team)=>Team,options:{allowStopping?:boolean}={}):Team {
  return mutate(services,actor,command,input,(state,team)=>transition(state,team),{allowStopping:options.allowStopping});
}
function teamCreate(services:Services,actor:Actor,input:CommandInputs['team.create']):Team {
  const key=validateRequestKey(input.requestKey);requireCreation(actor,input);const name=text(input.name,'team name',256);const limits=validateLimits(input.limits);const notifications=input.notifications??{steer:false};
  if(typeof notifications.steer!=='boolean')fail('validation','notifications.steer must be a boolean');
  return services.repository.transaction(state=>{
    const scope=receiptScope('team.create',input.projectId,actor);const hash=payloadHash(input);const prior=replay<Team>(state,key,scope,hash);if(prior.found)return prior.result;
    const now=services.clock.now();const team:Team={id:services.ids.next('team'),name,projectId:input.projectId,originThreadId:input.originThreadId,createdBy:actor.userId,environmentId:input.environmentId,status:'draft',planVersion:1,createdAt:now,updatedAt:now,limits,notifications:copy(notifications)};
    if(state.teams.some(item=>item.id===team.id))fail('conflict','generated team id is not unique');state.teams.push(team);appendEvent(services,state,team.id,team.id,null,'team.created','Team created');saveReceipt(state,key,scope,hash,team);return copy(team);
  });
}
type TeamListCursor={createdAt:number;id:string};
function encodeOpaqueCursor(value:unknown):string{return Buffer.from(JSON.stringify(value)).toString('base64url');}
function assertOpaqueCursorEncoding(value:string,label:string):void {
  if(value.length===0||value.length>PANEL_CURSOR_MAX_CHARS||!/^[A-Za-z0-9_-]+$/.test(value))fail('validation','invalid '+label+' cursor');
}
function parseOpaqueCursorJson(bytes:Buffer,label:string):Record<string,unknown> {
  let decoded:unknown;try{decoded=JSON.parse(bytes.toString('utf8'));}catch{fail('validation','invalid '+label+' cursor');}
  if(decoded===null||typeof decoded!=='object'||Array.isArray(decoded))fail('validation','invalid '+label+' cursor');return decoded as Record<string,unknown>;
}
function decodeOpaqueCursor(value:string,label:string):Record<string,unknown> {
  assertOpaqueCursorEncoding(value,label);const bytes=Buffer.from(value,'base64url');if(bytes.toString('base64url')!==value)fail('validation','invalid '+label+' cursor');return parseOpaqueCursorJson(bytes,label);
}
function assertTeamEnumerationRole(actor:Actor):void {
  if(actor.kind==='worker')fail('forbidden','workers cannot enumerate teams');
}
function assertTeamListProject(actor:Actor,input:CommandInputs['team.list']):void {
  if(input.projectId!==actor.projectId)fail('not_found','project not found');
}
function assertCaptainListThread(actor:Actor):void {
  if(actor.kind==='captain'&&actor.threadId===null)fail('forbidden','captain thread is not available');
}
function validateArchivedFilter(input:CommandInputs['team.list']):void {
  if(input.archived!==undefined&&typeof input.archived!=='boolean')fail('validation','archived must be a boolean');
}
function validateTeamListAccess(actor:Actor,input:CommandInputs['team.list']):void {
  assertTeamEnumerationRole(actor);assertTeamListProject(actor,input);assertCaptainListThread(actor);validateArchivedFilter(input);
}
function teamListCursorScope(actor:Actor,projectId:string,archived:boolean):string {
  const captainThread=actor.kind==='captain'?actor.threadId:null;return createHash('sha256').update(JSON.stringify([actor.kind,actor.userId,actor.projectId,projectId,archived,captainThread])).digest('hex');
}
function teamListCursorPosition(cursor:Record<string,unknown>):TeamListCursor {
  if(!Number.isSafeInteger(cursor.createdAt)||typeof cursor.id!=='string'||cursor.id.length===0||cursor.id.length>256)fail('validation','invalid team-list cursor');
  return {createdAt:cursor.createdAt as number,id:cursor.id};
}
function decodeTeamListCursor(value:string|undefined,scope:string):TeamListCursor|null {
  if(value===undefined)return null;const cursor=decodeOpaqueCursor(value,'team-list');const keys=Object.keys(cursor).sort().join(',');
  if(keys==='createdAt,id')return teamListCursorPosition(cursor);
  if(keys!=='createdAt,id,scope,version'||cursor.version!==2)fail('validation','invalid team-list cursor');
  if(typeof cursor.scope!=='string'||!/^[a-f0-9]{64}$/.test(cursor.scope))fail('validation','invalid team-list cursor scope');
  if(cursor.scope!==scope)fail('conflict','team-list cursor scope does not match request',{reason:'cursor_scope_mismatch'});
  return teamListCursorPosition(cursor);
}
function visibleTeams(state:PluginStateView,actor:Actor,input:CommandInputs['team.list'],archived:boolean):Team[] {
  return state.teams.filter(team=>canRead(team,actor)&&(team.status==='archived')===archived).sort((a,b)=>b.createdAt-a.createdAt||a.id.localeCompare(b.id));
}
function teamsAfterCursor(teams:Team[],cursor:TeamListCursor|null):Team[] {
  return cursor===null?teams:teams.filter(team=>team.createdAt<cursor.createdAt||(team.createdAt===cursor.createdAt&&team.id>cursor.id));
}
function teamListNextCursor(teams:Team[],items:Team[],limit:number,scope:string):string|null {
  const last=items.at(-1);return teams.length>limit&&last!==undefined?encodeOpaqueCursor({version:2,scope,createdAt:last.createdAt,id:last.id}):null;
}
function teamList(state:PluginStateView,actor:Actor,input:CommandInputs['team.list']):Page<Team> {
  validateTeamListAccess(actor,input);const limit=input.limit===undefined?50:safeInteger(input.limit,'limit',1,100);const archived=input.archived??false;const scope=teamListCursorScope(actor,input.projectId,archived);const cursor=decodeTeamListCursor(input.cursor,scope);
  const after=teamsAfterCursor(visibleTeams(state,actor,input,archived),cursor);const items=after.slice(0,limit);
  return {items:copy(items),nextCursor:teamListNextCursor(after,items,limit,scope)};
}
function panelVersion(state:PluginStateView,team:Team):PanelVersion {
  return {planVersion:team.planVersion,eventCursor:state.events.reduce((cursor,event)=>event.teamId===team.id?Math.max(cursor,event.sequence):cursor,0)};
}
function validatePanelVersion(value:unknown):PanelVersion {
  if(value===null||typeof value!=='object'||Array.isArray(value))fail('validation','panel version must be an object');const version=value as Record<string,unknown>;
  if(Object.keys(version).sort().join(',')!=='eventCursor,planVersion')fail('validation','panel version has unknown fields');
  return {planVersion:safeInteger(version.planVersion,'version.planVersion'),eventCursor:safeInteger(version.eventCursor,'version.eventCursor')};
}
function assertPanelVersion(expected:unknown,current:PanelVersion):void {
  const version=validatePanelVersion(expected);if(version.planVersion!==current.planVersion||version.eventCursor!==current.eventCursor)fail('conflict','panel snapshot changed',{reason:'snapshot_changed',version:{planVersion:current.planVersion,eventCursor:current.eventCursor}});
}
function panelPreview(value:string):{text:string;truncated:boolean} {
  let end=0;let count=0;for(const character of value){if(count===PANEL_SUMMARY_PREVIEW_MAX_CHARS)return {text:value.slice(0,end),truncated:true};end+=character.length;count+=1;}return {text:value,truncated:false};
}
function taskSummary(task:Task,attemptCount=task.attemptIds.length):TaskSummary {
  return {id:task.id,kind:task.kind,name:task.name,status:task.status,memberId:task.memberId,priority:task.priority,currentAttemptId:task.currentAttemptId,waitReasonCode:taskWaitReasonCode(task),dependencyCount:task.dependencies.length,attemptCount,gateId:task.gateId,reviewRoundId:task.reviewRoundId,resultOutcome:task.result?.outcome??null,reviewVerdict:task.result?.verdict??null,updatedAt:task.updatedAt};
}
function memberSummary(member:Member):MemberSummary {
  return {id:member.id,name:member.name,role:member.role,model:member.model,reasoning:member.reasoning,status:member.status,permissionMode:member.permissionMode,threadId:member.threadId,sessionCount:member.sessionHistory.length};
}
function decisionSummary(decision:Decision):DecisionSummary {
  const preview=panelPreview(decision.question);return {id:decision.id,taskId:decision.taskId,memberId:decision.memberId,status:decision.status,questionPreview:preview.text,hasDetails:preview.truncated||decision.reason.length>0||decision.options.length>0,createdAt:decision.createdAt,answeredAt:decision.answeredAt};
}
function eventSummary(event:TeamEvent):TeamEventSummary {
  const preview=panelPreview(event.summary);return {id:event.id,sequence:event.sequence,subjectId:event.subjectId,memberId:event.memberId,type:event.type,summaryPreview:preview.text,summaryTruncated:preview.truncated,createdAt:event.createdAt};
}
function gateSummary(state:PluginStateView,gate:ReviewGate):ReviewGateSummary {
  return {id:gate.id,implementationTaskId:gate.implementationTaskId,reviewerId:gate.reviewerId,status:gate.status,currentRoundId:gate.currentRoundId,maxRepairRounds:gate.maxRepairRounds,repairRoundCount:state.tasks.filter(task=>task.teamId===gate.teamId&&task.gateId===gate.id&&task.kind==='repair').length};
}
function roundSummary(round:ReviewRound):ReviewRoundSummary {
  return {id:round.id,gateId:round.gateId,number:round.number,implementationTaskId:round.implementationTaskId,reviewTaskId:round.reviewTaskId,repairTaskId:round.repairTaskId,verdict:round.verdict,hasArtifact:round.artifact!==null,findingsCount:round.findings.length};
}
function attemptSummary(attempt:Attempt):AttemptSummary {
  return {id:attempt.id,taskId:attempt.taskId,memberId:attempt.memberId,number:attempt.number,origin:attempt.origin,status:attempt.status,threadId:attempt.threadId,createdAt:attempt.createdAt,sentAt:attempt.sentAt,finishedAt:attempt.finishedAt,turnEnded:attempt.turnEnded,occupancyReleased:attempt.executionRelease!==undefined,hasSnapshot:attempt.snapshot.text.length>0,hasResult:attempt.result!==null,hasError:attempt.error!==null};
}
function outboxSummary(item:Outbox):OutboxSummary {
  return {id:item.id,kind:item.kind,recipientId:item.recipientId,taskId:item.taskId??null,attemptId:item.attemptId,eventId:item.eventId,status:item.status,threadId:item.threadId,createdAt:item.createdAt,hasText:item.text.length>0,hasError:item.error!==null};
}
function dependencySummaries(tasks:Task[]):DependencyEdgeSummary[] {
  return tasks.flatMap(task=>task.dependencies.map((dependency,index)=>({taskId:task.id,kind:dependency.kind,dependencyId:dependency.id,index})));
}
function sortPanelItems<T>(items:T[],key:(item:T)=>string):T[] {
  return items.sort((left,right)=>key(left)<key(right)?-1:key(left)>key(right)?1:0);
}
function panelCursorOwner(actor:Actor):string {
  return createHash('sha256').update(JSON.stringify([actor.kind,actor.userId,actor.projectId,actor.threadId])).digest('hex');
}
type PanelCursorContext={teamId:string;version:PanelVersion;owner:string;resource:PanelPageResource;parentId:string|null;field:string|null};
function panelCursorContext(actor:Actor,teamId:string,version:PanelVersion,resource:PanelPageResource,parentId:string|null=null,field:string|null=null):PanelCursorContext {
  return {teamId,version,owner:panelCursorOwner(actor),resource,parentId,field};
}
function panelCursorHeader(context:PanelCursorContext):Record<string,unknown> {
  return {cursorVersion:2,teamId:context.teamId,version:context.version,owner:context.owner,resource:context.resource,parentId:context.parentId,field:context.field};
}
function panelKeyCursor(context:PanelCursorContext,lastKey:string):string {
  return encodeOpaqueCursor({...panelCursorHeader(context),kind:'items',lastKey});
}
type PanelItemCursor={lastKey:string};type PanelTextCursor={offsetBytes:number};
function assertPanelCursorShape(cursor:Record<string,unknown>,context:PanelCursorContext,kind:'items'|'text'):void {
  const positionField=kind==='items'?'lastKey':'offsetBytes';const expectedKeys=[...Object.keys(panelCursorHeader(context)),'kind',positionField].sort().join(',');
  if(Object.keys(cursor).sort().join(',')!==expectedKeys||cursor.cursorVersion!==2||cursor.kind!==kind)fail('validation','invalid panel page cursor');
}
function panelCursorMatches(cursor:Record<string,unknown>,context:PanelCursorContext):boolean {
  const version=validatePanelVersion(cursor.version);return cursor.teamId===context.teamId&&cursor.owner===context.owner&&cursor.resource===context.resource&&cursor.parentId===context.parentId&&cursor.field===context.field&&version.planVersion===context.version.planVersion&&version.eventCursor===context.version.eventCursor;
}
function panelItemCursorPosition(cursor:Record<string,unknown>):PanelItemCursor {
  if(typeof cursor.lastKey!=='string'||cursor.lastKey.length===0||cursor.lastKey.length>1024)fail('validation','invalid panel page key');return {lastKey:cursor.lastKey};
}
function panelTextCursorPosition(cursor:Record<string,unknown>):PanelTextCursor {return {offsetBytes:safeInteger(cursor.offsetBytes,'cursor.offsetBytes')};}
function decodePanelCursor(value:string|undefined,context:PanelCursorContext,kind:'items'):PanelItemCursor|null;
function decodePanelCursor(value:string|undefined,context:PanelCursorContext,kind:'text'):PanelTextCursor|null;
function decodePanelCursor(value:string|undefined,context:PanelCursorContext,kind:'items'|'text'):PanelItemCursor|PanelTextCursor|null {
  if(value===undefined)return null;const cursor=decodeOpaqueCursor(value,'panel-page');assertPanelCursorShape(cursor,context,kind);
  if(!panelCursorMatches(cursor,context))fail('conflict','panel page cursor scope does not match request',{reason:'cursor_scope_mismatch'});
  return kind==='items'?panelItemCursorPosition(cursor):panelTextCursorPosition(cursor);
}
function panelTextCursor(context:PanelCursorContext,offsetBytes:number):string {
  return encodeOpaqueCursor({...panelCursorHeader(context),kind:'text',offsetBytes});
}
function panelPageLimit(value:number|undefined,max:number):number {
  return value===undefined?PANEL_PAGE_DEFAULT_LIMIT:safeInteger(value,'limit',1,max);
}
function boundedPanelPage<T,R extends PanelPageResource>(page:PanelPage<T,R>):PanelPage<T,R> {
  const bytes=Buffer.byteLength(JSON.stringify(page),'utf8');if(bytes>PANEL_PAGE_MAX_BYTES)fail('limit','panel page exceeds its size target',{bytes,maxBytes:PANEL_PAGE_MAX_BYTES});return copy(page);
}
function panelItemsPage<T,R extends PanelPageResource>(resource:R,version:PanelVersion,context:PanelCursorContext,items:T[],total:number,limit:number,cursor:string|undefined,key:(item:T)=>string):PanelPage<T,R> {
  const position=decodePanelCursor(cursor,context,'items');const after=position===null?items:items.filter(item=>key(item)>position.lastKey);const selected:T[]=[];
  for(const item of after.slice(0,limit)){const candidate=[...selected,item];const more=after.length>candidate.length;const nextCursor=more?panelKeyCursor(context,key(item)):null;
    const candidatePage:PanelPage<T,R>={resource,version,items:candidate,total,nextCursor};if(Buffer.byteLength(JSON.stringify(candidatePage),'utf8')>PANEL_PAGE_MAX_BYTES){if(selected.length===0)fail('limit','panel item exceeds the page size target',{resource,maxBytes:PANEL_PAGE_MAX_BYTES});break;}selected.push(item);
  }
  const last=selected.at(-1);const nextCursor=after.length>selected.length&&last!==undefined?panelKeyCursor(context,key(last)):null;return boundedPanelPage({resource,version,items:selected,total,nextCursor});
}
function isWellFormedUtf16(value:string):boolean {
  for(let index=0;index<value.length;index+=1){const unit=value.charCodeAt(index);if(unit>=0xd800&&unit<=0xdbff){const next=value.charCodeAt(index+1);if(!(next>=0xdc00&&next<=0xdfff))return false;index+=1;}else if(unit>=0xdc00&&unit<=0xdfff)return false;}return true;
}
function assertPanelTextOffset(bytes:Buffer,offset:number,cursor:string|undefined):void {
  if(offset>bytes.length)fail('validation','invalid panel text cursor offset');if(offset>0&&offset<bytes.length&&(bytes[offset]!&0xc0)===0x80)fail('validation','invalid panel text cursor offset');if(cursor!==undefined&&offset===bytes.length&&bytes.length>0)fail('validation','invalid panel text cursor offset');
}
function panelTextBoundaryAtOrBefore(bytes:Buffer,offset:number,position:number):number {
  let end=Math.min(position,bytes.length);while(end>offset&&end<bytes.length&&(bytes[end]!&0xc0)===0x80)end-=1;return end;
}
function panelTextChunkEnd(bytes:Buffer,offset:number):number {
  const end=panelTextBoundaryAtOrBefore(bytes,offset,offset+PANEL_TEXT_CHUNK_MAX_BYTES);if(end===offset&&offset<bytes.length)fail('limit','panel text code point exceeds chunk size');return end;
}
function panelTextValue(value:string,context:PanelCursorContext,cursor:string|undefined,serializedPageBytes:(chunk:PanelTextChunk,nextCursor:string|null)=>number):{chunk:PanelTextChunk;nextCursor:string|null} {
  if(!isWellFormedUtf16(value))fail('validation','panel text contains malformed Unicode');const bytes=Buffer.from(value,'utf8');const position=decodePanelCursor(cursor,context,'text');const offset=position===null?0:position.offsetBytes;assertPanelTextOffset(bytes,offset,cursor);
  const candidate=(end:number)=>{const chunk={text:bytes.subarray(offset,end).toString('utf8'),offsetBytes:offset,totalBytes:bytes.length};return {chunk,nextCursor:end<bytes.length?panelTextCursor(context,end):null};};
  const maxEnd=panelTextChunkEnd(bytes,offset);const maximum=candidate(maxEnd);if(serializedPageBytes(maximum.chunk,maximum.nextCursor)<=PANEL_PAGE_MAX_BYTES)return maximum;
  let low=offset+1;let high=maxEnd-1;let best:{chunk:PanelTextChunk;nextCursor:string|null}|null=null;
  while(low<=high){const middle=low+Math.floor((high-low)/2);const end=panelTextBoundaryAtOrBefore(bytes,offset,middle);if(end<=offset){low=middle+1;continue;}const current=candidate(end);
    // Advance the probe midpoint: end may round back to low - 1 when middle is a continuation byte.
    if(serializedPageBytes(current.chunk,current.nextCursor)<=PANEL_PAGE_MAX_BYTES){best=current;low=middle+1;}else high=end-1;
  }
  if(best===null)fail('limit','panel text cannot fit within serialized page budget',{maxBytes:PANEL_PAGE_MAX_BYTES});return best;
}
function panelTextPage<R extends PanelPageResource>(resource:R,version:PanelVersion,context:PanelCursorContext,cursor:string|undefined,value:string,item:(chunk:PanelTextChunk)=>PanelPageItemMap[R]):PanelPage<PanelPageItemMap[R],R> {
  const result=panelTextValue(value,context,cursor,(chunk,nextCursor)=>{const page:PanelPage<PanelPageItemMap[R],R>={resource,version,items:[item(chunk)],total:1,nextCursor};return Buffer.byteLength(JSON.stringify(page),'utf8');});return boundedPanelPage({resource,version,items:[item(result.chunk)],total:1,nextCursor:result.nextCursor});
}
function panelScalarPage<R extends PanelPageResource>(resource:R,version:PanelVersion,context:PanelCursorContext,cursor:string|undefined,item:PanelPageItemMap[R]):PanelPage<PanelPageItemMap[R],R> {
  return panelItemsPage(resource,version,context,[item],1,1,cursor,()=> '0');
}

function panelSnapshotPage<T,R extends PanelPageResource>(items:T[],resource:R,key:(item:T)=>string,actor:Actor,teamId:string,version:PanelVersion,field:string|null=null):{items:T[];total:number;nextCursor:string|null} {
  const context=panelCursorContext(actor,teamId,version,resource,null,field);const selected=items.slice(0,PANEL_SNAPSHOT_PAGE_SIZE);const last=selected.at(-1);const nextCursor=items.length>selected.length&&last!==undefined?panelKeyCursor(context,key(last)):null;return {items:selected,total:items.length,nextCursor};
}
function panelCounts(state:PluginStateView,team:Team,tasks:Task[],members:Member[],attempts:Attempt[],events:TeamEvent[],decisions:Decision[],gates:ReviewGate[],rounds:ReviewRound[],outbox:Outbox[]):PanelCounts {
  return {members:members.length,tasks:tasks.length,dependencyEdges:tasks.reduce((count,task)=>count+task.dependencies.length,0),attempts:attempts.length,events:events.length,decisions:decisions.length,gates:gates.length,rounds:rounds.length,outbox:outbox.length,messages:state.messages.filter(message=>message.teamId===team.id).length};
}
function taskResultDetails(result:Task['result']):{evidence:string[];checks:NonNullable<Task['result']>['checks'];findings:NonNullable<NonNullable<Task['result']>['findings']>} {
  if(result===null)return {evidence:[],checks:[],findings:[]};return {evidence:result.evidence,checks:result.checks,findings:result.findings??[]};
}
function taskResultSummaryText(result:Task['result']):string {return result===null?'':result.summary;}
function taskResultArtifact(result:Task['result']):Artifact|null {return result===null?null:result.artifact??null;}
function taskWaitReasonCode(task:Task):NonNullable<Task['waitReason']>['code']|null {const reason=task.waitReason;return reason===null?null:reason.code;}
function taskWaitReasonMessage(task:Task):string {const reason=task.waitReason;return reason===null?'':reason.message;}
function taskWaitReasonIds(task:Task):string[] {const reason=task.waitReason;return reason===null?[]:reason.relatedIds;}
function taskAttemptCount(state:PluginStateView,task:Task,memberId?:string):number {return state.attempts.filter(attempt=>attempt.teamId===task.teamId&&attempt.taskId===task.id&&(memberId===undefined||attempt.memberId===memberId)).length;}
function taskPanelCounts(state:PluginStateView,task:Task,memberId?:string):TaskPanelCounts {
  const result=taskResultDetails(task.result);return {acceptance:task.acceptance.length,dependencies:task.dependencies.length,inputArtifacts:task.inputArtifacts.length,attempts:taskAttemptCount(state,task,memberId),waitReasonRelatedIds:taskWaitReasonIds(task).length,resultEvidence:result.evidence.length,resultChecks:result.checks.length,resultFindings:result.findings.length};
}
function panelSnapshot(state:PluginStateView,team:Team,actor:Actor,eventOrder?:'newest'):PanelSnapshot {
  const tasks=state.tasks.filter(item=>item.teamId===team.id);const members=state.members.filter(item=>item.teamId===team.id);const attempts=state.attempts.filter(item=>item.teamId===team.id);const events=state.events.filter(item=>item.teamId===team.id);
  const decisions=state.decisions.filter(item=>item.teamId===team.id);const gates=state.gates.filter(item=>item.teamId===team.id);const rounds=state.rounds.filter(item=>item.teamId===team.id);const outbox=state.outbox.filter(item=>item.teamId===team.id);const dependencies=dependencySummaries(tasks);const version=panelVersion(state,team);
  const {planVersion,...teamSummary}=team;const taskItems=sortPanelItems(tasks.map(taskSummary),item=>item.id);const memberItems=sortPanelItems(members.map(memberSummary),item=>item.id);
  const dependencyItems=sortPanelItems(dependencies,dependencyPanelKey);const gateItems=sortPanelItems(gates.map(gate=>gateSummary(state,gate)),item=>item.id);
  const decisionItems=sortPanelItems(decisions.map(decisionSummary),item=>item.id);const eventItems=sortPanelItems(events.map(eventSummary),eventOrder==='newest'?newestEventPanelKey:eventPanelKey);
  const permissions={manage:actor.kind==='user'?actor.canManage:actor.kind==='captain'&&actor.threadId===team.originThreadId};
  const snapshot:PanelSnapshot={team:teamSummary,version,counts:panelCounts(state,team,tasks,members,attempts,events,decisions,gates,rounds,outbox),
    tasks:panelSnapshotPage(taskItems,'tasks',item=>item.id,actor,team.id,version),members:panelSnapshotPage(memberItems,'members',item=>item.id,actor,team.id,version),
    dependencyEdges:panelSnapshotPage(dependencyItems,'dependencies',dependencyPanelKey,actor,team.id,version),
    gates:panelSnapshotPage(gateItems,'gates',item=>item.id,actor,team.id,version),decisions:panelSnapshotPage(decisionItems,'decisions',item=>item.id,actor,team.id,version),
    events:panelSnapshotPage(eventItems,'events',eventOrder==='newest'?newestEventPanelKey:eventPanelKey,actor,team.id,version,eventOrder??null),permissions};
  const bytes=Buffer.byteLength(JSON.stringify(snapshot),'utf8');if(bytes>PANEL_SNAPSHOT_MAX_BYTES)fail('limit','bounded panel snapshot exceeds its size target',{bytes,maxBytes:PANEL_SNAPSHOT_MAX_BYTES});return copy(snapshot);
}
function teamGet(state:PluginStateView,actor:Actor,input:CommandInputs['team.get']):PanelSnapshot {
  const team=findTeam(state,input.teamId,actor);if(actor.kind==='worker')fail('forbidden','workers cannot read full team snapshots');requireRead(team,actor);return panelSnapshot(state,team,actor,input.eventOrder);
}
function panelTask(state:PluginStateView,team:Team,taskId:string):Task {
  return requireEntity(state.tasks.find(item=>item.teamId===team.id&&item.id===taskId),'task not found');
}
function panelMember(state:PluginStateView,team:Team,memberId:string):Member {
  return requireEntity(state.members.find(item=>item.teamId===team.id&&item.id===memberId),'member not found');
}
function panelAttempt(state:PluginStateView,team:Team,attemptId:string):Attempt {
  return requireEntity(state.attempts.find(item=>item.teamId===team.id&&item.id===attemptId),'attempt not found');
}
function panelDecision(state:PluginStateView,team:Team,decisionId:string):Decision {
  return requireEntity(state.decisions.find(item=>item.teamId===team.id&&item.id===decisionId),'decision not found');
}
function panelEvent(state:PluginStateView,team:Team,eventId:string):TeamEvent {
  return requireEntity(state.events.find(item=>item.teamId===team.id&&item.id===eventId),'event not found');
}
function panelOutbox(state:PluginStateView,team:Team,outboxId:string):Outbox {
  return requireEntity(state.outbox.find(item=>item.teamId===team.id&&item.id===outboxId),'outbox item not found');
}
function panelRound(state:PluginStateView,team:Team,roundId:string):ReviewRound {
  return requireEntity(state.rounds.find(item=>item.teamId===team.id&&item.id===roundId),'review round not found');
}
function dependencyPanelKey(item:DependencyEdgeSummary):string {return item.taskId+':'+String(item.index).padStart(8,'0');}
function eventPanelKey(item:TeamEventSummary):string {return String(item.sequence).padStart(16,'0');}
function newestEventPanelKey(item:TeamEventSummary):string {return String(Number.MAX_SAFE_INTEGER-item.sequence).padStart(16,'0');}
function attemptPanelKey(item:AttemptSummary):string {return String(item.number).padStart(8,'0')+':'+item.id;}
function indexedPanelKey(item:unknown):string {if(item===null||typeof item!=='object'||!('index' in item)||typeof item.index!=='number')fail('invalid_state','panel detail item is missing its index');return String(item.index).padStart(8,'0');}
function indexedValues<F extends string,T>(field:F,values:T[]):{field:F;index:number;value:T}[]{return values.map((value,index)=>({field,index,value}));}
function authorizePanelPage(state:PluginStateView,team:Team,actor:Actor,input:PanelPageRequest):Member|null {
  if(actor.kind!=='worker'){requireRead(team,actor);return null;}const member=findWorkerMember(state,team.id,actor);
  if(input.resource==='taskDetail'||input.resource==='attempts'){if(panelTask(state,team,input.taskId).memberId!==member.id)fail('not_found','task not found');return member;}
  if(input.resource==='attemptDetail'){const attempt=panelAttempt(state,team,input.attemptId);const task=panelTask(state,team,attempt.taskId);if(task.memberId!==member.id||attempt.memberId!==member.id||attempt.taskId!==task.id)fail('not_found','attempt not found');return member;}
  fail('forbidden','workers may read only their assigned task pages');
}
function panelListPage<R extends PanelPageResource>(resource:R,actor:Actor,teamId:string,version:PanelVersion,items:PanelPageItemMap[R][],cursor:string|undefined,limitValue:number|undefined,key:(item:PanelPageItemMap[R])=>string,parentId:string|null=null,field:string|null=null,maxItems=PANEL_PAGE_MAX_ITEMS):PanelPage<PanelPageItemMap[R],R> {
  const context=panelCursorContext(actor,teamId,version,resource,parentId,field);const limit=panelPageLimit(limitValue,maxItems);return panelItemsPage(resource,version,context,items,items.length,limit,cursor,key);
}
type TaskDetailRequest=Extract<PanelPageRequest,{resource:'taskDetail'}>;
type MemberDetailRequest=Extract<PanelPageRequest,{resource:'memberDetail'}>;type AttemptDetailRequest=Extract<PanelPageRequest,{resource:'attemptDetail'}>;type DecisionDetailRequest=Extract<PanelPageRequest,{resource:'decisionDetail'}>;type EventDetailRequest=Extract<PanelPageRequest,{resource:'eventDetail'}>;type OutboxDetailRequest=Extract<PanelPageRequest,{resource:'outboxDetail'}>;type ProofDetailRequest=Extract<PanelPageRequest,{resource:'proofDetail'}>;
type TaskDetailArrayField=Extract<TaskDetailField,'acceptance'|'dependencies'|'inputArtifacts'|'waitReasonRelatedIds'|'resultEvidence'|'resultChecks'|'resultFindings'>;
type TaskDetailTextField=Extract<TaskDetailField,'description'|'waitReasonMessage'|'resultSummary'>;type TaskDetailScalarField=Exclude<TaskDetailField,TaskDetailArrayField|TaskDetailTextField>;
type TaskDetailArrayRequest=PanelPageRequest&{resource:'taskDetail';taskId:string;field:TaskDetailArrayField};type TaskDetailTextRequest=PanelPageRequest&{resource:'taskDetail';taskId:string;field:TaskDetailTextField};type TaskDetailScalarRequest=PanelPageRequest&{resource:'taskDetail';taskId:string;field:TaskDetailScalarField};
function panelDetailArrayPage<R extends PanelPageResource>(resource:R,actor:Actor,teamId:string,version:PanelVersion,parentId:string,field:string,items:PanelPageItemMap[R][],cursor:string|undefined,limit:number|undefined,key:(item:PanelPageItemMap[R])=>string):PanelPage<PanelPageItemMap[R],R> {
  return panelListPage(resource,actor,teamId,version,items,cursor,limit,key,parentId,field,PANEL_DETAIL_PAGE_MAX_ITEMS);
}
const taskDetailArrayFields=new Set<TaskDetailField>(['acceptance','dependencies','inputArtifacts','waitReasonRelatedIds','resultEvidence','resultChecks','resultFindings']);const taskDetailTextFields=new Set<TaskDetailField>(['description','waitReasonMessage','resultSummary']);const taskDetailScalarFields=new Set<TaskDetailField>(['waitReasonCode','resultArtifact','writeResource']);
function isTaskDetailArrayRequest(input:TaskDetailRequest):input is TaskDetailArrayRequest {return taskDetailArrayFields.has(input.field);}
function isTaskDetailTextRequest(input:TaskDetailRequest):input is TaskDetailTextRequest {return taskDetailTextFields.has(input.field);}
function isTaskDetailScalarRequest(input:TaskDetailRequest):input is TaskDetailScalarRequest {return taskDetailScalarFields.has(input.field);}
function taskDetailTextPage(actor:Actor,team:Team,version:PanelVersion,task:Task,input:TaskDetailTextRequest):PanelPage<PanelPageItemMap['taskDetail'],'taskDetail'> {
  const context=panelCursorContext(actor,team.id,version,'taskDetail',task.id,input.field);
  switch(input.field){
    case 'description':return panelTextPage('taskDetail',version,context,input.cursor,task.description,(chunk):TaskDetailItem=>({field:'description',value:chunk}));
    case 'waitReasonMessage':return panelTextPage('taskDetail',version,context,input.cursor,taskWaitReasonMessage(task),(chunk):TaskDetailItem=>({field:'waitReasonMessage',value:chunk}));
    case 'resultSummary':return panelTextPage('taskDetail',version,context,input.cursor,taskResultSummaryText(task.result),(chunk):TaskDetailItem=>({field:'resultSummary',value:chunk}));
    default:return fail('unsupported','unsupported task text field');
  }
}
function taskDetailArrayPage(actor:Actor,team:Team,version:PanelVersion,task:Task,input:TaskDetailArrayRequest):PanelPage<PanelPageItemMap['taskDetail'],'taskDetail'> {
  const result=taskResultDetails(task.result);
  switch(input.field){
    case 'acceptance':return panelDetailArrayPage('taskDetail',actor,team.id,version,task.id,input.field,indexedValues('acceptance',task.acceptance),input.cursor,input.limit,indexedPanelKey);
    case 'dependencies':return panelDetailArrayPage('taskDetail',actor,team.id,version,task.id,input.field,indexedValues('dependencies',task.dependencies),input.cursor,input.limit,indexedPanelKey);
    case 'inputArtifacts':return panelDetailArrayPage('taskDetail',actor,team.id,version,task.id,input.field,indexedValues('inputArtifacts',task.inputArtifacts),input.cursor,input.limit,indexedPanelKey);
    case 'waitReasonRelatedIds':return panelDetailArrayPage('taskDetail',actor,team.id,version,task.id,input.field,indexedValues('waitReasonRelatedIds',taskWaitReasonIds(task)),input.cursor,input.limit,indexedPanelKey);
    case 'resultEvidence':return panelDetailArrayPage('taskDetail',actor,team.id,version,task.id,input.field,indexedValues('resultEvidence',result.evidence),input.cursor,input.limit,indexedPanelKey);
    case 'resultChecks':return panelDetailArrayPage('taskDetail',actor,team.id,version,task.id,input.field,indexedValues('resultChecks',result.checks),input.cursor,input.limit,indexedPanelKey);
    case 'resultFindings':return panelDetailArrayPage('taskDetail',actor,team.id,version,task.id,input.field,indexedValues('resultFindings',result.findings),input.cursor,input.limit,indexedPanelKey);
    default:return fail('unsupported','unsupported task array field');
  }
}
function taskDetailScalarPage(actor:Actor,team:Team,version:PanelVersion,task:Task,input:TaskDetailScalarRequest):PanelPage<PanelPageItemMap['taskDetail'],'taskDetail'> {
  const context=panelCursorContext(actor,team.id,version,'taskDetail',task.id,input.field);
  switch(input.field){
    case 'waitReasonCode':return panelScalarPage('taskDetail',version,context,input.cursor,{field:'waitReasonCode',value:taskWaitReasonCode(task)});
    case 'resultArtifact':return panelScalarPage('taskDetail',version,context,input.cursor,{field:'resultArtifact',value:taskResultArtifact(task.result)});
    case 'writeResource':return panelScalarPage('taskDetail',version,context,input.cursor,{field:'writeResource',value:task.writeResource});
    default:return fail('unsupported','unsupported task scalar field');
  }
}
function taskDetailPage(state:PluginStateView,actor:Actor,team:Team,version:PanelVersion,input:TaskDetailRequest,worker:Member|null):PanelPage<PanelPageItemMap['taskDetail'],'taskDetail'> {
  const task=panelTask(state,team,input.taskId);if(worker!==null&&task.memberId!==worker.id)fail('not_found','task not found');
  if(isTaskDetailTextRequest(input))return taskDetailTextPage(actor,team,version,task,input);if(isTaskDetailArrayRequest(input))return taskDetailArrayPage(actor,team,version,task,input);if(isTaskDetailScalarRequest(input))return taskDetailScalarPage(actor,team,version,task,input);
  return fail('unsupported','unsupported task detail field');
}
function memberDetailPage(state:PluginStateView,actor:Actor,team:Team,version:PanelVersion,input:MemberDetailRequest):PanelPage<PanelPageItemMap['memberDetail'],'memberDetail'> {
  const member=panelMember(state,team,input.memberId);const context=panelCursorContext(actor,team.id,version,'memberDetail',member.id,input.field);
  if(input.field==='profile'){const {sessionHistory,...profile}=member;return panelScalarPage('memberDetail',version,context,input.cursor,{field:'profile',value:profile});}
  const items=indexedValues('sessionHistory',member.sessionHistory);return panelDetailArrayPage('memberDetail',actor,team.id,version,member.id,input.field,items,input.cursor,input.limit,indexedPanelKey);
}
function verifyWorkerAttempt(task:Task,attempt:Attempt,worker:Member|null):void {if(worker!==null&&(task.memberId!==worker.id||attempt.memberId!==worker.id||attempt.taskId!==task.id))fail('not_found','attempt not found');}
function attemptSnapshotPage(state:PluginStateView,team:Team,version:PanelVersion,attempt:Attempt,context:PanelCursorContext,cursor:string|undefined,worker:Member|null):PanelPage<PanelPageItemMap['attemptDetail'],'attemptDetail'> {
  const ownAttemptCount=worker===null?undefined:state.attempts.filter(item=>item.teamId===team.id&&item.taskId===attempt.taskId&&item.memberId===worker.id).length;return panelTextPage('attemptDetail',version,context,cursor,attempt.snapshot.text,(chunk):AttemptDetailItem=>({field:'snapshot',value:{task:taskSummary(attempt.snapshot.task,ownAttemptCount),member:memberSummary(attempt.snapshot.member),planVersion:attempt.snapshot.planVersion,text:chunk}}));
}
function attemptErrorText(attempt:Attempt):string {return attempt.error===null?'':attempt.error;}
function attemptResultMetaPage(version:PanelVersion,context:PanelCursorContext,cursor:string|undefined,result:Attempt['result']):PanelPage<PanelPageItemMap['attemptDetail'],'attemptDetail'> {
  if(result===null)return panelItemsPage('attemptDetail',version,context,[],0,1,cursor,()=> '0');const value={outcome:result.outcome,...(result.verdict===undefined?{}:{verdict:result.verdict}),...(result.artifact===undefined?{}:{artifact:result.artifact})};return panelScalarPage('attemptDetail',version,context,cursor,{field:'resultMeta',value});
}
function attemptDetailPage(state:PluginStateView,actor:Actor,team:Team,version:PanelVersion,input:AttemptDetailRequest,worker:Member|null):PanelPage<PanelPageItemMap['attemptDetail'],'attemptDetail'> {
  const attempt=panelAttempt(state,team,input.attemptId);const task=panelTask(state,team,attempt.taskId);verifyWorkerAttempt(task,attempt,worker);const context=panelCursorContext(actor,team.id,version,'attemptDetail',attempt.id,input.field);const result=attempt.result;const resultDetails=taskResultDetails(result);
  switch(input.field){
    case 'snapshot':return attemptSnapshotPage(state,team,version,attempt,context,input.cursor,worker);
    case 'resultMeta':return attemptResultMetaPage(version,context,input.cursor,result);
    case 'resultSummary':return panelTextPage('attemptDetail',version,context,input.cursor,taskResultSummaryText(result),(chunk):AttemptDetailItem=>({field:'resultSummary',value:chunk}));
    case 'error':return panelTextPage('attemptDetail',version,context,input.cursor,attemptErrorText(attempt),(chunk):AttemptDetailItem=>({field:'error',value:chunk}));
    case 'resultEvidence':return panelDetailArrayPage('attemptDetail',actor,team.id,version,attempt.id,input.field,indexedValues('resultEvidence',resultDetails.evidence),input.cursor,input.limit,indexedPanelKey);
    case 'resultChecks':return panelDetailArrayPage('attemptDetail',actor,team.id,version,attempt.id,input.field,indexedValues('resultChecks',resultDetails.checks),input.cursor,input.limit,indexedPanelKey);
    case 'resultFindings':return panelDetailArrayPage('attemptDetail',actor,team.id,version,attempt.id,input.field,indexedValues('resultFindings',resultDetails.findings),input.cursor,input.limit,indexedPanelKey);
    default:return fail('unsupported','unsupported attempt detail field');
  }
}
function decisionDetailPage(state:PluginStateView,actor:Actor,team:Team,version:PanelVersion,input:DecisionDetailRequest):PanelPage<PanelPageItemMap['decisionDetail'],'decisionDetail'> {
  const decision=panelDecision(state,team,input.decisionId);const context=panelCursorContext(actor,team.id,version,'decisionDetail',decision.id,input.field);
  switch(input.field){
    case 'question':return panelTextPage('decisionDetail',version,context,input.cursor,decision.question,(chunk):DecisionDetailItem=>({field:'question',value:chunk}));
    case 'reason':return panelTextPage('decisionDetail',version,context,input.cursor,decision.reason,(chunk):DecisionDetailItem=>({field:'reason',value:chunk}));
    case 'answer':return panelTextPage('decisionDetail',version,context,input.cursor,decision.answer??'',(chunk):DecisionDetailItem=>({field:'answer',value:chunk}));
    case 'options':return panelDetailArrayPage('decisionDetail',actor,team.id,version,decision.id,input.field,indexedValues('options',decision.options),input.cursor,input.limit,indexedPanelKey);
    default:return fail('unsupported','unsupported decision detail field');
  }
}
function eventDetailPage(state:PluginStateView,actor:Actor,team:Team,version:PanelVersion,input:EventDetailRequest):PanelPage<PanelPageItemMap['eventDetail'],'eventDetail'> {
  const event=panelEvent(state,team,input.eventId);const context=panelCursorContext(actor,team.id,version,'eventDetail',event.id,input.field);return panelTextPage('eventDetail',version,context,input.cursor,event.summary,(chunk):EventDetailItem=>({field:'summary',value:chunk}));
}
function outboxDetailPage(state:PluginStateView,actor:Actor,team:Team,version:PanelVersion,input:OutboxDetailRequest):PanelPage<PanelPageItemMap['outboxDetail'],'outboxDetail'> {
  const item=panelOutbox(state,team,input.outboxId);const context=panelCursorContext(actor,team.id,version,'outboxDetail',item.id,input.field);const value=input.field==='text'?item.text:item.error??'';
  return panelTextPage('outboxDetail',version,context,input.cursor,value,(chunk):OutboxDetailItem=>({field:input.field,value:chunk}));
}
function proofDetailPage(state:PluginStateView,actor:Actor,team:Team,version:PanelVersion,input:ProofDetailRequest):PanelPage<PanelPageItemMap['proofDetail'],'proofDetail'> {
  const round=panelRound(state,team,input.roundId);const context=panelCursorContext(actor,team.id,version,'proofDetail',round.id,input.field);
  if(input.field==='artifact')return panelScalarPage('proofDetail',version,context,input.cursor,{field:'artifact',value:round.artifact});
  const items=indexedValues('findings',round.findings);return panelDetailArrayPage('proofDetail',actor,team.id,version,round.id,input.field,items,input.cursor,input.limit,indexedPanelKey);
}

type TeamIndexPageRequest=PanelPageRequest&{resource:'tasks'|'members'|'dependencies'};type TeamWorkflowPageRequest=PanelPageRequest&{resource:'gates'|'decisions'|'events'};type TeamHistoryPageRequest=PanelPageRequest&{resource:'rounds'|'outbox'|'attempts'};type TeamDetailPageRequest=PanelPageRequest&{resource:'taskDetail'|'memberDetail'|'attemptDetail'|'decisionDetail'|'eventDetail'|'outboxDetail'|'proofDetail'};
const teamIndexResources=new Set<PanelPageRequest['resource']>(['tasks','members','dependencies']);const teamWorkflowResources=new Set<PanelPageRequest['resource']>(['gates','decisions','events']);const teamHistoryResources=new Set<PanelPageRequest['resource']>(['rounds','outbox','attempts']);const teamDetailResources=new Set<PanelPageRequest['resource']>(['taskDetail','memberDetail','attemptDetail','decisionDetail','eventDetail','outboxDetail','proofDetail']);
function isTeamIndexPageRequest(input:PanelPageRequest):input is TeamIndexPageRequest {return teamIndexResources.has(input.resource);}
function isTeamWorkflowPageRequest(input:PanelPageRequest):input is TeamWorkflowPageRequest {return teamWorkflowResources.has(input.resource);}
function isTeamHistoryPageRequest(input:PanelPageRequest):input is TeamHistoryPageRequest {return teamHistoryResources.has(input.resource);}
function isTeamDetailPageRequest(input:PanelPageRequest):input is TeamDetailPageRequest {return teamDetailResources.has(input.resource);}
function teamIndexPage(state:PluginStateView,actor:Actor,team:Team,version:PanelVersion,input:TeamIndexPageRequest):PanelPageResult {
  switch(input.resource){
    case 'tasks':{const items=sortPanelItems(state.tasks.filter(item=>item.teamId===team.id).map(taskSummary),item=>item.id);return panelListPage('tasks',actor,team.id,version,items,input.cursor,input.limit,item=>item.id);}
    case 'members':{const items=sortPanelItems(state.members.filter(item=>item.teamId===team.id).map(memberSummary),item=>item.id);return panelListPage('members',actor,team.id,version,items,input.cursor,input.limit,item=>item.id);}
    case 'dependencies':{const items=sortPanelItems(dependencySummaries(state.tasks.filter(item=>item.teamId===team.id)),dependencyPanelKey);return panelListPage('dependencies',actor,team.id,version,items,input.cursor,input.limit,dependencyPanelKey);}
    default:return fail('unsupported','unsupported team index page');
  }
}
function teamWorkflowPage(state:PluginStateView,actor:Actor,team:Team,version:PanelVersion,input:TeamWorkflowPageRequest):PanelPageResult {
  switch(input.resource){
    case 'gates':{const items=sortPanelItems(state.gates.filter(item=>item.teamId===team.id).map(gate=>gateSummary(state,gate)),item=>item.id);return panelListPage('gates',actor,team.id,version,items,input.cursor,input.limit,item=>item.id);}
    case 'decisions':{const items=sortPanelItems(state.decisions.filter(item=>item.teamId===team.id).map(decisionSummary),item=>item.id);return panelListPage('decisions',actor,team.id,version,items,input.cursor,input.limit,item=>item.id);}
    case 'events':{const key=input.eventOrder==='newest'?newestEventPanelKey:eventPanelKey;const items=sortPanelItems(state.events.filter(item=>item.teamId===team.id).map(eventSummary),key);return panelListPage('events',actor,team.id,version,items,input.cursor,input.limit,key,null,input.eventOrder??null);}
    default:return fail('unsupported','unsupported workflow summary page');
  }
}
function attemptsIndexPage(state:PluginStateView,actor:Actor,team:Team,version:PanelVersion,input:Extract<PanelPageRequest,{resource:'attempts'}>,worker:Member|null):PanelPageResult {
  const task=panelTask(state,team,input.taskId);if(worker!==null&&task.memberId!==worker.id)fail('not_found','task not found');const attempts=state.attempts.filter(item=>item.teamId===team.id&&item.taskId===task.id&&(worker===null||item.memberId===worker.id));const items=sortPanelItems(attempts.map(attemptSummary),attemptPanelKey);return panelListPage('attempts',actor,team.id,version,items,input.cursor,input.limit,attemptPanelKey,task.id);
}
function outboxIndexPage(state:PluginStateView,actor:Actor,team:Team,version:PanelVersion,input:Extract<PanelPageRequest,{resource:'outbox'}>):PanelPageResult {
  const taskId=input.taskId;
  if(taskId)panelTask(state,team,taskId);
  const attempts=new Set(state.attempts.filter(item=>item.teamId===team.id&&item.taskId===taskId).map(item=>item.id));
  const items=sortPanelItems(state.outbox.filter(item=>item.teamId===team.id&&(!taskId||item.taskId===taskId||(item.attemptId!==null&&attempts.has(item.attemptId)))).map(outboxSummary),item=>item.id);
  return panelListPage('outbox',actor,team.id,version,items,input.cursor,input.limit,item=>item.id,taskId??null);
}
function teamHistoryPage(state:PluginStateView,actor:Actor,team:Team,version:PanelVersion,input:TeamHistoryPageRequest,worker:Member|null):PanelPageResult {
  switch(input.resource){
    case 'rounds':{const items=sortPanelItems(state.rounds.filter(item=>item.teamId===team.id).map(roundSummary),item=>item.id);return panelListPage('rounds',actor,team.id,version,items,input.cursor,input.limit,item=>item.id);}
    case 'outbox':return outboxIndexPage(state,actor,team,version,input);
    case 'attempts':return attemptsIndexPage(state,actor,team,version,input,worker);
    default:return fail('unsupported','unsupported team history page');
  }
}
function teamDetailPage(state:PluginStateView,actor:Actor,team:Team,version:PanelVersion,input:TeamDetailPageRequest,worker:Member|null):PanelPageResult {
  switch(input.resource){
    case 'taskDetail':return taskDetailPage(state,actor,team,version,input,worker);
    case 'memberDetail':return memberDetailPage(state,actor,team,version,input);
    case 'attemptDetail':return attemptDetailPage(state,actor,team,version,input,worker);
    case 'decisionDetail':return decisionDetailPage(state,actor,team,version,input);
    case 'eventDetail':return eventDetailPage(state,actor,team,version,input);
    case 'outboxDetail':return outboxDetailPage(state,actor,team,version,input);
    case 'proofDetail':return proofDetailPage(state,actor,team,version,input);
    default:return fail('unsupported','unsupported team detail page');
  }
}
function teamPage(state:PluginStateView,actor:Actor,input:PanelPageRequest):PanelPageResult {
  const team=findTeam(state,input.teamId,actor);const worker=authorizePanelPage(state,team,actor,input);const version=panelVersion(state,team);assertPanelVersion(input.version,version);
  if(isTeamIndexPageRequest(input))return teamIndexPage(state,actor,team,version,input);
  if(isTeamWorkflowPageRequest(input))return teamWorkflowPage(state,actor,team,version,input);
  if(isTeamHistoryPageRequest(input))return teamHistoryPage(state,actor,team,version,input,worker);
  if(isTeamDetailPageRequest(input))return teamDetailPage(state,actor,team,version,input,worker);
  return fail('unsupported','unsupported panel page resource');
}


function assertCanCompleteTeam(state:PluginStateView,team:Team):void {
  if(team.status!=='active'&&team.status!=='paused')fail('invalid_state','team cannot complete in its current state');
  if(state.tasks.some(task=>task.teamId===team.id&&!terminalTask(task))||state.attempts.some(attempt=>attempt.teamId===team.id&&!terminalAttempt(attempt)))fail('invalid_state','team has unfinished tasks or attempts');
}
function assertArchivableTeamStatus(team:Team):void {
  if(team.status!=='completed'&&team.status!=='stopped')fail('invalid_state','only completed or stopped teams can be archived');
}
function assertNoActiveTeamAttempts(state:PluginStateView,team:Team):void {
  if(state.attempts.some(attempt=>attempt.teamId===team.id&&isExecutionOutstanding(attempt)))fail('invalid_state','team still has active attempts');
}
function assertCanArchiveTeam(state:PluginStateView,team:Team):void {
  assertArchivableTeamStatus(team);assertNoActiveTeamAttempts(state,team);
}
const lifecycleExpectedStatus:Partial<Record<CommandName,{status:Team['status'];message:string}>>={
  'team.start':{status:'draft',message:'only a draft team can start'},
  'team.pause':{status:'active',message:'only an active team can pause'},
  'team.resume':{status:'paused',message:'only a paused team can resume'},
};
function assertLifecycleAllowed(state:PluginStateView,team:Team,command:CommandName):void {
  if(lifecycleTransitions[command]===undefined)fail('unsupported','unsupported lifecycle command '+command);
  const expected=lifecycleExpectedStatus[command];if(expected!==undefined&&team.status!==expected.status)fail('invalid_state',expected.message);
  if(command==='team.complete')assertCanCompleteTeam(state,team);
  if(command==='team.archive')assertCanArchiveTeam(state,team);
}
const lifecycleTransitions:Partial<Record<CommandName,Team['status']>>={'team.start':'active','team.pause':'paused','team.resume':'active','team.complete':'completed','team.archive':'archived'};
const lifecycleEvents:Partial<Record<CommandName,string>>={'team.start':'team.started','team.pause':'team.paused','team.resume':'team.resumed','team.complete':'team.completed','team.archive':'team.archived'};
function lifecycle(services:Services,actor:Actor,command:CommandName,input:Mutation):Team {
  return teamMutate(services,actor,command,input,(state,team)=>{
    assertLifecycleAllowed(state,team,command);team.status=lifecycleTransitions[command]??team.status;
    const completed=command==='team.complete';const event=appendEvent(services,state,team.id,team.id,null,lifecycleEvents[command]??'team.archived',completed?'Team completed':'Team state changed');
    if(completed)appendTeamCompletionNotification(services,state,team,event);return team;
  },{allowStopping:command==='team.archive'});
}
function assertTeamCanStop(team:Team):void {
  if(team.status==='archived'||team.status==='completed'||team.status==='stopped')fail('invalid_state','team cannot be stopped in its current state');
}
function taskHasStopPendingAttempt(state:PluginStateView,task:Task,activeIds:Set<string>):boolean {
  if(task.currentAttemptId===null)return false;
  if(activeIds.has(task.currentAttemptId))return true;
  const attempt=currentAttempt(state,task);return attempt===undefined||!terminalAttempt(attempt);
}
function cancelUnfinishedTaskOnStop(services:Services,state:PluginStateView,task:Task,activeIds:Set<string>):void {
  const active=taskHasStopPendingAttempt(state,task,activeIds);task.status='cancelled';task.updatedAt=services.clock.now();
  if(active)task.waitReason={code:'stopped',message:'Cancellation requested; awaiting confirmed attempt end',relatedIds:[task.currentAttemptId!]};
  else {task.currentAttemptId=null;task.waitReason=null;}
}
function cancelUnfinishedTasksOnStop(services:Services,state:PluginStateView,teamId:string,activeIds:Set<string>):void {
  for(const task of state.tasks.filter(item=>item.teamId===teamId)){
    delete task.nextAttemptOrigin;if(!terminalTask(task))cancelUnfinishedTaskOnStop(services,state,task,activeIds);
  }
}
function abandonOpenReviewGates(services:Services,state:PluginStateView,teamId:string):void {
  for(const gate of state.gates.filter(item=>item.teamId===teamId&&item.status!=='approved'&&item.status!=='abandoned')){
    gate.status='abandoned';appendEvent(services,state,teamId,gate.id,null,'review_gate.abandoned','Review gate abandoned because team stopped');
  }
}
function stopTeam(services:Services,actor:Actor,input:Mutation):Team {
  return teamMutate(services,actor,'team.stop',input,(state,team)=>{
    assertTeamCanStop(team);const activeAttempts=state.attempts.filter(attempt=>attempt.teamId===team.id&&isExecutionOutstanding(attempt));const activeIds=new Set(activeAttempts.map(attempt=>attempt.id));
    cancelUnfinishedTasksOnStop(services,state,team.id,activeIds);abandonOpenReviewGates(services,state,team.id);
    team.status=activeAttempts.length>0?'stopping':'stopped';appendEvent(services,state,team.id,team.id,null,'team.stop_requested','Team stop requested');return team;
  },{allowStopping:true});
}
function addMember(services:Services,actor:Actor,input:CommandInputs['member.add']):{member:Member;planVersion:number} {
  return mutate(services,actor,'member.add',input,(state,team)=>{
    const profile=assertMemberDraft(actor,input);assertUniqueMemberName(state,team.id,profile.name);const member:Member={id:services.ids.next('member'),teamId:team.id,...profile,threadId:null,status:'ready',sessionHistory:[],createdAt:services.clock.now()};
    if(state.members.some(item=>item.id===member.id))fail('conflict','generated member id is not unique');state.members.push(member);appendEvent(services,state,team.id,member.id,member.id,'member.added','Member added');return memberResult(member,team);
  },{planChange:true,mutablePlan:true});
}
const sensitiveMemberKeys:(keyof MemberDraft)[]=['role','provider','model','reasoning','environmentId','permissionMode'];
function updateMemberProfile(services:Services,actor:Actor,input:CommandInputs['member.update']):{member:Member;planVersion:number} {
  return mutate(services,actor,'member.update',input,(state,team)=>{
    const member=getMember(state,team.id,text(input.memberId,'memberId',256));if(member.status==='retired')fail('invalid_state','retired member profile is immutable');const keys=Object.keys(input.patch) as (keyof MemberDraft)[];if(keys.length===0)fail('validation','member patch is empty');
    const patch=assertMemberDraft(actor,{...member,...input.patch});assertUniqueMemberName(state,team.id,patch.name,member.id);assertReviewRoleProfile(state,team.id,member,patch.permissionMode);
    const changedSensitive=sensitiveMemberKeys.some(key=>keys.includes(key)&&member[key]!==patch[key]);
    const hasAttempt=state.attempts.some(attempt=>attempt.memberId===member.id);
    if(changedSensitive&&hasAttempt)fail('invalid_state','role, model, permission, and environment changes require confirmed session replacement');
    Object.assign(member,patch);appendEvent(services,state,team.id,member.id,member.id,'member.updated','Member profile updated');return memberResult(member,team);
  },{planChange:true,mutablePlan:true});
}
function assertMemberRetirable(state:PluginStateView,teamId:string,member:Member):void {
  if(member.status==='retired')fail('invalid_state','member is already retired');
  if(member.status==='busy'||state.attempts.some(attempt=>attempt.memberId===member.id&&!terminalAttempt(attempt)))fail('invalid_state','member still owns an active attempt');
  const roles=reviewRoles(state,teamId,member.id);if(roles.author||roles.reviewer)fail('invalid_state','resolve or reassign the open review gate before retiring this member');
}
function retirementReplacement(state:PluginStateView,team:Team,member:Member,input:CommandInputs['member.retire']):Member|null {
  const replacement=input.replacementMemberId===undefined?null:getMember(state,team.id,text(input.replacementMemberId,'replacementMemberId',256));
  if(replacement!==null&&(replacement.id===member.id||replacement.status==='retired'))fail('validation','replacement member must be a different active member');
  return replacement;
}
function canReplaceTaskOwner(task:Task,replacement:Member|null):boolean {
  return replacement!==null&&!(replacement.permissionMode==='read'&&task.writeResource!==null)&&(task.kind!=='review'||replacement.permissionMode==='read');
}
function retirementWaitReason(replacement:Member):Task['waitReason'] {
  if(replacement.status==='missing')return {code:'thread_missing',message:'Replacement member thread must be restored before dispatch',relatedIds:[replacement.id]};
  if(replacement.status==='busy')return {code:'member_busy',message:'Replacement member already owns active work',relatedIds:[replacement.id]};
  return null;
}
function unassignRetiringMemberTask(task:Task,member:Member,replacement:Member|null):void {
  task.memberId=null;task.status='blocked';task.waitReason={code:'unassigned',message:'Choose a compatible assignee before dispatch',relatedIds:replacement===null?[member.id]:[member.id,replacement.id]};
}
function applyRetirementAssignment(task:Task,member:Member,replacement:Member|null):void {
  if(!canReplaceTaskOwner(task,replacement)){unassignRetiringMemberTask(task,member,replacement);return;}
  task.memberId=replacement!.id;const reason=retirementWaitReason(replacement!);
  if(reason!==null){task.status='blocked';task.waitReason=reason;return;}
  if(task.waitReason?.code==='unassigned'||task.waitReason?.code==='thread_missing'||task.waitReason?.code==='member_busy'){task.status='pending';task.waitReason=null;}
}
function reassignRetiringMemberTasks(services:Services,state:PluginStateView,team:Team,member:Member,replacement:Member|null):void {
  for(const task of state.tasks.filter(candidate=>candidate.teamId===team.id&&candidate.memberId===member.id&&!terminalTask(candidate))){
    if(task.currentAttemptId!==null)fail('invalid_state','member still owns an active task');
    applyRetirementAssignment(task,member,replacement);task.updatedAt=services.clock.now();
  }
}
function retireMember(services:Services,actor:Actor,input:CommandInputs['member.retire']):{member:Member;planVersion:number} {
  return mutate(services,actor,'member.retire',input,(state,team)=>{
    const member=getMember(state,team.id,text(input.memberId,'memberId',256));assertMemberRetirable(state,team.id,member);
    const replacement=retirementReplacement(state,team,member,input);reassignRetiringMemberTasks(services,state,team,member,replacement);
    member.status='retired';appendEvent(services,state,team.id,member.id,member.id,'member.retired','Member retired');return memberResult(member,team);
  },{planChange:true,mutablePlan:true});
}
type MemberAssignmentSettlement = { kind:'native-ended'; attempt:Attempt } | { kind:'reported-idle'; attempt:Attempt; outbox:Outbox } | { kind:'no-turn'; attempt:Attempt; origin:ClosedUnsentAssignmentOrigin };
function memberAssignmentSettlement(state:PluginStateView,proofs:PrivateProofReader,member:Member,attempt:Attempt):MemberAssignmentSettlement|null {
  if(attempt.turnEnded)return {kind:'native-ended',attempt};
  const outboxes=state.outbox.filter(item=>item.kind==='assignment'&&item.teamId===member.teamId&&item.attemptId===attempt.id);
  if(outboxes.length!==1)return null;
  const outbox=outboxes[0]!;
  const closed=closedPhysicalAssignment(proofs,attempt,outbox);
  if(closed)return {kind:'no-turn',attempt,origin:closed};
  return reportedIdleAssignmentIsSettled(attempt,outbox,member)?{kind:'reported-idle',attempt,outbox}:null;
}
function assertSessionReplacementAllowed(state:PluginStateView,proofs:PrivateProofReader,member:Member,confirmed:boolean):void {
  if(confirmed!==true)fail('invalid_state','session replacement requires explicit confirmation');
  if(member.status==='retired')fail('invalid_state','retired member cannot replace its session');
  if(member.status==='busy'||state.attempts.some(attempt=>attempt.memberId===member.id&&!terminalAttempt(attempt)))fail('invalid_state','active work must end before session replacement');
  assertMemberAssignmentsSettled(state,proofs,member);
}
function assertMemberAssignmentsSettled(state:PluginStateView,proofs:PrivateProofReader,member:Member):void {
  const owned=state.attempts.filter(attempt=>attempt.memberId===member.id&&attempt.teamId===member.teamId);
  if(owned.some(attempt=>memberAssignmentSettlement(state,proofs,member,attempt)===null))fail('invalid_state','native ownership needs its actual ended, idle-release or closed-origin settlement');
  const ids=new Set(owned.map(attempt=>attempt.id));
  if(state.locks.some(lock=>ids.has(lock.attemptId))||hasHeldAttemptLease(state,ids))fail('invalid_state','native ownership still holds assignment resources');
}
function applySessionProfile(state:PluginStateView,team:Team,actor:Actor,member:Member,patch:Partial<MemberDraft>):void {
  const keys=Object.keys(patch) as (keyof MemberDraft)[];const profile=keys.length===0?null:assertMemberDraft(actor,{...member,...patch});
  assertReviewRoleProfile(state,team.id,member,profile?.permissionMode??member.permissionMode);
  if(profile===null)return;
  assertUniqueMemberName(state,team.id,profile.name,member.id);Object.assign(member,profile);
}
function recordReplacedSession(services:Services,member:Member,threadId:string|null,role:Member['role'],model:string):void {
  if(threadId!==null)member.sessionHistory.push({threadId,role,model,replacedAt:services.clock.now()});
}
function replaceMemberSession(services:Services,actor:Actor,input:CommandInputs['member.replaceSession']):{member:Member;planVersion:number} {
  return mutate(services,actor,'member.replaceSession',input,(state,team,proofs)=>{
    const member=getMember(state,team.id,text(input.memberId,'memberId',256));assertSessionReplacementAllowed(state,proofs,member,input.confirmed);
    const previousThreadId=member.threadId;const previousRole=member.role;const previousModel=member.model;
    applySessionProfile(state,team,actor,member,input.patch??{});recordReplacedSession(services,member,previousThreadId,previousRole,previousModel);
    member.threadId=null;member.status='ready';appendEvent(services,state,team.id,member.id,member.id,'member.session_replaced','Member session replaced');return memberResult(member,team);
  },{planChange:true,mutablePlan:true});
}
type TaskReadContext={team:Team;worker:Member|null;task:Task;version:PanelVersion;visibleAttempts:number};
function taskReadContext(state:PluginStateView,actor:Actor,input:CommandInputs['task.get']):TaskReadContext {
  const team=findTeam(state,input.teamId,actor);const worker=actor.kind==='worker'?findWorkerMember(state,team.id,actor):null;const task=state.tasks.find(candidate=>candidate.id===input.taskId&&candidate.teamId===team.id);
  if(task===undefined||worker!==null&&task.memberId!==worker.id)fail('not_found','task not found');if(worker===null)requireRead(team,actor);
  const version=panelVersion(state,team);if(input.version!==undefined)assertPanelVersion(input.version,version);return {team,worker,task,version,visibleAttempts:taskAttemptCount(state,task,worker===null?undefined:worker.id)};
}
function taskGet(state:PluginStateView,actor:Actor,input:CommandInputs['task.get']):TaskPanelDetail {
  const {worker,task,version,visibleAttempts}=taskReadContext(state,actor,input);return {task:taskSummary(task,worker===null?task.attemptIds.length:visibleAttempts),version,counts:taskPanelCounts(state,task,worker===null?undefined:worker.id)};
}
function validateRetryReason(reason:unknown):string {
  if(typeof reason!=='string'||reason.trim().length===0||reason.length>4096)fail('validation','retry reason must be nonempty text within 4096 characters');
  return reason;
}
function taskRetryAttempts(state:PluginStateView,task:Task):Attempt[] {
  return state.attempts.filter(attempt=>attempt.teamId===task.teamId&&attempt.taskId===task.id);
}
function retryAttemptIds(task:Task,attempts:Attempt[]):Set<string> {
  const ids=new Set(task.attemptIds);for(const attempt of attempts)ids.add(attempt.id);if(task.currentAttemptId!==null)ids.add(task.currentAttemptId);return ids;
}
function hasUnsettledAssignment(state:PluginStateView,task:Task,attemptIds:Set<string>):boolean {
  return state.outbox.some(item=>item.teamId===task.teamId&&item.kind==='assignment'&&['pending','sending','delivery_unknown'].includes(item.status)&&(item.taskId===task.id||(item.attemptId!==null&&attemptIds.has(item.attemptId)))&&!reportedAssignmentSettled(state,task,item));
}
function reportedAssignmentSettled(state:PluginStateView,task:Task,outbox:Outbox):boolean {
  const attempt=state.attempts.find(item=>item.id===outbox.attemptId&&item.taskId===task.id&&item.teamId===task.teamId);
  if(attempt===undefined||associatedAssignmentOutbox(state,task,attempt)?.id!==outbox.id)return false;
  const member=state.members.find(item=>item.id===attempt.memberId&&item.teamId===task.teamId);
  return member!==undefined&&reportedIdleAssignmentIsSettled(attempt,outbox,member);
}
function assertRetryAttemptsTerminal(attempts:Attempt[]):void {if(attempts.some(attempt=>!terminalAttempt(attempt)))fail('invalid_state','current attempt has not ended and released its resources');}
function latestTaskAttemptId(task:Task,attempts:Attempt[]):string|null {
  const historyId=task.attemptIds.at(-1)??null;const latestId=task.currentAttemptId??historyId;
  if(task.currentAttemptId!==null&&historyId!==task.currentAttemptId)fail('invalid_state','current attempt pointer does not match attempt history');
  if(latestId===null&&attempts.length>0)fail('invalid_state','task attempt history has no current release proof');return latestId;
}
function associatedAssignmentOutbox(state:PluginStateView,task:Task,attempt:Attempt):Outbox|null {
  const associated=state.outbox.filter(item=>item.teamId===task.teamId&&item.kind==='assignment'&&item.attemptId===attempt.id);if(associated.length!==1)return null;return associated[0]!;
}
function closedPhysicalAssignment(proofs:PrivateProofReader,attempt:Attempt,outbox:Outbox):ClosedUnsentAssignmentOrigin|null {
  if(!['cancelled','timed_out'].includes(attempt.status))return null;
  if(attempt.result!==null||attempt.turnId!==null||outbox.status!=='cancelled')return null;
  const closed=ClosedUnsentAssignmentOrigin.current(proofs,attempt,outbox);
  return closed&&canonicalJson(closed.proof)===canonicalJson(attempt.noTurnSettlement)?closed:null;
}
function noTurnSettlementMatchesOutbox(state:PluginStateView,proofs:PrivateProofReader,task:Task,attempt:Attempt):ClosedUnsentAssignmentOrigin|null {
  if(!((task.status==='cancelled'&&attempt.status==='cancelled')||(task.status==='failed'&&attempt.status==='timed_out')))return null;
  const outbox=associatedAssignmentOutbox(state,task,attempt);
  return outbox===null?null:closedPhysicalAssignment(proofs,attempt,outbox);
}

function assertLatestAttemptSettled(state:PluginStateView,proofs:PrivateProofReader,task:Task,attempts:Attempt[],latestId:string|null):void {
  if(latestId===null)return;const latest=attempts.find(attempt=>attempt.id===latestId);
  if(latest===undefined||latest.memberId!==task.memberId||!terminalAttempt(latest))fail('invalid_state','current attempt has not ended and released its resources');
  if(latest.turnEnded)return;
  const outbox=associatedAssignmentOutbox(state,task,latest);
  if(outbox!==null&&reportedAssignmentSettled(state,task,outbox))return;
  if(!noTurnSettlementMatchesOutbox(state,proofs,task,latest))fail('invalid_state','current attempt has not ended and released its resources');
}
function hasHeldAttemptLease(state:PluginStateView,attemptIds:Set<string>):boolean {
  return state.attempts.some(attempt=>attemptIds.has(attempt.id)&&attempt.leaseToken!==null)||state.outbox.some(item=>item.attemptId!==null&&attemptIds.has(item.attemptId)&&item.leaseToken!==null);
}
function assertAttemptResourcesReleased(state:PluginStateView,task:Task,attemptIds:Set<string>):void {
  if(state.locks.some(lock=>attemptIds.has(lock.attemptId))||hasHeldAttemptLease(state,attemptIds)||hasUnsettledAssignment(state,task,attemptIds))fail('invalid_state','current attempt has not ended and released its resources');
}
function assertAttemptRelease(state:PluginStateView,proofs:PrivateProofReader,task:Task,attempts:Attempt[],attemptIds:Set<string>):void {
  assertRetryAttemptsTerminal(attempts);const latestId=latestTaskAttemptId(task,attempts);assertLatestAttemptSettled(state,proofs,task,attempts,latestId);assertAttemptResourcesReleased(state,task,attemptIds);
}
function assertTaskRetryable(state:PluginStateView,proofs:PrivateProofReader,task:Task):void {
  if(task.status!=='failed'&&task.status!=='cancelled')fail('invalid_state','only failed or cancelled tasks can be retried');
  const attempts=taskRetryAttempts(state,task);
  const latestId=latestTaskAttemptId(task,attempts);
  const latest=attempts.find(attempt=>attempt.id===latestId);
  if(latest?.result?.outcome==='failed'&&latest.status==='failed'&&latest.memberId===task.memberId)return;
  assertAttemptRelease(state,proofs,task,attempts,retryAttemptIds(task,attempts));
}
function retryAssignmentReason(state:PluginStateView,team:Team,task:Task):Task['waitReason'] {
  if(task.memberId===null)return {code:'unassigned',message:'Choose an assignee before retry',relatedIds:[]};
  const member=getMember(state,team.id,task.memberId);
  if(member.status==='retired')return {code:'unassigned',message:'Member must be available before retry',relatedIds:[member.id]};
  if(member.status==='missing')return {code:'thread_missing',message:'Member must be available before retry',relatedIds:[member.id]};
  if(member.status==='busy')return {code:'member_busy',message:'Member must be available before retry',relatedIds:[member.id]};
  return null;
}
function resetTaskForRetry(task:Task,now:number,reason:Task['waitReason'],previous:Attempt|undefined):void {
  if(previous===undefined||!isExecutionOutstanding(previous))task.currentAttemptId=null;
  task.result=null;task.waitReason=null;task.status='pending';task.updatedAt=now;
  if(reason!==null){task.status='blocked';task.waitReason=reason;}
}
function retryTask(services:Services,actor:Actor,input:CommandInputs['task.retry']):{task:Task;planVersion:number} {
  return mutate(services,actor,'task.retry',input,(state,team,proofs)=>{
    assertOperational(team);const task=state.tasks.find(candidate=>candidate.id===input.taskId&&candidate.teamId===team.id);if(task===undefined)fail('not_found','task not found');
    const reason=validateRetryReason(input.reason);const chainProblem=reviewChainTaskProblem(state,task,proofs);if(chainProblem!==null)fail('invalid_state',chainProblem);
    assertTaskRetryable(state,proofs,task);const waitReason=retryAssignmentReason(state,team,task);
    task.nextAttemptOrigin='manual';resetTaskForRetry(task,services.clock.now(),waitReason,currentAttempt(state,task));
    appendEvent(services,state,team.id,task.id,task.memberId,'task.retry_requested','Task retry requested: '+reason);return {task:copy(task),planVersion:team.planVersion};
  },{operational:true});
}
function findCancelableTask(state:PluginStateView,team:Team,taskId:string):Task {
  const task=requireEntity(state.tasks.find(candidate=>candidate.id===taskId&&candidate.teamId===team.id),'task not found');
  if(terminalTask(task))fail('invalid_state','task is already terminal');return task;
}
function recordCancellationState(services:Services,state:PluginStateView,task:Task):void {
  const active=hasActiveAttempt(state,task);delete task.nextAttemptOrigin;task.status='cancelled';task.updatedAt=services.clock.now();
  if(active)task.waitReason={code:'stopped',message:'Cancellation requested; awaiting confirmed attempt end',relatedIds:[task.currentAttemptId!]};
  else {task.currentAttemptId=null;task.waitReason=null;}
}
function abandonCancelledTaskGate(services:Services,state:PluginStateView,team:Team,task:Task):void {
  if(task.gateId===null)return;
  const gate=state.gates.find(item=>item.id===task.gateId&&item.teamId===team.id);if(gate===undefined)fail('invalid_state','gated task refers to a missing review gate');
  if(gate.status==='abandoned')return;
  gate.status='abandoned';appendEvent(services,state,team.id,gate.id,task.memberId,'review_gate.abandoned','Review gate abandoned by task cancellation');
}
function cancelTask(services:Services,actor:Actor,input:CommandInputs['task.cancel']):{task:Task;planVersion:number} {
  return mutate(services,actor,'task.cancel',input,(state,team)=>{
    assertOperational(team);const task=findCancelableTask(state,team,input.taskId);recordCancellationState(services,state,task);abandonCancelledTaskGate(services,state,team,task);
    appendEvent(services,state,team.id,task.id,task.memberId,'task.cancel_requested','Task cancellation requested');return {task:copy(task),planVersion:team.planVersion};
  },{operational:true});
}
function authorizeEventReader(state:PluginStateView,team:Team,actor:Actor,input:CommandInputs['events.list']):Member|null {
  if(actor.kind!=='worker'){requireRead(team,actor);return null;}
  const member=findWorkerMember(state,team.id,actor);
  if(input.memberId!==undefined&&input.memberId!==member.id)fail('not_found','event stream not found');
  if(input.taskId!==undefined&&!state.tasks.some(task=>task.teamId===team.id&&task.id===input.taskId&&task.memberId===member.id))fail('not_found','event stream not found');
  return member;
}
function validateEventTargets(state:PluginStateView,team:Team,input:CommandInputs['events.list']):void {
  if(input.taskId!==undefined&&!state.tasks.some(task=>task.teamId===team.id&&task.id===input.taskId))fail('not_found','task not found');
  if(input.memberId!==undefined&&!state.members.some(member=>member.teamId===team.id&&member.id===input.memberId))fail('not_found','member not found');
}
function eventTaskIds(state:PluginStateView,teamId:string,member:Member|null):Set<string>|null {
  return member===null?null:new Set(state.tasks.filter(task=>task.teamId===teamId&&task.memberId===member.id).map(task=>task.id));
}
function filterTeamEvents(state:PluginStateView,teamId:string,input:CommandInputs['events.list'],cursor:number,member:Member|null,taskIds:Set<string>|null):TeamEvent[] {
  return state.events.filter(event=>event.teamId===teamId&&event.sequence>cursor&&(input.taskId===undefined||event.subjectId===input.taskId)&&(input.memberId===undefined||event.memberId===input.memberId)&&(member===null||event.memberId===member.id||taskIds!.has(event.subjectId))).sort((a,b)=>a.sequence-b.sequence);
}
function eventPage(events:TeamEvent[],limit:number):{items:TeamEvent[];nextCursor:number|null} {
  const items=events.slice(0,limit);return {items:copy(items),nextCursor:events.length>limit?items.at(-1)!.sequence:null};
}
function listEvents(state:PluginStateView,actor:Actor,input:CommandInputs['events.list']):{items:TeamEvent[];nextCursor:number|null} {
  const team=findTeam(state,input.teamId,actor);const member=authorizeEventReader(state,team,actor,input);
  const cursor=input.cursor===undefined?0:safeInteger(input.cursor,'cursor');const limit=input.limit===undefined?50:safeInteger(input.limit,'limit',1,100);
  validateEventTargets(state,team,input);const events=filterTeamEvents(state,team.id,input,cursor,member,eventTaskIds(state,team.id,member));
  return eventPage(events,limit);
}

type DispatchResult={handled:true;value:unknown}|{handled:false};
const notHandled:DispatchResult={handled:false};
const handled=(value:unknown):DispatchResult=>({handled:true,value});
function executeTeamReadCommand(services:Services,actor:Actor,command:Command):DispatchResult {
  switch(command.type){
    case 'team.create':return handled(teamCreate(services,actor,command.input));
    case 'team.list':return handled(teamList(services.repository.read(),actor,command.input));
    case 'team.get':return handled(teamGet(services.repository.read(),actor,command.input));
    case 'team.page':return handled(teamPage(services.repository.read(),actor,command.input));
    default:return notHandled;
  }
}
function executeTeamLifecycleCommand(services:Services,actor:Actor,command:Command):DispatchResult {
  switch(command.type){
    case 'team.start':case 'team.pause':case 'team.resume':case 'team.complete':case 'team.archive':return handled(lifecycle(services,actor,command.type,command.input));
    default:return notHandled;
  }
}
function executeTeamStopCommand(services:Services,actor:Actor,command:Command):DispatchResult {
  return command.type==='team.stop'?handled(stopTeam(services,actor,command.input)):notHandled;
}
function executeTeamCommand(services:Services,actor:Actor,command:Command):DispatchResult {
  const read=executeTeamReadCommand(services,actor,command);if(read.handled)return read;
  const lifecycle=executeTeamLifecycleCommand(services,actor,command);if(lifecycle.handled)return lifecycle;
  return executeTeamStopCommand(services,actor,command);
}
function executeMemberCommand(services:Services,actor:Actor,command:Command):DispatchResult {
  switch(command.type){
    case 'member.add':return handled(addMember(services,actor,command.input));
    case 'member.update':return handled(updateMemberProfile(services,actor,command.input));
    case 'member.retire':return handled(retireMember(services,actor,command.input));
    case 'member.replaceSession':return handled(replaceMemberSession(services,actor,command.input));
    default:return notHandled;
  }
}
function executePlanCommand(services:Services,actor:Actor,command:Command):DispatchResult {
  return command.type==='plan.apply'?handled(applyPlan(services,actor,command.input)):notHandled;
}
function executeTaskCommand(services:Services,actor:Actor,command:Command):DispatchResult {
  switch(command.type){
    case 'task.get':return handled(taskGet(services.repository.read(),actor,command.input));
    case 'task.retry':return handled(retryTask(services,actor,command.input));
    case 'task.cancel':return handled(cancelTask(services,actor,command.input));
    default:return notHandled;
  }
}
function executeEventCommand(services:Services,actor:Actor,command:Command):DispatchResult {
  return command.type==='events.list'?handled(listEvents(services.repository.read(),actor,command.input)):notHandled;
}
function rejectRuntimeCommand(command:Command):DispatchResult {
  switch(command.type){
    case 'task.reconcile':case 'attempt.report':case 'decision.request':case 'decision.answer':case 'message.send':
      return fail('unsupported',command.type+' is owned by the runtime or collaboration module');
    default:return notHandled;
  }
}
function dispatchCommand(services:Services,command:Command,actor:Actor):unknown {
  const team=executeTeamCommand(services,actor,command);if(team.handled)return team.value;
  const member=executeMemberCommand(services,actor,command);if(member.handled)return member.value;
  const plan=executePlanCommand(services,actor,command);if(plan.handled)return plan.value;
  const task=executeTaskCommand(services,actor,command);if(task.handled)return task.value;
  const events=executeEventCommand(services,actor,command);if(events.handled)return events.value;
  const rejected=rejectRuntimeCommand(command);if(rejected.handled)return rejected.value;
  return fail('unsupported','unsupported command '+command.type);
}
export function createDomainService(services:Services):CommandHandler {
  const execute:CommandHandler['execute']=async(command:Command,actor:Actor):Promise<unknown>=>dispatchCommand(services,command,actor);
  return {execute};
}
