import { describe, expect, it } from 'vitest';
import { type EvalSummary, GateError, diffBaseline } from '../src/index.js';

function makeSummary(overrides: Partial<EvalSummary> = {}): EvalSummary {
  return {
    schemaVersion: '1.0',
    suiteName: 'order-support-dag',
    commitSha: 'a1b2c3d',
    timestamp: '2026-12-20T00:00:00.000Z',
    k: 3,
    totalCases: 2,
    passAtK: 1,
    passCaretK: 0.94,
    criticalTotal: 1,
    criticalPassed: 1,
    p95LatencyMs: 1420,
    costPer1kRunsUsd: 1.85,
    slices: {
      'happy-path': {
        tag: 'happy-path',
        totalCases: 1,
        passedCases: 1,
        passAtK: 1,
        passCaretK: 1,
      },
      adversarial: {
        tag: 'adversarial',
        totalCases: 1,
        passedCases: 1,
        passAtK: 1,
        passCaretK: 0.88,
      },
    },
    clusters: {},
    cases: {
      'crit-1': {
        critical: true,
        passed: true,
        passAtK: 1,
        passCaretK: 1,
        tags: ['happy-path'],
      },
      'noncrit-1': {
        critical: false,
        passed: true,
        passAtK: 1,
        passCaretK: 1,
        tags: ['adversarial'],
      },
    },
    ...overrides,
  };
}

