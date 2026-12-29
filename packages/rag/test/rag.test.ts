import { GateError, type RetrievalCase } from '@gate/core';
import { describe, expect, it } from 'vitest';
import {
  computeHallucinationRate,
  computeRetrievalMetrics,
  createAnswerRelevancyRubric,
  createFaithfulnessRubric,
  createNegativeRejectionRubric,
  gateRagMatchers,
  summarizeRetrievalSuite,
} from '../src/index.js';
import '../src/vitest.js';

describe('@gate/rag retrieval metrics, rubrics & Vitest matcher', () => {
  it('computes exact Hit@K, Recall@K, Precision@K, MRR, and graded nDCG@K', () => {
    const sample: RetrievalCase = {
      id: 'q1',
      query: 'How do returns work?',
      retrievedIds: ['d_irrel', 'd_best', 'd_good'],
      relevantIds: ['d_best', 'd_good', 'd_missed'],
      relevanceGrades: {
        d_best: 3,
        d_good: 1,
        d_missed: 2,
      },
    };

    const res = computeRetrievalMetrics(sample, 3);
    expect(res.noRelevantDocs).toBe(false);
    expect(res.hitRateAtK).toBe(1);
    expect(res.recallAtK).toBeCloseTo(2 / 3, 10);
    expect(res.precisionAtK).toBeCloseTo(2 / 3, 10);
    expect(res.mrr).toBeCloseTo(1 / 2, 10);

    const expectedDcg = (2 ** 3 - 1) / Math.log2(3) + (2 ** 1 - 1) / Math.log2(4);
    const expectedIdcg =
      (2 ** 3 - 1) / Math.log2(2) + (2 ** 2 - 1) / Math.log2(3) + (2 ** 1 - 1) / Math.log2(4);
    expect(res.ndcgAtK).toBeCloseTo(expectedDcg / expectedIdcg, 10);
  });

  it('prevents duplicate retrievedIds from inflating Recall@K, Precision@K, or nDCG@K', () => {
    const dupCase: RetrievalCase = {
      id: 'q-dup',
      query: 'Invoice lookup',
      retrievedIds: ['d1', 'd1', 'd1'],
      relevantIds: ['d1', 'd2'],
    };

    const res = computeRetrievalMetrics(dupCase, 3);
    expect(res.recallAtK).toBeCloseTo(0.5, 10);
    expect(res.precisionAtK).toBeCloseTo(1 / 3, 10);
    expect(res.mrr).toBe(1);
  });

  it('handles edge cases: invalid k, empty relevantIds excluded from suite mean, IDCG=0, and prototype keys', () => {
    const emptyRelevant: RetrievalCase = {
      id: 'neg-1',
      query: 'Unanswerable question',
      retrievedIds: ['d1'],
      relevantIds: [],
    };
    const goodCase: RetrievalCase = {
      id: 'pos-1',
      query: 'Known fact',
      retrievedIds: ['d1'],
      relevantIds: ['d1'],
    };

    expect(() => computeRetrievalMetrics(goodCase, 0)).toThrowError(GateError);
    expect(() => computeRetrievalMetrics(goodCase, Number.NaN)).toThrowError(GateError);
    expect(() => summarizeRetrievalSuite([], 3)).toThrowError(GateError);

    const negMetrics = computeRetrievalMetrics(emptyRelevant, 3);
    expect(negMetrics.noRelevantDocs).toBe(true);
    expect(negMetrics.hitRateAtK).toBe(0);
    expect(negMetrics.ndcgAtK).toBe(0);

    const suite = summarizeRetrievalSuite([emptyRelevant, goodCase], 1);
    expect(suite.caseCount).toBe(2);
    expect(suite.scoredCaseCount).toBe(1);
    expect(suite.noRelevantDocsCount).toBe(1);
    expect(suite.metrics.recallAtK).toBe(1);
    expect(suite.metrics.mrr).toBe(1);

    const zeroIdcg = computeRetrievalMetrics(
      {
        id: 'zero-idcg',
        query: 'Zero grade',
        retrievedIds: ['d1'],
        relevantIds: ['d1'],
        relevanceGrades: { d1: 0 },
      },
      1,
    );
    expect(zeroIdcg.ndcgAtK).toBe(0);

    // Object.prototype key must not throw or pollute grades
    const protoCase = computeRetrievalMetrics(
      {
        id: 'proto',
        query: 'Prototype key test',
        retrievedIds: ['toString'],
        relevantIds: ['toString'],
        relevanceGrades: {},
      },
      1,
    );
    expect(protoCase.ndcgAtK).toBe(1);
  });

  it('supports toMeetRetrievalMetrics matcher with .not precondition safety', () => {
    const sample: RetrievalCase = {
      id: 'm1',
      query: 'refund window',
      retrievedIds: ['d1', 'd2'],
      relevantIds: ['d1'],
    };

    expect(sample).toMeetRetrievalMetrics({ k: 2, hitRateAtK: 1, recallAtK: 1, mrr: 1 });
    expect(sample).not.toMeetRetrievalMetrics({ k: 2, precisionAtK: 0.9 });

    const precomputed = computeRetrievalMetrics(sample, 2);
    expect(precomputed).toMeetRetrievalMetrics({ recallAtK: 1 });

    // Precondition failures must NOT silently pass under .not
    const badReceived = gateRagMatchers.toMeetRetrievalMetrics.call({ isNot: true }, null, {
      recallAtK: 0.8,
    });
    expect(badReceived.pass).toBe(true);

    const badThreshold = gateRagMatchers.toMeetRetrievalMetrics.call({ isNot: true }, precomputed, {
      recallAtK: Number.NaN,
    });
    expect(badThreshold.pass).toBe(true);

    const missingK = gateRagMatchers.toMeetRetrievalMetrics.call({ isNot: true }, sample, {
      recallAtK: 0.8,
    });
    expect(missingK.pass).toBe(true);
  });

  it('exports binary RAG rubric presets and computes hallucination rate safely', () => {
    expect(createFaithfulnessRubric()[0]?.id).toBe('rag_grounded');
    expect(createNegativeRejectionRubric()[0]?.critical).toBe(true);
    expect(createAnswerRelevancyRubric()[0]?.id).toBe('rag_relevancy');
    expect(computeHallucinationRate(0.85)).toBeCloseTo(0.15, 10);
    expect(() => computeHallucinationRate(1.2)).toThrowError(GateError);
    expect(() => computeHallucinationRate(Number.NaN)).toThrowError(GateError);
  });

  it('prevents ndcgAtK overflow, rejects unreferenced positive grades, and checks k mismatch', () => {
    const hugeGrade = computeRetrievalMetrics(
      {
        id: 'overflow',
        query: 'huge grade',
        retrievedIds: ['d1'],
        relevantIds: ['d1'],
        relevanceGrades: { d1: 1024 },
      },
      1,
    );
    expect(Number.isFinite(hugeGrade.ndcgAtK)).toBe(true);
    expect(hugeGrade.ndcgAtK).toBe(1);

    expect(() =>
      computeRetrievalMetrics(
        {
          id: 'mismatch',
          query: 'q',
          retrievedIds: ['d2'],
          relevantIds: ['d1'],
          relevanceGrades: { d1: 1, d2: 5 },
        },
        1,
      ),
    ).toThrowError(GateError);

    expect(() =>
      computeRetrievalMetrics(
        {
          id: 'empty-rel-graded',
          query: 'q',
          retrievedIds: ['d1'],
          relevantIds: [],
          relevanceGrades: { d1: 3 },
        },
        1,
      ),
    ).toThrowError(GateError);

    const kMismatch = gateRagMatchers.toMeetRetrievalMetrics.call({ isNot: false }, hugeGrade, {
      k: 5,
      ndcgAtK: 0.9,
    });
    expect(kMismatch.pass).toBe(false);

    const kMismatchNot = gateRagMatchers.toMeetRetrievalMetrics.call({ isNot: true }, hugeGrade, {
      k: 5,
      ndcgAtK: 0.9,
    });
    expect(kMismatchNot.pass).toBe(true);

    const nanK = gateRagMatchers.toMeetRetrievalMetrics.call({ isNot: true }, hugeGrade, {
      k: Number.NaN,
      ndcgAtK: 0.9,
    });
    expect(nanK.pass).toBe(true);
  });
});
