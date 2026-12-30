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

const MAX_REGULARIZATION = 1e12;

function validateNumericOptions(
  baseRating: number,
  scale: number,
  lambda: number,
  maxIterations: number,
  tolerance: number,
  seed: number,
  bootstrapSamples: number,
): void {
  if (!Number.isFinite(baseRating)) {
    throw new GateError(
      'GATE_SCHEMA_INVALID',
      EXIT_HARNESS_ERROR,
      `Invalid baseRating: expected finite number, got ${String(baseRating)}`,
    );
  }
  if (!Number.isFinite(scale) || scale <= 0) {
    throw new GateError(
      'GATE_SCHEMA_INVALID',
      EXIT_HARNESS_ERROR,
      `Invalid scale: expected positive finite number, got ${String(scale)}`,
    );
  }
  if (!Number.isFinite(lambda) || lambda <= 0 || lambda > MAX_REGULARIZATION) {
    throw new GateError(
      'GATE_SCHEMA_INVALID',
      EXIT_HARNESS_ERROR,
      `Invalid regularization parameter: expected finite number in (0, ${String(MAX_REGULARIZATION)}], got ${String(lambda)}`,
    );
  }
  if (!Number.isInteger(maxIterations) || maxIterations < 1) {
    throw new GateError(
      'GATE_SCHEMA_INVALID',
      EXIT_HARNESS_ERROR,
      `Invalid maxIterations: expected positive integer, got ${String(maxIterations)}`,
    );
  }
  if (!Number.isFinite(tolerance) || tolerance <= 0) {
    throw new GateError(
      'GATE_SCHEMA_INVALID',
      EXIT_HARNESS_ERROR,
      `Invalid tolerance: expected positive finite number, got ${String(tolerance)}`,
    );
  }
  if (!Number.isInteger(seed)) {
    throw new GateError(
      'GATE_SCHEMA_INVALID',
      EXIT_HARNESS_ERROR,
      `Invalid seed: expected integer, got ${String(seed)}`,
    );
  }
  if (!Number.isInteger(bootstrapSamples) || bootstrapSamples < 0) {
    throw new GateError(
      'GATE_SCHEMA_INVALID',
      EXIT_HARNESS_ERROR,
      `Invalid bootstrapSamples: expected non-negative integer, got ${String(bootstrapSamples)}`,
    );
  }
}

function logSumExpPair(a: number, b: number): number {
  const m = a > b ? a : b;
  return m + Math.log(Math.exp(a - m) + Math.exp(b - m));
}

function sigmoid(x: number): number {
  if (x >= 0) {
    const z = Math.exp(-x);
    return 1 / (1 + z);
  }
  const z = Math.exp(x);
  return z / (1 + z);
}

