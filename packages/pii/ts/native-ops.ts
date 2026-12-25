import {
  type NativeFinding,
  type NativeRedactOutput,
  type NativeSessionHandle,
  type SegmentExclusion,
  type SensitiveRule,
  loadNativePii,
} from './native.js';

export type {
  NativeFinding,
  NativeRedactOutput,
  NativeSessionHandle,
  SegmentExclusion,
  SensitiveRule,
};

export function piiEngineVersion(): string {
  return loadNativePii().piiEngineVersion();
}

export function redactJson(jsonStr: string, rules: SensitiveRule[]): NativeRedactOutput {
  return loadNativePii().redactJson(jsonStr, rules);
}

export function scanJson(jsonStr: string, rules: SensitiveRule[]): NativeFinding[] {
  return loadNativePii().scanJson(jsonStr, rules);
}

export function rehydrateText(text: string, handle: NativeSessionHandle): string {
  return loadNativePii().rehydrateText(text, handle);
}

export function disposeSession(handle: NativeSessionHandle): void {
  loadNativePii().disposeSession(handle);
}

export function sessionTokenCount(handle: NativeSessionHandle): number {
  return loadNativePii().sessionTokenCount(handle);
}
