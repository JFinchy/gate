import { randomUUID } from 'node:crypto';
import { constants, accessSync } from 'node:fs';
import {
  EXIT_HARNESS_ERROR,
  GateError,
  type GuardrailCheck,
  type GuardrailDecision,
  type PiiFinding,
  type PiiScanner,
  type PiiSession,
  type RedactResult,
} from '@gate/core';
import type {
  AsyncNerModelBackend,
  AsyncPiiScanner,
  CreateOnnxPiiScannerOptions,
  CreateSyncOnnxPiiScannerOptions,
  NerEntitySpan,
} from './types.js';

const DEFAULT_THRESHOLD = 0.7;
const MAX_DEPTH = 32;
const TOKEN_REGEX = /\[[A-Z0-9_]+_\d+\]/g;
const MODEL_REPO_DOC = 'arsentev-ai/piiranha-alternative-detect-personal-information';
const HANDLED_ERROR_KEYS = new Set(['name', 'message', 'stack', 'cause']);

function isHandledErrorKey(value: Error, key: string): boolean {
  return HANDLED_ERROR_KEYS.has(key) || (value instanceof AggregateError && key === 'errors');
}

function readErrorStack(value: Error, path: string): unknown {
  try {
    return value.stack;
  } catch (cause) {
    throw new GateError(
      'GATE_PII_FAIL_CLOSED',
      EXIT_HARNESS_ERROR,
      `PII NER scanner failed reading Error.stack at path "${path}".`,
      { path },
      { cause },
    );
  }
}

interface InternalSessionState {
  readonly tokens: Map<string, string>;
  readonly nextByType: Map<string, number>;
  readonly reservedTokens: Set<string>;
  disposed: boolean;
}

const sessionStore = new WeakMap<PiiSession, InternalSessionState>();

function createSession(): { session: PiiSession; state: InternalSessionState } {
  const state: InternalSessionState = {
    tokens: new Map(),
    nextByType: new Map(),
    reservedTokens: new Set(),
    disposed: false,
  };
  const sessionId = randomUUID();
  const session: PiiSession = {
    sessionId,
    get tokenCount(): number {
      return state.tokens.size;
    },
    dispose(): void {
      state.tokens.clear();
      state.nextByType.clear();
      state.reservedTokens.clear();
      state.disposed = true;
    },
  };
  sessionStore.set(session, state);
  return { session, state };
}

function validateThreshold(threshold: number | undefined): number {
  const value = threshold ?? DEFAULT_THRESHOLD;
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new GateError(
      'GATE_PII_FAIL_CLOSED',
      EXIT_HARNESS_ERROR,
      `Invalid NER threshold ${String(value)}. Expected a finite number in [0, 1].`,
    );
  }
  return value;
}

function normalizeEntityType(raw: string): string {
  const cleaned = raw
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned.length > 0 ? cleaned : 'PII';
}

