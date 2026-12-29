import { createHash, randomUUID } from 'node:crypto';
import {
  EXIT_HARNESS_ERROR,
  GateError,
  type PiiSession,
  type TraceEvent,
  computeCaseTrialMetrics,
} from '@gate/core';
import type {
  DagGraph,
  DagNodeResult,
  DagRunOptions,
  DagSingleTrialTrace,
  DagTrace,
  FaultRule,
  LoopBreakReason,
  SandboxHandle,
} from './types.js';

const DEFAULT_MAX_HOPS = 20;
const DEFAULT_MAX_TOKENS = 100_000;

function canonicalizeValue(value: unknown, ancestors = new WeakSet<object>()): unknown {
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (value instanceof Date) {
    return {
      __type: 'Date',
      value: Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString(),
    };
  }
  if (value instanceof RegExp) {
    return { __type: 'RegExp', value: value.toString() };
  }
  if (ancestors.has(value)) {
    return '[Circular]';
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => canonicalizeValue(item, ancestors));
    }
    if (value instanceof Map) {
      return {
        __type: 'Map',
        entries: Array.from(value.entries()).map(([k, v]) => [
          canonicalizeValue(k, ancestors),
          canonicalizeValue(v, ancestors),
        ]),
      };
    }
    if (value instanceof Set) {
      return {
        __type: 'Set',
        values: Array.from(value.values()).map((v) => canonicalizeValue(v, ancestors)),
      };
    }
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      Object.defineProperty(sorted, key, {
        value: canonicalizeValue(record[key], ancestors),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return sorted;
  } finally {
    ancestors.delete(value);
  }
}

function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(canonicalizeValue(value)) ?? '';
  } catch {
    return '[Unserializable]';
  }
}

function hashArgs(args: Record<string, unknown>): string {
  return createHash('sha256').update(safeJsonStringify(args)).digest('hex').slice(0, 16);
}

function measureBytes(value: unknown): number {
  return Buffer.byteLength(safeJsonStringify(value), 'utf8');
}

function cloneTrialInput(input: unknown): unknown {
  if (input === null || typeof input !== 'object') {
    return input;
  }
  try {
    return structuredClone(input);
  } catch {
    return input;
  }
}

function cloneFaults(faults: readonly FaultRule[] | undefined): FaultRule[] {
  if (faults === undefined) {
    return [];
  }
  return faults.map((rule) => ({ ...rule }));
}

function toError(error: string | Error): Error {
  return error instanceof Error ? error : new Error(error);
}

function hasStackTrace(text: string): boolean {
  return /\bat\s+[^\n]+\([^)]+:\d+:\d+\)/.test(text);
}

