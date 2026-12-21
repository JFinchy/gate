import { z } from 'zod';

export const PiiFindingSchema = z.object({
  entityType: z.string().min(1),
  path: z.string().min(1),
  redactedToken: z.string().min(1),
});

export interface PiiFinding {
  entityType: string;
  path: string;
  redactedToken: string;
}

export interface PiiSession {
  readonly sessionId: string;
  readonly tokenCount: number;
  dispose(): void;
}

export interface RedactResult<T = unknown> {
  redacted: T;
  findings: PiiFinding[];
  session: PiiSession;
}

export interface PiiScanner {
  scan(payload: unknown): PiiFinding[];
  redact<T>(payload: T): RedactResult<T>;
  rehydrate(text: string, session: PiiSession): string;
}
