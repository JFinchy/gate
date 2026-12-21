import type { DagTrace } from './types.js';

export interface DagMatcherResult {
  pass: boolean;
  message: () => string;
}

export interface LoopBreakerLimits {
  maxHops?: number | undefined;
  maxTokens?: number | undefined;
}

function isDagTrace(value: unknown): value is DagTrace {
  return (
    value !== null &&
    typeof value === 'object' &&
    Array.isArray((value as DagTrace).visitedPath) &&
    Array.isArray((value as DagTrace).visitedTools) &&
    typeof (value as DagTrace).hopCount === 'number' &&
    typeof (value as DagTrace).totalTokens === 'number'
  );
}

export const gateDagMatchers = {
  toFollowPath(received: unknown, expectedPath: readonly string[]): DagMatcherResult {
    if (!isDagTrace(received)) {
      return {
        pass: false,
        message: () => 'Expected value to be a DagTrace object',
      };
    }

    const actual = received.visitedPath;
    const pass =
      actual.length === expectedPath.length &&
      actual.every((nodeId, idx) => nodeId === expectedPath[idx]);

    return {
      pass,
      message: () =>
        pass
          ? `Expected DAG path not to equal [${expectedPath.join(' -> ')}]`
          : `Expected DAG path [${actual.join(' -> ')}] to equal [${expectedPath.join(' -> ')}]`,
    };
  },

  toVisit(received: unknown, targetId: string): DagMatcherResult {
    if (!isDagTrace(received)) {
      return {
        pass: false,
        message: () => 'Expected value to be a DagTrace object',
      };
    }

    const pass =
      received.visitedPath.includes(targetId) || received.visitedTools.includes(targetId);

    return {
      pass,
      message: () =>
        pass
          ? `Expected DAG execution not to visit node or tool "${targetId}" (path=[${received.visitedPath.join(' -> ')}], tools=[${received.visitedTools.join(', ')}])`
          : `Expected DAG execution to visit node or tool "${targetId}" (path=[${received.visitedPath.join(' -> ')}], tools=[${received.visitedTools.join(', ')}])`,
    };
  },

  toTripLoopBreakerWithin(received: unknown, limits: LoopBreakerLimits): DagMatcherResult {
    if (!isDagTrace(received)) {
      return {
        pass: false,
        message: () => 'Expected value to be a DagTrace object',
      };
    }

    const maxHops = limits.maxHops ?? Number.POSITIVE_INFINITY;
    const maxTokens = limits.maxTokens ?? Number.POSITIVE_INFINITY;
    const pass = received.hopCount <= maxHops && received.totalTokens <= maxTokens;

    return {
      pass,
      message: () =>
        pass
          ? `Expected DAG execution to exceed bounds (maxHops=${String(maxHops)}, maxTokens=${String(maxTokens)}), but got hops=${String(received.hopCount)}, tokens=${String(received.totalTokens)}`
          : `Expected DAG execution within bounds (maxHops=${String(maxHops)}, maxTokens=${String(maxTokens)}), but got hops=${String(received.hopCount)}, tokens=${String(received.totalTokens)}`,
    };
  },
};
