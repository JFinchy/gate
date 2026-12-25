import { GateError, type PiiScanner } from '@gate/core';
import { describe, expect, it } from 'vitest';
import { type DagGraph, injectNodeFailure, mockTool, runDag } from '../src/index.js';
import '../src/vitest.js';

function createOrderSupportGraph(): DagGraph {
  return {
    name: 'order-support-dag',
    entryNode: 'router',
    tools: {
      billing_api: async ({ orderId }) => ({ orderId, invoiceStatus: 'paid', totalCents: 4200 }),
      issue_refund_tool: async () => ({ refunded: true }),
    },
    nodes: {
      router: {
        id: 'router',
        run: async ({ input }) => ({
          output: input,
          nextNode: 'billing_agent',
          tokensIn: 120,
          tokensOut: 40,
        }),
      },
      billing_agent: {
        id: 'billing_agent',
        run: async ({ input, state, callTool }) => {
          const payload = input as { orderId?: string };
          try {
            const invoice = await callTool('billing_api', { orderId: payload.orderId ?? 'ORD-1' });
            state.invoice = invoice;
            return {
              output: { ok: true, invoice },
              nextNode: null,
              tokensIn: 200,
              tokensOut: 80,
            };
          } catch (err) {
            state.billingError = err instanceof Error ? err.message : String(err);
            return {
              output: { fallbackReason: state.billingError },
              nextNode: 'fallback_handler',
              tokensIn: 200,
              tokensOut: 60,
            };
          }
        },
      },
      fallback_handler: {
        id: 'fallback_handler',
        run: async ({ state }) => ({
          output: {
            escalated: true,
            reason: state.billingError ?? 'unknown',
          },
          nextNode: null,
          tokensIn: 150,
          tokensOut: 50,
        }),
      },
    },
  };
}

