---
# nixie-nrts
title: S2.2 — Vitest Matchers
status: completed
type: task
priority: high
tags:
    - sprint-2
    - mcp
created_at: 2026-12-21T04:20:56Z
updated_at: 2026-12-21T05:01:18Z
parent: nixie-a8x6
blocked_by:
    - nixie-tm2g
---

Branch: feat/s2-t2-mcp-matchers
Role: Builder
Spec: docs/plans/sprint-2-mcp.md#s22

Implement DefaultRegexPiiScanner, scanPromptInjection, estimateTokens, and the 5 Vitest matchers (toExposeTool, toMatchToolSchema, toStayUnderTokenBudget, toHaveNoPII, toHaveNoPromptInjection) exported via @gate/mcp/vitest.

Acceptance: Passing/failing Vitest matcher tests pass without leaking raw PII in failure output; pnpm lint && pnpm typecheck && pnpm test && pnpm build exits 0.
