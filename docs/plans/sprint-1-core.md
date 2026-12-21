# Sprint 1 Plan: `@gate/core` — Shared Schemas, Differ & Reporter

> **Audience:** Lower-tier builder agents executing atomic subtasks in isolated branches/worktrees.
> **Contract Authority:** [`ARCHITECTURE.md`](../../ARCHITECTURE.md), [`PRD.md`](../../PRD.md), [`DECISIONS.md`](../../DECISIONS.md), and [`AGENTS.md`](../../AGENTS.md).

---

## 1. Execution DAG & Parallelization

```text
S1.1 (feat/s1-t1-workspace)
  │
  ▼
S1.2 (feat/s1-t2-schemas)
  │
  ├──▶ S1.3 (feat/s1-t3-differ)   ─┐
  │                                 ├─▶ merge cleanly (only barrel export lines in src/index.ts overlap)
  └──▶ S1.4 (feat/s1-t4-reporter) ─┘
```

- **Strict sequential gate:** `S1.1` must land on `main` before `S1.2` branches; `S1.2` must land on `main` before `S1.3` and `S1.4` branch.
- **Parallel window:** Once `S1.2` is merged, `S1.3` and `S1.4` can run in parallel because `S1.2` defines `BaselineDiffResult`, `GateCheckResult`, and `SliceDiff` in `packages/core/src/contracts/baseline.ts`.

---

## 2. Universal Builder Rules (Non-Negotiable)

1. **Scope lock:** Only create or edit files listed under **Allowed Files** for your Task ID. Never make drive-by refactors or touch other packages/docs.
2. **Zero `any` in public types:** Use `unknown` + Zod narrowing. Never disable Biome/TS rules with `// @ts-ignore` or `biome-ignore` without necessity.
3. **Strict TS flags are active:**
   - `exactOptionalPropertyTypes: true` — When an optional property may explicitly receive `undefined`, type it as `prop?: T | undefined`, or omit the key conditionally (`...(val !== undefined ? { prop: val } : {})`).
   - `noUncheckedIndexedAccess: true` — Array/record indexing returns `T | undefined`. Narrow explicitly with `if (item === undefined)` or guard helpers; never use blind non-null assertions (`!`).
   - `verbatimModuleSyntax: true` — Use `import type { ... }` and `export type { ... }` for type-only symbols.
4. **Offline determinism & Non-Goals:**
   - Zero live LLM calls, zero network requests, and zero timers/randomness in tests.
   - Binary (Pass/Fail) rubrics only — **never** add 1–5 Likert scale fields (`scale`, `minScore`, `maxScore`).
5. **Mandatory Verification Gate before completing:**
   ```bash
   pnpm lint && pnpm typecheck && pnpm test && pnpm build
   ```
   All four commands must pass with exit code `0` and zero skipped tests.

---

## 3. Task Briefs

### <a id="s11"></a>S1.1 — Monorepo Scaffold

- **Role:** Builder
- **Task ID:** `S1.1`
- **Branch / Worktree:** `feat/s1-t1-workspace`
- **Blocked By:** None
- **Objective:** Initialize the `pnpm` monorepo root (`package.json`, `pnpm-workspace.yaml`, strict `tsconfig.base.json`, Biome, Vitest, GitHub Actions CI) and the `@gate/core` `tsup` dual-target package skeleton so `pnpm lint && pnpm typecheck && pnpm test && pnpm build` passes end-to-end.
- **Allowed Files:**
  - `.gitignore`
  - `package.json`
  - `pnpm-workspace.yaml`
  - `tsconfig.base.json`
  - `biome.json`
  - `vitest.config.ts`
  - `.github/workflows/ci.yml`
  - `init.sh`
  - `pnpm-lock.yaml`
  - `packages/core/package.json`
  - `packages/core/tsconfig.json`
  - `packages/core/tsup.config.ts`
  - `packages/core/src/index.ts`
  - `packages/core/test/smoke.test.ts`

#### Exact Specifications

1. **`.gitignore`:**
   Ignore `node_modules/`, `dist/`, `coverage/`, `*.tsbuildinfo`, `.env`, `.env.*`, `!.env.example`, `.DS_Store`, `target/`, `*.node`.

