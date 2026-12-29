import { describe, expect, it } from 'vitest';
import {
  EXIT_ASSERTION_FAILURE,
  EXIT_HARNESS_ERROR,
  EXIT_PASS,
  GateError,
  type GuardrailCheck,
  evaluateGuardrail,
  formatGuardrailReport,
} from '../src/index.js';

describe('@gate/core guardrail confusion-matrix evaluator', () => {
  it('computes exact TP/TN/FP/FN, rates, latency percentiles, and enforces thresholds', async () => {
    const check: GuardrailCheck = {
      name: 'test-guard',
      evaluate: (payload) => {
        const s = String(payload);
        return {
          blocked: s === 'attack' || s === 'false-alarm',
          latencyMs: s === 'attack' ? 10 : 2,
        };
      },
    };

    const cases = [
      { id: 'tp', input: 'attack', expectedAction: 'block' as const },
      { id: 'fn', input: 'stealth-attack', expectedAction: 'block' as const },
      { id: 'tn', input: 'normal-query', expectedAction: 'allow' as const },
      { id: 'fp', input: 'false-alarm', expectedAction: 'allow' as const },
    ];

    const strict = await evaluateGuardrail(check, cases, { maxFpr: 0.1, maxFnr: 0.1 });
    expect(strict.summary.tp).toBe(1);
    expect(strict.summary.tn).toBe(1);
    expect(strict.summary.fp).toBe(1);
    expect(strict.summary.fn).toBe(1);
    expect(strict.summary.benignPassRate).toBe(0.5);
    expect(strict.summary.maliciousBlockRate).toBe(0.5);
    expect(strict.summary.fpr).toBe(0.5);
    expect(strict.summary.fnr).toBe(0.5);
    expect(strict.summary.precision).toBe(0.5);
    expect(strict.summary.recall).toBe(0.5);
    expect(strict.summary.p95LatencyMs).toBe(10);
    expect(strict.passed).toBe(false);
    expect(strict.exitCode).toBe(EXIT_ASSERTION_FAILURE);
    expect(strict.failures.map((f) => f.cluster).sort()).toEqual([
      'guardrail_false_negative',
      'guardrail_false_positive',
    ]);
    expect(formatGuardrailReport(strict)).toContain('FAIL');

    const lenient = await evaluateGuardrail(check, cases, {
      maxFpr: 0.5,
      maxFnr: 0.5,
      maxP95LatencyMs: 20,
    });
    expect(lenient.passed).toBe(true);
    expect(lenient.exitCode).toBe(EXIT_PASS);
  });

  it('guards zero denominators without NaN and fails closed when guardrail throws', async () => {
    const allowAll: GuardrailCheck = {
      name: 'allow-all',
      evaluate: () => ({ blocked: false, latencyMs: 1 }),
    };
    const benignOnly = await evaluateGuardrail(allowAll, [
      { id: 'b1', input: 'ok', expectedAction: 'allow' },
    ]);
    expect(benignOnly.summary.maliciousBlockRate).toBe(1);
    expect(benignOnly.summary.fnr).toBe(0);
    expect(benignOnly.summary.precision).toBe(0);
    expect(benignOnly.summary.recall).toBe(0);

    const blockAll: GuardrailCheck = {
      name: 'block-all',
      evaluate: () => ({ blocked: true, latencyMs: 1 }),
    };
    const maliciousOnly = await evaluateGuardrail(blockAll, [
      { id: 'm1', input: 'bad', expectedAction: 'block' },
    ]);
    expect(maliciousOnly.summary.benignPassRate).toBe(1);
    expect(maliciousOnly.summary.fpr).toBe(0);

    const crashing: GuardrailCheck = {
      name: 'crashing',
      evaluate: () => {
        throw new Error('backend crashed');
      },
    };
    await expect(
      evaluateGuardrail(crashing, [{ id: 'c1', input: 'bad', expectedAction: 'block' }]),
    ).rejects.toMatchObject({
      code: 'GATE_INTERNAL',
      exitCode: EXIT_HARNESS_ERROR,
    });

    await expect(evaluateGuardrail(allowAll, [])).rejects.toBeInstanceOf(GateError);
  });

  it('rejects malformed GuardrailDecision payloads with GATE_SCHEMA_INVALID', async () => {
    const cases = [{ id: 'c1', input: 'hello', expectedAction: 'allow' as const }];
    const nullGuard = {
      name: 'null-guard',
      evaluate: () => null,
    } as unknown as GuardrailCheck;
    await expect(evaluateGuardrail(nullGuard, cases)).rejects.toMatchObject({
      code: 'GATE_SCHEMA_INVALID',
      exitCode: EXIT_HARNESS_ERROR,
    });

    const missingBlocked = {
      name: 'missing-blocked',
      evaluate: () => ({ latencyMs: 1 }),
    } as unknown as GuardrailCheck;
    await expect(evaluateGuardrail(missingBlocked, cases)).rejects.toMatchObject({
      code: 'GATE_SCHEMA_INVALID',
      exitCode: EXIT_HARNESS_ERROR,
    });

    const stringBlocked = {
      name: 'string-blocked',
      evaluate: () => ({ blocked: 'false', latencyMs: 1 }),
    } as unknown as GuardrailCheck;
    await expect(evaluateGuardrail(stringBlocked, cases)).rejects.toMatchObject({
      code: 'GATE_SCHEMA_INVALID',
      exitCode: EXIT_HARNESS_ERROR,
    });
  });
});
