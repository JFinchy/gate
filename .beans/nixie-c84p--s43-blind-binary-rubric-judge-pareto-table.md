---
# nixie-c84p
title: S4.3 — Blind Binary-Rubric Judge & Pareto Table
status: completed
type: task
priority: high
tags:
    - sprint-4
    - bench
created_at: 2026-12-21T04:20:56Z
updated_at: 2026-12-21T06:13:51Z
parent: nixie-npn2
blocked_by:
    - nixie-y8w3
    - nixie-qqql
    - nixie-xqxm
---

Branch: feat/s4-t3-bench-judge-pareto
Role: Builder
Spec: docs/plans/sprint-4-dag-bench.md#s43

Implement deterministic-first scoring + blind order-swapped binary rubric judging, Accuracy x p95 Latency x Cost Pareto frontier table, and gate-bench CLI wired to diffBaseline and reporter.

Acceptance: Judge tie-on-swap, Pareto dominance, and CLI exit codes 0/1/2 pass 100% offline; pnpm lint && pnpm typecheck && pnpm test && pnpm build exits 0.
