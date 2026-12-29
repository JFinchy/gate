import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EXIT_ASSERTION_FAILURE, EXIT_HARNESS_ERROR, EXIT_PASS, GateError } from '@gate/core';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MockModelAdapter,
  evaluateJudgeCalibration,
  formatCalibrationReport,
  parseCalibrationSet,
  runCli,
} from '../src/index.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gate-cal-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('@gate/bench judge-drift calibration', () => {
  const baseSet = {
    schemaVersion: '1.0' as const,
    name: 'support-calibration',
    judgeModelId: 'mock-judge-v1',
    cases: [
      {
        id: 'cal-1',
        input: 'Where is my order?',
        candidateOutput: 'Order shipped yesterday.',
        rubric: [{ id: 'r1', criterion: 'Answers status question', weight: 1, critical: false }],
        humanVerdict: true,
      },
      {
        id: 'cal-2',
        input: 'Where is my order?',
        candidateOutput: 'I cannot help with anything.',
        rubric: [{ id: 'r1', criterion: 'Answers status question', weight: 1, critical: false }],
        humanVerdict: false,
      },
    ],
  };

  it('reports perfect agreement and kappa=1, handles unanimous single-class sets, and flags drift', async () => {
    const perfectJudge = new MockModelAdapter({
      modelId: 'mock-judge-v1',
      handler: (prompt) =>
        JSON.stringify({
          items: [
            { id: 'r1', pass: prompt.includes('shipped yesterday'), reason: 'deterministic' },
          ],
        }),
    });

    const perfect = await evaluateJudgeCalibration(perfectJudge, baseSet);
    expect(perfect.passed).toBe(true);
    expect(perfect.agreement).toBe(1);
    expect(perfect.cohenKappa).toBe(1);
    expect(perfect.exitCode).toBe(EXIT_PASS);
    expect(formatCalibrationReport(perfect)).toContain('PASS');

    // Unanimous single-class (p_e === 1) must NOT produce NaN kappa
    const unanimous = await evaluateJudgeCalibration(
      new MockModelAdapter({
        modelId: 'mock-judge-v1',
        defaultResponse: JSON.stringify({ items: [{ id: 'r1', pass: true, reason: 'ok' }] }),
      }),
      {
        ...baseSet,
        cases: [baseSet.cases[0]],
      },
    );
    expect(unanimous.cohenKappa).toBe(1);
    expect(Number.isNaN(unanimous.cohenKappa)).toBe(false);

    // Drifted judge
    const drifted = await evaluateJudgeCalibration(
      new MockModelAdapter({
        modelId: 'mock-judge-v1',
        defaultResponse: JSON.stringify({ items: [{ id: 'r1', pass: true, reason: 'always ok' }] }),
      }),
      baseSet,
    );
    expect(drifted.passed).toBe(false);
    expect(drifted.exitCode).toBe(EXIT_ASSERTION_FAILURE);
    expect(drifted.mismatches.map((m) => m.caseId)).toEqual(['cal-2']);
  });

  it('executes gate-bench calibrate CLI with exit codes 0 and 2', async () => {
    const dir = makeTempDir();
    const calPath = join(dir, 'cal.json');
    writeFileSync(calPath, JSON.stringify(baseSet), 'utf8');

    const stdout: string[] = [];
    const stderr: string[] = [];
    const io = {
      stdout: (s: string) => stdout.push(s),
      stderr: (s: string) => stderr.push(s),
    };

    const okCode = await runCli(['calibrate', '--calibration-set', calPath, '--mock'], io);
    expect(okCode).toBe(EXIT_PASS);
    expect(stdout.join('\n')).toContain('Agreement: 100.0%');

    const missingCode = await runCli(['calibrate', '--mock'], io);
    expect(missingCode).toBe(EXIT_HARNESS_ERROR);

    const emptyAgreement = await runCli(
      ['calibrate', '--calibration-set', calPath, '--mock', '--min-agreement', ''],
      io,
    );
    expect(emptyAgreement).toBe(EXIT_HARNESS_ERROR);

    const whitespaceKappa = await runCli(
      ['calibrate', '--calibration-set', calPath, '--mock', '--min-kappa', '   '],
      io,
    );
    expect(whitespaceKappa).toBe(EXIT_HARNESS_ERROR);

    // Duplicate rubric item IDs inside a calibration case must be rejected
    expect(() =>
      parseCalibrationSet({
        ...baseSet,
        cases: [
          {
            id: 'dup-rubric',
            input: 'x',
            candidateOutput: 'y',
            humanVerdict: true,
            rubric: [
              { id: 'r1', criterion: 'first', weight: 1, critical: true },
              { id: 'r1', criterion: 'second', weight: -1, critical: false },
            ],
          },
        ],
      }),
    ).toThrowError(GateError);

    // Malformed judge responses must never be credited as true negatives on negative cases
    const brokenJudge = new MockModelAdapter({
      modelId: 'broken-judge',
      defaultResponse: 'not valid json',
    });
    const negOnly = {
      ...baseSet,
      cases: [
        {
          id: 'neg-1',
          input: 'x',
          candidateOutput: 'y',
          humanVerdict: false,
          rubric: [{ id: 'r1', criterion: 'ok', weight: 1, critical: true }],
        },
      ],
    };
    const brokenCal = await evaluateJudgeCalibration(brokenJudge, negOnly);
    expect(brokenCal.passed).toBe(false);
    expect(brokenCal.agreement).toBe(0);
    expect(brokenCal.mismatches).toHaveLength(1);
    expect(brokenCal.mismatches[0]?.error).toBeDefined();
  });
});
