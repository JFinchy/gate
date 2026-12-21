import { existsSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXIT_HARNESS_ERROR, GateError } from '@gate/core';

export interface SensitiveRule {
  path: string[];
  entityType: string;
}

export interface NativeFinding {
  entityType: string;
  path: string;
  redactedToken: string;
}

export type NativeSessionHandle = object;

export interface NativeRedactOutput {
  redactedJson: string;
  findings: NativeFinding[];
  sessionId: string;
  tokenCount: number;
  handle: NativeSessionHandle;
}

export interface NativePiiBinding {
  piiEngineVersion(): string;
  redactJson(jsonStr: string, rules: SensitiveRule[]): NativeRedactOutput;
  rehydrateText(text: string, handle: NativeSessionHandle): string;
  disposeSession(handle: NativeSessionHandle): void;
  sessionTokenCount(handle: NativeSessionHandle): number;
}

function findNativeAddonPath(): string {
  const currentDir = dirname(fileURLToPath(import.meta.url));
  const pkgRoot = resolve(currentDir, '..');
  if (!existsSync(pkgRoot)) {
    throw new GateError(
      'GATE_PII_FAIL_CLOSED',
      EXIT_HARNESS_ERROR,
      `Native PII package root does not exist: ${pkgRoot}`,
    );
  }
  const entries = readdirSync(pkgRoot);
  const addonName = entries.find((name) => name.startsWith('gate-pii') && name.endsWith('.node'));
  if (addonName === undefined) {
    throw new GateError(
      'GATE_PII_FAIL_CLOSED',
      EXIT_HARNESS_ERROR,
      `Native @gate/pii addon (.node) not found in ${pkgRoot}. Run "pnpm --filter @gate/pii build:debug".`,
    );
  }
  return resolve(pkgRoot, addonName);
}

let cachedBinding: NativePiiBinding | undefined;

export function loadNativePii(): NativePiiBinding {
  if (cachedBinding !== undefined) {
    return cachedBinding;
  }
  const addonPath = findNativeAddonPath();
  try {
    const require = createRequire(import.meta.url);
    cachedBinding = require(addonPath) as NativePiiBinding;
    return cachedBinding;
  } catch (err) {
    throw new GateError(
      'GATE_PII_FAIL_CLOSED',
      EXIT_HARNESS_ERROR,
      `Failed to load native @gate/pii addon at ${addonPath}: ${err instanceof Error ? err.message : String(err)}`,
      { addonPath },
      { cause: err },
    );
  }
}
