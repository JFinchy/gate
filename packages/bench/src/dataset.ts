import { createHash } from 'node:crypto';
import {
  EXIT_ASSERTION_FAILURE,
  EXIT_HARNESS_ERROR,
  GateError,
  type GoldenCase,
  type GoldenSet,
  type ModelAdapter,
  parseGoldenSet,
} from '@gate/core';

export interface DraftGoldenCasesOptions {
  specText: string;
  count: number;
  suiteName: string;
}

export interface ImportFailedTracesOptions {
  suiteName: string;
  maxCases?: number | undefined;
}

const DEFAULT_MAX_IMPORTED_CASES = 100;
const MAX_DRAFT_COUNT = 500;

function canonicalizeForHash(value: unknown, ancestors = new WeakSet<object>()): unknown {
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (ancestors.has(value)) {
    throw new GateError(
      'GATE_SCHEMA_INVALID',
      EXIT_HARNESS_ERROR,
      'Circular reference encountered while hashing trace input',
    );
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => canonicalizeForHash(item, ancestors));
    }
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      Object.defineProperty(sorted, key, {
        value: canonicalizeForHash(record[key], ancestors),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return sorted;
  } finally {
    ancestors.delete(value);
  }
}

function hashInput(input: unknown): string {
  const serialized = JSON.stringify(canonicalizeForHash(input)) ?? '';
  return createHash('sha256').update(serialized).digest('hex');
}

function stripJsonFence(raw: string): string {
  const trimmed = raw.trim();
  const match = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  return match?.[1]?.trim() ?? trimmed;
}

