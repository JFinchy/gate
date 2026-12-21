# AGENTS.md — @gate Monorepo

## Mission
Deterministic, Vitest-native AI verification, PII pseudonymization, DAG trajectory testing, and model economics benchmarking.

## Stack & Commands
- **Workspace:** pnpm workspaces + Node 20+ + TypeScript (strict)
- **Rust Crate (`packages/pii`):** Cargo + `napi-rs` (Node native addon)
- **Commands:** `pnpm test` | `pnpm typecheck` | `pnpm build` | `pnpm lint` | `pnpm demo`

## Hard Operating Rules
1. **No Live LLMs in Unit/Integration CI:** All `@gate/core`, `@gate/mcp`, `@gate/pii`, and `@gate/dag` tests must run 100% offline and deterministically. Only `@gate/bench` calls live model APIs (mocked in CI).
2. **Atomic PRs:** One subtask ID per branch (`feat/s1-t1-workspace`). No drive-by refactors.
3. **Scope Lock:** Check `PRD.md` Non-Goals before adding any dependency or feature.
4. **Shared Contract:** All packages must consume types/schemas from `@gate/core`—never duplicate Golden Set, Trace, or Reporter types.
5. **Verification Gate:** Every PR must pass `pnpm typecheck && pnpm test && pnpm build` before merge.

## Forbidden Patterns
- `any` in public API types (use `unknown` + Zod narrowing).
- Unbounded in-memory buffers or leaked child processes (`stdio` transports).
- Silent fail-open behavior on PII redaction or safety assertions.

## Sub-Agent Task Brief Template
- **Role:** [Builder | Reviewer | Git-Ops]
- **Task ID:** [e.g., S1.2]
- **Branch / Worktree:** `feat/<id>-<slug>`
- **Objective:** 1–2 sentences.
- **Allowed Files:** Exact directories/files.
- **Acceptance Criteria:** Concrete behavior + required tests + passing command.