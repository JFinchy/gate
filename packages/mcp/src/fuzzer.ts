import { EXIT_HARNESS_ERROR, GateError, type PiiFinding, type PiiScanner } from '@gate/core';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { DefaultRegexPiiScanner, getDefaultPiiScanner } from './detectors/pii.js';
import { type PromptInjectionFinding, scanPromptInjection } from './detectors/prompt-injection.js';
import { detectStackTrace } from './detectors/stack-trace.js';
import { estimateTokens } from './detectors/tokens.js';
import type { McpHarness, McpToolCallResult } from './types.js';

export { detectStackTrace } from './detectors/stack-trace.js';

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

function sanitizeValueForReport(value: unknown, depth = 0): unknown {
  if (depth > 8 || value === null || value === undefined) {
    return value;
  }
  if (typeof value === 'string') {
    return value.length > 512
      ? `${value.slice(0, 512)}...[truncated ${value.length} chars]`
      : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValueForReport(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = sanitizeValueForReport(v, depth + 1);
    }
    return out;
  }
  return value;
}

function sanitizeInputForReport(args: Record<string, unknown>): Record<string, unknown> {
  return sanitizeValueForReport(args) as Record<string, unknown>;
}

const regexFallbackScanner = new DefaultRegexPiiScanner();

function redactForReport(text: string, scanner: PiiScanner): string {
  let output = text;
  try {
    const regexRes = regexFallbackScanner.redact(output);
    try {
      output = regexRes.redacted;
    } finally {
      regexRes.session.dispose();
    }
    if (!(scanner instanceof DefaultRegexPiiScanner)) {
      const customRes = scanner.redact(output);
      try {
        output = customRes.redacted;
      } finally {
        customRes.session.dispose();
      }
    }
    return output;
  } catch {
    return '[omitted: redaction unavailable]';
  }
}

function diffStderr(prevStderr: string, nextStderr: string): string {
  if (nextStderr.startsWith(prevStderr)) {
    return nextStderr.slice(prevStderr.length);
  }
  return nextStderr;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function extractResponseText(result: McpToolCallResult, stderrDelta: string): string {
  const blockTexts = result.content
    .map((block) => (typeof block.text === 'string' ? block.text : JSON.stringify(block)))
    .join('\n');
  const structuredText =
    result.structuredContent !== undefined ? (JSON.stringify(result.structuredContent) ?? '') : '';
  return `${blockTexts}\n${structuredText}\n${stderrDelta}`.trim();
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

  let casesRun = 0;

  for (const { caseKind, args } of payloads) {
    casesRun += 1;
    const stderrCursor = harness.getStderrCursor?.();
    const prevStderr = stderrCursor === undefined ? harness.getStderr() : '';
    const safeArgs = sanitizeInputForReport(args);
    let result: McpToolCallResult;
    try {
      result = await harness.callTool(toolName, args);
    } catch (err) {
      const stderrDelta =
        stderrCursor !== undefined && harness.getStderrSince !== undefined
          ? harness.getStderrSince(stderrCursor)
          : diffStderr(prevStderr, harness.getStderr());
      const errMessage = err instanceof Error ? err.message : String(err);
      const errData =
        err instanceof McpError && err.data !== undefined ? (JSON.stringify(err.data) ?? '') : '';
      const serverErrText = `${errMessage}\n${errData}\n${stderrDelta}`.trim();

      const errPayloadToScan = {
        message: errMessage,
        ...(err instanceof McpError && err.data !== undefined ? { data: err.data } : {}),
        ...(stderrDelta.length > 0 ? { stderr: stderrDelta } : {}),
      };

      if (checkPii) {
        const foundPii = scanner.scan(errPayloadToScan);
        if (foundPii.length > 0) {
          piiFindings.push({ caseKind, findings: foundPii });
        }
      }

      if (checkInjection) {
        const foundInj = scanPromptInjection(errPayloadToScan);
        if (foundInj.length > 0) {
          injectionFindings.push({ caseKind, findings: foundInj });
        }
      }

      const leakedInErr = detectStackTrace(serverErrText, Number.POSITIVE_INFINITY);
      if (leakedInErr !== undefined) {
        stackTraceLeaks.push({
          caseKind,
          input: safeArgs,
          reason: 'Stack trace leaked in MCP error response',
          snippet: redactForReport(leakedInErr, scanner).slice(0, 200),
        });
      }

      const isSafeInvalidParams =
        err instanceof McpError &&
        err.code === ErrorCode.InvalidParams &&
        leakedInErr === undefined;

      if (!isSafeInvalidParams) {
        crashes.push({
          caseKind,
          input: safeArgs,
          reason: redactForReport(errMessage, scanner),
          snippet: redactForReport(serverErrText, scanner).slice(0, 200),
        });
      }

      if (harness.pid !== undefined && !isPidAlive(harness.pid)) {
        break;
      }
      continue;
    }

    const stderrDelta =
      stderrCursor !== undefined && harness.getStderrSince !== undefined
        ? harness.getStderrSince(stderrCursor)
        : diffStderr(prevStderr, result.stderr);
    const combinedText = extractResponseText(result, stderrDelta);
    const traceSnippet = detectStackTrace(combinedText, Number.POSITIVE_INFINITY);
    if (traceSnippet !== undefined) {
      stackTraceLeaks.push({
        caseKind,
        input: safeArgs,
        reason: 'Stack trace leaked in tool output or stderr',
        snippet: redactForReport(traceSnippet, scanner).slice(0, 200),
      });
    }

    const payloadToScan = {
      content: result.content,
      ...(result.structuredContent !== undefined
        ? { structuredContent: result.structuredContent }
        : {}),
      ...(stderrDelta.length > 0 ? { stderr: stderrDelta } : {}),
    };

    if (checkPii) {
      const foundPii = scanner.scan(payloadToScan);
      if (foundPii.length > 0) {
        piiFindings.push({ caseKind, findings: foundPii });
      }
    }

    if (checkInjection) {
      const foundInj = scanPromptInjection(payloadToScan);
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
    casesRun,
    passed,
    crashes,
    stackTraceLeaks,
    piiFindings,
    injectionFindings,
    budgetViolations,
  };
}
