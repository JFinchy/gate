import type {
  CaseEvalResult,
  CaseSummary,
  EvalSummary,
  SliceMetric,
  TrialOutcome,
} from './contracts/baseline.js';
import type { FailureCluster } from './contracts/golden-set.js';
import { EXIT_HARNESS_ERROR, GateError } from './errors.js';

export interface CaseTrialMetrics {
  passAtK: 0 | 1;
  passCaretK: 0 | 1;
  passedCount: number;
  k: number;
}

export function computeCaseTrialMetrics(trials: readonly TrialOutcome[]): CaseTrialMetrics {
  if (trials.length === 0) {
    throw new GateError(
      'GATE_SCHEMA_INVALID',
      EXIT_HARNESS_ERROR,
      'At least one trial outcome is required',
    );
  }
  let passedCount = 0;
  for (const trial of trials) {
    if (trial.passed) {
      passedCount += 1;
    }
  }
  return {
    passAtK: passedCount >= 1 ? 1 : 0,
    passCaretK: passedCount === trials.length ? 1 : 0,
    passedCount,
    k: trials.length,
  };
}

export function estimatePassAtK(n: number, c: number, k: number): number {
  if (
    !Number.isInteger(n) ||
    !Number.isInteger(c) ||
    !Number.isInteger(k) ||
    n < 1 ||
    k < 1 ||
    k > n ||
    c < 0 ||
    c > n
  ) {
    throw new GateError(
      'GATE_SCHEMA_INVALID',
      EXIT_HARNESS_ERROR,
      `Invalid pass@k bounds: n=${n}, c=${c}, k=${k}`,
    );
  }
  if (n - c < k) {
    return 1;
  }
  if (c === 0) {
    return 0;
  }
  let failProduct = 1;
  for (let i = 0; i < k; i += 1) {
    failProduct *= (n - c - i) / (n - i);
  }
  return Math.min(1, Math.max(0, 1 - failProduct));
}

export function computePercentile(values: readonly number[], p: number): number {
  if (!Number.isFinite(p) || p <= 0 || p > 100) {
    throw new GateError(
      'GATE_SCHEMA_INVALID',
      EXIT_HARNESS_ERROR,
      `Percentile p must be in (0, 100], got ${p}`,
    );
  }
  if (values.length === 0) {
    return 0;
  }
  for (const val of values) {
    if (!Number.isFinite(val)) {
      throw new GateError(
        'GATE_SCHEMA_INVALID',
        EXIT_HARNESS_ERROR,
        `Percentile values must be finite numbers, got ${String(val)}`,
      );
    }
  }
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p * sorted.length) / 100) - 1));
  return sorted[idx] ?? 0;
}

export interface SummarizeEvalRunInput {
  suiteName: string;
  commitSha?: string | undefined;
  timestamp?: string | undefined;
  results: readonly CaseEvalResult[];
}

