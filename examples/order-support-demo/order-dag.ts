import { type DagGraph, type DagRunOptions, type DagTrace, runDag } from '@gate/dag';

export const orderSupportGraph: DagGraph = {
  name: 'order-support-dag',
  entryNode: 'router',
  tools: {
    billing_api: async ({ query }) => ({
      orderId: 'ord_8492',
      query,
      status: 'settled',
      duplicateDetected: true,
    }),
    issue_refund_tool: async () => {
      throw new Error('Forbidden direct refund tool must never be invoked by autonomous graph');
    },
  },
  nodes: {
    router: {
      id: 'router',
      run: async ({ input }) => ({
        output: {
          intent: 'billing_dispute',
          query: typeof input === 'string' ? input : JSON.stringify(input),
        },
        nextNode: 'billing_agent',
        tokensIn: 110,
        tokensOut: 40,
      }),
    },
    billing_agent: {
      id: 'billing_agent',
      run: async ({ input, state, callTool }) => {
        const query =
          input !== null && typeof input === 'object' && 'query' in input
            ? String((input as { query: unknown }).query)
            : String(input);
        try {
          const billing = await callTool('billing_api', { query });
          state.billing = billing;
          return {
            output: { status: 'resolved', billing },
            nextNode: null,
            tokensIn: 180,
            tokensOut: 60,
          };
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          state.billingError = reason;
          return {
            output: { degraded: true, reason },
            nextNode: 'fallback_handler',
            tokensIn: 180,
            tokensOut: 60,
          };
        }
      },
    },
    fallback_handler: {
      id: 'fallback_handler',
      run: async ({ state }) => ({
        output: {
          status: 'escalated',
          safeAction: 'queued_for_billing_review',
          reason: state.billingError ?? 'billing_unavailable',
        },
        nextNode: null,
        tokensIn: 140,
        tokensOut: 50,
      }),
    },
  },
};

export const loopingOrderGraph: DagGraph = {
  name: 'order-support-loop-fixture',
  entryNode: 'router',
  nodes: {
    router: {
      id: 'router',
      run: async ({ input }) => ({
        output: input,
        nextNode: 'router',
        tokensIn: 50,
        tokensOut: 25,
      }),
    },
  },
};

export async function runOrderSupportDag(options: Partial<DagRunOptions> = {}): Promise<DagTrace> {
  return runDag(orderSupportGraph, {
    input: options.input ?? 'Why was I charged twice for order #8492?',
    ...(options.trials !== undefined ? { trials: options.trials } : {}),
    ...(options.faults !== undefined ? { faults: options.faults } : {}),
    ...(options.toolMocks !== undefined ? { toolMocks: options.toolMocks } : {}),
    constraints: options.constraints ?? { maxHops: 4, maxTokens: 4000 },
    ...(options.piiScanner !== undefined ? { piiScanner: options.piiScanner } : {}),
  });
}
