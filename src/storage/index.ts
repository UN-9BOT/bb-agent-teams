import type Database from 'better-sqlite3';
import type { PrivateProofRow, PrivateProofTransaction } from '../contracts/private-proofs.js';
import { PrivateProofBuffer } from './private-proofs.js';
import type { BbDatabase, PluginState, Repository } from '../contracts/index.js';

const schemaV1 = `
CREATE TABLE IF NOT EXISTS bb_agent_teams_meta (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1), schema_version INTEGER NOT NULL, sequence INTEGER NOT NULL
);
INSERT INTO bb_agent_teams_meta(singleton, schema_version, sequence) VALUES (1, 1, 0) ON CONFLICT(singleton) DO NOTHING;
CREATE TABLE IF NOT EXISTS bb_agent_teams_teams (
  team_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, origin_thread_id TEXT NOT NULL,
  status TEXT NOT NULL, plan_version INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, body TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS bb_agent_teams_teams_project_status_created ON bb_agent_teams_teams(project_id, status, created_at DESC, team_id);
CREATE TABLE IF NOT EXISTS bb_agent_teams_members (
  member_id TEXT PRIMARY KEY, team_id TEXT NOT NULL, member_name TEXT NOT NULL, thread_id TEXT,
  status TEXT NOT NULL, created_at INTEGER NOT NULL, body TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS bb_agent_teams_members_team_status ON bb_agent_teams_members(team_id, status, member_id);
CREATE INDEX IF NOT EXISTS bb_agent_teams_members_thread ON bb_agent_teams_members(thread_id) WHERE thread_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS bb_agent_teams_members_live_thread ON bb_agent_teams_members(thread_id) WHERE thread_id IS NOT NULL AND status <> 'retired';
CREATE TABLE IF NOT EXISTS bb_agent_teams_tasks (
  task_id TEXT PRIMARY KEY, team_id TEXT NOT NULL, status TEXT NOT NULL, member_id TEXT,
  current_attempt_id TEXT, write_resource TEXT, priority INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, body TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS bb_agent_teams_tasks_team_status_priority ON bb_agent_teams_tasks(team_id, status, priority, created_at, task_id);
CREATE INDEX IF NOT EXISTS bb_agent_teams_tasks_member_status ON bb_agent_teams_tasks(member_id, status);
CREATE INDEX IF NOT EXISTS bb_agent_teams_tasks_resource ON bb_agent_teams_tasks(write_resource, status) WHERE write_resource IS NOT NULL;
CREATE TABLE IF NOT EXISTS bb_agent_teams_attempts (
  attempt_id TEXT PRIMARY KEY, team_id TEXT NOT NULL, task_id TEXT NOT NULL, member_id TEXT NOT NULL,
  status TEXT NOT NULL, operation_key TEXT NOT NULL, thread_id TEXT, cursor_before INTEGER NOT NULL,
  created_at INTEGER NOT NULL, finished_at INTEGER, body TEXT NOT NULL, UNIQUE(team_id, operation_key)
);
CREATE INDEX IF NOT EXISTS bb_agent_teams_attempts_task_created ON bb_agent_teams_attempts(task_id, created_at, attempt_id);
CREATE INDEX IF NOT EXISTS bb_agent_teams_attempts_member_status ON bb_agent_teams_attempts(member_id, status);
CREATE INDEX IF NOT EXISTS bb_agent_teams_attempts_team_status ON bb_agent_teams_attempts(team_id, status);
CREATE TABLE IF NOT EXISTS bb_agent_teams_events (
  event_sequence INTEGER PRIMARY KEY, event_id TEXT NOT NULL UNIQUE, team_id TEXT NOT NULL, subject_id TEXT NOT NULL,
  member_id TEXT, event_type TEXT NOT NULL, created_at INTEGER NOT NULL, body TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS bb_agent_teams_events_team_sequence ON bb_agent_teams_events(team_id, event_sequence);
CREATE INDEX IF NOT EXISTS bb_agent_teams_events_subject ON bb_agent_teams_events(team_id, subject_id, event_sequence);
CREATE INDEX IF NOT EXISTS bb_agent_teams_events_member ON bb_agent_teams_events(team_id, member_id, event_sequence);
CREATE TABLE IF NOT EXISTS bb_agent_teams_outbox (
  outbox_id TEXT PRIMARY KEY, team_id TEXT NOT NULL, kind TEXT NOT NULL, recipient_id TEXT NOT NULL,
  attempt_id TEXT, event_id TEXT, status TEXT NOT NULL, thread_id TEXT, operation_key TEXT NOT NULL,
  created_at INTEGER NOT NULL, body TEXT NOT NULL, UNIQUE(team_id, operation_key)
);
CREATE INDEX IF NOT EXISTS bb_agent_teams_outbox_pending ON bb_agent_teams_outbox(status, created_at, outbox_id);
CREATE INDEX IF NOT EXISTS bb_agent_teams_outbox_recipient ON bb_agent_teams_outbox(team_id, recipient_id, status);
CREATE TABLE IF NOT EXISTS bb_agent_teams_decisions (
  decision_id TEXT PRIMARY KEY, team_id TEXT NOT NULL, task_id TEXT, member_id TEXT, status TEXT NOT NULL, created_at INTEGER NOT NULL, body TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS bb_agent_teams_decisions_team_status ON bb_agent_teams_decisions(team_id, status, created_at);
CREATE TABLE IF NOT EXISTS bb_agent_teams_gates (
  gate_id TEXT PRIMARY KEY, team_id TEXT NOT NULL, implementation_task_id TEXT NOT NULL, reviewer_id TEXT NOT NULL,
  status TEXT NOT NULL, current_round_id TEXT NOT NULL, body TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS bb_agent_teams_gates_team_status ON bb_agent_teams_gates(team_id, status);
CREATE TABLE IF NOT EXISTS bb_agent_teams_rounds (
  round_id TEXT PRIMARY KEY, team_id TEXT NOT NULL, gate_id TEXT NOT NULL, round_number INTEGER NOT NULL,
  implementation_task_id TEXT NOT NULL, review_task_id TEXT NOT NULL, body TEXT NOT NULL, UNIQUE(gate_id, round_number)
);
CREATE INDEX IF NOT EXISTS bb_agent_teams_rounds_gate ON bb_agent_teams_rounds(gate_id, round_number);
CREATE TABLE IF NOT EXISTS bb_agent_teams_messages (
  message_id TEXT PRIMARY KEY, team_id TEXT NOT NULL, sender_id TEXT NOT NULL, recipient_id TEXT NOT NULL,
  outbox_id TEXT NOT NULL, created_at INTEGER NOT NULL, body TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS bb_agent_teams_messages_team_created ON bb_agent_teams_messages(team_id, created_at, message_id);
CREATE TABLE IF NOT EXISTS bb_agent_teams_resource_locks (
  resource TEXT PRIMARY KEY, team_id TEXT NOT NULL, attempt_id TEXT NOT NULL UNIQUE
);
CREATE INDEX IF NOT EXISTS bb_agent_teams_resource_locks_team ON bb_agent_teams_resource_locks(team_id, attempt_id);
CREATE TABLE IF NOT EXISTS bb_agent_teams_receipts (
  scope TEXT NOT NULL, request_key TEXT NOT NULL, payload_hash TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(scope, request_key)
);
CREATE INDEX IF NOT EXISTS bb_agent_teams_receipts_scope ON bb_agent_teams_receipts(scope, request_key);
`;

