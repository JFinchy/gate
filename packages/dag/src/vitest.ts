import { type Assertion, expect } from 'vitest';
import { type LoopBreakerLimits, gateDagMatchers } from './matchers.js';

export type GateDagAssertion<T = unknown> = Assertion<T>;

export interface GateDagMatchers<R = unknown> {
  toFollowPath(expectedPath: readonly string[]): R;
  toVisit(targetId: string): R;
  toTripLoopBreakerWithin(limits: LoopBreakerLimits): R;
}

declare module 'vitest' {
  interface Assertion<T> extends GateDagMatchers<void> {}
  interface AsymmetricMatchersContaining extends GateDagMatchers {}
}

expect.extend(gateDagMatchers);
