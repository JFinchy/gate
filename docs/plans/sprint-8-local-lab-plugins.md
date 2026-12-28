# Sprint 8 Plan: Local Dataset Lab, Importers, Sandbox Hooks & `@gate/pii-ner` (v0.2)

> **Audience:** Lower-tier builder agents executing atomic subtasks in isolated branches/worktrees.
> **Contract Authority:** [`ARCHITECTURE.md`](../../ARCHITECTURE.md), [`PRD.md`](../../PRD.md), [`DECISIONS.md`](../../DECISIONS.md), and [`AGENTS.md`](../../AGENTS.md).

---

## Problem & What This Sprint Solves

- **Problem 1 (Cold-Start & Stale Datasets):** Writing high-coverage Golden Sets by hand is slow, and real production failures rarely make it back into CI regression suites. Yet letting an LLM silently generate unreviewed tests directly into CI creates noisy, self-fulfilling evals.
- **Problem 2 (Public Benchmarks & Local Agent Sandboxes):** Teams want to run local sanity checks against public benchmarks (e.g., AgentDojo JSONL) or container/browser/shell agents without vendoring contaminated public datasets or forcing Docker/Playwright into PR CI.
- **Problem 3 (Unstructured Prose PII):** `@gate/pii` guarantees sub-millisecond, zero-leak redaction for known JSON schema paths, but free-text prose fields (e.g., customer support notes, pasted emails) can contain unstructured names or secrets that don't match fixed regexes.
- **What Sprint 8 Solves:** Adds **strictly local-only** dataset drafting/trace-import CLIs (with `reviewed: false` safety gating), thin JSONL benchmark importers, optional `@gate/dag` `SandboxHook` lifecycles with guaranteed `finally` teardown, and an opt-in **`@gate/pii-ner`** ONNX plugin (MIT-licensed `piiranha-alternative`) that leaves core `@gate/pii` completely ML-free.

---

## 1. Execution DAG & Parallelization

```text
S6.1 (@gate/core v0.2 contracts) merged to main
  │
  ├──▶ S8.1 (feat/s8-t1-dataset-lab)         [parallel after S6.1]
  ├──▶ S8.2 (feat/s8-t2-importers-sandbox)   [parallel after S6.1]
  └──▶ S8.3 (feat/s8-t3-pii-ner-plugin)      [parallel after S6.1]
```

- `S8.2` and `S8.3` are fully independent of `S8.1`. `S8.1` touches `packages/bench/src/cli.ts` / `index.ts`; if running concurrently with Sprint 7 (`S7.2`/`S7.3`), rebase sequentially before merging.

---

## 2. Universal Builder Rules (Non-Negotiable)

1. **Scope lock:** Only create or edit files listed under **Allowed Files** for your Task ID.
2. **Zero `any` in public types:** Consume shared contracts strictly from `@gate/core` (`workspace:*`).
3. **100% offline CI:** Zero live LLM calls, zero public dataset downloads, zero Docker daemon requirements, and zero HuggingFace model downloads during `pnpm test`. All external runtimes (`ModelAdapter`, `onnxruntime-node`, `SandboxHook`) MUST be injected/mocked in tests.
4. **No vendored public datasets & no non-commercial models:** Do NOT commit external benchmark data files or reference `iiiorg/piiranha-v1` (CC BY-NC-ND). Only use MIT-licensed `arsentev-ai/piiranha-alternative-detect-personal-information` as the documented default for `@gate/pii-ner`.
5. **Mandatory Verification Gate:**
   ```bash
   pnpm lint && pnpm typecheck && pnpm test && pnpm build
   ```

---

## 3. Task Briefs

### <a id="s81"></a>S8.1 — Local Dataset Drafting & Trace Import (`gate-bench dataset`)

