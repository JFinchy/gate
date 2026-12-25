import type { TraceEvent } from '@gate/core';

export interface McpStdioOptions {
  transport: 'stdio';
  command: string;
  args?: string[] | undefined;
  cwd?: string | undefined;
  env?: Record<string, string> | undefined;
  maxFrameBytes?: number | undefined;
  maxStderrBytes?: number | undefined;
  maxFrameHistory?: number | undefined;
  timeoutMs?: number | undefined;
}

export interface McpHttpOptions {
  transport: 'http';
  url: string;
  headers?: Record<string, string> | undefined;
  maxFrameBytes?: number | undefined;
  maxFrameHistory?: number | undefined;
  timeoutMs?: number | undefined;
}

export type McpHarnessOptions = McpStdioOptions | McpHttpOptions;

export interface McpToolInfo {
  name: string;
  description?: string | undefined;
  inputSchema: Record<string, unknown>;
}

export interface McpFrameRecord {
  direction: 'outbound' | 'inbound';
  timestampMs: number;
  bytes: number;
  truncated: boolean;
  payload: unknown;
}

export interface McpContentBlock {
  type: string;
  text?: string | undefined;
  [key: string]: unknown;
}

export interface McpToolCallResult {
  toolName: string;
  content: McpContentBlock[];
  structuredContent?: unknown;
  isError: boolean;
  raw: unknown;
  latencyMs: number;
  payloadBytes: number;
  stderr: string;
  traceEvents: TraceEvent[];
}

export interface McpHarness {
  readonly pid: number | undefined;
  listTools(): Promise<McpToolInfo[]>;
  callTool(name: string, args?: Record<string, unknown>): Promise<McpToolCallResult>;
  getFrames(): readonly McpFrameRecord[];
  getStderr(): string;
  getStderrCursor?(): number;
  getStderrSince?(cursor: number): string;
  getTraceEvents(): readonly TraceEvent[];
  close(): Promise<void>;
}
