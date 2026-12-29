import {
  EXIT_HARNESS_ERROR,
  GateError,
  type RetrievalCase,
  type RetrievalMetrics,
} from '@gate/core';

export interface RetrievalCaseResult extends RetrievalMetrics {
  noRelevantDocs: boolean;
}

export interface RetrievalSuiteSummary {
  k: number;
  caseCount: number;
  scoredCaseCount: number;
  noRelevantDocsCount: number;
  metrics: RetrievalMetrics;
  perCase: Array<{
    id: string;
    metrics: RetrievalMetrics;
    noRelevantDocs: boolean;
  }>;
}

function assertValidK(k: number): void {
  if (!Number.isInteger(k) || k < 1) {
    throw new GateError(
      'GATE_SCHEMA_INVALID',
      EXIT_HARNESS_ERROR,
      `Retrieval cutoff k must be a positive integer, got ${String(k)}`,
    );
  }
}

function readRelevanceGrade(
  id: string,
  relevantSet: ReadonlySet<string>,
  grades: Record<string, number> | undefined,
): number {
  if (grades !== undefined && Object.hasOwn(grades, id)) {
    const grade = grades[id];
    if (grade === undefined || !Number.isFinite(grade) || grade < 0) {
      throw new GateError(
        'GATE_SCHEMA_INVALID',
        EXIT_HARNESS_ERROR,
        `Relevance grade for "${id}" must be a finite non-negative number, got ${String(grade)}`,
      );
    }
    return grade;
  }
  return relevantSet.has(id) ? 1 : 0;
}

function validateGradesObject(grades: Record<string, number> | undefined): void {
  if (grades === undefined) {
    return;
  }
  for (const [id, grade] of Object.entries(grades)) {
    if (!Number.isFinite(grade) || grade < 0) {
      throw new GateError(
        'GATE_SCHEMA_INVALID',
        EXIT_HARNESS_ERROR,
        `Relevance grade for "${id}" must be a finite non-negative number, got ${String(grade)}`,
      );
    }
  }
}

function dedupePreserveOrder(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const id of ids) {
    if (!seen.has(id)) {
      seen.add(id);
      unique.push(id);
    }
  }
  return unique;
}

export function computeRetrievalMetrics(input: RetrievalCase, k: number): RetrievalCaseResult {
  assertValidK(k);
  validateGradesObject(input.relevanceGrades);

  const uniqueRetrieved = dedupePreserveOrder(input.retrievedIds);
  const relevantSet = new Set(input.relevantIds);

  if (relevantSet.size === 0) {
    return {
      k,
      hitRateAtK: 0,
      recallAtK: 0,
      precisionAtK: 0,
      mrr: 0,
      ndcgAtK: 0,
      noRelevantDocs: true,
    };
  }

  const topK = uniqueRetrieved.slice(0, k);
  let hits = 0;
  let dcg = 0;

  for (let i = 0; i < topK.length; i += 1) {
    const id = topK[i];
    if (id === undefined) {
      continue;
    }
    if (relevantSet.has(id)) {
      hits += 1;
    }
    const rel = readRelevanceGrade(id, relevantSet, input.relevanceGrades);
    if (rel > 0) {
      dcg += (2 ** rel - 1) / Math.log2(i + 2);
    }
  }

  const firstHitIndex = uniqueRetrieved.findIndex((id) => relevantSet.has(id));
  const mrr = firstHitIndex === -1 ? 0 : 1 / (firstHitIndex + 1);

  const idealIds = new Set<string>(relevantSet);
  if (input.relevanceGrades !== undefined) {
    for (const [id, grade] of Object.entries(input.relevanceGrades)) {
      if (grade > 0) {
        idealIds.add(id);
      }
    }
  }

  const idealGrades = Array.from(idealIds)
    .map((id) => readRelevanceGrade(id, relevantSet, input.relevanceGrades))
    .filter((grade) => grade > 0)
    .sort((a, b) => b - a)
    .slice(0, k);

  let idcg = 0;
  for (let i = 0; i < idealGrades.length; i += 1) {
    const rel = idealGrades[i];
    if (rel !== undefined && rel > 0) {
      idcg += (2 ** rel - 1) / Math.log2(i + 2);
    }
  }

  return {
    k,
    hitRateAtK: hits > 0 ? 1 : 0,
    recallAtK: hits / relevantSet.size,
    precisionAtK: hits / k,
    mrr,
    ndcgAtK: idcg === 0 ? 0 : Math.min(1, dcg / idcg),
    noRelevantDocs: false,
  };
}

export function summarizeRetrievalSuite(
  cases: readonly RetrievalCase[],
  k: number,
): RetrievalSuiteSummary {
  assertValidK(k);
  if (cases.length === 0) {
    throw new GateError(
      'GATE_SCHEMA_INVALID',
      EXIT_HARNESS_ERROR,
      'Cannot summarize an empty RetrievalCase array',
    );
  }

  const perCase: RetrievalSuiteSummary['perCase'] = [];
  let scoredCaseCount = 0;
  let noRelevantDocsCount = 0;
  let hitSum = 0;
  let recallSum = 0;
  let precisionSum = 0;
  let mrrSum = 0;
  let ndcgSum = 0;

  for (const retrievalCase of cases) {
    const result = computeRetrievalMetrics(retrievalCase, k);
    const { noRelevantDocs, ...metrics } = result;
    perCase.push({ id: retrievalCase.id, metrics, noRelevantDocs });
    if (noRelevantDocs) {
      noRelevantDocsCount += 1;
      continue;
    }
    scoredCaseCount += 1;
    hitSum += metrics.hitRateAtK;
    recallSum += metrics.recallAtK;
    precisionSum += metrics.precisionAtK;
    mrrSum += metrics.mrr;
    ndcgSum += metrics.ndcgAtK;
  }

  const metrics: RetrievalMetrics =
    scoredCaseCount === 0
      ? { k, hitRateAtK: 0, recallAtK: 0, precisionAtK: 0, mrr: 0, ndcgAtK: 0 }
      : {
          k,
          hitRateAtK: hitSum / scoredCaseCount,
          recallAtK: recallSum / scoredCaseCount,
          precisionAtK: precisionSum / scoredCaseCount,
          mrr: mrrSum / scoredCaseCount,
          ndcgAtK: ndcgSum / scoredCaseCount,
        };

  return {
    k,
    caseCount: cases.length,
    scoredCaseCount,
    noRelevantDocsCount,
    metrics,
    perCase,
  };
}