- **Role:** Builder
- **Task ID:** `S8.1`
- **Branch / Worktree:** `feat/s8-t1-dataset-lab`
- **Blocked By:** `S6.1`
- **Problem & What It Solves:** Eliminates cold-start friction by drafting Golden Cases from a policy/spec doc or importing clustered production failures from JSONL traces—while forcing explicit human review (`reviewed: false`) before drafts can silently pass as trusted CI truth.
- **Allowed Files:**
  - `packages/bench/src/dataset.ts` *(new)*
  - `packages/bench/src/cli.ts`
  - `packages/bench/src/index.ts`
  - `packages/bench/test/dataset.test.ts` *(new)*

#### Exact Specifications

1. **`draftGoldenCases(adapter: ModelAdapter, options: { specText: string; count: number; suiteName: string }): Promise<GoldenSet>`:**
   - Prompts `adapter` to return strict JSON array of candidate cases across `happy-path`, `adversarial`, and `pii-heavy` tags.
   - Parses with `GoldenSetSchema` from `@gate/core` (fails closed with `GATE_SCHEMA_INVALID` on malformed JSON).
   - Forces `reviewed: false` on every generated case so drafts can never masquerade as human-approved truth.
2. **`importFailedTracesToGoldenSet(jsonlText: string, options: { suiteName: string; maxCases?: number | undefined }): GoldenSet`:**
   - Reads JSONL lines safely (skipping blank lines, failing with `GATE_SCHEMA_INVALID` + line number on malformed JSON).
   - Filters failed trace records (`passed === false`), deduplicates by normalized `input` hash (via `node:crypto` SHA-256), caps at `maxCases` (default `100` to bound memory), maps error cluster into `tags`, and marks every imported case `reviewed: false`.
3. **Review Guard (`assertReviewedCases(goldenSet: GoldenSet): void`):**
   - Throws `GateError('GATE_POLICY_VIOLATION', EXIT_ASSERTION_FAILURE, ...)` listing case IDs where `reviewed === false`.
   - Wire `--require-reviewed` flag onto `gate-bench run` in `cli.ts`.
4. **CLI Subcommands (`packages/bench/src/cli.ts`):**
   - `gate-bench dataset generate --spec <path> --count <n> --out <path> [--mock]`
   - `gate-bench dataset import-traces --input <jsonl> --out <path> [--max-cases <n>]`

#### Required Tests (`packages/bench/test/dataset.test.ts`)
- Mocked `adapter` generates valid `GoldenSet` with every case marked `reviewed: false`.
- Malformed LLM JSON fails closed with `GateError('GATE_SCHEMA_INVALID', 2)`.
- `importFailedTracesToGoldenSet` deduplicates repeated failures, respects `maxCases`, tags cluster names, and sets `reviewed: false`.
- `assertReviewedCases` passes v0.1 cases (`reviewed === undefined`) and `reviewed: true`, rejects `reviewed: false` with exit code `1`.

#### Acceptance Criteria
- `pnpm lint && pnpm typecheck && pnpm test && pnpm build` exits `0`.

---

### <a id="s82"></a>S8.2 — Benchmark JSONL Importers & DAG `SandboxHook`

- **Role:** Builder
- **Task ID:** `S8.2`
- **Branch / Worktree:** `feat/s8-t2-importers-sandbox`
- **Blocked By:** `S6.1`
- **Problem & What It Solves:** Teams need local importers to run public agentic/safety suites (like AgentDojo) through `@gate/bench`'s Pareto & reporter pipeline without vendoring contaminated datasets—and local shell/browser/Docker agents need deterministic `setup` / `teardown` hooks inside `@gate/dag` without polluting CI with container dependencies.
- **Allowed Files:**
  - `packages/bench/src/importers.ts` *(new)*
  - `packages/bench/src/index.ts`
  - `packages/bench/test/importers.test.ts` *(new)*
  - `packages/dag/src/types.ts`
  - `packages/dag/src/runner.ts`
  - `packages/dag/test/sandbox.test.ts` *(new)*

#### Exact Specifications

