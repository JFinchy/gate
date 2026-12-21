import { EXIT_HARNESS_ERROR, GateError } from '@gate/core';
import { z } from 'zod';
import type { SensitiveRule } from './native.js';

const SENSITIVE_TAG_RE = /@sensitive:([A-Z][A-Z0-9_]*)/;

interface ZodDefLike {
  typeName?: string | undefined;
  innerType?: z.ZodTypeAny | undefined;
  schema?: z.ZodTypeAny | undefined;
  type?: z.ZodTypeAny | undefined;
  valueType?: z.ZodTypeAny | undefined;
}

function parseSensitiveEntity(description: string | undefined): string | undefined {
  if (description === undefined) {
    return undefined;
  }
  const match = description.match(SENSITIVE_TAG_RE);
  if (match !== null) {
    return match[1];
  }
  if (description.includes('@sensitive')) {
    throw new GateError(
      'GATE_PII_FAIL_CLOSED',
      EXIT_HARNESS_ERROR,
      `Invalid @sensitive annotation format in schema description: "${description}". Expected "@sensitive:<UPPERCASE_TYPE>".`,
    );
  }
  return undefined;
}

function unwrapSchema(
  schema: z.ZodTypeAny,
  inheritedEntity?: string,
): { inner: z.ZodTypeAny; entityType: string | undefined } {
  let current: z.ZodTypeAny = schema;
  let entityType = parseSensitiveEntity(current.description) ?? inheritedEntity;

  while (true) {
    const def = current._def as ZodDefLike;
    const typeName = def.typeName;
    if (
      (typeName === 'ZodOptional' ||
        typeName === 'ZodNullable' ||
        typeName === 'ZodDefault' ||
        typeName === 'ZodCatch' ||
        typeName === 'ZodReadonly' ||
        typeName === 'ZodBranded') &&
      def.innerType !== undefined
    ) {
      current = def.innerType;
      entityType = parseSensitiveEntity(current.description) ?? entityType;
      continue;
    }
    if (typeName === 'ZodEffects' && def.schema !== undefined) {
      current = def.schema;
      entityType = parseSensitiveEntity(current.description) ?? entityType;
      continue;
    }
    break;
  }

  return { inner: current, entityType };
}

function walkZodSchema(
  schema: z.ZodTypeAny,
  path: string[],
  rules: SensitiveRule[],
  inheritedEntity?: string,
): void {
  const { inner, entityType } = unwrapSchema(schema, inheritedEntity);
  const def = inner._def as ZodDefLike;

  if (inner instanceof z.ZodObject) {
    if (entityType !== undefined) {
      throw new GateError(
        'GATE_PII_FAIL_CLOSED',
        EXIT_HARNESS_ERROR,
        `Cannot apply @sensitive:${entityType} directly to a ZodObject container at "${path.join('.') || '$'}"; annotate leaf fields instead.`,
      );
    }
    const shape = inner.shape as Record<string, z.ZodTypeAny>;
    for (const [key, fieldSchema] of Object.entries(shape)) {
      walkZodSchema(fieldSchema, [...path, key], rules);
    }
    return;
  }

  if (inner instanceof z.ZodArray) {
    const element = inner.element as z.ZodTypeAny;
    walkZodSchema(element, [...path, '*'], rules, entityType);
    return;
  }

  if (def.typeName === 'ZodRecord' && def.valueType !== undefined) {
    walkZodSchema(def.valueType, [...path, '*'], rules, entityType);
    return;
  }

  if (entityType !== undefined && path.length > 0) {
    rules.push({
      path,
      entityType,
    });
  }
}

export function extractSensitiveRules(schema: z.ZodTypeAny): SensitiveRule[] {
  const rules: SensitiveRule[] = [];
  walkZodSchema(schema, [], rules);
  return rules;
}
