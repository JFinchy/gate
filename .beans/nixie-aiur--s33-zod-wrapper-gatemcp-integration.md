---
# nixie-aiur
title: S3.3 — Zod Wrapper & @gate/mcp Integration
status: completed
type: task
priority: high
tags:
    - sprint-3
    - pii
created_at: 2026-12-21T04:21:03Z
updated_at: 2026-12-21T05:59:01Z
parent: nixie-xz7j
blocked_by:
    - nixie-tjnn
    - nixie-nrts
---

Branch: feat/s3-t3-pii-zod-fence
Role: Builder
Spec: docs/plans/sprint-3-pii.md#s33

Build extractSensitiveRules() and createZodPiiFence(schema) implementing @gate/core's PiiScanner contract (scan, redact, rehydrate) with fail-closed GateError mapping, and verify e2e integration with @gate/mcp's toHaveNoPII matcher.

Acceptance: cargo test && pnpm lint && pnpm typecheck && pnpm test && pnpm build exits 0.