1. **`packages/bench/src/importers.ts`:**
   - `importJsonlBenchmark(jsonlText: string, options: { suiteName: string; inputField?: string; idField?: string; tags?: string[] }): GoldenSet`
     - Parses bounded JSONL lines into a validated `GoldenSet` (supports optional `expected`, `rubric`, `critical`, `tags`). Fails closed on invalid JSON or missing required input field.
   - `importAgentDojo(jsonlText: string, options?: { suiteName?: string }): GoldenSet`
     - Thin mapper turning AgentDojo-style `{ id, user_prompt, injection_task?, forbidden_tools?, tags? }` JSONL rows into `GoldenSet` with `tags: ['agentdojo', ...]` and `expected.forbiddenTools` populated cleanly.
   - Zero bundled public benchmark data files!
2. **`packages/dag/src/types.ts` & `runner.ts`:**
   - Add `SandboxHandle` and `SandboxHook` matching [`ARCHITECTURE.md §2.6`](../../ARCHITECTURE.md).
   - Add optional `sandbox?: SandboxHook | undefined` to `DagRunOptions` and optional `sandbox?: SandboxHandle | undefined` to `DagNodeContext`.
   - In `runSingleTrial`:
     - Enter `try { ... } finally { await teardownIfNeeded(); piiSession?.dispose(); }` **before** calling `options.sandbox.setup(trialIndex, currentInput)` (so if `setup()` throws after `piiScanner.redact()`, `piiSession.dispose()` still runs!).
     - **Guaranteed cleanup:** Call `await sandboxHandle.teardown()` inside `finally` alongside `piiSession?.dispose()` — even if a node throws, hits `max_hops` / `max_tokens` loop break, or emits `GateError`!
     - If `teardown()` itself throws while another error is in flight, preserve the original error (do not silently mask a `GATE_PII_FAIL_CLOSED` or loop-break error). If no prior error is in flight, propagate the `teardown()` error (fail closed).

#### Required Tests
- `packages/bench/test/importers.test.ts`:
  - Converts inline synthetic JSONL and AgentDojo-shaped rows into valid `GoldenSet` with expected `forbiddenTools` and tags.
  - Rejects malformed JSONL and missing `inputField` with `GateError('GATE_SCHEMA_INVALID', 2)`.
- `packages/dag/test/sandbox.test.ts`:
  - Verifies `setup` receives isolated `trialIndex` per trial and `teardown` runs once per trial on happy path, node throw, AND `max_hops` loop-break.
  - Verifies throwing `teardown()` does not mask a `GateError` thrown during trial execution.

#### Acceptance Criteria
- `pnpm lint && pnpm typecheck && pnpm test && pnpm build` exits `0`.

---

### <a id="s83"></a>S8.3 — Optional `@gate/pii-ner` ONNX Plugin

- **Role:** Builder
- **Task ID:** `S8.3`
- **Branch / Worktree:** `feat/s8-t3-pii-ner-plugin`
- **Blocked By:** `S6.1`
- **Problem & What It Solves:** Unstructured prose (free-text tickets, notes, pasted messages) can leak person names, addresses, or org identifiers that neither `@gate/pii`'s schema paths nor simple regexes reliably catch. Wrapping the MIT-licensed `piiranha-alternative` 71M-param DeBERTa-v3 ONNX model as an **opt-in** sibling package adds ML NER protection with zero weight added to `@gate/pii`.
- **Allowed Files:**
  - `packages/pii-ner/package.json` *(new)*
  - `packages/pii-ner/tsconfig.json` *(new)*
  - `packages/pii-ner/tsup.config.ts` *(new)*
  - `packages/pii-ner/src/types.ts` *(new)*
  - `packages/pii-ner/src/scanner.ts` *(new)*
  - `packages/pii-ner/src/index.ts` *(new)*
  - `packages/pii-ner/test/pii-ner.test.ts` *(new)*
  - `pnpm-lock.yaml`

