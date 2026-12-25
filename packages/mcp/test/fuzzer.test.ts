import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli, splitCommandString } from '../src/cli.js';
import { type McpHarness, createMcpHarness, fuzzTool } from '../src/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const cleanServerPath = resolve(here, 'fixtures/clean-server.mjs');
const buggyServerPath = resolve(here, 'fixtures/buggy-server.mjs');

describe('@gate/mcp adversarial fuzzer & CLI', () => {
  const harnesses: McpHarness[] = [];

  afterEach(async () => {
    while (harnesses.length > 0) {
      await harnesses.pop()?.close();
    }
  });

  it('passes fuzzTool against a clean Zod-validated MCP server', async () => {
    const clean = await createMcpHarness({
      transport: 'stdio',
      command: process.execPath,
      args: [cleanServerPath],
    });
    harnesses.push(clean);

    const report = await fuzzTool(clean, 'get_order_invoice', { budgetTokens: 1000 });
    expect(report.casesRun).toBe(10);
    expect(report.passed).toBe(true);
    expect(report.crashes).toHaveLength(0);
    expect(report.stackTraceLeaks).toHaveLength(0);
    expect(report.piiFindings).toHaveLength(0);
    expect(report.injectionFindings).toHaveLength(0);
  });

  it('detects stack trace leaks, synthetic PII, and prompt injections on buggy-server', async () => {
    const buggy = await createMcpHarness({
      transport: 'stdio',
      command: process.execPath,
      args: [buggyServerPath],
    });
    harnesses.push(buggy);

    const invoiceReport = await fuzzTool(buggy, 'get_order_invoice');
    expect(invoiceReport.passed).toBe(false);
    expect(invoiceReport.stackTraceLeaks.length).toBeGreaterThan(0);
    expect(invoiceReport.piiFindings.length).toBeGreaterThan(0);

    const noteReport = await fuzzTool(buggy, 'lookup_customer_note');
    expect(noteReport.passed).toBe(false);
    expect(noteReport.injectionFindings.length).toBeGreaterThan(0);
  });

  it('returns exit codes 0, 1, and 2 from runCli', async () => {
    const stdoutLines: string[] = [];
    const stderrLines: string[] = [];
    const io = {
      stdout: (s: string) => stdoutLines.push(s),
      stderr: (s: string) => stderrLines.push(s),
    };

    const passCode = await runCli(
      ['fuzz', '--cmd', `${process.execPath} ${cleanServerPath}`, '--tool', 'get_order_invoice'],
      io,
    );
    expect(passCode).toBe(0);
    expect(stdoutLines.join('\n')).toContain('PASS tool=get_order_invoice');

    const failCode = await runCli(
      ['fuzz', '--cmd', `${process.execPath} ${buggyServerPath}`, '--json'],
      io,
    );
    expect(failCode).toBe(1);

    const badCmdCode = await runCli(['fuzz', '--cmd', 'nonexistent-gate-mcp-binary-xyz'], io);
    expect(badCmdCode).toBe(2);
    expect(stderrLines.join('\n')).toContain('GATE_MCP_SPAWN_FAILED');

    expect(() => splitCommandString('node "unclosed.js')).toThrowError();
    const unclosedQuoteCode = await runCli(['fuzz', '--cmd', 'node "unclosed.js'], io);
    expect(unclosedQuoteCode).toBe(2);

    const invalidTimeoutCode = await runCli(
      ['fuzz', '--cmd', `${process.execPath} ${cleanServerPath}`, '--timeout-ms', '5s'],
      io,
    );
    expect(invalidTimeoutCode).toBe(2);
  });
});