function isPlainObject(value: object): boolean {
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function defineOwnDataProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function selectNonOverlappingSpansDesc(
  spans: readonly NerEntitySpan[],
  textLength: number,
  threshold: number,
): NerEntitySpan[] {
  const aboveThreshold: NerEntitySpan[] = [];
  for (const s of spans) {
    if (
      !Number.isFinite(s.score) ||
      s.score < 0 ||
      s.score > 1 ||
      !Number.isInteger(s.start) ||
      !Number.isInteger(s.end) ||
      s.start < 0 ||
      s.end <= s.start ||
      s.end > textLength
    ) {
      throw new GateError(
        'GATE_PII_FAIL_CLOSED',
        EXIT_HARNESS_ERROR,
        `Invalid or out-of-bounds NER span (start=${String(s.start)}, end=${String(s.end)}, score=${String(s.score)}, textLength=${String(textLength)}).`,
      );
    }
    if (s.score >= threshold) {
      aboveThreshold.push(s);
    }
  }

  aboveThreshold.sort((a, b) => {
    if (b.score !== a.score) {
      return b.score - a.score;
    }
    const lenDiff = b.end - b.start - (a.end - a.start);
    if (lenDiff !== 0) {
      return lenDiff;
    }
    return a.start - b.start;
  });

  const kept: NerEntitySpan[] = [];
  for (const candidate of aboveThreshold) {
    const overlaps = kept.some((existing) => {
      return candidate.start < existing.end && candidate.end > existing.start;
    });
    if (!overlaps) {
      kept.push(candidate);
    }
  }

  // Sort right-to-left so slicing preserves earlier offsets.
  kept.sort((a, b) => b.start - a.start);
  return kept;
}

function allocateToken(entityType: string, state: InternalSessionState): string {
  let nextCount = state.nextByType.get(entityType) ?? 0;
  let token = '';
  do {
    nextCount += 1;
    token = `[${entityType}_${String(nextCount)}]`;
  } while (state.reservedTokens.has(token) || state.tokens.has(token));
  state.nextByType.set(entityType, nextCount);
  state.reservedTokens.add(token);
  return token;
}

function applyRedactionSpans(
  text: string,
  spans: readonly NerEntitySpan[],
  path: string,
  threshold: number,
  state: InternalSessionState,
  findings: PiiFinding[],
): string {
  const selected = selectNonOverlappingSpansDesc(spans, text.length, threshold);
  if (selected.length === 0) {
    return text;
  }

  let output = text;
  for (const span of selected) {
    const entityType = normalizeEntityType(span.entityType);
    const token = allocateToken(entityType, state);
    const original = output.slice(span.start, span.end);
    state.tokens.set(token, original);
    output = `${output.slice(0, span.start)}${token}${output.slice(span.end)}`;
    findings.push({
      entityType,
      path,
      redactedToken: token,
    });
  }
  return output;
}

function rehydrateText(text: string, session: PiiSession): string {
  const state = sessionStore.get(session);
  if (state === undefined || state.disposed) {
    throw new GateError(
      'GATE_PII_FAIL_CLOSED',
      EXIT_HARNESS_ERROR,
      'Cannot rehydrate using an unknown or disposed PiiSession.',
    );
  }
  return text.replace(TOKEN_REGEX, (match) => {
    const value = state.tokens.get(match);
    return value !== undefined ? value : match;
  });
}

function assertDepthAndCycle(
  value: object,
  depth: number,
  ancestors: WeakSet<object>,
  path: string,
): void {
  if (depth > MAX_DEPTH) {
    throw new GateError(
      'GATE_PII_FAIL_CLOSED',
      EXIT_HARNESS_ERROR,
      `PII NER scanner exceeded MAX_DEPTH (${String(MAX_DEPTH)}) at path "${path}".`,
    );
  }
  if (ancestors.has(value)) {
    throw new GateError(
      'GATE_PII_FAIL_CLOSED',
      EXIT_HARNESS_ERROR,
      `PII NER scanner detected circular reference at path "${path}".`,
    );
  }
}

function reserveTokensInString(text: string, reserved: Set<string>): void {
  const matches = text.match(TOKEN_REGEX);
  if (matches !== null) {
    for (const token of matches) {
      reserved.add(token);
    }
  }
}

function collectReservedTokens(
  value: unknown,
  path: string,
  depth: number,
  ancestors: WeakSet<object>,
  reserved: Set<string>,
): void {
  if (typeof value === 'string') {
    reserveTokensInString(value, reserved);
    return;
  }
  if (value === null || typeof value !== 'object') {
    return;
  }
  if (value instanceof Date || value instanceof RegExp || value instanceof URL) {
    if (value instanceof URL) {
      reserveTokensInString(value.href, reserved);
    }
    return;
  }
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
    throw new GateError(
      'GATE_PII_FAIL_CLOSED',
      EXIT_HARNESS_ERROR,
      `PII NER scanner does not support binary buffer/typed-array payloads at path "${path}".`,
    );
  }

  assertDepthAndCycle(value, depth, ancestors, path);
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) {
        collectReservedTokens(value[i], `${path}[${String(i)}]`, depth + 1, ancestors, reserved);
      }
      return;
    }
    if (value instanceof Map) {
      let i = 0;
      for (const [k, v] of value.entries()) {
        collectReservedTokens(k, `${path}.[mapKey:${String(i)}]`, depth + 1, ancestors, reserved);
        collectReservedTokens(v, `${path}.[mapVal:${String(i)}]`, depth + 1, ancestors, reserved);
        i += 1;
      }
      return;
    }
    if (value instanceof Set) {
      let i = 0;
      for (const item of value.values()) {
        collectReservedTokens(item, `${path}[${String(i)}]`, depth + 1, ancestors, reserved);
        i += 1;
      }
      return;
    }
    if (value instanceof Error) {
      const rawName: unknown = value.name;
      if (typeof rawName === 'string') {
        reserveTokensInString(rawName, reserved);
      } else if (rawName !== undefined) {
        collectReservedTokens(rawName, `${path}.name`, depth + 1, ancestors, reserved);
      }
      const rawMessage: unknown = value.message;
      if (typeof rawMessage === 'string') {
        reserveTokensInString(rawMessage, reserved);
      } else if (rawMessage !== undefined) {
        collectReservedTokens(rawMessage, `${path}.message`, depth + 1, ancestors, reserved);
      }
      const rawStack: unknown = readErrorStack(value, path);
      if (typeof rawStack === 'string') {
        reserveTokensInString(rawStack, reserved);
      } else if (rawStack !== undefined) {
        collectReservedTokens(rawStack, `${path}.stack`, depth + 1, ancestors, reserved);
      }
      if (value instanceof AggregateError) {
        collectReservedTokens(value.errors, `${path}.errors`, depth + 1, ancestors, reserved);
      }
      if ('cause' in value && value.cause !== undefined) {
        collectReservedTokens(value.cause, `${path}.cause`, depth + 1, ancestors, reserved);
      }
      for (const [key, entry] of Object.entries(value as unknown as Record<string, unknown>)) {
        if (isHandledErrorKey(value, key)) {
          continue;
        }
        reserveTokensInString(key, reserved);
        collectReservedTokens(entry, `${path}.${key}`, depth + 1, ancestors, reserved);
      }
      return;
    }
    if (!isPlainObject(value)) {
      throw new GateError(
        'GATE_PII_FAIL_CLOSED',
        EXIT_HARNESS_ERROR,
        `PII NER scanner does not support non-plain object instances at path "${path}".`,
      );
    }
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      reserveTokensInString(key, reserved);
      collectReservedTokens(
        entry,
        path === '$' ? `$.${key}` : `${path}.${key}`,
        depth + 1,
        ancestors,
        reserved,
      );
    }
  } finally {
    ancestors.delete(value);
  }
}

