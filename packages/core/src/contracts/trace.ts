import { z } from 'zod';
import { type PiiFinding, PiiFindingSchema } from './pii.js';

export interface BaseTraceEvent {
  timestampMs: number;
  runId: string;
  nodeId: string;
  durationMs?: number | undefined;
}

export type TraceEvent =
  | (BaseTraceEvent & { type: 'node_enter'; inputBytes: number })
  | (BaseTraceEvent & {
      type: 'node_exit';
      outputBytes: number;
      tokensIn?: number | undefined;
      tokensOut?: number | undefined;
    })
  | (BaseTraceEvent & {
      type: 'tool_call';
      toolName: string;
      argsHash: string;
      payloadBytes: number;
    })
  | (BaseTraceEvent & {
      type: 'tool_error';
      toolName: string;
      errorCode: string;
      leakedStackTrace: boolean;
    })
  | (BaseTraceEvent & { type: 'pii_detected'; findings: PiiFinding[] })
  | (BaseTraceEvent & {
      type: 'loop_break';
      reason: 'max_hops' | 'max_tokens' | 'repeated_fault';
      hopCount: number;
    });

const BaseTraceEventFields = {
  timestampMs: z.number().finite().nonnegative(),
  runId: z.string().min(1),
  nodeId: z.string().min(1),
  durationMs: z.number().finite().nonnegative().optional(),
};

export const TraceEventSchema = z.discriminatedUnion('type', [
  z.object({
    ...BaseTraceEventFields,
    type: z.literal('node_enter'),
    inputBytes: z.number().int().nonnegative(),
  }),
  z.object({
    ...BaseTraceEventFields,
    type: z.literal('node_exit'),
    outputBytes: z.number().int().nonnegative(),
    tokensIn: z.number().int().nonnegative().optional(),
    tokensOut: z.number().int().nonnegative().optional(),
  }),
  z.object({
    ...BaseTraceEventFields,
    type: z.literal('tool_call'),
    toolName: z.string().min(1),
    argsHash: z.string().min(1),
    payloadBytes: z.number().int().nonnegative(),
  }),
  z.object({
    ...BaseTraceEventFields,
    type: z.literal('tool_error'),
    toolName: z.string().min(1),
    errorCode: z.string().min(1),
    leakedStackTrace: z.boolean(),
  }),
  z.object({
    ...BaseTraceEventFields,
    type: z.literal('pii_detected'),
    findings: z.array(PiiFindingSchema),
  }),
  z.object({
    ...BaseTraceEventFields,
    type: z.literal('loop_break'),
    reason: z.enum(['max_hops', 'max_tokens', 'repeated_fault']),
    hopCount: z.number().int().nonnegative(),
  }),
]);
