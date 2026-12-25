import {
  type BaselineDiffResult,
  type EvalSummary,
  type GateCheckResult,
  type GatePolicy,
  GatePolicySchema,
  type SliceDiff,
} from './contracts/baseline.js';
import { EXIT_ASSERTION_FAILURE, EXIT_HARNESS_ERROR, EXIT_PASS, GateError } from './errors.js';

export const FLOAT_EPSILON = 1e-9;

export const DEFAULT_GATE_POLICY: GatePolicy = GatePolicySchema.parse({});

function formatPercent(ratio: number): string {
  return `${(ratio * 100).toFixed(1)}%`;
}

function formatSignedPercentDelta(deltaRatio: number): string {
  if (Number.isNaN(deltaRatio)) {
    return 'NaN%';
  }
  if (!Number.isFinite(deltaRatio)) {
    return deltaRatio < 0 ? '-inf%' : '+inf%';
  }
  const pct = deltaRatio * 100;
  const rounded = Math.abs(pct) < 1e-9 ? 0 : pct;
  const sign = rounded > 0 ? '+' : '';
  return `${sign}${rounded.toFixed(1)}%`;
}

function formatLatency(ms: number): string {
  return `${Math.round(ms).toLocaleString('en-US')}ms`;
}

function formatUsd(usd: number): string {
  return `$${usd.toFixed(2)}`;
}

function computeRelativeDelta(currentVal: number, baselineVal: number): number {
  if (baselineVal > 0) {
    return (currentVal - baselineVal) / baselineVal;
  }
  return currentVal > 0 ? Number.POSITIVE_INFINITY : 0;
}

function assertFiniteSummaryMetrics(summary: EvalSummary, label: string): void {
  if (!Number.isInteger(summary.k) || summary.k < 1) {
    throw new GateError(
      'GATE_SCHEMA_INVALID',
      EXIT_HARNESS_ERROR,
      `${label} summary has invalid trial count k: ${String(summary.k)}`,
    );
  }
  const nonNegativeFields: ReadonlyArray<[string, number]> = [
    ['totalCases', summary.totalCases],
    ['criticalTotal', summary.criticalTotal],
    ['criticalPassed', summary.criticalPassed],
    ['p95LatencyMs', summary.p95LatencyMs],
    ['costPer1kRunsUsd', summary.costPer1kRunsUsd],
  ];
  for (const [name, value] of nonNegativeFields) {
    if (!Number.isFinite(value) || value < 0) {
      throw new GateError(
        'GATE_SCHEMA_INVALID',
        EXIT_HARNESS_ERROR,
        `${label} summary metric "${name}" must be a finite non-negative number, got ${String(value)}`,
      );
    }
  }
  const ratioFields: ReadonlyArray<[string, number]> = [
    ['passAtK', summary.passAtK],
    ['passCaretK', summary.passCaretK],
  ];
  for (const [name, value] of ratioFields) {
    if (!Number.isFinite(value) || value < 0 || value > 1) {
      throw new GateError(
        'GATE_SCHEMA_INVALID',
        EXIT_HARNESS_ERROR,
        `${label} summary metric "${name}" must be finite in [0, 1], got ${String(value)}`,
      );
    }
  }
}

