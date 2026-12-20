import { z } from 'zod';

export const id = z.string().min(1).max(256);
export const text = (max: number) => z.string().min(1).max(max);
export const optionalText = (max: number) => z.string().max(max);
export const strings = (maxItems: number, maxText: number) => z.array(text(maxText)).max(maxItems);

function isSafeArtifactPath(value:string):boolean {
  if(value.trim().length===0||value.includes(String.fromCharCode(0))||value.includes(String.fromCharCode(92))||value.startsWith('/')||/^[A-Za-z]:/.test(value))return false;
  return value.split('/').every(segment=>segment!==''&&segment!=='.'&&segment!=='..');
}
const artifactPath=text(2048).refine(isSafeArtifactPath,{message:'Artifact path must be a repository-relative file path'});
export const artifact = z.object({kind:z.enum(['sha','immutable']),value:text(2048),resource:text(2048),path:artifactPath.optional()}).strict();

const check = z.object({command:text(2048),status:z.enum(['passed','failed','not_run']),detail:optionalText(4096).optional()}).strict();
const finding = z.object({id,location:text(2048),reason:text(4096),severity:z.enum(['low','medium','high','blocker']),expectedCheck:text(2048)}).strict();
export const taskResult = z.object({
  outcome:z.enum(['succeeded','failed','blocked']),summary:optionalText(20_000),
  evidence:strings(200,4096),checks:z.array(check).max(200),artifact:artifact.optional(),
  verdict:z.enum(['approved','changes_requested','needs_decision']).optional(),findings:z.array(finding).max(200).optional(),
}).strict();
