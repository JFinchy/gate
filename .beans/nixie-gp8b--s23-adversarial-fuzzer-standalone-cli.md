---
# nixie-gp8b
title: S2.3 — Adversarial Fuzzer & Standalone CLI
status: completed
type: task
priority: high
tags:
    - sprint-2
    - mcp
created_at: 2026-12-21T04:20:56Z
updated_at: 2026-12-21T05:04:40Z
parent: nixie-a8x6
blocked_by:
    - nixie-tm2g
---

Branch: feat/s2-t3-mcp-fuzzer-cli
Role: Builder
Spec: docs/plans/sprint-2-mcp.md#s23

Implement fuzzTool() (stringified numbers, null optionals/requireds, missing keys, 100KB payloads, stack-trace leak detection) and standalone npx gate-mcp fuzz CLI (exit codes 0/1/2).

Acceptance: Detects deliberate crashes, stack-trace leaks, PII, and prompt injections on buggy-server.mjs with zero orphan processes; pnpm lint && pnpm typecheck && pnpm test && pnpm build exits 0.
