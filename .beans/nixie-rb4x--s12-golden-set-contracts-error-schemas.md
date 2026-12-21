---
# nixie-rb4x
title: S1.2 — Golden Set, Contracts & Error Schemas
status: completed
type: task
priority: high
tags:
    - sprint-1
    - core
created_at: 2026-12-20T23:39:44Z
updated_at: 2026-12-21T04:29:13Z
parent: nixie-nel5
blocked_by:
    - nixie-7syt
---

Branch: feat/s1-t2-schemas
Role: Builder
Spec: docs/plans/sprint-1-core.md#s12

Implement GateError + CI exit codes (0/1/2), PiiScanner, TraceEvent, ModelAdapter, GoldenSetSchema (binary rubrics only, unique case/rubric IDs), and EvalSummary / GatePolicy / BaselineDiffResult contracts in packages/core/src/contracts/.

Acceptance: Unit tests validate valid/invalid JSON fixtures, reject Likert fields, and pnpm lint && pnpm typecheck && pnpm test && pnpm build passes.
