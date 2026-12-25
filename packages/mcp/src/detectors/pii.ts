import { randomUUID } from 'node:crypto';
import {
  EXIT_ASSERTION_FAILURE,
  GateError,
  type PiiFinding,
  type PiiScanner,
  type PiiSession,
  type RedactResult,
} from '@gate/core';

const MAX_DEPTH = 32;

interface PatternRule {
  entityType: string;
  regex: RegExp;
  validate?: (match: string) => boolean;
}

function passesLuhn(raw: string): boolean {
  const digits = raw.replace(/\D/g, '');
  if (digits.length < 13 || digits.length > 16) {
    return false;
  }
  let sum = 0;
  let shouldDouble = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    const ch = digits[i];
    if (ch === undefined) {
      return false;
    }
    let digit = Number.parseInt(ch, 10);
    if (Number.isNaN(digit)) {
      return false;
    }
    if (shouldDouble) {
      digit *= 2;
      if (digit > 9) {
        digit -= 9;
      }
    }
    sum += digit;
    shouldDouble = !shouldDouble;
  }
  return sum % 10 === 0;
}

const PII_RULES: readonly PatternRule[] = [
  {
    entityType: 'API_KEY',
    regex: /\b(?:sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{20,})\b/g,
  },
  {
    entityType: 'EMAIL',
    regex: /\b[a-zA-Z0-9._%+-]{1,64}@[a-zA-Z0-9.-]{1,253}\.[a-zA-Z]{2,24}\b/g,
  },
  {
    entityType: 'SSN',
    regex: /\b\d{3}-\d{2}-\d{4}\b/g,
  },
  {
    entityType: 'CREDIT_CARD',
    regex: /\b(?:\d[ -]?){12,15}\d\b/g,
    validate: passesLuhn,
  },
  {
    entityType: 'PHONE',
    regex: /(?<!\w)(?:\+?1[-.\s]?)?(?:\(\d{3}\)|\d{3})[-.\s]\d{3}[-.\s]\d{4}\b/g,
  },
];

class InMemoryPiiSession implements PiiSession {
  readonly sessionId = randomUUID();
  disposed = false;
  readonly counters = new Map<string, number>();
  readonly valueToToken = new Map<string, string>();
  readonly tokenToValue = new Map<string, string>();

  get tokenCount(): number {
    return this.tokenToValue.size;
  }

  getOrCreateToken(entityType: string, rawValue: string): string {
    const key = `${entityType}\0${rawValue}`;
    const existing = this.valueToToken.get(key);
    if (existing !== undefined) {
      return existing;
    }
    const nextNum = (this.counters.get(entityType) ?? 0) + 1;
    this.counters.set(entityType, nextNum);
    const token = `[${entityType}_${nextNum}]`;
    this.valueToToken.set(key, token);
    this.tokenToValue.set(token, rawValue);
    return token;
  }

  dispose(): void {
    this.disposed = true;
    this.counters.clear();
    this.valueToToken.clear();
    this.tokenToValue.clear();
  }
}

function redactString(
  input: string,
  path: string,
  session: InMemoryPiiSession,
  findings: PiiFinding[],
): string {
  let output = input;
  for (const rule of PII_RULES) {
    const regex = new RegExp(rule.regex.source, rule.regex.flags);
    output = output.replace(regex, (matched) => {
      if (rule.validate !== undefined && !rule.validate(matched)) {
        return matched;
      }
      const token = session.getOrCreateToken(rule.entityType, matched);
      findings.push({
        entityType: rule.entityType,
        path,
        redactedToken: token,
      });
      return token;
    });
  }
  return output;
}

