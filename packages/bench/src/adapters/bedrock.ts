import {
  BedrockRuntimeClient,
  ConverseCommand,
  type ConverseCommandInput,
  type ConverseCommandOutput,
} from '@aws-sdk/client-bedrock-runtime';
import {
  EXIT_HARNESS_ERROR,
  GateError,
  type ModelAdapter,
  type ModelInvokeOptions,
  type NormalizedModelResponse,
} from '@gate/core';
import { type ModelPrice, estimateCostUsd } from '../pricing.js';

export interface BedrockClientLike {
  send: (
    command: ConverseCommand,
    options?: { abortSignal: AbortSignal },
  ) => Promise<ConverseCommandOutput>;
}

export interface BedrockConverseAdapterOptions {
  modelId: string;
  region?: string | undefined;
  client?: BedrockClientLike | undefined;
  pricing?: ModelPrice | undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isMissingCredentialsError(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  const name = err.name;
  if (
    name === 'CredentialsProviderError' ||
    name === 'AccessDeniedException' ||
    name === 'UnrecognizedClientException' ||
    name === 'ExpiredTokenException'
  ) {
    return true;
  }
  return /could not load credentials|missing credentials|invalid security token|unable to locate credentials/i.test(
    err.message,
  );
}

export class BedrockConverseAdapter implements ModelAdapter {
  public readonly provider = 'bedrock' as const;
  public readonly modelId: string;
  private readonly region: string;
  private client: BedrockClientLike | undefined;
  private readonly pricing: ModelPrice | undefined;

  constructor(options: BedrockConverseAdapterOptions) {
    this.modelId = options.modelId;
    this.region = options.region ?? process.env.AWS_REGION ?? 'us-east-1';
    this.client = options.client;
    this.pricing = options.pricing;
  }

  private getClient(): BedrockClientLike {
    if (this.client === undefined) {
      this.client = new BedrockRuntimeClient({ region: this.region });
    }
    return this.client;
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
        `Invalid timeoutMs value for BedrockConverseAdapter: ${String(options.timeoutMs)}`,
        { provider: 'bedrock', modelId: this.modelId, timeoutMs: options.timeoutMs },
      );
    }

    const commandInput: ConverseCommandInput = {
      modelId: this.modelId,
      messages: [
        {
          role: 'user',
          content: [{ text: prompt }],
        },
      ],
      ...(options?.systemPrompt !== undefined ? { system: [{ text: options.systemPrompt }] } : {}),
      ...(options?.temperature !== undefined || options?.maxTokens !== undefined
        ? {
            inferenceConfig: {
              ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
              ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
            },
          }
        : {}),
    };

    const startMs = performance.now();
    let response: ConverseCommandOutput;
    try {
      const sendOptions =
        options?.timeoutMs !== undefined
          ? { abortSignal: AbortSignal.timeout(options.timeoutMs) }
          : undefined;
      response = await this.getClient().send(new ConverseCommand(commandInput), sendOptions);
    } catch (err) {
      if (isMissingCredentialsError(err)) {
        throw new GateError(
          'GATE_BENCH_AUTH_MISSING',
          EXIT_HARNESS_ERROR,
          `AWS Bedrock credentials missing or invalid for model "${this.modelId}": ${(err as Error).message}`,
          { provider: 'bedrock', modelId: this.modelId, region: this.region },
          { cause: err },
        );
      }
      if (err instanceof GateError) {
        throw err;
      }
      throw new GateError(
        'GATE_INTERNAL',
        EXIT_HARNESS_ERROR,
        `AWS Bedrock invocation failed for model "${this.modelId}": ${err instanceof Error ? err.message : String(err)}`,
        { provider: 'bedrock', modelId: this.modelId },
        { cause: err },
      );
    }

    const blocks = response.output?.message?.content ?? [];
    const textParts: string[] = [];
    const toolCalls: Array<{ name: string; args: Record<string, unknown> }> = [];

    for (const block of blocks) {
      if (typeof block.text === 'string') {
        textParts.push(block.text);
      }
      if (block.toolUse !== undefined) {
        toolCalls.push({
          name: block.toolUse.name ?? 'unknown_tool',
          args: isPlainRecord(block.toolUse.input) ? block.toolUse.input : {},
        });
      }
    }

    const inputTokens = response.usage?.inputTokens ?? 0;
    const outputTokens = response.usage?.outputTokens ?? 0;
    const rawLatency = response.metrics?.latencyMs;
    const latencyMs =
      typeof rawLatency === 'number' && Number.isFinite(rawLatency)
        ? Math.max(0, rawLatency)
        : Math.max(0, Math.round(performance.now() - startMs));

    return {
      text: textParts.join('\n'),
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
      usage: {
        inputTokens,
        outputTokens,
        estimatedCostUsd: estimateCostUsd(this.modelId, inputTokens, outputTokens, this.pricing),
      },
      latencyMs,
    };
  }
}