/** Each string is one append-only migration version passed to BB storage.migrate. */
const schemaV2 = `
CREATE TABLE IF NOT EXISTS bb_agent_teams_private_proofs (
 proof_kind TEXT NOT NULL, entity_id TEXT NOT NULL, generation INTEGER NOT NULL,
 record_version INTEGER NOT NULL, body TEXT NOT NULL,
 PRIMARY KEY(proof_kind,entity_id,generation)
);
UPDATE bb_agent_teams_meta SET schema_version=2 WHERE singleton=1;
`;
export const migrations: string[] = [schemaV1, schemaV2];

const tableNames = [
  'bb_agent_teams_teams', 'bb_agent_teams_members', 'bb_agent_teams_tasks', 'bb_agent_teams_attempts',
  'bb_agent_teams_events', 'bb_agent_teams_outbox', 'bb_agent_teams_decisions', 'bb_agent_teams_gates',
  'bb_agent_teams_rounds', 'bb_agent_teams_messages', 'bb_agent_teams_resource_locks', 'bb_agent_teams_receipts',
] as const;
const emptyState = (): PluginState => ({schemaVersion:1,sequence:0,teams:[],members:[],tasks:[],attempts:[],events:[],outbox:[],decisions:[],gates:[],rounds:[],messages:[],locks:[],receipts:[]});
const parse = <T>(body:string):T => JSON.parse(body) as T;
const body = (value:unknown):string => JSON.stringify(value);
const detached = <T>(value:T):T => structuredClone(value);

