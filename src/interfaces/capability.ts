import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { Json } from '../contracts/model.js';
import { InterfaceError } from './validation.js';

export const DEFAULT_CLI_GRANT_TTL_MS = 15 * 60_000;
export const MAX_CLI_GRANT_TTL_MS = 60 * 60_000;
export const MAX_CLI_GRANT_SCOPE_BYTES = 192 * 1024;
const MIN_CLI_GRANT_TTL_MS = 60_000;
const KEY_PREFIX = 'cli-grant:';

export interface CapabilityScope {
  userId: string;
  projectId: string;
  environmentIds: string[];
  resourceRoots: string[];
}
export interface CliCapability extends CapabilityScope { expiresAt: number; }
export interface CapabilityKv {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
}
export interface CapabilityOptions { now?: () => number; ttlMs?: number; }
export interface ResolveCapabilityOptions { now?: () => number; projectId?: string; }
export interface RevokeCapabilityOptions { now?: () => number; userId: string; projectId: string; }
export interface IssuedCapability { token: string; expiresAt: number; projectId: string; }

const scopeSchema = z.object({
  userId:z.string().min(1).max(256), projectId:z.string().min(1).max(256),
  environmentIds:z.array(z.string().min(1).max(256)).max(1000),
  resourceRoots:z.array(z.string().min(1).max(4096)).max(1000),
}).strict();
const recordSchema = z.object({
  scope:scopeSchema, expiresAt:z.number().int().positive(),
}).strict();

function tokenKey(token: string): string {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new InterfaceError('forbidden','Invalid CLI capability');
  const hash = createHash('sha256').update(token,'utf8').digest('hex');
  return KEY_PREFIX + hash;
}

function safeRecord(value: unknown) {
  const parsed = recordSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function validatedScope(scopeValue:CapabilityScope):ReturnType<typeof scopeSchema.parse> {
  const parsed=scopeSchema.safeParse(scopeValue);
  if(!parsed.success)throw new InterfaceError('validation','Invalid CLI grant scope');
  const bytes=new TextEncoder().encode(JSON.stringify(parsed.data)).byteLength;
  if(bytes>MAX_CLI_GRANT_SCOPE_BYTES)throw new InterfaceError('limit','CLI grant scope exceeds storage limit');
  return parsed.data;
}

function validatedTtl(ttlMs:number):number {
  if(!Number.isSafeInteger(ttlMs)||ttlMs<MIN_CLI_GRANT_TTL_MS||ttlMs>MAX_CLI_GRANT_TTL_MS){
    throw new InterfaceError('validation','CLI grant duration must be between 1 minute and 1 hour');
  }
  return ttlMs;
}

function expiration(now:number,ttlMs:number):number {
  if(!Number.isSafeInteger(now)||now<0)throw new InterfaceError('validation','Invalid system clock');
  const expiresAt=now+ttlMs;
  if(!Number.isSafeInteger(expiresAt))throw new InterfaceError('validation','CLI grant expiry is out of range');
  return expiresAt;
}

export async function issueCliCapability(kv:CapabilityKv,scopeValue:CapabilityScope,options:CapabilityOptions={}):Promise<IssuedCapability> {
  const scope=validatedScope(scopeValue);
  const ttlMs=validatedTtl(options.ttlMs??DEFAULT_CLI_GRANT_TTL_MS);
  const expiresAt=expiration(options.now?.()??Date.now(),ttlMs);
  const token=randomBytes(32).toString('base64url');
  const key=tokenKey(token);
  await kv.set(key,{scope,expiresAt} satisfies Json);
  return {token,expiresAt,projectId:scope.projectId};
}

export async function resolveCliCapability(kv: CapabilityKv, token: string, options: ResolveCapabilityOptions): Promise<CliCapability> {
  const key = tokenKey(token);
  const raw = await kv.get(key);
  const record = safeRecord(raw);
  if (!record) {
    if (raw !== undefined) await kv.delete(key);
    throw new InterfaceError('forbidden','Invalid or expired CLI capability');
  }
  if (record.expiresAt <= (options.now?.() ?? Date.now())) {
    await kv.delete(key);
    throw new InterfaceError('forbidden','Invalid or expired CLI capability');
  }
  if (options.projectId !== undefined && record.scope.projectId !== options.projectId) throw new InterfaceError('forbidden','CLI capability scope mismatch');
  return {...record.scope,expiresAt:record.expiresAt};
}

export async function revokeCliCapability(kv: CapabilityKv, token: string, options: RevokeCapabilityOptions): Promise<boolean> {
  const key = tokenKey(token);
  const raw = await kv.get(key);
  if (raw === undefined) return false;
  const record = safeRecord(raw);
  if (!record) {
    await kv.delete(key);
    throw new InterfaceError('forbidden','Invalid CLI capability');
  }
  if (record.scope.userId !== options.userId || record.scope.projectId !== options.projectId) {
    throw new InterfaceError('forbidden','Access denied');
  }
  await kv.delete(key);
  return record.expiresAt > (options.now?.() ?? Date.now());
}
