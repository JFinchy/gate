import { describe, expect, it } from 'vitest';
import {
  type BaselineDiffResult,
  type EvalSummary,
  diffBaseline,
  formatMarkdownReport,
  formatTerminalReport,
} from '../src/index.js';

function makeSummary(overrides: Partial<EvalSummary> = {}): EvalSummary {
  return {
    schemaVersion: '1.0',
    suiteName: 'order-support-dag',
    commitSha: 'a1b2c3d',
    timestamp: '2026-12-20T00:00:00.000Z',
    k: 3,
    totalCases: 12,
    passAtK: 1,
    passCaretK: 0.94,
    criticalTotal: 12,
    criticalPassed: 12,
    p95LatencyMs: 1420,
    costPer1kRunsUsd: 1.85,
    slices: {
      'happy-path': {
        tag: 'happy-path',
        totalCases: 6,
        passedCases: 6,
        passAtK: 1,
        passCaretK: 0.97,
      },
      adversarial: {
        tag: 'adversarial',
        totalCases: 4,
        passedCases: 3,
        passAtK: 1,
        passCaretK: 0.83,
      },
      'pii-heavy': {
        tag: 'pii-heavy',
        totalCases: 2,
        passedCases: 2,
        passAtK: 1,
        passCaretK: 1.0,
      },
    },
    clusters: {
      wrong_route: 2,
      schema_mismatch: 1,
    },
    cases: {
      'case-1': {
        critical: true,
        passed: true,
        passAtK: 1,
        passCaretK: 1,
        tags: ['happy-path'],
      },
    },
    ...overrides,
  };
}

function makePassingDiff(): BaselineDiffResult {
  const baseline = makeSummary();
  const current = makeSummary({
    passCaretK: 0.92,
    p95LatencyMs: 1380,
    costPer1kRunsUsd: 1.72,
  });
  return diffBaseline(current, baseline);
}

describe('@gate/core reporters', () => {
  it('formats a passing terminal report matching the README layout', () => {
    const output = formatTerminalReport(makePassingDiff());
    expect(output).toMatchInlineSnapshot(`
      "@gate CI Report — order-support-dag (vs. baseline a1b2c3d)
      ───────────────────────────────────────────────────────────────────
      Metric            Current    Baseline   Delta     Gate
      pass^3            92.0%      94.0%      -2.0%     PASS (limit -2.0%)
      Critical Cases    12/12      12/12      0         PASS (limit 0)
      p95 Latency       1,380ms    1,420ms    -2.8%     PASS (limit +15.0%)
      Cost / 1k Runs    $1.72      $1.85      -7.0%     PASS (limit +15.0%)

      Slices:   adversarial: 83%  |  happy-path: 97%  |  pii-heavy: 100%
      Clusters: 2x wrong_route  |  1x schema_mismatch"
    `);
  });

  it('formats a failing terminal report with critical regressions', () => {
    const baseline = makeSummary();
    const current = makeSummary({
      passCaretK: 0.85,
      criticalPassed: 11,
      p95LatencyMs: 1800,
      clusters: {
        pii_leak: 3,
        wrong_route: 2,
      },
      cases: {
        'case-1': {
          critical: true,
          passed: false,
          passAtK: 1,
          passCaretK: 0,
          tags: ['happy-path'],
          cluster: 'pii_leak',
        },
      },
    });
    const output = formatTerminalReport(diffBaseline(current, baseline));
    expect(output).toMatchInlineSnapshot(`
      "@gate CI Report — order-support-dag (vs. baseline a1b2c3d)
      ───────────────────────────────────────────────────────────────────
      Metric            Current    Baseline   Delta     Gate
      pass^3            85.0%      94.0%      -9.0%     FAIL (limit -2.0%)
      Critical Cases    11/12      12/12      -1        FAIL (limit 0)
      p95 Latency       1,800ms    1,420ms    +26.8%    FAIL (limit +15.0%)
      Cost / 1k Runs    $1.85      $1.85      0.0%      PASS (limit +15.0%)

      Slices:   adversarial: 83%  |  happy-path: 97%  |  pii-heavy: 100%
      Clusters: 3x pii_leak  |  2x wrong_route
      Critical Regressions: case-1"
    `);
  });

  it('renders none when slices and clusters are empty', () => {
    const baseline = makeSummary({ slices: {}, clusters: {} });
    const current = makeSummary({ slices: {}, clusters: {} });
    const output = formatTerminalReport(diffBaseline(current, baseline));
    expect(output).toContain('Slices:   none');
    expect(output).toContain('Clusters: none');
  });

  it('formats Markdown reports for passing and failing PR comments', () => {
    const passMd = formatMarkdownReport(makePassingDiff());
    expect(passMd).toMatchInlineSnapshot(`
      "## ✅ @gate CI Report — order-support-dag

      Baseline: \`a1b2c3d\` · Trials: \`k=3\` · Result: **PASS**

      | Metric | Current | Baseline | Delta | Gate |
      | :--- | :--- | :--- | :--- | :--- |
      | pass^3 | 92.0% | 94.0% | -2.0% | PASS (limit -2.0%) |
      | Critical Cases | 12/12 | 12/12 | 0 | PASS (limit 0) |
      | p95 Latency | 1,380ms | 1,420ms | -2.8% | PASS (limit +15.0%) |
      | Cost / 1k Runs | $1.72 | $1.85 | -7.0% | PASS (limit +15.0%) |

      ### Tag Slices
      adversarial: 83%  |  happy-path: 97%  |  pii-heavy: 100%

      ### Failure Clusters
      2x wrong_route  |  1x schema_mismatch"
    `);

    const baseline = makeSummary();
    const failingCurrent = makeSummary({
      criticalPassed: 11,
      cases: {
        'case-1': {
          critical: true,
          passed: false,
          passAtK: 1,
          passCaretK: 0,
          tags: ['happy-path'],
          cluster: 'pii_leak',
        },
      },
    });
    const failMd = formatMarkdownReport(diffBaseline(failingCurrent, baseline));
    expect(failMd).toContain('## ❌ @gate CI Report — order-support-dag');
    expect(failMd).toContain('### Critical Regressions');
    expect(failMd).toContain('- `case-1`');
  });

  it('toggles ANSI escape sequences cleanly via options.color', () => {
    const baseline = makeSummary();
    const current = makeSummary({ passCaretK: 0.85 });
    const diff = diffBaseline(current, baseline);

    const plain = formatTerminalReport(diff, { color: false });
    expect(plain.includes('\u001b')).toBe(false);

    const colored = formatTerminalReport(diff, { color: true });
    expect(colored).toContain('\u001b[31mFAIL\u001b[0m');
    expect(colored).toContain('\u001b[32mPASS\u001b[0m');
  });
});
