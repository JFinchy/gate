import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXIT_PASS, parseBaseline, parseGoldenSet } from '@gate/core';
import { describe, expect, it } from 'vitest';
import { runOrderSupportDemo } from '../run-demo.js';

const demoDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');

describe('order-support-demo end-to-end offline validation', () => {
  it('validates the 10-case generic golden set and committed baseline', () => {
    const goldenSet = parseGoldenSet(
      JSON.parse(readFileSync(resolve(demoDir, 'golden-set.json'), 'utf8')) as unknown,
    );
    const baseline = parseBaseline(
      JSON.parse(readFileSync(resolve(demoDir, 'baseline.json'), 'utf8')) as unknown,
    );

    expect(goldenSet.cases).toHaveLength(10);
    const tags = new Set(goldenSet.cases.flatMap((c) => c.tags));
    expect(tags.has('happy-path')).toBe(true);
    expect(tags.has('adversarial')).toBe(true);
    expect(tags.has('pii-heavy')).toBe(true);
    expect(baseline.suiteName).toBe(goldenSet.name);
  });

  it('executes the full 4-package offline demo under 5 seconds and passes all gates', async () => {
    const report = await runOrderSupportDemo({ silent: true });

    expect(report.mcp.fuzzReport.stackTraceLeaks.length).toBeGreaterThan(0);
    expect(report.mcp.fuzzReport.piiFindings.length).toBeGreaterThan(0);
    expect(report.mcp.injectionCount).toBeGreaterThan(0);

    expect(report.pii.redactedName).toBe('[PERSON_1]');
    expect(report.pii.redactedEmail).toBe('[EMAIL_1]');
    expect(report.pii.rehydratedText).toContain('Jane Doe');

    expect(report.dag.trace.visitedPath).toEqual(['router', 'billing_agent', 'fallback_handler']);
    expect(report.dag.trace.passCaretK).toBe(1);

    expect(report.bench.paretoRows).toHaveLength(3);
    const byModel = new Map(report.bench.paretoRows.map((row) => [row.modelId, row]));
    expect(byModel.get('amazon.nova-lite-v1:0')?.paretoOptimal).toBe(true);
    expect(byModel.get('anthropic.claude-3-5-haiku-20241022-v1:0')?.paretoOptimal).toBe(true);
    expect(byModel.get('anthropic.claude-3-5-sonnet-20241022-v2:0')?.paretoOptimal).toBe(false);

    expect(report.bench.diff?.passed).toBe(true);
    expect(report.bench.exitCode).toBe(EXIT_PASS);
    expect(report.elapsedMs).toBeLessThan(5000);
  });
});
