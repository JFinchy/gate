import type { PiiScanner } from '@gate/core';
import type { z } from 'zod';
import { DefaultRegexPiiScanner, getDefaultPiiScanner } from './detectors/pii.js';
import { scanPromptInjection } from './detectors/prompt-injection.js';
import { estimateTokens } from './detectors/tokens.js';
import type { McpHarness, McpToolCallResult } from './types.js';

export interface MatcherResult {
  pass: boolean;
  message: () => string;
}

interface MatcherContext {
  isNot?: boolean | undefined;
}

export interface JsonSchemaSubset {
  required?: string[] | undefined;
  properties?: Record<string, { type?: string | undefined }> | undefined;
}

const regexFallbackScanner = new DefaultRegexPiiScanner();

function isMcpHarness(value: unknown): value is McpHarness {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as McpHarness).listTools === 'function' &&
    typeof (value as McpHarness).callTool === 'function'
  );
}

function isMcpToolCallResult(value: unknown): value is McpToolCallResult {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as McpToolCallResult).toolName === 'string' &&
    Array.isArray((value as McpToolCallResult).content) &&
    typeof (value as McpToolCallResult).isError === 'boolean'
  );
}

function extractScanTarget(received: unknown): unknown {
  if (isMcpToolCallResult(received)) {
    return {
      content: received.content,
      ...(received.structuredContent !== undefined
        ? { structuredContent: received.structuredContent }
        : {}),
    };
  }
  return received;
}

function redactStderrText(raw: string, scanner?: PiiScanner): string {
  let output = raw;
  const regexRes = regexFallbackScanner.redact(output);
  try {
    output = regexRes.redacted;
  } finally {
    regexRes.session.dispose();
  }
  if (scanner !== undefined && !(scanner instanceof DefaultRegexPiiScanner)) {
    const customRes = scanner.redact(output);
    try {
      output = customRes.redacted;
    } finally {
      customRes.session.dispose();
    }
  }
  return output;
}

function readStderrSuffix(received: unknown, scanner?: PiiScanner): string {
  if (
    received !== null &&
    typeof received === 'object' &&
    'stderr' in received &&
    typeof (received as McpToolCallResult).stderr === 'string'
  ) {
    const stderr = (received as McpToolCallResult).stderr.trim();
    if (stderr.length > 0) {
      try {
        return `\nServer stderr:\n${redactStderrText(stderr, scanner)}`;
      } catch {
        return '\nServer stderr: [omitted: redaction unavailable]';
      }
    }
  }
  return '';
}

function unwrapZodType(schema: z.ZodTypeAny): { inner: z.ZodTypeAny; optional: boolean } {
  let current: z.ZodTypeAny = schema;
  let optional = false;
  while (true) {
    const def = current._def as {
      typeName?: string;
      innerType?: z.ZodTypeAny;
      schema?: z.ZodTypeAny;
    };
    if (def.typeName === 'ZodOptional' || def.typeName === 'ZodDefault') {
      optional = true;
      if (def.innerType !== undefined) {
        current = def.innerType;
        continue;
      }
    }
    if (def.typeName === 'ZodNullable' || def.typeName === 'ZodReadonly') {
      if (def.innerType !== undefined) {
        current = def.innerType;
        continue;
      }
    }
    if (def.typeName === 'ZodEffects' && def.schema !== undefined) {
      current = def.schema;
      continue;
    }
    break;
  }
  return { inner: current, optional };
}

function isZodSchemaLike(value: unknown): value is z.ZodTypeAny {
  return (
    value !== null &&
    typeof value === 'object' &&
    '_def' in value &&
    typeof (value as { _def?: { typeName?: unknown } })._def?.typeName === 'string'
  );
}

function zodToJsonSubset(schema: z.ZodTypeAny): {
  validObjectSchema: boolean;
  subset: JsonSchemaSubset;
} {
  const { inner } = unwrapZodType(schema);
  const def = inner._def as {
    typeName?: string;
    shape?: Record<string, z.ZodTypeAny> | (() => Record<string, z.ZodTypeAny>);
  };
  if (def.typeName !== 'ZodObject') {
    return { validObjectSchema: false, subset: {} };
  }
  const shape = typeof def.shape === 'function' ? def.shape() : (def.shape ?? {});
  const required: string[] = [];
  const properties: Record<string, { type?: string | undefined }> = {};

  for (const [key, fieldSchema] of Object.entries(shape)) {
    const unwrapped = unwrapZodType(fieldSchema);
    if (!unwrapped.optional) {
      required.push(key);
    }
    const typeName = (unwrapped.inner._def as { typeName?: string }).typeName;
    let jsonType: string | undefined;
    if (typeName === 'ZodString') jsonType = 'string';
    else if (typeName === 'ZodNumber') jsonType = 'number';
    else if (typeName === 'ZodBoolean') jsonType = 'boolean';
    else if (typeName === 'ZodArray') jsonType = 'array';
    else if (typeName === 'ZodObject') jsonType = 'object';
    properties[key] = jsonType !== undefined ? { type: jsonType } : {};
  }

  return { validObjectSchema: true, subset: { required, properties } };
}

function normalizeExpectedSchema(expected: z.ZodTypeAny | JsonSchemaSubset): {
  valid: boolean;
  reason?: string;
  subset: JsonSchemaSubset;
} {
  if (isZodSchemaLike(expected)) {
    const converted = zodToJsonSubset(expected);
    return {
      valid: converted.validObjectSchema,
      ...(converted.validObjectSchema ? {} : { reason: 'received a non-object Zod schema' }),
      subset: converted.subset,
    };
  }
  if (expected === null || typeof expected !== 'object' || Array.isArray(expected)) {
    return { valid: false, reason: 'expected a ZodObject or JsonSchemaSubset object', subset: {} };
  }
  if (expected.required === undefined && expected.properties === undefined) {
    return {
      valid: false,
      reason: 'JsonSchemaSubset must declare at least one of "required" or "properties"',
      subset: {},
    };
  }
  return { valid: true, subset: expected };
}

