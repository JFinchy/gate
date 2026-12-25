import {
  EXIT_ASSERTION_FAILURE,
  GateError,
  type PiiFinding,
  type PiiScanner,
  type PiiSession,
  type RedactResult,
} from '@gate/core';
import type { z } from 'zod';
import {
  type NativeSessionHandle,
  type SensitiveRule,
  disposeSession,
  redactJson,
  rehydrateText,
  scanJson,
} from './native-ops.js';
import { extractSensitiveRules } from './zod-walker.js';

export interface PiiFence<T = unknown> extends PiiScanner {
  readonly rules: readonly SensitiveRule[];
  redact<U = T>(payload: U): RedactResult<U>;
}

const sessionHandles = new WeakMap<PiiSession, NativeSessionHandle>();

class NativeBackedPiiSession implements PiiSession {
  readonly sessionId: string;
  readonly tokenCount: number;
  #disposed = false;

  constructor(sessionId: string, tokenCount: number, handle: NativeSessionHandle) {
    this.sessionId = sessionId;
    this.tokenCount = tokenCount;
    sessionHandles.set(this, handle);
  }

  dispose(): void {
    if (this.#disposed) {
      return;
    }
    this.#disposed = true;
    const handle = sessionHandles.get(this);
    if (handle !== undefined) {
      disposeSession(handle);
      sessionHandles.delete(this);
    }
  }
}

function toFailClosedError(err: unknown, fallbackMessage: string): GateError {
  if (err instanceof GateError) {
    return err;
  }
  return new GateError(
    'GATE_PII_FAIL_CLOSED',
    EXIT_ASSERTION_FAILURE,
    err instanceof Error ? err.message : fallbackMessage,
    undefined,
    { cause: err },
  );
}

const MCP_ENVELOPE_KEYS = new Set([
  'content',
  'structuredContent',
  'toolName',
  'isError',
  'raw',
  'latencyMs',
  'payloadBytes',
  'stderr',
  'traceEvents',
]);

function isMcpContentArray(value: unknown): value is Array<{ type: string; text?: unknown }> {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(
      (item) =>
        item !== null &&
        typeof item === 'object' &&
        'type' in item &&
        typeof (item as { type: unknown }).type === 'string',
    )
  );
}

function isMcpEnvelope(value: unknown): value is {
  content?: unknown;
  structuredContent?: unknown;
} {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length === 0 || !keys.every((k) => MCP_ENVELOPE_KEYS.has(k))) {
    return false;
  }
  return isMcpContentArray(obj.content) || obj.structuredContent !== undefined;
}

