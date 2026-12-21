# BACKLOG — @gate Monorepo

## Sprint 1: `@gate/core` (Shared Schemas, Differ & Reporter)
- [x] **S1.1 — Monorepo Scaffold:** Initialize pnpm workspaces, root strict `tsconfig.base.json`, Vitest, tsup, and GitHub Actions CI. *AC: `pnpm test && pnpm typecheck && pnpm build` passes.*
- [x] **S1.2 — Golden Set & Rubric Schemas:** Implement `GoldenSetSchema`, `GoldenCaseSchema`, `RubricItemSchema`, and `PiiScanner` interface in `packages/core`. *AC: Unit tests validate valid/invalid JSON fixtures and export clean TS types.*
- [x] **S1.3 — Trial Math & Baseline Differ:** Implement `pass@k`, `pass^k`, and `diffBaseline(current, baseline, policy)` enforcing 0 critical regressions, max `pass^k` drop, and cost/latency budgets. *AC: Unit tests cover passing deltas, critical regressions, and sliced tag drops.*
- [x] **S1.4 — Sliced & Clustered Reporter:** Build terminal + Markdown CI reporter grouping failures by root cause (`wrong_route`, `schema_mismatch`, `pii_leak`) and slicing by tags. *AC: Snapshot tests verify crisp, readable output.*

## Sprint 2: `@gate/mcp` (MCP Contract, Fuzzing & Guardrails)
- [x] **S2.1 — MCP Harness & Wire Interceptor:** Wrap `@modelcontextprotocol/sdk` (`stdio` + Streamable HTTP) with guaranteed child-process teardown and JSON-RPC frame/byte/latency capture. *AC: Integration test against local mock MCP server exits with zero orphan processes.*
- [x] **S2.2 — Vitest Matchers:** Implement `toExposeTool`, `toMatchToolSchema`, `toStayUnderTokenBudget`, `toHaveNoPII`, and `toHaveNoPromptInjection`. *AC: Passing and failing Vitest matcher tests with clear diffs.*
- [x] **S2.3 — Adversarial Fuzzer & Standalone CLI:** Implement `fuzzTool()` (stringified numbers, `null` optionals, missing required keys, 100KB strings) and `npx gate-mcp fuzz --cmd "..."` CLI. *AC: Detects crashes and leaked stack traces on a deliberately buggy mock server.*

## Sprint 3: `@gate/pii` (Rust Core + TS Zod Wrapper)
- [x] **S3.1 — Rust Core & `napi-rs` Scaffold:** Initialize Cargo crate in `packages/pii` with `napi-rs` build pipeline. *AC: Node.js test imports and calls a compiled Rust function.*
- [ ] **S3.2 — Reversible Tokenizer & Path Walker:** Implement deterministic pseudonymizer (`[ENTITY_1]`), schema-path redactor, and fail-closed re-hydration in Rust. *AC: Rust + Node tests verify round-trip fidelity and fail-closed behavior on malformed input.*
- [ ] **S3.3 — Zod Wrapper & `@gate/mcp` Integration:** Build `createZodPiiFence(schema)` extracting `@sensitive` metadata and wire it into `@gate/mcp`'s `PiiScanner` interface. *AC: End-to-end test redacts and re-hydrates a Zod-validated tool payload.*

## Sprint 4: `@gate/dag` & `@gate/bench` (Trajectories & Bedrock Pareto)
- [ ] **S4.1 — DAG Runner & Trajectory Matchers:** Implement node-level tool mocking, `injectNodeFailure()`, `pass^k` trial execution, and `toFollowPath` / `not.toVisit` Vitest matchers. *AC: 3-node mock DAG test verifies routing, fault recovery, and loop-breaker trip.*
- [ ] **S4.2 — Bedrock Converse & Model Adapters:** Implement unified runner interface for AWS Bedrock Converse API (`@aws-sdk/client-bedrock-runtime`) and Ollama/OpenRouter with token/latency accounting. *AC: Mocked adapter tests verify normalized cost and p95 latency calculation.*
- [ ] **S4.3 — Blind Binary-Rubric Judge & Pareto Table:** Implement deterministic-first scoring + blind, order-swapped (A/B & B/A) binary rubric judging and Pareto frontier table output. *AC: CLI outputs Accuracy × p95 Latency × Cost table and fails CI on baseline regression.*

## Sprint 5: Built-In Validation & Demo Suite (`examples/order-support-demo`)
- [ ] **S5.1 — Demo Workspace & Flawed MCP Server:** Scaffold `examples/order-support-demo` in `pnpm-workspace.yaml` with `mcp-server.ts` (deliberate crash, stack-trace leak, synthetic PII, and prompt-injection payload) and a Vitest suite exercising `@gate/mcp`. *AC: `@gate/mcp` catches all 3 deliberate flaws and exits with zero orphan processes.*
- [ ] **S5.2 — PII Fence & 3-Node Order DAG:** Add `schemas.ts` (Zod `@sensitive` redaction/re-hydration via `@gate/pii`) and `order-dag.ts` (`router -> billing_agent -> fallback_handler` with `injectNodeFailure` and `pass^3` trials via `@gate/dag`). *AC: Vitest suite verifies round-trip PII redaction, trajectory path, forbidden-tool block, and loop-breaker trip.*
- [ ] **S5.3 — Golden Set, Mock Bedrock Pareto & `pnpm demo`:** Add `golden-set.json` (10 tagged cases), `baseline.json`, and `run-demo.ts` wired to root `pnpm demo`. *AC: `pnpm demo` runs 100% offline in <5 seconds, prints the Pareto table and sliced/clustered CI report, and passes in GitHub Actions CI.*