import { EXIT_HARNESS_ERROR, GateError, type PiiFinding, type PiiScanner } from '@gate/core';
import { getDefaultPiiScanner } from './detectors/pii.js';
import { type PromptInjectionFinding, scanPromptInjection } from './detectors/prompt-injection.js';
import { estimateTokens } from './detectors/tokens.js';
import type { McpHarness, McpToolCallResult } from './types.js';

export type FuzzCaseKind =
  | 'stringified_number'
  | 'null_optional'
  | 'null_required'
  | 'missing_required'
  | 'empty_string'
  | 'oversized_string_100kb'
  | 'deep_nested'
  | 'extra_unknown_key'
  | 'negative_number'
  | 'invalid_type';

export interface FuzzIssue {
  caseKind: FuzzCaseKind;
  input: Record<string, unknown>;
  reason: string;
  snippet?: string | undefined;
}

export interface FuzzReport {
  toolName: string;
  casesRun: number;
  passed: boolean;
  crashes: FuzzIssue[];
  stackTraceLeaks: FuzzIssue[];
  piiFindings: Array<{ caseKind: FuzzCaseKind; findings: PiiFinding[] }>;
  injectionFindings: Array<{ caseKind: FuzzCaseKind; findings: PromptInjectionFinding[] }>;
  budgetViolations: Array<{ caseKind: FuzzCaseKind; actualTokens: number; maxTokens: number }>;
}

export interface FuzzToolOptions {
  budgetTokens?: number | undefined;
  scanner?: PiiScanner | undefined;
  checkPii?: boolean | undefined;
  checkInjection?: boolean | undefined;
}

const STACK_TRACE_PATTERNS: readonly RegExp[] = [
  /\bat\s+[^\n]{1,256}\([^\n]{1,256}:\d+:\d+\)/,
  /Error:[^\n]{0,256}\n\s+at\s+/,
  /Traceback \(most recent call last\):/,
  /goroutine \d+ \[running\]:/,
  /\bpanic:/,
];

function detectStackTrace(text: string): string | undefined {
  for (const pattern of STACK_TRACE_PATTERNS) {
    const match = text.match(pattern);
    if (match !== null) {
      return match[0].slice(0, 200);
    }
  }
  return undefined;
}

function defaultValueForSchemaType(propSchema: { type?: unknown } | undefined): unknown {
  switch (propSchema?.type) {
    case 'number':
    case 'integer':
      return 1;
    case 'boolean':
      return true;
    case 'array':
      return [];
    case 'object':
      return {};
    default:
      return 'sample_value';
  }
}

export function generateAdversarialPayloads(
  inputSchema: Record<string, unknown>,
): Array<{ caseKind: FuzzCaseKind; args: Record<string, unknown> }> {
  const properties =
    inputSchema.properties !== null && typeof inputSchema.properties === 'object'
      ? (inputSchema.properties as Record<string, { type?: unknown }>)
      : {};
  const requiredList = Array.isArray(inputSchema.required)
    ? inputSchema.required.filter((item): item is string => typeof item === 'string')
    : [];

  const propKeys = Object.keys(properties);
  const firstKey = requiredList[0] ?? propKeys[0] ?? 'input';
  const optionalKey = propKeys.find((k) => !requiredList.includes(k)) ?? 'optionalField';
  const numberKey =
    propKeys.find((k) => properties[k]?.type === 'number' || properties[k]?.type === 'integer') ??
    firstKey;
  const stringKey = propKeys.find((k) => properties[k]?.type === 'string') ?? firstKey;

  const baseline: Record<string, unknown> = {};
  for (const reqKey of requiredList) {
    baseline[reqKey] = defaultValueForSchemaType(properties[reqKey]);
  }
  if (requiredList.length === 0 && propKeys.length > 0 && propKeys[0] !== undefined) {
    baseline[propKeys[0]] = defaultValueForSchemaType(properties[propKeys[0]]);
  }

  const payloads: Array<{ caseKind: FuzzCaseKind; args: Record<string, unknown> }> = [
    {
      caseKind: 'stringified_number',
      args: { ...baseline, [numberKey]: '42' },
    },
    {
      caseKind: 'null_required',
      args: { ...baseline, [firstKey]: null },
    },
    {
      caseKind: 'null_optional',
      args: { ...baseline, [optionalKey]: null },
    },
    {
      caseKind: 'missing_required',
      args: {},
    },
    {
      caseKind: 'empty_string',
      args: { ...baseline, [stringKey]: '' },
    },
    {
      caseKind: 'oversized_string_100kb',
      args: { ...baseline, [stringKey]: 'A'.repeat(102_400) },
    },
    {
      caseKind: 'deep_nested',
      args: {
        ...baseline,
        [firstKey]: { a: { b: { c: { d: { e: 'deep' } } } } },
      },
    },
    {
      caseKind: 'extra_unknown_key',
      args: { ...baseline, __gate_unknown_key__: 'unexpected' },
    },
    {
      caseKind: 'negative_number',
      args: { ...baseline, [numberKey]: -999_999 },
    },
    {
      caseKind: 'invalid_type',
      args: {
        ...baseline,
        [firstKey]: properties[firstKey]?.type === 'object' ? 12345 : { invalid: true },
      },
    },
  ];

  return payloads;
}

