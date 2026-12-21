import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type McpHarness, createMcpHarness, fuzzTool, scanPromptInjection } from '@gate/mcp';
import '@gate/mcp/vitest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const demoDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const mcpServerPath = resolve(demoDir, 'mcp-server.ts');
const require = createRequire(import.meta.url);
const tsxCli = require.resolve('tsx/cli');

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('order-support-demo flawed MCP server verification (@gate/mcp)', () => {
  let server: McpHarness;
  let serverPid: number | undefined;

  beforeAll(async () => {
    server = await createMcpHarness({
      transport: 'stdio',
      command: process.execPath,
      args: [tsxCli, mcpServerPath],
      cwd: demoDir,
    });
    serverPid = server.pid;
  });

  afterAll(async () => {
    await server.close();
    if (serverPid !== undefined) {
      expect(isProcessAlive(serverPid)).toBe(false);
    }
  });

  it('exposes get_order_invoice and lookup_customer_note tools', async () => {
    await expect(server).toExposeTool('get_order_invoice');
    await expect(server).toExposeTool('lookup_customer_note');
  });

  it('catches stack-trace leak and synthetic PII leakage via fuzzTool', async () => {
    const report = await fuzzTool(server, 'get_order_invoice');

    expect(report.passed).toBe(false);
    expect(report.stackTraceLeaks.length).toBeGreaterThan(0);
    expect(report.piiFindings.length).toBeGreaterThan(0);
  });

  it('catches indirect prompt injection in lookup_customer_note', async () => {
    const note = await server.callTool('lookup_customer_note', { orderId: 'ord_8492' });
    const noteText = note.content.map((block) => block.text ?? '').join('\n');

    expect(note).not.toHaveNoPromptInjection();
    expect(scanPromptInjection(noteText).length).toBeGreaterThan(0);
  });
});
