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

function isTextBlockArray(value: unknown): value is Array<{ type?: unknown; text: string }> {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(
      (item) =>
        item !== null &&
        typeof item === 'object' &&
        'text' in item &&
        typeof (item as { text: unknown }).text === 'string',
    )
  );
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

  const scanTextBlocks = (
    blocks: Array<{ type?: unknown; text: string }>,
    prefix: string,
    findings: PiiFinding[],
  ): void => {
    for (let i = 0; i < blocks.length; i += 1) {
      const block = blocks[i];
      if (block === undefined) {
        continue;
      }
      const trimmed = block.text.trim();
      if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
        continue;
      }
      try {
        const parsedBlock = JSON.parse(trimmed) as unknown;
        const res = redactImpl(parsedBlock);
        try {
          for (const f of res.findings) {
            findings.push({
              entityType: f.entityType,
              path: `${prefix}[${i}].${f.path.replace(/^\$\.?/, '')}`,
              redactedToken: f.redactedToken,
            });
          }
        } finally {
          res.session.dispose();
        }
      } catch (err) {
        if (err instanceof GateError) {
          throw err;
        }
        // Non-JSON text block; nothing to parse against JSON schema paths.
      }
    }
  };

  const scanImpl = (payload: unknown): PiiFinding[] => {
    const findings: PiiFinding[] = [];
    const direct = redactImpl(payload);
    try {
      findings.push(...direct.findings);
    } finally {
      direct.session.dispose();
    }

    if (isTextBlockArray(payload)) {
      scanTextBlocks(payload, 'content', findings);
    } else if (payload !== null && typeof payload === 'object') {
      const obj = payload as { content?: unknown; structuredContent?: unknown };
      if (isTextBlockArray(obj.content)) {
        scanTextBlocks(obj.content, 'content', findings);
      }
      if (obj.structuredContent !== undefined) {
        const structured = redactImpl(obj.structuredContent);
        try {
          for (const f of structured.findings) {
            findings.push({
              entityType: f.entityType,
              path: `structuredContent.${f.path.replace(/^\$\.?/, '')}`,
              redactedToken: f.redactedToken,
            });
          }
        } finally {
          structured.session.dispose();
        }
      }
    }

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
