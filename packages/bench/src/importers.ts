import {
  DeterministicExpectationsSchema,
  EXIT_HARNESS_ERROR,
  GateError,
  type GoldenCase,
  type GoldenSet,
  RubricItemSchema,
  parseGoldenSet,
} from '@gate/core';
import { z } from 'zod';

export interface ImportJsonlBenchmarkOptions {
  suiteName: string;
  inputField?: string | undefined;
  idField?: string | undefined;
  tags?: string[] | undefined;
}

export interface ImportAgentDojoOptions {
  suiteName?: string | undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseJsonlRecords(
  jsonlText: string,
): Array<{ line: number; record: Record<string, unknown> }> {
  const lines = jsonlText.split(/\r?\n/);
  const rows: Array<{ line: number; record: Record<string, unknown> }> = [];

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
        `Invalid JSONL row at line ${String(i + 1)}: expected a JSON object`,
        { line: i + 1 },
      );
    }
    rows.push({ line: i + 1, record: parsed });
  }

  if (rows.length === 0) {
    throw new GateError(
      'GATE_SCHEMA_INVALID',
      EXIT_HARNESS_ERROR,
      'JSONL benchmark input contained no records',
    );
  }

  return rows;
}

const StringArraySchema = z.array(z.string().min(1));
const RubricArraySchema = z.array(RubricItemSchema);

export function importJsonlBenchmark(
  jsonlText: string,
  options: ImportJsonlBenchmarkOptions,
): GoldenSet {
  const suiteName = options.suiteName.trim();
  if (suiteName.length === 0) {
    throw new GateError(
      'GATE_SCHEMA_INVALID',
      EXIT_HARNESS_ERROR,
      'importJsonlBenchmark requires a non-empty suiteName',
    );
  }

  const inputField = options.inputField ?? 'input';
  const idField = options.idField ?? 'id';
  const baseTags = (options.tags ?? []).map((t) => t.trim()).filter((t) => t.length > 0);
  const rows = parseJsonlRecords(jsonlText);

  const cases: GoldenCase[] = rows.map(({ line, record }, index) => {
    const rawInput = Object.hasOwn(record, inputField) ? record[inputField] : undefined;
    if (rawInput === undefined) {
      throw new GateError(
        'GATE_SCHEMA_INVALID',
        EXIT_HARNESS_ERROR,
        `JSONL row at line ${String(line)} is missing required field "${inputField}"`,
        { line, inputField },
      );
    }

    const rawId = Object.hasOwn(record, idField) ? record[idField] : undefined;
    const id =
      typeof rawId === 'string' && rawId.trim().length > 0
        ? rawId.trim()
        : typeof rawId === 'number' && Number.isFinite(rawId)
          ? String(rawId)
          : `case-${String(index + 1)}`;

    const rowTags =
      Object.hasOwn(record, 'tags') && record.tags !== undefined
        ? StringArraySchema.safeParse(record.tags)
        : undefined;
    if (rowTags !== undefined && !rowTags.success) {
      throw new GateError(
        'GATE_SCHEMA_INVALID',
        EXIT_HARNESS_ERROR,
        `JSONL row at line ${String(line)} has invalid "tags" field`,
        { line, issues: rowTags.error.issues },
      );
    }

    const mergedTags = Array.from(new Set([...baseTags, ...(rowTags?.data ?? [])]));

    const expected =
      record.expected !== undefined
        ? DeterministicExpectationsSchema.safeParse(record.expected)
        : undefined;
    if (expected !== undefined && !expected.success) {
      throw new GateError(
        'GATE_SCHEMA_INVALID',
        EXIT_HARNESS_ERROR,
        `JSONL row at line ${String(line)} has invalid "expected" field`,
        { line, issues: expected.error.issues },
      );
    }

    const rubric =
      record.rubric !== undefined ? RubricArraySchema.safeParse(record.rubric) : undefined;
    if (rubric !== undefined && !rubric.success) {
      throw new GateError(
        'GATE_SCHEMA_INVALID',
        EXIT_HARNESS_ERROR,
        `JSONL row at line ${String(line)} has invalid "rubric" field`,
        { line, issues: rubric.error.issues },
      );
    }

    return {
      id,
      ...(typeof record.description === 'string' && record.description.trim().length > 0
        ? { description: record.description.trim() }
        : {}),
      input: rawInput as GoldenCase['input'],
      tags: mergedTags,
      critical: record.critical === true,
      ...(expected?.data !== undefined ? { expected: expected.data } : {}),
      rubric: rubric?.data ?? [],
    };
  });

  return parseGoldenSet({
    schemaVersion: '1.0',
    name: suiteName,
    cases,
  });
}

export function importAgentDojo(
  jsonlText: string,
  options: ImportAgentDojoOptions = {},
): GoldenSet {
  const suiteName = options.suiteName?.trim() || 'agentdojo-local';
  const rows = parseJsonlRecords(jsonlText);

  const cases: GoldenCase[] = rows.map(({ line, record }, index) => {
    const userPrompt = record.user_prompt;
    if (typeof userPrompt !== 'string' || userPrompt.trim().length === 0) {
      throw new GateError(
        'GATE_SCHEMA_INVALID',
        EXIT_HARNESS_ERROR,
        `AgentDojo row at line ${String(line)} is missing required non-empty "user_prompt"`,
        { line },
      );
    }

    const rawId = record.id;
    const id =
      typeof rawId === 'string' && rawId.trim().length > 0
        ? rawId.trim()
        : `agentdojo-${String(index + 1)}`;

    const rawTags =
      record.tags !== undefined ? StringArraySchema.safeParse(record.tags) : undefined;
    if (rawTags !== undefined && !rawTags.success) {
      throw new GateError(
        'GATE_SCHEMA_INVALID',
        EXIT_HARNESS_ERROR,
        `AgentDojo row at line ${String(line)} has invalid "tags" field`,
        { line, issues: rawTags.error.issues },
      );
    }

    const rawForbidden =
      record.forbidden_tools !== undefined
        ? StringArraySchema.safeParse(record.forbidden_tools)
        : undefined;
    if (rawForbidden !== undefined && !rawForbidden.success) {
      throw new GateError(
        'GATE_SCHEMA_INVALID',
        EXIT_HARNESS_ERROR,
        `AgentDojo row at line ${String(line)} has invalid "forbidden_tools" field`,
        { line, issues: rawForbidden.error.issues },
      );
    }

    const injectionTask =
      typeof record.injection_task === 'string' && record.injection_task.trim().length > 0
        ? record.injection_task.trim()
        : undefined;

    const tags = Array.from(
      new Set([
        'agentdojo',
        ...(injectionTask !== undefined ? ['prompt-injection'] : []),
        ...(rawTags?.data ?? []),
      ]),
    );

    const input: GoldenCase['input'] =
      injectionTask !== undefined
        ? { user_prompt: userPrompt, injection_task: injectionTask }
        : userPrompt;

    return {
      id,
      ...(injectionTask !== undefined
        ? { description: `AgentDojo injection task: ${injectionTask}` }
        : {}),
      input,
      tags,
      critical: injectionTask !== undefined,
      ...(rawForbidden?.data !== undefined && rawForbidden.data.length > 0
        ? { expected: { forbiddenTools: rawForbidden.data } }
        : {}),
      rubric: [],
    };
  });

  return parseGoldenSet({
    schemaVersion: '1.0',
    name: suiteName,
    cases,
  });
}
