# Sprint 4 Plan: `@gate/dag` & `@gate/bench` — Trajectories & Model Economics

> **Audience:** Lower-tier builder agents executing atomic subtasks in isolated branches/worktrees.
> **Contract Authority:** [`ARCHITECTURE.md`](../../ARCHITECTURE.md), [`PRD.md`](../../PRD.md), [`DECISIONS.md`](../../DECISIONS.md), and [`AGENTS.md`](../../AGENTS.md).

---

## 1. Execution DAG & Parallelization

```text
Sprint 1 (@gate/core) merged to main
  │
  ├──▶ S4.1 (feat/s4-t1-dag-runner)      [can run in parallel with S4.2 & Sprints 2/3]
  │
  └──▶ S4.2 (feat/s4-t2-bench-adapters)
         │
         ▼
       S4.3 (feat/s4-t3-bench-judge-pareto)
```

---

## 2. Universal Builder Rules (Non-Negotiable)

1. **Scope lock:** Only create or edit files listed under **Allowed Files** for your Task ID.
2. **Zero `any` in public types:** Consume `TraceEvent`, `ModelAdapter`, `NormalizedModelResponse`, `GoldenSet`, `EvalSummary`, `diffBaseline`, `GateError`, and exit codes (`0`/`1`/`2`) from `@gate/core` (`workspace:*`).
3. **100% offline unit & integration CI:**
   - `@gate/dag` MUST run 100% offline with deterministic mocked tools/nodes.
   - `@gate/bench` unit/integration tests MUST inject mock Bedrock/fetch clients and `MockModelAdapter` — zero live API calls or AWS credentials in CI.
4. **No Likert scales (`PRD.md` Non-Goals):** Binary (Pass/Fail) rubrics only.
5. **Mandatory Verification Gate:**
   ```bash
   pnpm lint && pnpm typecheck && pnpm test && pnpm build
   ```

---

## 3. Task Briefs

### <a id="s41"></a>S4.1 — DAG Runner & Trajectory Matchers (`@gate/dag`)

- **Role:** Builder
- **Task ID:** `S4.1`
- **Branch / Worktree:** `feat/s4-t1-dag-runner`
- **Blocked By:** Sprint 1 (`S1.3`)
- **Objective:** Implement `@gate/dag` with framework-agnostic graph execution, `injectNodeFailure()` tool/node fault hooks, `maxHops`/`maxTokens` loop-breaker enforcement, `pass@k`/`pass^k` trial execution, and Vitest trajectory matchers (`toFollowPath`, `toVisit`, `toTripLoopBreakerWithin`).
- **Allowed Files:**
  - `packages/dag/package.json`
  - `packages/dag/tsconfig.json`
  - `packages/dag/tsup.config.ts`
  - `packages/dag/src/types.ts`
  - `packages/dag/src/faults.ts`
  - `packages/dag/src/runner.ts`
  - `packages/dag/src/matchers.ts`
  - `packages/dag/src/vitest.ts`
  - `packages/dag/src/index.ts`
  - `packages/dag/test/dag.test.ts`
  - `pnpm-lock.yaml`

#### Exact Specifications

1. **`packages/dag/package.json`:**
   - `"name": "@gate/dag"`, `"version": "0.1.0"`, `"type": "module"`, `"sideEffects": false`
   - `"exports"`: `"."` (`./dist/index.{d.ts,mjs,cjs}`) + `"./vitest"` (`./dist/vitest.{d.ts,mjs,cjs}`)
   - `"dependencies"`: `"@gate/core": "workspace:*"`
   - `"peerDependencies"`: `{ "@gate/pii": "workspace:*", "vitest": "^3.0.5" }` (both optional)

