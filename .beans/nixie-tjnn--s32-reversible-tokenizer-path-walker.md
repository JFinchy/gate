---
# nixie-tjnn
title: S3.2 — Reversible Tokenizer & Path Walker
status: completed
type: task
priority: high
tags:
    - sprint-3
    - pii
created_at: 2026-12-21T04:20:56Z
updated_at: 2026-12-21T05:57:19Z
parent: nixie-xz7j
blocked_by:
    - nixie-v3c8
---

Branch: feat/s3-t2-pii-rust-core
Role: Builder
Spec: docs/plans/sprint-3-pii.md#s32

Implement Rust JSON path walker (exact + wildcard '*' array segments), deterministic [ENTITY_N] tokenizer, single-pass rehydrate_text, zeroize SessionInner with dispose()/Drop, and fail-closed napi::Error handling.

Acceptance: cargo test && Node native.test.ts verify round-trip fidelity, no double-expansion, and fail-closed errors on invalid JSON/disposed session.
