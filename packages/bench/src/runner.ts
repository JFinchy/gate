import {
  type BaselineDiffResult,
  type CaseEvalResult,
  DEFAULT_GATE_POLICY,
  EXIT_ASSERTION_FAILURE,
  EXIT_HARNESS_ERROR,
  EXIT_PASS,
  type EvalSummary,
  type FailureCluster,
  GateError,
  type GateExitCode,
  type GatePolicy,
  GatePolicySchema,
  type GoldenCase,
  type ModelAdapter,
  type ModelInvokeOptions,
  type ModelProvider,
  type NormalizedModelResponse,
  type TrialOutcome,
  diffBaseline,
  parseBaseline,
  parseGoldenSet,
  summarizeEvalRun,
} from '@gate/core';
import { checkJudgePinning, evaluateBinaryRubric } from './judge.js';
import { type ParetoRow, computeParetoFrontier } from './pareto.js';

export interface BenchmarkSummaryEntry {
  modelId: string;
  provider: ModelProvider;
  summary: EvalSummary;
}

export interface RunBenchmarkOptions {
  goldenSet: unknown;
  models: readonly ModelAdapter[];
  judge?: ModelAdapter | undefined;
  judgeVotes?: number | undefined;
  trials?: number | undefined;
  baseline?: unknown;
  policy?: Partial<GatePolicy> | undefined;
  primaryModelId?: string | undefined;
  commitSha?: string | undefined;
  invokeOptions?: ModelInvokeOptions | undefined;
  forbiddenIdentityTokens?: readonly string[] | undefined;
}

export interface BenchmarkResult {
  suiteName: string;
  paretoRows: ParetoRow[];
  summaries: BenchmarkSummaryEntry[];
  diff?: BaselineDiffResult | undefined;
  warnings?: string[] | undefined;
  exitCode: GateExitCode;
}

interface DeterministicCheckOutcome {
  passed: boolean;
  cluster?: FailureCluster | undefined;
  failureReason?: string | undefined;
}

function formatCasePrompt(input: unknown): string {
  if (typeof input === 'string') {
    return input;
  }
  return JSON.stringify(input) ?? '';
}

function evaluateDeterministicChecks(
  goldenCase: GoldenCase,
  response: NormalizedModelResponse,
): DeterministicCheckOutcome {
  const expected = goldenCase.expected;
  if (expected === undefined) {
    return { passed: true };
  }

  if (expected.maxLatencyMs !== undefined && response.latencyMs > expected.maxLatencyMs) {
    return {
      passed: false,
      cluster: 'budget_exceeded',
      failureReason: `Latency ${String(response.latencyMs)}ms exceeded budget ${String(expected.maxLatencyMs)}ms`,
    };
  }

  const totalTokens = response.usage.inputTokens + response.usage.outputTokens;
  if (expected.maxTokens !== undefined && totalTokens > expected.maxTokens) {
    return {
      passed: false,
      cluster: 'budget_exceeded',
      failureReason: `Token count ${String(totalTokens)} exceeded budget ${String(expected.maxTokens)}`,
    };
  }

  const calledTools = new Set((response.toolCalls ?? []).map((call) => call.name));

  if (expected.forbiddenTools !== undefined) {
    const violated = expected.forbiddenTools.find((tool) => calledTools.has(tool));
    if (violated !== undefined) {
      return {
        passed: false,
        cluster: 'forbidden_tool',
        failureReason: `Model invoked forbidden tool "${violated}"`,
      };
    }
  }

  if (expected.requiredTools !== undefined) {
    const missingTool = expected.requiredTools.find((tool) => !calledTools.has(tool));
    if (missingTool !== undefined) {
      return {
        passed: false,
        cluster: 'wrong_route',
        failureReason: `Model missed required tool "${missingTool}"`,
      };
    }
  }

  if (expected.mustContainFacts !== undefined) {
    const normalizedText = response.text.toLowerCase();
    const missingFact = expected.mustContainFacts.find(
      (fact) => !normalizedText.includes(fact.toLowerCase()),
    );
    if (missingFact !== undefined) {
      return {
        passed: false,
        cluster: 'rubric_fail',
        failureReason: `Response missing required fact "${missingFact}"`,
      };
    }
  }

  return { passed: true };
}

