import { describe, expect, it, vi } from 'vitest';
import { issueCliCapability, resolveCliCapability, revokeCliCapability, type CapabilityScope } from '../../../src/interfaces/capability.js';

function storage() {
  const rows = new Map<string, unknown>();
  return { rows, kv: {
    get: vi.fn(async (key: string) => rows.get(key)),
    set: vi.fn(async (key: string, value: unknown) => { rows.set(key, value); }),
    delete: vi.fn(async (key: string) => { rows.delete(key); }),
    list: vi.fn(async (prefix?: string) => [...rows.keys()].filter(key => !prefix || key.startsWith(prefix))),
  } };
}
const scope: CapabilityScope = { userId:'owner',projectId:'project',environmentIds:['environment'],resourceRoots:['/project'] };

describe('CLI capabilities', () => {
  it('stores a hash and a frozen scope, never the bearer', async () => {
    const db = storage();
    const granted = await issueCliCapability(db.kv, scope, { now: () => 10_000 });
    expect(granted.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(granted.expiresAt).toBe(10_000 + 15 * 60_000);
    expect(JSON.stringify([...db.rows.values()])).not.toContain(granted.token);
    expect(await resolveCliCapability(db.kv, granted.token, { now: () => 10_001, projectId:'project' })).toEqual({ ...scope, expiresAt:granted.expiresAt });
  });

  it('freezes environment and resource scope at grant time',async()=>{
    const db=storage();
    const mutable:CapabilityScope={userId:'owner',projectId:'project',environmentIds:['environment'],resourceRoots:['/project']};
    const granted=await issueCliCapability(db.kv,mutable,{now:()=>1});
    mutable.environmentIds.push('new-environment');
    mutable.resourceRoots.push('/new-root');
    await expect(resolveCliCapability(db.kv,granted.token,{now:()=>2,projectId:'project'})).resolves.toEqual({
      userId:'owner',projectId:'project',environmentIds:['environment'],resourceRoots:['/project'],expiresAt:granted.expiresAt,
    });
  });

  it('denies expired, revoked and cross-project capabilities', async () => {
    const db = storage();
    const granted = await issueCliCapability(db.kv, scope, { now: () => 1 });
    await expect(resolveCliCapability(db.kv,granted.token,{now:()=>2,projectId:'other'})).rejects.toMatchObject({code:'forbidden'});
    await expect(resolveCliCapability(db.kv,granted.token,{now:()=>granted.expiresAt,projectId:'project'})).rejects.toMatchObject({code:'forbidden'});
    expect(db.rows.size).toBe(0);
    const revoked = await issueCliCapability(db.kv,scope,{now:()=>100});
    expect(await revokeCliCapability(db.kv,revoked.token,{userId:'owner',projectId:'project',now:()=>101})).toBe(true);
    await expect(resolveCliCapability(db.kv,revoked.token,{now:()=>102,projectId:'project'})).rejects.toMatchObject({code:'forbidden'});
  });

  it('rejects invalid grant scope, duration, and expiry before storage',async()=>{
    const db=storage();
    await expect(issueCliCapability(db.kv,{...scope,userId:''},{now:()=>1})).rejects.toMatchObject({code:'validation'});
    await expect(issueCliCapability(db.kv,scope,{now:()=>1,ttlMs:59_999})).rejects.toMatchObject({code:'validation'});
    await expect(issueCliCapability(db.kv,scope,{now:()=>1,ttlMs:60*60_000+1})).rejects.toMatchObject({code:'validation'});
    await expect(issueCliCapability(db.kv,scope,{now:()=>-1})).rejects.toMatchObject({code:'validation'});
    await expect(issueCliCapability(db.kv,scope,{now:()=>Number.MAX_SAFE_INTEGER-1_000})).rejects.toMatchObject({code:'validation'});
    expect(db.rows.size).toBe(0);
  });

  it('fails closed when the frozen scope would exceed the KV row budget',async()=>{
    const db=storage();
    const oversized:CapabilityScope={
      userId:'owner',projectId:'project',environmentIds:['environment'],
      resourceRoots:Array.from({length:120},(_,index)=>'/' + index + '/' + 'x'.repeat(2048)),
    };
    await expect(issueCliCapability(db.kv,oversized,{now:()=>1})).rejects.toMatchObject({code:'limit'});
    expect(db.rows.size).toBe(0);
  });

  it('allows only the trusted grant owner to revoke', async () => {
    const db = storage();
    const granted = await issueCliCapability(db.kv,scope,{now:()=>1});
    await expect(revokeCliCapability(db.kv,granted.token,{userId:'intruder',projectId:'project',now:()=>2})).rejects.toMatchObject({code:'forbidden'});
    expect(db.rows.size).toBe(1);
  });
});
