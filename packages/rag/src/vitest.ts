import { type Assertion, expect } from 'vitest';
import { type RetrievalMatcherOptions, gateRagMatchers } from './matchers.js';

export type GateRagAssertion<T = unknown> = Assertion<T>;

export interface GateRagMatchers<R = unknown> {
  toMeetRetrievalMetrics(thresholds: RetrievalMatcherOptions): R;
}

declare module 'vitest' {
  interface Assertion<T> extends GateRagMatchers<void> {}
  interface AsymmetricMatchersContaining extends GateRagMatchers {}
}

expect.extend(gateRagMatchers);
