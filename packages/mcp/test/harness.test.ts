import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GateError } from '@gate/core';
import { afterEach, describe, expect, it } from 'vitest';
import { type McpHarness, createMcpHarness } from '../src/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const cleanServerPath = resolve(here, 'fixtures/clean-server.mjs');

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('@gate/mcp harness & wire interceptor', () => {
  const harnesses: McpHarness[] = [];

  afterEach(async () => {
    while (harnesses.length > 0) {
      const h = harnesses.pop();
      await h?.close();
    }
  });

  it('connects over stdio, captures frames/bytes/latency, and kills child cleanly on close()', async () => {
    const server = await createMcpHarness({
      transport: 'stdio',
      command: process.execPath,
      args: [cleanServerPath],
    });
    harnesses.push(server);

    const pid = server.pid;
    expect(pid).toBeTypeOf('number');
    expect(isPidAlive(pid as number)).toBe(true);

    const tools = await server.listTools();
    expect(tools.map((t) => t.name)).toContain('get_order_invoice');

    const res = await server.callTool('get_order_invoice', { orderId: 'ord_8492' });
    expect(res.isError).toBe(false);
    expect(res.payloadBytes).toBeGreaterThan(0);
    expect(res.latencyMs).toBeGreaterThanOrEqual(0);
    expect(res.content[0]?.text).toContain('ord_8492');
    expect(res.traceEvents[0]?.type).toBe('tool_call');

    const frames = server.getFrames();
    expect(frames.some((f) => f.direction === 'outbound')).toBe(true);
    expect(frames.some((f) => f.direction === 'inbound')).toBe(true);
    expect(server.getTraceEvents().length).toBeGreaterThanOrEqual(1);

    await server.close();
    expect(isPidAlive(pid as number)).toBe(false);
  });

  it('truncates recorded wire frames larger than maxFrameBytes without crashing', async () => {
    const server = await createMcpHarness({
      transport: 'stdio',
      command: process.execPath,
      args: [cleanServerPath],
      maxFrameBytes: 256,
    });
    harnesses.push(server);

    const res = await server.callTool('echo_large', { bytes: 2048 });
    expect(res.isError).toBe(false);

    const truncatedInbound = server
      .getFrames()
      .find((f) => f.direction === 'inbound' && f.truncated);
    expect(truncatedInbound).toBeDefined();
    expect(truncatedInbound?.bytes).toBeGreaterThan(256);
  });

  it('throws GATE_MCP_SPAWN_FAILED (exitCode 2) when spawning a nonexistent binary', async () => {
    try {
      await createMcpHarness({
        transport: 'stdio',
        command: 'nonexistent-gate-mcp-binary-xyz',
      });
      expect.unreachable('should fail to spawn nonexistent binary');
    } catch (err) {
      expect(err).toBeInstanceOf(GateError);
      const gateErr = err as GateError;
      expect(gateErr.code).toBe('GATE_MCP_SPAWN_FAILED');
      expect(gateErr.exitCode).toBe(2);
    }
  });
});
