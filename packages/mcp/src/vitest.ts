import type { PiiScanner } from '@gate/core';
import { type Assertion, expect } from 'vitest';
import type { z } from 'zod';
import { type JsonSchemaSubset, gateMcpMatchers } from './matchers.js';

export type GateMcpAssertion<T = unknown> = Assertion<T>;

export interface GateMcpMatchers<R = unknown> {
  toExposeTool(toolName: string): Promise<R>;
  toMatchToolSchema(toolName: string, expectedSchema: z.ZodTypeAny | JsonSchemaSubset): Promise<R>;
  toStayUnderTokenBudget(maxTokens: number, counter?: (text: string) => number): R;
  toHaveNoPII(scanner?: PiiScanner): R;
  toHaveNoPromptInjection(): R;
}

declare module 'vitest' {
  interface Assertion<T> extends GateMcpMatchers<void> {}
  interface AsymmetricMatchersContaining extends GateMcpMatchers {}
}

expect.extend(gateMcpMatchers);