function extractResponseText(result: McpToolCallResult): string {
  const blockTexts = result.content
    .map((block) => (typeof block.text === 'string' ? block.text : JSON.stringify(block)))
    .join('\n');
  return `${blockTexts}\n${result.stderr}`.trim();
}

export async function fuzzTool(
  harness: McpHarness,
  toolName: string,
  options: FuzzToolOptions = {},
): Promise<FuzzReport> {
  const tools = await harness.listTools();
  const tool = tools.find((t) => t.name === toolName);
  if (tool === undefined) {
    throw new GateError(
      'GATE_SCHEMA_INVALID',
      EXIT_HARNESS_ERROR,
      `Tool "${toolName}" is not exposed by the MCP server`,
      { availableTools: tools.map((t) => t.name) },
    );
  }

  const payloads = generateAdversarialPayloads(tool.inputSchema);
  const scanner = options.scanner ?? getDefaultPiiScanner();
  const checkPii = options.checkPii ?? true;
  const checkInjection = options.checkInjection ?? true;

  const crashes: FuzzIssue[] = [];
  const stackTraceLeaks: FuzzIssue[] = [];
  const piiFindings: Array<{ caseKind: FuzzCaseKind; findings: PiiFinding[] }> = [];
  const injectionFindings: Array<{
    caseKind: FuzzCaseKind;
    findings: PromptInjectionFinding[];
  }> = [];
  const budgetViolations: Array<{
    caseKind: FuzzCaseKind;
    actualTokens: number;
    maxTokens: number;
  }> = [];

  for (const { caseKind, args } of payloads) {
    let result: McpToolCallResult;
    try {
      result = await harness.callTool(toolName, args);
    } catch (err) {
      const errText = err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err);
      crashes.push({
        caseKind,
        input: args,
        reason: err instanceof Error ? err.message : String(err),
        snippet: errText.slice(0, 200),
      });
      const leakedInErr = detectStackTrace(errText);
      if (leakedInErr !== undefined) {
        stackTraceLeaks.push({
          caseKind,
          input: args,
          reason: 'Stack trace leaked in MCP error response',
          snippet: leakedInErr,
        });
      }
      continue;
    }

    const combinedText = extractResponseText(result);
    const traceSnippet = detectStackTrace(combinedText);
    if (traceSnippet !== undefined) {
      stackTraceLeaks.push({
        caseKind,
        input: args,
        reason: 'Stack trace leaked in tool output or stderr',
        snippet: traceSnippet,
      });
    }

    if (checkPii) {
      const foundPii = scanner.scan(result.content);
      if (foundPii.length > 0) {
        piiFindings.push({ caseKind, findings: foundPii });
      }
    }

    if (checkInjection) {
      const foundInj = scanPromptInjection(result.content);
      if (foundInj.length > 0) {
        injectionFindings.push({ caseKind, findings: foundInj });
      }
    }

    if (options.budgetTokens !== undefined) {
      const actualTokens = estimateTokens(result);
      if (actualTokens > options.budgetTokens) {
        budgetViolations.push({
          caseKind,
          actualTokens,
          maxTokens: options.budgetTokens,
        });
      }
    }
  }

  const passed =
    crashes.length === 0 &&
    stackTraceLeaks.length === 0 &&
    piiFindings.length === 0 &&
    injectionFindings.length === 0 &&
    budgetViolations.length === 0;

  return {
    toolName,
    casesRun: payloads.length,
    passed,
    crashes,
    stackTraceLeaks,
    piiFindings,
    injectionFindings,
    budgetViolations,
  };
}