2. **`pnpm-workspace.yaml`:**
   ```yaml
   packages:
     - 'packages/*'
     - 'examples/*'
   ```

3. **Root `package.json`:**
   - `"name": "@gate/monorepo"`, `"private": true`, `"type": "module"`
   - `"packageManager": "pnpm@10.34.9"`, `"engines": { "node": ">=20.0.0" }`
   - `"scripts"`:
     - `"build": "pnpm -r --if-present build"`
     - `"test": "vitest run"`
     - `"test:watch": "vitest"`
     - `"typecheck": "pnpm -r --if-present typecheck"`
     - `"lint": "biome check ."`
     - `"demo": "pnpm --filter @gate/order-support-demo --if-present demo"`
   - `"devDependencies"`:
     - `"@biomejs/biome": "^1.9.4"`
     - `"@types/node": "^22.10.0"`
     - `"tsup": "^8.4.0"`
     - `"typescript": "^5.7.3"`
     - `"vitest": "^3.0.5"`

4. **`tsconfig.base.json`:**
   ```json
   {
     "compilerOptions": {
       "target": "ES2022",
       "module": "ESNext",
       "moduleResolution": "Bundler",
       "lib": ["ES2022"],
       "strict": true,
       "exactOptionalPropertyTypes": true,
       "noUncheckedIndexedAccess": true,
       "noImplicitOverride": true,
       "verbatimModuleSyntax": true,
       "isolatedModules": true,
       "skipLibCheck": true,
       "declaration": true,
       "declarationMap": true,
       "sourceMap": true
     }
   }
   ```

5. **`biome.json`:**
   - Single quotes (`quoteStyle: "single"`), 2-space indent (`indentStyle: "space"`, `indentWidth: 2`), semicolons (`semicolons: "always"`), `lineWidth: 100`.
   - Organize imports enabled (`organizeImports: { enabled: true }`).
   - Ignore `dist`, `node_modules`, `coverage`, `.agents`, `.beans`, `docs/diagrams`, `pnpm-lock.yaml`.

6. **`vitest.config.ts`:**
   - Root `defineConfig` with `test.environment = 'node'` and `test.include = ['packages/*/test/**/*.test.ts', 'examples/*/test/**/*.test.ts']`.

7. **`packages/core/package.json`:**
   ```json
   {
     "name": "@gate/core",
     "version": "0.1.0",
     "type": "module",
     "sideEffects": false,
     "main": "./dist/index.cjs",
     "module": "./dist/index.mjs",
     "types": "./dist/index.d.ts",
     "exports": {
       ".": {
         "types": "./dist/index.d.ts",
         "import": "./dist/index.mjs",
         "require": "./dist/index.cjs"
       }
     },
     "files": ["dist"],
     "scripts": {
       "build": "tsup",
       "typecheck": "tsc --noEmit"
     },
     "dependencies": {
       "zod": "^3.24.2"
     }
   }
   ```

8. **`packages/core/tsconfig.json` & `packages/core/tsup.config.ts`:**
   - `tsconfig.json` extends `../../tsconfig.base.json`, `compilerOptions: { "noEmit": true, "rootDir": "." }`, `include: ["src", "test", "tsup.config.ts"]`.
   - `tsup.config.ts`: `defineConfig({ entry: ['src/index.ts'], format: ['esm', 'cjs'], dts: true, clean: true, sourcemap: true, target: 'node20' })`.

9. **`packages/core/src/index.ts` & `packages/core/test/smoke.test.ts`:**
   - `src/index.ts`: `export const GATE_CORE_VERSION = '0.1.0';`
   - `test/smoke.test.ts`: asserts `GATE_CORE_VERSION` equals `'0.1.0'`.

10. **`.github/workflows/ci.yml`:**
    - Trigger on `push: { branches: [main] }` and `pull_request`.
    - Setup pnpm (`pnpm/action-setup@v4`) + Node `20` (`actions/setup-node@v4` with `cache: 'pnpm'`).
    - Steps: `pnpm install --frozen-lockfile`, `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build`.

