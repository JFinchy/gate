import { EXIT_HARNESS_ERROR, GateError, type PiiScanner, type PiiSession } from '@gate/core';
import { describe, expect, it, vi } from 'vitest';
import { type DagGraph, type SandboxHook, runDag } from '../src/index.js';

describe('@gate/dag SandboxHook lifecycle (S8.2)', () => {
  it('calls setup with isolated trialIndex and teardown once per trial on happy path', async () => {
    const events: string[] = [];
    const sandbox: SandboxHook = {
      async setup(trialIndex) {
        events.push(`setup:${String(trialIndex)}`);
        return {
          sandboxId: `sbx-${String(trialIndex)}`,
          async teardown() {
            events.push(`teardown:${String(trialIndex)}`);
          },
        };
      },
    };

    const graph: DagGraph = {
      name: 'sandbox-happy',
      entryNode: 'start',
      nodes: {
        start: {
          id: 'start',
          run(ctx) {
            events.push(`run:${ctx.sandbox?.sandboxId ?? 'none'}`);
            return { output: { ok: true }, nextNode: null };
          },
        },
      },
    };

    const trace = await runDag(graph, { input: { q: 'hi' }, trials: 2, sandbox });
    expect(trace.passCaretK).toBe(1);
    expect(events).toEqual([
      'setup:0',
      'run:sbx-0',
      'teardown:0',
      'setup:1',
      'run:sbx-1',
      'teardown:1',
    ]);
  });

  it('guarantees teardown on node throw and max_hops loop-break', async () => {
    const teardown = vi.fn(async () => {});
    const sandbox: SandboxHook = {
      async setup(trialIndex) {
        return { sandboxId: `sbx-${String(trialIndex)}`, teardown };
      },
    };

    const throwGraph: DagGraph = {
      name: 'sandbox-throw',
      entryNode: 'boom',
      nodes: {
        boom: {
          id: 'boom',
          run() {
            throw new Error('node exploded');
          },
        },
      },
    };

    const throwTrace = await runDag(throwGraph, { input: {}, sandbox });
    expect(throwTrace.trials[0]?.passed).toBe(false);
    expect(teardown).toHaveBeenCalledTimes(1);

    const loopGraph: DagGraph = {
      name: 'sandbox-loop',
      entryNode: 'spin',
      nodes: {
        spin: {
          id: 'spin',
          run() {
            return { output: {}, nextNode: 'spin' };
          },
        },
      },
    };

    const loopTrace = await runDag(loopGraph, {
      input: {},
      constraints: { maxHops: 2 },
      sandbox,
    });
    expect(loopTrace.loopBroken).toBe(true);
    expect(teardown).toHaveBeenCalledTimes(2);
  });

  it('does not mask an in-flight GateError when teardown throws, and disposes piiSession if setup throws', async () => {
    const dispose = vi.fn();
    const piiScanner: PiiScanner = {
      scan: () => [],
      redact: <T>(payload: T) => {
        const session: PiiSession = { sessionId: 'sess-1', tokenCount: 0, dispose };
        return { redacted: payload, session, findings: [] };
      },
      rehydrate: (text) => text,
    };

    const failingTeardownSandbox: SandboxHook = {
      async setup() {
        return {
          sandboxId: 'sbx-err',
          async teardown() {
            throw new Error('teardown secondary failure');
          },
        };
      },
    };

    const gateErrGraph: DagGraph = {
      name: 'sandbox-gate-err',
      entryNode: 'fail',
      nodes: {
        fail: {
          id: 'fail',
          run() {
            throw new GateError('GATE_PII_FAIL_CLOSED', EXIT_HARNESS_ERROR, 'primary pii error');
          },
        },
      },
    };

    await expect(
      runDag(gateErrGraph, { input: {}, sandbox: failingTeardownSandbox, piiScanner }),
    ).rejects.toMatchObject({
      code: 'GATE_PII_FAIL_CLOSED',
      message: 'primary pii error',
    });
    expect(dispose).toHaveBeenCalledTimes(1);

    const failingSetupSandbox: SandboxHook = {
      async setup() {
        throw new Error('setup failed');
      },
    };

    await expect(
      runDag(gateErrGraph, { input: {}, sandbox: failingSetupSandbox, piiScanner }),
    ).rejects.toThrow('setup failed');
    expect(dispose).toHaveBeenCalledTimes(2);
  });

  it('produces distinct argsHash for tool args differing only by own __proto__ key', async () => {
    const graph: DagGraph = {
      name: 'proto-hash',
      entryNode: 'start',
      tools: {
        echo: () => ({ ok: true }),
      },
      nodes: {
        start: {
          id: 'start',
          async run(ctx) {
            await ctx.callTool('echo', JSON.parse('{"__proto__":{"role":"user"}}'));
            await ctx.callTool('echo', JSON.parse('{"__proto__":{"role":"admin"}}'));
            return { output: 'done', nextNode: null };
          },
        },
      },
    };

    const trace = await runDag(graph, { input: {} });
    const toolCalls = trace.events.filter((e) => e.type === 'tool_call');
    expect(toolCalls).toHaveLength(2);
    expect(toolCalls[0]?.argsHash).not.toBe(toolCalls[1]?.argsHash);
  });
});
