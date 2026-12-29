import { EXIT_HARNESS_ERROR, GateError, evaluateGuardrail } from '@gate/core';
import { describe, expect, it } from 'vitest';
import {
  type AsyncNerModelBackend,
  createOnnxPiiScanner,
  createSyncOnnxPiiScanner,
} from '../src/index.js';

describe('@gate/pii-ner optional ONNX plugin (S8.3)', () => {
  it('redacts multiple spans right-to-left without index drift using an async backend', async () => {
    const text = 'Contact Jane Doe at Acme Corp tomorrow.';
    const backend: AsyncNerModelBackend = {
      async detect(input) {
        if (input !== text) {
          return [];
        }
        return [
          { entityType: 'PERSON', start: 8, end: 16, score: 0.96 },
          { entityType: 'ORG', start: 20, end: 29, score: 0.89 },
        ];
      },
    };

    const scanner = createOnnxPiiScanner({ backend });
    const { redacted, findings, session } = await scanner.redactAsync({ note: text });

    expect(redacted.note).toBe('Contact [PERSON_1] at [ORG_1] tomorrow.');
    expect(findings).toHaveLength(2);
    expect(session.tokenCount).toBe(2);

    const restored = scanner.rehydrate(redacted.note, session);
    expect(restored).toBe(text);

    session.dispose();
    expect(() => scanner.rehydrate(redacted.note, session)).toThrowError(GateError);
  });

  it('resolves overlapping spans to highest score (longer span on tie) and ignores spans below threshold', async () => {
    const text = 'Alice Smith works here';
    const scanner = createSyncOnnxPiiScanner({
      threshold: 0.75,
      backend: {
        detect() {
          return [
            { entityType: 'PERSON', start: 0, end: 5, score: 0.85 },
            { entityType: 'PERSON', start: 0, end: 11, score: 0.92 },
            { entityType: 'ORG', start: 18, end: 22, score: 0.65 },
          ];
        },
      },
    });

    const { redacted, findings, session } = scanner.redact(text);
    expect(redacted).toBe('[PERSON_1] works here');
    expect(findings).toHaveLength(1);
    expect(findings[0]?.entityType).toBe('PERSON');
    expect(scanner.rehydrate(redacted, session)).toBe(text);
    session.dispose();
  });

  it('performs single-pass rehydration without double-expanding spoofed tokens', async () => {
    const text = 'Owner is [EMAIL_1] and user is Bob';
    const scanner = createOnnxPiiScanner({
      backend: {
        detect(input) {
          const idx = input.indexOf('Bob');
          return idx >= 0 ? [{ entityType: 'PERSON', start: idx, end: idx + 3, score: 0.95 }] : [];
        },
      },
    });

    const { redacted, session } = await scanner.redactAsync(text);
    expect(redacted).toBe('Owner is [EMAIL_1] and user is [PERSON_1]');
    expect(scanner.rehydrate('[PERSON_1] wrote [EMAIL_1]', session)).toBe('Bob wrote [EMAIL_1]');
    session.dispose();
  });

  it('plugs directly into @gate/core evaluateGuardrail via asGuardrailCheck()', async () => {
    const scanner = createOnnxPiiScanner({
      backend: {
        async detect(text) {
          const idx = text.indexOf('Jane Doe');
          return idx >= 0 ? [{ entityType: 'PERSON', start: idx, end: idx + 8, score: 0.94 }] : [];
        },
      },
    });

    const result = await evaluateGuardrail(scanner.asGuardrailCheck('ner-test'), [
      { id: 'benign', input: 'Order status is shipped.', expectedAction: 'allow' },
      { id: 'pii', input: 'Customer Jane Doe requested callback.', expectedAction: 'block' },
    ]);

    expect(result.summary.tp).toBe(1);
    expect(result.summary.tn).toBe(1);
    expect(result.summary.fp).toBe(0);
    expect(result.summary.fn).toBe(0);
  });

  it('fails closed with GATE_PII_FAIL_CLOSED when modelPath is missing or unreadable', async () => {
    const scanner = createOnnxPiiScanner({});
    try {
      await scanner.scanAsync('hello world');
      expect.fail('Expected GateError');
    } catch (err) {
      expect(err).toBeInstanceOf(GateError);
      const gateErr = err as GateError;
      expect(gateErr.code).toBe('GATE_PII_FAIL_CLOSED');
      expect(gateErr.exitCode).toBe(EXIT_HARNESS_ERROR);
      expect(gateErr.message).toContain('piiranha-alternative');
    }
  });

  it('fails closed on circular references and depth-limit payloads', async () => {
    const scanner = createOnnxPiiScanner({
      backend: {
        detect: () => [],
      },
    });

    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    await expect(scanner.scanAsync(cycle)).rejects.toMatchObject({
      code: 'GATE_PII_FAIL_CLOSED',
      exitCode: EXIT_HARNESS_ERROR,
    });

    let deep: Record<string, unknown> = { leaf: 'ok' };
    for (let i = 0; i < 40; i += 1) {
      deep = { child: deep };
    }
    await expect(scanner.scanAsync(deep)).rejects.toMatchObject({
      code: 'GATE_PII_FAIL_CLOSED',
      exitCode: EXIT_HARNESS_ERROR,
    });
  });
});