11. **`init.sh`:**
    - Preserve existing worktree notes/comments and smoke echo, and add conditional check:
      `if [ -d node_modules ]; then pnpm typecheck && pnpm test; fi`

#### Acceptance Criteria
- `pnpm install` generates `pnpm-lock.yaml` cleanly with `zod@^3.24.2` in `@gate/core`.
- `pnpm lint && pnpm typecheck && pnpm test && pnpm build` exits `0`.
- `packages/core/dist/` contains `index.mjs`, `index.cjs`, and `index.d.ts`.

---

### <a id="s12"></a>S1.2 — Golden Set, Contracts & Error Schemas

- **Role:** Builder
- **Task ID:** `S1.2`
- **Branch / Worktree:** `feat/s1-t2-schemas`
- **Blocked By:** `S1.1`
- **Objective:** Implement all shared TypeScript interfaces, Zod v3 schemas, `GateError` / CI exit codes, and `BaselineDiffResult` contracts in `packages/core` as the single source of truth for Sprints 1–5.
- **Allowed Files:**
  - `packages/core/src/errors.ts`
  - `packages/core/src/contracts/pii.ts`
  - `packages/core/src/contracts/trace.ts`
  - `packages/core/src/contracts/model.ts`
  - `packages/core/src/contracts/golden-set.ts`
  - `packages/core/src/contracts/baseline.ts`
  - `packages/core/src/index.ts`
  - `packages/core/test/contracts.test.ts`
  - `packages/core/test/fixtures/*.json`

#### Exact Specifications

1. **`packages/core/src/errors.ts`:**
   - `export type GateExitCode = 0 | 1 | 2;`
   - `export const EXIT_PASS = 0 as const;`
   - `export const EXIT_ASSERTION_FAILURE = 1 as const;`
   - `export const EXIT_HARNESS_ERROR = 2 as const;`
   - `export type GateErrorCode = 'GATE_SCHEMA_INVALID' | 'GATE_BASELINE_MISSING' | 'GATE_BASELINE_INVALID' | 'GATE_POLICY_VIOLATION' | 'GATE_PII_FAIL_CLOSED' | 'GATE_MCP_SPAWN_FAILED' | 'GATE_MCP_TIMEOUT' | 'GATE_DAG_LOOP_BREAK' | 'GATE_BENCH_AUTH_MISSING' | 'GATE_INTERNAL';`
   - `export class GateError extends Error` with:
     - `readonly code: GateErrorCode`
     - `readonly exitCode: GateExitCode`
     - `readonly details?: Record<string, unknown> | undefined`
     - Constructor sets `this.name = 'GateError'`, attaches `details` only when defined, and supports optional `cause` via `ErrorOptions` (`super(message, options)`).

2. **`packages/core/src/contracts/pii.ts`:**
   - Export `PiiFindingSchema = z.object({ entityType: z.string().min(1), path: z.string().min(1), redactedToken: z.string().min(1) })`.
   - Export interfaces matching `ARCHITECTURE.md §2.1`:
     - `PiiFinding` (`entityType: string; path: string; redactedToken: string`)
     - `PiiSession` (`readonly sessionId: string; readonly tokenCount: number; dispose(): void`)
     - `RedactResult<T = unknown>` (`redacted: T; findings: PiiFinding[]; session: PiiSession`)
     - `PiiScanner` (`scan(payload: unknown): PiiFinding[]; redact<T>(payload: T): RedactResult<T>; rehydrate(text: string, session: PiiSession): string`)

3. **`packages/core/src/contracts/trace.ts`:**
   - Export `BaseTraceEvent` and `TraceEvent` union matching `ARCHITECTURE.md §2.2` exactly (`node_enter`, `node_exit`, `tool_call`, `tool_error`, `pii_detected`, `loop_break`).
   - Note for `exactOptionalPropertyTypes`: type optional field on `BaseTraceEvent` as `durationMs?: number | undefined` (and `tokensIn?: number | undefined`, `tokensOut?: number | undefined`).
   - Export `TraceEventSchema` using `z.discriminatedUnion('type', [...])` validating every variant (`timestampMs` non-negative number, `runId` / `nodeId` non-empty strings, integer counts where appropriate).

