import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  type BenchmarkResult,
  MockModelAdapter,
  estimateCostUsd,
  formatParetoTable,
  runBenchmark,
} from '@gate/bench';
import {
  type GateExitCode,
  type GoldenCase,
  formatTerminalReport,
  parseBaseline,
  parseGoldenSet,
} from '@gate/core';
import { type DagTrace, injectNodeFailure } from '@gate/dag';
import { type FuzzReport, createMcpHarness, fuzzTool, scanPromptInjection } from '@gate/mcp';
import { runOrderSupportDag } from './order-dag.js';
import { orderPiiFence } from './schemas.js';

const demoDir = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const tsxCli = require.resolve('tsx/cli');

export interface DemoRunReport {
  mcp: {
    fuzzReport: FuzzReport;
    injectionCount: number;
  };
  pii: {
    redactedName: string;
    redactedEmail: string;
    rehydratedText: string;
    durationMs: number;
  };
  dag: {
    trace: DagTrace;
  };
  bench: BenchmarkResult;
  elapsedMs: number;
}

function buildMockBedrockAdapters(cases: readonly GoldenCase[]): MockModelAdapter[] {
  const buildHandler =
    (
      modelId: string,
      opts: {
        dropCaseIds?: readonly string[];
        latencyMs: number;
        inputTokens: number;
        outputTokens: number;
      },
    ) =>
    (prompt: string) => {
      const matched =
        cases.find((goldenCase) => {
          const serialized =
            typeof goldenCase.input === 'string'
              ? goldenCase.input
              : JSON.stringify(goldenCase.input);
          return serialized === prompt;
        }) ?? cases[0];

      const shouldDrop = matched !== undefined && (opts.dropCaseIds ?? []).includes(matched.id);
      const facts = matched?.expected?.mustContainFacts ?? [];
      const selectedFacts = shouldDrop ? facts.slice(0, Math.max(0, facts.length - 1)) : facts;

      return {
        text: `Support response (${matched?.id ?? 'unknown'}): ${selectedFacts.join(' | ')}`,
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
      handler: buildHandler('amazon.nova-lite-v1:0', {
        dropCaseIds: ['os-06', 'os-09'],
        latencyMs: 110,
        inputTokens: 350,
        outputTokens: 100,
      }),
    }),
    new MockModelAdapter({
      modelId: 'anthropic.claude-3-5-haiku-20241022-v1:0',
      provider: 'bedrock',
      handler: buildHandler('anthropic.claude-3-5-haiku-20241022-v1:0', {
        latencyMs: 240,
        inputTokens: 500,
        outputTokens: 150,
      }),
    }),
    new MockModelAdapter({
      modelId: 'anthropic.claude-3-5-sonnet-20241022-v2:0',
      provider: 'bedrock',
      handler: buildHandler('anthropic.claude-3-5-sonnet-20241022-v2:0', {
        latencyMs: 640,
        inputTokens: 650,
        outputTokens: 250,
      }),
    }),
  ];
}

