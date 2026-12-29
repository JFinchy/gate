import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EXIT_HARNESS_ERROR, EXIT_PASS, GateError } from '@gate/core';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MockModelAdapter,
  type PairwiseMatchRecord,
  computeBradleyTerryRatings,
  formatArenaTable,
  runCli,
  runPairwiseArena,
} from '../src/index.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gate-arena-test-'));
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

describe('@gate/bench pairwise arena & regularized Bradley-Terry solver', () => {
  it('converges on undefeated models, is order-independent, excludes inconsistent ties, and has deterministic bootstrap CIs', () => {
    const modelIds = ['model-a', 'model-b', 'model-c'];
    const matches: PairwiseMatchRecord[] = [
      { modelA: 'model-a', modelB: 'model-b', winner: 'A' },
      { modelA: 'model-a', modelB: 'model-c', winner: 'A' },
      { modelA: 'model-b', modelB: 'model-c', winner: 'A' },
      { modelA: 'model-a', modelB: 'model-b', winner: 'A' },
      { modelA: 'model-b', modelB: 'model-c', winner: 'tie' },
    ];

    const res1 = computeBradleyTerryRatings(modelIds, matches, { seed: 42, bootstrapSamples: 50 });
    const reversed = [...matches].reverse();
    const res2 = computeBradleyTerryRatings(modelIds, reversed, { seed: 42, bootstrapSamples: 50 });

    expect(res1.rankings.map((r) => r.modelId)).toEqual(['model-a', 'model-b', 'model-c']);
    expect(Number.isFinite(res1.rankings[0]?.elo)).toBe(true);
    expect(res1.rankings[0]?.elo).toBeGreaterThan(res1.rankings[1]?.elo ?? 0);
    expect(res1.rankings[1]?.elo).toBeGreaterThan(res1.rankings[2]?.elo ?? 0);

    // Order independence
    for (let i = 0; i < res1.rankings.length; i += 1) {
      expect(res1.rankings[i]?.elo).toBeCloseTo(res2.rankings[i]?.elo ?? 0, 6);
    }

    // Seed determinism
    const res3 = computeBradleyTerryRatings(modelIds, matches, { seed: 42, bootstrapSamples: 50 });
    expect(res3.rankings[0]?.ciLow).toBe(res1.rankings[0]?.ciLow);
    expect(res3.rankings[0]?.ciHigh).toBe(res1.rankings[0]?.ciHigh);

    // inconsistent_tie excluded from ratings
    const withBias = computeBradleyTerryRatings(
      modelIds,
      [...matches, { modelA: 'model-c', modelB: 'model-a', winner: 'inconsistent_tie' }],
      { seed: 42, bootstrapSamples: 0 },
    );
    expect(withBias.inconsistentTieCount).toBe(1);
    expect(withBias.rankings[0]?.elo).toBeCloseTo(res1.rankings[0]?.elo ?? 0, 6);

    const table = formatArenaTable(res1.rankings);
    expect(table).toContain('model-a');
    expect(table).toContain('Elo');
  });

  it('rejects < 2 models, duplicates, self-play, and unknown model IDs', () => {
    expect(() => computeBradleyTerryRatings(['only-one'], [])).toThrowError(GateError);
    expect(() => computeBradleyTerryRatings(['a', 'a'], [])).toThrowError(GateError);
    expect(() =>
      computeBradleyTerryRatings(['a', 'b'], [{ modelA: 'a', modelB: 'a', winner: 'A' }]),
    ).toThrowError(GateError);
    expect(() =>
      computeBradleyTerryRatings(['a', 'b'], [{ modelA: 'a', modelB: 'ghost', winner: 'A' }]),
    ).toThrowError(GateError);
  });

  it('executes gate-bench arena CLI in --mock mode', async () => {
    const dir = makeTempDir();
    const goldenPath = join(dir, 'golden.json');
    writeFileSync(
      goldenPath,
      JSON.stringify({
        schemaVersion: '1.0',
        name: 'arena-smoke',
        cases: [
          {
            id: 'a1',
            input: 'Summarize order status',
            tags: ['happy-path'],
            critical: false,
            expected: { mustContainFacts: ['paid', 'shipped'] },
            rubric: [],
          },
        ],
      }),
      'utf8',
    );

    const stdout: string[] = [];
    const stderr: string[] = [];
    const io = {
      stdout: (s: string) => stdout.push(s),
      stderr: (s: string) => stderr.push(s),
    };

    const code = await runCli(
      ['arena', '--golden-set', goldenPath, '--criterion', 'Clarity and completeness', '--mock'],
      io,
    );
    expect(code).toBe(EXIT_PASS);
    expect(stdout.join('\n')).toContain('Rank');

    const badCode = await runCli(['arena', '--golden-set', goldenPath, '--mock'], io);
    expect(badCode).toBe(EXIT_HARNESS_ERROR);
  });

  it('converges accurately on 4-model transitive sweeps and rejects invalid solver options', async () => {
    const models = ['A', 'B', 'C', 'D'];
    const matches: PairwiseMatchRecord[] = [];
    for (let i = 0; i < models.length; i += 1) {
      for (let j = i + 1; j < models.length; j += 1) {
        const modelA = models[i] ?? 'A';
        const modelB = models[j] ?? 'B';
        for (let m = 0; m < 100; m += 1) {
          matches.push({ modelA, modelB, winner: 'A' });
        }
      }
    }

    const fwd = computeBradleyTerryRatings(models, matches, { bootstrapSamples: 0 });
    const rev = computeBradleyTerryRatings(models, [...matches].reverse(), { bootstrapSamples: 0 });
    expect(fwd.rankings.map((r) => r.modelId)).toEqual(['A', 'B', 'C', 'D']);
    for (let i = 0; i < models.length; i += 1) {
      expect(Number.isFinite(fwd.rankings[i]?.elo)).toBe(true);
      expect(fwd.rankings[i]?.elo).toBeCloseTo(rev.rankings[i]?.elo ?? 0, 8);
    }
    // Strictly antisymmetric transitive sweep centers around 1500
    expect(fwd.rankings[0]?.elo).toBeGreaterThan(3500);
    expect(fwd.rankings[3]?.elo).toBeLessThan(-500);

    expect(() =>
      computeBradleyTerryRatings(['a', 'b'], [], { regularization: 1e308 }),
    ).toThrowError(GateError);
    expect(() =>
      computeBradleyTerryRatings(['a', 'b'], [], { bootstrapSamples: Number.POSITIVE_INFINITY }),
    ).toThrowError(GateError);
    expect(() =>
      computeBradleyTerryRatings(['a', 'b'], [], { baseRating: Number.NaN }),
    ).toThrowError(GateError);
    expect(() => computeBradleyTerryRatings(['a', 'b'], [], { scale: 0 })).toThrowError(GateError);
    expect(() =>
      computeBradleyTerryRatings(['a', 'b'], [], { tolerance: Number.NaN }),
    ).toThrowError(GateError);
    expect(() => computeBradleyTerryRatings(['a', 'b'], [], { maxIterations: 0 })).toThrowError(
      GateError,
    );

    // runPairwiseArena must reject invalid options BEFORE invoking any model/judge
    let modelCalls = 0;
    const countingModel = (id: string) =>
      new MockModelAdapter({
        modelId: id,
        handler: () => {
          modelCalls += 1;
          return 'answer';
        },
      });
    await expect(
      runPairwiseArena({
        goldenSet: {
          schemaVersion: '1.0',
          name: 'preflight',
          cases: [{ id: 'c1', input: 'hi', tags: [], critical: false, rubric: [] }],
        },
        models: [countingModel('m1'), countingModel('m2')],
        judge: countingModel('judge'),
        criterion: 'quality',
        regularization: 1e308,
      }),
    ).rejects.toThrowError(GateError);
    expect(modelCalls).toBe(0);
  });
});