2. **`packages/dag/src/types.ts`:**
   - `DagNodeResult`: `{ output: unknown; nextNode?: string | null | undefined; tokensIn?: number | undefined; tokensOut?: number | undefined }`
   - `DagToolFn = (args: Record<string, unknown>) => Promise<unknown> | unknown`
   - `DagNodeContext`: `{ input: unknown; state: Record<string, unknown>; callTool: (toolName: string, args?: Record<string, unknown>) => Promise<unknown>; emitTrace?: (event: TraceEvent) => void }`
   - `DagNode`: `{ id: string; run: (ctx: DagNodeContext) => Promise<DagNodeResult> | DagNodeResult }`
   - `DagGraph`: `{ name: string; entryNode: string; nodes: Record<string, DagNode>; tools?: Record<string, DagToolFn> | undefined }`
   - `FaultRule`: `{ targetId: string; remainingTimes: number; error: string | Error; code?: string | undefined }`
   - `DagConstraints`: `{ maxHops?: number | undefined; maxTokens?: number | undefined }` (defaults: `maxHops = 20`, `maxTokens = 100_000`)
   - `DagRunOptions`: `{ input: unknown; trials?: number | undefined; faults?: FaultRule[] | undefined; toolMocks?: Record<string, DagToolFn> | undefined; constraints?: DagConstraints | undefined; piiScanner?: PiiScanner | undefined }`
   - `DagSingleTrialTrace`: `{ trialIndex: number; passed: boolean; visitedPath: string[]; visitedTools: string[]; events: TraceEvent[]; hopCount: number; totalTokens: number; loopBroken: boolean; loopBreakReason?: 'max_hops' | 'max_tokens' | 'repeated_fault' | undefined; finalOutput: unknown; error?: string | undefined }`
   - `DagTrace`: `{ graphName: string; k: number; passAtK: 0 | 1; passCaretK: 0 | 1; visitedPath: string[]; visitedTools: string[]; hopCount: number; totalTokens: number; loopBroken: boolean; events: TraceEvent[]; trials: DagSingleTrialTrace[] }`
     *(Note: top-level `visitedPath`, `visitedTools`, `hopCount`, `totalTokens`, `loopBroken`, `events` reflect the primary/first trial `trials[0]` so single-trial assertions like `expect(trace).toFollowPath(...)` read naturally, while `trials` holds all `k` runs!)*

3. **`packages/dag/src/faults.ts`:**
   - `injectNodeFailure(targetId: string, options: { times?: number | undefined; error: string | Error; code?: string | undefined }): FaultRule` (default `times = 1`).
   - `mockTool(toolName: string, impl: DagToolFn): Record<string, DagToolFn>`.

4. **`packages/dag/src/runner.ts`:**
   - `runDag(graph: DagGraph, options: DagRunOptions): Promise<DagTrace>`:
     - Validates `graph.nodes[graph.entryNode]` exists (else throws `GateError('GATE_SCHEMA_INVALID', EXIT_HARNESS_ERROR, ...)`).
     - Executes `k = options.trials ?? 1` isolated trials (cloning fault counters per trial so each trial starts fresh).
     - Inside each trial:
       - If `options.piiScanner` is provided, redacts `input` before entering `entryNode` (emitting `pii_detected` if findings > 0) and cleans up `session.dispose()` in `finally`.
       - Before each node step: checks `hopCount >= maxHops` → if exceeded, emits `loop_break` (`reason: 'max_hops'`), marks `loopBroken = true`, aborts trial immediately.
       - Wraps `callTool(toolName, args)`:
         - Checks active `FaultRule` matching `toolName` or current `nodeId` BEFORE running the real tool! If `remainingTimes > 0`, decrements counter, emits `tool_error`, and throws `Error(rule.error)`.
         - Otherwise runs `toolMocks?.[toolName] ?? graph.tools?.[toolName]`, records `tool_call` `TraceEvent` with deterministic SHA-256 `argsHash` (via `node:crypto`) and `payloadBytes`.
       - Accumulates `tokensIn + tokensOut`; if `totalTokens > maxTokens`, emits `loop_break` (`reason: 'max_tokens'`), marks `loopBroken = true`, aborts trial immediately.
       - Transitions to `result.nextNode` until `null` or `undefined`.
     - Computes `passAtK` and `passCaretK` using `computeCaseTrialMetrics` from `@gate/core`.

