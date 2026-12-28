import type { PiiScanner, TraceEvent } from '@gate/core';

export interface DagNodeResult {
  output: unknown;
  nextNode?: string | null | undefined;
  tokensIn?: number | undefined;
  tokensOut?: number | undefined;
}

export type DagToolFn = (args: Record<string, unknown>) => Promise<unknown> | unknown;

export interface SandboxHandle {
  readonly sandboxId: string;
  exec?(
    command: string,
    args?: readonly string[],
  ): Promise<{ stdout: string; stderr: string; exitCode: number }>;
  snapshot?(): Promise<unknown>;
  teardown(): Promise<void>;
}

export interface SandboxHook {
  setup(trialIndex: number, input: unknown): Promise<SandboxHandle>;
}

export interface DagNodeContext {
  input: unknown;
  state: Record<string, unknown>;
  callTool: (toolName: string, args?: Record<string, unknown>) => Promise<unknown>;
  emitTrace?: ((event: TraceEvent) => void) | undefined;
  sandbox?: SandboxHandle | undefined;
}

export interface DagNode {
  id: string;
  run: (ctx: DagNodeContext) => Promise<DagNodeResult> | DagNodeResult;
}

export interface DagGraph {
  name: string;
  entryNode: string;
  nodes: Record<string, DagNode>;
  tools?: Record<string, DagToolFn> | undefined;
}

export interface FaultRule {
  targetId: string;
  remainingTimes: number;
  error: string | Error;
  code?: string | undefined;
}

export interface DagConstraints {
  maxHops?: number | undefined;
  maxTokens?: number | undefined;
}

export interface DagRunOptions {
  input: unknown;
  trials?: number | undefined;
  faults?: FaultRule[] | undefined;
  toolMocks?: Record<string, DagToolFn> | undefined;
  constraints?: DagConstraints | undefined;
  piiScanner?: PiiScanner | undefined;
  sandbox?: SandboxHook | undefined;
}

export type LoopBreakReason = 'max_hops' | 'max_tokens' | 'repeated_fault';

export interface DagSingleTrialTrace {
  trialIndex: number;
  passed: boolean;
  visitedPath: string[];
  visitedTools: string[];
  events: TraceEvent[];
  hopCount: number;
  totalTokens: number;
  loopBroken: boolean;
  loopBreakReason?: LoopBreakReason | undefined;
  preBreakTokens?: number | undefined;
  maxTokensLimit?: number | undefined;
  finalOutput: unknown;
  error?: string | undefined;
}

export interface DagTrace {
  graphName: string;
  k: number;
  passAtK: 0 | 1;
  passCaretK: 0 | 1;
  visitedPath: string[];
  visitedTools: string[];
  hopCount: number;
  totalTokens: number;
  loopBroken: boolean;
  events: TraceEvent[];
  trials: DagSingleTrialTrace[];
}
