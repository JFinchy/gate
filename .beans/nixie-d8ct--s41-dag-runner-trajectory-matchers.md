---
# nixie-d8ct
title: S4.1 — DAG Runner & Trajectory Matchers
status: completed
type: task
priority: high
tags:
    - sprint-4
    - dag
created_at: 2026-12-21T04:20:36Z
updated_at: 2026-12-21T06:08:48Z
parent: nixie-npn2
blocked_by:
    - nixie-qqql
---

Branch: feat/s4-t1-dag-runner
Role: Builder
Spec: docs/plans/sprint-4-dag-bench.md#s41

Implement @gate/dag framework-agnostic runner, injectNodeFailure() fault hooks, maxHops/maxTokens loop-breaker, pass@k/pass^k trial execution, and Vitest trajectory matchers (toFollowPath, toVisit, toTripLoopBreakerWithin).

Acceptance: 3-node mock DAG tests pass routing, fault recovery, loop-breaker trip, and trial math; pnpm lint && pnpm typecheck && pnpm test && pnpm build exits 0.
