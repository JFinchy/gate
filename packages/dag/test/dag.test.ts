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
});