4. **`packages/core/src/contracts/model.ts`:**
   - Export `ModelProvider = 'bedrock' | 'ollama' | 'openrouter' | 'mock'`.
   - Export `ModelInvokeOptions`, `TokenUsage` (`inputTokens`, `outputTokens`, `estimatedCostUsd`), `NormalizedModelResponse`, and `ModelAdapter` matching `ARCHITECTURE.md §2.3`.
   - Export `NormalizedModelResponseSchema` (`z.object(...)`) for fixture/adapter validation.

5. **`packages/core/src/contracts/golden-set.ts`:**
   - `FailureClusterSchema = z.enum(['wrong_route', 'schema_mismatch', 'pii_leak', 'prompt_injection', 'forbidden_tool', 'loop_break', 'rubric_fail', 'budget_exceeded', 'tool_crash', 'unknown'])` and `export type FailureCluster = z.infer<typeof FailureClusterSchema>;`
   - `RubricItemSchema = z.object({ id: z.string().min(1), criterion: z.string().min(1), weight: z.number().positive().default(1), critical: z.boolean().default(false) }).strict();`
     *(Using `.strict()` enforces the `PRD.md` Non-Goal against 1–5 Likert scale fields like `scale` or `maxScore`.)*
   - `DeterministicExpectationsSchema = z.object({ route: z.array(z.string().min(1)).optional(), requiredTools: z.array(z.string().min(1)).optional(), forbiddenTools: z.array(z.string().min(1)).optional(), mustContainFacts: z.array(z.string().min(1)).optional(), maxTokens: z.number().int().positive().optional(), maxHops: z.number().int().positive().optional(), maxLatencyMs: z.number().nonnegative().optional() });`
   - `GoldenCaseSchema = z.object({ id: z.string().min(1), description: z.string().min(1).optional(), input: z.unknown(), tags: z.array(z.string().min(1)).default([]), critical: z.boolean().default(false), expected: DeterministicExpectationsSchema.optional(), rubric: z.array(RubricItemSchema).default([]) });`
   - `GoldenSetSchema`:
     ```ts
     export const GoldenSetSchema = z
       .object({
         schemaVersion: z.literal('1.0'),
         name: z.string().min(1),
         description: z.string().min(1).optional(),
         cases: z.array(GoldenCaseSchema).min(1),
       })
       .superRefine((val, ctx) => {
         // 1. Enforce unique case.id across cases
         // 2. Enforce unique rubric.id within each case
       });
     ```
   - `export function parseGoldenSet(raw: unknown): GoldenSet` — uses `safeParse`; on failure throws `new GateError('GATE_SCHEMA_INVALID', EXIT_HARNESS_ERROR, 'Invalid GoldenSet schema', { issues: result.error.issues })` (signature: `new GateError(code, exitCode, message, details)` — keep parameter order consistent across all callers!).