async function runSingleTrial(
  graph: DagGraph,
  options: DagRunOptions,
  trialIndex: number,
  runId: string,
): Promise<DagSingleTrialTrace> {
  const maxHops = options.constraints?.maxHops ?? DEFAULT_MAX_HOPS;
  const maxTokens = options.constraints?.maxTokens ?? DEFAULT_MAX_TOKENS;
  const faults = cloneFaults(options.faults);

  const visitedPath: string[] = [];
  const visitedTools: string[] = [];
  const events: TraceEvent[] = [];
  const state: Record<string, unknown> = {};

  let hopCount = 0;
  let totalTokens = 0;
  let preBreakTokens: number | undefined;
  let loopBroken = false;
  let loopBreakReason: LoopBreakReason | undefined;
  let finalOutput: unknown = undefined;
  let trialError: string | undefined;
  let passed = true;

  let piiSession: PiiSession | undefined;
  let currentInput = cloneTrialInput(options.input);

  if (options.piiScanner !== undefined) {
    const redacted = options.piiScanner.redact(currentInput);
    piiSession = redacted.session;
    currentInput = redacted.redacted;
    if (redacted.findings.length > 0) {
      events.push({
        type: 'pii_detected',
        timestampMs: Date.now(),
        runId,
        nodeId: graph.entryNode,
        findings: redacted.findings,
      });
    }
  }

  let currentNodeId: string | null | undefined = graph.entryNode;
  let sandboxHandle: SandboxHandle | undefined;
  let hasInFlightError = false;
  let teardownError: unknown;
  let hasTeardownError = false;

  try {
    if (options.sandbox !== undefined) {
      sandboxHandle = await options.sandbox.setup(trialIndex, currentInput);
    }

    while (currentNodeId !== null && currentNodeId !== undefined) {
      const node = Object.hasOwn(graph.nodes, currentNodeId)
        ? graph.nodes[currentNodeId]
        : undefined;
      if (node === undefined) {
        throw new GateError(
          'GATE_SCHEMA_INVALID',
          EXIT_HARNESS_ERROR,
          `DAG graph "${graph.name}" transitioned to unknown node "${currentNodeId}"`,
          { graphName: graph.name, nodeId: currentNodeId },
        );
      }

      if (hopCount >= maxHops) {
        loopBroken = true;
        loopBreakReason = 'max_hops';
        passed = false;
        events.push({
          type: 'loop_break',
          timestampMs: Date.now(),
          runId,
          nodeId: node.id,
          reason: 'max_hops',
          hopCount,
        });
        break;
      }

      hopCount += 1;
      visitedPath.push(node.id);
      const enterTs = Date.now();
      events.push({
        type: 'node_enter',
        timestampMs: enterTs,
        runId,
        nodeId: node.id,
        inputBytes: measureBytes(currentInput),
      });

      const activeNodeId = node.id;
      const callTool = async (
        toolName: string,
        args: Record<string, unknown> = {},
      ): Promise<unknown> => {
        const matchingFault = faults.find(
          (rule) =>
            rule.remainingTimes > 0 &&
            (rule.targetId === toolName || rule.targetId === activeNodeId),
        );

        if (matchingFault !== undefined) {
          matchingFault.remainingTimes -= 1;
          const err = toError(matchingFault.error);
          events.push({
            type: 'tool_error',
            timestampMs: Date.now(),
            runId,
            nodeId: activeNodeId,
            toolName,
            errorCode: matchingFault.code ?? 'INJECTED_FAULT',
            leakedStackTrace: hasStackTrace(err.message),
          });
          throw err;
        }

        const toolImpl =
          options.toolMocks !== undefined && Object.hasOwn(options.toolMocks, toolName)
            ? options.toolMocks[toolName]
            : graph.tools !== undefined && Object.hasOwn(graph.tools, toolName)
              ? graph.tools[toolName]
              : undefined;
        if (toolImpl === undefined) {
          const message = `Tool "${toolName}" is not registered on graph "${graph.name}"`;
          events.push({
            type: 'tool_error',
            timestampMs: Date.now(),
            runId,
            nodeId: activeNodeId,
            toolName,
            errorCode: 'TOOL_NOT_REGISTERED',
            leakedStackTrace: false,
          });
          throw new Error(message);
        }

        visitedTools.push(toolName);
        const start = performance.now();
        let result: unknown;
        try {
          result = await toolImpl(args);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          events.push({
            type: 'tool_error',
            timestampMs: Date.now(),
            runId,
            nodeId: activeNodeId,
            toolName,
            errorCode: 'TOOL_EXECUTION_ERROR',
            leakedStackTrace: hasStackTrace(message),
          });
          throw err;
        }
        events.push({
          type: 'tool_call',
          timestampMs: Date.now(),
          runId,
          nodeId: activeNodeId,
          durationMs: Math.max(0, Math.round(performance.now() - start)),
          toolName,
          argsHash: hashArgs(args),
          payloadBytes: measureBytes(args) + measureBytes(result),
        });
        return result;
      };

      let nodeResult: DagNodeResult;
      try {
        nodeResult = await node.run({
          input: currentInput,
          state,
          callTool,
          emitTrace: (event) => {
            events.push(event);
          },
          ...(sandboxHandle !== undefined ? { sandbox: sandboxHandle } : {}),
        });
      } catch (err) {
        if (err instanceof GateError) {
          throw err;
        }
        passed = false;
        trialError = err instanceof Error ? err.message : String(err);
        events.push({
          type: 'node_exit',
          timestampMs: Date.now(),
          runId,
          nodeId: node.id,
          durationMs: Math.max(0, Date.now() - enterTs),
          outputBytes: 0,
        });
        break;
      }

      if (
        nodeResult.tokensIn !== undefined &&
        (!Number.isInteger(nodeResult.tokensIn) || nodeResult.tokensIn < 0)
      ) {
        throw new GateError(
          'GATE_SCHEMA_INVALID',
          EXIT_HARNESS_ERROR,
          `Node "${node.id}" returned invalid tokensIn: ${String(nodeResult.tokensIn)}`,
          { graphName: graph.name, nodeId: node.id, tokensIn: nodeResult.tokensIn },
        );
      }
      if (
        nodeResult.tokensOut !== undefined &&
        (!Number.isInteger(nodeResult.tokensOut) || nodeResult.tokensOut < 0)
      ) {
        throw new GateError(
          'GATE_SCHEMA_INVALID',
          EXIT_HARNESS_ERROR,
          `Node "${node.id}" returned invalid tokensOut: ${String(nodeResult.tokensOut)}`,
          { graphName: graph.name, nodeId: node.id, tokensOut: nodeResult.tokensOut },
        );
      }

      const stepTokens = (nodeResult.tokensIn ?? 0) + (nodeResult.tokensOut ?? 0);
      const tokensBeforeStep = totalTokens;
      totalTokens += stepTokens;
      finalOutput = nodeResult.output;

      events.push({
        type: 'node_exit',
        timestampMs: Date.now(),
        runId,
        nodeId: node.id,
        durationMs: Math.max(0, Date.now() - enterTs),
        outputBytes: measureBytes(nodeResult.output),
        ...(nodeResult.tokensIn !== undefined ? { tokensIn: nodeResult.tokensIn } : {}),
        ...(nodeResult.tokensOut !== undefined ? { tokensOut: nodeResult.tokensOut } : {}),
      });

      if (totalTokens > maxTokens) {
        loopBroken = true;
        loopBreakReason = 'max_tokens';
        preBreakTokens = tokensBeforeStep;
        passed = false;
        events.push({
          type: 'loop_break',
          timestampMs: Date.now(),
          runId,
          nodeId: node.id,
          reason: 'max_tokens',
          hopCount,
        });
        break;
      }

      currentInput = nodeResult.output;
      currentNodeId = nodeResult.nextNode;
    }
  } catch (err) {
    hasInFlightError = true;
    throw err;
  } finally {
    try {
      if (sandboxHandle !== undefined) {
        await sandboxHandle.teardown();
      }
    } catch (err) {
      hasTeardownError = true;
      teardownError = err;
    } finally {
      piiSession?.dispose();
    }
  }

  if (hasTeardownError && !hasInFlightError) {
    throw teardownError;
  }

  return {
    trialIndex,
    passed,
    visitedPath,
    visitedTools,
    events,
    hopCount,
    totalTokens,
    loopBroken,
    ...(loopBreakReason !== undefined ? { loopBreakReason } : {}),
    ...(preBreakTokens !== undefined ? { preBreakTokens } : {}),
    maxTokensLimit: maxTokens,
    finalOutput,
    ...(trialError !== undefined ? { error: trialError } : {}),
  };
}

