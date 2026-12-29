import {
  EXIT_HARNESS_ERROR,
  GateError,
  type ModelAdapter,
  type ModelInvokeOptions,
  computePercentile,
  parseGoldenSet,
} from '@gate/core';
import { comparePairwiseBlind } from './judge.js';

export interface PairwiseMatchRecord {
  caseId?: string | undefined;
  modelA: string;
  modelB: string;
  winner: 'A' | 'B' | 'tie' | 'inconsistent_tie';
  swappedConsistent?: boolean | undefined;
}

export interface BradleyTerryOptions {
  baseRating?: number | undefined;
  scale?: number | undefined;
  regularization?: number | undefined;
  maxIterations?: number | undefined;
  tolerance?: number | undefined;
  seed?: number | undefined;
  bootstrapSamples?: number | undefined;
}

export interface ArenaRankingRow {
  rank: number;
  modelId: string;
  elo: number;
  ciLow: number;
  ciHigh: number;
  wins: number;
  losses: number;
  ties: number;
  inconsistentTies: number;
}

export interface BradleyTerryResult {
  rankings: ArenaRankingRow[];
  totalMatches: number;
  validMatches: number;
  inconsistentTieCount: number;
}

export interface RunPairwiseArenaOptions {
  goldenSet: unknown;
  models: readonly ModelAdapter[];
  judge: ModelAdapter;
  criterion: string;
  invokeOptions?: ModelInvokeOptions | undefined;
  forbiddenIdentityTokens?: readonly string[] | undefined;
  seed?: number | undefined;
  bootstrapSamples?: number | undefined;
  regularization?: number | undefined;
}

export interface PairwiseArenaResult extends BradleyTerryResult {
  suiteName: string;
  criterion: string;
  matches: PairwiseMatchRecord[];
}

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function validateArenaInputs(
  modelIds: readonly string[],
  matches: readonly PairwiseMatchRecord[],
  regularization: number,
): Map<string, number> {
  if (modelIds.length < 2) {
    throw new GateError(
      'GATE_SCHEMA_INVALID',
      EXIT_HARNESS_ERROR,
      `Bradley-Terry arena requires at least 2 models, got ${String(modelIds.length)}`,
    );
  }
  if (!Number.isFinite(regularization) || regularization <= 0) {
    throw new GateError(
      'GATE_SCHEMA_INVALID',
      EXIT_HARNESS_ERROR,
      `Invalid regularization parameter: expected positive finite number, got ${String(regularization)}`,
    );
  }
  const indexById = new Map<string, number>();
  for (let i = 0; i < modelIds.length; i += 1) {
    const id = modelIds[i];
    if (id === undefined || id.trim().length === 0) {
      throw new GateError('GATE_SCHEMA_INVALID', EXIT_HARNESS_ERROR, 'Model ID cannot be empty');
    }
    if (indexById.has(id)) {
      throw new GateError(
        'GATE_SCHEMA_INVALID',
        EXIT_HARNESS_ERROR,
        `Duplicate model ID in arena: "${id}"`,
      );
    }
    indexById.set(id, i);
  }
  for (const match of matches) {
    if (!indexById.has(match.modelA)) {
      throw new GateError(
        'GATE_SCHEMA_INVALID',
        EXIT_HARNESS_ERROR,
        `Unknown modelA in arena match: "${match.modelA}"`,
      );
    }
    if (!indexById.has(match.modelB)) {
      throw new GateError(
        'GATE_SCHEMA_INVALID',
        EXIT_HARNESS_ERROR,
        `Unknown modelB in arena match: "${match.modelB}"`,
      );
    }
    if (match.modelA === match.modelB) {
      throw new GateError(
        'GATE_SCHEMA_INVALID',
        EXIT_HARNESS_ERROR,
        `Self-play match is not allowed in arena: "${match.modelA}"`,
      );
    }
  }
  return indexById;
}

