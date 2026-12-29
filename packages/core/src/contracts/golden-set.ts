import { z } from 'zod';
import { EXIT_HARNESS_ERROR, GateError } from '../errors.js';

export const FailureClusterSchema = z.enum([
  'wrong_route',
  'schema_mismatch',
  'pii_leak',
  'prompt_injection',
  'forbidden_tool',
  'loop_break',
  'rubric_fail',
  'budget_exceeded',
  'tool_crash',
  'retrieval_miss',
  'hallucination',
  'guardrail_false_positive',
  'guardrail_false_negative',
  'unknown',
]);

export type FailureCluster = z.infer<typeof FailureClusterSchema>;

export const RubricItemSchema = z
  .object({
    id: z.string().min(1),
    criterion: z.string().min(1),
    weight: z
      .number()
      .finite()
      .refine((w) => w !== 0, { message: 'Rubric weight must be non-zero' })
      .default(1),
    critical: z.boolean().default(false),
  })
  .strict();

export type RubricItem = z.infer<typeof RubricItemSchema>;

export const DeterministicExpectationsSchema = z.object({
  route: z.array(z.string().min(1)).optional(),
  requiredTools: z.array(z.string().min(1)).optional(),
  forbiddenTools: z.array(z.string().min(1)).optional(),
  mustContainFacts: z.array(z.string().min(1)).optional(),
  maxTokens: z.number().int().positive().optional(),
  maxHops: z.number().int().positive().optional(),
  maxLatencyMs: z.number().finite().nonnegative().optional(),
  minPassScore: z.number().finite().optional(),
});

export type DeterministicExpectations = z.infer<typeof DeterministicExpectationsSchema>;

export type GoldenCaseInput = NonNullable<unknown> | null;

export const RequiredInputSchema = z.custom<GoldenCaseInput>((val) => val !== undefined, {
  message: 'Case input is required',
});

export const GoldenCaseSchema = z.object({
  id: z.string().min(1),
  description: z.string().min(1).optional(),
  input: RequiredInputSchema,
  tags: z.array(z.string().min(1)).default([]),
  critical: z.boolean().default(false),
  reviewed: z.boolean().optional(),
  expected: DeterministicExpectationsSchema.optional(),
  rubric: z.array(RubricItemSchema).default([]),
});

export type GoldenCase = z.infer<typeof GoldenCaseSchema>;

export const GoldenSetSchema = z
  .object({
    schemaVersion: z.literal('1.0'),
    name: z.string().min(1),
    description: z.string().min(1).optional(),
    cases: z.array(GoldenCaseSchema).min(1),
  })
  .superRefine((val, ctx) => {
    const seenCases = new Set<string>();
    for (let i = 0; i < val.cases.length; i += 1) {
      const testCase = val.cases[i];
      if (testCase === undefined) {
        continue;
      }
      if (seenCases.has(testCase.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['cases', i, 'id'],
          message: `Duplicate case id: ${testCase.id}`,
        });
      }
      seenCases.add(testCase.id);

      const seenRubrics = new Set<string>();
      for (let j = 0; j < testCase.rubric.length; j += 1) {
        const rubricItem = testCase.rubric[j];
        if (rubricItem === undefined) {
          continue;
        }
        if (seenRubrics.has(rubricItem.id)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['cases', i, 'rubric', j, 'id'],
            message: `Duplicate rubric id "${rubricItem.id}" in case "${testCase.id}"`,
          });
        }
        seenRubrics.add(rubricItem.id);
      }
    }
  });

export type GoldenSet = z.infer<typeof GoldenSetSchema>;

export function parseGoldenSet(raw: unknown): GoldenSet {
  const result = GoldenSetSchema.safeParse(raw);
  if (!result.success) {
    throw new GateError('GATE_SCHEMA_INVALID', EXIT_HARNESS_ERROR, 'Invalid GoldenSet schema', {
      issues: result.error.issues,
    });
  }
  return result.data;
}
