import { EXIT_HARNESS_ERROR, GateError } from '@gate/core';
import type { z } from 'zod';
import type { SegmentExclusion, SensitiveRule } from './native.js';

const SENSITIVE_TAG_RE = /@sensitive:([A-Z][A-Z0-9_]*)/;

interface ZodDefLike {
  typeName?: string | undefined;
  innerType?: z.ZodTypeAny | undefined;
  schema?: z.ZodTypeAny | undefined;
  type?: z.ZodTypeAny | undefined;
  keyType?: z.ZodTypeAny | undefined;
  valueType?: z.ZodTypeAny | undefined;
  shape?: Record<string, z.ZodTypeAny> | (() => Record<string, z.ZodTypeAny>) | undefined;
  catchall?: z.ZodTypeAny | undefined;
  getter?: (() => z.ZodTypeAny) | undefined;
  options?: readonly z.ZodTypeAny[] | Map<unknown, z.ZodTypeAny> | undefined;
  left?: z.ZodTypeAny | undefined;
  right?: z.ZodTypeAny | undefined;
  in?: z.ZodTypeAny | undefined;
  out?: z.ZodTypeAny | undefined;
  items?: readonly z.ZodTypeAny[] | undefined;
  rest?: z.ZodTypeAny | null | undefined;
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
        typeName === 'ZodReadonly') &&
      def.innerType !== undefined
    ) {
      current = def.innerType;
      entityType = parseSensitiveEntity(current.description) ?? entityType;
      continue;
    }
    if (typeName === 'ZodBranded' && def.type !== undefined) {
      current = def.type;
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

function containsSensitiveAnnotation(schema: z.ZodTypeAny, visited = new Set<object>()): boolean {
  const { inner, entityType } = unwrapSchema(schema);
  if (entityType !== undefined) {
    return true;
  }
  if (visited.has(inner)) {
    return false;
  }
  visited.add(inner);

  const def = inner._def as ZodDefLike;
  if (def.typeName === 'ZodLazy' && typeof def.getter === 'function') {
    return containsSensitiveAnnotation(def.getter(), visited);
  }
  if (def.typeName === 'ZodObject') {
    const rawShape = def.shape;
    const shape = typeof rawShape === 'function' ? rawShape() : (rawShape ?? {});
    for (const fieldSchema of Object.values(shape)) {
      if (containsSensitiveAnnotation(fieldSchema, visited)) {
        return true;
      }
    }
    if (def.catchall !== undefined) {
      const catchallTypeName = (def.catchall._def as ZodDefLike).typeName;
      if (catchallTypeName !== 'ZodNever' && containsSensitiveAnnotation(def.catchall, visited)) {
        return true;
      }
    }
    return false;
  }
  if (def.typeName === 'ZodArray' && def.type !== undefined) {
    return containsSensitiveAnnotation(def.type, visited);
  }
  if (def.typeName === 'ZodRecord' || def.typeName === 'ZodMap') {
    return (
      (def.keyType !== undefined && containsSensitiveAnnotation(def.keyType, visited)) ||
      (def.valueType !== undefined && containsSensitiveAnnotation(def.valueType, visited))
    );
  }
  if (def.typeName === 'ZodSet') {
    return def.valueType !== undefined && containsSensitiveAnnotation(def.valueType, visited);
  }
  if (
    (def.typeName === 'ZodUnion' || def.typeName === 'ZodDiscriminatedUnion') &&
    def.options !== undefined
  ) {
    const branchList = Array.isArray(def.options) ? def.options : Array.from(def.options.values());
    return branchList.some((branch) => containsSensitiveAnnotation(branch, visited));
  }
  if (def.typeName === 'ZodIntersection') {
    return (
      (def.left !== undefined && containsSensitiveAnnotation(def.left, visited)) ||
      (def.right !== undefined && containsSensitiveAnnotation(def.right, visited))
    );
  }
  if (def.typeName === 'ZodPipeline') {
    return (
      (def.in !== undefined && containsSensitiveAnnotation(def.in, visited)) ||
      (def.out !== undefined && containsSensitiveAnnotation(def.out, visited))
    );
  }
  if (def.typeName === 'ZodTuple' && Array.isArray(def.items)) {
    if (
      def.items.some((item) => item !== undefined && containsSensitiveAnnotation(item, visited))
    ) {
      return true;
    }
    return (
      def.rest !== undefined && def.rest !== null && containsSensitiveAnnotation(def.rest, visited)
    );
  }
  return false;
}

function walkZodSchema(
  schema: z.ZodTypeAny,
  path: string[],
  rules: SensitiveRule[],
  activeLazies: Set<object>,
  exclusions: readonly SegmentExclusion[],
  inheritedEntity?: string,
): void {
  const { inner, entityType } = unwrapSchema(schema, inheritedEntity);
  const def = inner._def as ZodDefLike;

  if (def.typeName === 'ZodLazy' && typeof def.getter === 'function') {
    if (activeLazies.has(inner)) {
      return;
    }
    activeLazies.add(inner);
    try {
      walkZodSchema(def.getter(), path, rules, activeLazies, exclusions, entityType);
    } finally {
      activeLazies.delete(inner);
    }
    return;
  }

  if (def.typeName === 'ZodObject') {
    if (entityType !== undefined) {
      throw new GateError(
        'GATE_PII_FAIL_CLOSED',
        EXIT_HARNESS_ERROR,
        `Cannot apply @sensitive:${entityType} directly to a ZodObject container at "${path.join('.') || '$'}"; annotate leaf fields instead.`,
      );
    }
    const rawShape = def.shape;
    const shape = typeof rawShape === 'function' ? rawShape() : (rawShape ?? {});
    const explicitKeys = Object.keys(shape);
    for (const [key, fieldSchema] of Object.entries(shape)) {
      walkZodSchema(fieldSchema, [...path, key], rules, activeLazies, exclusions);
    }
    if (def.catchall !== undefined) {
      const catchallTypeName = (def.catchall._def as ZodDefLike).typeName;
      if (catchallTypeName !== 'ZodNever') {
        const nextExclusions =
          explicitKeys.length > 0
            ? [...exclusions, { segmentIndex: path.length, keys: explicitKeys }]
            : exclusions;
        walkZodSchema(def.catchall, [...path, '*'], rules, activeLazies, nextExclusions);
      }
    }
    return;
  }

  if (def.typeName === 'ZodArray' && def.type !== undefined) {
    walkZodSchema(def.type, [...path, '*'], rules, activeLazies, exclusions, entityType);
    return;
  }

  if (def.typeName === 'ZodRecord' && def.valueType !== undefined) {
    if (def.keyType !== undefined && containsSensitiveAnnotation(def.keyType)) {
      throw new GateError(
        'GATE_PII_FAIL_CLOSED',
        EXIT_HARNESS_ERROR,
        `Unsupported @sensitive annotation on ZodRecord keyType at "${path.join('.') || '$'}".`,
      );
    }
    walkZodSchema(def.valueType, [...path, '*'], rules, activeLazies, exclusions, entityType);
    return;
  }

  if (def.typeName === 'ZodMap' || def.typeName === 'ZodSet') {
    const hasNestedSensitive =
      entityType !== undefined ||
      (def.typeName === 'ZodMap' &&
        def.keyType !== undefined &&
        containsSensitiveAnnotation(def.keyType)) ||
      (def.valueType !== undefined && containsSensitiveAnnotation(def.valueType));
    if (hasNestedSensitive) {
      throw new GateError(
        'GATE_PII_FAIL_CLOSED',
        EXIT_HARNESS_ERROR,
        `Unsupported non-JSON container "${def.typeName}" with @sensitive annotation at "${path.join('.') || '$'}".`,
      );
    }
    return;
  }

  if (
    (def.typeName === 'ZodUnion' || def.typeName === 'ZodDiscriminatedUnion') &&
    def.options !== undefined
  ) {
    const branchList = Array.isArray(def.options) ? def.options : Array.from(def.options.values());
    for (const branch of branchList) {
      walkZodSchema(branch, path, rules, activeLazies, exclusions, entityType);
    }
    return;
  }

  if (def.typeName === 'ZodIntersection' && def.left !== undefined && def.right !== undefined) {
    walkZodSchema(def.left, path, rules, activeLazies, exclusions, entityType);
    walkZodSchema(def.right, path, rules, activeLazies, exclusions, entityType);
    return;
  }

  if (def.typeName === 'ZodPipeline') {
    if (def.in !== undefined) {
      walkZodSchema(def.in, path, rules, activeLazies, exclusions, entityType);
    }
    if (def.out !== undefined) {
      walkZodSchema(def.out, path, rules, activeLazies, exclusions, entityType);
    }
    return;
  }

  if (def.typeName === 'ZodTuple' && Array.isArray(def.items)) {
    for (let i = 0; i < def.items.length; i += 1) {
      const itemSchema = def.items[i];
      if (itemSchema !== undefined) {
        walkZodSchema(
          itemSchema,
          [...path, String(i)],
          rules,
          activeLazies,
          exclusions,
          entityType,
        );
      }
    }
    if (def.rest !== undefined && def.rest !== null) {
      walkZodSchema(def.rest, [...path, '*'], rules, activeLazies, exclusions, entityType);
    }
    return;
  }

  if (entityType !== undefined) {
    if (path.length === 0) {
      throw new GateError(
        'GATE_PII_FAIL_CLOSED',
        EXIT_HARNESS_ERROR,
        `Root-level @sensitive:${entityType} primitive schemas are not supported; wrap the field in a ZodObject.`,
      );
    }
    rules.push({
      path,
      entityType,
      ...(exclusions.length > 0 ? { exclusions: [...exclusions] } : {}),
    });
  }
}

function serializeRuleKey(rule: SensitiveRule): string {
  const pathKey = rule.path.join('\0');
  if (rule.exclusions === undefined || rule.exclusions.length === 0) {
    return pathKey;
  }
  const exclKey = rule.exclusions
    .map((e) => `${e.segmentIndex}:${[...e.keys].sort().join(',')}`)
    .join('|');
  return `${pathKey}::${exclKey}`;
}

export function extractSensitiveRules(schema: z.ZodTypeAny): SensitiveRule[] {
  const rawRules: SensitiveRule[] = [];
  walkZodSchema(schema, [], rawRules, new Set<object>(), []);

  const seenByKey = new Map<string, SensitiveRule>();
  for (const rule of rawRules) {
    const key = serializeRuleKey(rule);
    const existing = seenByKey.get(key);
    if (existing !== undefined) {
      if (existing.entityType !== rule.entityType) {
        throw new GateError(
          'GATE_PII_FAIL_CLOSED',
          EXIT_HARNESS_ERROR,
          `Conflicting @sensitive annotations at path "${rule.path.join('.')}": "${existing.entityType}" vs "${rule.entityType}"`,
        );
      }
      continue;
    }
    seenByKey.set(key, rule);
  }
  return Array.from(seenByKey.values());
}
