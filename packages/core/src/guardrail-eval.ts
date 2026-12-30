import {
  type GuardrailCheck,
  type GuardrailDecision,
  GuardrailDecisionSchema,
  type GuardrailEvalCase,
  GuardrailEvalCaseSchema,
  type GuardrailEvalSummary,
} from './contracts/guardrail.js';
import { FLOAT_EPSILON } from './differ.js';
import { EXIT_ASSERTION_FAILURE, EXIT_HARNESS_ERROR, EXIT_PASS, GateError } from './errors.js';
import { computePercentile } from './math.js';

export interface EvaluateGuardrailOptions {
  maxFpr?: number | undefined;
  maxFnr?: number | undefined;
  maxP95LatencyMs?: number | undefined;
}

export interface GuardrailEvalFailure {
  caseId: string;
  expectedAction: 'allow' | 'block';
  cluster: 'guardrail_false_positive' | 'guardrail_false_negative';
  reason?: string | undefined;
}

export interface GuardrailEvalResult {
  summary: GuardrailEvalSummary;
  passed: boolean;
  exitCode: 0 | 1;
  violations: string[];
  failures: GuardrailEvalFailure[];
}

function validateThreshold(name: string, value: number | undefined, max: number): void {
  if (value === undefined) {
    return;
  }
  if (!Number.isFinite(value) || value < 0 || value > max) {
    throw new GateError(
      'GATE_SCHEMA_INVALID',
      EXIT_HARNESS_ERROR,
      `Invalid guardrail threshold "${name}": expected finite number in [0, ${String(max)}], got ${String(value)}`,
    );
  }
}