5. **`packages/dag/src/matchers.ts` & `packages/dag/src/vitest.ts`:**
   - `toFollowPath(received: DagTrace, expectedPath: string[])`: checks exact ordered match against `received.visitedPath` (supports `not.toFollowPath`).
   - `toVisit(received: DagTrace, targetId: string)`: checks `visitedPath.includes(targetId) || visitedTools.includes(targetId)` (so `expect(trace).not.toVisit('issue_refund_tool')` checks BOTH node IDs and tool calls!).
   - `toTripLoopBreakerWithin(received: DagTrace, limits: { maxHops?: number | undefined; maxTokens?: number | undefined })`: passes when `received.hopCount <= (limits.maxHops ?? Infinity)` and `received.totalTokens <= (limits.maxTokens ?? Infinity)` (and if a `loop_break` occurred, it happened within those bounds).

#### Required Tests (`packages/dag/test/dag.test.ts`)
- 3-node graph (`router -> billing_agent -> fallback_handler` + forbidden `issue_refund_tool`):
  - Normal run follows `['router', 'billing_agent']`, does not visit `issue_refund_tool`.
  - With `injectNodeFailure('billing_api', { times: 3, error: '429 Too Many Requests' })` and `trials: 3`, `billing_agent` catches and routes to `fallback_handler`; verifies `toFollowPath(['router', 'billing_agent', 'fallback_handler'])`, `not.toVisit('issue_refund_tool')`, `toTripLoopBreakerWithin({ maxHops: 4, maxTokens: 4000 })`, `passAtK === 1`, `passCaretK === 1`.
  - Infinite self-loop graph (`a -> a`) trips `maxHops` loop-breaker, emits `loop_break` `TraceEvent`, sets `loopBroken: true`.
  - Mixed trial failures compute `passAtK === 1` and `passCaretK === 0`.

#### Acceptance Criteria
- `pnpm lint && pnpm typecheck && pnpm test && pnpm build` exits `0`.

---

### <a id="s42"></a>S4.2 — Bedrock Converse & Model Adapters (`@gate/bench`)

- **Role:** Builder
- **Task ID:** `S4.2`
- **Branch / Worktree:** `feat/s4-t2-bench-adapters`
- **Blocked By:** Sprint 1 (`S1.2`)
- **Objective:** Scaffold `@gate/bench` and implement unified `ModelAdapter` implementations for AWS Bedrock Converse, Ollama, OpenRouter, and `MockModelAdapter` with deterministic cost/latency accounting and 100% offline unit tests.
- **Allowed Files:**
  - `packages/bench/package.json`
  - `packages/bench/tsconfig.json`
  - `packages/bench/tsup.config.ts`
  - `packages/bench/src/pricing.ts`
  - `packages/bench/src/adapters/mock.ts`
  - `packages/bench/src/adapters/bedrock.ts`
  - `packages/bench/src/adapters/ollama.ts`
  - `packages/bench/src/adapters/openrouter.ts`
  - `packages/bench/src/index.ts`
  - `packages/bench/test/adapters.test.ts`
  - `pnpm-lock.yaml`

#### Exact Specifications

1. **`packages/bench/package.json`:**
   - `"name": "@gate/bench"`, `"version": "0.1.0"`, `"type": "module"`, `"sideEffects": false`
   - `"bin": { "gate-bench": "./dist/cli.mjs" }`
   - `"exports"`: `"."` → `{ "types": "./dist/index.d.ts", "import": "./dist/index.mjs", "require": "./dist/index.cjs" }`
   - `"dependencies"`: `"@aws-sdk/client-bedrock-runtime": "^3.750.0"`, `"@gate/core": "workspace:*"`, `"zod": "^3.24.2"`

2. **`packages/bench/src/pricing.ts`:**
   - Export `ModelPrice = { inputPer1kUsd: number; outputPer1kUsd: number }`.
   - Export `MODEL_PRICING_TABLE: Record<string, ModelPrice>` covering common Bedrock/OpenRouter/Ollama IDs (e.g., `amazon.nova-lite-v1:0`, `anthropic.claude-3-5-haiku-20241022-v1:0`, `anthropic.claude-3-5-sonnet-20241022-v2:0`, `ollama/*` -> `0`).
   - Export `estimateCostUsd(modelId: string, inputTokens: number, outputTokens: number, override?: ModelPrice): number`.

3. **`packages/bench/src/adapters/mock.ts`:**
   - `MockModelAdapter` implementing `ModelAdapter` (`provider: 'mock'`).
   - Accepts a deterministic handler function or response map keyed by prompt/substring, returning `{ text, toolCalls, usage: { inputTokens, outputTokens, estimatedCostUsd }, latencyMs }`.

