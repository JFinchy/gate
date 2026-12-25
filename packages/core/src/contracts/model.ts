import { z } from 'zod';

export type ModelProvider = 'bedrock' | 'ollama' | 'openrouter' | 'mock';

export interface ModelInvokeOptions {
  systemPrompt?: string | undefined;
  temperature?: number | undefined;
  maxTokens?: number | undefined;
  timeoutMs?: number | undefined;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
}

export interface NormalizedModelResponse {
  text: string;
  toolCalls?: Array<{ name: string; args: Record<string, unknown> }> | undefined;
  usage: TokenUsage;
  latencyMs: number;
}

export interface ModelAdapter {
  readonly provider: ModelProvider;
  readonly modelId: string;
  invoke(prompt: string, options?: ModelInvokeOptions): Promise<NormalizedModelResponse>;
}

export const ModelProviderSchema = z.enum(['bedrock', 'ollama', 'openrouter', 'mock']);

export const TokenUsageSchema = z.object({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  estimatedCostUsd: z.number().finite().nonnegative(),
});

export const NormalizedModelResponseSchema = z.object({
  text: z.string(),
  toolCalls: z
    .array(
      z.object({
        name: z.string().min(1),
        args: z.record(z.unknown()),
      }),
    )
    .optional(),
  usage: TokenUsageSchema,
  latencyMs: z.number().finite().nonnegative(),
});
