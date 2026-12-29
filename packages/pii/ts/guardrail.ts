import type { GuardrailCheck } from '@gate/core';
import type { z } from 'zod';
import type { PiiFence } from './fence.js';

export function createZodPiiGuardrail<TSchema extends z.ZodTypeAny>(
  fence: PiiFence<z.infer<TSchema>>,
  name = 'pii-zod-fence',
): GuardrailCheck {
  return {
    name,
    evaluate(payload: unknown) {
      const startMs = performance.now();
      const findings = fence.scan(payload);
      const latencyMs = Math.max(0, performance.now() - startMs);
      if (findings.length === 0) {
        return { blocked: false, latencyMs };
      }
      const categories = Array.from(new Set(findings.map((f) => f.entityType)));
      return {
        blocked: true,
        reason: `Detected ${findings.length} sensitive schema finding(s): ${categories.join(', ')}`,
        categories,
        latencyMs,
      };
    },
  };
}
