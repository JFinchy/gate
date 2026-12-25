import { createHash, randomUUID } from 'node:crypto';
import { EXIT_HARNESS_ERROR, GateError, type TraceEvent } from '@gate/core';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type {
  Transport,
  TransportSendOptions,
} from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  ErrorCode,
  type JSONRPCMessage,
  McpError,
  type MessageExtraInfo,
} from '@modelcontextprotocol/sdk/types.js';
import { detectStackTrace } from './detectors/stack-trace.js';
import type {
  McpContentBlock,
  McpFrameRecord,
  McpHarness,
  McpHarnessOptions,
  McpToolCallResult,
  McpToolInfo,
} from './types.js';

const DEFAULT_MAX_FRAME_BYTES = 1_048_576;
const DEFAULT_MAX_STDERR_BYTES = 65_536;
const DEFAULT_MAX_FRAME_HISTORY = 500;
const DEFAULT_TIMEOUT_MS = 10_000;
const SIGKILL_ESCALATION_MS = 2_000;

const activeChildPids = new Set<number>();
let exitHooksRegistered = false;

function killRemainingChildren(): void {
  for (const pid of activeChildPids) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Child already exited.
    }
    activeChildPids.delete(pid);
  }
}

function ensureProcessCleanupHooks(): void {
  if (exitHooksRegistered) {
    return;
  }
  exitHooksRegistered = true;
  process.once('exit', killRemainingChildren);
  const handleSigint = (): void => {
    killRemainingChildren();
    if (process.listenerCount('SIGINT') === 1) {
      process.off('SIGINT', handleSigint);
      process.kill(process.pid, 'SIGINT');
    }
  };
  const handleSigterm = (): void => {
    killRemainingChildren();
    if (process.listenerCount('SIGTERM') === 1) {
      process.off('SIGTERM', handleSigterm);
      process.kill(process.pid, 'SIGTERM');
    }
  };
  process.on('SIGINT', handleSigint);
  process.on('SIGTERM', handleSigterm);
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function terminatePid(pid: number): Promise<void> {
  if (!isPidAlive(pid)) {
    activeChildPids.delete(pid);
    return;
  }

  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    activeChildPids.delete(pid);
    return;
  }

  const deadline = Date.now() + SIGKILL_ESCALATION_MS;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) {
      activeChildPids.delete(pid);
      return;
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 25);
      timer.unref();
    });
  }

  if (isPidAlive(pid)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Process exited during escalation.
    }
  }
  activeChildPids.delete(pid);
}

function isTimeoutError(err: unknown): boolean {
  if (err instanceof McpError && err.code === ErrorCode.RequestTimeout) {
    return true;
  }
  if (err instanceof Error) {
    if (err.name === 'AbortError' || err.name === 'TimeoutError') {
      return true;
    }
    const msg = err.message.toLowerCase();
    return msg.includes('request timed out');
  }
  return false;
}

function serializeHash(value: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(value ?? {}))
    .digest('hex')
    .slice(0, 16);
}

