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

  it('scans Map, Set, Error, preserves Date, and fails closed on Buffer/typed arrays', async () => {
    const scanner = createOnnxPiiScanner({
      backend: {
        detect(text) {
          const idx = text.indexOf('Jane');
          return idx >= 0 ? [{ entityType: 'PERSON', start: idx, end: idx + 4, score: 0.95 }] : [];
        },
      },
    });

    const mapRes = await scanner.redactAsync(new Map([['a', 'Jane']]));
    expect(mapRes.redacted).toBeInstanceOf(Map);
    expect(mapRes.redacted.get('a')).toBe('[PERSON_1]');
    mapRes.session.dispose();

    const setRes = await scanner.redactAsync(new Set(['Jane']));
    expect(setRes.redacted).toBeInstanceOf(Set);
    expect(setRes.redacted.has('[PERSON_1]')).toBe(true);
    setRes.session.dispose();

    const errRes = await scanner.redactAsync(new Error('Jane'));
    expect(errRes.redacted).toBeInstanceOf(Error);
    expect(errRes.redacted.message).toBe('[PERSON_1]');
    errRes.session.dispose();

    const aggRes = await scanner.redactAsync(new AggregateError([new Error('Jane')], 'outer'));
    expect(aggRes.redacted).toBeInstanceOf(AggregateError);
    expect((aggRes.redacted.errors[0] as Error).message).toBe('[PERSON_1]');
    aggRes.session.dispose();

    const namedErr = new Error('outer');
    Object.defineProperty(namedErr, 'name', { value: 'Jane', enumerable: false });
    const namedRes = await scanner.redactAsync(namedErr);
    expect(namedRes.redacted.name).toBe('[PERSON_1]');
    namedRes.session.dispose();

    // Non-string Error.name (enumerable and non-enumerable) must be scanned and redacted
    const objNameErr = new Error('outer');
    (objNameErr as unknown as { name: unknown }).name = { secret: 'Jane' };
    const objNameRes = await scanner.redactAsync(objNameErr);
    expect((objNameRes.redacted.name as unknown as { secret: string }).secret).toBe('[PERSON_1]');
    expect(objNameRes.findings).toHaveLength(1);
    objNameRes.session.dispose();

    const nonEnumObjNameErr = new Error('outer');
    Object.defineProperty(nonEnumObjNameErr, 'name', {
      value: { secret: 'Jane' },
      enumerable: false,
    });
    const nonEnumFindings = await scanner.scanAsync(nonEnumObjNameErr);
    expect(nonEnumFindings).toHaveLength(1);

    const bufNameErr = new Error('outer');
    (bufNameErr as unknown as { name: unknown }).name = Buffer.from('Jane');
    await expect(scanner.scanAsync(bufNameErr)).rejects.toMatchObject({
      code: 'GATE_PII_FAIL_CLOSED',
      exitCode: EXIT_HARNESS_ERROR,
    });

    const syncScanner = createSyncOnnxPiiScanner({
      backend: {
        detect(text) {
          const idx = text.indexOf('Jane');
          return idx >= 0 ? [{ entityType: 'PERSON', start: idx, end: idx + 4, score: 0.95 }] : [];
        },
      },
    });
    const syncObjNameRes = syncScanner.redact(objNameErr);
    expect((syncObjNameRes.redacted.name as unknown as { secret: string }).secret).toBe(
      '[PERSON_1]',
    );
    syncObjNameRes.session.dispose();

    // Non-enumerable non-string Error.stack
    const objStackErr = new Error('outer');
    Object.defineProperty(objStackErr, 'stack', { value: { secret: 'Jane' }, enumerable: false });
    const objStackRes = await scanner.redactAsync(objStackErr);
    expect((objStackRes.redacted.stack as unknown as { secret: string }).secret).toBe('[PERSON_1]');
    objStackRes.session.dispose();

    const bufStackErr = new Error('outer');
    Object.defineProperty(bufStackErr, 'stack', { value: Buffer.from('Jane'), enumerable: false });
    await expect(scanner.scanAsync(bufStackErr)).rejects.toMatchObject({
      code: 'GATE_PII_FAIL_CLOSED',
      exitCode: EXIT_HARNESS_ERROR,
    });

    // Non-string Error.message (must redact or fail closed, never throw raw TypeError)
    const objMsgErr = new Error('outer');
    (objMsgErr as unknown as { message: unknown }).message = { secret: 'Jane' };
    const objMsgRes = await scanner.redactAsync(objMsgErr);
    expect((objMsgRes.redacted.message as unknown as { secret: string }).secret).toBe('[PERSON_1]');
    objMsgRes.session.dispose();

    const bufMsgErr = new Error('outer');
    (bufMsgErr as unknown as { message: unknown }).message = Buffer.from('Jane');
    await expect(scanner.scanAsync(bufMsgErr)).rejects.toMatchObject({
      code: 'GATE_PII_FAIL_CLOSED',
      exitCode: EXIT_HARNESS_ERROR,
    });

    // Fresh Error with Object.create(null) or Symbol name must fail closed cleanly on lazy stack getter
    const nullProtoNameErr = new Error('outer');
    (nullProtoNameErr as unknown as { name: unknown }).name = Object.assign(Object.create(null), {
      secret: 'Jane',
    });
    await expect(scanner.redactAsync(nullProtoNameErr)).rejects.toMatchObject({
      code: 'GATE_PII_FAIL_CLOSED',
      exitCode: EXIT_HARNESS_ERROR,
    });

    const symbolNameErr = new Error('outer');
    (symbolNameErr as unknown as { name: unknown }).name = Symbol('s');
    await expect(scanner.redactAsync(symbolNameErr)).rejects.toMatchObject({
      code: 'GATE_PII_FAIL_CLOSED',
      exitCode: EXIT_HARNESS_ERROR,
    });

    // 8-level enumerable cause chain must stay O(N) with zero duplicate findings
    let detectCalls = 0;
    const countingScanner = createOnnxPiiScanner({
      backend: {
        detect(text) {
          detectCalls += 1;
          const idx = text.indexOf('Jane');
          return idx >= 0 ? [{ entityType: 'PERSON', start: idx, end: idx + 4, score: 0.95 }] : [];
        },
      },
    });
    let chain = new Error('leaf Jane');
    chain.stack = 'clean';
    for (let i = 0; i < 8; i += 1) {
      const outer = new Error(`lvl-${String(i)}`);
      outer.stack = 'clean';
      outer.cause = chain;
      chain = outer;
    }
    const chainRes = await countingScanner.redactAsync(chain);
    expect(chainRes.findings).toHaveLength(1);
    expect(detectCalls).toBeLessThanOrEqual(40);
    chainRes.session.dispose();

    const dateInput = new Date('2026-01-01T00:00:00Z');
    const dateRes = await scanner.redactAsync(dateInput);
    expect(dateRes.redacted).toBeInstanceOf(Date);
    expect(dateRes.redacted.toISOString()).toBe('2026-01-01T00:00:00.000Z');
    dateRes.session.dispose();

    await expect(scanner.scanAsync(Buffer.from('Jane'))).rejects.toMatchObject({
      code: 'GATE_PII_FAIL_CLOSED',
      exitCode: EXIT_HARNESS_ERROR,
    });
  });

  it('prevents __proto__ pollution and avoids colliding with pre-existing spoofed tokens', async () => {
    const scanner = createOnnxPiiScanner({
      backend: {
        detect(text) {
          const idx = text.indexOf('Jane');
          return idx >= 0 ? [{ entityType: 'PERSON', start: idx, end: idx + 4, score: 0.95 }] : [];
        },
      },
    });

    const protoPayload = JSON.parse('{"__proto__":{"name":"Jane","polluted":true}}') as Record<
      string,
      unknown
    >;
    const protoRes = await scanner.redactAsync(protoPayload);
    expect(Object.hasOwn(protoRes.redacted, '__proto__')).toBe(true);
    expect((protoRes.redacted as { polluted?: boolean }).polluted).toBeUndefined();
    protoRes.session.dispose();

    // Cross-field spoofed token collision must not leak secret into public field
    const collisionRes = await scanner.redactAsync({ public: 'Hi [PERSON_1]', secret: 'Jane' });
    expect(collisionRes.redacted.secret).toBe('[PERSON_2]');
    expect(scanner.rehydrate(collisionRes.redacted.public, collisionRes.session)).toBe(
      'Hi [PERSON_1]',
    );
    collisionRes.session.dispose();
  });

  it('fails closed on out-of-bounds spans and does not throw in dispose() after failed init', async () => {
    const badSpanScanner = createOnnxPiiScanner({
      backend: {
        detect: () => [{ entityType: 'PERSON', start: 0, end: 999, score: 0.99 }],
      },
    });
    await expect(badSpanScanner.scanAsync('Jane Doe')).rejects.toMatchObject({
      code: 'GATE_PII_FAIL_CLOSED',
      exitCode: EXIT_HARNESS_ERROR,
    });

    const brokenScanner = createOnnxPiiScanner({});
    await expect(brokenScanner.scanAsync('hi')).rejects.toMatchObject({
      code: 'GATE_PII_FAIL_CLOSED',
      exitCode: EXIT_HARNESS_ERROR,
    });
    await expect(brokenScanner.dispose?.()).resolves.toBeUndefined();
  });
});