async function loadDefaultOnnxBackend(
  modelPath: string | undefined,
): Promise<AsyncNerModelBackend> {
  if (modelPath === undefined || modelPath.trim().length === 0) {
    throw new GateError(
      'GATE_PII_FAIL_CLOSED',
      EXIT_HARNESS_ERROR,
      `Missing modelPath for @gate/pii-ner. Download the MIT-licensed ONNX model from ${MODEL_REPO_DOC} and pass { modelPath }, or inject a custom { backend }.`,
    );
  }

  try {
    accessSync(modelPath, constants.R_OK);
  } catch (err) {
    throw new GateError(
      'GATE_PII_FAIL_CLOSED',
      EXIT_HARNESS_ERROR,
      `Model file "${modelPath}" is missing or unreadable. Export/download the MIT-licensed ONNX model from ${MODEL_REPO_DOC}.`,
      { modelPath },
      { cause: err },
    );
  }

  const ortModule = 'onnxruntime-node';
  let ort: unknown;
  try {
    ort = await import(ortModule);
  } catch (err) {
    throw new GateError(
      'GATE_PII_FAIL_CLOSED',
      EXIT_HARNESS_ERROR,
      `Optional peer dependency "onnxruntime-node" is not installed. Run "pnpm add -D onnxruntime-node" and provide an ONNX model from ${MODEL_REPO_DOC}, or inject a custom { backend }.`,
      { modelPath },
      { cause: err },
    );
  }

  const inferenceSession = (
    ort as {
      InferenceSession?: {
        create?: (path: string) => Promise<unknown>;
      };
    }
  ).InferenceSession;

  if (typeof inferenceSession?.create !== 'function') {
    throw new GateError(
      'GATE_PII_FAIL_CLOSED',
      EXIT_HARNESS_ERROR,
      'Loaded "onnxruntime-node" module does not expose InferenceSession.create().',
    );
  }

  // Fail closed before allocating a native session until a tokenizer-backed adapter is wired.
  throw new GateError(
    'GATE_PII_FAIL_CLOSED',
    EXIT_HARNESS_ERROR,
    `Default onnxruntime-node tokenizer adapter for ${MODEL_REPO_DOC} requires an explicit tokenizer-backed AsyncNerModelBackend.`,
  );
}

