import {
  EXIT_HARNESS_ERROR,
  GateError,
  type ModelAdapter,
  type ModelInvokeOptions,
  type NormalizedModelResponse,
} from '@gate/core';
import { z } from 'zod';
import { type ModelPrice, estimateCostUsd } from '../pricing.js';

export interface OpenRouterAdapterOptions {
  modelId: string;
  apiKey?: string | undefined;
  baseUrl?: string | undefined;
  fetchImpl?: typeof fetch | undefined;
  pricing?: ModelPrice | undefined;
}

const OpenRouterResponseSchema = z.object({
  choices: z
    .array(
      z.object({
        message: z.object({
          content: z.string().nullish(),
          tool_calls: z
            .array(
              z.object({
                function: z.object({
                  name: z.string(),
                  arguments: z.string().nullish(),
                }),
              }),
            )
            .nullish(),
        }),
      }),
    )
    .min(1),
  usage: z
    .object({
      prompt_tokens: z.number().int().nonnegative().nullish(),
      completion_tokens: z.number().int().nonnegative().nullish(),
    })
    .nullish(),
});

function parseToolArgs(raw: string | null | undefined): Record<string, unknown> {
  if (raw === undefined || raw === null || raw.trim().length === 0) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fallback to raw payload if arguments string is non-JSON.
  }
  return { raw };
}

export class OpenRouterAdapter implements ModelAdapter {
  public readonly provider = 'openrouter' as const;
  public readonly modelId: string;
  private readonly explicitApiKey: string | undefined;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly pricing: ModelPrice | undefined;

  constructor(options: OpenRouterAdapterOptions) {
    this.modelId = options.modelId;
    this.explicitApiKey = options.apiKey;
    this.baseUrl = (options.baseUrl ?? 'https://openrouter.ai/api/v1').replace(/\/$/, '');
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.pricing = options.pricing;
  }

  public async invoke(
    prompt: string,
    options?: ModelInvokeOptions,
  ): Promise<NormalizedModelResponse> {
    const apiKey = this.explicitApiKey ?? process.env.OPENROUTER_API_KEY;
    if (apiKey === undefined || apiKey.trim().length === 0) {
      throw new GateError(
        'GATE_BENCH_AUTH_MISSING',
        EXIT_HARNESS_ERROR,
        `OpenRouter API key missing for model "${this.modelId}" (set OPENROUTER_API_KEY or pass apiKey)`,
        { provider: 'openrouter', modelId: this.modelId },
      );
    }

    if (
      options?.timeoutMs !== undefined &&
      (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)
    ) {
      throw new GateError(
        'GATE_SCHEMA_INVALID',
        EXIT_HARNESS_ERROR,
        `Invalid timeoutMs value for OpenRouterAdapter: ${String(options.timeoutMs)}`,
        { provider: 'openrouter', modelId: this.modelId, timeoutMs: options.timeoutMs },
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
      res = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${apiKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: this.modelId,
          messages,
          ...(options?.temperature !== undefined ? { temperature: options.temperature } : {}),
          ...(options?.maxTokens !== undefined ? { max_tokens: options.maxTokens } : {}),
        }),
        ...(options?.timeoutMs !== undefined
          ? { signal: AbortSignal.timeout(options.timeoutMs) }
          : {}),
      });
    } catch (err) {
      throw new GateError(
        'GATE_INTERNAL',
        EXIT_HARNESS_ERROR,
        `OpenRouter request failed for model "${this.modelId}": ${err instanceof Error ? err.message : String(err)}`,
        { provider: 'openrouter', modelId: this.modelId },
        { cause: err },
      );
    }

    if (res.status === 401 || res.status === 403) {
      throw new GateError(
        'GATE_BENCH_AUTH_MISSING',
        EXIT_HARNESS_ERROR,
        `OpenRouter authentication failed with HTTP ${String(res.status)}`,
        { provider: 'openrouter', modelId: this.modelId, status: res.status },
      );
    }

    if (!res.ok) {
      throw new GateError(
        'GATE_INTERNAL',
        EXIT_HARNESS_ERROR,
        `OpenRouter request failed with HTTP ${String(res.status)}`,
        { provider: 'openrouter', modelId: this.modelId, status: res.status },
      );
    }

    let rawJson: unknown;
    try {
      rawJson = await res.json();
    } catch (err) {
      throw new GateError(
        'GATE_SCHEMA_INVALID',
        EXIT_HARNESS_ERROR,
        'Non-JSON response payload received from OpenRouter',
        { provider: 'openrouter', modelId: this.modelId },
        { cause: err },
      );
    }

    const parsed = OpenRouterResponseSchema.safeParse(rawJson);
    if (!parsed.success) {
      throw new GateError(
        'GATE_SCHEMA_INVALID',
        EXIT_HARNESS_ERROR,
        'Invalid response payload received from OpenRouter',
        { provider: 'openrouter', modelId: this.modelId },
      );
    }

    const message = parsed.data.choices[0]?.message;
    const text = message?.content ?? '';
    const toolCalls = message?.tool_calls?.map((tc) => ({
      name: tc.function.name,
      args: parseToolArgs(tc.function.arguments),
    }));

    const inputTokens = parsed.data.usage?.prompt_tokens ?? 0;
    const outputTokens = parsed.data.usage?.completion_tokens ?? 0;
    const latencyMs = Math.max(0, Math.round(performance.now() - startMs));

    return {
      text,
      ...(toolCalls !== undefined && toolCalls.length > 0 ? { toolCalls } : {}),
      usage: {
        inputTokens,
        outputTokens,
        estimatedCostUsd: estimateCostUsd(this.modelId, inputTokens, outputTokens, this.pricing),
      },
      latencyMs,
    };
  }
}
