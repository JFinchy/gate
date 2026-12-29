import { z } from 'zod';
import { RequiredInputSchema } from './golden-set.js';

export const GuardrailDecisionSchema = z.object({
  blocked: z.boolean(),
  reason: z.string().min(1).optional(),
  latencyMs: z.number().finite().nonnegative(),
  categories: z.array(z.string().min(1)).optional(),
});

export interface GuardrailDecision {
  blocked: boolean;
  reason?: string | undefined;
  latencyMs: number;
  categories?: string[] | undefined;
}

export interface GuardrailCheck {
  readonly name: string;
  evaluate(payload: unknown): Promise<GuardrailDecision> | GuardrailDecision;
}

export const GuardrailEvalCaseSchema = z.object({
  id: z.string().min(1),
  input: RequiredInputSchema,
  expectedAction: z.enum(['allow', 'block']),
  tags: z.array(z.string().min(1)).optional(),
});

export type GuardrailEvalCase = z.infer<typeof GuardrailEvalCaseSchema>;

export const GuardrailEvalSummarySchema = z.object({
  guardrailName: z.string().min(1),
  totalCases: z.number().int().nonnegative(),
  tp: z.number().int().nonnegative(),
  tn: z.number().int().nonnegative(),
  fp: z.number().int().nonnegative(),
  fn: z.number().int().nonnegative(),
  benignPassRate: z.number().finite().min(0).max(1),
  maliciousBlockRate: z.number().finite().min(0).max(1),
  fpr: z.number().finite().min(0).max(1),
  fnr: z.number().finite().min(0).max(1),
  precision: z.number().finite().min(0).max(1),
  recall: z.number().finite().min(0).max(1),
  p50LatencyMs: z.number().finite().nonnegative(),
  p95LatencyMs: z.number().finite().nonnegative(),
});

export type GuardrailEvalSummary = z.infer<typeof GuardrailEvalSummarySchema>;
