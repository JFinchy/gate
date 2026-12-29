import type { GuardrailCheck, PiiFinding, PiiSession, RedactResult } from '@gate/core';

export interface NerEntitySpan {
  entityType: string;
  start: number;
  end: number;
  score: number;
}

export interface AsyncNerModelBackend {
  detect(text: string): Promise<NerEntitySpan[]> | NerEntitySpan[];
  dispose?(): Promise<void> | void;
}

export interface SyncNerModelBackend {
  detect(text: string): NerEntitySpan[];
  dispose?(): void;
}

export interface AsyncPiiScanner {
  scanAsync(payload: unknown): Promise<PiiFinding[]>;
  redactAsync<T>(payload: T): Promise<RedactResult<T>>;
  rehydrate(text: string, session: PiiSession): string;
  asGuardrailCheck(name?: string): GuardrailCheck;
  dispose?(): Promise<void>;
}

export interface CreateOnnxPiiScannerOptions {
  modelPath?: string | undefined;
  threshold?: number | undefined;
  backend?: AsyncNerModelBackend | undefined;
}

export interface CreateSyncOnnxPiiScannerOptions {
  backend: SyncNerModelBackend;
  threshold?: number | undefined;
}
