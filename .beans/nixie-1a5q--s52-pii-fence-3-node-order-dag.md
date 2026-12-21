---
# nixie-1a5q
title: S5.2 — PII Fence & 3-Node Order DAG
status: completed
type: task
priority: normal
tags:
    - sprint-5
    - demo
created_at: 2026-12-21T04:21:09Z
updated_at: 2026-12-21T12:25:51Z
parent: nixie-ht0p
blocked_by:
    - nixie-0gjn
    - nixie-aiur
    - nixie-d8ct
---

Branch: feat/s5-t2-demo-pii-dag
Role: Builder
Spec: docs/plans/sprint-5-demo.md#s52

Add schemas.ts (CustomerOrderSchema @sensitive fence via @gate/pii) and order-dag.ts (router -> billing_agent -> fallback_handler with injectNodeFailure and pass^3 trials via @gate/dag) plus Vitest verification.

Acceptance: Vitest suite verifies PII round-trip + fail-closed dispose, trajectory path, forbidden-tool block, and loop-breaker trip; pnpm lint && pnpm typecheck && pnpm test && pnpm build exits 0.
