import {
  EXIT_ASSERTION_FAILURE,
  EXIT_HARNESS_ERROR,
  EXIT_PASS,
  FLOAT_EPSILON,
  GateError,
  type ModelAdapter,
  RequiredInputSchema,
  RubricItemSchema,
} from '@gate/core';
import { z } from 'zod';
import { evaluateBinaryRubric } from './judge.js';

export const CalibrationCaseSchema = z.object({
  id: z.string().min(1),
  input: RequiredInputSchema,
  candidateOutput: z.string(),
  rubric: z.array(RubricItemSchema).min(1),
  humanVerdict: z.boolean(),
  minPassScore: z.number().finite().optional(),
});

export type CalibrationCase = z.infer<typeof CalibrationCaseSchema>;

export const CalibrationSetSchema = z
  .object({
    schemaVersion: z.literal('1.0'),
    name: z.string().min(1),
    judgeModelId: z.string().min(1),
    cases: z.array(CalibrationCaseSchema).min(1),
  })
  .superRefine((val, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < val.cases.length; i += 1) {
      const c = val.cases[i];
      if (c === undefined) continue;
      if (seen.has(c.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['cases', i, 'id'],
          message: `Duplicate calibration case id: "${c.id}"`,
        });
      }
      seen.add(c.id);

      const seenRubrics = new Set<string>();
      for (let j = 0; j < c.rubric.length; j += 1) {
        const rubricItem = c.rubric[j];
        if (rubricItem === undefined) continue;
        if (seenRubrics.has(rubricItem.id)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['cases', i, 'rubric', j, 'id'],
            message: `Duplicate rubric id "${rubricItem.id}" in calibration case "${c.id}"`,
          });
        }
        seenRubrics.add(rubricItem.id);
      }
    }
  });

export type CalibrationSet = z.infer<typeof CalibrationSetSchema>;

export interface CalibrationPolicy {
  minAgreement?: number | undefined;
  minKappa?: number | undefined;
  judgeVotes?: number | undefined;
}

export interface CalibrationMismatch {
  caseId: string;
  humanVerdict: boolean;
  judgeVerdict: boolean;
  error?: string | undefined;
}

export interface JudgeCalibrationResult {
  suiteName: string;
  judgeModelId: string;
  totalCases: number;
  tp: number;
  tn: number;
  fp: number;
  fn: number;
  agreement: number;
  cohenKappa: number;
  judgeFpr: number;
  judgeFnr: number;
  mismatches: CalibrationMismatch[];
  passed: boolean;
  exitCode: 0 | 1;
}

export function parseCalibrationSet(raw: unknown): CalibrationSet {
  const parsed = CalibrationSetSchema.safeParse(raw);
  if (!parsed.success) {
    throw new GateError(
      'GATE_SCHEMA_INVALID',
      EXIT_HARNESS_ERROR,
      'Invalid CalibrationSet schema',
      {
        issues: parsed.error.issues,
      },
    );
  }
  return parsed.data;
}

export async function evaluateJudgeCalibration(
  judge: ModelAdapter,
  rawCalibrationSet: unknown,
  policy: CalibrationPolicy = {},
): Promise<JudgeCalibrationResult> {
  const calibrationSet = parseCalibrationSet(rawCalibrationSet);
  const minAgreement = policy.minAgreement ?? 0.85;
  const minKappa = policy.minKappa ?? 0.7;

  if (!Number.isFinite(minAgreement) || minAgreement < 0 || minAgreement > 1) {
    throw new GateError(
      'GATE_SCHEMA_INVALID',
      EXIT_HARNESS_ERROR,
      `Invalid minAgreement: expected finite number in [0, 1], got ${String(minAgreement)}`,
    );
  }
  if (!Number.isFinite(minKappa) || minKappa < -1 || minKappa > 1) {
    throw new GateError(
      'GATE_SCHEMA_INVALID',
      EXIT_HARNESS_ERROR,
      `Invalid minKappa: expected finite number in [-1, 1], got ${String(minKappa)}`,
    );
  }

  let tp = 0;
  let tn = 0;
  let fp = 0;
  let fn = 0;
  const mismatches: CalibrationMismatch[] = [];

  for (const c of calibrationSet.cases) {
    const verdict = await evaluateBinaryRubric(judge, {
      input: c.input,
      candidateOutput: c.candidateOutput,
      rubric: c.rubric,
      ...(c.minPassScore !== undefined ? { minPassScore: c.minPassScore } : {}),
      ...(policy.judgeVotes !== undefined ? { judgeVotes: policy.judgeVotes } : {}),
    });

    const judgePass = verdict.passed;
    if (verdict.error !== undefined) {
      // Malformed judge responses must never inflate true negatives or agreement.
      if (c.humanVerdict) {
        fn += 1;
      } else {
        fp += 1;
      }
      mismatches.push({
        caseId: c.id,
        humanVerdict: c.humanVerdict,
        judgeVerdict: judgePass,
        error: verdict.error,
      });
    } else if (c.humanVerdict && judgePass) {
      tp += 1;
    } else if (!c.humanVerdict && !judgePass) {
      tn += 1;
    } else if (!c.humanVerdict && judgePass) {
      fp += 1;
      mismatches.push({
        caseId: c.id,
        humanVerdict: false,
        judgeVerdict: true,
      });
    } else {
      fn += 1;
      mismatches.push({
        caseId: c.id,
        humanVerdict: true,
        judgeVerdict: false,
      });
    }
  }

  const total = calibrationSet.cases.length;
  const agreement = (tp + tn) / total;
  const pYesHuman = (tp + fn) / total;
  const pYesJudge = (tp + fp) / total;
  const pExpected = pYesHuman * pYesJudge + (1 - pYesHuman) * (1 - pYesJudge);
  const cohenKappa =
    Math.abs(1 - pExpected) < 1e-12
      ? agreement === 1
        ? 1
        : 0
      : (agreement - pExpected) / (1 - pExpected);

  const judgeFpr = tn + fp === 0 ? 0 : fp / (tn + fp);
  const judgeFnr = tp + fn === 0 ? 0 : fn / (tp + fn);
  const passed =
    agreement + FLOAT_EPSILON >= minAgreement && cohenKappa + FLOAT_EPSILON >= minKappa;

  return {
    suiteName: calibrationSet.name,
    judgeModelId: judge.modelId,
    totalCases: total,
    tp,
    tn,
    fp,
    fn,
    agreement,
    cohenKappa,
    judgeFpr,
    judgeFnr,
    mismatches,
    passed,
    exitCode: passed ? EXIT_PASS : EXIT_ASSERTION_FAILURE,
  };
}

export function formatCalibrationReport(result: JudgeCalibrationResult): string {
  const status = result.passed ? 'PASS' : 'FAIL (DRIFT)';
  const lines = [
    `Judge Calibration — ${result.suiteName} [${result.judgeModelId}] (${status}, n=${String(result.totalCases)})`,
    `Agreement: ${(result.agreement * 100).toFixed(1)}%  |  Cohen's κ: ${result.cohenKappa.toFixed(3)}`,
    `Judge FPR: ${(result.judgeFpr * 100).toFixed(1)}%  |  Judge FNR: ${(result.judgeFnr * 100).toFixed(1)}%`,
  ];
  if (result.mismatches.length > 0) {
    lines.push(
      `Mismatches: ${result.mismatches.map((m) => `${m.caseId} (human=${String(m.humanVerdict)}, judge=${String(m.judgeVerdict)})`).join(', ')}`,
    );
  }
  return lines.join('\n');
}