6. **`packages/core/src/contracts/baseline.ts`:**
   *(Defines shared result/diff contracts upfront so `S1.3` and `S1.4` run in parallel.)*
   - `TrialOutcomeSchema = z.object({ trialIndex: z.number().int().nonnegative(), passed: z.boolean(), latencyMs: z.number().nonnegative(), costUsd: z.number().nonnegative(), cluster: FailureClusterSchema.optional(), failureReason: z.string().min(1).optional() })`
   - `CaseEvalResultSchema = z.object({ caseId: z.string().min(1), tags: z.array(z.string().min(1)).default([]), critical: z.boolean().default(false), trials: z.array(TrialOutcomeSchema).min(1) })`
   - `SliceMetricSchema = z.object({ tag: z.string().min(1), totalCases: z.number().int().nonnegative(), passedCases: z.number().int().nonnegative(), passAtK: z.number().min(0).max(1), passCaretK: z.number().min(0).max(1) })`
   - `CaseSummarySchema = z.object({ critical: z.boolean(), passed: z.boolean(), passAtK: z.union([z.literal(0), z.literal(1)]), passCaretK: z.union([z.literal(0), z.literal(1)]), tags: z.array(z.string()), cluster: FailureClusterSchema.optional() })`
   - `EvalSummarySchema = z.object({ schemaVersion: z.literal('1.0'), suiteName: z.string().min(1), commitSha: z.string().min(1).optional(), timestamp: z.string().datetime(), k: z.number().int().positive(), totalCases: z.number().int().nonnegative(), passAtK: z.number().min(0).max(1), passCaretK: z.number().min(0).max(1), criticalTotal: z.number().int().nonnegative(), criticalPassed: z.number().int().nonnegative(), p95LatencyMs: z.number().nonnegative(), costPer1kRunsUsd: z.number().nonnegative(), slices: z.record(z.string(), SliceMetricSchema), clusters: z.record(z.string(), z.number().int().nonnegative()), cases: z.record(z.string(), CaseSummarySchema) })`
   - `SliceThresholdSchema = z.object({ minPassCaretK: z.number().min(0).max(1).optional(), maxPassCaretKDrop: z.number().min(0).max(1).optional() })`
   - `GatePolicySchema = z.object({ maxCriticalRegressions: z.number().int().nonnegative().default(0), maxPassCaretKDrop: z.number().min(0).max(1).default(0.02), maxPassAtKDrop: z.number().min(0).max(1).optional(), maxLatencyIncreasePct: z.number().nonnegative().default(0.15), maxCostIncreasePct: z.number().nonnegative().default(0.15), sliceThresholds: z.record(z.string(), SliceThresholdSchema).default({}) })`
   - TypeScript interfaces for diffing and reporting:
     ```ts
     export interface GateCheckResult {
       name: string;
       currentDisplay: string;
       baselineDisplay: string;
       deltaDisplay: string;
       passed: boolean;
       limitDisplay: string;
       reason?: string | undefined;
     }

     export interface SliceDiff {
       tag: string;
       currentPassCaretK: number;
       baselinePassCaretK?: number | undefined;
       deltaPassCaretK?: number | undefined;
       passed: boolean;
     }

     export interface BaselineDiffResult {
       suiteName: string;
       baselineCommitSha?: string | undefined;
       passed: boolean;
       exitCode: 0 | 1;
       k: number;
       current: EvalSummary;
       baseline: EvalSummary;
       gates: GateCheckResult[];
       criticalRegressions: string[];
       sliceDiffs: SliceDiff[];
     }
     ```
   - `export function parseBaseline(raw: unknown): EvalSummary` — throws `GateError('GATE_BASELINE_INVALID', EXIT_HARNESS_ERROR, ...)` on failure.

7. **`packages/core/src/index.ts`:**
   - Export `GATE_CORE_VERSION` plus all schemas, types, error classes/constants, `parseGoldenSet`, and `parseBaseline`.

#### Required Tests (`packages/core/test/contracts.test.ts` + JSON fixtures)
- Valid Golden Set fixture parses cleanly and applies defaults (`tags: []`, `critical: false`, `rubric: []`, `weight: 1`).
- Rejects empty `cases: []`, invalid `schemaVersion`, duplicate `case.id`, duplicate `rubric.id`, and non-binary Likert fields (`scale: 5`) with `GateError` (`code === 'GATE_SCHEMA_INVALID'`, `exitCode === 2`).
- `TraceEventSchema` validates all 6 event variants (`node_enter`, `node_exit`, `tool_call`, `tool_error`, `pii_detected`, `loop_break`) and rejects unknown `type`.
- `parseBaseline` parses valid `EvalSummary` JSON and throws `GateError` (`code === 'GATE_BASELINE_INVALID'`, `exitCode === 2`) on malformed baseline.

#### Acceptance Criteria
- `pnpm lint && pnpm typecheck && pnpm test && pnpm build` exits `0`.

---

### <a id="s13"></a>S1.3 — Trial Math & Baseline Differ