export async function draftGoldenCases(
  adapter: ModelAdapter,
  options: DraftGoldenCasesOptions,
): Promise<GoldenSet> {
  const specText = options.specText.trim();
  const suiteName = options.suiteName.trim();
  if (specText.length === 0) {
    throw new GateError(
      'GATE_SCHEMA_INVALID',
      EXIT_HARNESS_ERROR,
      'draftGoldenCases requires a non-empty specText',
    );
  }
  if (suiteName.length === 0) {
    throw new GateError(
      'GATE_SCHEMA_INVALID',
      EXIT_HARNESS_ERROR,
      'draftGoldenCases requires a non-empty suiteName',
    );
  }
  if (!Number.isInteger(options.count) || options.count < 1 || options.count > MAX_DRAFT_COUNT) {
    throw new GateError(
      'GATE_SCHEMA_INVALID',
      EXIT_HARNESS_ERROR,
      `draftGoldenCases count must be an integer between 1 and ${String(MAX_DRAFT_COUNT)}, got ${String(options.count)}`,
    );
  }

  const prompt = [
    `Generate exactly ${String(options.count)} Golden Set evaluation cases in strict JSON array format.`,
    'Distribute cases across the tags: "happy-path", "adversarial", and "pii-heavy".',
    'Each case object must have: id (string), input (string or object), tags (string[]), critical (boolean), rubric (array of { id, criterion, weight, critical }).',
    'Return ONLY valid JSON with no markdown or commentary.',
    '',
    'Specification:',
    specText,
  ].join('\n');

  const response = await adapter.invoke(prompt, { temperature: 0 });
  const cleaned = stripJsonFence(response.text);

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(cleaned) as unknown;
  } catch (err) {
    throw new GateError(
      'GATE_SCHEMA_INVALID',
      EXIT_HARNESS_ERROR,
      `Failed to parse drafted Golden Set JSON from model "${adapter.modelId}": ${err instanceof Error ? err.message : String(err)}`,
      { modelId: adapter.modelId },
      { cause: err },
    );
  }

  const candidateObject = Array.isArray(parsedJson)
    ? { schemaVersion: '1.0' as const, name: suiteName, cases: parsedJson }
    : parsedJson;

  const validated = parseGoldenSet(candidateObject);
  return {
    ...validated,
    name: suiteName,
    cases: validated.cases.map((c) => ({
      ...c,
      reviewed: false,
    })),
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function extractTagsFromTrace(record: Record<string, unknown>): string[] {
  const tags = new Set<string>(['imported-trace']);
  if (Array.isArray(record.tags)) {
    for (const tag of record.tags) {
      if (typeof tag === 'string' && tag.trim().length > 0) {
        tags.add(tag.trim());
      }
    }
  }
  const cluster = record.errorCluster ?? record.failureCluster ?? record.cluster;
  if (typeof cluster === 'string' && cluster.trim().length > 0) {
    tags.add(cluster.trim());
  }
  return Array.from(tags);
}

export function importFailedTracesToGoldenSet(
  jsonlText: string,
  options: ImportFailedTracesOptions,
): GoldenSet {
  const suiteName = options.suiteName.trim();
  if (suiteName.length === 0) {
    throw new GateError(
      'GATE_SCHEMA_INVALID',
      EXIT_HARNESS_ERROR,
      'importFailedTracesToGoldenSet requires a non-empty suiteName',
    );
  }

  const maxCases = options.maxCases ?? DEFAULT_MAX_IMPORTED_CASES;
  if (!Number.isInteger(maxCases) || maxCases < 1) {
    throw new GateError(
      'GATE_SCHEMA_INVALID',
      EXIT_HARNESS_ERROR,
      `maxCases must be a positive integer, got ${String(maxCases)}`,
    );
  }

  const lines = jsonlText.split(/\r?\n/);
  const seenHashes = new Set<string>();
  const usedIds = new Set<string>();
  const cases: GoldenCase[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i]?.trim() ?? '';
    if (rawLine.length === 0) {
      continue;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawLine) as unknown;
    } catch (err) {
      throw new GateError(
        'GATE_SCHEMA_INVALID',
        EXIT_HARNESS_ERROR,
        `Invalid JSONL at line ${String(i + 1)}: ${err instanceof Error ? err.message : String(err)}`,
        { line: i + 1 },
        { cause: err },
      );
    }

    if (!isPlainRecord(parsed)) {
      throw new GateError(
        'GATE_SCHEMA_INVALID',
        EXIT_HARNESS_ERROR,
        `Invalid JSONL trace record at line ${String(i + 1)}: expected a JSON object`,
        { line: i + 1 },
      );
    }

    if (parsed.passed !== false) {
      continue;
    }

    if (parsed.input === undefined) {
      throw new GateError(
        'GATE_SCHEMA_INVALID',
        EXIT_HARNESS_ERROR,
        `Failed trace record at line ${String(i + 1)} is missing required "input" field`,
        { line: i + 1 },
      );
    }

    const inputDigest = hashInput(parsed.input);
    if (seenHashes.has(inputDigest)) {
      continue;
    }
    seenHashes.add(inputDigest);

    const baseId =
      typeof parsed.id === 'string' && parsed.id.trim().length > 0
        ? parsed.id.trim()
        : `trace-${inputDigest.slice(0, 12)}`;
    let caseId = baseId;
    let suffix = 1;
    while (usedIds.has(caseId)) {
      suffix += 1;
      caseId = `${baseId}-${String(suffix)}`;
    }
    usedIds.add(caseId);

    const description =
      typeof parsed.error === 'string' && parsed.error.trim().length > 0
        ? `Imported failure: ${parsed.error.trim()}`
        : undefined;

    cases.push({
      id: caseId,
      ...(description !== undefined ? { description } : {}),
      input: parsed.input as GoldenCase['input'],
      tags: extractTagsFromTrace(parsed),
      critical: parsed.critical === true,
      reviewed: false,
      rubric: [],
    });

    if (cases.length >= maxCases) {
      break;
    }
  }

  if (cases.length === 0) {
    throw new GateError(
      'GATE_SCHEMA_INVALID',
      EXIT_HARNESS_ERROR,
      'No failed trace records (passed === false) were found in JSONL input',
    );
  }

  return parseGoldenSet({
    schemaVersion: '1.0',
    name: suiteName,
    cases,
  });
}

export function assertReviewedCases(goldenSet: GoldenSet): void {
  const unreviewedIds = goldenSet.cases
    .filter((testCase) => testCase.reviewed === false)
    .map((testCase) => testCase.id);

  if (unreviewedIds.length > 0) {
    throw new GateError(
      'GATE_POLICY_VIOLATION',
      EXIT_ASSERTION_FAILURE,
      `GoldenSet "${goldenSet.name}" contains ${String(unreviewedIds.length)} unreviewed case(s): ${unreviewedIds.join(', ')}`,
      { suiteName: goldenSet.name, unreviewedIds },
    );
  }
}
