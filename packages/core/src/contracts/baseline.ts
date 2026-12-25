import { z } from 'zod';
import { EXIT_HARNESS_ERROR, GateError } from '../errors.js';
import { FailureClusterSchema } from './golden-set.js';

export const TrialOutcomeSchema = z.object({
  trialIndex: z.number().int().nonnegative(),
  passed: z.boolean(),
  latencyMs: z.number().finite().nonnegative(),
  costUsd: z.number().finite().nonnegative(),
  cluster: FailureClusterSchema.optional(),
  failureReason: z.string().min(1).optional(),
});

export type TrialOutcome = z.infer<typeof TrialOutcomeSchema>;

export const CaseEvalResultSchema = z.object({
  caseId: z.string().min(1),
  tags: z.array(z.string().min(1)).default([]),
  critical: z.boolean().default(false),
  trials: z.array(TrialOutcomeSchema).min(1),
});

export type CaseEvalResult = z.infer<typeof CaseEvalResultSchema>;

export const SliceMetricSchema = z.object({
  tag: z.string().min(1),
  totalCases: z.number().int().nonnegative(),
  passedCases: z.number().int().nonnegative(),
  passAtK: z.number().finite().min(0).max(1),
  passCaretK: z.number().finite().min(0).max(1),
});

export type SliceMetric = z.infer<typeof SliceMetricSchema>;

export const CaseSummarySchema = z.object({
  critical: z.boolean(),
  passed: z.boolean(),
  passAtK: z.union([z.literal(0), z.literal(1)]),
  passCaretK: z.union([z.literal(0), z.literal(1)]),
  tags: z.array(z.string()),
  cluster: FailureClusterSchema.optional(),
});

export type CaseSummary = z.infer<typeof CaseSummarySchema>;

export const EvalSummarySchema = z.object({
  schemaVersion: z.literal('1.0'),
  suiteName: z.string().min(1),
  commitSha: z.string().min(1).optional(),
  timestamp: z.string().datetime(),
  k: z.number().int().positive(),
  totalCases: z.number().int().nonnegative(),
  passAtK: z.number().finite().min(0).max(1),
  passCaretK: z.number().finite().min(0).max(1),
  criticalTotal: z.number().int().nonnegative(),
  criticalPassed: z.number().int().nonnegative(),
  p95LatencyMs: z.number().finite().nonnegative(),
  costPer1kRunsUsd: z.number().finite().nonnegative(),
  slices: z.record(z.string(), SliceMetricSchema),
  clusters: z.record(z.string(), z.number().int().nonnegative()),
  cases: z.record(z.string(), CaseSummarySchema),
});

export type EvalSummary = z.infer<typeof EvalSummarySchema>;

export const SliceThresholdSchema = z.object({
  minPassCaretK: z.number().finite().min(0).max(1).optional(),
  maxPassCaretKDrop: z.number().finite().min(0).max(1).optional(),
});

export type SliceThreshold = z.infer<typeof SliceThresholdSchema>;

export const GatePolicySchema = z.object({
  maxCriticalRegressions: z.number().int().nonnegative().default(0),
  maxPassCaretKDrop: z.number().finite().min(0).max(1).default(0.02),
  maxPassAtKDrop: z.number().finite().min(0).max(1).optional(),
  maxLatencyIncreasePct: z.number().finite().nonnegative().default(0.15),
  maxCostIncreasePct: z.number().finite().nonnegative().default(0.15),
  sliceThresholds: z.record(z.string(), SliceThresholdSchema).default({}),
});

export type GatePolicy = z.infer<typeof GatePolicySchema>;

export interface GateCheckResult {
  name: string;
  currentDisplay: string;
  baselineDisplay: string;
  deltaDisplay: string;
  passed: boolean;
  limitDisplay: string;
  reason?: string | undefined;
}

export interface SliceDiff {
  tag: string;
  currentPassCaretK: number;
  baselinePassCaretK?: number | undefined;
  deltaPassCaretK?: number | undefined;
  passed: boolean;
}

export interface BaselineDiffResult {
  suiteName: string;
  baselineCommitSha?: string | undefined;
  passed: boolean;
  exitCode: 0 | 1;
  k: number;
  current: EvalSummary;
  baseline: EvalSummary;
  gates: GateCheckResult[];
  criticalRegressions: string[];
  sliceDiffs: SliceDiff[];
}

export function parseBaseline(raw: unknown): EvalSummary {
  const result = EvalSummarySchema.safeParse(raw);
  if (!result.success) {
    throw new GateError('GATE_BASELINE_INVALID', EXIT_HARNESS_ERROR, 'Invalid baseline summary', {
      issues: result.error.issues,
    });
  }
  return result.data;
}
