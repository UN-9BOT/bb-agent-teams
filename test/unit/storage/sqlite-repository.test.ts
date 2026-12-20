import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { emptyState, member, scenario, team } from '../../fixtures/state.js';
import { createSqliteRepository, migrations } from '../../../src/storage/index.js';

const temporaryDirectories:string[]=[];
afterEach(()=>{for(const directory of temporaryDirectories.splice(0))rmSync(directory,{recursive:true,force:true});});
function databaseFile():string {const directory=mkdtempSync(join(tmpdir(),'bb-agent-teams-sqlite-'));temporaryDirectories.push(directory);return join(directory,'state.db');}
function openDatabase(path=':memory:'):Database.Database {const db=new Database(path);db.pragma('busy_timeout = 1000');db.exec(migrations.join('\n'));return db;}

describe('SQLite repository U07.01–02',()=>{
  it('upgrades actual V1 SQL without rewriting legacy projection bodies or creating private authority',()=>{
    const path=databaseFile();const db=new Database(path);db.exec(migrations[0]!);
    const legacy=team();const body=JSON.stringify(legacy);
    db.prepare<[string,string,string,string,number,number,number,string]>('INSERT INTO bb_agent_teams_teams(team_id,project_id,origin_thread_id,status,plan_version,created_at,updated_at,body) VALUES(?,?,?,?,?,?,?,?)')
      .run(legacy.id,legacy.projectId,legacy.originThreadId,legacy.status,legacy.planVersion,legacy.createdAt,legacy.updatedAt,body);
    expect(db.prepare('SELECT schema_version FROM bb_agent_teams_meta').get()).toEqual({schema_version:1});
    db.exec(migrations[1]!);
    const repository=createSqliteRepository(db);
    expect(repository.read()).toEqual({...emptyState(),schemaVersion:2,teams:[legacy]});
    expect(db.prepare('SELECT body FROM bb_agent_teams_teams').get()).toEqual({body});
    expect(db.prepare('SELECT COUNT(*) AS count FROM bb_agent_teams_private_proofs').get()).toEqual({count:0});
    db.exec(migrations[1]!);
    expect(repository.read().teams).toEqual([legacy]);
    expect(db.prepare('SELECT COUNT(*) AS count FROM bb_agent_teams_private_proofs').get()).toEqual({count:0});
    repository.close();
    const reopened=createSqliteRepository(openDatabase(path));
    expect(reopened.readWithProofs().state).toEqual({...emptyState(),schemaVersion:2,teams:[legacy]});
    expect(reopened.readWithProofs().proofs.latest('report-acceptance','legacy')).toBeNull();
    reopened.close();
  });

  it('creates a usable schema and preserves every collection across reopen',()=>{
    const path=databaseFile();const db=openDatabase(path);const repository=createSqliteRepository(db);const expected={...scenario(),schemaVersion:2};
    expect(db.prepare("PRAGMA index_list('bb_agent_teams_members')").all()).toEqual(expect.arrayContaining([expect.objectContaining({name:'bb_agent_teams_members_live_thread',unique:1})]));
    repository.transaction(state=>{Object.assign(state,expected);});repository.close();
    const reopened=createSqliteRepository(openDatabase(path));
    expect(reopened.read()).toEqual(expected);
    reopened.close();expect(()=>reopened.close()).not.toThrow();
  });

  it('requires schema setup through the BB migration runner before reads',()=>{
    const db=new Database(':memory:');const repository=createSqliteRepository(db);
    expect(()=>repository.read()).toThrow('Agent Teams storage migrations have not been applied through BB storage.migrate');repository.close();
    const partialDb=new Database(':memory:');partialDb.exec('CREATE TABLE bb_agent_teams_meta (singleton INTEGER PRIMARY KEY CHECK(singleton=1), schema_version INTEGER NOT NULL, sequence INTEGER NOT NULL)');
    const partial=createSqliteRepository(partialDb);expect(()=>partial.read()).toThrow('Agent Teams storage migrations have not been applied through BB storage.migrate');partial.close();
  });

  it('returns a detached snapshot rather than a live database view',()=>{
    const db=openDatabase();const repository=createSqliteRepository(db);
    repository.transaction(state=>{state.teams.push(team());});
    const snapshot=repository.read();snapshot.teams[0].name='changed';snapshot.teams[0].limits.parallel=99;snapshot.events.push({id:'local',sequence:1,teamId:'team',subjectId:'team',memberId:null,type:'local',summary:'local only',createdAt:1});
    expect(repository.read()).toEqual({...emptyState(),schemaVersion:2,teams:[team()]});repository.close();
  });

  it('rolls back state, event, and outbox writes together and remains usable',()=>{
    const db=openDatabase();const repository=createSqliteRepository(db);const before=repository.read();
    expect(()=>repository.transaction(state=>{
      state.teams.push(team());state.sequence=1;state.events.push({id:'event',sequence:1,teamId:'team',subjectId:'team',memberId:null,type:'change',summary:'change',createdAt:1});
      state.outbox.push({id:'outbox',teamId:'team',kind:'notification',recipientId:'captain',attemptId:null,eventId:'event',operationKey:'notification:event',text:'safe notice',status:'pending',threadId:'captain-thread',queueId:null,requestId:null,cursorBefore:0,createdAt:1,error:null,leaseToken:null});
      throw new Error('injected between persistence writes');
    })).toThrow('injected between persistence writes');
    expect(repository.read()).toEqual(before);
    repository.transaction(state=>{state.teams.push(team());});
    expect(repository.read().teams).toEqual([team()]);repository.close();
  });

  it('refuses asynchronous callbacks before they can commit',async()=>{
    const db=openDatabase();const repository=createSqliteRepository(db);
    expect(()=>repository.transaction(async state=>{state.teams.push(team());await Promise.resolve();})).toThrow('Repository.transaction callback must be synchronous');
    await Promise.resolve();expect(repository.read().teams).toEqual([]);repository.close();
  });

  it('rejects duplicate active worker-thread bindings atomically',()=>{
    const db=openDatabase();const repository=createSqliteRepository(db);
    expect(()=>repository.transaction(state=>{state.members.push(member(),member({id:'second',name:'Second',threadId:'fox-thread'}));})).toThrow();
    expect(repository.read().members).toEqual([]);repository.close();
  });

  it('serializes independent connections without losing a committed update',()=>{
    const path=databaseFile();const first=createSqliteRepository(openDatabase(path));const second=createSqliteRepository(openDatabase(path));
    first.transaction(state=>{state.teams.push(team({id:'first'}));});
    second.transaction(state=>{state.teams.push(team({id:'second'}));});
    expect(first.read().teams.map(item=>item.id).sort()).toEqual(['first','second']);
    first.close();second.close();
  });
});
