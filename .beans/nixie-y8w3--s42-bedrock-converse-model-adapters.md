---
# nixie-y8w3
title: S4.2 — Bedrock Converse & Model Adapters
status: completed
type: task
priority: high
tags:
    - sprint-4
    - bench
created_at: 2026-12-21T04:20:36Z
updated_at: 2026-12-21T06:11:12Z
parent: nixie-npn2
blocked_by:
    - nixie-rb4x
---

Branch: feat/s4-t2-bench-adapters
Role: Builder
Spec: docs/plans/sprint-4-dag-bench.md#s42

Scaffold @gate/bench and implement ModelAdapter for AWS Bedrock Converse (injectable client), Ollama, OpenRouter, and MockModelAdapter with deterministic USD pricing and latency accounting.

Acceptance: Mocked adapter tests pass 100% offline including GATE_BENCH_AUTH_MISSING (exit 2); pnpm lint && pnpm typecheck && pnpm test && pnpm build exits 0.