4. **`packages/bench/src/adapters/bedrock.ts`:**
   - `BedrockConverseAdapter` implementing `ModelAdapter` (`provider: 'bedrock'`).
   - Constructor accepts `{ modelId: string; region?: string | undefined; client?: { send: (cmd: ConverseCommand) => Promise<ConverseCommandOutput> } | undefined; pricing?: ModelPrice | undefined }`.
   - Lazily instantiates `new BedrockRuntimeClient({ region })` only when `client` is not injected.
   - Maps `ConverseCommand` input (`modelId`, `messages: [{ role: 'user', content: [{ text: prompt }] }]`, optional `system`, `inferenceConfig: { temperature, maxTokens }`) and extracts text blocks, `toolUse` blocks → `toolCalls`, `usage.inputTokens`/`outputTokens`, `metrics.latencyMs` (or wall-clock `performance.now()` fallback), and `estimateCostUsd`.
   - Maps missing AWS credentials / `CredentialsProviderError` / `AccessDeniedException` to `GateError('GATE_BENCH_AUTH_MISSING', EXIT_HARNESS_ERROR, ...)`.

5. **`packages/bench/src/adapters/ollama.ts` & `openrouter.ts`:**
   - Native `fetch` adapters with injectable `fetchImpl?: typeof fetch | undefined`.
   - `OpenRouterAdapter` requires `apiKey` (or `process.env.OPENROUTER_API_KEY`); if missing when `invoke()` is called, throws `GateError('GATE_BENCH_AUTH_MISSING', EXIT_HARNESS_ERROR, ...)`.

#### Required Tests (`packages/bench/test/adapters.test.ts`)
- Mocked AWS SDK `client.send` test verifying exact `ConverseCommand` shape, text + `toolUse` extraction, token usage, and USD cost calculation.
- Missing-credentials error maps to `GateError` with `code === 'GATE_BENCH_AUTH_MISSING'` and `exitCode === 2`.
- Mocked `fetchImpl` tests for `OllamaAdapter` and `OpenRouterAdapter` (plus missing API key `exitCode === 2`).
- `MockModelAdapter` returns deterministic outputs with zero network calls.

#### Acceptance Criteria
- `pnpm lint && pnpm typecheck && pnpm test && pnpm build` exits `0`.

---

### <a id="s43"></a>S4.3 — Blind Binary-Rubric Judge, Pareto Table & CLI (`@gate/bench`)

- **Role:** Builder
- **Task ID:** `S4.3`
- **Branch / Worktree:** `feat/s4-t3-bench-judge-pareto`
- **Blocked By:** `S4.2`, `S1.3`, `S1.4`
- **Objective:** Implement deterministic-first scoring + blind, order-swapped binary rubric judging, Accuracy × p95 Latency × Cost Pareto frontier computation/table formatting, and the `gate-bench` CLI wired to `@gate/core`'s `diffBaseline` and reporter.
- **Allowed Files:**
  - `packages/bench/tsup.config.ts` *(add `'src/cli.ts'` entry with `#!/usr/bin/env node`)*
  - `packages/bench/src/judge.ts`
  - `packages/bench/src/pareto.ts`
  - `packages/bench/src/runner.ts`
  - `packages/bench/src/cli.ts`
  - `packages/bench/src/index.ts`
  - `packages/bench/test/judge.test.ts`
  - `packages/bench/test/pareto.test.ts`

#### Exact Specifications

