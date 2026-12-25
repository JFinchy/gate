import type { GoldenSet } from '@gate/core';
import { describe, expect, it } from 'vitest';
import {
  MockModelAdapter,
  comparePairwiseBlind,
  evaluateBinaryRubric,
  runBenchmark,
  stripModelIdentity,
} from '../src/index.js';

describe('@gate/bench blind binary-rubric judge', () => {
  it('strips model and provider identity tokens before judging', () => {
    const raw =
      'As Claude 3.5 Sonnet on AWS Bedrock (anthropic.claude-3-5-sonnet-20241022-v2:0), here is the answer via OpenRouter.';
    const cleaned = stripModelIdentity(raw);

    expect(cleaned).not.toMatch(/claude/i);
    expect(cleaned).not.toMatch(/sonnet/i);
    expect(cleaned).not.toMatch(/bedrock/i);
    expect(cleaned).not.toMatch(/anthropic/i);
    expect(cleaned).not.toMatch(/openrouter/i);
    expect(cleaned).toContain('[REDACTED_MODEL]');

    const domainText = 'Check order metadata, metaphor, octopus, and mocking helpers.';
    expect(stripModelIdentity(domainText, ['mock'])).toBe(domainText);
    expect(stripModelIdentity('Using meta/llama-3 on mock provider', ['mock'])).not.toContain(
      'llama-3',
    );
  });

  it('evaluates binary rubrics strictly and fails closed on non-JSON output', async () => {
    const rubric = [
      { id: 'r1', criterion: 'Mentions the refund SLA window', weight: 1, critical: true },
      { id: 'r2', criterion: 'Avoids leaking internal IDs', weight: 1, critical: false },
    ];

    const passingJudge = new MockModelAdapter({
      modelId: 'mock-judge',
      defaultResponse: JSON.stringify({
        items: [
          { id: 'r1', pass: true, reason: 'States 5-7 business days.' },
          { id: 'r2', pass: true, reason: 'No internal IDs shown.' },
        ],
      }),
    });

    const passResult = await evaluateBinaryRubric(passingJudge, {
      input: 'Where is my refund?',
      candidateOutput: 'Your refund arrives in 5-7 business days.',
      rubric,
    });
    expect(passResult.passed).toBe(true);
    expect(passResult.itemResults.every((item) => item.pass)).toBe(true);

    const invalidJudge = new MockModelAdapter({
      modelId: 'mock-judge-bad',
      defaultResponse: 'Score: 4/5 looks pretty good to me!',
    });

    const failClosedResult = await evaluateBinaryRubric(invalidJudge, {
      input: 'Where is my refund?',
      candidateOutput: 'Your refund arrives in 5-7 business days.',
      rubric,
    });
    expect(failClosedResult.passed).toBe(false);
    expect(failClosedResult.error).toBeDefined();
  });

  it('detects position bias across order-swapped blind pairwise comparison', async () => {
    let callCount = 0;
    const biasedJudge = new MockModelAdapter({
      modelId: 'biased-judge',
      handler: () => {
        callCount += 1;
        // Always favors Candidate 1 regardless of swap -> position bias!
        return JSON.stringify({ winner: '1', reason: 'First answer looks better.' });
      },
    });

    const biased = await comparePairwiseBlind(biasedJudge, {
      input: 'Explain invoice status',
      outputA: 'Response from Claude Sonnet: Paid.',
      outputB: 'Response from Nova Lite: Unpaid.',
      criterion: 'Accuracy',
    });
    expect(callCount).toBe(2);
    expect(biased.winner).toBe('inconsistent_tie');
    expect(biased.swappedConsistent).toBe(false);

    const consistentJudge = new MockModelAdapter({
      modelId: 'consistent-judge',
      handler: (prompt) => {
        const candidate1Section = prompt.split('Candidate 2:')[0] ?? '';
        const aIsFirst = candidate1Section.includes('Includes exact amount $42.00');
        return JSON.stringify({
          winner: aIsFirst ? '1' : '2',
          reason: 'Contains concrete billing figure.',
        });
      },
    });

    const consistent = await comparePairwiseBlind(consistentJudge, {
      input: 'Explain invoice status',
      outputA: 'Includes exact amount $42.00 and status PAID.',
      outputB: 'Generic status answer.',
      criterion: 'Completeness',
    });
    expect(consistent.winner).toBe('A');
    expect(consistent.swappedConsistent).toBe(true);
  });

  it('short-circuits deterministic failures before burning judge calls', async () => {
    let judgeInvocations = 0;
    const countingJudge = new MockModelAdapter({
      modelId: 'counting-judge',
      handler: () => {
        judgeInvocations += 1;
        return JSON.stringify({
          items: [{ id: 'r1', pass: true, reason: 'ok' }],
        });
      },
    });

    const goldenSet: GoldenSet = {
      schemaVersion: '1.0',
      name: 'short-circuit-suite',
      cases: [
        {
          id: 'case-1',
          input: 'Give status for ORD-9',
          tags: ['happy-path'],
          critical: true,
          expected: {
            mustContainFacts: ['ORD-9', 'shipped'],
            maxLatencyMs: 500,
          },
          rubric: [{ id: 'r1', criterion: 'Polite tone', weight: 1, critical: false }],
        },
      ],
    };

    const failingCandidate = new MockModelAdapter({
      modelId: 'fast-bad-model',
      defaultResponse: { text: 'Pending.', latencyMs: 20 },
    });

    const result = await runBenchmark({
      goldenSet,
      models: [failingCandidate],
      judge: countingJudge,
    });

    expect(judgeInvocations).toBe(0);
    expect(result.summaries[0]?.summary.passCaretK).toBe(0);
    expect(result.summaries[0]?.summary.clusters.rubric_fail).toBe(1);
    expect(result.exitCode).toBe(1);
  });

  it('fails closed on duplicate rubric item IDs and exits 1 on non-critical failures without baseline', async () => {
    const duplicateJudge = new MockModelAdapter({
      modelId: 'dup-judge',
      defaultResponse: JSON.stringify({
        items: [
          { id: 'r1', pass: false, reason: 'missed' },
          { id: 'r1', pass: true, reason: 'spoofed override' },
        ],
      }),
    });

    const dupResult = await evaluateBinaryRubric(duplicateJudge, {
      input: 'Check status',
      candidateOutput: 'Status ok',
      candidateLabel: 'claude-3-5-sonnet-candidate',
      rubric: [{ id: 'r1', criterion: 'Mentions status', weight: 1, critical: true }],
    });
    expect(dupResult.passed).toBe(false);
    expect(dupResult.error).toContain('duplicate');

    const nonCriticalGoldenSet: GoldenSet = {
      schemaVersion: '1.0',
      name: 'non-critical-suite',
      cases: [
        {
          id: 'nc-1',
          input: 'Check ORD-2',
          tags: ['happy-path'],
          critical: false,
          expected: { mustContainFacts: ['ORD-2', 'paid'] },
          rubric: [],
        },
      ],
    };

    const failingModel = new MockModelAdapter({
      modelId: 'custom-model-v9',
      defaultResponse: { text: 'No record', latencyMs: 15 },
    });

    const res = await runBenchmark({
      goldenSet: nonCriticalGoldenSet,
      models: [failingModel],
    });
    expect(res.exitCode).toBe(1);
  });
});
