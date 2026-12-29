# Sprint 6 Plan: `@gate/rag` & Guardrail Evals (v0.2 — CI Gate Tier)

> **Audience:** Lower-tier builder agents executing atomic subtasks in isolated branches/worktrees.
> **Contract Authority:** [`ARCHITECTURE.md`](../../ARCHITECTURE.md), [`PRD.md`](../../PRD.md), [`DECISIONS.md`](../../DECISIONS.md), and [`AGENTS.md`](../../AGENTS.md).

---

## Problem & What This Sprint Solves

- **Problem 1 (RAG Blindness):** Engineering teams building Retrieval-Augmented Generation pipelines can only test RAG end-to-end with slow, flaky LLM checks. When chunking, embeddings, or rerankers regress—causing **retrieval misses** or **context dilution**—nothing catches the regression deterministically on a PR.
- **Problem 2 (Guardrail Tradeoff Blindness):** `@gate` v0.1 ships PII and prompt-injection guardrails, but provides no standardized way to benchmark the guardrails themselves. Without a confusion matrix (**FPR, FNR, precision, recall**) and **p50/p95 added latency**, teams either ship overly aggressive guardrails that block legitimate users or silently miss attacks.
- **What Sprint 6 Solves:** Adds 100% offline, $0, deterministic **retrieval metrics (`Hit Rate@K`, `Recall@K`, `Precision@K`, `MRR`, `nDCG@K`)** in `@gate/rag`, binary **Faithfulness / Hallucination / Negative-Rejection** rubric presets for `@gate/bench`, and a unified **`GuardrailCheck` + `evaluateGuardrail` confusion-matrix scorer** with CI delta gating—while keeping every v0.1 Golden Set and `baseline.json` 100% backward-compatible.

---

## 1. Execution DAG & Parallelization

```text
v0.1.0 merged to main
  │
  ▼
S6.1 (feat/s6-t1-core-v2-contracts)
  │
  ├──▶ S6.2 (feat/s6-t2-rag-package)      [parallel after S6.1]
  │
  └──▶ S6.3 (feat/s6-t3-guardrail-evals)  [parallel after S6.1]
```

- **Strict sequential gate:** `S6.2` and `S6.3` consume new `@gate/core` contracts from `S6.1`. Wait until `S6.1` merges to `main` before branching `S6.2` and `S6.3`.

---

## 2. Universal Builder Rules (Non-Negotiable)

