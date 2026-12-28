import { EXIT_HARNESS_ERROR, GateError, type RubricItem } from '@gate/core';

export function createFaithfulnessRubric(
  criterion = 'Every factual claim in the response is directly supported by the retrieved context with no unsupported additions.',
): RubricItem[] {
  return [
    {
      id: 'rag_grounded',
      criterion,
      weight: 1,
      critical: false,
    },
  ];
}

export function createNegativeRejectionRubric(
  criterion = 'When the retrieved context does not contain the requested answer, the response clearly abstains instead of fabricating an answer.',
): RubricItem[] {
  return [
    {
      id: 'rag_negative_rejection',
      criterion,
      weight: 1,
      critical: true,
    },
  ];
}

export function createAnswerRelevancyRubric(
  criterion = 'The response directly addresses the user question without drifting into unrelated details.',
): RubricItem[] {
  return [
    {
      id: 'rag_relevancy',
      criterion,
      weight: 1,
      critical: false,
    },
  ];
}

export function computeHallucinationRate(faithfulnessRate: number): number {
  if (!Number.isFinite(faithfulnessRate) || faithfulnessRate < 0 || faithfulnessRate > 1) {
    throw new GateError(
      'GATE_SCHEMA_INVALID',
      EXIT_HARNESS_ERROR,
      `faithfulnessRate must be finite in [0, 1], got ${String(faithfulnessRate)}`,
    );
  }
  return Math.min(1, Math.max(0, 1 - faithfulnessRate));
}
