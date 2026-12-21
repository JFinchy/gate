---
# nixie-qqql
title: S1.3 — Trial Math & Baseline Differ
status: completed
type: task
priority: high
tags:
    - sprint-1
    - core
created_at: 2026-12-20T23:39:51Z
updated_at: 2026-12-21T04:30:08Z
parent: nixie-nel5
blocked_by:
    - nixie-rb4x
---

Branch: feat/s1-t3-differ
Role: Builder
Spec: docs/plans/sprint-1-core.md#s13
Parallelizable with: S1.4 (after S1.2 merges)

Implement computeCaseTrialMetrics, estimatePassAtK, nearest-rank computePercentile, summarizeEvalRun, and diffBaseline(current, baseline, policy) with 1e-9 threshold epsilon in packages/core/src/{math,differ}.ts.

Acceptance: Unit tests verify pass@k / pass^k math, float boundary (-2.0% vs -2.1%), critical regressions, latency/cost budgets, and tag-slice gates; pnpm lint && pnpm typecheck && pnpm test && pnpm build passes.
