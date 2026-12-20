import type { Artifact, Dependency, Finding, Member, PanelVersion, TaskDetailField, TaskKind, TaskResult, Team } from './model.js';
export interface Mutation { requestKey:string; expectedPlanVersion:number; teamId:string; }
export interface TaskDraft { key:string; kind:TaskKind; name:string; description:string; acceptance:string[]; memberId:string|null; priority:number; dependencies:Dependency[]; writeResource:string|null; inputArtifacts:Artifact[]; }
export interface TaskPatch { taskId:string; name?:string; description?:string; acceptance?:string[]; memberId?:string|null; priority?:number; dependencies?:Dependency[]; writeResource?:string|null; inputArtifacts?:Artifact[]; }
export interface MemberDraft { name:string; role:string; instructions:string; provider:string; model:string; reasoning:string; environmentId:string; permissionMode:Member['permissionMode']; }
export interface CommandInputs {
 'team.create':{requestKey:string;name:string;projectId:string;originThreadId:string;environmentId:string;limits?:Partial<Team['limits']>;notifications?:Team['notifications']};
 'team.list':{projectId:string;archived?:boolean;cursor?:string;limit?:number};
 'team.get':{teamId:string;eventOrder?:'newest'};
 'team.page':PanelPageRequest;
 'team.start':Mutation; 'team.pause':Mutation; 'team.resume':Mutation; 'team.stop':Mutation; 'team.complete':Mutation; 'team.archive':Mutation;
 'member.add':Mutation & MemberDraft;
 'member.update':Mutation & {memberId:string;patch:Partial<MemberDraft>};
 'member.retire':Mutation & {memberId:string;replacementMemberId?:string};
 'member.replaceSession':Mutation & {memberId:string;confirmed:boolean;patch?:Partial<MemberDraft>};
 'plan.apply':Mutation & {add:TaskDraft[];update:TaskPatch[];reviewChains?:{implementationKey:string;reviewerId:string;maxRepairRounds?:number}[]};
 'task.get':{teamId:string;taskId:string;version?:PanelVersion};
 'task.retry':Mutation & {taskId:string;reason:string};
 'task.cancel':Mutation & {taskId:string};
 'task.reconcile':{teamId:string;taskId:string;resolution?:'retry_check'|'confirm_absent'|'confirm_delivered'|'confirm_ended';confirmed?:boolean;threadId?:string;requestId?:string};
 'attempt.report':{teamId:string;attemptId:string;result:TaskResult};
 'decision.request':{teamId:string;taskId?:string;question:string;reason:string;options:string[];requestKey:string};
 'decision.answer':{teamId:string;decisionId:string;answer:string;requestKey:string};
 'message.send':{teamId:string;to:string;text:string;requestKey:string};
 'events.list':{teamId:string;cursor?:number;limit?:number;taskId?:string;memberId?:string};
}
export type CommandName = keyof CommandInputs;
export interface PanelPageBase { teamId:string; version:PanelVersion; cursor?:string; }
export interface PanelListPageBase extends PanelPageBase { limit?:number; }
export type PanelPageRequest =
  | (PanelListPageBase & { resource:'tasks'|'members'|'dependencies'|'gates'|'decisions'|'rounds' })
  | (PanelListPageBase & { resource:'events'; eventOrder?:'newest' })
  | (PanelListPageBase & { resource:'outbox'; taskId?:string })
  | (PanelListPageBase & { resource:'attempts'; taskId:string })
  | (PanelListPageBase & { resource:'taskDetail'; taskId:string; field:'acceptance'|'dependencies'|'inputArtifacts'|'waitReasonRelatedIds'|'resultEvidence'|'resultChecks'|'resultFindings' })
  | (PanelPageBase & { resource:'taskDetail'; taskId:string; field:'description'|'waitReasonCode'|'waitReasonMessage'|'resultSummary'|'resultArtifact'|'writeResource' })
  | (PanelPageBase & { resource:'memberDetail'; memberId:string; field:'profile' })
  | (PanelListPageBase & { resource:'memberDetail'; memberId:string; field:'sessionHistory' })
  | (PanelPageBase & { resource:'attemptDetail'; attemptId:string; field:'snapshot'|'resultMeta'|'resultSummary'|'error' })
  | (PanelListPageBase & { resource:'attemptDetail'; attemptId:string; field:'resultEvidence'|'resultChecks'|'resultFindings' })
  | (PanelPageBase & { resource:'decisionDetail'; decisionId:string; field:'question'|'reason'|'answer' })
  | (PanelListPageBase & { resource:'decisionDetail'; decisionId:string; field:'options' })
  | (PanelPageBase & { resource:'eventDetail'; eventId:string; field:'summary' })
  | (PanelPageBase & { resource:'outboxDetail'; outboxId:string; field:'text'|'error' })
  | (PanelPageBase & { resource:'proofDetail'; roundId:string; field:'artifact' })
  | (PanelListPageBase & { resource:'proofDetail'; roundId:string; field:'findings' });
export type Command = { [K in CommandName]:{type:K;input:CommandInputs[K]} }[CommandName];
export type CommandOf<K extends CommandName> = Extract<Command,{type:K}>;
export interface Page<T> { items:T[]; nextCursor:string|null; }
export interface ReviewReport { verdict:'pass'|'needs_revision'; sha:string; findings:Finding[]; }