export function summarizeEvalRun(input: SummarizeEvalRunInput): EvalSummary {
  const first = input.results[0];
  if (first === undefined) {
    throw new GateError(
      'GATE_SCHEMA_INVALID',
      EXIT_HARNESS_ERROR,
      'Cannot summarize an empty results array',
    );
  }
  const k = first.trials.length;
  if (k === 0) {
    throw new GateError(
      'GATE_SCHEMA_INVALID',
      EXIT_HARNESS_ERROR,
      `Case "${first.caseId}" must contain at least one trial`,
    );
  }

  let passAtKSum = 0;
  let passCaretKSum = 0;
  let criticalTotal = 0;
  let criticalPassed = 0;
  let totalCostUsd = 0;
  let totalTrials = 0;
  const allLatencies: number[] = [];

  const cases: Record<string, CaseSummary> = {};
  const clusters: Record<string, number> = {};
  const sliceAccum = new Map<
    string,
    { totalCases: number; passedCases: number; passAtKSum: number; passCaretKSum: number }
  >();

  for (const result of input.results) {
    if (Object.hasOwn(cases, result.caseId)) {
      throw new GateError(
        'GATE_SCHEMA_INVALID',
        EXIT_HARNESS_ERROR,
        `Duplicate caseId in eval results: "${result.caseId}"`,
      );
    }
    if (result.trials.length !== k) {
      throw new GateError(
        'GATE_SCHEMA_INVALID',
        EXIT_HARNESS_ERROR,
        `Inconsistent trial count for case "${result.caseId}": expected ${k}, got ${result.trials.length}`,
      );
    }

    const metrics = computeCaseTrialMetrics(result.trials);
    const casePassed = metrics.passCaretK === 1;

    passAtKSum += metrics.passAtK;
    passCaretKSum += metrics.passCaretK;
    if (result.critical) {
      criticalTotal += 1;
      if (casePassed) {
        criticalPassed += 1;
      }
    }

    for (const trial of result.trials) {
      if (!Number.isFinite(trial.latencyMs) || trial.latencyMs < 0) {
        throw new GateError(
          'GATE_SCHEMA_INVALID',
          EXIT_HARNESS_ERROR,
          `Invalid latencyMs for case "${result.caseId}" trial ${trial.trialIndex}: ${String(trial.latencyMs)}`,
        );
      }
      if (!Number.isFinite(trial.costUsd) || trial.costUsd < 0) {
        throw new GateError(
          'GATE_SCHEMA_INVALID',
          EXIT_HARNESS_ERROR,
          `Invalid costUsd for case "${result.caseId}" trial ${trial.trialIndex}: ${String(trial.costUsd)}`,
        );
      }
      totalCostUsd += trial.costUsd;
      totalTrials += 1;
      allLatencies.push(trial.latencyMs);
    }

    let failureCluster: FailureCluster | undefined;
    if (!casePassed) {
      const firstFail = result.trials.find((t) => !t.passed);
      failureCluster = firstFail?.cluster ?? 'unknown';
      clusters[failureCluster] = (clusters[failureCluster] ?? 0) + 1;
    }

    cases[result.caseId] = {
      critical: result.critical,
      passed: casePassed,
      passAtK: metrics.passAtK,
      passCaretK: metrics.passCaretK,
      tags: [...result.tags],
      ...(failureCluster !== undefined ? { cluster: failureCluster } : {}),
    };

    const uniqueTags = new Set(result.tags);
    for (const tag of uniqueTags) {
      const acc = sliceAccum.get(tag) ?? {
        totalCases: 0,
        passedCases: 0,
        passAtKSum: 0,
        passCaretKSum: 0,
      };
      acc.totalCases += 1;
      if (casePassed) {
        acc.passedCases += 1;
      }
      acc.passAtKSum += metrics.passAtK;
      acc.passCaretKSum += metrics.passCaretK;
      sliceAccum.set(tag, acc);
    }
  }

  const slices: Record<string, SliceMetric> = {};
  for (const [tag, acc] of sliceAccum.entries()) {
    slices[tag] = {
      tag,
      totalCases: acc.totalCases,
      passedCases: acc.passedCases,
      passAtK: acc.passAtKSum / acc.totalCases,
      passCaretK: acc.passCaretKSum / acc.totalCases,
    };
  }

  const totalCases = input.results.length;
  return {
    schemaVersion: '1.0',
    suiteName: input.suiteName,
    ...(input.commitSha !== undefined ? { commitSha: input.commitSha } : {}),
    timestamp: input.timestamp ?? new Date().toISOString(),
    k,
    totalCases,
    passAtK: passAtKSum / totalCases,
    passCaretK: passCaretKSum / totalCases,
    criticalTotal,
    criticalPassed,
    p95LatencyMs: computePercentile(allLatencies, 95),
    costPer1kRunsUsd: totalTrials > 0 ? (totalCostUsd / totalTrials) * 1000 : 0,
    slices,
    clusters,
    cases,
  };
}