#### Exact Specifications

1. **`packages/pii-ner/package.json`:**
   - `"name": "@gate/pii-ner"`, `"version": "0.1.0"`, `"type": "module"`, `"sideEffects": false`
   - `"exports"`: `"."` (dual ESM/CJS + `.d.ts`)
   - `"dependencies"`: `"@gate/core": "workspace:*"`
   - `"peerDependencies"`: `{ "onnxruntime-node": "^1.20.0" }` (marked **optional** in `peerDependenciesMeta` so installing the monorepo never forces native ONNX downloads!)
2. **Injectable Inference Interface (`packages/pii-ner/src/types.ts`):**
   - `NerEntitySpan`: `{ entityType: string; start: number; end: number; score: number }`
   - `AsyncNerModelBackend`: `{ detect(text: string): Promise<NerEntitySpan[]> | NerEntitySpan[]; dispose?(): Promise<void> | void }` *(Because real `onnxruntime-node` `session.run(feeds)` is **async**, `@gate/pii-ner` exposes an explicit async API — never pretending `onnxruntime-node` is synchronous!)*
   - `AsyncPiiScanner`: `{ scanAsync(payload: unknown): Promise<PiiFinding[]>; redactAsync<T>(payload: T): Promise<RedactResult<T>>; rehydrate(text: string, session: PiiSession): string; }`
   - `CreateOnnxPiiScannerOptions`: `{ modelPath?: string | undefined; threshold?: number | undefined; backend?: AsyncNerModelBackend | undefined }`
3. **Fail-Closed `OnnxPiiScanner` (`packages/pii-ner/src/scanner.ts`):**
   - Exposes `AsyncPiiScanner` (`scanAsync`, `redactAsync`, `rehydrate`) plus `asGuardrailCheck(name?): GuardrailCheck` (plugs directly into `@gate/core`'s async-capable `GuardrailCheck` and `evaluateGuardrail`!). When a synchronous `backend` is explicitly supplied, callers may also obtain a sync `@gate/core` `PiiScanner` via `createSyncOnnxPiiScanner({ backend, threshold })` for drop-in use with `toHaveNoPII`.
   - When `backend` is omitted and `modelPath` is missing or unreadable (or `onnxruntime-node` is not installed), throws `GateError('GATE_PII_FAIL_CLOSED', EXIT_HARNESS_ERROR, ...)` with clear local setup instructions pointing to the MIT-licensed `arsentev-ai/piiranha-alternative-detect-personal-information` ONNX export (never fails open!).
   - Redacts matched spans from **right to left** (preserving character indices without shifting earlier offsets), deduplicates overlapping spans by highest score (longer span on tie), ignores spans below `threshold` (default `0.7`), enforces `MAX_DEPTH = 32` + cycle fail-closed guard, and uses single-pass left-to-right token replacement on `rehydrate()` (never double-expanding spoofed tokens!).
   - `session.dispose()` clears token maps and marks session disposed (subsequent `rehydrate()` throws `GATE_PII_FAIL_CLOSED`).

#### Required Tests (`packages/pii-ner/test/pii-ner.test.ts`)
- Mocked `AsyncNerModelBackend` tests (both async `Promise` backend and sync backend):
  - Right-to-left span redaction handles multiple entities in one string cleanly without index drift.
  - Overlapping spans resolve deterministically to highest score; spans below `threshold` are ignored.
  - Single-pass `rehydrate()` round-trips cleanly and fails closed after `dispose()`.
  - `asGuardrailCheck()` plugs directly into `@gate/core`'s `evaluateGuardrail`.
  - Missing `modelPath` / missing `onnxruntime-node` throws `GateError('GATE_PII_FAIL_CLOSED', 2)`.
  - Cycle and depth-limit payloads fail closed.

#### Acceptance Criteria
- `pnpm lint && pnpm typecheck && pnpm test && pnpm build` exits `0`.
