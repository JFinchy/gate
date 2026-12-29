import {
  type RetrievalCase,
  RetrievalCaseSchema,
  type RetrievalMetrics,
  RetrievalMetricsSchema,
  type RetrievalThresholds,
} from '@gate/core';
import { computeRetrievalMetrics } from './metrics.js';

export interface RagMatcherResult {
  pass: boolean;
  message: () => string;
}

export interface RetrievalMatcherOptions extends RetrievalThresholds {
  k?: number | undefined;
}

interface MatcherContext {
  isNot?: boolean | undefined;
}

const METRIC_KEYS = ['hitRateAtK', 'recallAtK', 'precisionAtK', 'mrr', 'ndcgAtK'] as const;
const FLOAT_EPSILON = 1e-9;

function validateThresholds(
  thresholds: RetrievalMatcherOptions | undefined,
): { valid: true; definedKeys: (typeof METRIC_KEYS)[number][] } | { valid: false; reason: string } {
  if (thresholds === null || thresholds === undefined || typeof thresholds !== 'object') {
    return { valid: false, reason: 'Expected a thresholds object for toMeetRetrievalMetrics()' };
  }
  if (
    thresholds.k !== undefined &&
    (typeof thresholds.k !== 'number' || !Number.isInteger(thresholds.k) || thresholds.k < 1)
  ) {
    return {
      valid: false,
      reason: `Threshold "k" must be a positive integer, got ${String(thresholds.k)}`,
    };
  }
  const definedKeys: (typeof METRIC_KEYS)[number][] = [];
  for (const key of METRIC_KEYS) {
    const val = thresholds[key];
    if (val === undefined) {
      continue;
    }
    if (typeof val !== 'number' || !Number.isFinite(val) || val < 0 || val > 1) {
      return {
        valid: false,
        reason: `Threshold "${key}" must be a finite number in [0, 1], got ${String(val)}`,
      };
    }
    definedKeys.push(key);
  }
  if (definedKeys.length === 0) {
    return {
      valid: false,
      reason: `Expected at least one retrieval threshold (${METRIC_KEYS.join(', ')})`,
    };
  }
  return { valid: true, definedKeys };
}

export const gateRagMatchers = {
  toMeetRetrievalMetrics(
    this: MatcherContext | undefined,
    received: unknown,
    thresholds: RetrievalMatcherOptions,
  ): RagMatcherResult {
    const thresholdCheck = validateThresholds(thresholds);
    if (!thresholdCheck.valid) {
      return {
        pass: Boolean(this?.isNot),
        message: () => thresholdCheck.reason,
      };
    }

    let metrics: RetrievalMetrics;
    const parsedMetrics = RetrievalMetricsSchema.safeParse(received);
    if (parsedMetrics.success) {
      if (thresholds.k !== undefined && parsedMetrics.data.k !== thresholds.k) {
        return {
          pass: Boolean(this?.isNot),
          message: () =>
            `Retrieval metrics k mismatch: received k=${String(parsedMetrics.data.k)}, expected k=${String(thresholds.k)}`,
        };
      }
      metrics = parsedMetrics.data;
    } else {
      const parsedCase = RetrievalCaseSchema.safeParse(received);
      if (!parsedCase.success) {
        return {
          pass: Boolean(this?.isNot),
          message: () => 'Expected a RetrievalMetrics or RetrievalCase object',
        };
      }
      const k = thresholds.k;
      if (typeof k !== 'number' || !Number.isInteger(k) || k < 1) {
        return {
          pass: Boolean(this?.isNot),
          message: () =>
            `Expected positive integer "k" when asserting on a RetrievalCase, got ${String(k)}`,
        };
      }
      metrics = computeRetrievalMetrics(parsedCase.data, k);
    }

    const failures: string[] = [];
    for (const key of thresholdCheck.definedKeys) {
      const minVal = thresholds[key];
      if (minVal === undefined) {
        continue;
      }
      const actual = metrics[key];
      if (!Number.isFinite(actual)) {
        return {
          pass: Boolean(this?.isNot),
          message: () => `Retrieval metric "${key}" is not finite: ${String(actual)}`,
        };
      }
      if (actual + FLOAT_EPSILON < minVal) {
        failures.push(`${key}: ${actual.toFixed(3)} < min ${minVal.toFixed(3)}`);
      }
    }

    const pass = failures.length === 0;
    return {
      pass,
      message: () =>
        pass
          ? `Expected retrieval metrics (k=${String(metrics.k)}) NOT to meet thresholds`
          : `Retrieval metrics below threshold (k=${String(metrics.k)}): ${failures.join('; ')}`,
    };
  },
};

export type { RetrievalCase, RetrievalMetrics, RetrievalThresholds };
