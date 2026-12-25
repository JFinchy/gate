import { GateError } from '@gate/core';
import '@gate/mcp/vitest';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createZodPiiFence, extractSensitiveRules } from '../ts/index.js';

describe('@gate/pii Zod fence & @gate/mcp integration', () => {
  const CustomerSchema = z.object({
    id: z.string(),
    fullName: z.string().describe('@sensitive:PERSON'),
    email: z.string().describe('@sensitive:EMAIL'),
    contacts: z
      .array(
        z.object({
          label: z.string(),
          email: z.string().describe('@sensitive:EMAIL').optional(),
        }),
      )
      .optional(),
  });

  it('extracts sensitive rules from nested Zod schemas and rejects container annotations', () => {
    const rules = extractSensitiveRules(CustomerSchema);
    expect(rules).toEqual([
      { path: ['fullName'], entityType: 'PERSON' },
      { path: ['email'], entityType: 'EMAIL' },
      { path: ['contacts', '*', 'email'], entityType: 'EMAIL' },
    ]);

    const BadContainerSchema = z.object({
      customer: z.object({ name: z.string() }).describe('@sensitive:PERSON'),
    });
    expect(() => extractSensitiveRules(BadContainerSchema)).toThrowError(GateError);
  });

  it('redacts immutably, rehydrates round-trip, and fails closed after dispose()', () => {
    const fence = createZodPiiFence(CustomerSchema);
    const input = {
      id: 'cust_99',
      fullName: 'Jane Doe',
      email: 'jane.doe@example.com',
      contacts: [{ label: 'billing', email: 'billing@example.com' }],
    };

    const { redacted, findings, session } = fence.redact(input);
    expect(input.fullName).toBe('Jane Doe');
    expect(redacted).toEqual({
      id: 'cust_99',
      fullName: '[PERSON_1]',
      email: '[EMAIL_2]',
      contacts: [{ label: 'billing', email: '[EMAIL_1]' }],
    });
    expect(findings).toHaveLength(3);

    const restored = fence.rehydrate(
      'Sent invoice copy to [PERSON_1] at [EMAIL_2] (cc [EMAIL_1]).',
      session,
    );
    expect(restored).toBe(
      'Sent invoice copy to Jane Doe at jane.doe@example.com (cc billing@example.com).',
    );

    session.dispose();
    try {
      fence.rehydrate('Sent to [PERSON_1]', session);
      expect.unreachable('should fail closed after dispose');
    } catch (err) {
      expect(err).toBeInstanceOf(GateError);
      expect((err as GateError).code).toBe('GATE_PII_FAIL_CLOSED');
    }
  });

  it('plugs directly into @gate/mcp toHaveNoPII matcher for raw and MCP content payloads', () => {
    const fence = createZodPiiFence(CustomerSchema);

    const unredacted = {
      id: 'cust_99',
      fullName: 'Jane Doe',
      email: 'jane.doe@example.com',
    };
    const { redacted, session } = fence.redact(unredacted);
    session.dispose();

    expect(unredacted).not.toHaveNoPII(fence);
    expect(redacted).toHaveNoPII(fence);

    const mcpToolResultUnredacted = {
      content: [{ type: 'text', text: JSON.stringify(unredacted) }],
    };
    const mcpToolResultRedacted = {
      content: [{ type: 'text', text: JSON.stringify(redacted) }],
    };

    expect(mcpToolResultUnredacted).not.toHaveNoPII(fence);
    expect(mcpToolResultRedacted).toHaveNoPII(fence);

    const mcpStructuredUnredacted = {
      toolName: 'get_customer',
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: unredacted,
      isError: false,
    };
    expect(mcpStructuredUnredacted).not.toHaveNoPII(fence);
  });

  it('extracts rules across Zod discriminatedUnions and rejects conflicting branch entity types', () => {
    const UnionSchema = z.discriminatedUnion('kind', [
      z.object({
        kind: z.literal('person'),
        fullName: z.string().describe('@sensitive:PERSON'),
      }),
      z.object({
        kind: z.literal('company'),
        email: z.string().describe('@sensitive:EMAIL'),
      }),
    ]);

    expect(extractSensitiveRules(UnionSchema)).toEqual([
      { path: ['fullName'], entityType: 'PERSON' },
      { path: ['email'], entityType: 'EMAIL' },
    ]);

    const ConflictingUnion = z.union([
      z.object({ contact: z.string().describe('@sensitive:EMAIL') }),
      z.object({ contact: z.string().describe('@sensitive:PHONE') }),
    ]);
    expect(() => extractSensitiveRules(ConflictingUnion)).toThrowError(GateError);
  });
});