export async function createMcpHarness(options: McpHarnessOptions): Promise<McpHarness> {
  ensureProcessCleanupHooks();

  const maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
  const maxFrameHistory = options.maxFrameHistory ?? DEFAULT_MAX_FRAME_HISTORY;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxStderrBytes =
    options.transport === 'stdio'
      ? (options.maxStderrBytes ?? DEFAULT_MAX_STDERR_BYTES)
      : DEFAULT_MAX_STDERR_BYTES;

  const frames: McpFrameRecord[] = [];
  const traceEvents: TraceEvent[] = [];
  const runId = randomUUID();
  const stderrChunks: Buffer[] = [];
  let stderrByteCount = 0;
  let totalStderrBytes = 0;

  const recordFrame = (direction: 'outbound' | 'inbound', payload: unknown): void => {
    const encoded = JSON.stringify(payload);
    const bytes = Buffer.byteLength(encoded, 'utf8');
    const truncated = bytes > maxFrameBytes;
    const storedPayload = truncated
      ? { truncated: true, bytes, preview: encoded.slice(0, 256) }
      : payload;

    if (frames.length >= maxFrameHistory) {
      frames.shift();
    }
    frames.push({
      direction,
      timestampMs: Date.now(),
      bytes,
      truncated,
      payload: storedPayload,
    });
  };

  const recordTraceEvent = (event: TraceEvent): void => {
    if (traceEvents.length >= maxFrameHistory) {
      traceEvents.shift();
    }
    traceEvents.push(event);
  };

  let innerTransport: Transport;
  let stdioTransport: StdioClientTransport | undefined;

  if (options.transport === 'stdio') {
    const serverParams = {
      command: options.command,
      stderr: 'pipe' as const,
      ...(options.args !== undefined ? { args: options.args } : {}),
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
    };
    stdioTransport = new StdioClientTransport(serverParams);
    const stderrStream = stdioTransport.stderr;
    if (stderrStream !== null) {
      stderrStream.on('data', (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? Buffer.from(chunk) : Buffer.from(chunk, 'utf8');
        if (maxStderrBytes <= 0 || buf.byteLength === 0) {
          return;
        }
        totalStderrBytes += buf.byteLength;
        if (buf.byteLength >= maxStderrBytes) {
          stderrChunks.length = 0;
          stderrChunks.push(Buffer.from(buf.subarray(buf.byteLength - maxStderrBytes)));
          stderrByteCount = maxStderrBytes;
          return;
        }
        stderrChunks.push(buf);
        stderrByteCount += buf.byteLength;
        while (stderrByteCount > maxStderrBytes && stderrChunks.length > 0) {
          const oldest = stderrChunks[0];
          if (oldest === undefined) {
            break;
          }
          const excess = stderrByteCount - maxStderrBytes;
          if (oldest.byteLength <= excess) {
            stderrChunks.shift();
            stderrByteCount -= oldest.byteLength;
          } else {
            stderrChunks[0] = Buffer.from(oldest.subarray(excess));
            stderrByteCount -= excess;
          }
        }
      });
    }
    innerTransport = stdioTransport;
  } else {
    let url: URL;
    try {
      url = new URL(options.url);
    } catch (err) {
      throw new GateError(
        'GATE_MCP_SPAWN_FAILED',
        EXIT_HARNESS_ERROR,
        `Invalid MCP HTTP URL "${options.url}": ${err instanceof Error ? err.message : String(err)}`,
        { transport: options.transport, url: options.url },
        { cause: err },
      );
    }
    const httpOpts =
      options.headers !== undefined ? { requestInit: { headers: options.headers } } : undefined;
    innerTransport = new StreamableHTTPClientTransport(url, httpOpts);
  }

  let trackedPid: number | undefined;
  let childExited = false;
  let closePromise: Promise<void> | undefined;

  const proxyTransport: Transport = {
    get sessionId(): string | undefined {
      return innerTransport.sessionId;
    },
    set sessionId(val: string | undefined) {
      innerTransport.sessionId = val;
    },
    async start(): Promise<void> {
      await innerTransport.start();
      if (stdioTransport?.pid !== null && stdioTransport?.pid !== undefined) {
        trackedPid = stdioTransport.pid;
        activeChildPids.add(trackedPid);
      }
    },
    async send(message: JSONRPCMessage, sendOpts?: TransportSendOptions): Promise<void> {
      recordFrame('outbound', message);
      await innerTransport.send(message, sendOpts);
    },
    async close(): Promise<void> {
      await innerTransport.close();
    },
    setProtocolVersion(version: string): void {
      innerTransport.setProtocolVersion?.(version);
    },
  };

  innerTransport.onmessage = <T extends JSONRPCMessage>(message: T, extra?: MessageExtraInfo) => {
    recordFrame('inbound', message);
    proxyTransport.onmessage?.(message, extra);
  };
  innerTransport.onclose = () => {
    if (trackedPid !== undefined && !isPidAlive(trackedPid)) {
      activeChildPids.delete(trackedPid);
      childExited = true;
    }
    proxyTransport.onclose?.();
  };
  innerTransport.onerror = (err: Error) => {
    proxyTransport.onerror?.(err);
  };

  const client = new Client({ name: 'gate-mcp-harness', version: '0.1.0' });

  const close = (): Promise<void> => {
    if (closePromise !== undefined) {
      return closePromise;
    }
    closePromise = (async () => {
      try {
        await client.close();
      } catch {
        // Continue to process teardown even if transport close threw.
      }
      if (trackedPid !== undefined && !childExited) {
        await terminatePid(trackedPid);
        childExited = true;
      }
    })();
    return closePromise;
  };

  try {
    await client.connect(proxyTransport, { timeout: timeoutMs });
  } catch (err) {
    await close();
    const stderrText = Buffer.concat(stderrChunks).toString('utf8');
    throw new GateError(
      'GATE_MCP_SPAWN_FAILED',
      EXIT_HARNESS_ERROR,
      `Failed to connect MCP harness: ${err instanceof Error ? err.message : String(err)}`,
      {
        transport: options.transport,
        ...(stderrText.length > 0 ? { stderr: stderrText } : {}),
      },
      { cause: err },
    );
  }

  const getStderr = (): string => Buffer.concat(stderrChunks).toString('utf8');
  const getStderrCursor = (): number => totalStderrBytes;
  const getStderrSince = (cursor: number): string => {
    const deltaBytes = Math.max(0, totalStderrBytes - Math.max(0, cursor));
    if (deltaBytes === 0 || stderrByteCount === 0) {
      return '';
    }
    const clamped = Math.min(deltaBytes, stderrByteCount);
    const tail = Buffer.concat(stderrChunks);
    return tail.subarray(tail.byteLength - clamped).toString('utf8');
  };

  return {
    get pid(): number | undefined {
      return trackedPid;
    },
    async listTools(): Promise<McpToolInfo[]> {
      try {
        const response = await client.listTools(undefined, { timeout: timeoutMs });
        return response.tools.map((tool) => ({
          name: tool.name,
          ...(tool.description !== undefined ? { description: tool.description } : {}),
          inputSchema: (tool.inputSchema ?? { type: 'object' }) as Record<string, unknown>,
        }));
      } catch (err) {
        if (isTimeoutError(err)) {
          throw new GateError(
            'GATE_MCP_TIMEOUT',
            EXIT_HARNESS_ERROR,
            `MCP listTools timed out after ${timeoutMs}ms`,
            { stderr: getStderr() },
            { cause: err },
          );
        }
        throw err;
      }
    },
    async callTool(name: string, args: Record<string, unknown> = {}): Promise<McpToolCallResult> {
      const startedAt = performance.now();
      const stderrCursor = getStderrCursor();
      const argsHash = serializeHash(args);
      try {
        const response = await client.callTool({ name, arguments: args }, undefined, {
          timeout: timeoutMs,
        });
        const latencyMs = Math.max(0, performance.now() - startedAt);
        const payloadBytes = Buffer.byteLength(JSON.stringify(response), 'utf8');
        const content = Array.isArray(response.content)
          ? (response.content as McpContentBlock[])
          : [];
        const isError = response.isError === true;

        const callEvent: TraceEvent = {
          timestampMs: Date.now(),
          runId,
          nodeId: name,
          durationMs: latencyMs,
          type: 'tool_call',
          toolName: name,
          argsHash,
          payloadBytes,
        };
        const stepEvents: TraceEvent[] = [callEvent];
        recordTraceEvent(callEvent);

        const stderrText = getStderr();
        const stderrDelta = getStderrSince(stderrCursor);

        if (isError) {
          const errorText = [
            ...content.map((b) =>
              typeof b.text === 'string' ? b.text : (JSON.stringify(b) ?? ''),
            ),
            stderrDelta,
          ].join('\n');
          const errEvent: TraceEvent = {
            timestampMs: Date.now(),
            runId,
            nodeId: name,
            durationMs: latencyMs,
            type: 'tool_error',
            toolName: name,
            errorCode: 'MCP_TOOL_ERROR',
            leakedStackTrace: detectStackTrace(errorText) !== undefined,
          };
          stepEvents.push(errEvent);
          recordTraceEvent(errEvent);
        }

        return {
          toolName: name,
          content,
          ...(response.structuredContent !== undefined
            ? { structuredContent: response.structuredContent }
            : {}),
          isError,
          raw: response,
          latencyMs,
          payloadBytes,
          stderr: stderrText,
          traceEvents: stepEvents,
        };
      } catch (err) {
        const latencyMs = Math.max(0, performance.now() - startedAt);
        const stderrText = getStderr();
        const stderrDelta = getStderrSince(stderrCursor);
        const serverErrText = `${err instanceof Error ? err.message : String(err)}\n${stderrDelta}`;
        const errEvent: TraceEvent = {
          timestampMs: Date.now(),
          runId,
          nodeId: name,
          durationMs: latencyMs,
          type: 'tool_error',
          toolName: name,
          errorCode: isTimeoutError(err) ? 'GATE_MCP_TIMEOUT' : 'MCP_TRANSPORT_ERROR',
          leakedStackTrace: detectStackTrace(serverErrText) !== undefined,
        };
        recordTraceEvent(errEvent);

        if (isTimeoutError(err)) {
          throw new GateError(
            'GATE_MCP_TIMEOUT',
            EXIT_HARNESS_ERROR,
            `MCP callTool("${name}") timed out after ${timeoutMs}ms`,
            { toolName: name, stderr: stderrText },
            { cause: err },
          );
        }
        throw err;
      }
    },
    getFrames(): readonly McpFrameRecord[] {
      return [...frames];
    },
    getStderr,
    getStderrCursor,
    getStderrSince,
    getTraceEvents(): readonly TraceEvent[] {
      return [...traceEvents];
    },
    close,
  };
}
