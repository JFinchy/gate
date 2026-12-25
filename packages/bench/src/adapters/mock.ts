import type {
  ModelAdapter,
  ModelInvokeOptions,
  ModelProvider,
  NormalizedModelResponse,
} from '@gate/core';
import { type ModelPrice, estimateCostUsd } from '../pricing.js';

export type MockModelResponseSpec = Partial<NormalizedModelResponse> | string;

export interface MockModelAdapterOptions {
  modelId: string;
  provider?: ModelProvider | undefined;
  handler?:
    | ((
        prompt: string,
        options?: ModelInvokeOptions,
      ) => Promise<MockModelResponseSpec> | MockModelResponseSpec)
    | undefined;
  responses?: Record<string, MockModelResponseSpec> | undefined;
  defaultResponse?: MockModelResponseSpec | undefined;
  pricing?: ModelPrice | undefined;
}

function approximateTokens(text: string): number {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return 0;
  }
  return Math.max(1, Math.ceil(trimmed.length / 4));
}

export class MockModelAdapter implements ModelAdapter {
  public readonly provider: ModelProvider;
  public readonly modelId: string;
  private readonly options: MockModelAdapterOptions;

  constructor(options: MockModelAdapterOptions) {
    this.options = options;
    this.provider = options.provider ?? 'mock';
    this.modelId = options.modelId;
  }

  public async invoke(
    prompt: string,
    invokeOptions?: ModelInvokeOptions,
  ): Promise<NormalizedModelResponse> {
    let spec: MockModelResponseSpec | undefined;

    if (this.options.handler !== undefined) {
      spec = await this.options.handler(prompt, invokeOptions);
    } else if (this.options.responses !== undefined) {
      if (Object.hasOwn(this.options.responses, prompt)) {
        spec = this.options.responses[prompt];
      } else {
        for (const [needle, candidate] of Object.entries(this.options.responses)) {
          if (prompt.includes(needle)) {
            spec = candidate;
            break;
          }
        }
      }
    }

    if (spec === undefined) {
      spec = this.options.defaultResponse ?? { text: `Mock response for ${this.modelId}` };
    }

    const partial: Partial<NormalizedModelResponse> =
      typeof spec === 'string' ? { text: spec } : spec;
    const text = partial.text ?? '';
    const inputTokens = partial.usage?.inputTokens ?? approximateTokens(prompt);
    const outputTokens = partial.usage?.outputTokens ?? approximateTokens(text);
    const estimatedCostUsd =
      partial.usage?.estimatedCostUsd ??
      estimateCostUsd(this.modelId, inputTokens, outputTokens, this.options.pricing);

    return {
      text,
      ...(partial.toolCalls !== undefined ? { toolCalls: partial.toolCalls } : {}),
      usage: {
        inputTokens,
        outputTokens,
        estimatedCostUsd,
      },
      latencyMs: partial.latencyMs ?? 12,
    };
  }
}
