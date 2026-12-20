# BACKLOG — @gate Monorepo

## Sprint 1: `@gate/core` (Shared Schemas, Differ & Reporter)
- [ ] **S1.1 — Monorepo Scaffold:** Initialize pnpm workspaces, root strict `tsconfig.base.json`, Vitest, tsup, and GitHub Actions CI. *AC: `pnpm test && pnpm typecheck && pnpm build` passes.*
- [ ] **S1.2 — Golden Set & Rubric Schemas:** Implement `GoldenSetSchema`, `GoldenCaseSchema`, `RubricItemSchema`, and `PiiScanner` interface in `packages/core`. *AC: Unit tests validate valid/invalid JSON fixtures and export clean TS types.*
- [ ] **S1.3 — Trial Math & Baseline Differ:** Implement `pass@k`, `pass^k`, and `diffBaseline(current, baseline, policy)` enforcing 0 critical regressions, max `pass^k` drop, and cost/latency budgets. *AC: Unit tests cover passing deltas, critical regressions, and sliced tag drops.*
- [ ] **S1.4 — Sliced & Clustered Reporter:** Build terminal + Markdown CI reporter grouping failures by root cause (`wrong_route`, `schema_mismatch`, `pii_leak`) and slicing by tags. *AC: Snapshot tests verify crisp, readable output.*

## Sprint 2: `@gate/mcp` (MCP Contract, Fuzzing & Guardrails)
- [ ] **S2.1 — MCP Harness & Wire Interceptor:** Wrap `@modelcontextprotocol/sdk` (`stdio` + Streamable HTTP) with guaranteed child-process teardown and JSON-RPC frame/byte/latency capture. *AC: Integration test against local mock MCP server exits with zero orphan processes.*
- [ ] **S2.2 — Vitest Matchers:** Implement `toExposeTool`, `toMatchToolSchema`, `toStayUnderTokenBudget`, `toHaveNoPII`, and `toHaveNoPromptInjection`. *AC: Passing and failing Vitest matcher tests with clear diffs.*
- [ ] **S2.3 — Adversarial Fuzzer & Standalone CLI:** Implement `fuzzTool()` (stringified numbers, `null` optionals, missing required keys, 100KB strings) and `npx gate-mcp fuzz --cmd "..."` CLI. *AC: Detects crashes and leaked stack traces on a deliberately buggy mock server.*

## Sprint 3: `@gate/pii` (Rust Core + TS Zod Wrapper)
- [ ] **S3.1 — Rust Core & `napi-rs` Scaffold:** Initialize Cargo crate in `packages/pii` with `napi-rs` build pipeline. *AC: Node.js test imports and calls a compiled Rust function.*
- [ ] **S3.2 — Reversible Tokenizer & Path Walker:** Implement deterministic pseudonymizer (`[ENTITY_1]`), schema-path redactor, and fail-closed re-hydration in Rust. *AC: Rust + Node tests verify round-trip fidelity and fail-closed behavior on malformed input.*
- [ ] **S3.3 — Zod Wrapper & `@gate/mcp` Integration:** Build `createZodPiiFence(schema)` extracting `@sensitive` metadata and wire it into `@gate/mcp`'s `PiiScanner` interface. *AC: End-to-end test redacts and re-hydrates a Zod-validated tool payload.*

## Sprint 4: `@gate/dag` & `@gate/bench` (Trajectories & Bedrock Pareto)
- [ ] **S4.1 — DAG Runner & Trajectory Matchers:** Implement node-level tool mocking, `injectNodeFailure()`, `pass^k` trial execution, and `toFollowPath` / `not.toVisit` Vitest matchers. *AC: 3-node mock DAG test verifies routing, fault recovery, and loop-breaker trip.*
- [ ] **S4.2 — Bedrock Converse & Model Adapters:** Implement unified runner interface for AWS Bedrock Converse API (`@aws-sdk/client-bedrock-runtime`) and Ollama/OpenRouter with token/latency accounting. *AC: Mocked adapter tests verify normalized cost and p95 latency calculation.*
- [ ] **S4.3 — Blind Binary-Rubric Judge & Pareto Table:** Implement deterministic-first scoring + blind, order-swapped (A/B & B/A) binary rubric judging and Pareto frontier table output. *AC: CLI outputs Accuracy × p95 Latency × Cost table and fails CI on baseline regression.*