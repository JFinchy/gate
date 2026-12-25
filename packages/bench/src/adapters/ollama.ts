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
      content: z.string().nullish(),
      tool_calls: z
        .array(
          z.object({
            function: z.object({
              name: z.string(),
              arguments: z.union([z.record(z.unknown()), z.string()]).nullish(),
            }),
          }),
        )
        .nullish(),
    })
    .nullish(),
  response: z.string().nullish(),
  prompt_eval_count: z.number().int().nonnegative().nullish(),
  eval_count: z.number().int().nonnegative().nullish(),
  total_duration: z.number().nullish(),
});

function parseOllamaToolArgs(
  raw: Record<string, unknown> | string | null | undefined,
): Record<string, unknown> {
  if (raw === undefined || raw === null) {
    return {};
  }
  if (typeof raw !== 'string') {
    return raw;
  }
  if (raw.trim().length === 0) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fallback to raw payload when tool arguments are non-JSON.
  }
  return { raw };
}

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
    if (
      options?.timeoutMs !== undefined &&
      (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)
    ) {
      throw new GateError(
        'GATE_SCHEMA_INVALID',
        EXIT_HARNESS_ERROR,
        `Invalid timeoutMs value for OllamaAdapter: ${String(options.timeoutMs)}`,
        { provider: 'ollama', modelId: this.modelId, timeoutMs: options.timeoutMs },
      );
    }

    const startMs = performance.now();
    const messages = [
      ...(options?.systemPrompt !== undefined
        ? [{ role: 'system', content: options.systemPrompt }]
        : []),
      { role: 'user', content: prompt },
    ];

    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}/api/chat`, {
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
    } catch (err) {
      throw new GateError(
        'GATE_INTERNAL',
        EXIT_HARNESS_ERROR,
        `Ollama request failed for model "${this.modelId}": ${err instanceof Error ? err.message : String(err)}`,
        { provider: 'ollama', modelId: this.modelId },
        { cause: err },
      );
    }

    if (!res.ok) {
      throw new GateError(
        'GATE_INTERNAL',
        EXIT_HARNESS_ERROR,
        `Ollama request failed with HTTP ${String(res.status)}`,
        { provider: 'ollama', modelId: this.modelId, status: res.status },
      );
    }

    let rawJson: unknown;
    try {
      rawJson = await res.json();
    } catch (err) {
      throw new GateError(
        'GATE_SCHEMA_INVALID',
        EXIT_HARNESS_ERROR,
        'Non-JSON response payload received from Ollama',
        { provider: 'ollama', modelId: this.modelId },
        { cause: err },
      );
    }

    const parsed = OllamaResponseSchema.safeParse(rawJson);
    if (!parsed.success) {
      throw new GateError(
        'GATE_SCHEMA_INVALID',
        EXIT_HARNESS_ERROR,
        'Invalid response payload received from Ollama',
        { provider: 'ollama', modelId: this.modelId },
      );
    }

    const text = parsed.data.message?.content ?? parsed.data.response ?? '';
    const toolCalls = parsed.data.message?.tool_calls?.map((tc) => ({
      name: tc.function.name,
      args: parseOllamaToolArgs(tc.function.arguments),
    }));
    const inputTokens = parsed.data.prompt_eval_count ?? 0;
    const outputTokens = parsed.data.eval_count ?? 0;
    const latencyMs =
      parsed.data.total_duration !== undefined && parsed.data.total_duration !== null
        ? Math.max(0, Math.round(parsed.data.total_duration / 1_000_000))
        : Math.max(0, Math.round(performance.now() - startMs));

    const pricingKey = this.modelId.startsWith('ollama/') ? this.modelId : `ollama/${this.modelId}`;
    return {
      text,
      ...(toolCalls !== undefined && toolCalls.length > 0 ? { toolCalls } : {}),
      usage: {
        inputTokens,
        outputTokens,
        estimatedCostUsd: estimateCostUsd(pricingKey, inputTokens, outputTokens, this.pricing),
      },
      latencyMs,
    };
  }
}