function solveLinearSystem(matrix: number[][], rhs: number[]): number[] | undefined {
  const m = rhs.length;
  const a: number[][] = matrix.map((row) => [...row]);
  const b = [...rhs];

  for (let col = 0; col < m; col += 1) {
    let pivotRow = col;
    let maxAbs = Math.abs(a[col]?.[col] ?? 0);
    for (let r = col + 1; r < m; r += 1) {
      const candidate = Math.abs(a[r]?.[col] ?? 0);
      if (candidate > maxAbs) {
        maxAbs = candidate;
        pivotRow = r;
      }
    }
    if (!Number.isFinite(maxAbs) || maxAbs < 1e-18) {
      return undefined;
    }
    if (pivotRow !== col) {
      const tmpRow = a[col];
      a[col] = a[pivotRow] ?? [];
      a[pivotRow] = tmpRow ?? [];
      const tmpVal = b[col] ?? 0;
      b[col] = b[pivotRow] ?? 0;
      b[pivotRow] = tmpVal;
    }

    const diag = a[col]?.[col] ?? 0;
    const pivotRowArr = a[col];
    if (pivotRowArr === undefined) return undefined;

    for (let r = col + 1; r < m; r += 1) {
      const row = a[r];
      if (row === undefined) return undefined;
      const factor = (row[col] ?? 0) / diag;
      if (factor === 0) continue;
      for (let c = col; c < m; c += 1) {
        row[c] = (row[c] ?? 0) - factor * (pivotRowArr[c] ?? 0);
      }
      b[r] = (b[r] ?? 0) - factor * (b[col] ?? 0);
    }
  }

  const x = new Array<number>(m).fill(0);
  for (let r = m - 1; r >= 0; r -= 1) {
    const row = a[r];
    if (row === undefined) return undefined;
    let sum = b[r] ?? 0;
    for (let c = r + 1; c < m; c += 1) {
      sum -= (row[c] ?? 0) * (x[c] ?? 0);
    }
    const diag = row[r] ?? 0;
    if (!Number.isFinite(diag) || Math.abs(diag) < 1e-18) {
      return undefined;
    }
    x[r] = sum / diag;
  }
  return x;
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
  const theta = new Array<number>(n).fill(0);

  const objective = (t: readonly number[]): number => {
    let val = 0;
    for (let i = 0; i < n; i += 1) {
      val += ((wins[i] ?? 0) + lambda) * (t[i] ?? 0);
    }
    for (let i = 0; i < n; i += 1) {
      const rowI = games[i];
      const ti = t[i] ?? 0;
      for (let j = i + 1; j < n; j += 1) {
        const total = (rowI?.[j] ?? 0) + pairPrior;
        val -= total * logSumExpPair(ti, t[j] ?? 0);
      }
    }
    return val;
  };

  let converged = false;
  let lastMaxGrad = Number.POSITIVE_INFINITY;

  for (let iter = 0; iter < maxIterations; iter += 1) {
    const grad = new Array<number>(n).fill(0);
    const negHess: number[][] = Array.from({ length: n - 1 }, () =>
      new Array<number>(n - 1).fill(0),
    );

    for (let i = 0; i < n; i += 1) {
      grad[i] = (wins[i] ?? 0) + lambda;
    }

    for (let i = 0; i < n; i += 1) {
      const rowI = games[i];
      const ti = theta[i] ?? 0;
      for (let j = i + 1; j < n; j += 1) {
        const total = (rowI?.[j] ?? 0) + pairPrior;
        const p = sigmoid(ti - (theta[j] ?? 0));
        grad[i] = (grad[i] ?? 0) - total * p;
        grad[j] = (grad[j] ?? 0) - total * (1 - p);
        const w = total * p * (1 - p);
        if (i < n - 1) {
          const row = negHess[i];
          if (row !== undefined) {
            row[i] = (row[i] ?? 0) + w;
          }
        }
        if (j < n - 1) {
          const row = negHess[j];
          if (row !== undefined) {
            row[j] = (row[j] ?? 0) + w;
          }
        }
        if (i < n - 1 && j < n - 1) {
          const rowA = negHess[i];
          const rowB = negHess[j];
          if (rowA !== undefined && rowB !== undefined) {
            rowA[j] = (rowA[j] ?? 0) - w;
            rowB[i] = (rowB[i] ?? 0) - w;
          }
        }
      }
    }

    let maxGrad = 0;
    for (let i = 0; i < n; i += 1) {
      const g = Math.abs(grad[i] ?? 0);
      if (!Number.isFinite(g)) {
        throw new GateError(
          'GATE_INTERNAL',
          EXIT_HARNESS_ERROR,
          'Bradley-Terry solver encountered non-finite gradient',
        );
      }
      if (g > maxGrad) {
        maxGrad = g;
      }
    }
    lastMaxGrad = maxGrad;
    if (maxGrad < tolerance) {
      converged = true;
      break;
    }

    for (let i = 0; i < n - 1; i += 1) {
      const row = negHess[i];
      if (row !== undefined) {
        row[i] = (row[i] ?? 0) + 1e-12;
      }
    }

    const rhs = grad.slice(0, n - 1);
    const deltaReduced = solveLinearSystem(negHess, rhs);
    if (deltaReduced === undefined) {
      throw new GateError(
        'GATE_INTERNAL',
        EXIT_HARNESS_ERROR,
        'Bradley-Terry Newton system became singular',
      );
    }

    const delta = [...deltaReduced, 0];
    let dirDeriv = 0;
    for (let i = 0; i < n; i += 1) {
      dirDeriv += (grad[i] ?? 0) * (delta[i] ?? 0);
    }

    const currentObj = objective(theta);
    let step = 1;
    let accepted = false;
    const candidate = new Array<number>(n).fill(0);

    for (let ls = 0; ls < 40; ls += 1) {
      for (let i = 0; i < n; i += 1) {
        candidate[i] = (theta[i] ?? 0) + step * (delta[i] ?? 0);
      }
      const nextObj = objective(candidate);
      if (Number.isFinite(nextObj) && nextObj >= currentObj + 1e-4 * step * dirDeriv) {
        accepted = true;
        break;
      }
      step *= 0.5;
    }

    if (!accepted) {
      break;
    }

    let mean = 0;
    for (let i = 0; i < n; i += 1) {
      mean += candidate[i] ?? 0;
    }
    mean /= n;
    for (let i = 0; i < n; i += 1) {
      theta[i] = (candidate[i] ?? 0) - mean;
    }
  }

  if (!converged && lastMaxGrad > Math.max(tolerance, 1e-6)) {
    throw new GateError(
      'GATE_INTERNAL',
      EXIT_HARNESS_ERROR,
      `Bradley-Terry solver failed to converge within ${String(maxIterations)} iterations (maxGrad=${lastMaxGrad.toExponential(2)})`,
    );
  }

  return theta.map((t) => {
    const elo = baseRating + scale * Math.LOG10E * t;
    if (!Number.isFinite(elo)) {
      throw new GateError(
        'GATE_INTERNAL',
        EXIT_HARNESS_ERROR,
        'Bradley-Terry solver produced non-finite Elo rating',
      );
    }
    return elo;
  });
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

  validateNumericOptions(
    baseRating,
    scale,
    lambda,
    maxIterations,
    tolerance,
    seed,
    bootstrapSamples,
  );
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
  validateNumericOptions(
    1500,
    400,
    options.regularization ?? 0.01,
    500,
    1e-8,
    options.seed ?? 42,
    options.bootstrapSamples ?? 200,
  );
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
