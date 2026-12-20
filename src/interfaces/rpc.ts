import { defineRpcContract } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { COMMAND_NAMES, MAX_COMMAND_BYTES, jsonValueSchema } from './validation.js';

const commandType = z.enum(COMMAND_NAMES);
const commandInput = z.object({type:commandType,input:z.unknown()}).strict();
const error = z.object({code:z.string().min(1).max(64),message:z.string().min(1).max(2048),details:jsonValueSchema.optional()}).strict();
export const panelRpcResponseSchema = z.discriminatedUnion('ok',[
  z.object({ok:z.literal(true),result:jsonValueSchema}).strict(),
  z.object({ok:z.literal(false),error}).strict(),
]);
const projectId = z.string().min(1).max(256);

export const panelRpcContract = defineRpcContract({
  command:{input:commandInput,output:panelRpcResponseSchema},
  cliGrant:{input:z.object({projectId,ttlMs:z.number().int().min(60_000).max(60*60_000).optional()}).strict(),output:panelRpcResponseSchema},
  cliRevoke:{input:z.object({projectId,token:z.string().regex(/^[A-Za-z0-9_-]{43}$/)}).strict(),output:panelRpcResponseSchema},
});

export type PanelRpcContract = typeof panelRpcContract;
export { PANEL_REALTIME_CHANNEL } from './realtime.js';
export const PANEL_RPC_COMMAND_MAX_BYTES = MAX_COMMAND_BYTES;
