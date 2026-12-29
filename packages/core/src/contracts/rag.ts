import { z } from 'zod';

export const RetrievalCaseSchema = z.object({
  id: z.string().min(1),
  query: z.string().min(1),
  retrievedIds: z.array(z.string().min(1)),
  relevantIds: z.array(z.string().min(1)),
  relevanceGrades: z.record(z.string(), z.number().finite().nonnegative()).optional(),
});

export type RetrievalCase = z.infer<typeof RetrievalCaseSchema>;

export const RetrievalMetricsSchema = z.object({
  k: z.number().int().positive(),
  hitRateAtK: z.number().finite().min(0).max(1),
  recallAtK: z.number().finite().min(0).max(1),
  precisionAtK: z.number().finite().min(0).max(1),
  mrr: z.number().finite().min(0).max(1),
  ndcgAtK: z.number().finite().min(0).max(1),
});

export type RetrievalMetrics = z.infer<typeof RetrievalMetricsSchema>;

export const RetrievalThresholdsSchema = z.object({
  hitRateAtK: z.number().finite().min(0).max(1).optional(),
  recallAtK: z.number().finite().min(0).max(1).optional(),
  precisionAtK: z.number().finite().min(0).max(1).optional(),
  mrr: z.number().finite().min(0).max(1).optional(),
  ndcgAtK: z.number().finite().min(0).max(1).optional(),
});

export type RetrievalThresholds = z.infer<typeof RetrievalThresholdsSchema>;
