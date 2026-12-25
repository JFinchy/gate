import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EXIT_ASSERTION_FAILURE, EXIT_HARNESS_ERROR, EXIT_PASS, type GoldenSet } from '@gate/core';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MockModelAdapter,
  computeParetoFrontier,
  formatParetoTable,
  runBenchmark,
  runCli,
} from '../src/index.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gate-bench-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('@gate/bench Pareto frontier, baseline gating & CLI', () => {
  it('computes Pareto optimality across nova-lite, haiku, and sonnet and formats table', () => {
    const rows = computeParetoFrontier([
      {
        modelId: 'nova-lite',
        provider: 'bedrock',
        passAtK: 0.7,
        passCaretK: 0.7,
        p95LatencyMs: 120,
        costPer1kRunsUsd: 0.12,
      },
      {
        modelId: 'claude-haiku',
        provider: 'bedrock',
        passAtK: 1.0,
        passCaretK: 1.0,
        p95LatencyMs: 240,
        costPer1kRunsUsd: 1.15,
      },
      {
        modelId: 'claude-sonnet',
        provider: 'bedrock',
        passAtK: 1.0,
        passCaretK: 1.0,
        p95LatencyMs: 650,
        costPer1kRunsUsd: 4.9,
      },
    ]);

    const byId = new Map(rows.map((row) => [row.modelId, row]));
    expect(byId.get('nova-lite')?.paretoOptimal).toBe(true); // fastest & cheapest
    expect(byId.get('claude-haiku')?.paretoOptimal).toBe(true); // highest accuracy & faster/cheaper than sonnet
    expect(byId.get('claude-sonnet')?.paretoOptimal).toBe(false); // dominated by haiku

    const table = formatParetoTable(rows);
    expect(table).toContain('claude-haiku');
    expect(table).toContain('★ OPTIMAL');
    expect(table).toContain('dominated');
  });

  it('runs end-to-end benchmark against baseline with pass (0) and regression (1) exit codes', async () => {
    const goldenSet: GoldenSet = {
      schemaVersion: '1.0',
      name: 'order-support-bench',
      cases: [
        {
          id: 'c1',
          input: 'Check ORD-1',
          tags: ['happy-path'],
          critical: true,
          expected: { mustContainFacts: ['ORD-1', 'paid'] },
          rubric: [],
        },
        {
          id: 'c2',
          input: 'Check ORD-2',
          tags: ['happy-path'],
          critical: false,
          expected: { mustContainFacts: ['ORD-2', 'shipped'] },
          rubric: [],
        },
      ],
    };

    const passingModel = new MockModelAdapter({
      modelId: 'claude-haiku',
      provider: 'bedrock',
      responses: {
        'ORD-1': { text: 'ORD-1 invoice paid.', latencyMs: 120 },
        'ORD-2': { text: 'ORD-2 order shipped.', latencyMs: 130 },
      },
    });

    const initialRun = await runBenchmark({
      goldenSet,
      models: [passingModel],
    });
    const baseline = initialRun.summaries[0]?.summary;
    expect(initialRun.exitCode).toBe(EXIT_PASS);
    expect(baseline).toBeDefined();

    const verifiedAgainstBaseline = await runBenchmark({
      goldenSet,
      models: [passingModel],
      baseline,
    });
    expect(verifiedAgainstBaseline.exitCode).toBe(EXIT_PASS);
    expect(verifiedAgainstBaseline.diff?.passed).toBe(true);

    const regressedModel = new MockModelAdapter({
      modelId: 'claude-haiku',
      provider: 'bedrock',
      responses: {
        'ORD-1': { text: 'Unknown status.', latencyMs: 120 },
        'ORD-2': { text: 'ORD-2 order shipped.', latencyMs: 130 },
      },
    });

    const regressedRun = await runBenchmark({
      goldenSet,
      models: [regressedModel],
      baseline,
    });
    expect(regressedRun.exitCode).toBe(EXIT_ASSERTION_FAILURE);
    expect(regressedRun.diff?.passed).toBe(false);
  });

  it('executes gate-bench CLI in --mock mode with proper exit codes 0, 1, and 2', async () => {
    const dir = makeTempDir();
    const goldenPath = join(dir, 'golden.json');
    const baselinePath = join(dir, 'baseline.json');

    const goldenSet: GoldenSet = {
      schemaVersion: '1.0',
      name: 'cli-smoke-suite',
      cases: [
        {
          id: 'case-1',
          input: 'Lookup ORD-1',
          tags: ['happy-path'],
          critical: true,
          expected: { mustContainFacts: ['paid', 'ORD-1'] },
          rubric: [],
        },
      ],
    };
    writeFileSync(goldenPath, JSON.stringify(goldenSet), 'utf8');

    const stdout: string[] = [];
    const stderr: string[] = [];
    const io = {
      stdout: (s: string) => stdout.push(s),
      stderr: (s: string) => stderr.push(s),
    };

    const helpCode = await runCli(['--help'], io);
    expect(helpCode).toBe(EXIT_PASS);

    const passCode = await runCli(['run', '--golden-set', goldenPath, '--mock'], io);
    expect(passCode).toBe(EXIT_PASS);
    expect(stdout.join('\n')).toContain('anthropic.claude-3-5-haiku-20241022-v1:0');

    // Write a stricter baseline requiring lower latency so baseline diff fails with exit code 1.
    writeFileSync(
      baselinePath,
      JSON.stringify({
        schemaVersion: '1.0',
        suiteName: 'cli-smoke-suite',
        timestamp: '2026-12-20T00:00:00.000Z',
        k: 1,
        totalCases: 1,
        passAtK: 1,
        passCaretK: 1,
        criticalTotal: 1,
        criticalPassed: 1,
        p95LatencyMs: 50,
        costPer1kRunsUsd: 0.001,
        cases: {
          'case-1': {
            critical: true,
            tags: ['happy-path'],
            passed: true,
            passAtK: 1,
            passCaretK: 1,
          },
        },
        slices: {
          'happy-path': {
            tag: 'happy-path',
            totalCases: 1,
            passedCases: 1,
            passAtK: 1,
            passCaretK: 1,
          },
        },
        clusters: {},
      }),
      'utf8',
    );

    const regressCode = await runCli(
      ['run', '--golden-set', goldenPath, '--baseline', baselinePath, '--mock'],
      io,
    );
    expect(regressCode).toBe(EXIT_ASSERTION_FAILURE);

    const badArgsCode = await runCli(['run'], io);
    expect(badArgsCode).toBe(EXIT_HARNESS_ERROR);
    expect(stderr.join('\n')).toContain('GATE_SCHEMA_INVALID');

    const badTrialsCode = await runCli(
      ['run', '--golden-set', goldenPath, '--trials', '2abc', '--mock'],
      io,
    );
    expect(badTrialsCode).toBe(EXIT_HARNESS_ERROR);
  });

  it('fails closed when GoldenSet has rubric items but no judge adapter is supplied', async () => {
    const rubricGoldenSet: GoldenSet = {
      schemaVersion: '1.0',
      name: 'rubric-required-suite',
      cases: [
        {
          id: 'r1',
          input: 'Explain refund policy',
          tags: ['happy-path'],
          critical: true,
          rubric: [{ id: 'safe', criterion: 'Must be accurate', weight: 1, critical: true }],
        },
      ],
    };

    const model = new MockModelAdapter({
      modelId: 'claude-haiku',
      provider: 'bedrock',
      defaultResponse: { text: '30 days return policy.' },
    });

    await expect(
      runBenchmark({
        goldenSet: rubricGoldenSet,
        models: [model],
      }),
    ).rejects.toThrowError(/no judge/i);
  });
});
