import type { DagToolFn, FaultRule } from './types.js';

export interface InjectNodeFailureOptions {
  times?: number | undefined;
  error: string | Error;
  code?: string | undefined;
}

export function injectNodeFailure(targetId: string, options: InjectNodeFailureOptions): FaultRule {
  const remainingTimes = options.times ?? 1;
  return {
    targetId,
    remainingTimes,
    error: options.error,
    ...(options.code !== undefined ? { code: options.code } : {}),
  };
}

export function mockTool(toolName: string, impl: DagToolFn): Record<string, DagToolFn> {
  return { [toolName]: impl };
}