- **Role:** Builder
- **Task ID:** `S1.3`
- **Branch / Worktree:** `feat/s1-t3-differ`
- **Blocked By:** `S1.2` *(can run in parallel with `S1.4`)*
- **Objective:** Implement deterministic trial math (`pass@k`, `pass^k`, `estimatePassAtK`, nearest-rank `p95`, `summarizeEvalRun`) and `diffBaseline(current, baseline, policy)` with `1e-9` floating-point tolerance.
- **Allowed Files:**
  - `packages/core/src/math.ts`
  - `packages/core/src/differ.ts`
  - `packages/core/src/index.ts` *(barrel re-exports only)*
  - `packages/core/test/math.test.ts`
  - `packages/core/test/differ.test.ts`

#### Exact Specifications

1. **`packages/core/src/math.ts`:**
   - `computeCaseTrialMetrics(trials: readonly TrialOutcome[]): { passAtK: 0 | 1; passCaretK: 0 | 1; passedCount: number; k: number }`:
     - Throw `GateError('GATE_SCHEMA_INVALID', EXIT_HARNESS_ERROR, 'At least one trial outcome is required')` if `trials.length === 0`.
     - `passedCount` = count of `trials` where `t.passed === true`.
     - `passAtK = passedCount >= 1 ? 1 : 0`.
     - `passCaretK = passedCount === trials.length ? 1 : 0`.
   - `estimatePassAtK(n: number, c: number, k: number): number`:
     - Validate integers `n >= 1`, `k >= 1`, `k <= n`, `c >= 0`, `c <= n`; throw `GateError('GATE_SCHEMA_INVALID', EXIT_HARNESS_ERROR, ...)` otherwise.
     - If `n - c < k`, return `1`; if `c === 0`, return `0`.
     - Compute `1 - prod_{i=0}^{k-1} ((n - c - i) / (n - i))` using iterative multiplication to avoid factorial overflow. Clamp result to `[0, 1]`.
   - `computePercentile(values: readonly number[], p: number): number`:
     - Validate `p > 0 && p <= 100` (throw `GateError('GATE_SCHEMA_INVALID', EXIT_HARNESS_ERROR, ...)` if outside `(0, 100]`).
     - If `values.length === 0`, return `0`.
     - Copy & sort ascending (`[...values].sort((a, b) => a - b)` — never mutate input).
     - Nearest-rank index: `const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))`; narrow `sorted[idx] ?? 0`.
   - `summarizeEvalRun(input: { suiteName: string; commitSha?: string | undefined; timestamp?: string | undefined; results: readonly CaseEvalResult[] }): EvalSummary`:
     - Throw `GateError('GATE_SCHEMA_INVALID', EXIT_HARNESS_ERROR, ...)` if `results.length === 0` or if cases have mismatched `trials.length` (all cases in a suite run must share `k = first.trials.length`).
     - Compute per-case `passAtK`, `passCaretK`, `passed = passCaretK === 1` (a case passes reliability gating when all `k` trials pass; note: keep `passAtK` vs `passCaretK` separate in `CaseSummary`).
     - Suite `passAtK` = arithmetic mean of per-case `passAtK`; suite `passCaretK` = arithmetic mean of per-case `passCaretK`.
     - `criticalTotal` / `criticalPassed` count cases where `c.critical === true` (passing iff `passCaretK === 1`).
     - `p95LatencyMs = computePercentile(allTrialLatencies, 95)`.
     - `costPer1kRunsUsd = (totalCostUsd / totalTrialCount) * 1000`.
     - `slices`: group by each unique tag in `case.tags`, recording `{ tag, totalCases, passedCases, passAtK, passCaretK }`.
     - `clusters`: for each failed case (`passCaretK === 0`), find the first failing trial (`trials.find(t => !t.passed)`), use `failingTrial?.cluster ?? 'unknown'`, and increment `clusters[cluster]`.