describe('@gate/core baseline differ', () => {
  it('passes exact -2.0% boundary despite IEEE-754 float imprecision (0.92 - 0.94)', () => {
    const baseline = makeSummary({ passCaretK: 0.94 });
    const current = makeSummary({
      passCaretK: 0.92,
      p95LatencyMs: 1380,
      costPer1kRunsUsd: 1.72,
    });

    const diff = diffBaseline(current, baseline);
    expect(diff.passed).toBe(true);
    expect(diff.exitCode).toBe(0);
    expect(diff.gates[0]?.passed).toBe(true);
    expect(diff.gates[0]?.deltaDisplay).toBe('-2.0%');
  });

  it('fails when pass^k drops more than policy limit (-2.1%)', () => {
    const baseline = makeSummary({ passCaretK: 0.94 });
    const current = makeSummary({ passCaretK: 0.919 });

    const diff = diffBaseline(current, baseline);
    expect(diff.passed).toBe(false);
    expect(diff.exitCode).toBe(1);
    expect(diff.gates.find((g) => g.name === 'pass^3')?.passed).toBe(false);
  });

  it('fails on critical regression even when overall pass^k improves', () => {
    const baseline = makeSummary({ passCaretK: 0.8 });
    const current = makeSummary({
      passCaretK: 0.95,
      criticalPassed: 0,
      cases: {
        'crit-1': {
          critical: true,
          passed: false,
          passAtK: 1,
          passCaretK: 0,
          tags: ['happy-path'],
          cluster: 'pii_leak',
        },
        'noncrit-1': {
          critical: false,
          passed: true,
          passAtK: 1,
          passCaretK: 1,
          tags: ['adversarial'],
        },
      },
    });

    const diff = diffBaseline(current, baseline);
    expect(diff.passed).toBe(false);
    expect(diff.exitCode).toBe(1);
    expect(diff.criticalRegressions).toEqual(['crit-1']);
    expect(diff.gates.find((g) => g.name === 'Critical Cases')?.passed).toBe(false);
  });

  it('fails on p95 latency spike and cost spike beyond 15%', () => {
    const baseline = makeSummary({ p95LatencyMs: 1000, costPer1kRunsUsd: 2.0 });
    const current = makeSummary({ p95LatencyMs: 1160, costPer1kRunsUsd: 2.32 });

    const diff = diffBaseline(current, baseline);
    expect(diff.passed).toBe(false);
    expect(diff.gates.find((g) => g.name === 'p95 Latency')?.passed).toBe(false);
    expect(diff.gates.find((g) => g.name === 'Cost / 1k Runs')?.passed).toBe(false);
  });

  it('handles zero baseline latency and cost safely without NaN', () => {
    const baseline = makeSummary({ p95LatencyMs: 0, costPer1kRunsUsd: 0 });
    const sameZero = diffBaseline(makeSummary({ p95LatencyMs: 0, costPer1kRunsUsd: 0 }), baseline);
    expect(sameZero.passed).toBe(true);
    expect(sameZero.gates.find((g) => g.name === 'p95 Latency')?.deltaDisplay).toBe('0.0%');

    const positiveNow = diffBaseline(
      makeSummary({ p95LatencyMs: 50, costPer1kRunsUsd: 0.1 }),
      baseline,
    );
    expect(positiveNow.passed).toBe(false);
    expect(positiveNow.gates.find((g) => g.name === 'p95 Latency')?.deltaDisplay).toBe('+inf%');
  });

  it('enforces per-slice thresholds', () => {
    const baseline = makeSummary();
    const current = makeSummary({
      slices: {
        ...baseline.slices,
        adversarial: {
          tag: 'adversarial',
          totalCases: 1,
          passedCases: 0,
          passAtK: 1,
          passCaretK: 0.7,
        },
      },
    });

    const diff = diffBaseline(current, baseline, {
      sliceThresholds: {
        adversarial: { minPassCaretK: 0.8 },
      },
    });
    expect(diff.passed).toBe(false);
    expect(diff.gates.find((g) => g.name === 'Slice: adversarial')?.passed).toBe(false);
    expect(diff.sliceDiffs.find((s) => s.tag === 'adversarial')?.passed).toBe(false);
  });

  it('throws GateError on invalid GatePolicy rather than raw ZodError', () => {
    const summary = makeSummary();
    try {
      diffBaseline(summary, summary, { maxPassCaretKDrop: 2 });
      expect.unreachable('should reject invalid policy bounds');
    } catch (err) {
      expect(err).toBeInstanceOf(GateError);
      expect((err as GateError).code).toBe('GATE_SCHEMA_INVALID');
      expect((err as GateError).exitCode).toBe(2);
    }
  });

  it('rejects NaN metrics, Infinity policy limits, and mismatched k', () => {
    const baseline = makeSummary({ p95LatencyMs: 0, costPer1kRunsUsd: 0 });
    expect(() =>
      diffBaseline(makeSummary({ costPer1kRunsUsd: Number.NaN }), baseline),
    ).toThrowError(GateError);
    expect(() =>
      diffBaseline(makeSummary(), makeSummary(), {
        maxLatencyIncreasePct: Number.POSITIVE_INFINITY,
      }),
    ).toThrowError(GateError);
    expect(() => diffBaseline(makeSummary({ k: 1 }), makeSummary({ k: 3 }))).toThrowError(
      GateError,
    );
  });

  it('flags dropped passing critical cases and resists Object.prototype key collisions', () => {
    const baseline = makeSummary();
    const dropped = makeSummary({
      criticalTotal: 0,
      criticalPassed: 0,
      cases: {
        'noncrit-1': {
          critical: false,
          passed: true,
          passAtK: 1,
          passCaretK: 1,
          tags: ['adversarial'],
        },
      },
    });
    const droppedDiff = diffBaseline(dropped, baseline);
    expect(droppedDiff.passed).toBe(false);
    expect(droppedDiff.criticalRegressions).toEqual(['crit-1']);

    const protoCurrent = makeSummary({
      cases: {
        ...baseline.cases,
        toString: {
          critical: true,
          passed: false,
          passAtK: 0 as const,
          passCaretK: 0 as const,
          tags: ['happy-path'],
        },
      },
    });
    const protoDiff = diffBaseline(protoCurrent, baseline, {
      sliceThresholds: {
        toString: { minPassCaretK: 0.9 },
      },
    });
    expect(protoDiff.passed).toBe(false);
    expect(protoDiff.criticalRegressions).toContain('toString');
    expect(protoDiff.gates.find((g) => g.name === 'Slice: toString')?.passed).toBe(false);
  });
});