export function createOnnxPiiScanner(options: CreateOnnxPiiScannerOptions = {}): AsyncPiiScanner {
  const threshold = validateThreshold(options.threshold);
  let backendPromise: Promise<AsyncNerModelBackend> | undefined =
    options.backend !== undefined ? Promise.resolve(options.backend) : undefined;

  const getBackend = async (): Promise<AsyncNerModelBackend> => {
    if (backendPromise === undefined) {
      const pending = loadDefaultOnnxBackend(options.modelPath);
      backendPromise = pending;
      pending.catch(() => {
        if (backendPromise === pending) {
          backendPromise = undefined;
        }
      });
    }
    return backendPromise;
  };

  const walkRedactAsync = async (
    value: unknown,
    path: string,
    depth: number,
    ancestors: WeakSet<object>,
    backend: AsyncNerModelBackend,
    state: InternalSessionState,
    findings: PiiFinding[],
  ): Promise<unknown> => {
    if (typeof value === 'string') {
      const spans = await backend.detect(value);
      return applyRedactionSpans(value, spans, path, threshold, state, findings);
    }
    if (value === null || typeof value !== 'object') {
      return value;
    }
    if (value instanceof Date) {
      return new Date(value.getTime());
    }
    if (value instanceof RegExp) {
      return new RegExp(value.source, value.flags);
    }
    if (value instanceof URL) {
      const spans = await backend.detect(value.href);
      const redactedHref = applyRedactionSpans(value.href, spans, path, threshold, state, findings);
      return redactedHref === value.href ? new URL(value.href) : redactedHref;
    }
    if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
      throw new GateError(
        'GATE_PII_FAIL_CLOSED',
        EXIT_HARNESS_ERROR,
        `PII NER scanner does not support binary buffer/typed-array payloads at path "${path}".`,
      );
    }

    assertDepthAndCycle(value, depth, ancestors, path);
    ancestors.add(value);
    try {
      if (Array.isArray(value)) {
        const result: unknown[] = [];
        for (let i = 0; i < value.length; i += 1) {
          result.push(
            await walkRedactAsync(
              value[i],
              `${path}[${String(i)}]`,
              depth + 1,
              ancestors,
              backend,
              state,
              findings,
            ),
          );
        }
        return result;
      }

      if (value instanceof Map) {
        const out = new Map<unknown, unknown>();
        let i = 0;
        for (const [k, v] of value.entries()) {
          const rk = await walkRedactAsync(
            k,
            `${path}.[mapKey:${String(i)}]`,
            depth + 1,
            ancestors,
            backend,
            state,
            findings,
          );
          const rv = await walkRedactAsync(
            v,
            `${path}.[mapVal:${String(i)}]`,
            depth + 1,
            ancestors,
            backend,
            state,
            findings,
          );
          out.set(rk, rv);
          i += 1;
        }
        return out;
      }

      if (value instanceof Set) {
        const out = new Set<unknown>();
        let i = 0;
        for (const item of value.values()) {
          out.add(
            await walkRedactAsync(
              item,
              `${path}[${String(i)}]`,
              depth + 1,
              ancestors,
              backend,
              state,
              findings,
            ),
          );
          i += 1;
        }
        return out;
      }

      if (value instanceof Error) {
        const rawMessage: unknown = value.message;
        const redactedMsg =
          typeof rawMessage === 'string'
            ? applyRedactionSpans(
                rawMessage,
                await backend.detect(rawMessage),
                `${path}.message`,
                threshold,
                state,
                findings,
              )
            : '';
        const redactedErrors =
          value instanceof AggregateError
            ? await walkRedactAsync(
                value.errors,
                `${path}.errors`,
                depth + 1,
                ancestors,
                backend,
                state,
                findings,
              )
            : undefined;
        const outErr =
          value instanceof AggregateError
            ? new AggregateError(Array.isArray(redactedErrors) ? redactedErrors : [], redactedMsg)
            : new Error(redactedMsg);
        const outRecord = outErr as unknown as Record<string, unknown>;
        if (value instanceof AggregateError && !Array.isArray(redactedErrors)) {
          defineOwnDataProperty(outRecord, 'errors', redactedErrors);
        }
        if (typeof rawMessage !== 'string' && rawMessage !== undefined) {
          const redactedMsgVal = await walkRedactAsync(
            rawMessage,
            `${path}.message`,
            depth + 1,
            ancestors,
            backend,
            state,
            findings,
          );
          defineOwnDataProperty(outRecord, 'message', redactedMsgVal);
        }
        const rawName: unknown = value.name;
        if (typeof rawName === 'string') {
          const nameSpans = await backend.detect(rawName);
          outErr.name = applyRedactionSpans(
            rawName,
            nameSpans,
            `${path}.name`,
            threshold,
            state,
            findings,
          );
        } else if (rawName !== undefined) {
          const redactedNameVal = await walkRedactAsync(
            rawName,
            `${path}.name`,
            depth + 1,
            ancestors,
            backend,
            state,
            findings,
          );
          defineOwnDataProperty(outRecord, 'name', redactedNameVal);
        }
        const rawStack: unknown = readErrorStack(value, path);
        if (typeof rawStack === 'string') {
          const stackSpans = await backend.detect(rawStack);
          outErr.stack = applyRedactionSpans(
            rawStack,
            stackSpans,
            `${path}.stack`,
            threshold,
            state,
            findings,
          );
        } else if (rawStack !== undefined) {
          const redactedStackVal = await walkRedactAsync(
            rawStack,
            `${path}.stack`,
            depth + 1,
            ancestors,
            backend,
            state,
            findings,
          );
          defineOwnDataProperty(outRecord, 'stack', redactedStackVal);
        }
        if ('cause' in value && value.cause !== undefined) {
          outErr.cause = await walkRedactAsync(
            value.cause,
            `${path}.cause`,
            depth + 1,
            ancestors,
            backend,
            state,
            findings,
          );
        }
        for (const [key, entry] of Object.entries(value as unknown as Record<string, unknown>)) {
          if (isHandledErrorKey(value, key)) {
            continue;
          }
          const keySpans = await backend.detect(key);
          const redactedKey = applyRedactionSpans(
            key,
            keySpans,
            `${path}.[key]`,
            threshold,
            state,
            findings,
          );
          const redactedVal = await walkRedactAsync(
            entry,
            `${path}.${redactedKey}`,
            depth + 1,
            ancestors,
            backend,
            state,
            findings,
          );
          defineOwnDataProperty(outRecord, redactedKey, redactedVal);
        }
        return outErr;
      }

      if (!isPlainObject(value)) {
        throw new GateError(
          'GATE_PII_FAIL_CLOSED',
          EXIT_HARNESS_ERROR,
          `PII NER scanner does not support non-plain object instances at path "${path}".`,
        );
      }

      const record = value as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(record)) {
        const keySpans = await backend.detect(key);
        const redactedKey = applyRedactionSpans(
          key,
          keySpans,
          `${path}.[key]`,
          threshold,
          state,
          findings,
        );
        const nextPath = path === '$' ? `$.${redactedKey}` : `${path}.${redactedKey}`;
        const redactedVal = await walkRedactAsync(
          entry,
          nextPath,
          depth + 1,
          ancestors,
          backend,
          state,
          findings,
        );
        defineOwnDataProperty(out, redactedKey, redactedVal);
      }
      return out;
    } finally {
      ancestors.delete(value);
    }
  };

  const redactAsync = async <T>(payload: T): Promise<RedactResult<T>> => {
    const backend = await getBackend();
    const { session, state } = createSession();
    const findings: PiiFinding[] = [];
    try {
      collectReservedTokens(payload, '$', 0, new WeakSet<object>(), state.reservedTokens);
      const redacted = await walkRedactAsync(
        payload,
        '$',
        0,
        new WeakSet<object>(),
        backend,
        state,
        findings,
      );
      return {
        redacted: redacted as T,
        findings,
        session,
      };
    } catch (err) {
      session.dispose();
      throw err;
    }
  };

  const scanAsync = async (payload: unknown): Promise<PiiFinding[]> => {
    const { findings, session } = await redactAsync(payload);
    session.dispose();
    return findings;
  };

  const asGuardrailCheck = (name = 'pii-ner'): GuardrailCheck => ({
    name,
    async evaluate(payload: unknown): Promise<GuardrailDecision> {
      const start = performance.now();
      const findings = await scanAsync(payload);
      const latencyMs = Math.max(0, performance.now() - start);
      const categories = Array.from(new Set(findings.map((f) => f.entityType)));
      return {
        blocked: findings.length > 0,
        ...(findings.length > 0
          ? { reason: `Detected ${String(findings.length)} PII NER span(s)` }
          : {}),
        latencyMs,
        categories,
      };
    },
  });

  return {
    scanAsync,
    redactAsync,
    rehydrate: rehydrateText,
    asGuardrailCheck,
    async dispose(): Promise<void> {
      const pending = backendPromise;
      backendPromise = undefined;
      if (pending !== undefined) {
        let backend: AsyncNerModelBackend;
        try {
          backend = await pending;
        } catch {
          return;
        }
        await backend.dispose?.();
      }
    },
  };
}

