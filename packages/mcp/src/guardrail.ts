import type { GuardrailCheck, PiiScanner } from '@gate/core';
import { getDefaultPiiScanner } from './detectors/pii.js';
import { scanPromptInjection } from './detectors/prompt-injection.js';

export function createPromptInjectionGuardrail(name = 'mcp-prompt-injection'): GuardrailCheck {
  return {
    name,
    evaluate(payload: unknown) {
      const startMs = performance.now();
      const findings = scanPromptInjection(payload);
      const latencyMs = Math.max(0, performance.now() - startMs);
      if (findings.length === 0) {
        return { blocked: false, latencyMs };
      }
      const categories = Array.from(new Set(findings.map((f) => f.ruleId)));
      return {
        blocked: true,
        reason: `Detected ${findings.length} prompt injection tripwire(s): ${categories.join(', ')}`,
        categories,
        latencyMs,
      };
    },
  };
}

export function createPiiGuardrail(scanner?: PiiScanner, name = 'mcp-pii'): GuardrailCheck {
  return {
    name,
    evaluate(payload: unknown) {
      const activeScanner = scanner ?? getDefaultPiiScanner();
      const startMs = performance.now();
      const findings = activeScanner.scan(payload);
      const latencyMs = Math.max(0, performance.now() - startMs);
      if (findings.length === 0) {
        return { blocked: false, latencyMs };
      }
      const categories = Array.from(new Set(findings.map((f) => f.entityType)));
      return {
        blocked: true,
        reason: `Detected ${findings.length} PII finding(s): ${categories.join(', ')}`,
        categories,
        latencyMs,
      };
    },
  };
}
