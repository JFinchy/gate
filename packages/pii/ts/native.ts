import { existsSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXIT_HARNESS_ERROR, GateError } from '@gate/core';

export interface SegmentExclusion {
  segmentIndex: number;
  keys: string[];
}

export interface SensitiveRule {
  path: string[];
  entityType: string;
  exclusions?: SegmentExclusion[] | undefined;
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
  scanJson(jsonStr: string, rules: SensitiveRule[]): NativeFinding[];
  rehydrateText(text: string, handle: NativeSessionHandle): string;
  disposeSession(handle: NativeSessionHandle): void;
  sessionTokenCount(handle: NativeSessionHandle): number;
}

function getPreferredAddonCandidates(): string[] {
  const { platform, arch } = process;
  if (platform === 'darwin' && arch === 'arm64') {
    return ['gate-pii.darwin-arm64.node', 'gate-pii.darwin-universal.node'];
  }
  if (platform === 'darwin' && arch === 'x64') {
    return ['gate-pii.darwin-x64.node', 'gate-pii.darwin-universal.node'];
  }
  if (platform === 'linux' && arch === 'x64') {
    return ['gate-pii.linux-x64-gnu.node', 'gate-pii.linux-x64-musl.node'];
  }
  if (platform === 'linux' && arch === 'arm64') {
    return ['gate-pii.linux-arm64-gnu.node', 'gate-pii.linux-arm64-musl.node'];
  }
  if (platform === 'win32' && arch === 'x64') {
    return ['gate-pii.win32-x64-msvc.node'];
  }
  if (platform === 'win32' && arch === 'arm64') {
    return ['gate-pii.win32-arm64-msvc.node'];
  }
  return [`gate-pii.${platform}-${arch}.node`];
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
  const preferredCandidates = getPreferredAddonCandidates();
  for (const candidate of preferredCandidates) {
    if (entries.includes(candidate)) {
      return resolve(pkgRoot, candidate);
    }
  }
  const matches = entries.filter((name) => name.startsWith('gate-pii') && name.endsWith('.node'));
  if (matches.length === 1 && matches[0] !== undefined) {
    return resolve(pkgRoot, matches[0]);
  }
  throw new GateError(
    'GATE_PII_FAIL_CLOSED',
    EXIT_HARNESS_ERROR,
    `Native @gate/pii addon (.node) not found for ${process.platform}-${process.arch} in ${pkgRoot}. Run "pnpm --filter @gate/pii build:debug".`,
    { platform: process.platform, arch: process.arch, candidates: preferredCandidates, matches },
  );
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