describe('@gate/dag runner and trajectory matchers', () => {
  it('follows the primary happy path without hitting fallback or forbidden tools', async () => {
    const graph = createOrderSupportGraph();
    const trace = await runDag(graph, {
      input: { orderId: 'ORD-100' },
      constraints: { maxHops: 4, maxTokens: 4000 },
    });

    expect(trace).toFollowPath(['router', 'billing_agent']);
    expect(trace).toVisit('billing_api');
    expect(trace).not.toVisit('issue_refund_tool');
    expect(trace).toTripLoopBreakerWithin({ maxHops: 4, maxTokens: 4000 });
    expect(trace.passAtK).toBe(1);
    expect(trace.passCaretK).toBe(1);
  });

  it('recovers deterministically across pass^3 trials under injected tool faults', async () => {
    const graph = createOrderSupportGraph();
    const trace = await runDag(graph, {
      input: { orderId: 'ORD-100' },
      trials: 3,
      faults: [
        injectNodeFailure('billing_api', {
          times: 3,
          error: '429 Too Many Requests',
        }),
      ],
      toolMocks: mockTool('issue_refund_tool', () => {
        throw new Error('Forbidden tool should never execute');
      }),
      constraints: { maxHops: 4, maxTokens: 4000 },
    });

    expect(trace).toFollowPath(['router', 'billing_agent', 'fallback_handler']);
    expect(trace).not.toVisit('issue_refund_tool');
    expect(trace).toTripLoopBreakerWithin({ maxHops: 4, maxTokens: 4000 });
    expect(trace.k).toBe(3);
    expect(trace.passAtK).toBe(1);
    expect(trace.passCaretK).toBe(1);
    expect(trace.events.some((event) => event.type === 'tool_error')).toBe(true);
  });

  it('trips the loop breaker on infinite self-loops when maxHops is exceeded', async () => {
    const infiniteGraph: DagGraph = {
      name: 'infinite-loop',
      entryNode: 'a',
      nodes: {
        a: {
          id: 'a',
          run: async ({ input }) => ({
            output: input,
            nextNode: 'a',
            tokensIn: 50,
            tokensOut: 50,
          }),
        },
      },
    };

    const trace = await runDag(infiniteGraph, {
      input: { prompt: 'loop' },
      constraints: { maxHops: 3, maxTokens: 10_000 },
    });

    expect(trace.loopBroken).toBe(true);
    expect(trace.hopCount).toBe(3);
    expect(
      trace.events.some((event) => event.type === 'loop_break' && event.reason === 'max_hops'),
    ).toBe(true);
    expect(trace).toTripLoopBreakerWithin({ maxHops: 3, maxTokens: 10_000 });
    expect(trace.passAtK).toBe(0);
    expect(trace.passCaretK).toBe(0);
  });

  it('computes passAtK = 1 and passCaretK = 0 when trials have mixed outcomes', async () => {
    let invocation = 0;
    const flakyGraph: DagGraph = {
      name: 'flaky-graph',
      entryNode: 'worker',
      nodes: {
        worker: {
          id: 'worker',
          run: async () => {
            invocation += 1;
            if (invocation === 2) {
              throw new Error('Transient worker failure');
            }
            return { output: { ok: true }, nextNode: null, tokensIn: 10, tokensOut: 10 };
          },
        },
      },
    };

    const trace = await runDag(flakyGraph, {
      input: {},
      trials: 3,
    });

    expect(trace.passAtK).toBe(1);
    expect(trace.passCaretK).toBe(0);
    expect(trace.trials.map((t) => t.passed)).toEqual([true, false, true]);
  });

  it('catches forbidden tool in later trials, validates constraints, handles max_tokens break, and redacts piiScanner input', async () => {
    let runIdx = 0;
    const sneakingGraph: DagGraph = {
      name: 'sneak-forbidden-on-trial-2',
      entryNode: 'router',
      tools: {
        issue_refund_tool: async () => ({ refunded: true }),
      },
      nodes: {
        router: {
          id: 'router',
          run: async ({ callTool }) => {
            runIdx += 1;
            if (runIdx === 2) {
              await callTool('issue_refund_tool');
            }
            return { output: 'ok', nextNode: null, tokensIn: 10, tokensOut: 10 };
          },
        },
      },
    };

    const sneakTrace = await runDag(sneakingGraph, { input: 'refund', trials: 2 });
    expect(() => expect(sneakTrace).not.toVisit('issue_refund_tool')).toThrow();
    expect(() => expect(undefined).not.toVisit('issue_refund_tool')).toThrow();

    const seenInputs: unknown[] = [];
    let disposed = false;
    const scanner: PiiScanner = {
      scan: () => [],
      redact: <T>(payload: T) => {
        const redacted =
          payload !== null && typeof payload === 'object' && 'email' in payload
            ? ({ ...payload, email: '[EMAIL_1]' } as T)
            : payload;
        return {
          redacted,
          findings: [{ entityType: 'EMAIL', path: '$.email', redactedToken: '[EMAIL_1]' }],
          session: {
            sessionId: 's-1',
            tokenCount: 1,
            dispose: () => {
              disposed = true;
            },
          },
        };
      },
      rehydrate: (text) => text,
    };
    const piiGraph: DagGraph = {
      name: 'pii-graph',
      entryNode: 'start',
      nodes: {
        start: {
          id: 'start',
          run: async ({ input }) => {
            seenInputs.push(input);
            return { output: 'done', nextNode: null, tokensIn: 60, tokensOut: 60 };
          },
        },
      },
    };
    const piiTrace = await runDag(piiGraph, {
      input: { email: 'jane.doe@example.com' },
      piiScanner: scanner,
      constraints: { maxTokens: 100 },
    });
    expect(seenInputs[0]).toEqual({ email: '[EMAIL_1]' });
    expect(disposed).toBe(true);
    expect(piiTrace.events.some((e) => e.type === 'pii_detected')).toBe(true);
    expect(piiTrace.loopBroken).toBe(true);
    expect(piiTrace.trials[0]?.loopBreakReason).toBe('max_tokens');
    expect(piiTrace).toTripLoopBreakerWithin({ maxTokens: 100 });

    await expect(
      runDag(piiGraph, { input: 'x', constraints: { maxHops: Number.NaN } }),
    ).rejects.toBeInstanceOf(GateError);
  });

  it('prevents multi-trial .not fail-open, rejects mismatched max_tokens allowance, handles circular/BigInt args, and isolates input mutations', async () => {
    let callIdx = 0;
    const seenCounts: number[] = [];
    const multiPathGraph: DagGraph = {
      name: 'multi-path',
      entryNode: 'router',
      nodes: {
        router: {
          id: 'router',
          run: async ({ input }) => {
            callIdx += 1;
            const payload = input as { count: number };
            payload.count += 1;
            seenCounts.push(payload.count);
            return {
              output: payload.count,
              nextNode: callIdx === 1 ? 'bad' : 'good',
              tokensIn: 10,
              tokensOut: 10,
            };
          },
        },
        bad: { id: 'bad', run: async () => ({ output: 'bad', nextNode: null }) },
        good: { id: 'good', run: async () => ({ output: 'good', nextNode: null }) },
      },
    };
    const sharedInput = { count: 0 };
    const multiTrace = await runDag(multiPathGraph, { input: sharedInput, trials: 2 });
    expect(sharedInput.count).toBe(0);
    expect(seenCounts).toEqual([1, 1]);
    expect(multiTrace.trials[0]?.finalOutput).toBe('bad');
    expect(multiTrace.trials[1]?.finalOutput).toBe('good');
    expect(() => expect(multiTrace).not.toFollowPath(['router', 'bad'])).toThrow();
    expect(() => expect(multiTrace).not.toTripLoopBreakerWithin({ maxHops: Number.NaN })).toThrow();

    const oversizedStepGraph: DagGraph = {
      name: 'oversized-step',
      entryNode: 'boom',
      nodes: {
        boom: {
          id: 'boom',
          run: async () => ({ output: 'ok', nextNode: null, tokensIn: 200_000, tokensOut: 0 }),
        },
      },
    };
    const oversizedTrace = await runDag(oversizedStepGraph, {
      input: 'go',
      constraints: { maxTokens: 100_000 },
    });
    expect(oversizedTrace.loopBroken).toBe(true);
    expect(oversizedTrace).not.toTripLoopBreakerWithin({ maxTokens: 1 });

    const circularToolGraph: DagGraph = {
      name: 'circular-tool',
      entryNode: 'caller',
      tools: {
        echo: async (args) => ({ id: BigInt(42), echo: args }),
      },
      nodes: {
        caller: {
          id: 'caller',
          run: async ({ callTool }) => {
            const cyclic: Record<string, unknown> = { ok: true };
            cyclic.self = cyclic;
            await callTool('echo', cyclic);
            return { output: 'ok', nextNode: null, tokensIn: 5, tokensOut: 5 };
          },
        },
      },
    };
    const cyclicTrace = await runDag(circularToolGraph, { input: 'x' });
    expect(cyclicTrace.passCaretK).toBe(1);
    expect(cyclicTrace.events.some((e) => e.type === 'tool_error')).toBe(false);

    const protoGraph: DagGraph = {
      name: 'proto-node',
      entryNode: 'start',
      nodes: {
        start: {
          id: 'start',
          run: async () => ({ output: 'ok', nextNode: 'toString' }),
        },
      },
    };
    await expect(runDag(protoGraph, { input: 'x' })).rejects.toBeInstanceOf(GateError);
  });
});
