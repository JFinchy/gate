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
    const matchesPath = (trial: DagSingleTrialTrace): boolean =>
      trial.visitedPath.length === expectedPath.length &&
      trial.visitedPath.every((nodeId, idx) => nodeId === expectedPath[idx]);

    const pass = this?.isNot ? trials.some(matchesPath) : trials.every(matchesPath);
    const reportTrial = this?.isNot
      ? (trials.find(matchesPath) ?? trials[0])
      : (trials.find((trial) => !matchesPath(trial)) ?? trials[0]);

    return {
      pass,
      message: () =>
        this?.isNot
          ? `Expected DAG path not to equal [${expectedPath.join(' -> ')}] in any trial, but trial ${String(reportTrial?.trialIndex ?? 0)} matched`
          : `Expected DAG path [${(reportTrial?.visitedPath ?? received.visitedPath).join(' -> ')}] (trial ${String(reportTrial?.trialIndex ?? 0)}) to equal [${expectedPath.join(' -> ')}]`,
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

    if (
      limits === null ||
      typeof limits !== 'object' ||
      (limits.maxHops === undefined && limits.maxTokens === undefined)
    ) {
      return {
        pass: Boolean(this?.isNot),
        message: () => 'Expected LoopBreakerLimits with at least one of maxHops or maxTokens',
      };
    }

    if (
      limits.maxHops !== undefined &&
      (typeof limits.maxHops !== 'number' ||
        !Number.isFinite(limits.maxHops) ||
        limits.maxHops <= 0)
    ) {
      return {
        pass: Boolean(this?.isNot),
        message: () =>
          `Expected maxHops to be a positive finite number, got ${String(limits.maxHops)}`,
      };
    }

    if (
      limits.maxTokens !== undefined &&
      (typeof limits.maxTokens !== 'number' ||
        !Number.isFinite(limits.maxTokens) ||
        limits.maxTokens <= 0)
    ) {
      return {
        pass: Boolean(this?.isNot),
        message: () =>
          `Expected maxTokens to be a positive finite number, got ${String(limits.maxTokens)}`,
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
          trial.preBreakTokens !== undefined &&
          trial.maxTokensLimit !== undefined &&
          trial.maxTokensLimit <= maxTokens &&
          trial.preBreakTokens <= maxTokens);
      return hopsWithin && tokensWithin;
    };

    const pass = this?.isNot ? trials.some(trialWithinBounds) : trials.every(trialWithinBounds);
    const reportTrial = this?.isNot
      ? (trials.find(trialWithinBounds) ?? trials[0])
      : (trials.find((trial) => !trialWithinBounds(trial)) ?? trials[0]);

    return {
      pass,
      message: () =>
        this?.isNot
          ? `Expected all DAG trials to exceed bounds (maxHops=${String(maxHops)}, maxTokens=${String(maxTokens)}), but trial ${String(reportTrial?.trialIndex ?? 0)} had hops=${String(reportTrial?.hopCount ?? received.hopCount)}, tokens=${String(reportTrial?.totalTokens ?? received.totalTokens)}`
          : `Expected DAG execution within bounds (maxHops=${String(maxHops)}, maxTokens=${String(maxTokens)}), but trial ${String(reportTrial?.trialIndex ?? 0)} had hops=${String(reportTrial?.hopCount ?? received.hopCount)}, tokens=${String(reportTrial?.totalTokens ?? received.totalTokens)}`,
    };
  },
};