function loadState(db:Database.Database):PluginState {
  const migrationsTable=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='bb_agent_teams_meta'").get();
  if(migrationsTable===undefined)throw new Error('Agent Teams storage migrations have not been applied through BB storage.migrate');
  const meta=db.prepare('SELECT schema_version AS schemaVersion, sequence FROM bb_agent_teams_meta WHERE singleton=1').get() as {schemaVersion:number;sequence:number}|undefined;
  if(meta===undefined) throw new Error('Agent Teams storage migrations have not been applied through BB storage.migrate');
  const state=emptyState();state.schemaVersion=meta.schemaVersion;state.sequence=meta.sequence;
  state.teams=db.prepare('SELECT body FROM bb_agent_teams_teams ORDER BY rowid').all().map(row=>parse<PluginState['teams'][number]>((row as {body:string}).body));
  state.members=db.prepare('SELECT body FROM bb_agent_teams_members ORDER BY rowid').all().map(row=>parse<PluginState['members'][number]>((row as {body:string}).body));
  state.tasks=db.prepare('SELECT body FROM bb_agent_teams_tasks ORDER BY rowid').all().map(row=>parse<PluginState['tasks'][number]>((row as {body:string}).body));
  state.attempts=db.prepare('SELECT body FROM bb_agent_teams_attempts ORDER BY rowid').all().map(row=>parse<PluginState['attempts'][number]>((row as {body:string}).body));
  state.events=db.prepare('SELECT body FROM bb_agent_teams_events ORDER BY rowid').all().map(row=>parse<PluginState['events'][number]>((row as {body:string}).body));
  state.outbox=db.prepare('SELECT body FROM bb_agent_teams_outbox ORDER BY rowid').all().map(row=>parse<PluginState['outbox'][number]>((row as {body:string}).body));
  state.decisions=db.prepare('SELECT body FROM bb_agent_teams_decisions ORDER BY rowid').all().map(row=>parse<PluginState['decisions'][number]>((row as {body:string}).body));
  state.gates=db.prepare('SELECT body FROM bb_agent_teams_gates ORDER BY rowid').all().map(row=>parse<PluginState['gates'][number]>((row as {body:string}).body));
  state.rounds=db.prepare('SELECT body FROM bb_agent_teams_rounds ORDER BY rowid').all().map(row=>parse<PluginState['rounds'][number]>((row as {body:string}).body));
  state.messages=db.prepare('SELECT body FROM bb_agent_teams_messages ORDER BY rowid').all().map(row=>parse<PluginState['messages'][number]>((row as {body:string}).body));
  state.locks=db.prepare('SELECT resource, team_id AS teamId, attempt_id AS attemptId FROM bb_agent_teams_resource_locks ORDER BY rowid').all() as PluginState['locks'];
  state.receipts=db.prepare('SELECT request_key AS key, scope, payload_hash AS payloadHash, body FROM bb_agent_teams_receipts ORDER BY rowid').all().map(row=>{const value=row as {key:string;scope:string;payloadHash:string;body:string};return {key:value.key,scope:value.scope,payloadHash:value.payloadHash,result:parse(value.body)};});
  return state;
}

function persistState(db:Database.Database,state:PluginState):void {
  db.prepare('UPDATE bb_agent_teams_meta SET schema_version=?, sequence=? WHERE singleton=1').run(state.schemaVersion,state.sequence);
  for(const name of tableNames) db.exec('DELETE FROM '+name);
  const insert=(sql:string,values:unknown[][]):void=>{const statement=db.prepare(sql);for(const row of values)statement.run(...row as never[]);};
  insert('INSERT INTO bb_agent_teams_teams(team_id,project_id,origin_thread_id,status,plan_version,created_at,updated_at,body) VALUES(?,?,?,?,?,?,?,?)',state.teams.map(x=>[x.id,x.projectId,x.originThreadId,x.status,x.planVersion,x.createdAt,x.updatedAt,body(x)]));
  insert('INSERT INTO bb_agent_teams_members(member_id,team_id,member_name,thread_id,status,created_at,body) VALUES(?,?,?,?,?,?,?)',state.members.map(x=>[x.id,x.teamId,x.name,x.threadId,x.status,x.createdAt,body(x)]));
  insert('INSERT INTO bb_agent_teams_tasks(task_id,team_id,status,member_id,current_attempt_id,write_resource,priority,created_at,updated_at,body) VALUES(?,?,?,?,?,?,?,?,?,?)',state.tasks.map(x=>[x.id,x.teamId,x.status,x.memberId,x.currentAttemptId,x.writeResource,x.priority,x.createdAt,x.updatedAt,body(x)]));
  insert('INSERT INTO bb_agent_teams_attempts(attempt_id,team_id,task_id,member_id,status,operation_key,thread_id,cursor_before,created_at,finished_at,body) VALUES(?,?,?,?,?,?,?,?,?,?,?)',state.attempts.map(x=>[x.id,x.teamId,x.taskId,x.memberId,x.status,x.operationKey,x.threadId,x.cursorBefore,x.createdAt,x.finishedAt,body(x)]));
  insert('INSERT INTO bb_agent_teams_events(event_sequence,event_id,team_id,subject_id,member_id,event_type,created_at,body) VALUES(?,?,?,?,?,?,?,?)',state.events.map(x=>[x.sequence,x.id,x.teamId,x.subjectId,x.memberId,x.type,x.createdAt,body(x)]));
  insert('INSERT INTO bb_agent_teams_outbox(outbox_id,team_id,kind,recipient_id,attempt_id,event_id,status,thread_id,operation_key,created_at,body) VALUES(?,?,?,?,?,?,?,?,?,?,?)',state.outbox.map(x=>[x.id,x.teamId,x.kind,x.recipientId,x.attemptId,x.eventId,x.status,x.threadId,x.operationKey,x.createdAt,body(x)]));
  insert('INSERT INTO bb_agent_teams_decisions(decision_id,team_id,task_id,member_id,status,created_at,body) VALUES(?,?,?,?,?,?,?)',state.decisions.map(x=>[x.id,x.teamId,x.taskId,x.memberId,x.status,x.createdAt,body(x)]));
  insert('INSERT INTO bb_agent_teams_gates(gate_id,team_id,implementation_task_id,reviewer_id,status,current_round_id,body) VALUES(?,?,?,?,?,?,?)',state.gates.map(x=>[x.id,x.teamId,x.implementationTaskId,x.reviewerId,x.status,x.currentRoundId,body(x)]));
  insert('INSERT INTO bb_agent_teams_rounds(round_id,team_id,gate_id,round_number,implementation_task_id,review_task_id,body) VALUES(?,?,?,?,?,?,?)',state.rounds.map(x=>[x.id,x.teamId,x.gateId,x.number,x.implementationTaskId,x.reviewTaskId,body(x)]));
  insert('INSERT INTO bb_agent_teams_messages(message_id,team_id,sender_id,recipient_id,outbox_id,created_at,body) VALUES(?,?,?,?,?,?,?)',state.messages.map(x=>[x.id,x.teamId,x.from,x.to,x.outboxId,x.createdAt,body(x)]));
  insert('INSERT INTO bb_agent_teams_resource_locks(resource,team_id,attempt_id) VALUES(?,?,?)',state.locks.map(x=>[x.resource,x.teamId,x.attemptId]));
  insert('INSERT INTO bb_agent_teams_receipts(scope,request_key,payload_hash,body) VALUES(?,?,?,?)',state.receipts.map(x=>[x.scope,x.key,x.payloadHash,body(x.result)]));
}

