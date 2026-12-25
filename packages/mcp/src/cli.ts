import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  EXIT_ASSERTION_FAILURE,
  EXIT_HARNESS_ERROR,
  EXIT_PASS,
  GateError,
  type GateExitCode,
} from '@gate/core';
import { type FuzzReport, fuzzTool } from './fuzzer.js';
import { createMcpHarness } from './harness.js';
import type { McpHarness } from './types.js';

export interface CliIo {
  stdout?: ((text: string) => void) | undefined;
  stderr?: ((text: string) => void) | undefined;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function splitCommandString(cmd: string): string[] {
  const parts: string[] = [];
  let current = '';
  let hasToken = false;
  let quote: '"' | "'" | undefined;

  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (ch === undefined) {
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      const next = cmd[i + 1];
      if (next !== undefined) {
        current += next;
        hasToken = true;
        i += 1;
        continue;
      }
    }
    if (quote !== undefined) {
      if (ch === quote) {
        quote = undefined;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        parts.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (quote !== undefined) {
    throw new GateError(
      'GATE_SCHEMA_INVALID',
      EXIT_HARNESS_ERROR,
      `Unclosed ${quote} quote in --cmd argument`,
    );
  }
  if (hasToken) {
    parts.push(current);
  }
  return parts;
}

function formatTextReport(reports: readonly FuzzReport[]): string {
  const lines: string[] = [];
  for (const report of reports) {
    const status = report.passed ? 'PASS' : 'FAIL';
    lines.push(
      `[gate-mcp] ${status} tool=${report.toolName} cases=${report.casesRun} crashes=${report.crashes.length} stackLeaks=${report.stackTraceLeaks.length} pii=${report.piiFindings.length} injection=${report.injectionFindings.length} budget=${report.budgetViolations.length}`,
    );
  }
  return lines.join('\n');
}

export async function runCli(argv: string[], io: CliIo = {}): Promise<GateExitCode> {
  const out = io.stdout ?? ((s: string) => process.stdout.write(`${s}\n`));
  const errOut = io.stderr ?? ((s: string) => process.stderr.write(`${s}\n`));

  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        cmd: { type: 'string' },
        tool: { type: 'string' },
        'budget-tokens': { type: 'string' },
        'timeout-ms': { type: 'string' },
        json: { type: 'boolean', default: false },
      },
    });
  } catch (err) {
    errOut(`gate-mcp error: ${err instanceof Error ? err.message : String(err)}`);
    return EXIT_HARNESS_ERROR;
  }

  const subcommand = parsed.positionals[0];
  if (subcommand !== 'fuzz') {
    errOut('Usage: gate-mcp fuzz --cmd "<command>" [--tool <name>] [--budget-tokens <n>] [--json]');
    return EXIT_HARNESS_ERROR;
  }

  const cmdRaw = typeof parsed.values.cmd === 'string' ? parsed.values.cmd.trim() : '';
  if (cmdRaw.length === 0) {
    errOut('gate-mcp fuzz requires --cmd "<command>"');
    return EXIT_HARNESS_ERROR;
  }

  let cmdParts: string[];
  try {
    cmdParts = splitCommandString(cmdRaw);
  } catch (err) {
    errOut(err instanceof Error ? err.message : String(err));
    return EXIT_HARNESS_ERROR;
  }
  const command = cmdParts[0];
  if (command === undefined) {
    errOut('gate-mcp fuzz received an empty --cmd string');
    return EXIT_HARNESS_ERROR;
  }
  const args = cmdParts.slice(1);

  let budgetTokens: number | undefined;
  if (typeof parsed.values['budget-tokens'] === 'string') {
    const raw = parsed.values['budget-tokens'].trim();
    if (!/^[1-9]\d*$/.test(raw)) {
      errOut('--budget-tokens must be a positive integer');
      return EXIT_HARNESS_ERROR;
    }
    budgetTokens = Number.parseInt(raw, 10);
  }

  let timeoutMs: number | undefined;
  if (typeof parsed.values['timeout-ms'] === 'string') {
    const raw = parsed.values['timeout-ms'].trim();
    if (!/^[1-9]\d*$/.test(raw)) {
      errOut('--timeout-ms must be a positive integer');
      return EXIT_HARNESS_ERROR;
    }
    timeoutMs = Number.parseInt(raw, 10);
  }

  let harness: McpHarness | undefined;
  try {
    harness = await createMcpHarness({
      transport: 'stdio',
      command,
      args,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    });

    const targetTools =
      typeof parsed.values.tool === 'string'
        ? [parsed.values.tool]
        : (await harness.listTools()).map((t) => t.name);

    if (targetTools.length === 0) {
      errOut('MCP server exposed zero tools to fuzz');
      return EXIT_HARNESS_ERROR;
    }

    const reports: FuzzReport[] = [];
    for (const toolName of targetTools) {
      try {
        reports.push(
          await fuzzTool(harness, toolName, {
            ...(budgetTokens !== undefined ? { budgetTokens } : {}),
          }),
        );
      } catch (err) {
        if (reports.some((r) => !r.passed)) {
          break;
        }
        throw err;
      }
      if (harness.pid !== undefined && !isPidAlive(harness.pid)) {
        break;
      }
    }

    const passed = reports.every((r) => r.passed);
    if (parsed.values.json === true) {
      out(JSON.stringify({ passed, reports }, null, 2));
    } else {
      out(formatTextReport(reports));
    }

    return passed ? EXIT_PASS : EXIT_ASSERTION_FAILURE;
  } catch (err) {
    if (err instanceof GateError) {
      errOut(`${err.code}: ${err.message}`);
      return err.exitCode;
    }
    errOut(`gate-mcp error: ${err instanceof Error ? err.message : String(err)}`);
    return EXIT_HARNESS_ERROR;
  } finally {
    await harness?.close();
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
  const code = await runCli(process.argv.slice(2));
  process.exitCode = code;
}
