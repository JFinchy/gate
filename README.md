<div align="center">

# `@gate`

**Deterministic-first verification, PII pseudonymization, DAG trajectory testing, and model economics for production AI.**

[![CI](https://img.shields.io/badge/CI-passing-brightgreen?style=flat-square)](https://github.com/JFinchy/gate/actions)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178C6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Rust](https://img.shields.io/badge/Rust-NAPI--RS-DEA584?style=flat-square&logo=rust&logoColor=black)](https://napi.rs/)
[![Vitest](https://img.shields.io/badge/Vitest-Native-6E9F18?style=flat-square&logo=vitest&logoColor=white)](https://vitest.dev/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg?style=flat-square)](./LICENSE)

*Stop shipping AI systems gated only by flaky, expensive LLM-as-a-judge scripts.*

</div>

---

## The Problem

Most AI evaluation tools were built for single-turn prompts: *one input goes in, one string comes out, and an LLM judge grades it on a 1–5 scale.*

In production, multi-agent DAGs and Model Context Protocol (MCP) servers rarely fail on "tone." They fail on hard engineering boundaries:
* **Tool-Boundary Crashes:** LLMs hallucinate stringified numbers (`"42"`), `null` optionals, or massive payloads that crash MCP servers and leak stack traces.
* **Silent Data Leaks:** Agents pull sensitive database rows and leak SSNs, emails, or account IDs into third-party LLM prompts.
* **Broken Trajectories & Infinite Loops:** A router misclassifies intent, invokes a destructive tool, or retries a failing API until it burns $50 in tokens.
* **Flaky CI & Unchecked Spend:** Non-deterministic models break 100%-pass CI gates, while prompt tweaks silently double p95 latency or AWS Bedrock spend.

**`@gate` flips the eval pyramid.** It gives engineering teams Vitest-native, **$0 offline deterministic guardrails** for every pull request—reserving blind, binary-rubric judging strictly for model economics and pre-release regression checks.

---

## Architecture & Control Loop

Every package in `@gate` shares a single **Golden Set + Baseline Diffing contract** (`@gate/core`), allowing you to adopt one tool today and compose the full verification pipeline as your system scales.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/diagrams/architecture-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="./docs/diagrams/architecture.svg" />
  <img alt="@gate architecture and control loop: @gate/core shared contract connecting Pull Request guardrails (@gate/pii, @gate/dag, @gate/mcp) and Nightly/Pre-Release benchmarking (@gate/bench)" src="./docs/diagrams/architecture.svg" width="100%" />
</picture>

---

## Package Breakdown

| Package | Runtime | What It Solves | Key Capabilities |
| :--- | :--- | :--- | :--- |
| **`@gate/core`** | TypeScript | Fragmented eval formats and noisy 100%-pass CI failures. | Zod Golden Set schema, `pass@k` & `pass^k` trial math, `.gate/baseline.json` delta gating, failure-clustered & tag-sliced reporting. |
| **`@gate/mcp`** | TypeScript (+ CLI) | Untested MCP servers crashing on bad LLM inputs or leaking data. | Vitest matchers (`toExposeTool`, `toHaveNoPII`, `toHaveNoPromptInjection`), JSON-RPC wire interceptor, adversarial `fuzzTool()`, and `npx gate-mcp fuzz` CLI for Python/Go servers. |
| **`@gate/pii`** | Rust (`napi-rs`) + TS | Slow regex DLP and destructive masking that breaks agent tool calls. | Sub-millisecond, schema-driven redaction via Zod `@sensitive` annotations with deterministic reversible tokens (`[ACCOUNT_1]`) and fail-closed re-hydration. |
| **`@gate/dag`** | TypeScript | Slow, flaky end-to-end multi-agent tests with zero loop-breaker coverage. | Node-level tool mocking, trajectory matchers (`toFollowPath`, `not.toVisit`), `injectNodeFailure()` fault injection, and `pass^k` reliability trials. |
| **`@gate/bench`** | TypeScript | Guessing which model gives the best accuracy per dollar. | Unified runner for **AWS Bedrock Converse**, Ollama, and OpenRouter. Deterministic-first scoring + blind, order-swapped binary rubric judging outputting an **Accuracy × p95 Latency × Cost** Pareto table. |

---

## Quick Start

### 0. Run the 30-Second Offline Demo (`examples/order-support-demo`)

Watch `@gate/mcp`, `@gate/pii`, `@gate/dag`, `@gate/bench`, and `@gate/core` run end-to-end with zero API keys in under 5 seconds:

```bash
pnpm install && pnpm build && pnpm demo
```

### 1. Test & Fuzz an MCP Server (`@gate/mcp`)

```bash
pnpm add -D @gate/mcp vitest
```

```ts
import { describe, it, expect, afterAll } from 'vitest';
import { createMcpHarness, fuzzTool } from '@gate/mcp';
import '@gate/mcp/vitest';

describe('Billing MCP Server', () => {
  let server: Awaited<ReturnType<typeof createMcpHarness>>;

  afterAll(async () => {
    await server?.close(); // Guaranteed zero orphan child processes
  });

  it('enforces contract, token budget, PII, and prompt-injection guardrails', async () => {
    server = await createMcpHarness({
      transport: 'stdio',
      command: 'node',
      args: ['./dist/server.js'],
    });

    await expect(server).toExposeTool('get_order_invoice');

    const res = await server.callTool('get_order_invoice', { orderId: 'ord_8492' });
    expect(res).toStayUnderTokenBudget(1500);
    expect(res).toHaveNoPII();
    expect(res).toHaveNoPromptInjection();
  });

  it('survives hallucinated LLM inputs without crashing or leaking stack traces', async () => {
    const report = await fuzzTool(server, 'get_order_invoice');
    expect(report.crashes).toHaveLength(0);
    expect(report.stackTraceLeaks).toHaveLength(0);
  });
});
```

> **Building an MCP server in Python or Go?** Run the decoupled CLI directly in CI with zero JS boilerplate:
> ```bash
> npx gate-mcp fuzz --cmd "python server.py" --budget-tokens 2000
> ```

---

### 2. Schema-Aware Reversible PII Redaction (`@gate/pii`)

Unlike destructive masking (`***`) that breaks downstream tool calls, `@gate/pii` swaps annotated fields with deterministic tokens in Rust and re-hydrates them on the way back.

```ts
import { z } from 'zod';
import { createZodPiiFence } from '@gate/pii';

const CustomerSchema = z.object({
  id: z.string(),
  fullName: z.string().describe('@sensitive:PERSON'),
  email: z.string().describe('@sensitive:EMAIL'),
});

const fence = createZodPiiFence(CustomerSchema);

// Sub-millisecond redaction before payload leaves your VPC
const { redacted, session } = fence.redact({
  id: 'cust_99',
  fullName: 'Jane Doe',
  email: 'jane.doe@example.com',
});
// -> { id: 'cust_99', fullName: '[PERSON_1]', email: '[EMAIL_1]' }

// Fail-closed re-hydration on the LLM response
const restored = fence.rehydrate('Sent invoice copy to [PERSON_1] at [EMAIL_1].', session);
// -> "Sent invoice copy to Jane Doe at jane.doe@example.com."
```

---

### 3. Assert Multi-Agent DAG Trajectories & Loop Breakers (`@gate/dag`)

```ts
import { runDag, injectNodeFailure } from '@gate/dag';
import '@gate/dag/vitest';

it('routes correctly and trips the loop breaker on repeated 429s', async () => {
  const trace = await runDag(orderSupportGraph, {
    input: 'Why was I charged twice for order #8492?',
    trials: 3, // Computes pass@3 and pass^3
    faults: [injectNodeFailure('billing_api', { times: 3, error: '429 Too Many Requests' })],
  });

  expect(trace).toFollowPath(['router', 'billing_agent', 'fallback_handler']);
  expect(trace).not.toVisit('issue_refund_tool');
  expect(trace).toTripLoopBreakerWithin({ maxHops: 4, maxTokens: 4000 });
});
```

---

## Why `@gate` Stands Out

* **Zero-Flake Delta Gating (`.gate/baseline.json`):** AI systems rarely sit at 100.0% accuracy. Commit a lightweight `baseline.json` to Git and fail PRs only on **regressions** (e.g., `0` regressions on `critical: true` cases, max `-2%` drop in `pass^k`, or `+15%` cost spike).
* **`pass@k` vs. `pass^k` First-Class Math:** Measure both *capability* (`pass@k`: succeeded at least once) and *reliability* (`pass^k`: succeeded every single time)—essential for high-liability routing and compliance workflows.
* **Bias-Resistant Benchmarking (`@gate/bench`):** Strips model identifiers before judging, swaps A/B response order to eliminate position bias, and replaces noisy 1–5 Likert scales with **atomic binary (Pass/Fail) rubrics**.
* **Failure-Clustered, Tag-Sliced CI Output:** Stop scrolling through 1,000-line JSON dumps. Instantly see *which* slice regressed and *why*:

```text
@gate CI Report — order-support-dag (vs. baseline a1b2c3d)
───────────────────────────────────────────────────────────────────
Metric            Current    Baseline    Delta     Gate
pass^3            92.0%      94.0%       -2.0%     PASS (limit -2.0%)
Critical Cases    12/12      12/12        0        PASS (limit 0)
p95 Latency       1,380ms    1,420ms     -2.8%     PASS
Cost / 1k Runs    $1.72      $1.85       -7.0%     PASS

Slices:   happy-path: 97%  |  adversarial: 83%  |  pii-heavy: 100%
Clusters: 2x wrong_route   |  1x schema_mismatch
```

---

## Roadmap

| Sprint | Package(s) | Status |
| :--- | :--- | :--- |
| **Sprint 1** | `@gate/core` — Golden Set Zod schema, `pass^k` math, baseline differ, reporter | Completed |
| **Sprint 2** | `@gate/mcp` — Vitest matchers, wire interceptor, LLM fuzzer, standalone CLI | Completed |
| **Sprint 3** | `@gate/pii` — Rust `napi-rs` reversible pseudonymizer + Zod wrapper | Completed |
| **Sprint 4** | `@gate/dag` & `@gate/bench` — Trajectory runner + Bedrock Converse Pareto bench | Completed |
| **Sprint 5** | `examples/order-support-demo` — 100% offline 4-package validation & `pnpm demo` CI gate | Completed |

---

## Contributing & License

Contributions, issues, and feature requests are welcome. See [`ARCHITECTURE.md`](./ARCHITECTURE.md) and [`DECISIONS.md`](./DECISIONS.md) before opening a PR.

Licensed under the [MIT License](./LICENSE).