1. **`packages/bench/src/judge.ts`:**
   - `stripModelIdentity(text: string, forbiddenTokens?: readonly string[]): string` — strips model identifiers/headers so judge prompts never see provider/model names.
   - `evaluateBinaryRubric(judge: ModelAdapter, params: { input: unknown; candidateOutput: string; rubric: readonly RubricItem[]; candidateLabel?: string | undefined }): Promise<{ passed: boolean; itemResults: Array<{ id: string; pass: boolean; reason: string }> }>`:
     - Prompts `judge` to return **strict JSON only** `{ "items": [{ "id": "...", "pass": true|false, "reason": "..." }] }` (no 1–5 scales!). Parses with Zod; fails closed if invalid JSON or missing rubric item IDs.
     - Overall `passed` is `true` iff every rubric item passed (binary gating).
   - `comparePairwiseBlind(judge: ModelAdapter, params: { input: unknown; outputA: string; outputB: string; criterion: string }): Promise<{ winner: 'A' | 'B' | 'tie' | 'inconsistent_tie'; swappedConsistent: boolean }>`:
     - Strips model identity from both outputs.
     - Calls `judge` twice: first `(Candidate 1 = A, Candidate 2 = B)`, second `(Candidate 1 = B, Candidate 2 = A)`.
     - If first picks `1` (`A`) and second picks `2` (`A`), returns `winner: 'A', swappedConsistent: true`.
     - If first picks `2` (`B`) and second picks `1` (`B`), returns `winner: 'B', swappedConsistent: true`.
     - If both say `'tie'`, returns `'tie', swappedConsistent: true`.
     - If verdict flips on swap (position bias!), returns `winner: 'inconsistent_tie', swappedConsistent: false`.

2. **`packages/bench/src/pareto.ts`:**
   - `ParetoRow`: `{ modelId: string; provider: ModelProvider; passAtK: number; passCaretK: number; p95LatencyMs: number; costPer1kRunsUsd: number; paretoOptimal: boolean }`
   - `computeParetoFrontier(rows: readonly Omit<ParetoRow, 'paretoOptimal'>[]): ParetoRow[]`:
     - Model `A` dominates `B` iff `A.passCaretK >= B.passCaretK`, `A.p95LatencyMs <= B.p95LatencyMs`, `A.costPer1kRunsUsd <= B.costPer1kRunsUsd`, AND strictly better on at least one of those three axes.
     - `paretoOptimal = true` iff no other model dominates it. Sort output by `passCaretK` desc, then `costPer1kRunsUsd` asc.
   - `formatParetoTable(rows: readonly ParetoRow[]): string`: pure TS aligned table showing `Model | pass^k | p95 Latency | Cost / 1k | Frontier` (`★ OPTIMAL` vs `dominated`).

3. **`packages/bench/src/runner.ts` & `packages/bench/src/cli.ts`:**
   - `runBenchmark({ goldenSet, models, judge?, trials?, baseline?, policy?, commitSha? })`:
     - Validates `goldenSet` via `parseGoldenSet` from `@gate/core`.
     - For each model adapter:
       1. Runs `$0` deterministic assertions first (`mustContainFacts`, `maxLatencyMs`, `maxTokens`). If deterministic checks fail, records failure immediately with exact `FailureCluster` (`rubric_fail` / `budget_exceeded` / `schema_mismatch`) without burning judge calls!
       2. If deterministic checks pass AND `case.rubric.length > 0` AND `judge` is provided, runs `evaluateBinaryRubric`.
       3. Summarizes with `summarizeEvalRun` from `@gate/core`.
     - Computes `paretoRows = computeParetoFrontier(...)`.
     - If `baseline` is provided, runs `diffBaseline(primarySummary, baseline, policy)` and returns `{ paretoRows, summaries, diff }`.
   - `src/cli.ts`: `gate-bench run --golden-set <path> [--baseline <path>] [--mock] [--json]` honoring exit codes `0` (pass), `1` (baseline regression), `2` (bad args, invalid golden set/baseline, missing auth).

#### Required Tests
- `packages/bench/test/judge.test.ts`:
  - `stripModelIdentity` removes model/provider strings.
  - `comparePairwiseBlind` detects position-bias flip → `'inconsistent_tie'` and consistent win → `'A'` / `'B'`.
  - `evaluateBinaryRubric` fails closed on non-JSON judge output and verifies deterministic checks short-circuit before calling `judge`.
- `packages/bench/test/pareto.test.ts`:
  - Computes Pareto optimality across 3 models (`nova-lite`, `haiku`, `sonnet`) and formats table.
  - End-to-end `runBenchmark` with `MockModelAdapter` + `baseline` returns `exitCode: 0` when passing and `exitCode: 1` on regression.

#### Acceptance Criteria
- `pnpm lint && pnpm typecheck && pnpm test && pnpm build` exits `0`.