2. **`packages/core/src/differ.ts`:**
   - `export const FLOAT_EPSILON = 1e-9;`
   - `export const DEFAULT_GATE_POLICY: GatePolicy = GatePolicySchema.parse({});`
   - `export function diffBaseline(current: EvalSummary, baseline: EvalSummary, policy?: Partial<GatePolicy>): BaselineDiffResult`:
     - Merge policy: `GatePolicySchema.parse({ ...DEFAULT_GATE_POLICY, ...policy })`.
     - Evaluate gates in deterministic order:
       1. **`pass^<k>`** (`name: \`pass^${current.k}\``): `delta = current.passCaretK - baseline.passCaretK`; passes iff `delta >= -(resolved.maxPassCaretKDrop + FLOAT_EPSILON)`.
       2. **`Critical Cases`**: collect sorted `caseId`s in `current.cases` where `curr.critical && !curr.passed` AND (`baseline.cases[caseId] === undefined || baseline.cases[caseId].passed`). Passes iff `criticalRegressions.length <= resolved.maxCriticalRegressions`.
       3. **`p95 Latency`**: if `baseline.p95LatencyMs > 0`, `deltaPct = (current.p95LatencyMs - baseline.p95LatencyMs) / baseline.p95LatencyMs`; if `baseline.p95LatencyMs === 0`, `deltaPct = current.p95LatencyMs > 0 ? Number.POSITIVE_INFINITY : 0`. Passes iff `deltaPct <= resolved.maxLatencyIncreasePct + FLOAT_EPSILON`.
       4. **`Cost / 1k Runs`**: same relative delta rule against `resolved.maxCostIncreasePct`.
       5. **Optional `pass@<k>`**: included in `gates` only when `resolved.maxPassAtKDrop !== undefined`; passes iff `delta >= -(resolved.maxPassAtKDrop + FLOAT_EPSILON)`.
       6. **Slice thresholds**: for each `[tag, threshold]` sorted by `tag` in `resolved.sliceThresholds`, evaluate `minPassCaretK` (`currSlice.passCaretK + FLOAT_EPSILON >= threshold.minPassCaretK`) and `maxPassCaretKDrop` (`(currSlice.passCaretK - baseSlice.passCaretK) >= -(threshold.maxPassCaretKDrop + FLOAT_EPSILON)`), appending a gate entry if violated (or failing if a required thresholded tag is missing from `current.slices`).
     - Compute `sliceDiffs` for all tags present in `current.slices` (sorted alphabetically).
     - `passed = gates.every((g) => g.passed)` and `exitCode = passed ? EXIT_PASS : EXIT_ASSERTION_FAILURE`.

#### Required Tests
- `packages/core/test/math.test.ts`:
  - `computeCaseTrialMetrics`: `0/3`, `1/3` (`passAtK=1, passCaretK=0`), `3/3` (`passAtK=1, passCaretK=1`), empty throws `GateError`.
  - `estimatePassAtK`: exact combinatorial values (`(10, 0, 1) -> 0`, `(10, 10, 3) -> 1`, `(5, 2, 2) -> 0.7`), invalid bounds throw `GateError`.
  - `computePercentile`: empty -> `0`, nearest-rank `[10, 20, 30, 40, 50]` p95 -> `50`, verifies input array is not mutated.
  - `summarizeEvalRun`: computes `slices`, `clusters`, `p95LatencyMs`, `costPer1kRunsUsd`, and rejects mismatched `k` across cases.
- `packages/core/test/differ.test.ts`:
  - Boundary float test: `current.passCaretK = 0.92`, `baseline.passCaretK = 0.94`, `maxPassCaretKDrop = 0.02` -> **PASS** despite IEEE-754 `-0.020000000000000018`.
  - Drop of `-2.1%` (`0.919` vs `0.94`) -> **FAIL** (`exitCode: 1`).
  - Critical regression fails (`exitCode: 1`) even if overall `pass^k` improved.
  - Latency spike (`+16%` vs `15%` limit) and cost spike (`+16%` vs `15%` limit) fail.
  - Baseline `0ms` latency / `$0.00` cost handled cleanly without `NaN`.
  - `sliceThresholds` catches tag-level regression.

#### Acceptance Criteria
- `pnpm lint && pnpm typecheck && pnpm test && pnpm build` exits `0`.

---

### <a id="s14"></a>S1.4 — Sliced & Clustered Reporter