export function diffBaseline(
  current: EvalSummary,
  baseline: EvalSummary,
  policy?: Partial<GatePolicy>,
): BaselineDiffResult {
  assertFiniteSummaryMetrics(current, 'current');
  assertFiniteSummaryMetrics(baseline, 'baseline');

  if (current.k !== baseline.k) {
    throw new GateError(
      'GATE_SCHEMA_INVALID',
      EXIT_HARNESS_ERROR,
      `Cannot diff summaries with mismatched trial counts: current.k=${current.k}, baseline.k=${baseline.k}`,
      { currentK: current.k, baselineK: baseline.k },
    );
  }

  const parsedPolicy = GatePolicySchema.safeParse({
    ...DEFAULT_GATE_POLICY,
    ...policy,
  });
  if (!parsedPolicy.success) {
    throw new GateError('GATE_SCHEMA_INVALID', EXIT_HARNESS_ERROR, 'Invalid gate policy', {
      issues: parsedPolicy.error.issues,
    });
  }
  const resolved = parsedPolicy.data;

  const gates: GateCheckResult[] = [];

  // 1. pass^k reliability gate
  const passCaretKDelta = current.passCaretK - baseline.passCaretK;
  const passCaretKPassed = passCaretKDelta >= -(resolved.maxPassCaretKDrop + FLOAT_EPSILON);
  gates.push({
    name: `pass^${current.k}`,
    currentDisplay: formatPercent(current.passCaretK),
    baselineDisplay: formatPercent(baseline.passCaretK),
    deltaDisplay: formatSignedPercentDelta(passCaretKDelta),
    passed: passCaretKPassed,
    limitDisplay: `limit -${formatPercent(resolved.maxPassCaretKDrop)}`,
    ...(passCaretKPassed
      ? {}
      : {
          reason: `pass^${current.k} dropped by ${formatSignedPercentDelta(passCaretKDelta)} (limit -${formatPercent(resolved.maxPassCaretKDrop)})`,
        }),
  });

  // 2. Critical cases regression gate
  const criticalRegressions: string[] = [];
  for (const [caseId, currCase] of Object.entries(current.cases)) {
    if (!currCase.critical || currCase.passed) {
      continue;
    }
    const baseCase = Object.hasOwn(baseline.cases, caseId) ? baseline.cases[caseId] : undefined;
    if (baseCase === undefined || baseCase.passed) {
      criticalRegressions.push(caseId);
    }
  }
  for (const [caseId, baseCase] of Object.entries(baseline.cases)) {
    if (baseCase.critical && baseCase.passed && !Object.hasOwn(current.cases, caseId)) {
      criticalRegressions.push(caseId);
    }
  }
  criticalRegressions.sort((a, b) => a.localeCompare(b));

  const criticalPassed = criticalRegressions.length <= resolved.maxCriticalRegressions;
  const critDelta = current.criticalPassed - baseline.criticalPassed;
  const critDeltaDisplay = critDelta > 0 ? `+${critDelta}` : `${critDelta}`;
  gates.push({
    name: 'Critical Cases',
    currentDisplay: `${current.criticalPassed}/${current.criticalTotal}`,
    baselineDisplay: `${baseline.criticalPassed}/${baseline.criticalTotal}`,
    deltaDisplay: critDeltaDisplay,
    passed: criticalPassed,
    limitDisplay: `limit ${resolved.maxCriticalRegressions}`,
    ...(criticalPassed
      ? {}
      : {
          reason: `${criticalRegressions.length} critical case regression(s): ${criticalRegressions.join(', ')}`,
        }),
  });

  // 3. p95 latency gate
  const latencyDeltaPct = computeRelativeDelta(current.p95LatencyMs, baseline.p95LatencyMs);
  const latencyPassed = latencyDeltaPct <= resolved.maxLatencyIncreasePct + FLOAT_EPSILON;
  gates.push({
    name: 'p95 Latency',
    currentDisplay: formatLatency(current.p95LatencyMs),
    baselineDisplay: formatLatency(baseline.p95LatencyMs),
    deltaDisplay: formatSignedPercentDelta(latencyDeltaPct),
    passed: latencyPassed,
    limitDisplay: `limit +${formatPercent(resolved.maxLatencyIncreasePct)}`,
    ...(latencyPassed
      ? {}
      : {
          reason: `p95 latency increased by ${formatSignedPercentDelta(latencyDeltaPct)} (limit +${formatPercent(resolved.maxLatencyIncreasePct)})`,
        }),
  });

  // 4. Cost / 1k runs gate
  const costDeltaPct = computeRelativeDelta(current.costPer1kRunsUsd, baseline.costPer1kRunsUsd);
  const costPassed = costDeltaPct <= resolved.maxCostIncreasePct + FLOAT_EPSILON;
  gates.push({
    name: 'Cost / 1k Runs',
    currentDisplay: formatUsd(current.costPer1kRunsUsd),
    baselineDisplay: formatUsd(baseline.costPer1kRunsUsd),
    deltaDisplay: formatSignedPercentDelta(costDeltaPct),
    passed: costPassed,
    limitDisplay: `limit +${formatPercent(resolved.maxCostIncreasePct)}`,
    ...(costPassed
      ? {}
      : {
          reason: `Cost / 1k runs increased by ${formatSignedPercentDelta(costDeltaPct)} (limit +${formatPercent(resolved.maxCostIncreasePct)})`,
        }),
  });

  // 5. Optional pass@k gate
  if (resolved.maxPassAtKDrop !== undefined) {
    const passAtKDelta = current.passAtK - baseline.passAtK;
    const passAtKPassed = passAtKDelta >= -(resolved.maxPassAtKDrop + FLOAT_EPSILON);
    gates.push({
      name: `pass@${current.k}`,
      currentDisplay: formatPercent(current.passAtK),
      baselineDisplay: formatPercent(baseline.passAtK),
      deltaDisplay: formatSignedPercentDelta(passAtKDelta),
      passed: passAtKPassed,
      limitDisplay: `limit -${formatPercent(resolved.maxPassAtKDrop)}`,
      ...(passAtKPassed
        ? {}
        : {
            reason: `pass@${current.k} dropped by ${formatSignedPercentDelta(passAtKDelta)} (limit -${formatPercent(resolved.maxPassAtKDrop)})`,
          }),
    });
  }

  // 6. Per-slice threshold gates + slice diffs
  const sliceGateFailures = new Map<string, boolean>();
  const thresholdEntries = Object.entries(resolved.sliceThresholds).sort(([a], [b]) =>
    a.localeCompare(b),
  );

  for (const [tag, threshold] of thresholdEntries) {
    const currSlice = Object.hasOwn(current.slices, tag) ? current.slices[tag] : undefined;
    const baseSlice = Object.hasOwn(baseline.slices, tag) ? baseline.slices[tag] : undefined;

    if (currSlice !== undefined && !Number.isFinite(currSlice.passCaretK)) {
      throw new GateError(
        'GATE_SCHEMA_INVALID',
        EXIT_HARNESS_ERROR,
        `Current slice "${tag}" has non-finite passCaretK: ${String(currSlice.passCaretK)}`,
      );
    }
    if (baseSlice !== undefined && !Number.isFinite(baseSlice.passCaretK)) {
      throw new GateError(
        'GATE_SCHEMA_INVALID',
        EXIT_HARNESS_ERROR,
        `Baseline slice "${tag}" has non-finite passCaretK: ${String(baseSlice.passCaretK)}`,
      );
    }

    if (currSlice === undefined) {
      sliceGateFailures.set(tag, false);
      gates.push({
        name: `Slice: ${tag}`,
        currentDisplay: 'missing',
        baselineDisplay: baseSlice !== undefined ? formatPercent(baseSlice.passCaretK) : 'n/a',
        deltaDisplay: 'n/a',
        passed: false,
        limitDisplay:
          threshold.minPassCaretK !== undefined
            ? `min ${formatPercent(threshold.minPassCaretK)}`
            : `limit -${formatPercent(threshold.maxPassCaretKDrop ?? 0)}`,
        reason: `Required slice "${tag}" missing from current evaluation`,
      });
      continue;
    }

    let slicePassed = true;
    const limits: string[] = [];
    const reasons: string[] = [];

    if (threshold.minPassCaretK !== undefined) {
      limits.push(`min ${formatPercent(threshold.minPassCaretK)}`);
      if (currSlice.passCaretK + FLOAT_EPSILON < threshold.minPassCaretK) {
        slicePassed = false;
        reasons.push(
          `slice "${tag}" pass^${current.k} ${formatPercent(currSlice.passCaretK)} < min ${formatPercent(threshold.minPassCaretK)}`,
        );
      }
    }

    const sliceDelta =
      baseSlice !== undefined ? currSlice.passCaretK - baseSlice.passCaretK : undefined;

    if (threshold.maxPassCaretKDrop !== undefined) {
      limits.push(`limit -${formatPercent(threshold.maxPassCaretKDrop)}`);
      if (sliceDelta !== undefined && sliceDelta < -(threshold.maxPassCaretKDrop + FLOAT_EPSILON)) {
        slicePassed = false;
        reasons.push(
          `slice "${tag}" dropped by ${formatSignedPercentDelta(sliceDelta)} (limit -${formatPercent(threshold.maxPassCaretKDrop)})`,
        );
      }
    }

    sliceGateFailures.set(tag, slicePassed);
    gates.push({
      name: `Slice: ${tag}`,
      currentDisplay: formatPercent(currSlice.passCaretK),
      baselineDisplay: baseSlice !== undefined ? formatPercent(baseSlice.passCaretK) : 'n/a',
      deltaDisplay: sliceDelta !== undefined ? formatSignedPercentDelta(sliceDelta) : 'n/a',
      passed: slicePassed,
      limitDisplay: limits.join(', ') || 'configured',
      ...(slicePassed ? {} : { reason: reasons.join('; ') }),
    });
  }

  const sliceDiffs: SliceDiff[] = Object.keys(current.slices)
    .sort((a, b) => a.localeCompare(b))
    .map((tag) => {
      const currSlice = Object.hasOwn(current.slices, tag) ? current.slices[tag] : undefined;
      const baseSlice = Object.hasOwn(baseline.slices, tag) ? baseline.slices[tag] : undefined;
      const currVal = currSlice?.passCaretK ?? 0;
      const baseVal = baseSlice?.passCaretK;
      return {
        tag,
        currentPassCaretK: currVal,
        ...(baseVal !== undefined
          ? {
              baselinePassCaretK: baseVal,
              deltaPassCaretK: currVal - baseVal,
            }
          : {}),
        passed: sliceGateFailures.get(tag) ?? true,
      };
    });

  const passed = gates.every((gate) => gate.passed);
  return {
    suiteName: current.suiteName,
    ...(baseline.commitSha !== undefined ? { baselineCommitSha: baseline.commitSha } : {}),
    passed,
    exitCode: passed ? EXIT_PASS : EXIT_ASSERTION_FAILURE,
    k: current.k,
    current,
    baseline,
    gates,
    criticalRegressions,
    sliceDiffs,
  };
}