export async function runDag(graph: DagGraph, options: DagRunOptions): Promise<DagTrace> {
  if (!Object.hasOwn(graph.nodes, graph.entryNode) || graph.nodes[graph.entryNode] === undefined) {
    throw new GateError(
      'GATE_SCHEMA_INVALID',
      EXIT_HARNESS_ERROR,
      `DAG graph "${graph.name}" entryNode "${graph.entryNode}" does not exist in nodes`,
      { graphName: graph.name, entryNode: graph.entryNode },
    );
  }

  const k = options.trials ?? 1;
  if (!Number.isInteger(k) || k < 1) {
    throw new GateError(
      'GATE_SCHEMA_INVALID',
      EXIT_HARNESS_ERROR,
      `DAG trials count must be a positive integer, got ${String(k)}`,
      { graphName: graph.name, trials: k },
    );
  }

  if (options.constraints?.maxHops !== undefined) {
    const { maxHops } = options.constraints;
    if (!Number.isInteger(maxHops) || maxHops < 1) {
      throw new GateError(
        'GATE_SCHEMA_INVALID',
        EXIT_HARNESS_ERROR,
        `DAG constraint maxHops must be a positive integer, got ${String(maxHops)}`,
        { graphName: graph.name, maxHops },
      );
    }
  }

  if (options.constraints?.maxTokens !== undefined) {
    const { maxTokens } = options.constraints;
    if (!Number.isInteger(maxTokens) || maxTokens < 1) {
      throw new GateError(
        'GATE_SCHEMA_INVALID',
        EXIT_HARNESS_ERROR,
        `DAG constraint maxTokens must be a positive integer, got ${String(maxTokens)}`,
        { graphName: graph.name, maxTokens },
      );
    }
  }

  const trials: DagSingleTrialTrace[] = [];
  for (let i = 0; i < k; i++) {
    const runId = `${graph.name}-${String(i)}-${randomUUID().slice(0, 8)}`;
    trials.push(await runSingleTrial(graph, options, i, runId));
  }

  const metrics = computeCaseTrialMetrics(
    trials.map((trial) => ({
      trialIndex: trial.trialIndex,
      passed: trial.passed,
      latencyMs: 0,
      costUsd: 0,
    })),
  );

  const primary = trials[0];
  if (primary === undefined) {
    throw new GateError(
      'GATE_INTERNAL',
      EXIT_HARNESS_ERROR,
      'DAG runner produced zero trials unexpectedly',
    );
  }

  return {
    graphName: graph.name,
    k,
    passAtK: metrics.passAtK >= 1 ? 1 : 0,
    passCaretK: metrics.passCaretK >= 1 ? 1 : 0,
    visitedPath: [...primary.visitedPath],
    visitedTools: [...primary.visitedTools],
    hopCount: primary.hopCount,
    totalTokens: primary.totalTokens,
    loopBroken: primary.loopBroken,
    events: [...primary.events],
    trials,
  };
}
