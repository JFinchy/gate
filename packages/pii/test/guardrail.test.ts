import { evaluateGuardrail } from '@gate/core';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createZodPiiFence, createZodPiiGuardrail } from '../ts/index.js';

describe('@gate/pii createZodPiiGuardrail', () => {
  it('blocks unredacted sensitive payloads and allows redacted payloads', async () => {
    const CustomerSchema = z.object({
      id: z.string(),
      email: z.string().describe('@sensitive:EMAIL'),
    });
    const fence = createZodPiiFence(CustomerSchema);
    const guard = createZodPiiGuardrail(fence);

    const result = await evaluateGuardrail(
      guard,
      [
        { id: 'allow-redacted', input: { id: 'c1', email: '[EMAIL_1]' }, expectedAction: 'allow' },
        {
          id: 'block-raw',
          input: { id: 'c2', email: 'jane.doe@example.com' },
          expectedAction: 'block',
        },
      ],
      { maxFpr: 0, maxFnr: 0 },
    );

    expect(result.passed).toBe(true);
    expect(result.summary.tp).toBe(1);
    expect(result.summary.tn).toBe(1);
  });
});
