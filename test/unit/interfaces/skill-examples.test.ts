import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { parseCommand } from '../../../src/interfaces/validation.js';

describe('Agent Teams skill examples',()=>{
  it('parses every command example against the public strict schema',async()=>{
    const markdown=await readFile(new URL('../../../skills/agent-teams/SKILL.md',import.meta.url),'utf8');
    const examples=[...markdown.matchAll(/```json agent-teams ([\w.]+)\r?\n([\s\S]*?)```/g)];
    expect(examples.map(match=>match[1])).toEqual(['task.get','team.page','team.page','team.page','team.create','team.start','plan.apply','attempt.report','message.send','task.reconcile']);
    for(const [,type,json] of examples)parseCommand({type,input:JSON.parse(json)});
  });
});