function solveEloFromMatches(
  n: number,
  indexById: ReadonlyMap<string, number>,
  validMatches: readonly PairwiseMatchRecord[],
  baseRating: number,
  scale: number,
  lambda: number,
  maxIterations: number,
  tolerance: number,
): number[] {
  const wins = new Array<number>(n).fill(0);
  const games: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));

  for (const match of validMatches) {
    const i = indexById.get(match.modelA);
    const j = indexById.get(match.modelB);
    if (i === undefined || j === undefined) continue;
    const rowI = games[i];
    const rowJ = games[j];
    if (rowI === undefined || rowJ === undefined) continue;
    rowI[j] = (rowI[j] ?? 0) + 1;
    rowJ[i] = (rowJ[i] ?? 0) + 1;

    if (match.winner === 'A') {
      wins[i] = (wins[i] ?? 0) + 1;
    } else if (match.winner === 'B') {
      wins[j] = (wins[j] ?? 0) + 1;
    } else if (match.winner === 'tie') {
      wins[i] = (wins[i] ?? 0) + 0.5;
      wins[j] = (wins[j] ?? 0) + 0.5;
    }
  }

  const pairPrior = (2 * lambda) / (n - 1);
  let strength = new Array<number>(n).fill(1);

  for (let iter = 0; iter < maxIterations; iter += 1) {
    const next = new Array<number>(n).fill(1);

    // Synchronous Jacobi MM update for strict order independence.
    for (let i = 0; i < n; i += 1) {
      const si = strength[i] ?? 1;
      const rowI = games[i];
      let denom = 0;
      for (let j = 0; j < n; j += 1) {
        if (i === j) continue;
        const sj = strength[j] ?? 1;
        const gij = rowI?.[j] ?? 0;
        denom += (gij + pairPrior) / (si + sj);
      }
      next[i] = denom > 0 ? ((wins[i] ?? 0) + lambda) / denom : 1;
    }

    // Normalize geometric mean to 1 so mean Elo stays exactly baseRating.
    let logSum = 0;
    for (let i = 0; i < n; i += 1) {
      logSum += Math.log(next[i] ?? 1);
    }
    const geoMean = Math.exp(logSum / n);

    let maxRelDelta = 0;
    for (let i = 0; i < n; i += 1) {
      const normalized = (next[i] ?? 1) / geoMean;
      const prev = strength[i] ?? 1;
      const relDelta = Math.abs(normalized - prev) / Math.max(prev, 1e-12);
      if (relDelta > maxRelDelta) {
        maxRelDelta = relDelta;
      }
      next[i] = normalized;
    }

    strength = next;
    if (maxRelDelta < tolerance) {
      break;
    }
  }

  return strength.map((s) => baseRating + scale * Math.log10(s));
}

export function computeBradleyTerryRatings(
  modelIds: readonly string[],
  matches: readonly PairwiseMatchRecord[],
  options: BradleyTerryOptions = {},
): BradleyTerryResult {
  const baseRating = options.baseRating ?? 1500;
  const scale = options.scale ?? 400;
  const lambda = options.regularization ?? 0.01;
  const maxIterations = options.maxIterations ?? 500;
  const tolerance = options.tolerance ?? 1e-8;
  const seed = options.seed ?? 42;
  const bootstrapSamples = options.bootstrapSamples ?? 200;

  const indexById = validateArenaInputs(modelIds, matches, lambda);
  const n = modelIds.length;

  const wins = new Array<number>(n).fill(0);
  const losses = new Array<number>(n).fill(0);
  const ties = new Array<number>(n).fill(0);
  const inconsistentPerModel = new Array<number>(n).fill(0);
  const validMatches: PairwiseMatchRecord[] = [];
  let inconsistentTieCount = 0;

  for (const match of matches) {
    const i = indexById.get(match.modelA);
    const j = indexById.get(match.modelB);
    if (i === undefined || j === undefined) continue;

    if (match.winner === 'inconsistent_tie') {
      inconsistentTieCount += 1;
      inconsistentPerModel[i] = (inconsistentPerModel[i] ?? 0) + 1;
      inconsistentPerModel[j] = (inconsistentPerModel[j] ?? 0) + 1;
      continue;
    }

    validMatches.push(match);
    if (match.winner === 'A') {
      wins[i] = (wins[i] ?? 0) + 1;
      losses[j] = (losses[j] ?? 0) + 1;
    } else if (match.winner === 'B') {
      wins[j] = (wins[j] ?? 0) + 1;
      losses[i] = (losses[i] ?? 0) + 1;
    } else {
      ties[i] = (ties[i] ?? 0) + 1;
      ties[j] = (ties[j] ?? 0) + 1;
    }
  }

  const elos = solveEloFromMatches(
    n,
    indexById,
    validMatches,
    baseRating,
    scale,
    lambda,
    maxIterations,
    tolerance,
  );

  const bootDist: number[][] = Array.from({ length: n }, () => []);
  if (validMatches.length > 0 && bootstrapSamples > 0) {
    const rng = createMulberry32(seed);
    for (let b = 0; b < bootstrapSamples; b += 1) {
      const sample: PairwiseMatchRecord[] = [];
      for (let m = 0; m < validMatches.length; m += 1) {
        const picked = validMatches[Math.floor(rng() * validMatches.length)];
        if (picked !== undefined) {
          sample.push(picked);
        }
      }
      const sampleElos = solveEloFromMatches(
        n,
        indexById,
        sample,
        baseRating,
        scale,
        lambda,
        maxIterations,
        tolerance,
      );
      for (let i = 0; i < n; i += 1) {
        bootDist[i]?.push(sampleElos[i] ?? baseRating);
      }
    }
  }

  const unsorted: ArenaRankingRow[] = modelIds.map((modelId, i) => {
    const elo = elos[i] ?? baseRating;
    const dist = bootDist[i] ?? [];
    const ciLow = dist.length > 0 ? computePercentile(dist, 2.5) : elo;
    const ciHigh = dist.length > 0 ? computePercentile(dist, 97.5) : elo;
    return {
      rank: 0,
      modelId,
      elo,
      ciLow,
      ciHigh,
      wins: wins[i] ?? 0,
      losses: losses[i] ?? 0,
      ties: ties[i] ?? 0,
      inconsistentTies: inconsistentPerModel[i] ?? 0,
    };
  });

  unsorted.sort((a, b) => {
    if (Math.abs(b.elo - a.elo) > 1e-12) {
      return b.elo - a.elo;
    }
    return a.modelId.localeCompare(b.modelId);
  });

  const rankings = unsorted.map((row, idx) => ({ ...row, rank: idx + 1 }));
  return {
    rankings,
    totalMatches: matches.length,
    validMatches: validMatches.length,
    inconsistentTieCount,
  };
}

