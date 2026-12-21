---
# nixie-v3c8
title: S3.1 — Rust Core & napi-rs Scaffold
status: completed
type: task
priority: high
tags:
    - sprint-3
    - pii
created_at: 2026-12-21T04:20:36Z
updated_at: 2026-12-21T05:56:02Z
parent: nixie-xz7j
blocked_by:
    - nixie-rb4x
---

Branch: feat/s3-t1-pii-scaffold
Role: Builder
Spec: docs/plans/sprint-3-pii.md#s31

Initialize Rust Cargo crate + napi-rs native addon and TS loader in packages/pii, wire Rust toolchain into .github/workflows/ci.yml, and call piiEngineVersion() from Node.

Acceptance: cargo test --manifest-path packages/pii/Cargo.toml && pnpm --filter @gate/pii build:debug && pnpm lint && pnpm typecheck && pnpm test && pnpm build exits 0.
