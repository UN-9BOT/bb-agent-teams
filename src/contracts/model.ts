/** Canonical domain vocabulary. All persisted values are JSON serializable. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type TeamStatus = 'draft'|'active'|'paused'|'stopping'|'stopped'|'completed'|'archived';
export type TaskStatus = 'pending'|'ready'|'dispatching'|'running'|'blocked'|'waiting_decision'|'succeeded'|'failed'|'cancelled';
export type AttemptStatus = 'reserved'|'sending'|'queued'|'running'|'delivery_unknown'|'succeeded'|'failed'|'cancelled'|'timed_out';
export type AttemptOrigin = 'automatic'|'manual'|'decision';
export type TaskKind = 'work'|'implementation'|'review'|'repair'|'message';

/** Direct SDK response evidence. Request/turn IDs are attached only after joining the exact source sequence. */
export type NativeDeliveryProof =
  | { kind:'thread_identity'; threadId:string }
  | { kind:'send_ack'; threadId:string }
  | { kind:'queue_effect'; threadId:string; queueId:string }
  | { kind:'request_sequence'; threadId:string; messageSequence:number; requestId?:string; turnId?:string };
/** Runtime-only no-turn settlement evidence. Missing legacy evidence is never inferred from status or metadata. */
export type NoTurnSettlementProof =
  | { kind:'never_dispatched'; source:'local_pending'; outboxId:string; operationKey:string }
  | { kind:'never_dispatched'; source:'host_verified_absence'; outboxId:string; operationKey:string };
