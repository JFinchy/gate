import type { ConverseCommand, ConverseCommandOutput } from '@aws-sdk/client-bedrock-runtime';
import { EXIT_HARNESS_ERROR, GateError } from '@gate/core';
import { describe, expect, it } from 'vitest';
import {
  BedrockConverseAdapter,
  MockModelAdapter,
  OllamaAdapter,
  OpenRouterAdapter,
  estimateCostUsd,
} from '../src/index.js';

describe('@gate/bench model adapters', () => {
  it('invokes AWS Bedrock Converse with expected payload and calculates normalized cost', async () => {
    const sentCommands: ConverseCommand[] = [];
    const mockOutput = {
      output: {
        message: {
          role: 'assistant',
          content: [
            { text: 'Invoice status is PAID.' },
            {
              toolUse: {
                toolUseId: 'tu-1',
                name: 'get_order_invoice',
                input: { orderId: 'ORD-101' },
              },
            },
          ],
        },
      },
      stopReason: 'tool_use',
      usage: {
        inputTokens: 1000,
        outputTokens: 500,
        totalTokens: 1500,
      },
      metrics: {
        latencyMs: 185,
      },
      $metadata: { httpStatusCode: 200 },
    } as ConverseCommandOutput;

    const adapter = new BedrockConverseAdapter({
      modelId: 'anthropic.claude-3-5-haiku-20241022-v1:0',
      region: 'us-east-1',
      client: {
        send: async (cmd) => {
          sentCommands.push(cmd);
          return mockOutput;
        },
      },
    });

    const result = await adapter.invoke('Check invoice ORD-101', {
      systemPrompt: 'Be concise.',
      temperature: 0,
      maxTokens: 256,
    });

    expect(sentCommands).toHaveLength(1);
    const cmdInput = sentCommands[0]?.input;
    expect(cmdInput?.modelId).toBe('anthropic.claude-3-5-haiku-20241022-v1:0');
    expect(cmdInput?.messages).toEqual([
      { role: 'user', content: [{ text: 'Check invoice ORD-101' }] },
    ]);
    expect(cmdInput?.system).toEqual([{ text: 'Be concise.' }]);
    expect(cmdInput?.inferenceConfig).toEqual({ temperature: 0, maxTokens: 256 });

    expect(result.text).toBe('Invoice status is PAID.');
    expect(result.toolCalls).toEqual([{ name: 'get_order_invoice', args: { orderId: 'ORD-101' } }]);
    expect(result.usage.inputTokens).toBe(1000);
    expect(result.usage.outputTokens).toBe(500);
    expect(result.usage.estimatedCostUsd).toBeCloseTo(
      estimateCostUsd('anthropic.claude-3-5-haiku-20241022-v1:0', 1000, 500),
      8,
    );
    expect(result.latencyMs).toBe(185);
  });

  it('maps missing AWS Bedrock credentials to GateError exit code 2', async () => {
    const credsError = new Error('Could not load credentials from any providers');
    credsError.name = 'CredentialsProviderError';

    const adapter = new BedrockConverseAdapter({
      modelId: 'amazon.nova-lite-v1:0',
      client: {
        send: async () => {
          throw credsError;
        },
      },
    });

    await expect(adapter.invoke('hello')).rejects.toMatchObject({
      code: 'GATE_BENCH_AUTH_MISSING',
      exitCode: EXIT_HARNESS_ERROR,
    });
  });

  it('invokes OllamaAdapter via injected fetch with zero cost default', async () => {
    const fetchMock: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          message: { content: 'Ollama OK' },
          prompt_eval_count: 120,
          eval_count: 45,
          total_duration: 92_000_000,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );

    const adapter = new OllamaAdapter({
      modelId: 'llama3.2',
      fetchImpl: fetchMock,
    });

    const result = await adapter.invoke('ping');
    expect(result.text).toBe('Ollama OK');
    expect(result.usage).toEqual({ inputTokens: 120, outputTokens: 45, estimatedCostUsd: 0 });
    expect(result.latencyMs).toBe(92);
  });

  it('invokes OpenRouterAdapter via injected fetch and fails closed without API key', async () => {
    const previousKey = process.env.OPENROUTER_API_KEY;
    Reflect.deleteProperty(process.env, 'OPENROUTER_API_KEY');

    try {
      const missingKeyAdapter = new OpenRouterAdapter({ modelId: 'anthropic/claude-3.5-haiku' });
      await expect(missingKeyAdapter.invoke('ping')).rejects.toBeInstanceOf(GateError);
      await expect(missingKeyAdapter.invoke('ping')).rejects.toMatchObject({
        code: 'GATE_BENCH_AUTH_MISSING',
        exitCode: EXIT_HARNESS_ERROR,
      });

      const fetchMock: typeof fetch = async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: 'OpenRouter OK',
                  tool_calls: [{ function: { name: 'lookup', arguments: '{"id":"1"}' } }],
                },
              },
            ],
            usage: { prompt_tokens: 500, completion_tokens: 250 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );

      const okAdapter = new OpenRouterAdapter({
        modelId: 'anthropic/claude-3.5-haiku',
        apiKey: 'test-key-offline',
        fetchImpl: fetchMock,
      });
      const result = await okAdapter.invoke('ping');
      expect(result.text).toBe('OpenRouter OK');
      expect(result.toolCalls).toEqual([{ name: 'lookup', args: { id: '1' } }]);
      expect(result.usage.inputTokens).toBe(500);
      expect(result.usage.outputTokens).toBe(250);
      expect(result.usage.estimatedCostUsd).toBeCloseTo(
        estimateCostUsd('anthropic/claude-3.5-haiku', 500, 250),
        8,
      );
    } finally {
      if (previousKey !== undefined) {
        process.env.OPENROUTER_API_KEY = previousKey;
      }
    }
  });

  it('runs MockModelAdapter deterministically with zero network calls', async () => {
    const adapter = new MockModelAdapter({
      modelId: 'nova-lite',
      responses: {
        ORD: {
          text: 'Order found',
          usage: { inputTokens: 100, outputTokens: 20, estimatedCostUsd: 0.00001 },
          latencyMs: 25,
        },
      },
    });

    const result = await adapter.invoke('Lookup ORD-55');
    expect(adapter.provider).toBe('mock');
    expect(result.text).toBe('Order found');
    expect(result.latencyMs).toBe(25);
  });

  it('extracts Ollama tool_calls, maps network failures to GateError, and forwards Bedrock timeoutMs', async () => {
    const toolOllama = new OllamaAdapter({
      modelId: 'llama3.2',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            message: {
              content: '',
              tool_calls: [
                { function: { name: 'get_order_invoice', arguments: { orderId: 'ORD-55' } } },
              ],
            },
            prompt_eval_count: 80,
            eval_count: 20,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    });

    const ollamaToolsRes = await toolOllama.invoke('Check ORD-55');
    expect(ollamaToolsRes.toolCalls).toEqual([
      { name: 'get_order_invoice', args: { orderId: 'ORD-55' } },
    ]);

    const failingOllama = new OllamaAdapter({
      modelId: 'llama3.2',
      fetchImpl: async () => {
        throw new TypeError('connect ECONNREFUSED');
      },
    });
    await expect(failingOllama.invoke('ping')).rejects.toMatchObject({
      code: 'GATE_INTERNAL',
      exitCode: EXIT_HARNESS_ERROR,
    });

    let capturedAbortSignal: AbortSignal | undefined;
    const bedrockWithTimeout = new BedrockConverseAdapter({
      modelId: 'amazon.nova-lite-v1:0',
      client: {
        send: async (_cmd, opts) => {
          capturedAbortSignal = opts?.abortSignal;
          return {
            output: { message: { role: 'assistant', content: [{ text: 'ok' }] } },
            stopReason: 'end_turn',
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
            $metadata: { httpStatusCode: 200 },
          } as ConverseCommandOutput;
        },
      },
    });
    await bedrockWithTimeout.invoke('ping', { timeoutMs: 2500 });
    expect(capturedAbortSignal).toBeInstanceOf(AbortSignal);

    const negativeTokenOllama = new OllamaAdapter({
      modelId: 'llama3.2',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            message: { content: 'bad' },
            prompt_eval_count: -5,
            eval_count: 10,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    });
    await expect(negativeTokenOllama.invoke('ping')).rejects.toMatchObject({
      code: 'GATE_SCHEMA_INVALID',
      exitCode: EXIT_HARNESS_ERROR,
    });

    const negativeLatencyBedrock = new BedrockConverseAdapter({
      modelId: 'amazon.nova-lite-v1:0',
      client: {
        send: async () =>
          ({
            output: { message: { role: 'assistant', content: [{ text: 'ok' }] } },
            stopReason: 'end_turn',
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
            metrics: { latencyMs: -25 },
            $metadata: { httpStatusCode: 200 },
          }) as ConverseCommandOutput,
      },
    });
    const clampedRes = await negativeLatencyBedrock.invoke('ping');
    expect(clampedRes.latencyMs).toBe(0);
  });
});
