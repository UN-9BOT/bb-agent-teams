import { z } from 'zod';
import { id, text, optionalText, strings, artifact, taskResult } from '../contracts/result-schema.js';
import type { Command } from '../contracts/commands.js';
import { PANEL_CURSOR_MAX_CHARS, PANEL_DETAIL_PAGE_MAX_ITEMS, PANEL_PAGE_MAX_ITEMS } from '../contracts/model.js';
import type { ErrorCode, Json } from '../contracts/model.js';

export const MAX_COMMAND_BYTES = 256 * 1024;
export const MAX_RESPONSE_BYTES = 256 * 1024;
export const jsonValueSchema: z.ZodType<Json> = z.lazy(() => z.union([
  z.null(), z.boolean(), z.number().finite(), z.string(),
  z.array(jsonValueSchema).max(10_000),
  z.record(z.string().max(256), jsonValueSchema),
]));
const dependency = z.discriminatedUnion('kind', [
  z.object({kind:z.literal('task'),id}).strict(),
  z.object({kind:z.literal('gate'),id}).strict(),
]);
const mutation = z.object({requestKey:text(256),expectedPlanVersion:z.number().int().nonnegative(),teamId:id}).strict();
const limits = z.object({parallel:z.number().int().min(1).max(64),automaticAttempts:z.number().int().min(1).max(10),repairRounds:z.number().int().min(0).max(10),timeoutMs:z.number().int().min(1000).max(86_400_000)}).partial().strict();
const notifications = z.object({steer:z.boolean()}).strict();
const memberDraft = z.object({name:text(128),role:text(128),instructions:optionalText(20_000),provider:text(256),model:text(256),reasoning:text(128),environmentId:id,permissionMode:z.enum(['read','write'])}).strict();
const taskDraft = z.object({key:text(128),kind:z.enum(['work','implementation','review','repair','message']),name:text(512),description:optionalText(20_000),acceptance:strings(100,4096),memberId:id.nullable(),priority:z.number().int().min(-100_000).max(100_000),dependencies:z.array(dependency).max(500),writeResource:optionalText(2048).nullable(),inputArtifacts:z.array(artifact).max(100)}).strict();
const taskPatch = z.object({taskId:id,name:text(512).optional(),description:optionalText(20_000).optional(),acceptance:strings(100,4096).optional(),memberId:id.nullable().optional(),priority:z.number().int().min(-100_000).max(100_000).optional(),dependencies:z.array(dependency).max(500).optional(),writeResource:optionalText(2048).nullable().optional(),inputArtifacts:z.array(artifact).max(100).optional()}).strict();
const memberPatch = memberDraft.partial().strict();
const panelVersion=z.object({planVersion:z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),eventCursor:z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)}).strict();
const pageResources=['tasks','members','dependencies','gates','decisions','events','rounds','outbox','attempts','taskDetail','memberDetail','attemptDetail','decisionDetail','eventDetail','outboxDetail','proofDetail'] as const;
type PageResource=typeof pageResources[number];
const pageOwnerField:Partial<Record<PageResource,string>>={attempts:'taskId',taskDetail:'taskId',memberDetail:'memberId',attemptDetail:'attemptId',decisionDetail:'decisionId',eventDetail:'eventId',outboxDetail:'outboxId',proofDetail:'roundId'};
const detailFields:Partial<Record<PageResource,readonly string[]>>={
  taskDetail:['description','acceptance','dependencies','inputArtifacts','waitReasonCode','waitReasonMessage','waitReasonRelatedIds','resultSummary','resultEvidence','resultChecks','resultFindings','resultArtifact','writeResource'],
  memberDetail:['profile','sessionHistory'],
  attemptDetail:['snapshot','resultMeta','resultSummary','error','resultEvidence','resultChecks','resultFindings'],
  decisionDetail:['question','reason','answer','options'],
  eventDetail:['summary'],outboxDetail:['text','error'],proofDetail:['artifact','findings'],
};
const detailListFields:Partial<Record<PageResource,readonly string[]>>={
  taskDetail:['acceptance','dependencies','inputArtifacts','waitReasonRelatedIds','resultEvidence','resultChecks','resultFindings'],
  memberDetail:['sessionHistory'],attemptDetail:['resultEvidence','resultChecks','resultFindings'],
  decisionDetail:['options'],proofDetail:['findings'],
};
const listPageResources=new Set<PageResource>(['tasks','members','dependencies','gates','decisions','events','rounds','outbox','attempts']);
const panelPage=z.object({
  teamId:id,version:panelVersion,resource:z.enum(pageResources),cursor:text(PANEL_CURSOR_MAX_CHARS).optional(),eventOrder:z.literal('newest').optional(),
  limit:z.number().int().min(1).max(PANEL_PAGE_MAX_ITEMS).optional(),
  taskId:id.optional(),memberId:id.optional(),attemptId:id.optional(),decisionId:id.optional(),eventId:id.optional(),outboxId:id.optional(),roundId:id.optional(),
  field:text(64).optional(),
}).strict().superRefine((request,context)=>{
  if(request.eventOrder!==undefined&&request.resource!=='events')context.addIssue({code:'custom',path:['eventOrder'],message:'Event order is valid only for events'});
  const ownerField=pageOwnerField[request.resource];
  const values=request as unknown as Record<string,unknown>;
  if(ownerField&&values[ownerField]===undefined)context.addIssue({code:'custom',path:[ownerField],message:'Owner ID is required for this page resource'});
  for(const candidate of ['taskId','memberId','attemptId','decisionId','eventId','outboxId','roundId']){
    if(candidate!==ownerField&&!(request.resource==='outbox'&&candidate==='taskId')&&values[candidate]!==undefined)context.addIssue({code:'custom',path:[candidate],message:'Owner ID does not match this page resource'});
  }
  const allowedFields=detailFields[request.resource];
  if(allowedFields){
    if(request.field===undefined)context.addIssue({code:'custom',path:['field'],message:'Detail field is required'});
    else if(!allowedFields.includes(request.field))context.addIssue({code:'custom',path:['field'],message:'Unsupported detail field'});
  }else if(request.field!==undefined)context.addIssue({code:'custom',path:['field'],message:'Field is not valid for this page resource'});
  const isList= listPageResources.has(request.resource)||(detailListFields[request.resource]?.includes(request.field??'')??false);
  if(request.limit!==undefined&&!isList)context.addIssue({code:'custom',path:['limit'],message:'Limit is valid only for item-list pages'});
  if((detailListFields[request.resource]?.includes(request.field??'')??false)&&request.limit!==undefined&&request.limit>PANEL_DETAIL_PAGE_MAX_ITEMS){
    context.addIssue({code:'custom',path:['limit'],message:'Detail page limit exceeds the maximum'});
  }
});
const schemas = {
  'team.create':z.object({requestKey:text(256),name:text(256),projectId:id,originThreadId:id,environmentId:id,limits:limits.optional(),notifications:notifications.optional()}).strict(),
  'team.list':z.object({projectId:id,archived:z.boolean().optional(),cursor:text(PANEL_CURSOR_MAX_CHARS).optional(),limit:z.number().int().min(1).max(100).optional()}).strict(),
  'team.get':z.object({teamId:id,eventOrder:z.literal('newest').optional()}).strict(),
  'team.page':panelPage,
  'team.start':mutation,'team.pause':mutation,'team.resume':mutation,'team.stop':mutation,'team.complete':mutation,'team.archive':mutation,
  'member.add':mutation.merge(memberDraft),
  'member.update':mutation.extend({memberId:id,patch:memberPatch}),
  'member.retire':mutation.extend({memberId:id,replacementMemberId:id.optional()}),
  'member.replaceSession':mutation.extend({memberId:id,confirmed:z.boolean(),patch:memberPatch.optional()}),
  'plan.apply':mutation.extend({add:z.array(taskDraft).max(500),update:z.array(taskPatch).max(500),reviewChains:z.array(z.object({implementationKey:text(128),reviewerId:id,maxRepairRounds:z.number().int().min(0).max(10).optional()}).strict()).max(100).optional()}),
  'task.get':z.object({teamId:id,taskId:id,version:panelVersion.optional()}).strict(),
  'task.retry':mutation.extend({taskId:id,reason:text(4096)}),
  'task.cancel':mutation.extend({taskId:id}),
  'task.reconcile':z.object({teamId:id,taskId:id,resolution:z.enum(['retry_check','confirm_absent','confirm_delivered','confirm_ended']).optional(),confirmed:z.boolean().optional(),threadId:id.optional(),requestId:id.optional()}).strict(),
  'attempt.report':z.object({teamId:id,attemptId:id,result:taskResult}).strict(),
  'decision.request':z.object({teamId:id,taskId:id.optional(),question:text(4096),reason:text(4096),options:strings(20,1024),requestKey:text(256)}).strict(),
  'decision.answer':z.object({teamId:id,decisionId:id,answer:text(4096),requestKey:text(256)}).strict(),
  'message.send':z.object({teamId:id,to:id,text:text(10_000),requestKey:text(256)}).strict(),
  'events.list':z.object({teamId:id,cursor:z.number().int().nonnegative().optional(),limit:z.number().int().min(1).max(100).optional(),taskId:id.optional(),memberId:id.optional()}).strict(),
} as const;

