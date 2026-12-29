import { realpathSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  EXIT_HARNESS_ERROR,
  EXIT_PASS,
  GateError,
  type GateExitCode,
  type GoldenCase,
  formatTerminalReport,
  parseGoldenSet,
} from '@gate/core';
import { MockModelAdapter } from './adapters/mock.js';
import { formatArenaTable, runPairwiseArena } from './arena.js';
import {
  evaluateJudgeCalibration,
  formatCalibrationReport,
  parseCalibrationSet,
} from './calibration.js';
import { assertReviewedCases, draftGoldenCases, importFailedTracesToGoldenSet } from './dataset.js';
import { formatParetoTable } from './pareto.js';
import { estimateCostUsd } from './pricing.js';
import { runBenchmark } from './runner.js';

export interface CliIo {
  stdout?: ((text: string) => void) | undefined;
  stderr?: ((text: string) => void) | undefined;
}

const HELP_TEXT = [
  'Usage:',
  '  gate-bench run --golden-set <path> [--baseline <path>] [--mock] [--trials <n>] [--require-reviewed] [--json]',
  '  gate-bench calibrate --calibration-set <path> [--min-agreement <0..1>] [--min-kappa <-1..1>] [--mock] [--json]',
  '  gate-bench arena --golden-set <path> --criterion "<text>" [--mock] [--seed <n>] [--json]',
  '  gate-bench dataset generate --spec <path> --count <n> --out <path> [--suite-name <name>] [--mock]',
  '  gate-bench dataset import-traces --input <jsonl> --out <path> [--suite-name <name>] [--max-cases <n>]',
  '',
  'Options:',
  '  --golden-set <path>       Path to Golden Set JSON (schemaVersion "1.0")',
  '  --calibration-set <path>  Path to human-labeled CalibrationSet JSON',
  '  --criterion <text>        Pairwise arena judging criterion',
  '  --seed <n>                Deterministic bootstrap seed for arena CIs (default: 42)',
  '  --baseline <path>         Optional EvalSummary baseline JSON to gate against',
  '  --spec <path>             Path to spec/policy markdown or text file for dataset generation',
  '  --count <n>               Number of candidate cases to draft (1..500)',
  '  --input <path>            Path to JSONL trace file for dataset import-traces',
  '  --out <path>              Output path for generated/imported Golden Set JSON',
  '  --suite-name <name>       Suite name for generated/imported Golden Set',
  '  --max-cases <n>           Max deduplicated failed traces to import (default: 100)',
  '  --require-reviewed        Fail with exit code 1 if any case has reviewed === false',
  '  --mock                    Run offline using deterministic MockModelAdapters',
  '  --trials <n>              Trials per case for pass^k / pass@k evaluation (default: 1)',
  '  --min-agreement <0..1>    Minimum judge/human exact agreement (default: 0.85)',
  '  --min-kappa <-1..1>       Minimum Cohen kappa score (default: 0.7)',
  '  --json                    Output machine-readable JSON instead of terminal tables',
  '  -h, --help                Show this help message',
].join('\n');

async function loadJsonFile(
  filePath: string,
  missingCode: 'GATE_SCHEMA_INVALID' | 'GATE_BASELINE_MISSING',
): Promise<unknown> {
  let rawText: string;
  try {
    rawText = await readFile(filePath, 'utf8');
  } catch (err) {
    throw new GateError(
      missingCode,
      EXIT_HARNESS_ERROR,
      `Unable to read JSON file "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
      { filePath },
      { cause: err },
    );
  }

  try {
    return JSON.parse(rawText) as unknown;
  } catch (err) {
    throw new GateError(
      missingCode === 'GATE_BASELINE_MISSING' ? 'GATE_BASELINE_INVALID' : 'GATE_SCHEMA_INVALID',
      EXIT_HARNESS_ERROR,
      `Invalid JSON in "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
      { filePath },
      { cause: err },
    );
  }
}

