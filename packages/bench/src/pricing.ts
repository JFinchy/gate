import { EXIT_HARNESS_ERROR, GateError } from '@gate/core';

export interface ModelPrice {
  inputPer1kUsd: number;
  outputPer1kUsd: number;
}

export const MODEL_PRICING_TABLE: Record<string, ModelPrice> = {
  'amazon.nova-lite-v1:0': { inputPer1kUsd: 0.00006, outputPer1kUsd: 0.00024 },
  'amazon.nova-pro-v1:0': { inputPer1kUsd: 0.0008, outputPer1kUsd: 0.0032 },
  'anthropic.claude-3-5-haiku-20241022-v1:0': { inputPer1kUsd: 0.0008, outputPer1kUsd: 0.004 },
  'anthropic.claude-3-5-sonnet-20241022-v2:0': { inputPer1kUsd: 0.003, outputPer1kUsd: 0.015 },
  'anthropic/claude-3.5-haiku': { inputPer1kUsd: 0.0008, outputPer1kUsd: 0.004 },
  'anthropic/claude-3.5-sonnet': { inputPer1kUsd: 0.003, outputPer1kUsd: 0.015 },
  'nova-lite': { inputPer1kUsd: 0.00006, outputPer1kUsd: 0.00024 },
  'claude-haiku': { inputPer1kUsd: 0.0008, outputPer1kUsd: 0.004 },
  'claude-sonnet': { inputPer1kUsd: 0.003, outputPer1kUsd: 0.015 },
};

const ZERO_PRICE: ModelPrice = { inputPer1kUsd: 0, outputPer1kUsd: 0 };
const DEFAULT_FALLBACK_PRICE: ModelPrice = { inputPer1kUsd: 0.001, outputPer1kUsd: 0.002 };

export function resolveModelPrice(modelId: string, override?: ModelPrice): ModelPrice {
  if (override !== undefined) {
    if (
      !Number.isFinite(override.inputPer1kUsd) ||
      override.inputPer1kUsd < 0 ||
      !Number.isFinite(override.outputPer1kUsd) ||
      override.outputPer1kUsd < 0
    ) {
      throw new GateError(
        'GATE_SCHEMA_INVALID',
        EXIT_HARNESS_ERROR,
        `Invalid price override for model "${modelId}": prices must be finite non-negative numbers`,
      );
    }
    return override;
  }
  if (Object.hasOwn(MODEL_PRICING_TABLE, modelId)) {
    const exact = MODEL_PRICING_TABLE[modelId];
    if (exact !== undefined) {
      return exact;
    }
  }
  if (modelId.startsWith('ollama/') || modelId.startsWith('mock/')) {
    return ZERO_PRICE;
  }
  return DEFAULT_FALLBACK_PRICE;
}

export function estimateCostUsd(
  modelId: string,
  inputTokens: number,
  outputTokens: number,
  override?: ModelPrice,
): number {
  if (!Number.isFinite(inputTokens) || !Number.isFinite(outputTokens)) {
    throw new GateError(
      'GATE_SCHEMA_INVALID',
      EXIT_HARNESS_ERROR,
      `Token counts must be finite numbers for model "${modelId}"`,
    );
  }
  const price = resolveModelPrice(modelId, override);
  const raw =
    (Math.max(0, inputTokens) / 1000) * price.inputPer1kUsd +
    (Math.max(0, outputTokens) / 1000) * price.outputPer1kUsd;
  return Number(raw.toFixed(8));
}
