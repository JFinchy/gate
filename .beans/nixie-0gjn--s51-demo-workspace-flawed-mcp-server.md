---
# nixie-0gjn
title: S5.1 — Demo Workspace & Flawed MCP Server
status: completed
type: task
priority: normal
tags:
    - sprint-5
    - demo
created_at: 2026-12-21T04:21:03Z
updated_at: 2026-12-21T12:25:05Z
parent: nixie-ht0p
blocked_by:
    - nixie-gp8b
---

Branch: feat/s5-t1-demo-mcp
Role: Builder
Spec: docs/plans/sprint-5-demo.md#s51

Scaffold examples/order-support-demo with mcp-server.ts containing 3 deliberate flaws (stack-trace leak on stringified number/null, synthetic PII, prompt injection) and a Vitest suite exercising @gate/mcp.

Acceptance: @gate/mcp catches all 3 flaws with zero orphan processes; pnpm lint && pnpm typecheck && pnpm test && pnpm build exits 0.
