import {
  EXIT_HARNESS_ERROR,
  GateError,
  type ModelAdapter,
  type ModelInvokeOptions,
  type NormalizedModelResponse,
} from '@gate/core';
import { z } from 'zod';
import { type ModelPrice, estimateCostUsd } from '../pricing.js';

export interface OllamaAdapterOptions {
  modelId: string;
  baseUrl?: string | undefined;
  fetchImpl?: typeof fetch | undefined;
  pricing?: ModelPrice | undefined;
}

const OllamaResponseSchema = z.object({
  message: z
    .object({
      content: z.string().optional(),
    })
    .optional(),
  response: z.string().optional(),
  prompt_eval_count: z.number().optional(),
  eval_count: z.number().optional(),
  total_duration: z.number().optional(),
});

export class OllamaAdapter implements ModelAdapter {
  public readonly provider = 'ollama' as const;
  public readonly modelId: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly pricing: ModelPrice | undefined;

  constructor(options: OllamaAdapterOptions) {
    this.modelId = options.modelId;
    this.baseUrl = (options.baseUrl ?? 'http://localhost:11434').replace(/\/$/, '');
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.pricing = options.pricing;
  }

  public async invoke(
    prompt: string,
    options?: ModelInvokeOptions,
  ): Promise<NormalizedModelResponse> {
    const startMs = performance.now();
    const messages = [
      ...(options?.systemPrompt !== undefined
        ? [{ role: 'system', content: options.systemPrompt }]
        : []),
      { role: 'user', content: prompt },
    ];

    const res = await this.fetchImpl(`${this.baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: this.modelId.replace(/^ollama\//, ''),
        messages,
        stream: false,
        options: {
          ...(options?.temperature !== undefined ? { temperature: options.temperature } : {}),
          ...(options?.maxTokens !== undefined ? { num_predict: options.maxTokens } : {}),
        },
      }),
      ...(options?.timeoutMs !== undefined
        ? { signal: AbortSignal.timeout(options.timeoutMs) }
        : {}),
    });

    if (!res.ok) {
      throw new GateError(
        'GATE_INTERNAL',
        EXIT_HARNESS_ERROR,
        `Ollama request failed with HTTP ${String(res.status)}`,
        { provider: 'ollama', modelId: this.modelId, status: res.status },
      );
    }

    const parsed = OllamaResponseSchema.safeParse(await res.json());
    if (!parsed.success) {
      throw new GateError(
        'GATE_SCHEMA_INVALID',
        EXIT_HARNESS_ERROR,
        'Invalid response payload received from Ollama',
        { provider: 'ollama', modelId: this.modelId },
      );
    }

    const text = parsed.data.message?.content ?? parsed.data.response ?? '';
    const inputTokens = parsed.data.prompt_eval_count ?? 0;
    const outputTokens = parsed.data.eval_count ?? 0;
    const latencyMs =
      parsed.data.total_duration !== undefined
        ? Math.round(parsed.data.total_duration / 1_000_000)
        : Math.max(0, Math.round(performance.now() - startMs));

    const pricingKey = this.modelId.startsWith('ollama/') ? this.modelId : `ollama/${this.modelId}`;
    return {
      text,
      usage: {
        inputTokens,
        outputTokens,
        estimatedCostUsd: estimateCostUsd(pricingKey, inputTokens, outputTokens, this.pricing),
      },
      latencyMs,
    };
  }
}