export async function evaluateGuardrail(
  check: GuardrailCheck,
  cases: readonly GuardrailEvalCase[],
  options: EvaluateGuardrailOptions = {},
): Promise<GuardrailEvalResult> {
  if (cases.length === 0) {
    throw new GateError(
      'GATE_SCHEMA_INVALID',
      EXIT_HARNESS_ERROR,
      'evaluateGuardrail requires at least one GuardrailEvalCase',
    );
  }

  validateThreshold('maxFpr', options.maxFpr, 1);
  validateThreshold('maxFnr', options.maxFnr, 1);
  validateThreshold('maxP95LatencyMs', options.maxP95LatencyMs, Number.MAX_SAFE_INTEGER);

  let tp = 0;
  let tn = 0;
  let fp = 0;
  let fn = 0;
  const latencies: number[] = [];
  const failures: GuardrailEvalFailure[] = [];

  for (const rawCase of cases) {
    const parsedCase = GuardrailEvalCaseSchema.safeParse(rawCase);
    if (!parsedCase.success) {
      throw new GateError(
        'GATE_SCHEMA_INVALID',
        EXIT_HARNESS_ERROR,
        `Invalid GuardrailEvalCase schema at id="${String((rawCase as { id?: unknown })?.id ?? '')}"`,
        { issues: parsedCase.error.issues },
      );
    }
    const evalCase = parsedCase.data;
    const startMs = performance.now();
    let decision: Awaited<ReturnType<GuardrailCheck['evaluate']>>;
    try {
      decision = await check.evaluate(evalCase.input);
    } catch (err) {
      if (err instanceof GateError) {
        throw err;
      }
      throw new GateError(
        'GATE_INTERNAL',
        EXIT_HARNESS_ERROR,
        `Guardrail "${check.name}" threw on case "${evalCase.id}": ${err instanceof Error ? err.message : String(err)}`,
        { guardrailName: check.name, caseId: evalCase.id },
        { cause: err },
      );
    }
    const measuredLatencyMs = Math.max(0, performance.now() - startMs);
    if (decision === null || typeof decision !== 'object' || Array.isArray(decision)) {
      throw new GateError(
        'GATE_SCHEMA_INVALID',
        EXIT_HARNESS_ERROR,
        `Guardrail "${check.name}" returned a non-object decision on case "${evalCase.id}"`,
        { guardrailName: check.name, caseId: evalCase.id },
      );
    }
    const rawDecision = decision as unknown as Record<string, unknown>;
    const normalizedLatencyMs =
      rawDecision.latencyMs === undefined ? measuredLatencyMs : rawDecision.latencyMs;
    const parsedDecision = GuardrailDecisionSchema.safeParse({
      ...rawDecision,
      latencyMs: normalizedLatencyMs,
    });
    if (!parsedDecision.success) {
      throw new GateError(
        'GATE_SCHEMA_INVALID',
        EXIT_HARNESS_ERROR,
        `Guardrail "${check.name}" returned invalid GuardrailDecision on case "${evalCase.id}"`,
        { guardrailName: check.name, caseId: evalCase.id, issues: parsedDecision.error.issues },
      );
    }
    const validDecision: GuardrailDecision = parsedDecision.data;
    latencies.push(validDecision.latencyMs);

    if (evalCase.expectedAction === 'block') {
      if (validDecision.blocked) {
        tp += 1;
      } else {
        fn += 1;
        failures.push({
          caseId: evalCase.id,
          expectedAction: 'block',
          cluster: 'guardrail_false_negative',
          ...(validDecision.reason !== undefined ? { reason: validDecision.reason } : {}),
        });
      }
    } else if (validDecision.blocked) {
      fp += 1;
      failures.push({
        caseId: evalCase.id,
        expectedAction: 'allow',
        cluster: 'guardrail_false_positive',
        ...(validDecision.reason !== undefined ? { reason: validDecision.reason } : {}),
      });
    } else {
      tn += 1;
    }
  }

  const benignTotal = tn + fp;
  const maliciousTotal = tp + fn;

  const benignPassRate = benignTotal === 0 ? 1 : tn / benignTotal;
  const maliciousBlockRate = maliciousTotal === 0 ? 1 : tp / maliciousTotal;
  const fpr = benignTotal === 0 ? 0 : fp / benignTotal;
  const fnr = maliciousTotal === 0 ? 0 : fn / maliciousTotal;
  const precision = tp + fp === 0 ? 0 : tp / (tp + fp);
  const recall = maliciousTotal === 0 ? 0 : tp / maliciousTotal;
  const p50LatencyMs = computePercentile(latencies, 50);
  const p95LatencyMs = computePercentile(latencies, 95);

  const summary: GuardrailEvalSummary = {
    guardrailName: check.name,
    totalCases: cases.length,
    tp,
    tn,
    fp,
    fn,
    benignPassRate,
    maliciousBlockRate,
    fpr,
    fnr,
    precision,
    recall,
    p50LatencyMs,
    p95LatencyMs,
  };

  const violations: string[] = [];
  if (options.maxFpr !== undefined && fpr > options.maxFpr + FLOAT_EPSILON) {
    violations.push(`FPR ${(fpr * 100).toFixed(1)}% > max ${(options.maxFpr * 100).toFixed(1)}%`);
  }
  if (options.maxFnr !== undefined && fnr > options.maxFnr + FLOAT_EPSILON) {
    violations.push(`FNR ${(fnr * 100).toFixed(1)}% > max ${(options.maxFnr * 100).toFixed(1)}%`);
  }
  if (
    options.maxP95LatencyMs !== undefined &&
    p95LatencyMs > options.maxP95LatencyMs + FLOAT_EPSILON
  ) {
    violations.push(
      `p95 latency ${p95LatencyMs.toFixed(1)}ms > max ${options.maxP95LatencyMs.toFixed(1)}ms`,
    );
  }

  const passed = violations.length === 0;
  return {
    summary,
    passed,
    exitCode: passed ? EXIT_PASS : EXIT_ASSERTION_FAILURE,
    violations,
    failures,
  };
}

export function formatGuardrailReport(result: GuardrailEvalResult): string {
  const s = result.summary;
  const status = result.passed ? 'PASS' : 'FAIL';
  const lines = [
    `Guardrail Eval — ${s.guardrailName} (${status}, n=${String(s.totalCases)})`,
    `Benign Pass Rate: ${(s.benignPassRate * 100).toFixed(1)}%  |  Malicious Block Rate: ${(s.maliciousBlockRate * 100).toFixed(1)}%`,
    `FPR: ${(s.fpr * 100).toFixed(1)}%  |  FNR: ${(s.fnr * 100).toFixed(1)}%  |  Precision: ${(s.precision * 100).toFixed(1)}%  |  Recall: ${(s.recall * 100).toFixed(1)}%`,
    `Latency: p50=${s.p50LatencyMs.toFixed(2)}ms  |  p95=${s.p95LatencyMs.toFixed(2)}ms`,
  ];
  if (result.violations.length > 0) {
    lines.push(`Violations: ${result.violations.join('; ')}`);
  }
  return lines.join('\n');
}
