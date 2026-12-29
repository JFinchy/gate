# PRD — @gate Monorepo (v0.1.0 → v0.2.0 Roadmap)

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
6. **`examples/order-support-demo` (Private Workspace Package):** 100% offline, ~150–250 LOC reference application validating cross-package composition (`@gate/core`, `@gate/mcp`, `@gate/pii`, `@gate/dag`, `@gate/bench`) via `workspace:*` and providing a <5s zero-API-key `pnpm demo` walkthrough.

## Explicit Non-Goals (v0.1)
- **No web UI / hosted dashboard.** Terminal + JSON/Markdown CI output only.
- **No `eval-cassette` auto-recorder yet.** Deferred to avoid fixture-rot complexity in v0.1.
- **No 1–5 Likert scale judging.** Binary (Pass/Fail) rubrics only.
- **No generic ML/NER PII detection.** `@gate/pii` focuses strictly on deterministic schema-driven redaction + reversible tokenization.
- **No live credentials or domain leakage in the demo suite.** `examples/order-support-demo` remains 100% offline with strictly generic e-commerce fixtures.

## v0.1 Exit Criteria (Completed)
- Sprint 1 (`@gate/core`) and Sprint 2 (`@gate/mcp`) shipped with full test coverage, passing CI, and clean `npm pack` exports.
- Sprint 3 (`@gate/pii`) compiles cleanly via `napi-rs` and drops into `@gate/mcp` via the `PiiScanner` interface.
- Sprint 4 (`@gate/dag` + `@gate/bench`) validates a sample 3-node DAG against mocked Bedrock Converse responses with `baseline.json` delta gating.
- Sprint 5 (`examples/order-support-demo`) runs `pnpm demo` 100% offline in <5s, prints the Pareto table and sliced/clustered CI report, and passes as a CI guard in `.github/workflows/ci.yml`.

---

## v0.2.0 Scope: CI Gate Tier vs. Local / Nightly Lab Tier

### The Problem & What It Solves
Teams using `@gate` v0.1 already have deterministic MCP fuzzing, Rust schema-aware PII redaction, DAG trajectory testing, blind binary rubric judging, and CI baseline delta gating. However, real-world AI evaluation exposes **six additional failure modes** that v0.1 does not directly cover:
1. **RAG retrieval & groundedness blindness:** Teams cannot catch retrieval misses, context dilution, or unsupported hallucinations deterministically without slow end-to-end LLM tests.
2. **Guardrail accuracy/latency blind spots:** Shipping PII/prompt-injection guardrails without measuring **FPR (false blocks), FNR (missed attacks), and added p95 latency** hides costly over-blocking and silent safety regressions.
3. **Unweighted & drifting LLM judges:** Single-shot unweighted judges cannot express policy penalty rubrics (`+2 / +1 / -6 >= 3`), remain vulnerable to verbosity/confidence bias, and can silently drift when provider model aliases change.
4. **N-model selection friction:** Pairwise A/B checks detect swaps, but local model selection across 3+ models needs order-independent **Bradley-Terry / Elo** rankings alongside Pareto frontiers.
5. **Cold-start test datasets & local sandboxes:** Writing Golden Sets by hand is slow, production failures aren't distilled into regression cases, and public benchmarks (e.g., AgentDojo) or sandboxed shell/browser agents need local-only entry points that never slow down or contaminate PR CI.
6. **Unstructured prose PII:** Schema-based `@gate/pii` guarantees zero-leak redaction for known JSON fields, but free-text prose needs an **opt-in** local NER scanner without bloating the core zero-ML Rust package.

**Solution:** Split v0.2 strictly into two tiers:
- **CI Gate Tier (Every PR — 100% offline, deterministic, $0):** Pure math retrieval metrics (`@gate/rag`), `GuardrailCheck` confusion-matrix scoring (`FPR`, `FNR`, `p50/p95` overhead), weighted/penalty binary rubric evaluation, and baseline delta gating.
- **Local / Nightly Lab Tier (Opt-in Developer CLI — mocked in CI):** Judge-drift calibration (`gate-bench calibrate`), Bradley-Terry Arena (`gate-bench arena`), synthetic dataset drafting / trace import (`gate-bench dataset`), public JSONL benchmark importers, optional `@gate/dag` `SandboxHook` lifecycle, and optional `@gate/pii-ner` ONNX plugin (MIT-licensed `piiranha-alternative`). Local tools emit **committed JSON artifacts** (`golden-set.json`, `baseline.json`, `judge-calibration.json`) that PR CI enforces deterministically.

### v0.2 New Packages
7. **`@gate/rag` (TS):** Zero-dep deterministic retrieval metrics (`Hit Rate@K`, `Recall@K`, `Precision@K`, `MRR`, `nDCG@K`), Vitest matcher (`toMeetRetrievalMetrics`), and binary generation rubric presets (Faithfulness / Hallucination Rate / Negative Rejection Rate).
8. **`@gate/pii-ner` (TS + optional `onnxruntime-node`):** Opt-in local NER `AsyncPiiScanner` / `GuardrailCheck` plugin wrapping MIT-licensed `piiranha-alternative` for unstructured prose PII (with optional sync wrapper when given a sync backend), keeping `@gate/pii` sub-millisecond and ML-free.

### v0.2 Explicit Non-Goals (Updated)
- **No web UI / hosted dashboard.** Terminal + JSON/Markdown CI output only.
- **No 1–5 fuzzy Likert scale judging.** Weighted/penalty rubrics remain strictly binary (`pass: true | false`) per criterion.
- **No live LLM calls or model downloads in unit/integration CI.** All v0.2 tests run offline with deterministic mocks; live judging, dataset drafting, and ONNX inference are opt-in local/nightly workflows.
- **No vendored public benchmark datasets.** Public suites (e.g., AgentDojo, SWE-bench) are consumed via thin local JSONL importers to avoid bloat and contamination.
- **No proprietary moderation LLM.** General safety/jailbreak detectors plug in via `@gate/core`'s `GuardrailCheck` interface.