export const COMMAND_NAMES = Object.freeze(Object.keys(schemas)) as [Command['type'],...Command['type'][]];

export class InterfaceError extends Error {
  readonly code: ErrorCode;
  readonly details?: Json;

  constructor(code: ErrorCode, message: string, details?: Json) {
    super(message);
    this.name = 'InterfaceError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

const commandEnvelope = z.object({type:z.string().min(1).max(64),input:z.unknown()}).strict();

export function parseCommand(value: unknown): Command {
  let encoded: string | undefined;
  try { encoded = JSON.stringify(value); } catch { encoded = undefined; }
  if (encoded === undefined) throw new InterfaceError('validation','Invalid command input');
  if (new TextEncoder().encode(encoded).byteLength > MAX_COMMAND_BYTES) {
    throw new InterfaceError('limit','Command payload exceeds limit');
  }
  const envelope = commandEnvelope.safeParse(value);
  if (!envelope.success) {
    const issues: Json[] = envelope.error.issues.slice(0,100).map(issue => ({path:issue.path.map(String),message:issue.message}));
    throw new InterfaceError('validation','Invalid command input',{issues});
  }
  const inputSchema = schemas[envelope.data.type as keyof typeof schemas];
  if (!inputSchema) throw new InterfaceError('validation','Invalid command input',{issues:[{path:['type'],message:'Unknown command'}]});
  const parsedInput = inputSchema.safeParse(envelope.data.input);
  if (!parsedInput.success) {
    const issues: Json[] = parsedInput.error.issues.slice(0,100).map(issue => ({path:['input',...issue.path.map(String)],message:issue.message}));
    throw new InterfaceError('validation','Invalid command input',{issues});
  }
  return {type:envelope.data.type,input:parsedInput.data} as Command;
}

export function safeJson(value: unknown): Json {
  if (value === undefined) return null;
  let encoded: string | undefined;
  try { encoded = JSON.stringify(value); } catch { encoded = undefined; }
  if (encoded === undefined || new TextEncoder().encode(encoded).byteLength > MAX_RESPONSE_BYTES) {
    throw new InterfaceError('limit','Response payload exceeds limit');
  }
  let decoded: unknown;
  try { decoded = JSON.parse(encoded); } catch { throw new InterfaceError('validation','Response is not JSON serializable'); }
  const parsed = jsonValueSchema.safeParse(decoded);
  if (!parsed.success) throw new InterfaceError('validation','Response is not valid JSON');
  return parsed.data;
}
