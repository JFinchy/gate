# PRD — @gate Monorepo (v0.1.0)

## Problem
Engineering teams shipping MCP servers and multi-agent DAGs rely on flaky, expensive LLM-as-a-judge scripts that miss hard engineering failures: schema drift, prompt-injection leaks, PII exposure, broken routing trajectories, and silent cost/latency regressions.

## Target User
TypeScript/Node.js engineers (and Python/Go MCP server authors via CLI) who want zero-friction, deterministic AI guardrails in Vitest and GitHub Actions.

## Monorepo Packages
1. **`@gate/core` (TS):** Shared Golden Set Zod schema (inputs + answer keys + binary rubrics), `baseline.json` regression differ, `pass@k` / `pass^k` trial math, and sliced/clustered terminal reporter.
2. **`@gate/mcp` (TS):** Vitest matchers + standalone CLI (`npx gate-mcp fuzz`) for MCP contract testing, LLM-mistake fuzzing, prompt-injection tripwires, and PII checks.
3. **`@gate/pii` (Rust `napi-rs` + TS):** Sub-millisecond, schema-aware reversible pseudonymizer (`@sensitive` Zod fields -> `[ACCOUNT_1]`) with fail-closed re-hydration.
4. **`@gate/dag` (TS):** Node-level tool mocking, trajectory matchers (`toFollowPath`, `not.toVisit`), `pass^k` trials, and loop-breaker fault injection.
5. **`@gate/bench` (TS):** Runs Golden Sets across AWS Bedrock Converse API, Ollama, and OpenRouter using deterministic checks + blind, order-swapped binary rubric judging to output an Accuracy × p95 Latency × Cost Pareto table.

## Explicit Non-Goals (v0.1)
- **No web UI / hosted dashboard.** Terminal + JSON/Markdown CI output only.
- **No `eval-cassette` auto-recorder yet.** Deferred to avoid fixture-rot complexity in v0.1.
- **No 1–5 Likert scale judging.** Binary (Pass/Fail) rubrics only.
- **No generic ML/NER PII detection.** `@gate/pii` focuses strictly on deterministic schema-driven redaction + reversible tokenization.

## v0.1 Exit Criteria
- Sprint 1 (`@gate/core`) and Sprint 2 (`@gate/mcp`) shipped with full test coverage, passing CI, and clean `npm pack` exports.
- Sprint 3 (`@gate/pii`) compiles cleanly via `napi-rs` and drops into `@gate/mcp` via the `PiiScanner` interface.
- Sprint 4 (`@gate/dag` + `@gate/bench`) validates a sample 3-node DAG against mocked Bedrock Converse responses with `baseline.json` delta gating.