function walkAndRedact(
  value: unknown,
  path: string,
  session: InMemoryPiiSession,
  findings: PiiFinding[],
  ancestors: WeakSet<object>,
  depth: number,
): unknown {
  if (depth > MAX_DEPTH) {
    throw new GateError(
      'GATE_PII_FAIL_CLOSED',
      EXIT_ASSERTION_FAILURE,
      `PII scanner exceeded max traversal depth (${MAX_DEPTH}) at "${path}"`,
    );
  }
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === 'string') {
    return redactString(value, path, session, findings);
  }
  if (typeof value !== 'object') {
    return value;
  }
  if (ancestors.has(value)) {
    throw new GateError(
      'GATE_PII_FAIL_CLOSED',
      EXIT_ASSERTION_FAILURE,
      `Circular reference detected during PII redaction at "${path}"`,
    );
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item, idx) =>
        walkAndRedact(item, `${path}[${idx}]`, session, findings, ancestors, depth + 1),
      );
    }

    if (value instanceof Uint8Array || Buffer.isBuffer(value)) {
      const decoded = Buffer.from(value).toString('utf8');
      return redactString(decoded, `${path}[bytes]`, session, findings);
    }

    if (value instanceof Map) {
      const out = new Map<unknown, unknown>();
      let idx = 0;
      for (const [k, v] of value.entries()) {
        const redactedKey = walkAndRedact(
          k,
          `${path}.[mapKey:${idx}]`,
          session,
          findings,
          ancestors,
          depth + 1,
        );
        const redactedVal = walkAndRedact(
          v,
          `${path}.[mapVal:${idx}]`,
          session,
          findings,
          ancestors,
          depth + 1,
        );
        out.set(redactedKey, redactedVal);
        idx += 1;
      }
      return out;
    }

    if (value instanceof Set) {
      const out = new Set<unknown>();
      let idx = 0;
      for (const item of value.values()) {
        out.add(walkAndRedact(item, `${path}[${idx}]`, session, findings, ancestors, depth + 1));
        idx += 1;
      }
      return out;
    }

    if (value instanceof Error) {
      const out: Record<string, unknown> = {
        name: value.name,
        message: redactString(value.message, `${path}.message`, session, findings),
      };
      for (const [key, propVal] of Object.entries(value as unknown as Record<string, unknown>)) {
        const redactedKey = redactString(key, `${path}.[key]`, session, findings);
        out[redactedKey] = walkAndRedact(
          propVal,
          `${path}.${redactedKey}`,
          session,
          findings,
          ancestors,
          depth + 1,
        );
      }
      return out;
    }

    const out: Record<string, unknown> = {};
    for (const [key, propVal] of Object.entries(value as Record<string, unknown>)) {
      const redactedKey = redactString(key, `${path}.[key]`, session, findings);
      out[redactedKey] = walkAndRedact(
        propVal,
        `${path}.${redactedKey}`,
        session,
        findings,
        ancestors,
        depth + 1,
      );
    }
    return out;
  } finally {
    ancestors.delete(value);
  }
}

const TOKEN_SCAN_RE = /\[[A-Z0-9_]+_\d+\]/g;

export class DefaultRegexPiiScanner implements PiiScanner {
  scan(payload: unknown): PiiFinding[] {
    const result = this.redact(payload);
    try {
      return result.findings;
    } finally {
      result.session.dispose();
    }
  }

  redact<T>(payload: T): RedactResult<T> {
    const session = new InMemoryPiiSession();
    const findings: PiiFinding[] = [];
    const seen = new WeakSet<object>();
    const redacted = walkAndRedact(payload, '$', session, findings, seen, 0) as T;
    return {
      redacted,
      findings,
      session,
    };
  }

  rehydrate(text: string, session: PiiSession): string {
    if (!(session instanceof InMemoryPiiSession) || session.disposed) {
      throw new GateError(
        'GATE_PII_FAIL_CLOSED',
        EXIT_ASSERTION_FAILURE,
        'Cannot rehydrate text: PII session is invalid or already disposed',
      );
    }
    return text.replace(TOKEN_SCAN_RE, (token) => session.tokenToValue.get(token) ?? token);
  }
}

const DEFAULT_SCANNER_SYMBOL = Symbol.for('@gate/mcp/defaultPiiScanner');
const globalScannerStore = globalThis as Record<symbol, PiiScanner | undefined>;

export function getDefaultPiiScanner(): PiiScanner {
  let scanner = globalScannerStore[DEFAULT_SCANNER_SYMBOL];
  if (scanner === undefined) {
    scanner = new DefaultRegexPiiScanner();
    globalScannerStore[DEFAULT_SCANNER_SYMBOL] = scanner;
  }
  return scanner;
}

export function setDefaultPiiScanner(scanner: PiiScanner): void {
  globalScannerStore[DEFAULT_SCANNER_SYMBOL] = scanner;
}
