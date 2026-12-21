---
# nixie-6t8c
title: S5.3 — Golden Set, Mock Bedrock Pareto & pnpm demo
status: completed
type: task
priority: normal
tags:
    - sprint-5
    - demo
created_at: 2026-12-21T04:21:16Z
updated_at: 2026-12-21T12:27:20Z
parent: nixie-ht0p
blocked_by:
    - nixie-1a5q
    - nixie-c84p
---

Branch: feat/s5-t3-demo-bench-ci
Role: Builder
Spec: docs/plans/sprint-5-demo.md#s53

Add 10-case generic golden-set.json, baseline.json, run-demo.ts wired to root pnpm demo, demo-e2e.test.ts, and pnpm demo step in .github/workflows/ci.yml.

Acceptance: pnpm demo runs 100% offline in <5s, prints Pareto table and sliced/clustered CI report, and pnpm lint && pnpm typecheck && pnpm test && pnpm build && pnpm demo exits 0.