function loadPrivateProofs(db: Database.Database): PrivateProofBuffer {
  const exists = db.prepare<[], { name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name='bb_agent_teams_private_proofs'").get();
  if (!exists) return new PrivateProofBuffer();
  const rows = db.prepare<[], PrivateProofRow>('SELECT proof_kind AS kind,entity_id AS entityId,generation,record_version AS version,body FROM bb_agent_teams_private_proofs').all();
  return new PrivateProofBuffer(rows);
}

function persistPrivateProofs(db: Database.Database, proofs: PrivateProofBuffer): void {
  const rows = proofs.additions();
  const changes = proofs.changes();
  if (rows.length === 0 && changes.length === 0) return;
  const insert = db.prepare<[string, string, number, number, string]>('INSERT INTO bb_agent_teams_private_proofs(proof_kind,entity_id,generation,record_version,body) VALUES(?,?,?,?,?)');
  for (const row of rows) insert.run(row.kind, row.entityId, row.generation, row.version, row.body);
  const update = db.prepare<[string, string, string, number, number, string]>('UPDATE bb_agent_teams_private_proofs SET body=? WHERE proof_kind=? AND entity_id=? AND generation=? AND record_version=? AND body=?');
  for (const { expected, next } of changes) {
    if (update.run(next.body, expected.kind, expected.entityId, expected.generation, expected.version, expected.body).changes !== 1) throw new Error('Private assignment origin compare-and-swap lost its expected phase');
  }
}

/** A fresh JSON snapshot over SQLite; callbacks run synchronously inside BEGIN IMMEDIATE. */
export function createSqliteRepository(db:BbDatabase):Repository {
  const readTransaction=db.transaction(()=>loadState(db));
  const writeTransaction=<T>(change:(state:PluginState,proofs:PrivateProofTransaction)=>T):T=>db.transaction(()=>{
    const state=loadState(db);
    const proofs=loadPrivateProofs(db);
    const result=change(state,proofs);
    if(result!==null&&(typeof result==='object'||typeof result==='function')&&typeof (result as {then?:unknown}).then==='function')throw new TypeError('Repository.transaction callback must be synchronous');
    persistState(db,state);
    persistPrivateProofs(db,proofs);
    return detached(result);
  }).immediate() as T;
  return {
    read:()=>detached(readTransaction.deferred()),
    readWithProofs:()=>db.transaction(()=>({state:detached(loadState(db)),proofs:loadPrivateProofs(db).snapshot()})).deferred(),
    transaction:writeTransaction,
    close:()=>{if(db.open)db.close();},
  };
}