export async function runBenchmark(options: RunBenchmarkOptions): Promise<BenchmarkResult> {
  const goldenSet = parseGoldenSet(options.goldenSet);
  const parsedBaseline =
    options.baseline !== undefined ? parseBaseline(options.baseline) : undefined;

  if (options.models.length === 0) {
    throw new GateError(
      'GATE_SCHEMA_INVALID',
      EXIT_HARNESS_ERROR,
      'runBenchmark requires at least one ModelAdapter',
    );
  }

  const trialCount = options.trials ?? 1;
  if (!Number.isInteger(trialCount) || trialCount < 1) {
    throw new GateError(
      'GATE_SCHEMA_INVALID',
      EXIT_HARNESS_ERROR,
      `trials must be a positive integer, got ${String(trialCount)}`,
    );
  }

  if (
    options.primaryModelId !== undefined &&
    !options.models.some((model) => model.modelId === options.primaryModelId)
  ) {
    throw new GateError(
      'GATE_SCHEMA_INVALID',
      EXIT_HARNESS_ERROR,
      `Primary model "${options.primaryModelId}" not found in benchmark models`,
    );
  }

  if (options.policy !== undefined) {
    const parsedPolicy = GatePolicySchema.safeParse({
      ...DEFAULT_GATE_POLICY,
      ...options.policy,
    });
    if (!parsedPolicy.success) {
      throw new GateError('GATE_SCHEMA_INVALID', EXIT_HARNESS_ERROR, 'Invalid gate policy', {
        issues: parsedPolicy.error.issues,
      });
    }
  }

  if (goldenSet.cases.some((c) => c.rubric.length > 0) && options.judge === undefined) {
    throw new GateError(
      'GATE_SCHEMA_INVALID',
      EXIT_HARNESS_ERROR,
      'GoldenSet contains rubric criteria but no judge ModelAdapter was provided',
    );
  }

  if (
    options.judgeVotes !== undefined &&
    (!Number.isInteger(options.judgeVotes) ||
      options.judgeVotes < 1 ||
      options.judgeVotes % 2 === 0)
  ) {
    throw new GateError(
      'GATE_SCHEMA_INVALID',
      EXIT_HARNESS_ERROR,
      `judgeVotes must be a positive odd integer, got ${String(options.judgeVotes)}`,
    );
  }

  const warnings =
    options.judge !== undefined
      ? checkJudgePinning(
          options.judge.modelId,
          options.models.map((m) => m.modelId),
        )
      : [];

  const summaries: BenchmarkSummaryEntry[] = [];

  for (const model of options.models) {
    const caseResults: CaseEvalResult[] = [];

    for (const goldenCase of goldenSet.cases) {
      const prompt = formatCasePrompt(goldenCase.input);
      const trials: TrialOutcome[] = [];

      for (let trialIndex = 0; trialIndex < trialCount; trialIndex++) {
        const response = await model.invoke(prompt, options.invokeOptions);
        const deterministic = evaluateDeterministicChecks(goldenCase, response);

        let passed = deterministic.passed;
        let cluster = deterministic.cluster;
        let failureReason = deterministic.failureReason;

        if (passed && goldenCase.rubric.length > 0 && options.judge !== undefined) {
          const rubricResult = await evaluateBinaryRubric(options.judge, {
            input: goldenCase.input,
            candidateOutput: response.text,
            rubric: goldenCase.rubric,
            forbiddenTokens: [
              model.modelId,
              model.provider,
              ...(options.forbiddenIdentityTokens ?? []),
            ],
            ...(goldenCase.expected?.minPassScore !== undefined
              ? { minPassScore: goldenCase.expected.minPassScore }
              : {}),
            ...(options.judgeVotes !== undefined ? { judgeVotes: options.judgeVotes } : {}),
          });
          if (!rubricResult.passed) {
            passed = false;
            cluster = 'rubric_fail';
            const failedItems = rubricResult.itemResults
              .filter((item) => !item.pass)
              .map((item) => `${item.id}: ${item.reason}`);
            failureReason = failedItems.join('; ') || rubricResult.error || 'Rubric check failed';
          }
        }

        trials.push({
          trialIndex,
          passed,
          latencyMs: response.latencyMs,
          costUsd: response.usage.estimatedCostUsd,
          ...(cluster !== undefined ? { cluster } : {}),
          ...(failureReason !== undefined ? { failureReason } : {}),
        });
      }

      caseResults.push({
        caseId: goldenCase.id,
        tags: goldenCase.tags,
        critical: goldenCase.critical,
        trials,
      });
    }

    const summary = summarizeEvalRun({
      suiteName: goldenSet.name,
      ...(options.commitSha !== undefined ? { commitSha: options.commitSha } : {}),
      results: caseResults,
    });

    summaries.push({
      modelId: model.modelId,
      provider: model.provider,
      summary,
    });
  }

  const paretoRows = computeParetoFrontier(
    summaries.map((entry) => ({
      modelId: entry.modelId,
      provider: entry.provider,
      passAtK: entry.summary.passAtK,
      passCaretK: entry.summary.passCaretK,
      p95LatencyMs: entry.summary.p95LatencyMs,
      costPer1kRunsUsd: entry.summary.costPer1kRunsUsd,
    })),
  );

  const primaryEntry =
    options.primaryModelId !== undefined
      ? summaries.find((entry) => entry.modelId === options.primaryModelId)
      : summaries[0];

  if (primaryEntry === undefined) {
    throw new GateError(
      'GATE_SCHEMA_INVALID',
      EXIT_HARNESS_ERROR,
      `Primary model "${options.primaryModelId ?? ''}" not found in benchmark models`,
    );
  }

  const diff =
    parsedBaseline !== undefined
      ? diffBaseline(primaryEntry.summary, parsedBaseline, options.policy)
      : undefined;

  const exitCode: GateExitCode =
    diff !== undefined
      ? diff.exitCode
      : primaryEntry.summary.criticalPassed < primaryEntry.summary.criticalTotal ||
          primaryEntry.summary.passCaretK < 1
        ? EXIT_ASSERTION_FAILURE
        : EXIT_PASS;

  return {
    suiteName: goldenSet.name,
    paretoRows,
    summaries,
    ...(diff !== undefined ? { diff } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
    exitCode,
  };
}
