import type { DagSingleTrialTrace, DagTrace } from './types.js';

export interface DagMatcherResult {
  pass: boolean;
  message: () => string;
}

export interface LoopBreakerLimits {
  maxHops?: number | undefined;
  maxTokens?: number | undefined;
}

interface MatcherContext {
  isNot?: boolean | undefined;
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

function getTrials(trace: DagTrace): readonly DagSingleTrialTrace[] {
  if (Array.isArray(trace.trials) && trace.trials.length > 0) {
    return trace.trials;
  }
  return [
    {
      trialIndex: 0,
      passed: !trace.loopBroken,
      visitedPath: trace.visitedPath,
      visitedTools: trace.visitedTools,
      events: trace.events,
      hopCount: trace.hopCount,
      totalTokens: trace.totalTokens,
      loopBroken: trace.loopBroken,
      finalOutput: undefined,
    },
  ];
}

export const gateDagMatchers = {
  toFollowPath(
    this: MatcherContext | undefined,
    received: unknown,
    expectedPath: readonly string[],
  ): DagMatcherResult {
    if (!isDagTrace(received)) {
      return {
        pass: Boolean(this?.isNot),
        message: () => 'Expected value to be a DagTrace object',
      };
    }

    const trials = getTrials(received);
    const failedTrial = trials.find(
      (trial) =>
        trial.visitedPath.length !== expectedPath.length ||
        trial.visitedPath.some((nodeId, idx) => nodeId !== expectedPath[idx]),
    );
    const pass = failedTrial === undefined;

    return {
      pass,
      message: () =>
        pass
          ? `Expected DAG path not to equal [${expectedPath.join(' -> ')}]`
          : `Expected DAG path [${(failedTrial?.visitedPath ?? received.visitedPath).join(' -> ')}] (trial ${String(failedTrial?.trialIndex ?? 0)}) to equal [${expectedPath.join(' -> ')}]`,
    };
  },

  toVisit(this: MatcherContext | undefined, received: unknown, targetId: string): DagMatcherResult {
    if (!isDagTrace(received)) {
      return {
        pass: Boolean(this?.isNot),
        message: () => 'Expected value to be a DagTrace object',
      };
    }

    const trials = getTrials(received);
    const trialVisited = (trial: DagSingleTrialTrace): boolean =>
      trial.visitedPath.includes(targetId) || trial.visitedTools.includes(targetId);

    const anyVisited = trials.some(trialVisited);
    const allVisited = trials.every(trialVisited);
    const pass = this?.isNot ? anyVisited : allVisited;
    const offendingTrial = trials.find(trialVisited) ?? trials[0];

    return {
      pass,
      message: () =>
        this?.isNot
          ? `Expected DAG execution not to visit node or tool "${targetId}" in any trial (trial ${String(offendingTrial?.trialIndex ?? 0)} path=[${(offendingTrial?.visitedPath ?? received.visitedPath).join(' -> ')}], tools=[${(offendingTrial?.visitedTools ?? received.visitedTools).join(', ')}])`
          : `Expected DAG execution to visit node or tool "${targetId}" in all trials (path=[${received.visitedPath.join(' -> ')}], tools=[${received.visitedTools.join(', ')}])`,
    };
  },

  toTripLoopBreakerWithin(
    this: MatcherContext | undefined,
    received: unknown,
    limits: LoopBreakerLimits,
  ): DagMatcherResult {
    if (!isDagTrace(received)) {
      return {
        pass: Boolean(this?.isNot),
        message: () => 'Expected value to be a DagTrace object',
      };
    }

    if (limits.maxHops === undefined && limits.maxTokens === undefined) {
      return {
        pass: Boolean(this?.isNot),
        message: () => 'Expected LoopBreakerLimits with at least one of maxHops or maxTokens',
      };
    }

    const maxHops = limits.maxHops ?? Number.POSITIVE_INFINITY;
    const maxTokens = limits.maxTokens ?? Number.POSITIVE_INFINITY;
    const trials = getTrials(received);

    const trialWithinBounds = (trial: DagSingleTrialTrace): boolean => {
      const hopsWithin = trial.hopCount <= maxHops;
      const tokensWithin =
        trial.totalTokens <= maxTokens ||
        (trial.loopBroken &&
          trial.loopBreakReason === 'max_tokens' &&
          (trial.preBreakTokens ?? 0) <= maxTokens);
      return hopsWithin && tokensWithin;
    };

    const offendingTrial = trials.find((trial) => !trialWithinBounds(trial));
    const pass = offendingTrial === undefined;
    const reportTrial = offendingTrial ?? trials[0];

    return {
      pass,
      message: () =>
        pass
          ? `Expected DAG execution to exceed bounds (maxHops=${String(maxHops)}, maxTokens=${String(maxTokens)}), but got hops=${String(reportTrial?.hopCount ?? received.hopCount)}, tokens=${String(reportTrial?.totalTokens ?? received.totalTokens)}`
          : `Expected DAG execution within bounds (maxHops=${String(maxHops)}, maxTokens=${String(maxTokens)}), but trial ${String(reportTrial?.trialIndex ?? 0)} had hops=${String(reportTrial?.hopCount ?? received.hopCount)}, tokens=${String(reportTrial?.totalTokens ?? received.totalTokens)}`,
    };
  },
};