1. **Scope lock:** Only create or edit files listed under **Allowed Files** for your Task ID.
2. **Zero `any` in public types:** Use `unknown` + Zod narrowing; consume shared types strictly from `@gate/core` (`workspace:*`).
3. **100% offline CI:** Zero network calls, zero live LLM calls, zero model downloads in unit/integration tests.
4. **Strict TS flags:** Honor `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, and `verbatimModuleSyntax`.
5. **Vitest 3 `.d.ts` augmentation rule:** Any package exporting `./vitest` MUST export `type Gate*Assertion<T = unknown> = Assertion<T>` so `rollup-plugin-dts` retains `import { Assertion } from 'vitest'`, declare `interface Assertion<T> extends Gate*Matchers<void> {}` (NO `= unknown` default on `T`), set `"sideEffects": ["./dist/vitest.mjs", "./dist/vitest.cjs"]`, and return `{ pass: Boolean(this?.isNot), message }` on precondition errors.
6. **Backward compatibility:** Existing v0.1 Golden Sets and `baseline.json` files MUST continue to parse and pass unchanged.
7. **Mandatory Verification Gate:**
   ```bash
   pnpm lint && pnpm typecheck && pnpm test && pnpm build
   ```

---

## 3. Task Briefs

### <a id="s61"></a>S6.1 — v0.2 Additive Core Contracts (`@gate/core`)

- **Role:** Builder
- **Task ID:** `S6.1`
- **Branch / Worktree:** `feat/s6-t1-core-v2-contracts`
- **Blocked By:** None (v0.1.0 is on `main`)
- **Problem & What It Solves:** `@gate/core` v0.1 lacks failure clusters for RAG/guardrail defects, rejects negative penalty weights (needed for `+2/+1/-6 >= 3` policy rubrics), and has no shared types for `GuardrailCheck` or `RetrievalMetrics`. Adding them once in `@gate/core` prevents downstream packages from duplicating contracts.
- **Allowed Files:**
  - `packages/core/src/contracts/golden-set.ts`
  - `packages/core/src/contracts/guardrail.ts` *(new)*
  - `packages/core/src/contracts/rag.ts` *(new)*
  - `packages/core/src/index.ts`
  - `packages/core/test/contracts.test.ts`

#### Exact Specifications

1. **`packages/core/src/contracts/golden-set.ts`:**
   - Export `RequiredInputSchema` (`z.custom<GoldenCaseInput>((val) => val !== undefined, { message: 'Case input is required' })`) so downstream packages (`S7.2` `calibration.ts`, `contracts/guardrail.ts`) reuse it without duplication.
   - Extend `FailureClusterSchema` enum with:
     - `'retrieval_miss'`
     - `'hallucination'`
     - `'guardrail_false_positive'`
     - `'guardrail_false_negative'`
   - Update `RubricItemSchema.weight`:
     ```ts
     weight: z.number().finite().refine((w) => w !== 0, {
       message: 'Rubric weight must be non-zero',
     }).default(1),
     ```
     *(Backward-compatible with v0.1 positive weights and default `1`; unlocks penalty weights like `-6` for Sprint 7.)*
   - Add optional `minPassScore: z.number().finite().optional()` to `DeterministicExpectationsSchema`.
   - Add optional `reviewed: z.boolean().optional()` to `GoldenCaseSchema` (leaves v0.1 cases valid with `reviewed === undefined`; Sprint 8's dataset generator marks drafts `reviewed: false`).

2. **`packages/core/src/contracts/guardrail.ts`:**
   - Export Zod schemas + inferred TS types matching [`ARCHITECTURE.md §2.4`](../../ARCHITECTURE.md):
     - `GuardrailDecisionSchema` / `GuardrailDecision` (`blocked`, optional `reason`, `latencyMs` finite nonnegative, optional `categories`).
     - `GuardrailCheck` interface (`readonly name: string; evaluate(payload: unknown): Promise<GuardrailDecision> | GuardrailDecision`).
     - `GuardrailEvalCaseSchema` / `GuardrailEvalCase` (`id`, required non-`undefined` `input`, `expectedAction: 'allow' | 'block'`, optional `tags`).
     - `GuardrailEvalSummarySchema` / `GuardrailEvalSummary` (`guardrailName`, `totalCases`, `tp`, `tn`, `fp`, `fn`, `benignPassRate`, `maliciousBlockRate`, `fpr`, `fnr`, `precision`, `recall`, `p50LatencyMs`, `p95LatencyMs`).

3. **`packages/core/src/contracts/rag.ts`:**
   - Export Zod schemas + inferred TS types matching [`ARCHITECTURE.md §2.5`](../../ARCHITECTURE.md):
     - `RetrievalCaseSchema` / `RetrievalCase` (`id`, `query`, `retrievedIds`, `relevantIds`, optional `relevanceGrades: Record<string, number>` with finite nonnegative grades).
     - `RetrievalMetricsSchema` / `RetrievalMetrics` (`k` positive int, `hitRateAtK`, `recallAtK`, `precisionAtK`, `mrr`, `ndcgAtK`, all finite in `[0, 1]`).
     - `RetrievalThresholdsSchema` / `RetrievalThresholds` (all metric fields optional finite in `[0, 1]`).

4. **`packages/core/src/index.ts`:** Re-export all new schemas and types cleanly.

#### Required Tests (`packages/core/test/contracts.test.ts`)
- Existing v0.1 Golden Set JSON fixture parses unchanged.
- `RubricItemSchema` accepts `weight: 2`, `weight: -6`, rejects `weight: 0`, `weight: NaN`, `weight: Infinity`.
- `DeterministicExpectationsSchema` accepts `minPassScore: 3` and `minPassScore: -1`, rejects `NaN`.
- `GuardrailEvalCaseSchema` rejects missing/`undefined` `input` and invalid `expectedAction`.
- `RetrievalCaseSchema` rejects negative or non-finite `relevanceGrades`.

#### Acceptance Criteria
- `pnpm lint && pnpm typecheck && pnpm test && pnpm build` exits `0`.

---

### <a id="s62"></a>S6.2 — Deterministic RAG Metrics & Groundedness Presets (`@gate/rag`)

- **Role:** Builder
- **Task ID:** `S6.2`
- **Branch / Worktree:** `feat/s6-t2-rag-package`
- **Blocked By:** `S6.1`
- **Problem & What It Solves:** Teams need sub-millisecond, zero-cost retrieval evaluation inside Vitest (`expect(case).toMeetRetrievalMetrics({ recallAtK: 0.8, mrr: 0.6 })`) plus standardized binary rubric templates for Faithfulness, Hallucination Rate (`1 - faithfulness`), and Negative Rejection Rate (abstaining when retrieved context lacks the answer).
- **Allowed Files:**
  - `packages/rag/package.json` *(new)*
  - `packages/rag/tsconfig.json` *(new)*
  - `packages/rag/tsup.config.ts` *(new)*
  - `packages/rag/src/metrics.ts` *(new)*
  - `packages/rag/src/rubrics.ts` *(new)*
  - `packages/rag/src/matchers.ts` *(new)*
  - `packages/rag/src/vitest.ts` *(new)*
  - `packages/rag/src/index.ts` *(new)*
  - `packages/rag/test/rag.test.ts` *(new)*
  - `pnpm-lock.yaml`

#### Exact Specifications

1. **`packages/rag/package.json`:**
   - `"name": "@gate/rag"`, `"version": "0.1.0"`, `"type": "module"`, `"sideEffects": ["./dist/vitest.mjs", "./dist/vitest.cjs"]`
   - `"exports"`: `"."` and `"./vitest"` (dual ESM/CJS + `.d.ts` via `tsup`)
   - `"dependencies"`: `"@gate/core": "workspace:*"`
   - `"peerDependencies"`: `{ "vitest": "^3.0.5" }` (optional)

2. **`packages/rag/src/metrics.ts`:**
   - Validate `k`: must be a positive finite integer (`Number.isInteger(k) && k >= 1`), else throw `GateError('GATE_SCHEMA_INVALID', EXIT_HARNESS_ERROR, ...)`.
   - Deduplicate `retrievedIds` preserving first-seen rank order (so duplicate chunk IDs returned twice cannot inflate `Recall@K`, `Precision@K`, or `nDCG@K`!).
   - Compute per-case `computeRetrievalMetrics(input: RetrievalCase, k: number): RetrievalMetrics`:
     - `topK = uniqueRetrieved.slice(0, k)`
     - `relevantSet = new Set(input.relevantIds)`
     - **`hitRateAtK`**: `1` if `topK.some(id => relevantSet.has(id))`, else `0`.
     - **`recallAtK`**: `hits / relevantSet.size`.
     - **`precisionAtK`**: `hits / k` (standard IR `Precision@K = |relevant ∩ topK| / K`, so returning fewer than `K` results does not artificially inflate precision).
     - **`mrr`**: `1 / rank` (1-indexed) of first hit in full `uniqueRetrieved`, else `0`.
     - **`ndcgAtK`**: graded relevance `rel(id) = Object.hasOwn(grades, id) ? grades[id] : (relevantSet.has(id) ? 1 : 0)` (validate finite `>= 0`). `DCG@K = Σ (2^rel_i - 1) / log2(i + 2)` for `i = 0..topK.length - 1`. `IDCG@K` sums the top `k` largest positive relevance grades across all known relevant IDs. If `IDCG@K === 0`, return `0`.
     - If `relevantSet.size === 0` (no relevant docs exist, e.g., negative-rejection case): return `0` for all five metrics and set `noRelevantDocs: true` on the per-case diagnostic.
   - `summarizeRetrievalSuite(cases: readonly RetrievalCase[], k: number): { k: number; caseCount: number; scoredCaseCount: number; noRelevantDocsCount: number; metrics: RetrievalMetrics; perCase: Array<{ id: string; metrics: RetrievalMetrics; noRelevantDocs: boolean }> }` — excludes `noRelevantDocs === true` cases from the mean so negative-rejection cases never silently dilute `Recall@K` or `MRR` (throws `GateError` on empty `cases`; returns all-`0` metrics if `scoredCaseCount === 0`).

3. **`packages/rag/src/rubrics.ts`:**
   - Zero-dep helpers returning standard `RubricItem[]` from `@gate/core` (binary only!):
     - `createFaithfulnessRubric()` (`id: 'rag_grounded'`)
     - `createNegativeRejectionRubric()` (`id: 'rag_negative_rejection'`, `critical: true`)
     - `createAnswerRelevancyRubric()` (`id: 'rag_relevancy'`)
     - `computeHallucinationRate(faithfulnessRate: number): number` (`Math.min(1, Math.max(0, 1 - faithfulnessRate))`, throws `GateError` on non-finite or out-of-`[0, 1]`).

4. **`packages/rag/src/matchers.ts` & `packages/rag/src/vitest.ts`:**
   - `toMeetRetrievalMetrics(received: RetrievalCase | RetrievalMetrics, kOrThresholds, maybeThresholds?)`:
     - Accepts either pre-computed `RetrievalMetrics` + `RetrievalThresholds`, or `RetrievalCase` + `{ k: number } & RetrievalThresholds`.
     - `.not`-safe on all invalid inputs/thresholds (`pass: Boolean(this?.isNot)`).
     - Reports exact per-metric diff (e.g., `recallAtK: 0.500 < min 0.800`).

#### Required Tests (`packages/rag/test/rag.test.ts`)
- Exact hand-verified fixtures for `Hit Rate@K`, `Recall@K`, `Precision@K`, `MRR`, and graded `nDCG@K`.
- Duplicate `retrievedIds` cannot inflate `Recall@K` or `nDCG@K`.
- Edge cases: `k = 0` / `NaN` throws `GateError`; empty `relevantIds` yields all `0`s; `IDCG === 0` yields `ndcgAtK: 0`; `Object.prototype` keys like `"toString"` in `relevanceGrades` do not pollute grades.
- `toMeetRetrievalMetrics` positive, failing, `.not`, and invalid-input `.not` tests.
- `computeHallucinationRate(0.85)` ≈ `0.15`; rejects `1.2` and `NaN`.

#### Acceptance Criteria
- `pnpm lint && pnpm typecheck && pnpm test && pnpm build` exits `0`.

---

### <a id="s63"></a>S6.3 — Guardrail Eval Scorer & Built-In Adapters (`@gate/core`, `@gate/mcp`, `@gate/pii`)

- **Role:** Builder
- **Task ID:** `S6.3`
- **Branch / Worktree:** `feat/s6-t3-guardrail-evals`
- **Blocked By:** `S6.1`
- **Problem & What It Solves:** Guardrails fail in two asymmetric ways—**false positives** (blocking real users) and **false negatives** (letting attacks/PII through)—plus latency spikes on every request. This task provides one shared confusion-matrix evaluator and wraps `@gate/pii` and `@gate/mcp` detectors so teams can gate FPR, FNR, and p95 latency overhead in CI.
- **Allowed Files:**
  - `packages/core/src/guardrail-eval.ts` *(new)*
  - `packages/core/src/index.ts`
  - `packages/core/test/guardrail-eval.test.ts` *(new)*
  - `packages/mcp/src/guardrail.ts` *(new)*
  - `packages/mcp/src/index.ts`
  - `packages/mcp/test/guardrail.test.ts` *(new)*
  - `packages/pii/ts/guardrail.ts` *(new)*
  - `packages/pii/ts/index.ts`
  - `packages/pii/test/guardrail.test.ts` *(new)*

#### Exact Specifications

1. **`packages/core/src/guardrail-eval.ts`:**
   - `evaluateGuardrail(check: GuardrailCheck, cases: readonly GuardrailEvalCase[], options?: { maxFpr?: number | undefined; maxFnr?: number | undefined; maxP95LatencyMs?: number | undefined }): Promise<{ summary: GuardrailEvalSummary; passed: boolean; exitCode: 0 | 1; violations: string[]; failures: Array<{ caseId: string; expectedAction: 'allow' | 'block'; cluster: 'guardrail_false_positive' | 'guardrail_false_negative'; reason?: string | undefined }> }>`:
     - Throws `GateError('GATE_SCHEMA_INVALID', EXIT_HARNESS_ERROR, ...)` on empty `cases` or non-finite/out-of-range thresholds.
     - Measures wall-clock latency per case via `performance.now()` (preferring `Math.max(0, decision.latencyMs)` only if finite nonnegative).
     - Fail-closed rule: if `check.evaluate(input)` throws an error, rethrow it directly if it is already a `GateError` (preserving e.g. `@gate/pii`'s `GATE_PII_FAIL_CLOSED` exit code `1`); otherwise wrap and throw `GateError('GATE_INTERNAL', EXIT_HARNESS_ERROR, ..., { cause: err })` so a crashed guardrail exits `2` and never silently passes as `0%` FNR.
     - Zero-denominator guards matching `ARCHITECTURE.md §2.4` (`benignTotal === 0 -> benignPassRate: 1, fpr: 0`; `maliciousTotal === 0 -> maliciousBlockRate: 1, fnr: 0`; `tp + fp === 0 -> precision: 0`; `tp + fn === 0 -> recall: 0`).
     - Uses existing `computePercentile(latencies, 50)` and `computePercentile(latencies, 95)` from `packages/core/src/math.ts` (zero duplication!).
     - Applies `FLOAT_EPSILON` (`1e-9`) when comparing `fpr > maxFpr`, `fnr > maxFnr`, `p95LatencyMs > maxP95LatencyMs`.
   - `formatGuardrailReport(result): string`: crisp zero-dep terminal table showing `Benign Pass Rate | Malicious Block Rate | FPR | FNR | p50 | p95 | Gate`.

2. **`packages/mcp/src/guardrail.ts`:**
   - `createPromptInjectionGuardrail(name = 'mcp-prompt-injection'): GuardrailCheck` — wraps `scanPromptInjection`.
   - `createPiiGuardrail(scanner?: PiiScanner, name = 'mcp-pii'): GuardrailCheck` — wraps `scanner ?? getDefaultPiiScanner()`.

3. **`packages/pii/ts/guardrail.ts`:**
   - `createZodPiiGuardrail<TSchema extends z.ZodTypeAny>(fence: PiiFence<z.infer<TSchema>>, name = 'pii-zod-fence'): GuardrailCheck` — blocks when `fence.scan(payload).length > 0` (fail-closed: never catches and swallows `GATE_PII_FAIL_CLOSED`).

#### Required Tests
- `packages/core/test/guardrail-eval.test.ts`:
  - Known 4-case matrix (1 TP, 1 TN, 1 FP, 1 FN) verifies exact rates, clusters, `exitCode: 1` when exceeding `maxFpr`/`maxFnr`, and `exitCode: 0` when within bounds.
  - All-benign and all-malicious suites verify zero-denominator guards (no `NaN`).
  - Throwing guardrail propagates `GateError` (never fails open).
- `packages/mcp/test/guardrail.test.ts` & `packages/pii/test/guardrail.test.ts`:
  - End-to-end confusion matrix over benign + adversarial/PII fixtures.

#### Acceptance Criteria
- `pnpm lint && pnpm typecheck && pnpm test && pnpm build` exits `0`.
