export {
  disposeSession,
  piiEngineVersion,
  redactJson,
  rehydrateText,
  sessionTokenCount,
  type NativeFinding,
  type NativeRedactOutput,
  type NativeSessionHandle,
  type SensitiveRule,
} from './native-ops.js';

export { createZodPiiFence, type PiiFence } from './fence.js';
export { createZodPiiGuardrail } from './guardrail.js';
export { extractSensitiveRules } from './zod-walker.js';