export async function runOrderSupportDemo(
  options: { silent?: boolean | undefined } = {},
): Promise<DemoRunReport> {
  const startMs = performance.now();
  const log = options.silent ? () => {} : (line: string) => console.log(line);

  // 1. @gate/mcp: fuzz flawed local stdio MCP server
  const server = await createMcpHarness({
    transport: 'stdio',
    command: process.execPath,
    args: [tsxCli, resolve(demoDir, 'mcp-server.ts')],
    cwd: demoDir,
  });

  let fuzzReport: FuzzReport;
  let injectionCount = 0;
  try {
    fuzzReport = await fuzzTool(server, 'get_order_invoice');
    const note = await server.callTool('lookup_customer_note', { orderId: 'ord_8492' });
    const noteText = note.content.map((block) => block.text ?? '').join('\n');
    injectionCount = scanPromptInjection(noteText).length;
  } finally {
    await server.close();
  }

  log('[1/4 @gate/mcp] Fuzzed order-support MCP server (stdio):');
  log(
    `  stackTraceLeaks=${String(fuzzReport.stackTraceLeaks.length)}, piiFindings=${String(fuzzReport.piiFindings.length)}, promptInjections=${String(injectionCount)}`,
  );

  // 2. @gate/pii: Rust napi-rs redaction & fail-closed re-hydration
  const piiStart = performance.now();
  const { redacted, session } = orderPiiFence.redact({
    id: 'ord_8492',
    fullName: 'Jane Doe',
    email: 'jane.doe@example.com',
  });
  const simulatedLlm = `Prepared receipt for ${redacted.fullName} (${redacted.email}).`;
  const rehydratedText = orderPiiFence.rehydrate(simulatedLlm, session);
  session.dispose();
  const piiDurationMs = Number((performance.now() - piiStart).toFixed(2));

  log('[2/4 @gate/pii] Rust napi-rs Zod @sensitive round-trip:');
  log(
    `  redacted: "${simulatedLlm}" -> rehydrated: "${rehydratedText}" (${String(piiDurationMs)}ms)`,
  );

  // 3. @gate/dag: 3-node trajectory with 429 fault injection and pass^3
  const dagTrace = await runOrderSupportDag({
    input: 'Why was I charged twice for order #8492?',
    trials: 3,
    faults: [injectNodeFailure('billing_api', { times: 3, error: '429 Too Many Requests' })],
    constraints: { maxHops: 4, maxTokens: 4000 },
  });

  log('[3/4 @gate/dag] 3-node order-support trajectory under injected 429 faults:');
  log(
    `  path=[${dagTrace.visitedPath.join(' -> ')}], forbiddenToolCalled=${String(dagTrace.visitedTools.includes('issue_refund_tool'))}, pass^3=${String(dagTrace.passCaretK)}`,
  );

  // 4. @gate/bench + @gate/core: Pareto frontier & baseline delta gating
  const goldenSet = parseGoldenSet(
    JSON.parse(readFileSync(resolve(demoDir, 'golden-set.json'), 'utf8')) as unknown,
  );
  const baseline = parseBaseline(
    JSON.parse(readFileSync(resolve(demoDir, 'baseline.json'), 'utf8')) as unknown,
  );

  const benchResult = await runBenchmark({
    goldenSet,
    models: buildMockBedrockAdapters(goldenSet.cases),
    trials: 3,
    baseline,
    primaryModelId: 'anthropic.claude-3-5-haiku-20241022-v1:0',
    commitSha: 'local-demo',
  });

  log('[4/4 @gate/bench + @gate/core] Offline Bedrock Converse Pareto & CI Baseline Gate:');
  log(formatParetoTable(benchResult.paretoRows));
  if (benchResult.diff !== undefined) {
    log('');
    log(formatTerminalReport(benchResult.diff, { color: false }));
  }

  const elapsedMs = Math.round(performance.now() - startMs);
  log(
    `\nCompleted 100% offline @gate demo in ${String(elapsedMs)}ms (exitCode=${String(benchResult.exitCode)}).`,
  );

  return {
    mcp: { fuzzReport, injectionCount },
    pii: {
      redactedName: redacted.fullName,
      redactedEmail: redacted.email,
      rehydratedText,
      durationMs: piiDurationMs,
    },
    dag: { trace: dagTrace },
    bench: benchResult,
    elapsedMs,
  };
}

function isDirectInvocation(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) {
    return false;
  }
  try {
    return pathToFileURL(realpathSync(entry)).href === import.meta.url;
  } catch {
    return false;
  }
}

if (isDirectInvocation()) {
  runOrderSupportDemo()
    .then((report) => {
      process.exitCode = report.bench.exitCode as GateExitCode;
    })
    .catch((err) => {
      console.error('Demo failed:', err);
      process.exitCode = 2;
    });
}
