import { describe, expect, it } from 'vitest';
import {
  type CaseEvalResult,
  GateError,
  computeCaseTrialMetrics,
  computePercentile,
  estimatePassAtK,
  summarizeEvalRun,
} from '../src/index.js';

describe('@gate/core trial math', () => {
  it('computes pass@k and pass^k for 0/3, 1/3, and 3/3 trials', () => {
    const mk = (flags: boolean[]) =>
      flags.map((passed, trialIndex) => ({
        trialIndex,
        passed,
        latencyMs: 100,
        costUsd: 0.001,
      }));

    expect(computeCaseTrialMetrics(mk([false, false, false]))).toEqual({
      passAtK: 0,
      passCaretK: 0,
      passedCount: 0,
      k: 3,
    });
    expect(computeCaseTrialMetrics(mk([false, true, false]))).toEqual({
      passAtK: 1,
      passCaretK: 0,
      passedCount: 1,
      k: 3,
    });
    expect(computeCaseTrialMetrics(mk([true, true, true]))).toEqual({
      passAtK: 1,
      passCaretK: 1,
      passedCount: 3,
      k: 3,
    });

    expect(() => computeCaseTrialMetrics([])).toThrowError(GateError);
  });

  it('computes unbiased combinatorial estimatePassAtK and rejects invalid bounds', () => {
    expect(estimatePassAtK(10, 0, 1)).toBe(0);
    expect(estimatePassAtK(10, 10, 3)).toBe(1);
    expect(estimatePassAtK(10, 8, 3)).toBe(1);
    expect(estimatePassAtK(5, 2, 2)).toBeCloseTo(0.7, 10);

    expect(() => estimatePassAtK(0, 0, 1)).toThrowError(GateError);
    expect(() => estimatePassAtK(5, 6, 1)).toThrowError(GateError);
    expect(() => estimatePassAtK(5, 2, 6)).toThrowError(GateError);
    expect(() => estimatePassAtK(5, 2.5, 2)).toThrowError(GateError);
  });

  it('computes nearest-rank percentiles without mutating input', () => {
    const input = [50, 10, 40, 20, 30];
    const snapshot = [...input];
    expect(computePercentile(input, 95)).toBe(50);
    expect(computePercentile(input, 50)).toBe(30);
    expect(input).toEqual(snapshot);
    expect(computePercentile([], 95)).toBe(0);
    expect(() => computePercentile(input, 0)).toThrowError(GateError);
    expect(() => computePercentile([10, Number.NaN, 30], 95)).toThrowError(GateError);
    const oneToHundred = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(computePercentile(oneToHundred, 14)).toBe(14);
    expect(computePercentile(oneToHundred, 7)).toBe(7);
    expect(computePercentile(oneToHundred, 28)).toBe(28);
  });

  it('summarizes an eval run into slices, clusters, p95 latency, and cost per 1k runs', () => {
    const results: CaseEvalResult[] = [
      {
        caseId: 'c1',
        tags: ['happy-path', 'pii-heavy'],
        critical: true,
        trials: [
          { trialIndex: 0, passed: true, latencyMs: 100, costUsd: 0.001 },
          { trialIndex: 1, passed: true, latencyMs: 200, costUsd: 0.001 },
        ],
      },
      {
        caseId: 'c2',
        tags: ['adversarial'],
        critical: false,
        trials: [
          {
            trialIndex: 0,
            passed: false,
            latencyMs: 1000,
            costUsd: 0.003,
            cluster: 'wrong_route',
          },
          { trialIndex: 1, passed: true, latencyMs: 300, costUsd: 0.003 },
        ],
      },
      {
        caseId: 'c3',
        tags: ['adversarial'],
        critical: false,
        trials: [
          { trialIndex: 0, passed: false, latencyMs: 400, costUsd: 0.002 },
          {
            trialIndex: 1,
            passed: false,
            latencyMs: 500,
            costUsd: 0.002,
            cluster: 'schema_mismatch',
          },
        ],
      },
    ];

    const summary = summarizeEvalRun({
      suiteName: 'order-support-dag',
      commitSha: 'abc1234',
      timestamp: '2026-12-20T00:00:00.000Z',
      results,
    });

    expect(summary.k).toBe(2);
    expect(summary.totalCases).toBe(3);
    expect(summary.passAtK).toBeCloseTo(2 / 3, 10);
    expect(summary.passCaretK).toBeCloseTo(1 / 3, 10);
    expect(summary.criticalTotal).toBe(1);
    expect(summary.criticalPassed).toBe(1);
    expect(summary.p95LatencyMs).toBe(1000);
    expect(summary.costPer1kRunsUsd).toBeCloseTo((0.012 / 6) * 1000, 10);
    expect(summary.clusters).toEqual({
      wrong_route: 1,
      unknown: 1,
    });
    expect(summary.slices.adversarial).toEqual({
      tag: 'adversarial',
      totalCases: 2,
      passedCases: 0,
      passAtK: 0.5,
      passCaretK: 0,
    });
    expect(summary.slices['happy-path']?.passCaretK).toBe(1);
  });

  it('rejects empty results or mismatched trial counts across cases', () => {
    expect(() => summarizeEvalRun({ suiteName: 's', results: [] })).toThrowError(GateError);
    expect(() =>
      summarizeEvalRun({
        suiteName: 's',
        results: [
          {
            caseId: 'c1',
            tags: [],
            critical: false,
            trials: [{ trialIndex: 0, passed: true, latencyMs: 10, costUsd: 0 }],
          },
          {
            caseId: 'c2',
            tags: [],
            critical: false,
            trials: [
              { trialIndex: 0, passed: true, latencyMs: 10, costUsd: 0 },
              { trialIndex: 1, passed: true, latencyMs: 10, costUsd: 0 },
            ],
          },
        ],
      }),
    ).toThrowError(GateError);
    expect(() =>
      summarizeEvalRun({
        suiteName: 's',
        results: [
          {
            caseId: 'c1',
            tags: [],
            critical: false,
            trials: [{ trialIndex: 0, passed: true, latencyMs: -5, costUsd: 0 }],
          },
        ],
      }),
    ).toThrowError(GateError);
    expect(() =>
      summarizeEvalRun({
        suiteName: 's',
        results: [
          {
            caseId: 'c1',
            tags: [],
            critical: false,
            trials: [{ trialIndex: 0, passed: true, latencyMs: 10, costUsd: Number.NaN }],
          },
        ],
      }),
    ).toThrowError(GateError);
  });
});