function buildOfflineMockAdapters(cases: readonly GoldenCase[]): MockModelAdapter[] {
  const buildFactText = (goldenCase: GoldenCase, includeAllFacts: boolean): string => {
    const facts = goldenCase.expected?.mustContainFacts ?? ['verified'];
    const selected = includeAllFacts ? facts : facts.slice(0, Math.max(0, facts.length - 1));
    return `Result (${goldenCase.id}): ${selected.join(', ')}`;
  };

  const makeHandler =
    (
      modelId: string,
      opts: {
        dropLastFact?: boolean;
        latencyMs: number;
        inputTokens: number;
        outputTokens: number;
      },
    ) =>
    (prompt: string) => {
      const matched =
        cases.find((c) => {
          const serialized =
            typeof c.input === 'string' ? c.input : (JSON.stringify(c.input) ?? '');
          return serialized === prompt;
        }) ??
        cases.find((c) => prompt.includes(c.id)) ??
        cases[0];

      const text =
        matched !== undefined ? buildFactText(matched, !(opts.dropLastFact ?? false)) : 'verified';
      const toolCalls = matched?.expected?.requiredTools?.map((name) => ({ name, args: {} }));

      return {
        text,
        ...(toolCalls !== undefined && toolCalls.length > 0 ? { toolCalls } : {}),
        usage: {
          inputTokens: opts.inputTokens,
          outputTokens: opts.outputTokens,
          estimatedCostUsd: estimateCostUsd(modelId, opts.inputTokens, opts.outputTokens),
        },
        latencyMs: opts.latencyMs,
      };
    };

  return [
    new MockModelAdapter({
      modelId: 'amazon.nova-lite-v1:0',
      provider: 'bedrock',
      handler: makeHandler('amazon.nova-lite-v1:0', {
        dropLastFact: true,
        latencyMs: 140,
        inputTokens: 300,
        outputTokens: 80,
      }),
    }),
    new MockModelAdapter({
      modelId: 'anthropic.claude-3-5-haiku-20241022-v1:0',
      provider: 'bedrock',
      handler: makeHandler('anthropic.claude-3-5-haiku-20241022-v1:0', {
        latencyMs: 260,
        inputTokens: 450,
        outputTokens: 140,
      }),
    }),
    new MockModelAdapter({
      modelId: 'anthropic.claude-3-5-sonnet-20241022-v2:0',
      provider: 'bedrock',
      handler: makeHandler('anthropic.claude-3-5-sonnet-20241022-v2:0', {
        latencyMs: 680,
        inputTokens: 600,
        outputTokens: 220,
      }),
    }),
  ];
}

function parseFiniteCliNumber(raw: string, flagName: string): number {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new GateError(
      'GATE_SCHEMA_INVALID',
      EXIT_HARNESS_ERROR,
      `Invalid ${flagName} value "${raw}". Expected a finite number.`,
    );
  }
  const value = Number(trimmed);
  if (!Number.isFinite(value)) {
    throw new GateError(
      'GATE_SCHEMA_INVALID',
      EXIT_HARNESS_ERROR,
      `Invalid ${flagName} value "${raw}". Expected a finite number.`,
    );
  }
  return value;
}

