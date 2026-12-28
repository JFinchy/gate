# Sprint 7 Plan: Judge Hardening, Drift Calibration & Local Arena (`@gate/bench`, v0.2)

> **Audience:** Lower-tier builder agents executing atomic subtasks in isolated branches/worktrees.
> **Contract Authority:** [`ARCHITECTURE.md`](../../ARCHITECTURE.md), [`PRD.md`](../../PRD.md), [`DECISIONS.md`](../../DECISIONS.md), and [`AGENTS.md`](../../AGENTS.md).

---

## Problem & What This Sprint Solves

- **Problem 1 (Unweighted & Biased Judges):** v0.1's `evaluateBinaryRubric` treats every criterion equally (all-or-nothing), so teams cannot encode real-world policy rubrics with **point weights and severe penalties** (e.g., `+2` refund option, `+1` photo request, `+1` polite, `-6` unsupported promise, pass iff `>= 3`). Judge prompts also lack explicit **anti-verbosity / anti-confidence** defenses, odd-N majority voting for borderline cases, and warnings against unpinned moving model aliases or same-family self-judging.
- **Problem 2 (Silent Judge Drift):** When an LLM provider updates a moving alias (e.g., `claude-sonnet-4-5`) or someone edits a rubric prompt, judge verdicts can shift silently—making CI regression charts meaningless. Without a **human-labeled calibration suite** (Exact Agreement % + **Cohen's κ**), teams cannot detect judge drift.
- **Problem 3 (N-Model Ranking Friction):** `comparePairwiseBlind` protects a single A/B match against position bias, but teams choosing between 3–6 candidate models locally need an order-independent **Bradley-Terry MLE rating** (Elo scale + confidence intervals) alongside the Pareto frontier table.
- **What Sprint 7 Solves:** Upgrades `@gate/bench` with weighted/penalty binary rubrics (zero fuzzy 1–5 Likert scales!), hardened prompts & majority voting, **`gate-bench calibrate`** (local + weekly CI cron), and **`gate-bench arena`** (local Bradley-Terry tournament).

---

## 1. Execution DAG & Parallelization

```text
S6.1 (@gate/core v0.2 contracts) merged to main
  │
  ├──▶ S7.1 (feat/s7-t1-judge-hardening)    [parallel after S6.1]
  ├──▶ S7.2 (feat/s7-t2-judge-calibration)  [parallel after S6.1]
  └──▶ S7.3 (feat/s7-t3-pairwise-arena)     [parallel after S6.1]
```

- All three tasks touch separate modules inside `packages/bench/src/` (`judge.ts`/`runner.ts`, `calibration.ts`, `arena.ts`). When executing concurrently, register each new CLI subcommand in a single-line dispatch inside `cli.ts` and rebase sequentially onto `main` before merging to avoid conflicts in `cli.ts` and `index.ts`.

---

## 2. Universal Builder Rules (Non-Negotiable)

1. **Scope lock:** Only create or edit files listed under **Allowed Files** for your Task ID.
2. **Zero `any` in public types:** Consume `RubricItem`, `ModelAdapter`, `GateError`, exit codes (`0`/`1`/`2`) from `@gate/core`.
3. **No 1–5 Likert scales:** Every criterion verdict MUST remain strictly binary (`pass: true | false`).
4. **100% offline CI tests:** Use `MockModelAdapter` exclusively in Vitest; zero live API calls or credentials.
5. **Mandatory Verification Gate:**
   ```bash
   pnpm lint && pnpm typecheck && pnpm test && pnpm build
   ```

---

## 3. Task Briefs

### <a id="s71"></a>S7.1 — Weighted Binary Rubrics & Judge Robustness (`@gate/bench`)

- **Role:** Builder
- **Task ID:** `S7.1`
- **Branch / Worktree:** `feat/s7-t1-judge-hardening`
- **Blocked By:** `S6.1`
- **Problem & What It Solves:** Encodes policy point/penalty rubrics (`+2/+1/-6 >= 3`) while keeping per-criterion grading strictly binary, reduces verbosity/confidence/self-preference judge bias, stabilizes borderline verdicts via odd-N majority voting, and surfaces unpinned moving judge aliases.
- **Allowed Files:**
  - `packages/bench/src/judge.ts`
  - `packages/bench/src/runner.ts`
  - `packages/bench/src/index.ts`
  - `packages/bench/test/judge.test.ts`

#### Exact Specifications

1. **Weighted & Penalty Scoring in `evaluateBinaryRubric` (`packages/bench/src/judge.ts`):**
   - Accept optional `minPassScore?: number | undefined` and `judgeVotes?: number | undefined` (default `1`; validate positive finite odd integer when provided, throwing `GateError('GATE_SCHEMA_INVALID', EXIT_HARNESS_ERROR, ...)` on even/zero/NaN).
   - Add optional `score?: number | undefined` and `minPassScore?: number | undefined` to `BinaryRubricResult` (explicit `| undefined` for `exactOptionalPropertyTypes: true`).
   - **Invariant — `pass: true` ALWAYS means "good / criterion satisfied":** Write penalty criteria positively (e.g., `{ id: 'no_unsupported_claims', criterion: 'Does NOT contain any unsupported claim or promise', weight: -6, critical: true }`).
     - If `minPassScore === undefined`: `passed` is `true` iff `!missingIds && itemResults.every((i) => i.pass)` (exact v0.1 behavior).
     - If `minPassScore !== undefined`:
       - Compute score with consistent polarity:
         ```ts
         score += weight > 0 ? (res.pass ? weight : 0) : (res.pass ? 0 : weight);
         ```
         *(Positive weights reward `pass: true`; negative penalty weights deduct when `pass: false`!)*
       - `criticalFailed = itemResults.some((res) => criticalById[res.id] && !res.pass)`.
       - `passed = !missingIds && !criticalFailed && score + 1e-9 >= minPassScore`.
       - Return `score` and `minPassScore` on `BinaryRubricResult`.
   - **Wire into `runBenchmark` (`packages/bench/src/runner.ts`):** Add `judgeVotes?: number | undefined` to `RunBenchmarkOptions` and pass `minPassScore: goldenCase.expected?.minPassScore` and `judgeVotes: options.judgeVotes` to `evaluateBinaryRubric(...)`. Export `checkJudgePinning` from `packages/bench/src/index.ts`.
2. **Anti-Bias Judge Prompt Guardrails (`judge.ts`):**
   - Add explicit instructions to both `evaluateBinaryRubric` and `comparePairwiseBlind` prompts:
     - Do not reward longer answers when a shorter answer contains the same facts.
     - Do not reward confident or polished tone over factual correctness.
     - Base verdicts strictly on the provided task input and rubric criteria—no external assumptions.
3. **Odd-N Majority Voting (`judgeVotes > 1`):**
   - Run the judge `judgeVotes` times at `temperature: 0`.
   - For each rubric item ID, pick the majority boolean verdict across valid JSON responses.
   - Fail closed (`passed: false`) if any vote returns invalid JSON/duplicate/missing IDs OR if valid votes tie (safety against even overrides).
4. **Judge Alias & Family Warnings (`judge.ts` / `runner.ts`):**
   - Export `checkJudgePinning(judgeModelId: string, candidateModelIds: readonly string[]): string[]` returning warning strings when:
     - `judgeModelId` matches a moving-alias pattern (e.g., `/-latest$/i`, `/:latest$/i`, or bare family alias without date/version stamp like `claude-sonnet-4-5` vs `20241022` / `v1:0`).
     - `judgeModelId` shares the same model family prefix (e.g., both `claude` / `anthropic`, both `gpt` / `openai`, both `nova` / `amazon`, both `gemini` / `google`) as any candidate model under test.
   - Surface warnings on `BenchmarkResult.warnings?: string[]` (do not break offline tests that intentionally use `MockModelAdapter`).

#### Required Tests (`packages/bench/test/judge.test.ts`)
- Penalty rubric (`+2 / +1 / +1 / -6`, `minPassScore: 3`): Chatbot A (`2+1+1 = 4`) passes; Chatbot B (`2+0+1-6 = -3`) fails.
- `critical: true` failure vetoes even when `score >= minPassScore`.
- Omitting `minPassScore` preserves exact v0.1 all-pass behavior.
- `judgeVotes: 3` takes 2-vs-1 majority per item; `judgeVotes: 2` throws `GateError`.
- `checkJudgePinning` flags `-latest` alias and same-family candidate/judge pair.

#### Acceptance Criteria
- `pnpm lint && pnpm typecheck && pnpm test && pnpm build` exits `0`.

---

### <a id="s72"></a>S7.2 — Judge-Drift Calibration (`gate-bench calibrate`)

- **Role:** Builder
- **Task ID:** `S7.2`
- **Branch / Worktree:** `feat/s7-t2-judge-calibration`
- **Blocked By:** `S6.1`
- **Problem & What It Solves:** When a judge model drifts after a provider update or prompt tweak, CI regression scores silently lose validity. `gate-bench calibrate` compares the judge against a committed human-labeled calibration file (`judge-calibration.json`) and fails with exit code `1` if agreement or Cohen's κ drops below policy.
- **Allowed Files:**
  - `packages/bench/src/calibration.ts` *(new)*
  - `packages/bench/src/cli.ts`
  - `packages/bench/src/index.ts`
  - `packages/bench/test/calibration.test.ts` *(new)*

#### Exact Specifications

1. **Calibration Schema (`packages/bench/src/calibration.ts`):**
   - `CalibrationCaseSchema`:
     ```ts
     {
       id: z.string().min(1),
       input: RequiredInputSchema, // imported from @gate/core (exported in S6.1)
       candidateOutput: z.string(),
       rubric: z.array(RubricItemSchema).min(1),
       humanVerdict: z.boolean(),
       minPassScore: z.number().finite().optional(),
     }
     ```
   - `CalibrationSetSchema`: `{ schemaVersion: z.literal('1.0'), name: z.string().min(1), judgeModelId: z.string().min(1), cases: z.array(CalibrationCaseSchema).min(1) }`.
2. **`evaluateJudgeCalibration(judge, calibrationSet, policy?)`:**
   - Default policy: `{ minAgreement: 0.85, minKappa: 0.7 }`.
   - Calls `evaluateBinaryRubric` per case (forwarding `minPassScore: c.minPassScore`), computes binary confusion matrix vs. `humanVerdict` (`tp`, `tn`, `fp`, `fn`):
     - `agreement = (tp + tn) / total`
     - `pYesHuman = (tp + fn) / total`, `pYesJudge = (tp + fp) / total`
     - `pExpected = pYesHuman * pYesJudge + (1 - pYesHuman) * (1 - pYesJudge)`
     - **Cohen's κ edge-case guard:** If `Math.abs(1 - pExpected) < 1e-12`, set `cohenKappa = agreement === 1 ? 1 : 0` (prevents `0 / 0 = NaN` when all human and judge labels belong to one class!).
     - `judgeFpr = (tn + fp) === 0 ? 0 : fp / (tn + fp)`
     - `judgeFnr = (tp + fn) === 0 ? 0 : fn / (tp + fn)`
   - Returns `{ judgeModelId, totalCases, agreement, cohenKappa, judgeFpr, judgeFnr, mismatches, passed, exitCode: 0 | 1 }`.
   - `formatCalibrationReport(result): string`.
3. **CLI Subcommand (`packages/bench/src/cli.ts`):**
   - `gate-bench calibrate --calibration-set <path> [--min-agreement <0..1>] [--min-kappa <-1..1>] [--mock] [--json]`
   - Exit codes: `0` (calibrated), `1` (drift detected), `2` (invalid args/schema/missing auth).

#### Required Tests (`packages/bench/test/calibration.test.ts`)
- Perfect judge returns `agreement: 1`, `cohenKappa: 1`, `exitCode: 0`.
- All-true unanimous single-class set does not produce `NaN` κ.
- Drifted judge (below `minAgreement` or `minKappa`) returns `exitCode: 1` with exact mismatch IDs.
- CLI `calibrate --mock` returns `0`/`1`/`2` accurately.

#### Acceptance Criteria
- `pnpm lint && pnpm typecheck && pnpm test && pnpm build` exits `0`.

---

### <a id="s73"></a>S7.3 — Local Pairwise Arena & Regularized Bradley-Terry Ratings (`gate-bench arena`)

- **Role:** Builder
- **Task ID:** `S7.3`
- **Branch / Worktree:** `feat/s7-t3-pairwise-arena`
- **Blocked By:** `S6.1`
- **Problem & What It Solves:** When evaluating 3+ candidate models locally on subjective tasks, individual A/B wins don't produce a global ranking—and sequential Elo depends on match order while unregularized Bradley-Terry diverges when a model wins 100% of matches. Regularized Bradley-Terry MLE produces order-independent, convergent ratings on a familiar Elo scale with bootstrap confidence intervals.
- **Allowed Files:**
  - `packages/bench/src/arena.ts` *(new)*
  - `packages/bench/src/cli.ts`
  - `packages/bench/src/index.ts`
  - `packages/bench/test/arena.test.ts` *(new)*

#### Exact Specifications

1. **Pure Solver `computeBradleyTerryRatings(modelIds, matches, options?)` (`packages/bench/src/arena.ts`):**
   - Validate inputs (throwing `GateError('GATE_SCHEMA_INVALID', EXIT_HARNESS_ERROR, ...)`): require `modelIds.length >= 2`, reject duplicate `modelIds`, reject self-play (`modelA === modelB`), and reject unknown model IDs in `matches`.
   - Input `matches`: `Array<{ modelA: string; modelB: string; winner: 'A' | 'B' | 'tie' | 'inconsistent_tie' }>`.
   - Ignore `'inconsistent_tie'` matches when updating ratings, while reporting `inconsistentTieCount` (so position-bias flips never corrupt rankings!). Count `'tie'` as `0.5` win for each side.
   - Regularized **Minorization-Maximization (MM)** solver with L2/Gaussian pseudo-match prior `lambda = options.regularization ?? 0.01`:
     - Initialize `strength[i] = 1` for all models.
     - Iterate up to `maxIterations = 500` using synchronous **Jacobi** updates (compute every `next[i]` from previous `strength`, then normalize geometric mean of `next` to `1` before replacing `strength`) until max relative delta `< 1e-8`:
       - `w_i = totalWins[i] + lambda`
       - `denom_i = Σ_{j≠i} (games_{i,j} + 2 * lambda / (N - 1)) / (strength[i] + strength[j])`
       - `next[i] = w_i / denom_i`
     - Normalize geometric mean of `strength` to `1` so mean Elo rating is exactly `baseRating` (`1500`).
     - Map to Elo scale: `elo = 1500 + 400 * Math.log10(strength[i])`.
   - Deterministic seeded bootstrap (Mulberry32 PRNG with default `seed = 42`, `bootstrapSamples = 200`) to compute `[ciLow, ciHigh]` 95% confidence intervals per model.
   - Sort output by `elo` descending, breaking ties by `modelId` ascending.
2. **Runner `runPairwiseArena({ goldenSet, models, judge, criterion, seed? })`:**
   - Runs every unordered pair `(i, j)` across `goldenSet.cases` using existing `comparePairwiseBlind(judge, ...)`.
   - Calls `computeBradleyTerryRatings(...)` and returns `{ rankings, matches, inconsistentTieCount, totalMatches }`.
   - `formatArenaTable(rankings): string` showing `Rank | Model | Elo | 95% CI | W / L / T | Inconsistent`.
3. **CLI Subcommand (`packages/bench/src/cli.ts`):**
   - `gate-bench arena --golden-set <path> --criterion "<text>" [--mock] [--seed <n>] [--json]`
   - Exit codes: `0` (completed), `2` (bad args, `< 2` models, missing auth/judge).

#### Required Tests (`packages/bench/test/arena.test.ts`)
- **Order independence:** Shuffling match order yields identical Elo ratings (within `1e-6`).
- **Convergence on undefeated model:** Model A beating B and C 100% of the time produces finite, strictly highest Elo (no `Infinity`/`NaN`).
- **`inconsistent_tie` exclusion:** Adding `inconsistent_tie` matches does not change ratings and increments `inconsistentTieCount`.
- **Seed determinism:** Same `seed` produces identical `[ciLow, ciHigh]`.
- CLI `arena --mock` outputs ranked table and exits `0`.

#### Acceptance Criteria
- `pnpm lint && pnpm typecheck && pnpm test && pnpm build` exits `0`.