- **Role:** Builder
- **Task ID:** `S1.4`
- **Branch / Worktree:** `feat/s1-t4-reporter`
- **Blocked By:** `S1.2` *(can run in parallel with `S1.3`)*
- **Objective:** Implement pure-TypeScript, zero-dependency `formatTerminalReport` and `formatMarkdownReport` producing crisp, failure-clustered, tag-sliced CI output matching the `README.md` specification.
- **Allowed Files:**
  - `packages/core/src/reporter.ts`
  - `packages/core/src/index.ts` *(barrel re-exports only)*
  - `packages/core/test/reporter.test.ts`
  - `packages/core/test/__snapshots__/reporter.test.ts.snap` *(optional if using inline snapshots)*

#### Exact Specifications

1. **`packages/core/src/reporter.ts`:**
   - **Zero external dependencies.**
   - **`formatTerminalReport(diff: BaselineDiffResult, options?: { color?: boolean | undefined }): string`:**
     - `color` defaults to `false` (ensures clean CI logs and snapshot stability). When `color: true`, wrap `PASS` in ANSI green (`\u001b[32m...\u001b[0m`) and `FAIL` in ANSI red (`\u001b[31m...\u001b[0m`).
     - Header line: `@gate CI Report — ${diff.suiteName} (vs. baseline ${diff.baselineCommitSha ?? 'unknown'})`
     - Rule line: `'─'.repeat(67)`
     - Table header + rows from `diff.gates`:
       - Fixed padded columns (`Metric` 18 chars, `Current` 11 chars, `Baseline` 11 chars, `Delta` 10 chars, `Gate` remainder).
       - Each gate renders `PASS (${gate.limitDisplay})` or `FAIL (${gate.limitDisplay})`.
     - Blank line, followed by:
       - `Slices:   ` + sorted tags from `diff.current.slices` formatted as `${tag}: ${Math.round(slice.passCaretK * 100)}%` joined by `'  |  '`, or `'none'` if empty.
       - `Clusters: ` + entries from `diff.current.clusters` (count > 0) sorted by count descending then cluster name ascending, formatted as `${count}x ${cluster}` joined by `'  |  '`, or `'none'` if empty.
       - If `diff.criticalRegressions.length > 0`, append: `Critical Regressions: ${diff.criticalRegressions.join(', ')}`
     - End with overall verdict line or clear gate column; no trailing whitespace on lines.
   - **`formatMarkdownReport(diff: BaselineDiffResult): string`:**
     - Heading: `## ${diff.passed ? '✅' : '❌'} @gate CI Report — ${diff.suiteName}`
     - Subline: `Baseline: \`${diff.baselineCommitSha ?? 'unknown'}\` · Trials: \`k=${diff.k}\` · Result: **${diff.passed ? 'PASS' : 'FAIL'}**`
     - GFM table:
       ```markdown
       | Metric | Current | Baseline | Delta | Gate |
       | :--- | :--- | :--- | :--- | :--- |
       ```
     - `### Tag Slices`: inline pipe-separated or bulleted list sorted alphabetically (`none` if empty).
     - `### Failure Clusters`: inline pipe-separated or bulleted list sorted by count descending then name ascending (`none` if empty).
     - If `diff.criticalRegressions.length > 0`: `### Critical Regressions` listing each regressed `caseId`.
   - Export small formatting helpers if helpful, or keep internal and test via `formatTerminalReport` / `formatMarkdownReport`. Note: `S1.3` populates `currentDisplay`, `baselineDisplay`, `deltaDisplay`, `limitDisplay` on `GateCheckResult` — so in `S1.4` test fixtures construct full `BaselineDiffResult` objects matching `contracts/baseline.ts` directly.

#### Required Tests (`packages/core/test/reporter.test.ts`)
- Snapshot test for a passing report matching the `README.md` shape (`pass^3`, `Critical Cases`, `p95 Latency`, `Cost / 1k Runs`, `Slices:`, `Clusters:`).
- Snapshot test for a failing report with critical regressions (`Critical Regressions:` line shown) and failing `FAIL (...)` gate rows.
- Empty `slices` and `clusters` render `none`.
- `formatMarkdownReport` snapshots for both passing and failing `BaselineDiffResult`.
- `color: false` contains zero `\u001b` escape sequences; `color: true` includes `\u001b[32m` / `\u001b[31m`.

#### Acceptance Criteria
- `pnpm lint && pnpm typecheck && pnpm test && pnpm build` exits `0`.
