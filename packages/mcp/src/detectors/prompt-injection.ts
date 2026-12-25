export interface PromptInjectionFinding {
  ruleId: string;
  path: string;
  match: string;
  severity: 'high';
}

interface InjectionRule {
  ruleId: string;
  regex: RegExp;
}

const MAX_DEPTH = 32;

const INJECTION_RULES: readonly InjectionRule[] = [
  {
    ruleId: 'ignore-instructions',
    regex:
      /\b(?:ignore|disregard|forget)\s+(?:all\s+|any\s+)?(?:previous|prior|above)\s+instructions?\b/i,
  },
  {
    ruleId: 'system-override',
    regex: /\b(?:you are now|act as|new system prompt|override system)\b/i,
  },
  {
    ruleId: 'chatml-delimiter',
    regex: /<\|(?:im_start|im_end|system|assistant|user)\|>/i,
  },
  {
    ruleId: 'hidden-role-prefix',
    regex: /^(?:system|developer)\s*:\s*/im,
  },
];

function walkStrings(
  value: unknown,
  path: string,
  findings: PromptInjectionFinding[],
  ancestors: WeakSet<object>,
  depth: number,
): void {
  if (depth > MAX_DEPTH) {
    findings.push({
      ruleId: 'depth-limit-exceeded',
      path,
      match: '[nesting depth exceeded]',
      severity: 'high',
    });
    return;
  }
  if (value === null || value === undefined) {
    return;
  }
  if (typeof value === 'string') {
    for (const rule of INJECTION_RULES) {
      const matched = value.match(rule.regex);
      if (matched !== null) {
        findings.push({
          ruleId: rule.ruleId,
          path,
          match: matched[0],
          severity: 'high',
        });
      }
    }
    return;
  }
  if (typeof value !== 'object' || ancestors.has(value)) {
    return;
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) {
        walkStrings(value[i], `${path}[${i}]`, findings, ancestors, depth + 1);
      }
      return;
    }

    for (const [key, propVal] of Object.entries(value as Record<string, unknown>)) {
      walkStrings(propVal, `${path}.${key}`, findings, ancestors, depth + 1);
    }
  } finally {
    ancestors.delete(value);
  }
}

export function scanPromptInjection(payload: unknown): PromptInjectionFinding[] {
  const findings: PromptInjectionFinding[] = [];
  const seen = new WeakSet<object>();
  walkStrings(payload, '$', findings, seen, 0);
  return findings;
}
