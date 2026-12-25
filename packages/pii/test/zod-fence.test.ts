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

  it('extracts rules across ZodBranded, ZodPipeline.in, ZodTuple.rest, catchall, and rejects root primitives', () => {
    const BrandedSchema = z
      .object({
        email: z.string().describe('@sensitive:EMAIL').brand('Email'),
      })
      .brand('Customer');
    expect(extractSensitiveRules(BrandedSchema)).toEqual([
      { path: ['email'], entityType: 'EMAIL' },
    ]);

    const PipelineSchema = z.object({
      email: z.string().describe('@sensitive:EMAIL').pipe(z.string().email()),
    });
    expect(extractSensitiveRules(PipelineSchema)).toEqual([
      { path: ['email'], entityType: 'EMAIL' },
    ]);

    const TupleRestSchema = z.object({
      coords: z.tuple([z.string()]).rest(z.string().describe('@sensitive:SECRET')),
    });
    expect(extractSensitiveRules(TupleRestSchema)).toEqual([
      { path: ['coords', '*'], entityType: 'SECRET' },
    ]);

    const CatchallSchema = z
      .object({
        id: z.string(),
        meta: z.object({ note: z.string() }),
      })
      .catchall(z.string().describe('@sensitive:NOTE'));
    const catchallFence = createZodPiiFence(CatchallSchema);
    const catchallResult = catchallFence.redact({
      id: 'ord_1',
      meta: { note: 'keep me' },
      extra: 'secret note',
    });
    try {
      expect(catchallResult.redacted.id).toBe('ord_1');
      expect(catchallResult.redacted.meta).toEqual({ note: 'keep me' });
      expect((catchallResult.redacted as Record<string, unknown>).extra).toBe('[NOTE_1]');
    } finally {
      catchallResult.session.dispose();
    }

    expect(() => extractSensitiveRules(z.string().describe('@sensitive:SSN'))).toThrowError(
      GateError,
    );
  });

  it('scans mixed MCP content arrays and top-level sensitive content fields without fail-open or crash', () => {
    const fence = createZodPiiFence(CustomerSchema);
    const mixedResult = {
      toolName: 'get_customer',
      isError: false,
      content: [
        { type: 'image', data: 'abc', mimeType: 'image/png' },
        {
          type: 'text',
          text: JSON.stringify({
            id: 'cust_1',
            fullName: 'Jane Doe',
            email: 'jane@example.com',
          }),
        },
      ],
    };
    expect(fence.scan(mixedResult).length).toBe(2);

    const ContentFieldSchema = z.object({
      content: z.string().describe('@sensitive:NOTE'),
    });
    const contentFence = createZodPiiFence(ContentFieldSchema);
    const mcpEnvelope = {
      content: [{ type: 'text', text: JSON.stringify({ content: 'top secret' }) }],
    };
    expect(contentFence.scan(mcpEnvelope)).toHaveLength(1);
    expect(contentFence.scan(mcpEnvelope)[0]?.path).toBe('content[0].content');
  });

  it('prevents spoofed token cross-field leak during redact + rehydrate', () => {
    const fence = createZodPiiFence(CustomerSchema);
    const { redacted, session } = fence.redact({
      id: 'cust_spoof',
      fullName: '[EMAIL_1]',
      email: 'victim@example.com',
    });
    try {
      expect(redacted.fullName).toBe('[PERSON_1]');
      expect(redacted.email).toBe('[EMAIL_1]');
      expect(fence.rehydrate(`Name=${redacted.fullName}`, session)).toBe('Name=[EMAIL_1]');
    } finally {
      session.dispose();
    }
  });

  it('scans domain schemas matching MCP envelope shape, rejects ZodMap keyType, and handles recursive ZodLazy inside ZodSet', () => {
    const NoteListSchema = z.object({
      content: z.array(
        z.object({
          type: z.string(),
          text: z.string().describe('@sensitive:EMAIL'),
        }),
      ),
    });
    const noteFence = createZodPiiFence(NoteListSchema);
    expect(noteFence.scan({ content: [{ type: 'note', text: 'alice@example.com' }] })).toHaveLength(
      1,
    );

    const RootNoteArraySchema = z.array(
      z.object({
        type: z.string(),
        text: z.string().describe('@sensitive:EMAIL'),
      }),
    );
    expect(
      createZodPiiFence(RootNoteArraySchema).scan([{ type: 'note', text: 'bob@example.com' }]),
    ).toHaveLength(1);

    const SensitiveMapKey = z.object({
      byEmail: z.map(z.string().describe('@sensitive:EMAIL'), z.string()),
    });
    expect(() => extractSensitiveRules(SensitiveMapKey)).toThrowError(GateError);

    const RecursiveSetSchema: z.ZodTypeAny = z.lazy(() =>
      z.object({
        items: z.set(RecursiveSetSchema),
        email: z.string().describe('@sensitive:EMAIL'),
      }),
    );
    expect(() => extractSensitiveRules(RecursiveSetSchema)).toThrowError(GateError);

    const NonSensitiveRecursiveSet: z.ZodTypeAny = z.lazy(() =>
      z.object({
        items: z.set(NonSensitiveRecursiveSet),
        id: z.string(),
      }),
    );
    expect(extractSensitiveRules(NonSensitiveRecursiveSet)).toEqual([]);

    const SensitiveRecordKey = z.record(z.string().describe('@sensitive:EMAIL'), z.string());
    expect(() => extractSensitiveRules(SensitiveRecordKey)).toThrowError(GateError);

    const SensitiveSetSchema = z.object({
      items: z.set(z.object({ email: z.string().describe('@sensitive:EMAIL') })),
    });
    expect(() => extractSensitiveRules(SensitiveSetSchema)).toThrowError(GateError);

    // MCP-like envelopes with leaf content rules must still scan string content, sibling fields, and catchall keys.
    const s1 = z.object({
      content: z.string().describe('@sensitive:PII'),
      structuredContent: z.object({ id: z.string() }).optional(),
    });
    expect(
      createZodPiiFence(s1).scan({
        content: 'Alice 123-45-6789',
        structuredContent: { id: '1' },
      }),
    ).toHaveLength(1);

    const s2 = z.object({
      content: z.string().describe('@sensitive:PII'),
      toolName: z.string().describe('@sensitive:SECRET'),
    });
    expect(
      createZodPiiFence(s2).scan({
        content: [{ type: 'text', text: '{}' }],
        toolName: 'sk-live-secret',
      }),
    ).toHaveLength(1);

    const s3 = z
      .object({
        content: z.string().describe('@sensitive:PII'),
      })
      .catchall(z.string().describe('@sensitive:SECRET'));
    expect(
      createZodPiiFence(s3).scan({
        content: [{ type: 'text', text: '{}' }],
        raw: 'my-secret',
      }),
    ).toHaveLength(1);

    const s4 = z.record(z.string(), z.string().describe('@sensitive:EMAIL'));
    const s4Findings = createZodPiiFence(s4).scan({
      content: [{ type: 'text', text: '{}' }],
      structuredContent: { email: 'alice@example.com' },
    });
    expect(s4Findings).toHaveLength(1);
    expect(s4Findings[0]?.path).toBe('structuredContent.email');
  });
});