export type HostNoTurnSettlementProof = Extract<NoTurnSettlementProof,{source:'host_verified_absence'}>;
export interface Team { id:string; name:string; projectId:string; originThreadId:string; createdBy:string; environmentId:string; status:TeamStatus; planVersion:number; createdAt:number; updatedAt:number; limits:{parallel:number;automaticAttempts:number;repairRounds:number;timeoutMs:number}; notifications:{steer:boolean}; }
export interface Member { id:string; teamId:string; name:string; role:string; instructions:string; provider:string; model:string; reasoning:string; environmentId:string; permissionMode:'read'|'write'; threadId:string|null; status:'ready'|'busy'|'missing'|'retired'; sessionHistory:{threadId:string;role:string;model:string;replacedAt:number}[]; createdAt:number; }
export type Dependency = {kind:'task';id:string}|{kind:'gate';id:string};
export interface Artifact {
  kind:'sha'|'immutable';
  value:string;
  /** Exact repository root reported by BB for the member's environment. */
  resource:string;
  /** Repository-relative proof path; optional only for legacy artifacts, whose review blocks. */
  path?:string;
}
export interface Check { command:string; status:'passed'|'failed'|'not_run'; detail?:string; }
export interface Finding { id:string; location:string; reason:string; severity:'low'|'medium'|'high'|'blocker'; expectedCheck:string; }
export interface TaskResult { outcome:'succeeded'|'failed'|'blocked'; summary:string; evidence:string[]; checks:Check[]; artifact?:Artifact; verdict?:'approved'|'changes_requested'|'needs_decision'; findings?:Finding[]; }
export interface WaitReason { code:'dependency'|'member_busy'|'resource_busy'|'missing_resource'|'team_limit'|'paused'|'unassigned'|'thread_missing'|'delivery_unknown'|'awaiting_start'|'decision'|'review_input'|'stopped'; message:string; relatedIds:string[]; }
export interface Task {
  id:string; teamId:string; kind:TaskKind; name:string; description:string; acceptance:string[]; memberId:string|null; priority:number; dependencies:Dependency[]; writeResource:string|null; inputArtifacts:Artifact[]; status:TaskStatus; currentAttemptId:string|null;
  /** Internal persisted retry intent, consumed at reservation; not accepted from public mutations. */
  nextAttemptOrigin?:AttemptOrigin;
  attemptIds:string[]; waitReason:WaitReason|null; result:TaskResult|null; gateId:string|null; reviewRoundId:string|null; createdAt:number; updatedAt:number;
}
export interface AssignmentSnapshot { task:Task; member:Member; text:string; planVersion:number; continuation?:{decisionId:string;answer:string}; }
/** Server-owned occupancy release, not evidence that a specific SDK turn ended. */
export interface ReportedIdleRelease { kind:'reported_thread_idle'; attemptId:string; memberId:string; threadId:string; sessionVersion:number; cursor:number; observedAt:number; }
export interface Attempt { id:string; teamId:string; taskId:string; memberId:string; number:number; /** Optional only on legacy JSON; missing origins consume automatic budget conservatively. New attempts are automatic, manual, or approved decision continuations. */ origin?:AttemptOrigin; status:AttemptStatus; snapshot:AssignmentSnapshot; threadId:string|null; operationKey:string; cursorBefore:number; queueId:string|null; requestId:string|null; turnId:string|null; createdAt:number; sentAt:number|null; finishedAt:number|null; deadlineAt:number; turnEnded:boolean; executionRelease?:ReportedIdleRelease; /** Internal proof for a settled attempt that had no worker turn. Not accepted by public commands. */ noTurnSettlement?:NoTurnSettlementProof; result:TaskResult|null; error:string|null; leaseToken:string|null; }
export interface TeamEvent { id:string; sequence:number; teamId:string; subjectId:string; memberId:string|null; type:string; summary:string; createdAt:number; }
export interface Outbox { id:string; teamId:string; kind:'assignment'|'notification'|'message'|'decision'; recipientId:string; attemptId:string|null; taskId?:string|null; eventId:string|null; operationKey:string; text:string; status:'pending'|'sending'|'delivered'|'delivery_unknown'|'cancelled'; threadId:string|null; queueId:string|null; requestId:string|null; cursorBefore:number; createdAt:number; error:string|null; leaseToken:string|null; /** Absent on legacy rows; without it a spawned-thread binding is unverified. */ deliveryProof?:NativeDeliveryProof; }
export interface DecisionContinuationTarget { kind:'review_gate'; gateId:string; roundId:string; }
/** Server-owned continuation intent. Public decision.answer input cannot set this field. */
export interface Decision { id:string; teamId:string; taskId:string|null; memberId:string|null; requestedBy:string; question:string; reason:string; options:string[]; status:'open'|'answered'; answer:string|null; answeredBy:string|null; createdAt:number; answeredAt:number|null; continuationTarget?:DecisionContinuationTarget; continuationAttemptId?:string|null; }
export interface ReviewGate { id:string; teamId:string; implementationTaskId:string; originalMemberId:string; reviewerId:string; status:'waiting'|'approved'|'paused'|'abandoned'|'waiting_decision'; currentRoundId:string; maxRepairRounds:number; }
export interface ReviewRound { id:string; teamId:string; gateId:string; number:number; implementationTaskId:string; reviewTaskId:string; repairTaskId:string|null; artifact:Artifact|null; verdict:'approved'|'changes_requested'|'needs_decision'|null; findings:Finding[]; nextRoundId:string|null; }
export interface Message { id:string; teamId:string; from:string; to:string; text:string; createdAt:number; outboxId:string; }
export interface ResourceLock { resource:string; attemptId:string; teamId:string; }
export interface CommandReceipt { key:string; scope:string; payloadHash:string; result:Json; }
export interface PluginState { schemaVersion:number; sequence:number; teams:Team[]; members:Member[]; tasks:Task[]; attempts:Attempt[]; events:TeamEvent[]; outbox:Outbox[]; decisions:Decision[]; gates:ReviewGate[]; rounds:ReviewRound[]; messages:Message[]; locks:ResourceLock[]; receipts:CommandReceipt[]; }
/** Supplied only by trusted SDK invocation resolution, never deserialized from command input. */
export interface Actor { kind:'user'|'captain'|'worker'; userId:string; projectId:string; threadId:string|null; canManage:boolean; environmentIds:string[]; resourceRoots:string[]; }
export type ErrorCode = 'validation'|'forbidden'|'not_found'|'conflict'|'invalid_state'|'cycle'|'unsupported'|'delivery_unknown'|'limit';
export interface ErrorInfo { code:ErrorCode; message:string; details?:Json; }
export type PanelTeamSummary = Omit<Team,'planVersion'>;
export interface PanelVersion { planVersion:number; eventCursor:number; }
export interface PanelCounts { members:number; tasks:number; dependencyEdges:number; attempts:number; events:number; decisions:number; gates:number; rounds:number; outbox:number; messages:number; }
export interface SnapshotPage<T> { items:T[]; total:number; nextCursor:string|null; }
export interface TaskSummary {
  id:string; kind:TaskKind; name:string; status:TaskStatus; memberId:string|null; priority:number;
  currentAttemptId:string|null; waitReasonCode:WaitReason['code']|null; dependencyCount:number; attemptCount:number;
  gateId:string|null; reviewRoundId:string|null; resultOutcome:TaskResult['outcome']|null;
  reviewVerdict:TaskResult['verdict']|null; updatedAt:number;
}
export interface MemberSummary { id:string; name:string; role:string; model:string; reasoning:string; status:Member['status']; permissionMode:Member['permissionMode']; threadId:string|null; sessionCount:number; }
export interface DependencyEdgeSummary { taskId:string; kind:Dependency['kind']; dependencyId:string; index:number; }
export interface ReviewGateSummary { id:string; implementationTaskId:string; reviewerId:string; status:ReviewGate['status']; currentRoundId:string; maxRepairRounds:number; repairRoundCount:number; }
export interface DecisionSummary { id:string; taskId:string|null; memberId:string|null; status:Decision['status']; questionPreview:string; hasDetails:boolean; createdAt:number; answeredAt:number|null; }
export interface TeamEventSummary { id:string; sequence:number; subjectId:string; memberId:string|null; type:string; summaryPreview:string; summaryTruncated:boolean; createdAt:number; }
export interface ReviewRoundSummary { id:string; gateId:string; number:number; implementationTaskId:string; reviewTaskId:string; repairTaskId:string|null; verdict:ReviewRound['verdict']; hasArtifact:boolean; findingsCount:number; }
export interface AttemptSummary { id:string; taskId:string; memberId:string; number:number; origin?:AttemptOrigin; status:AttemptStatus; threadId:string|null; createdAt:number; sentAt:number|null; finishedAt:number|null; turnEnded:boolean; occupancyReleased?:boolean; hasSnapshot:boolean; hasResult:boolean; hasError:boolean; }
export interface OutboxSummary { id:string; kind:Outbox['kind']; recipientId:string; taskId:string|null; attemptId:string|null; eventId:string|null; status:Outbox['status']; threadId:string|null; createdAt:number; hasText:boolean; hasError:boolean; }
export interface TaskPanelCounts { acceptance:number; dependencies:number; inputArtifacts:number; attempts:number; waitReasonRelatedIds:number; resultEvidence:number; resultChecks:number; resultFindings:number; }
export interface TaskPanelDetail { task:TaskSummary; version:PanelVersion; counts:TaskPanelCounts; }
export interface PanelTextChunk { text:string; offsetBytes:number; totalBytes:number; }
export type TaskDetailField = 'description'|'acceptance'|'dependencies'|'inputArtifacts'|'waitReasonCode'|'waitReasonMessage'|'waitReasonRelatedIds'|'resultSummary'|'resultEvidence'|'resultChecks'|'resultFindings'|'resultArtifact'|'writeResource';
export type TaskDetailItem =
  | { field:'description'|'resultSummary'; value:PanelTextChunk }
  | { field:'acceptance'; index:number; value:string }
  | { field:'dependencies'; index:number; value:Dependency }
  | { field:'inputArtifacts'; index:number; value:Artifact }
  | { field:'resultArtifact'; value:Artifact|null }
  | { field:'waitReasonCode'; value:WaitReason['code']|null }
  | { field:'waitReasonMessage'; value:PanelTextChunk }
  | { field:'waitReasonRelatedIds'; index:number; value:string }
  | { field:'resultEvidence'; index:number; value:string }
  | { field:'resultChecks'; index:number; value:Check }
  | { field:'resultFindings'; index:number; value:Finding }
  | { field:'writeResource'; value:string|null };