export function createSyncOnnxPiiScanner(options: CreateSyncOnnxPiiScannerOptions): PiiScanner {
  const threshold = validateThreshold(options.threshold);
  const { backend } = options;

  const walkRedactSync = (
    value: unknown,
    path: string,
    depth: number,
    ancestors: WeakSet<object>,
    state: InternalSessionState,
    findings: PiiFinding[],
  ): unknown => {
    if (typeof value === 'string') {
      const spans = backend.detect(value);
      return applyRedactionSpans(value, spans, path, threshold, state, findings);
    }
    if (value === null || typeof value !== 'object') {
      return value;
    }
    if (value instanceof Date) {
      return new Date(value.getTime());
    }
    if (value instanceof RegExp) {
      return new RegExp(value.source, value.flags);
    }
    if (value instanceof URL) {
      const spans = backend.detect(value.href);
      const redactedHref = applyRedactionSpans(value.href, spans, path, threshold, state, findings);
      return redactedHref === value.href ? new URL(value.href) : redactedHref;
    }
    if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
      throw new GateError(
        'GATE_PII_FAIL_CLOSED',
        EXIT_HARNESS_ERROR,
        `PII NER scanner does not support binary buffer/typed-array payloads at path "${path}".`,
      );
    }

    assertDepthAndCycle(value, depth, ancestors, path);
    ancestors.add(value);
    try {
      if (Array.isArray(value)) {
        return value.map((item, i) =>
          walkRedactSync(item, `${path}[${String(i)}]`, depth + 1, ancestors, state, findings),
        );
      }

      if (value instanceof Map) {
        const out = new Map<unknown, unknown>();
        let i = 0;
        for (const [k, v] of value.entries()) {
          const rk = walkRedactSync(
            k,
            `${path}.[mapKey:${String(i)}]`,
            depth + 1,
            ancestors,
            state,
            findings,
          );
          const rv = walkRedactSync(
            v,
            `${path}.[mapVal:${String(i)}]`,
            depth + 1,
            ancestors,
            state,
            findings,
          );
          out.set(rk, rv);
          i += 1;
        }
        return out;
      }

      if (value instanceof Set) {
        const out = new Set<unknown>();
        let i = 0;
        for (const item of value.values()) {
          out.add(
            walkRedactSync(item, `${path}[${String(i)}]`, depth + 1, ancestors, state, findings),
          );
          i += 1;
        }
        return out;
      }

      if (value instanceof Error) {
        const rawMessage: unknown = value.message;
        const redactedMsg =
          typeof rawMessage === 'string'
            ? applyRedactionSpans(
                rawMessage,
                backend.detect(rawMessage),
                `${path}.message`,
                threshold,
                state,
                findings,
              )
            : '';
        const redactedErrors =
          value instanceof AggregateError
            ? walkRedactSync(value.errors, `${path}.errors`, depth + 1, ancestors, state, findings)
            : undefined;
        const outErr =
          value instanceof AggregateError
            ? new AggregateError(Array.isArray(redactedErrors) ? redactedErrors : [], redactedMsg)
            : new Error(redactedMsg);
        const outRecord = outErr as unknown as Record<string, unknown>;
        if (value instanceof AggregateError && !Array.isArray(redactedErrors)) {
          defineOwnDataProperty(outRecord, 'errors', redactedErrors);
        }
        if (typeof rawMessage !== 'string' && rawMessage !== undefined) {
          const redactedMsgVal = walkRedactSync(
            rawMessage,
            `${path}.message`,
            depth + 1,
            ancestors,
            state,
            findings,
          );
          defineOwnDataProperty(outRecord, 'message', redactedMsgVal);
        }
        const rawName: unknown = value.name;
        if (typeof rawName === 'string') {
          const nameSpans = backend.detect(rawName);
          outErr.name = applyRedactionSpans(
            rawName,
            nameSpans,
            `${path}.name`,
            threshold,
            state,
            findings,
          );
        } else if (rawName !== undefined) {
          const redactedNameVal = walkRedactSync(
            rawName,
            `${path}.name`,
            depth + 1,
            ancestors,
            state,
            findings,
          );
          defineOwnDataProperty(outRecord, 'name', redactedNameVal);
        }
        const rawStack: unknown = readErrorStack(value, path);
        if (typeof rawStack === 'string') {
          const stackSpans = backend.detect(rawStack);
          outErr.stack = applyRedactionSpans(
            rawStack,
            stackSpans,
            `${path}.stack`,
            threshold,
            state,
            findings,
          );
        } else if (rawStack !== undefined) {
          const redactedStackVal = walkRedactSync(
            rawStack,
            `${path}.stack`,
            depth + 1,
            ancestors,
            state,
            findings,
          );
          defineOwnDataProperty(outRecord, 'stack', redactedStackVal);
        }
        if ('cause' in value && value.cause !== undefined) {
          outErr.cause = walkRedactSync(
            value.cause,
            `${path}.cause`,
            depth + 1,
            ancestors,
            state,
            findings,
          );
        }
        for (const [key, entry] of Object.entries(value as unknown as Record<string, unknown>)) {
          if (isHandledErrorKey(value, key)) {
            continue;
          }
          const keySpans = backend.detect(key);
          const redactedKey = applyRedactionSpans(
            key,
            keySpans,
            `${path}.[key]`,
            threshold,
            state,
            findings,
          );
          const redactedVal = walkRedactSync(
            entry,
            `${path}.${redactedKey}`,
            depth + 1,
            ancestors,
            state,
            findings,
          );
          defineOwnDataProperty(outRecord, redactedKey, redactedVal);
        }
        return outErr;
      }

      if (!isPlainObject(value)) {
        throw new GateError(
          'GATE_PII_FAIL_CLOSED',
          EXIT_HARNESS_ERROR,
          `PII NER scanner does not support non-plain object instances at path "${path}".`,
        );
      }

      const record = value as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(record)) {
        const keySpans = backend.detect(key);
        const redactedKey = applyRedactionSpans(
          key,
          keySpans,
          `${path}.[key]`,
          threshold,
          state,
          findings,
        );
        const nextPath = path === '$' ? `$.${redactedKey}` : `${path}.${redactedKey}`;
        const redactedVal = walkRedactSync(entry, nextPath, depth + 1, ancestors, state, findings);
        defineOwnDataProperty(out, redactedKey, redactedVal);
      }
      return out;
    } finally {
      ancestors.delete(value);
    }
  };

  const redact = <T>(payload: T): RedactResult<T> => {
    const { session, state } = createSession();
    const findings: PiiFinding[] = [];
    try {
      collectReservedTokens(payload, '$', 0, new WeakSet<object>(), state.reservedTokens);
      const redacted = walkRedactSync(payload, '$', 0, new WeakSet<object>(), state, findings);
      return {
        redacted: redacted as T,
        findings,
        session,
      };
    } catch (err) {
      session.dispose();
      throw err;
    }
  };

  return {
    scan(payload: unknown): PiiFinding[] {
      const { findings, session } = redact(payload);
      session.dispose();
      return findings;
    },
    redact,
    rehydrate: rehydrateText,
  };
}
