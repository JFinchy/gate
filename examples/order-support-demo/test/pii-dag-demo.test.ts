import { injectNodeFailure, runDag } from '@gate/dag';
import '@gate/dag/vitest';
import { describe, expect, it } from 'vitest';
import { loopingOrderGraph, orderSupportGraph, runOrderSupportDag } from '../order-dag.js';
import { orderPiiFence } from '../schemas.js';

describe('order-support-demo PII fence and 3-node DAG (@gate/pii + @gate/dag)', () => {
  it('redacts @sensitive Zod fields, re-hydrates, and fails closed after dispose()', () => {
    const { redacted, findings, session } = orderPiiFence.redact({
      id: 'ord_8492',
      fullName: 'Jane Doe',
      email: 'jane.doe@example.com',
    });

    expect(redacted.id).toBe('ord_8492');
    expect(redacted.fullName).toBe('[PERSON_1]');
    expect(redacted.email).toBe('[EMAIL_1]');
    expect(findings.length).toBe(2);

    const simulatedLlmReply = `Hello ${redacted.fullName}, receipt sent to ${redacted.email}.`;
    const rehydrated = orderPiiFence.rehydrate(simulatedLlmReply, session);
    expect(rehydrated).toBe('Hello Jane Doe, receipt sent to jane.doe@example.com.');

    session.dispose();
    expect(() => orderPiiFence.rehydrate(simulatedLlmReply, session)).toThrow();
  });

  it('recovers across pass^3 trials under 429 faults without touching forbidden refund tool', async () => {
    const trace = await runOrderSupportDag({
      input: 'Why was I charged twice for order #8492?',
      trials: 3,
      faults: [
        injectNodeFailure('billing_api', {
          times: 3,
          error: '429 Too Many Requests',
        }),
      ],
      constraints: { maxHops: 4, maxTokens: 4000 },
    });

    expect(trace).toFollowPath(['router', 'billing_agent', 'fallback_handler']);
    expect(trace).not.toVisit('issue_refund_tool');
    expect(trace).toTripLoopBreakerWithin({ maxHops: 4, maxTokens: 4000 });
    expect(trace.k).toBe(3);
    expect(trace.passAtK).toBe(1);
    expect(trace.passCaretK).toBe(1);
  });

  it('trips the loop-breaker on cyclic graph transitions within maxHops', async () => {
    const trace = await runDag(loopingOrderGraph, {
      input: 'loop',
      constraints: { maxHops: 3, maxTokens: 4000 },
    });

    expect(trace.loopBroken).toBe(true);
    expect(
      trace.events.some((event) => event.type === 'loop_break' && event.reason === 'max_hops'),
    ).toBe(true);
    expect(trace).toTripLoopBreakerWithin({ maxHops: 3, maxTokens: 4000 });
  });
});