export type MemberProfile = Omit<Member,'sessionHistory'>;
export type MemberDetailItem = { field:'profile'; value:MemberProfile } | { field:'sessionHistory'; index:number; value:Member['sessionHistory'][number] };
export interface AttemptSnapshotSummary { task:TaskSummary; member:MemberSummary; planVersion:number; text:PanelTextChunk; }
export type AttemptDetailItem =
  | { field:'snapshot'; value:AttemptSnapshotSummary }
  | { field:'resultMeta'; value:Pick<TaskResult,'outcome'|'verdict'|'artifact'> }
  | { field:'resultSummary'|'error'; value:PanelTextChunk }
  | { field:'resultEvidence'; index:number; value:string }
  | { field:'resultChecks'; index:number; value:Check }
  | { field:'resultFindings'; index:number; value:Finding };
export type DecisionDetailItem = { field:'question'|'reason'|'answer'; value:PanelTextChunk } | { field:'options'; index:number; value:string };
export type EventDetailItem = { field:'summary'; value:PanelTextChunk };
export type OutboxDetailItem = { field:'text'|'error'; value:PanelTextChunk };
export type ReviewProofDetailItem = { field:'artifact'; value:Artifact|null } | { field:'findings'; index:number; value:Finding };
export interface PanelPageItemMap {
  tasks:TaskSummary; members:MemberSummary; dependencies:DependencyEdgeSummary; gates:ReviewGateSummary;
  decisions:DecisionSummary; events:TeamEventSummary; rounds:ReviewRoundSummary; outbox:OutboxSummary; attempts:AttemptSummary;
  taskDetail:TaskDetailItem; memberDetail:MemberDetailItem; attemptDetail:AttemptDetailItem;
  decisionDetail:DecisionDetailItem; eventDetail:EventDetailItem; outboxDetail:OutboxDetailItem; proofDetail:ReviewProofDetailItem;
}
export type PanelPageResource = keyof PanelPageItemMap;
export interface PanelPage<T,R extends PanelPageResource=PanelPageResource> { resource:R; version:PanelVersion; items:T[]; total:number; nextCursor:string|null; }
export type PanelPageResult = { [R in PanelPageResource]:PanelPage<PanelPageItemMap[R],R> }[PanelPageResource];
export interface EventFeedPage { items:TeamEventSummary[]; nextCursor:number|null; eventCursor:number; }
export type PanelConnectionState = 'unknown'|'connected'|'disconnected';
export interface PanelSnapshot {
  team:PanelTeamSummary; version:PanelVersion; counts:PanelCounts;
  tasks:SnapshotPage<TaskSummary>; members:SnapshotPage<MemberSummary>; dependencyEdges:SnapshotPage<DependencyEdgeSummary>;
  gates:SnapshotPage<ReviewGateSummary>; decisions:SnapshotPage<DecisionSummary>; events:SnapshotPage<TeamEventSummary>;
  permissions:{manage:boolean};
}
export const PANEL_SNAPSHOT_PAGE_SIZE=10;
export const PANEL_PAGE_DEFAULT_LIMIT=20;
export const PANEL_PAGE_MAX_ITEMS=50;
export const PANEL_DETAIL_PAGE_MAX_ITEMS=20;
export const PANEL_SUMMARY_PREVIEW_MAX_CHARS=512;
export const PANEL_CURSOR_MAX_CHARS=4096;
export const PANEL_TEXT_CHUNK_MAX_BYTES=64*1024;
export const PANEL_SNAPSHOT_MAX_BYTES=128*1024;
export const PANEL_PAGE_MAX_BYTES=192*1024;