export async function runCli(argv: readonly string[], io: CliIo = {}): Promise<GateExitCode> {
  const out = io.stdout ?? ((line: string) => console.log(line));
  const errOut = io.stderr ?? ((line: string) => console.error(line));

  try {
    const parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        'golden-set': { type: 'string' },
        'calibration-set': { type: 'string' },
        criterion: { type: 'string' },
        seed: { type: 'string' },
        baseline: { type: 'string' },
        spec: { type: 'string' },
        count: { type: 'string' },
        input: { type: 'string' },
        out: { type: 'string' },
        'suite-name': { type: 'string' },
        'max-cases': { type: 'string' },
        'require-reviewed': { type: 'boolean', default: false },
        mock: { type: 'boolean', default: false },
        trials: { type: 'string' },
        'min-agreement': { type: 'string' },
        'min-kappa': { type: 'string' },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });

    if (parsed.values.help || parsed.positionals[0] === 'help') {
      out(HELP_TEXT);
      return EXIT_PASS;
    }

    const subcommand = parsed.positionals[0];
    if (subcommand === 'calibrate') {
      const calPath = parsed.values['calibration-set'];
      if (calPath === undefined || calPath.trim().length === 0) {
        throw new GateError(
          'GATE_SCHEMA_INVALID',
          EXIT_HARNESS_ERROR,
          'Missing required option --calibration-set <path>',
        );
      }
      if (!parsed.values.mock) {
        throw new GateError(
          'GATE_BENCH_AUTH_MISSING',
          EXIT_HARNESS_ERROR,
          'Live judge calibration requires explicit adapter configuration or --mock for offline mode.',
        );
      }
      const rawCal = await loadJsonFile(calPath, 'GATE_SCHEMA_INVALID');
      const calSet = parseCalibrationSet(rawCal);
      const minAgreement =
        parsed.values['min-agreement'] !== undefined
          ? parseFiniteCliNumber(parsed.values['min-agreement'], '--min-agreement')
          : undefined;
      const minKappa =
        parsed.values['min-kappa'] !== undefined
          ? parseFiniteCliNumber(parsed.values['min-kappa'], '--min-kappa')
          : undefined;

      const mockJudge = new MockModelAdapter({
        modelId: calSet.judgeModelId,
        provider: 'mock',
        handler: (prompt) => {
          const matched = calSet.cases.find((c) => prompt.includes(c.candidateOutput));
          const pass = matched?.humanVerdict ?? false;
          const items = (matched?.rubric ?? []).map((item) => ({
            id: item.id,
            pass,
            reason: pass ? 'Matches human label' : 'Failed rubric criterion',
          }));
          return JSON.stringify({ items });
        },
      });
      const calResult = await evaluateJudgeCalibration(mockJudge, calSet, {
        ...(minAgreement !== undefined ? { minAgreement } : {}),
        ...(minKappa !== undefined ? { minKappa } : {}),
      });
      if (parsed.values.json) {
        out(JSON.stringify(calResult, null, 2));
      } else {
        out(formatCalibrationReport(calResult));
      }
      return calResult.exitCode;
    }

    if (subcommand === 'arena') {
      const goldenPath = parsed.values['golden-set'];
      const criterion = parsed.values.criterion;
      if (goldenPath === undefined || goldenPath.trim().length === 0) {
        throw new GateError(
          'GATE_SCHEMA_INVALID',
          EXIT_HARNESS_ERROR,
          'Missing required option --golden-set <path>',
        );
      }
      if (criterion === undefined || criterion.trim().length === 0) {
        throw new GateError(
          'GATE_SCHEMA_INVALID',
          EXIT_HARNESS_ERROR,
          'Missing required option --criterion "<text>"',
        );
      }
      if (!parsed.values.mock) {
        throw new GateError(
          'GATE_BENCH_AUTH_MISSING',
          EXIT_HARNESS_ERROR,
          'Live pairwise arena requires explicit adapter configuration or --mock for offline mode.',
        );
      }
      const rawGolden = await loadJsonFile(goldenPath, 'GATE_SCHEMA_INVALID');
      const goldenSet = parseGoldenSet(rawGolden);
      const seed =
        parsed.values.seed !== undefined && /^-?\d+$/.test(parsed.values.seed.trim())
          ? Number.parseInt(parsed.values.seed.trim(), 10)
          : undefined;
      if (parsed.values.seed !== undefined && seed === undefined) {
        throw new GateError(
          'GATE_SCHEMA_INVALID',
          EXIT_HARNESS_ERROR,
          `Invalid --seed value "${parsed.values.seed}". Expected an integer.`,
        );
      }
      const models = buildOfflineMockAdapters(goldenSet.cases);
      const mockJudge = new MockModelAdapter({
        modelId: 'mock-arena-judge',
        provider: 'mock',
        handler: (prompt) => {
          const parts = prompt.split('Candidate 2:');
          const c1 = parts[0]?.split('Candidate 1:')[1] ?? '';
          const c2 = parts[1] ?? '';
          const winner = c1.length > c2.length ? '1' : c2.length > c1.length ? '2' : 'tie';
          return JSON.stringify({ winner, reason: 'Offline mock comparison' });
        },
      });
      const arenaResult = await runPairwiseArena({
        goldenSet,
        models,
        judge: mockJudge,
        criterion,
        ...(seed !== undefined ? { seed } : {}),
      });
      if (parsed.values.json) {
        out(JSON.stringify(arenaResult, null, 2));
      } else {
        out(formatArenaTable(arenaResult.rankings));
      }
      return EXIT_PASS;
    }

    if (subcommand === 'dataset') {
      const action = parsed.positionals[1];
      const outPath = parsed.values.out;
      if (outPath === undefined || outPath.trim().length === 0) {
        throw new GateError(
          'GATE_SCHEMA_INVALID',
          EXIT_HARNESS_ERROR,
          'Missing required option --out <path>',
        );
      }

      if (action === 'generate') {
        const specPath = parsed.values.spec;
        const countRaw = parsed.values.count;
        if (specPath === undefined || specPath.trim().length === 0) {
          throw new GateError(
            'GATE_SCHEMA_INVALID',
            EXIT_HARNESS_ERROR,
            'Missing required option --spec <path>',
          );
        }
        if (countRaw === undefined || !/^[1-9]\d*$/.test(countRaw.trim())) {
          throw new GateError(
            'GATE_SCHEMA_INVALID',
            EXIT_HARNESS_ERROR,
            `Invalid or missing --count value "${countRaw ?? ''}". Expected a positive integer.`,
          );
        }
        if (!parsed.values.mock) {
          throw new GateError(
            'GATE_BENCH_AUTH_MISSING',
            EXIT_HARNESS_ERROR,
            'Live dataset drafting requires explicit adapter configuration or --mock for offline mode.',
          );
        }
        const count = Number.parseInt(countRaw.trim(), 10);
        const specText = await readFile(specPath, 'utf8');
        const suiteName = parsed.values['suite-name']?.trim() || 'drafted-golden-set';
        const tags = ['happy-path', 'adversarial', 'pii-heavy'] as const;
        const mockDraftAdapter = new MockModelAdapter({
          modelId: 'mock-dataset-drafter',
          provider: 'mock',
          handler: () => {
            const generated = Array.from({ length: count }, (_, idx) => {
              const tag = tags[idx % tags.length] ?? 'happy-path';
              return {
                id: `draft-${String(idx + 1)}`,
                input: `Drafted ${tag} prompt #${String(idx + 1)}`,
                tags: [tag],
                critical: tag !== 'happy-path',
                rubric: [],
              };
            });
            return JSON.stringify(generated);
          },
        });
        const drafted = await draftGoldenCases(mockDraftAdapter, {
          specText,
          count,
          suiteName,
        });
        await mkdir(dirname(outPath), { recursive: true });
        await writeFile(outPath, `${JSON.stringify(drafted, null, 2)}\n`, 'utf8');
        out(
          `Wrote ${String(drafted.cases.length)} drafted case(s) (reviewed: false) to ${outPath}`,
        );
        return EXIT_PASS;
      }

      if (action === 'import-traces') {
        const inputPath = parsed.values.input;
        if (inputPath === undefined || inputPath.trim().length === 0) {
          throw new GateError(
            'GATE_SCHEMA_INVALID',
            EXIT_HARNESS_ERROR,
            'Missing required option --input <jsonl>',
          );
        }
        let maxCases: number | undefined;
        if (parsed.values['max-cases'] !== undefined) {
          const rawMax = parsed.values['max-cases'].trim();
          if (!/^[1-9]\d*$/.test(rawMax)) {
            throw new GateError(
              'GATE_SCHEMA_INVALID',
              EXIT_HARNESS_ERROR,
              `Invalid --max-cases value "${parsed.values['max-cases']}". Expected a positive integer.`,
            );
          }
          maxCases = Number.parseInt(rawMax, 10);
        }
        const jsonlText = await readFile(inputPath, 'utf8');
        const suiteName = parsed.values['suite-name']?.trim() || 'imported-failed-traces';
        const imported = importFailedTracesToGoldenSet(jsonlText, {
          suiteName,
          ...(maxCases !== undefined ? { maxCases } : {}),
        });
        await mkdir(dirname(outPath), { recursive: true });
        await writeFile(outPath, `${JSON.stringify(imported, null, 2)}\n`, 'utf8');
        out(
          `Wrote ${String(imported.cases.length)} imported failed trace case(s) (reviewed: false) to ${outPath}`,
        );
        return EXIT_PASS;
      }

      throw new GateError(
        'GATE_SCHEMA_INVALID',
        EXIT_HARNESS_ERROR,
        `Unknown dataset action "${action ?? ''}". Expected "generate" or "import-traces".`,
      );
    }

    if (subcommand !== 'run') {
      throw new GateError(
        'GATE_SCHEMA_INVALID',
        EXIT_HARNESS_ERROR,
        `Unknown or missing command "${subcommand ?? ''}". Expected "gate-bench run", "gate-bench calibrate", "gate-bench arena", or "gate-bench dataset".`,
      );
    }

    const goldenSetPath = parsed.values['golden-set'];
    if (goldenSetPath === undefined || goldenSetPath.trim().length === 0) {
      throw new GateError(
        'GATE_SCHEMA_INVALID',
        EXIT_HARNESS_ERROR,
        'Missing required option --golden-set <path>',
      );
    }

    if (!parsed.values.mock) {
      throw new GateError(
        'GATE_BENCH_AUTH_MISSING',
        EXIT_HARNESS_ERROR,
        'Live model provider invocation requires explicit adapter configuration or --mock for offline evaluation.',
      );
    }

    const rawGoldenSet = await loadJsonFile(goldenSetPath, 'GATE_SCHEMA_INVALID');
    const validatedGoldenSet = parseGoldenSet(rawGoldenSet);

    if (parsed.values['require-reviewed']) {
      assertReviewedCases(validatedGoldenSet);
    }

    const rawBaseline =
      parsed.values.baseline !== undefined
        ? await loadJsonFile(parsed.values.baseline, 'GATE_BASELINE_MISSING')
        : undefined;

    let trials = 1;
    if (parsed.values.trials !== undefined) {
      const rawTrials = parsed.values.trials.trim();
      if (!/^[1-9]\d*$/.test(rawTrials)) {
        throw new GateError(
          'GATE_SCHEMA_INVALID',
          EXIT_HARNESS_ERROR,
          `Invalid --trials value "${parsed.values.trials}". Expected a positive integer.`,
        );
      }
      trials = Number.parseInt(rawTrials, 10);
    }

    const models = buildOfflineMockAdapters(validatedGoldenSet.cases);
    const result = await runBenchmark({
      goldenSet: validatedGoldenSet,
      models,
      trials,
      primaryModelId: 'anthropic.claude-3-5-haiku-20241022-v1:0',
      ...(rawBaseline !== undefined ? { baseline: rawBaseline } : {}),
    });

    if (parsed.values.json) {
      out(JSON.stringify(result, null, 2));
    } else {
      out(formatParetoTable(result.paretoRows));
      if (result.diff !== undefined) {
        out('');
        out(formatTerminalReport(result.diff, { color: false }));
      }
    }

    return result.exitCode;
  } catch (err) {
    if (err instanceof GateError) {
      errOut(`${err.code}: ${err.message}`);
      return err.exitCode;
    }
    errOut(`gate-bench error: ${err instanceof Error ? err.message : String(err)}`);
    return EXIT_HARNESS_ERROR;
  }
}

function isDirectCliInvocation(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) {
    return false;
  }
  try {
    const resolvedEntry = pathToFileURL(realpathSync(entry)).href;
    return resolvedEntry === import.meta.url;
  } catch {
    return false;
  }
}

if (isDirectCliInvocation()) {
  void runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
