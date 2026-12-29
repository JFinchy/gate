export const GATE_CORE_VERSION = '0.1.0';

export {
  EXIT_ASSERTION_FAILURE,
  EXIT_HARNESS_ERROR,
  EXIT_PASS,
  GateError,
  type GateErrorCode,
  type GateExitCode,
} from './errors.js';

export {
  PiiFindingSchema,
  type PiiFinding,
  type PiiScanner,
  type PiiSession,
  type RedactResult,
} from './contracts/pii.js';

export {
  TraceEventSchema,
  type BaseTraceEvent,
  type TraceEvent,
} from './contracts/trace.js';

export {
  ModelProviderSchema,
  NormalizedModelResponseSchema,
  TokenUsageSchema,
  type ModelAdapter,
  type ModelInvokeOptions,
  type ModelProvider,
  type NormalizedModelResponse,
  type TokenUsage,
} from './contracts/model.js';

export {
  DeterministicExpectationsSchema,
  FailureClusterSchema,
  GoldenCaseSchema,
  GoldenSetSchema,
  RequiredInputSchema,
  RubricItemSchema,
  parseGoldenSet,
  type DeterministicExpectations,
  type FailureCluster,
  type GoldenCase,
  type GoldenCaseInput,
  type GoldenSet,
  type RubricItem,
} from './contracts/golden-set.js';

export {
  GuardrailDecisionSchema,
  GuardrailEvalCaseSchema,
  GuardrailEvalSummarySchema,
  type GuardrailCheck,
  type GuardrailDecision,
  type GuardrailEvalCase,
  type GuardrailEvalSummary,
} from './contracts/guardrail.js';

export {
  RetrievalCaseSchema,
  RetrievalMetricsSchema,
  RetrievalThresholdsSchema,
  type RetrievalCase,
  type RetrievalMetrics,
  type RetrievalThresholds,
} from './contracts/rag.js';

export {
  CaseEvalResultSchema,
  CaseSummarySchema,
  EvalSummarySchema,
  GatePolicySchema,
  SliceMetricSchema,
  SliceThresholdSchema,
  TrialOutcomeSchema,
  parseBaseline,
  type BaselineDiffResult,
  type CaseEvalResult,
  type CaseSummary,
  type EvalSummary,
  type GateCheckResult,
  type GatePolicy,
  type SliceDiff,
  type SliceMetric,
  type SliceThreshold,
  type TrialOutcome,
} from './contracts/baseline.js';

export {
  computeCaseTrialMetrics,
  computePercentile,
  estimatePassAtK,
  summarizeEvalRun,
  type CaseTrialMetrics,
  type SummarizeEvalRunInput,
} from './math.js';

export {
  DEFAULT_GATE_POLICY,
  FLOAT_EPSILON,
  diffBaseline,
} from './differ.js';

export {
  formatMarkdownReport,
  formatTerminalReport,
  type TerminalReportOptions,
} from './reporter.js';

export {
  evaluateGuardrail,
  formatGuardrailReport,
  type EvaluateGuardrailOptions,
  type GuardrailEvalFailure,
  type GuardrailEvalResult,
} from './guardrail-eval.js';
