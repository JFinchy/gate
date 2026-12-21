---
# nixie-tm2g
title: S2.1 — MCP Harness & Wire Interceptor
status: completed
type: task
priority: high
tags:
    - sprint-2
    - mcp
created_at: 2026-12-21T04:20:36Z
updated_at: 2026-12-21T05:00:12Z
parent: nixie-a8x6
blocked_by:
    - nixie-rb4x
    - nixie-qqql
    - nixie-xqxm
---

Branch: feat/s2-t1-mcp-harness
Role: Builder
Spec: docs/plans/sprint-2-mcp.md#s21

Scaffold @gate/mcp and implement createMcpHarness (stdio + Streamable HTTP) with bounded 1MB frame / 64KB stderr ring buffers and guaranteed zero-orphan child-process teardown.

Acceptance: Integration test against clean-server.mjs passes with zero orphan processes; pnpm lint && pnpm typecheck && pnpm test && pnpm build exits 0.
