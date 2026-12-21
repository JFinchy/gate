import { loadNativePii } from './native.js';

export function piiEngineVersion(): string {
  return loadNativePii().piiEngineVersion();
}
