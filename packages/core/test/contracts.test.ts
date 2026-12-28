import { describe, expect, it } from 'vitest';
import {
  DeterministicExpectationsSchema,
  EXIT_ASSERTION_FAILURE,
  EXIT_HARNESS_ERROR,
  EXIT_PASS,
  FailureClusterSchema,
  GateError,
  GuardrailEvalCaseSchema,
  RetrievalCaseSchema,
  RubricItemSchema,
  TraceEventSchema,
  parseBaseline,
  parseGoldenSet,
} from '../src/index.js';
import validBaseline from './fixtures/valid-baseline.json' with { type: 'json' };
import validGoldenSet from './fixtures/valid-golden-set.json' with { type: 'json' };

describe('@gate/core contracts & errors', () => {
  it('defines CI exit codes and GateError metadata', () => {
    expect(EXIT_PASS).toBe(0);
    expect(EXIT_ASSERTION_FAILURE).toBe(1);
    expect(EXIT_HARNESS_ERROR).toBe(2);

    const err = new GateError('GATE_SCHEMA_INVALID', EXIT_HARNESS_ERROR, 'bad input', {
      field: 'cases',
    });
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('GateError');
    expect(err.code).toBe('GATE_SCHEMA_INVALID');
    expect(err.exitCode).toBe(2);
    expect(err.details).toEqual({ field: 'cases' });
  });

  it('parses a valid GoldenSet fixture and applies defaults', () => {
    const parsed = parseGoldenSet(validGoldenSet);
    expect(parsed.name).toBe('order-support-golden');
    expect(parsed.cases).toHaveLength(2);
    expect(parsed.cases[0]?.rubric[0]?.weight).toBe(1);
    expect(parsed.cases[1]?.critical).toBe(false);
    expect(parsed.cases[1]?.rubric[0]?.critical).toBe(false);
  });

  it('rejects empty cases, bad schemaVersion, duplicate IDs, and Likert rubric keys', () => {
    expect(() => parseGoldenSet({ schemaVersion: '1.0', name: 'empty', cases: [] })).toThrowError(
      GateError,
    );

    expect(() =>
      parseGoldenSet({ schemaVersion: '2.0', name: 'bad-ver', cases: [{ id: 'c1', input: 'hi' }] }),
    ).toThrowError(GateError);

    expect(() =>
      parseGoldenSet({
        schemaVersion: '1.0',
        name: 'dup-cases',
        cases: [
          { id: 'c1', input: 'a' },
          { id: 'c1', input: 'b' },
        ],
      }),
    ).toThrowError(GateError);

    expect(() =>
      parseGoldenSet({
        schemaVersion: '1.0',
        name: 'dup-rubric',
        cases: [
          {
            id: 'c1',
            input: 'a',
            rubric: [
              { id: 'r1', criterion: 'one' },
              { id: 'r1', criterion: 'two' },
            ],
          },
        ],
      }),
    ).toThrowError(GateError);

    try {
      parseGoldenSet({
        schemaVersion: '1.0',
        name: 'likert',
        cases: [
          {
            id: 'c1',
            input: 'a',
            rubric: [{ id: 'r1', criterion: 'tone', scale: 5 }],
          },
        ],
      });
      expect.unreachable('should reject Likert scale key');
    } catch (err) {
      expect(err).toBeInstanceOf(GateError);
      const gateErr = err as GateError;
      expect(gateErr.code).toBe('GATE_SCHEMA_INVALID');
      expect(gateErr.exitCode).toBe(2);
    }
  });

  it('validates all 6 TraceEvent variants and rejects unknown types', () => {
    const base = { timestampMs: 10, runId: 'run_1', nodeId: 'router' };
    const events = [
      { ...base, type: 'node_enter', inputBytes: 128 },
      { ...base, type: 'node_exit', outputBytes: 256, tokensIn: 12, tokensOut: 24 },
      { ...base, type: 'tool_call', toolName: 'billing_api', argsHash: 'abc', payloadBytes: 64 },
      {
        ...base,
        type: 'tool_error',
        toolName: 'billing_api',
        errorCode: '429',
        leakedStackTrace: false,
      },
      {
        ...base,
        type: 'pii_detected',
        findings: [{ entityType: 'EMAIL', path: '$.email', redactedToken: '[EMAIL_1]' }],
      },
      { ...base, type: 'loop_break', reason: 'max_hops', hopCount: 5 },
    ];

    for (const event of events) {
      expect(TraceEventSchema.safeParse(event).success).toBe(true);
    }

    expect(TraceEventSchema.safeParse({ ...base, type: 'unknown_event' }).success).toBe(false);
  });

  it('parses valid baseline summary and throws GATE_BASELINE_INVALID on malformed input', () => {
    const parsed = parseBaseline(validBaseline);
    expect(parsed.suiteName).toBe('order-support-dag');
    expect(parsed.passCaretK).toBe(0.94);

    try {
      parseBaseline({ schemaVersion: '1.0', suiteName: 'broken' });
      expect.unreachable('should reject malformed baseline');
    } catch (err) {
      expect(err).toBeInstanceOf(GateError);
      const gateErr = err as GateError;
      expect(gateErr.code).toBe('GATE_BASELINE_INVALID');
      expect(gateErr.exitCode).toBe(2);
    }
  });

  it('validates v0.2 additive contracts (penalty weights, minPassScore, reviewed, guardrail, rag)', () => {
    expect(FailureClusterSchema.safeParse('retrieval_miss').success).toBe(true);
    expect(FailureClusterSchema.safeParse('hallucination').success).toBe(true);
    expect(FailureClusterSchema.safeParse('guardrail_false_positive').success).toBe(true);
    expect(FailureClusterSchema.safeParse('guardrail_false_negative').success).toBe(true);

    expect(
      RubricItemSchema.safeParse({ id: 'p', criterion: 'Offers refund', weight: 2 }).success,
    ).toBe(true);
    expect(
      RubricItemSchema.safeParse({
        id: 'n',
        criterion: 'Does NOT promise unauthorized discount',
        weight: -6,
        critical: true,
      }).success,
    ).toBe(true);
    expect(RubricItemSchema.safeParse({ id: 'z', criterion: 'Zero', weight: 0 }).success).toBe(
      false,
    );
    expect(
      RubricItemSchema.safeParse({ id: 'nan', criterion: 'NaN', weight: Number.NaN }).success,
    ).toBe(false);
    expect(
      RubricItemSchema.safeParse({ id: 'inf', criterion: 'Inf', weight: Number.POSITIVE_INFINITY })
        .success,
    ).toBe(false);

    expect(DeterministicExpectationsSchema.safeParse({ minPassScore: 3 }).success).toBe(true);
    expect(DeterministicExpectationsSchema.safeParse({ minPassScore: -1 }).success).toBe(true);
    expect(DeterministicExpectationsSchema.safeParse({ minPassScore: Number.NaN }).success).toBe(
      false,
    );

    const reviewedSet = parseGoldenSet({
      schemaVersion: '1.0',
      name: 'reviewed-suite',
      cases: [{ id: 'c1', input: 'hello', reviewed: false }],
    });
    expect(reviewedSet.cases[0]?.reviewed).toBe(false);

    expect(
      GuardrailEvalCaseSchema.safeParse({ id: 'g1', input: 'hello', expectedAction: 'allow' })
        .success,
    ).toBe(true);
    expect(GuardrailEvalCaseSchema.safeParse({ id: 'g2', expectedAction: 'block' }).success).toBe(
      false,
    );
    expect(
      GuardrailEvalCaseSchema.safeParse({ id: 'g3', input: 'x', expectedAction: 'deny' }).success,
    ).toBe(false);

    expect(
      RetrievalCaseSchema.safeParse({
        id: 'r1',
        query: 'return policy',
        retrievedIds: ['doc-1'],
        relevantIds: ['doc-1'],
        relevanceGrades: { 'doc-1': 2 },
      }).success,
    ).toBe(true);
    expect(
      RetrievalCaseSchema.safeParse({
        id: 'r2',
        query: 'return policy',
        retrievedIds: ['doc-1'],
        relevantIds: ['doc-1'],
        relevanceGrades: { 'doc-1': -1 },
      }).success,
    ).toBe(false);
    expect(
      RetrievalCaseSchema.safeParse({
        id: 'r3',
        query: 'return policy',
        retrievedIds: ['doc-1'],
        relevantIds: ['doc-1'],
        relevanceGrades: { 'doc-1': Number.POSITIVE_INFINITY },
      }).success,
    ).toBe(false);
  });
});