export function createZodPiiFence<TSchema extends z.ZodTypeAny>(
  schema: TSchema,
): PiiFence<z.infer<TSchema>> {
  const rules = extractSensitiveRules(schema);

  const redactImpl = <U>(payload: U): RedactResult<U> => {
    let serialized: string | undefined;
    try {
      serialized = JSON.stringify(payload);
    } catch (err) {
      throw toFailClosedError(err, 'Failed to serialize payload for PII redaction');
    }
    if (serialized === undefined) {
      throw new GateError(
        'GATE_PII_FAIL_CLOSED',
        EXIT_ASSERTION_FAILURE,
        'Cannot redact undefined or non-JSON payload',
      );
    }

    try {
      const output = redactJson(serialized, rules);
      const redacted = JSON.parse(output.redactedJson) as U;
      const session = new NativeBackedPiiSession(
        output.sessionId,
        output.tokenCount,
        output.handle,
      );
      return {
        redacted,
        findings: output.findings,
        session,
      };
    } catch (err) {
      throw toFailClosedError(err, 'Native PII redaction failed');
    }
  };

  const scanValue = (
    payload: unknown,
    activeRules: readonly SensitiveRule[] = rules,
  ): PiiFinding[] => {
    if (activeRules.length === 0) {
      return [];
    }
    let serialized: string | undefined;
    try {
      serialized = JSON.stringify(payload);
    } catch (err) {
      throw toFailClosedError(err, 'Failed to serialize payload for PII scanning');
    }
    if (serialized === undefined) {
      throw new GateError(
        'GATE_PII_FAIL_CLOSED',
        EXIT_ASSERTION_FAILURE,
        'Cannot scan undefined or non-JSON payload',
      );
    }
    try {
      return scanJson(serialized, [...activeRules]);
    } catch (err) {
      throw toFailClosedError(err, 'Native PII scan failed');
    }
  };

  const scanTextBlocks = (
    blocks: Array<{ type: string; text?: unknown }>,
    prefix: string,
    findings: PiiFinding[],
  ): void => {
    for (let i = 0; i < blocks.length; i += 1) {
      const block = blocks[i];
      if (block === undefined || typeof block.text !== 'string') {
        continue;
      }
      const trimmed = block.text.trim();
      if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
        continue;
      }
      let parsedBlock: unknown;
      try {
        parsedBlock = JSON.parse(trimmed) as unknown;
      } catch {
        // Non-JSON text block; nothing to parse against JSON schema paths.
        continue;
      }
      const blockFindings = scanValue(parsedBlock);
      for (const f of blockFindings) {
        findings.push({
          entityType: f.entityType,
          path: `${prefix}[${i}].${f.path.replace(/^\$\.?/, '')}`,
          redactedToken: f.redactedToken,
        });
      }
    }
  };

  const rulesTargetRootArray = rules.some(
    (r) => r.path[0] === '*' || /^\d+$/.test(r.path[0] ?? ''),
  );

  const scanImpl = (payload: unknown): PiiFinding[] => {
    const findings: PiiFinding[] = [];

    if (Array.isArray(payload)) {
      if (rulesTargetRootArray) {
        findings.push(...scanValue(payload));
      }
      if (isMcpContentArray(payload)) {
        scanTextBlocks(payload, 'content', findings);
      }
      if (!rulesTargetRootArray && !isMcpContentArray(payload)) {
        findings.push(...scanValue(payload));
      }
      return findings;
    }

    if (isMcpEnvelope(payload)) {
      const hasMcpContent = isMcpContentArray(payload.content);
      const hasStructuredContainer =
        payload.structuredContent !== null && typeof payload.structuredContent === 'object';
      const excludedEnvelopeKeys: string[] = [];
      if (hasMcpContent) {
        excludedEnvelopeKeys.push('content');
      }
      if (hasStructuredContainer) {
        excludedEnvelopeKeys.push('structuredContent');
      }
      const topLevelRules =
        excludedEnvelopeKeys.length > 0
          ? rules
              .filter((r) => !(r.path.length === 1 && hasMcpContent && r.path[0] === 'content'))
              .map((r) => {
                if (r.path.length === 1 && r.path[0] === '*') {
                  return {
                    ...r,
                    exclusions: [
                      ...(r.exclusions ?? []),
                      { segmentIndex: 0, keys: excludedEnvelopeKeys },
                    ],
                  };
                }
                return r;
              })
          : rules;

      if (topLevelRules.length > 0) {
        findings.push(...scanValue(payload, topLevelRules));
      }
      if (hasMcpContent) {
        scanTextBlocks(
          payload.content as Array<{ type: string; text?: unknown }>,
          'content',
          findings,
        );
      }
      if (payload.structuredContent !== undefined) {
        const structuredFindings = scanValue(payload.structuredContent);
        for (const f of structuredFindings) {
          findings.push({
            entityType: f.entityType,
            path: `structuredContent.${f.path.replace(/^\$\.?/, '')}`,
            redactedToken: f.redactedToken,
          });
        }
      }
      return findings;
    }

    findings.push(...scanValue(payload));
    return findings;
  };

  const rehydrateImpl = (text: string, session: PiiSession): string => {
    const handle = sessionHandles.get(session);
    if (handle === undefined) {
      throw new GateError(
        'GATE_PII_FAIL_CLOSED',
        EXIT_ASSERTION_FAILURE,
        'Cannot rehydrate text: PII session is invalid or already disposed',
      );
    }
    try {
      return rehydrateText(text, handle);
    } catch (err) {
      throw toFailClosedError(err, 'Native PII re-hydration failed');
    }
  };

  return {
    rules,
    scan: scanImpl,
    redact: redactImpl,
    rehydrate: rehydrateImpl,
  };
}
