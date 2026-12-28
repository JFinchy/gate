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

interface InternalSessionState {
  readonly tokens: Map<string, string>;
  readonly nextByType: Map<string, number>;
  disposed: boolean;
}

const sessionStore = new WeakMap<PiiSession, InternalSessionState>();

function createSession(): { session: PiiSession; state: InternalSessionState } {
  const state: InternalSessionState = {
    tokens: new Map(),
    nextByType: new Map(),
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

function selectNonOverlappingSpansDesc(
  spans: readonly NerEntitySpan[],
  textLength: number,
  threshold: number,
): NerEntitySpan[] {
  const valid = spans.filter(
    (s) =>
      Number.isFinite(s.score) &&
      s.score >= threshold &&
      Number.isInteger(s.start) &&
      Number.isInteger(s.end) &&
      s.start >= 0 &&
      s.end > s.start &&
      s.end <= textLength,
  );

  valid.sort((a, b) => {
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
  for (const candidate of valid) {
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
    const nextCount = (state.nextByType.get(entityType) ?? 0) + 1;
    state.nextByType.set(entityType, nextCount);
    const token = `[${entityType}_${String(nextCount)}]`;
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

  let ort: unknown;
  try {
    ort = await import('onnxruntime-node');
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
        create?: (path: string) => Promise<{
          run: (feeds: Record<string, unknown>) => Promise<Record<string, unknown>>;
          release?: () => Promise<void>;
        }>;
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

  const session = await inferenceSession.create(modelPath);
  return {
    async detect(): Promise<NerEntitySpan[]> {
      throw new GateError(
        'GATE_PII_FAIL_CLOSED',
        EXIT_HARNESS_ERROR,
        `Default onnxruntime-node tokenizer adapter for ${MODEL_REPO_DOC} requires an explicit tokenizer-backed AsyncNerModelBackend.`,
      );
    },
    async dispose(): Promise<void> {
      await session.release?.();
    },
  };
}

export function createOnnxPiiScanner(options: CreateOnnxPiiScannerOptions = {}): AsyncPiiScanner {
  const threshold = validateThreshold(options.threshold);
  let backendPromise: Promise<AsyncNerModelBackend> | undefined =
    options.backend !== undefined ? Promise.resolve(options.backend) : undefined;

  const getBackend = async (): Promise<AsyncNerModelBackend> => {
    if (backendPromise === undefined) {
      backendPromise = loadDefaultOnnxBackend(options.modelPath);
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

      const record = value as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(record)) {
        const nextPath = path === '$' ? `$.${key}` : `${path}.${key}`;
        out[key] = await walkRedactAsync(
          entry,
          nextPath,
          depth + 1,
          ancestors,
          backend,
          state,
          findings,
        );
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
      if (backendPromise !== undefined) {
        const backend = await backendPromise;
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

    assertDepthAndCycle(value, depth, ancestors, path);
    ancestors.add(value);
    try {
      if (Array.isArray(value)) {
        return value.map((item, i) =>
          walkRedactSync(item, `${path}[${String(i)}]`, depth + 1, ancestors, state, findings),
        );
      }

      const record = value as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(record)) {
        const nextPath = path === '$' ? `$.${key}` : `${path}.${key}`;
        out[key] = walkRedactSync(entry, nextPath, depth + 1, ancestors, state, findings);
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
