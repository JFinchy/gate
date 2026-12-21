---
# nixie-7syt
title: S1.1 — Monorepo Scaffold
status: completed
type: task
priority: high
tags:
    - sprint-1
    - core
created_at: 2026-12-20T23:39:39Z
updated_at: 2026-12-21T04:28:16Z
parent: nixie-nel5
---

Branch: feat/s1-t1-workspace
Role: Builder
Spec: docs/plans/sprint-1-core.md#s11

Initialize pnpm workspaces (packages/*, examples/*), root package.json, strict tsconfig.base.json, biome.json, vitest.config.ts, .github/workflows/ci.yml, init.sh, and packages/core tsup dual-target skeleton with zod@^3.24.2 and smoke test.

Acceptance: pnpm install && pnpm lint && pnpm typecheck && pnpm test && pnpm build passes with packages/core/dist/{index.mjs,index.cjs,index.d.ts}.