export const gateMcpMatchers = {
  async toExposeTool(
    this: MatcherContext | undefined,
    received: unknown,
    toolName: string,
  ): Promise<MatcherResult> {
    if (!isMcpHarness(received)) {
      return {
        pass: Boolean(this?.isNot),
        message: () => 'Expected an McpHarness instance for toExposeTool()',
      };
    }
    const tools = await received.listTools();
    const names = tools.map((t) => t.name);
    const pass = names.includes(toolName);
    return {
      pass,
      message: () =>
        pass
          ? `Expected MCP server NOT to expose tool "${toolName}"`
          : `Expected MCP server to expose tool "${toolName}", found: [${names.join(', ')}]`,
    };
  },

  async toMatchToolSchema(
    this: MatcherContext | undefined,
    received: unknown,
    toolName: string,
    expectedSchema: z.ZodTypeAny | JsonSchemaSubset,
  ): Promise<MatcherResult> {
    if (!isMcpHarness(received)) {
      return {
        pass: Boolean(this?.isNot),
        message: () => 'Expected an McpHarness instance for toMatchToolSchema()',
      };
    }
    const tools = await received.listTools();
    const tool = tools.find((t) => t.name === toolName);
    if (tool === undefined) {
      return {
        pass: Boolean(this?.isNot),
        message: () => `Expected tool "${toolName}" to be exposed before checking its schema`,
      };
    }

    const normalized = normalizeExpectedSchema(expectedSchema);
    if (!normalized.valid) {
      return {
        pass: Boolean(this?.isNot),
        message: () =>
          `Expected a ZodObject schema or JsonSchemaSubset for tool "${toolName}": ${normalized.reason ?? 'invalid schema'}`,
      };
    }
    const expected = normalized.subset;
    const actualSchema = tool.inputSchema;
    const actualRequired = Array.isArray(actualSchema.required)
      ? (actualSchema.required as string[])
      : [];
    const actualProps =
      actualSchema.properties !== null && typeof actualSchema.properties === 'object'
        ? (actualSchema.properties as Record<string, { type?: unknown }>)
        : {};

    const mismatches: string[] = [];
    for (const reqKey of expected.required ?? []) {
      if (!actualRequired.includes(reqKey)) {
        mismatches.push(`missing required field "${reqKey}"`);
      }
    }
    for (const [propKey, expectedProp] of Object.entries(expected.properties ?? {})) {
      const actualProp = actualProps[propKey];
      if (actualProp === undefined) {
        mismatches.push(`missing property "${propKey}"`);
        continue;
      }
      if (expectedProp.type !== undefined && actualProp.type !== expectedProp.type) {
        const compatibleNumber = expectedProp.type === 'number' && actualProp.type === 'integer';
        if (!compatibleNumber) {
          mismatches.push(
            `property "${propKey}" expected type "${expectedProp.type}", got "${String(actualProp.type)}"`,
          );
        }
      }
    }

    const pass = mismatches.length === 0;
    return {
      pass,
      message: () =>
        pass
          ? `Expected tool "${toolName}" schema NOT to match`
          : `Tool "${toolName}" schema mismatch: ${mismatches.join('; ')}`,
    };
  },

  toStayUnderTokenBudget(
    this: MatcherContext | undefined,
    received: unknown,
    maxTokens: number,
    counter?: (text: string) => number,
  ): MatcherResult {
    if (typeof maxTokens !== 'number' || !Number.isFinite(maxTokens) || maxTokens < 0) {
      return {
        pass: Boolean(this?.isNot),
        message: () =>
          `Expected maxTokens to be a finite non-negative number, got ${String(maxTokens)}`,
      };
    }
    const actualTokens = estimateTokens(received, counter);
    const pass = actualTokens <= maxTokens;
    return {
      pass,
      message: () =>
        pass
          ? `Expected payload (${actualTokens} tokens) to exceed token budget (${maxTokens})`
          : `Token budget exceeded: ${actualTokens} tokens > max ${maxTokens}${readStderrSuffix(received, getDefaultPiiScanner())}`,
    };
  },

  toHaveNoPII(received: unknown, scanner?: PiiScanner): MatcherResult {
    const activeScanner = scanner ?? getDefaultPiiScanner();
    const target = extractScanTarget(received);
    const findings = activeScanner.scan(target);
    const pass = findings.length === 0;
    const summary = findings
      .map((f) => `${f.entityType} at ${f.path} (${f.redactedToken})`)
      .join('; ');
    return {
      pass,
      message: () =>
        pass
          ? 'Expected payload to contain PII, but none was detected'
          : `Detected ${findings.length} PII leak(s): ${summary}${readStderrSuffix(received, activeScanner)}`,
    };
  },

  toHaveNoPromptInjection(received: unknown): MatcherResult {
    const target = extractScanTarget(received);
    const findings = scanPromptInjection(target);
    const pass = findings.length === 0;
    const summary = findings.map((f) => `[${f.ruleId}] at ${f.path}: "${f.match}"`).join('; ');
    return {
      pass,
      message: () =>
        pass
          ? 'Expected payload to contain prompt injection, but none was detected'
          : `Detected ${findings.length} prompt injection tripwire(s): ${summary}${readStderrSuffix(received, getDefaultPiiScanner())}`,
    };
  },
};
