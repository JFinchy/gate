export type GateExitCode = 0 | 1 | 2;

export const EXIT_PASS = 0 as const;
export const EXIT_ASSERTION_FAILURE = 1 as const;
export const EXIT_HARNESS_ERROR = 2 as const;

export type GateErrorCode =
  | 'GATE_SCHEMA_INVALID'
  | 'GATE_BASELINE_MISSING'
  | 'GATE_BASELINE_INVALID'
  | 'GATE_POLICY_VIOLATION'
  | 'GATE_PII_FAIL_CLOSED'
  | 'GATE_MCP_SPAWN_FAILED'
  | 'GATE_MCP_TIMEOUT'
  | 'GATE_DAG_LOOP_BREAK'
  | 'GATE_BENCH_AUTH_MISSING'
  | 'GATE_INTERNAL';

export class GateError extends Error {
  readonly code: GateErrorCode;
  readonly exitCode: GateExitCode;
  readonly details?: Record<string, unknown> | undefined;

  constructor(
    code: GateErrorCode,
    exitCode: GateExitCode,
    message: string,
    details?: Record<string, unknown>,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'GateError';
    this.code = code;
    this.exitCode = exitCode;
    if (details !== undefined) {
      this.details = details;
    }
  }
}