export async function runPairwiseArena(
  options: RunPairwiseArenaOptions,
): Promise<PairwiseArenaResult> {
  const goldenSet = parseGoldenSet(options.goldenSet);
  if (options.models.length < 2) {
    throw new GateError(
      'GATE_SCHEMA_INVALID',
      EXIT_HARNESS_ERROR,
      `runPairwiseArena requires at least 2 models, got ${String(options.models.length)}`,
    );
  }
  if (options.criterion.trim().length === 0) {
    throw new GateError(
      'GATE_SCHEMA_INVALID',
      EXIT_HARNESS_ERROR,
      'runPairwiseArena requires a non-empty criterion',
    );
  }

  const modelIds = options.models.map((m) => m.modelId);
  validateArenaInputs(modelIds, [], options.regularization ?? 0.01);

  const matches: PairwiseMatchRecord[] = [];
  for (const goldenCase of goldenSet.cases) {
    const prompt =
      typeof goldenCase.input === 'string'
        ? goldenCase.input
        : (JSON.stringify(goldenCase.input) ?? '');

    // Invoke each candidate model once per case (not per pair).
    const outputs = new Map<string, string>();
    for (const model of options.models) {
      const response = await model.invoke(prompt, options.invokeOptions);
      outputs.set(model.modelId, response.text);
    }

    for (let i = 0; i < options.models.length; i += 1) {
      for (let j = i + 1; j < options.models.length; j += 1) {
        const modelA = options.models[i];
        const modelB = options.models[j];
        if (modelA === undefined || modelB === undefined) continue;
        const comparison = await comparePairwiseBlind(options.judge, {
          input: goldenCase.input,
          outputA: outputs.get(modelA.modelId) ?? '',
          outputB: outputs.get(modelB.modelId) ?? '',
          criterion: options.criterion,
          forbiddenTokens: [
            modelA.modelId,
            modelA.provider,
            modelB.modelId,
            modelB.provider,
            ...(options.forbiddenIdentityTokens ?? []),
          ],
        });
        matches.push({
          caseId: goldenCase.id,
          modelA: modelA.modelId,
          modelB: modelB.modelId,
          winner: comparison.winner,
          swappedConsistent: comparison.swappedConsistent,
        });
      }
    }
  }

  const bt = computeBradleyTerryRatings(modelIds, matches, {
    ...(options.seed !== undefined ? { seed: options.seed } : {}),
    ...(options.bootstrapSamples !== undefined
      ? { bootstrapSamples: options.bootstrapSamples }
      : {}),
    ...(options.regularization !== undefined ? { regularization: options.regularization } : {}),
  });

  return {
    suiteName: goldenSet.name,
    criterion: options.criterion,
    matches,
    ...bt,
  };
}

export function formatArenaTable(rankings: readonly ArenaRankingRow[]): string {
  const header = ['Rank', 'Model', 'Elo', '95% CI', 'W / L / T', 'Inconsistent'];
  const rows = rankings.map((r) => [
    String(r.rank),
    r.modelId,
    r.elo.toFixed(1),
    `[${r.ciLow.toFixed(1)}, ${r.ciHigh.toFixed(1)}]`,
    `${String(r.wins)} / ${String(r.losses)} / ${String(r.ties)}`,
    String(r.inconsistentTies),
  ]);

  const widths = header.map((col, idx) =>
    Math.max(col.length, ...rows.map((row) => (row[idx] ?? '').length)),
  );
  const fmt = (cells: readonly string[]): string =>
    cells.map((cell, idx) => cell.padEnd(widths[idx] ?? cell.length)).join(' | ');
  const sep = widths.map((w) => '-'.repeat(w)).join('-+-');

  return [fmt(header), sep, ...rows.map(fmt)].join('\n');
}
