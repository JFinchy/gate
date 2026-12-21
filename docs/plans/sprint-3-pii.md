# Sprint 3 Plan: `@gate/pii` — Rust Core (`napi-rs`) + Zod Fence

> **Audience:** Lower-tier builder agents executing atomic subtasks in isolated branches/worktrees.
> **Contract Authority:** [`ARCHITECTURE.md`](../../ARCHITECTURE.md), [`PRD.md`](../../PRD.md), [`DECISIONS.md`](../../DECISIONS.md), and [`AGENTS.md`](../../AGENTS.md).

---

## 1. Execution DAG & Parallelization

```text
Sprint 1 (@gate/core) merged to main
  │
  ▼
S3.1 (feat/s3-t1-pii-scaffold)
  │
  ▼
S3.2 (feat/s3-t2-pii-rust-core)
  │
  ▼   (also waits for S2.2 @gate/mcp Vitest matchers for e2e PiiScanner test)
S3.3 (feat/s3-t3-pii-zod-fence)
```

- **Note:** `S3.1` and `S3.2` only depend on Sprint 1 (`@gate/core`), so Sprint 3 can run in parallel with Sprint 2 up through `S3.2`. `S3.3` integrates with `@gate/mcp`'s `toHaveNoPII` matcher and waits for `S2.2` + `S3.2`.

---

## 2. Universal Builder Rules (Non-Negotiable)

1. **Scope lock:** Only create or edit files listed under **Allowed Files** for your Task ID.
2. **Fail-closed invariant (ZERO EXCEPTIONS):**
   - Never return unredacted input on parse failure, invalid rule paths, or disposed sessions.
   - Missing native `.node` addon, invalid JSON, or disposed session MUST throw `GateError('GATE_PII_FAIL_CLOSED', EXIT_ASSERTION_FAILURE)` (or `napi::Error` in Rust mapped to `GateError` in TS).
3. **Memory hygiene:** Raw PII values live in the Rust `SessionMap` only until `dispose()` or `Drop`, and are wiped using `zeroize`.
4. **Offline & Non-Goals:** Strictly schema-driven deterministic redaction (`@sensitive:<TYPE>`). Do **not** add ML/NER models (`PRD.md` Non-Goals).
5. **Mandatory Verification Gate:**
   ```bash
   cargo test --manifest-path packages/pii/Cargo.toml && pnpm lint && pnpm typecheck && pnpm test && pnpm build
   ```

---

## 3. Task Briefs

### <a id="s31"></a>S3.1 — Rust Core & `napi-rs` Scaffold

- **Role:** Builder
- **Task ID:** `S3.1`
- **Branch / Worktree:** `feat/s3-t1-pii-scaffold`
- **Blocked By:** Sprint 1 (`S1.2`)
- **Objective:** Initialize the Rust `napi-rs` native addon crate and TypeScript wrapper skeleton in `packages/pii`, wire CI for Rust + Node builds, and prove Node.js can call a compiled Rust function.
- **Allowed Files:**
  - `packages/pii/Cargo.toml`
  - `packages/pii/build.rs`
  - `packages/pii/src/lib.rs`
  - `packages/pii/package.json`
  - `packages/pii/tsconfig.json`
  - `packages/pii/tsup.config.ts`
  - `packages/pii/ts/index.ts`
  - `packages/pii/test/smoke.test.ts`
  - `.github/workflows/ci.yml`
  - `pnpm-lock.yaml`

#### Exact Specifications

1. **`packages/pii/Cargo.toml`:**
   - Package `name = "gate_pii"`, `version = "0.1.0"`, `edition = "2021"`
   - `[lib]` `crate-type = ["cdylib", "rlib"]` *(rlib allows `cargo test` unit tests cleanly alongside cdylib)*
   - `[dependencies]`: `napi = { version = "2", default-features = false, features = ["napi8", "serde-json"] }`, `napi-derive = "2"`, `serde = { version = "1", features = ["derive"] }`, `serde_json = "1"`, `zeroize = { version = "1", features = ["derive"] }`
   - `[build-dependencies]`: `napi-build = "2"`

2. **`packages/pii/build.rs` & `packages/pii/src/lib.rs`:**
   - `build.rs`: `fn main() { napi_build::setup(); }`
   - `src/lib.rs`:
     ```rust
     use napi_derive::napi;

     #[napi]
     pub fn pii_engine_version() -> String {
         env!("CARGO_PKG_VERSION").to_string()
     }
     ```
     Plus a basic `#[cfg(test)] mod tests` unit test verifying `pii_engine_version() == "0.1.0"`.

3. **`packages/pii/package.json`:**
   - `"name": "@gate/pii"`, `"version": "0.1.0"`, `"type": "module"`, `"sideEffects": false`
   - `"napi": { "name": "gate-pii", "triples": { "defaults": true } }`
   - `"exports"`: `"."` → `{ "types": "./dist/index.d.ts", "import": "./dist/index.mjs", "require": "./dist/index.cjs" }`
   - `"scripts"`:
     - `"build:native": "napi build --platform --release --js false"` (writes `gate-pii.<triple>.node` in `packages/pii/`, or `--output-dir ./native`)
     - `"build:debug": "napi build --platform --js false"`
     - `"build": "pnpm run build:native && tsup"`
     - `"test:rust": "cargo test"`
     - `"typecheck": "tsc --noEmit"`
   - `"dependencies"`: `"@gate/core": "workspace:*"`, `"zod": "^3.24.2"`
   - `"devDependencies"`: `"@napi-rs/cli": "^2.18.0"`

4. **Loading the `.node` binary safely in `tsup` dual ESM/CJS (`packages/pii/ts/native.ts` or `ts/index.ts`):**
   - Because `tsup` compiles both `.mjs` and `.cjs` into `dist/`, use `createRequire(import.meta.url)` in ESM (or a small helper handling both `import.meta.url` and `__filename` via `tsup` shims) to locate `gate-pii.<platform>.node` (scanning `../` relative to `dist/`, or falling back to `gate-pii.node`).
   - If the native addon fails to load, throw `GateError('GATE_PII_FAIL_CLOSED', EXIT_HARNESS_ERROR, ...)`.

5. **`.github/workflows/ci.yml`:**
   - Add `dtolnay/rust-toolchain@stable` step + Cargo cache before `pnpm build` and `pnpm test`, plus `cargo test --manifest-path packages/pii/Cargo.toml`.

6. **`packages/pii/test/smoke.test.ts`:**
   - Calls `piiEngineVersion()` from `../ts/index.js` and asserts `'0.1.0'`.

#### Acceptance Criteria
- `cargo test --manifest-path packages/pii/Cargo.toml` passes.
- `pnpm --filter @gate/pii build:debug && pnpm lint && pnpm typecheck && pnpm test && pnpm build` exits `0`.

---

### <a id="s32"></a>S3.2 — Reversible Tokenizer & Path Walker (Rust)

- **Role:** Builder
- **Task ID:** `S3.2`
- **Branch / Worktree:** `feat/s3-t2-pii-rust-core`
- **Blocked By:** `S3.1`
- **Objective:** Implement the schema-path JSON walker, deterministic reversible tokenizer (`[ENTITY_1]`), single-pass re-hydration, and `zeroize`-backed `SessionMap` with strict fail-closed error handling in Rust + Node tests.
- **Allowed Files:**
  - `packages/pii/src/rules.rs`
  - `packages/pii/src/session.rs`
  - `packages/pii/src/walker.rs`
  - `packages/pii/src/lib.rs`
  - `packages/pii/ts/native.ts`
  - `packages/pii/ts/index.ts`
  - `packages/pii/test/native.test.ts`

#### Exact Specifications

1. **Data Structures (`src/rules.rs`):**
   - `#[napi(object)] pub struct SensitiveRule { pub path: Vec<String>, pub entity_type: String }`
     - Each `path` segment is either an object property name (e.g. `"email"`) or `"*"` to match every element of a JSON array (`["customers", "*", "email"]`).
     - Validate upfront: `rules` with empty `path` or empty `entity_type` fail closed with `napi::Error::from_reason("GATE_PII_FAIL_CLOSED: invalid rule")`.
   - `#[napi(object)] pub struct NativeFinding { pub entity_type: String, pub path: String, pub redacted_token: String }`
   - `#[napi(object)] pub struct NativeRedactResult { pub redacted_json: String, pub findings: Vec<NativeFinding>, pub session_id: String, pub token_count: u32, pub handle: External<Mutex<SessionInner>> }`

2. **Session Storage & Zeroization (`src/session.rs`):**
   - `SessionInner`:
     - `session_id: String` (deterministic or monotonic counter / UUID-like hex)
     - `disposed: bool`
     - `counters: HashMap<String, usize>` (per `entity_type`, 1-indexed)
     - `value_to_token: HashMap<(String, String), String>` (keyed by `(entity_type, raw_value)` so identical `(PERSON, "Jane Doe")` maps to the same `[PERSON_1]` token within a session!)
     - `token_to_value: HashMap<String, String>` (token → raw_value)
   - `dispose(&mut self)`: iterates over every key/value, calls `.zeroize()` on every sensitive string, clears maps, sets `self.disposed = true`.
   - `impl Drop for SessionInner`: calls `self.dispose()`.
   - Export `#[napi] pub fn dispose_session(handle: &External<Mutex<SessionInner>>) -> napi::Result<()>` and `#[napi] pub fn session_token_count(handle: &External<Mutex<SessionInner>>) -> napi::Result<u32>`.

3. **JSON Path Walker (`src/walker.rs`):**
   - `redact_value(value: &mut serde_json::Value, rules: &[SensitiveRule], session: &mut SessionInner) -> napi::Result<Vec<NativeFinding>>`:
     - Traverses `value` tracking JSONPath (`$.customer.email`, `$.items[0].email`).
     - When a leaf matches a rule:
       - If `Value::String(s)`: if `s.is_empty()` leave or tokenize? Tokenize non-empty strings into `[${ENTITY_TYPE}_${N}]` (skip empty strings or tokenize consistently — specify: skip empty `""` strings so optional empty values don't become fake tokens, OR tokenize any non-empty string).
       - If `Value::Null`: leave `null` untouched (preserves schema nullability without failing).
       - If `Value::Number` or `Value::Bool`: convert to string representation or fail? For `@sensitive` fields on numbers (e.g. numeric account ID), fail closed if caller explicitly requested string redaction OR convert? **Spec:** if a matched leaf is `Value::Object` or `Value::Array` (non-leaf!), return `Err("GATE_PII_FAIL_CLOSED: rule path resolved to container")` so misconfigured paths never silently leave nested PII unredacted. Scalar `Number`/`Bool` leaves convert via `.to_string()` into `Value::String(token)`.

4. **Single-Pass Re-hydration (`src/lib.rs` / `src/session.rs`):**
   - `#[napi] pub fn rehydrate_text(text: String, handle: &External<Mutex<SessionInner>>) -> napi::Result<String>`:
     - Lock mutex; if poisoned or `inner.disposed == true`, return `Err(napi::Error::from_reason("GATE_PII_FAIL_CLOSED: session already disposed"))`.
     - **Single-pass scanner** (no sequential `.replace()` loop!): scan `text` left-to-right for `[A-Z0-9_]+_\d+` bracketed tokens `[...]`; if token exists in `token_to_value`, emit the original value once and advance past `]`. This guarantees that if a restored value happens to contain `[EMAIL_2]`, it is **never** double-expanded.
   - `#[napi] pub fn redact_json(json_str: String, rules: Vec<SensitiveRule>) -> napi::Result<NativeRedactResult>`:
     - Invalid JSON fails closed (`Err("GATE_PII_FAIL_CLOSED: invalid JSON payload")`).

#### Required Tests
- **Rust (`cargo test`):**
  - Nested objects + `["items", "*", "email"]` array wildcard redaction.
  - Repeated identical values reuse the same token (`[EMAIL_1]`).
  - Single-pass re-hydration does not double-expand a raw value containing `[PERSON_2]`.
  - `dispose()` zeroes maps and subsequent `rehydrate_text` returns `Err`.
  - Invalid JSON and container-targeting rule paths return `Err`.
- **Node (`packages/pii/test/native.test.ts`):**
  - Round-trip redaction + re-hydration across `napi-rs` boundary.
  - Calling `rehydrate` after `dispose()` throws.
  - Malformed JSON throws.

#### Acceptance Criteria
- `cargo test --manifest-path packages/pii/Cargo.toml && pnpm lint && pnpm typecheck && pnpm test && pnpm build` exits `0`.

---

### <a id="s33"></a>S3.3 — Zod Wrapper & `@gate/mcp` Integration

- **Role:** Builder
- **Task ID:** `S3.3`
- **Branch / Worktree:** `feat/s3-t3-pii-zod-fence`
- **Blocked By:** `S3.2` and `S2.2`
- **Objective:** Build `createZodPiiFence(schema)` extracting `@sensitive:<TYPE>` annotations from Zod v3 schemas, implement `@gate/core`'s `PiiScanner` contract, and verify end-to-end integration with `@gate/mcp`'s `toHaveNoPII` matcher.
- **Allowed Files:**
  - `packages/pii/package.json` *(add `@gate/mcp: workspace:*` to `devDependencies` ONLY)*
  - `packages/pii/ts/zod-walker.ts`
  - `packages/pii/ts/fence.ts`
  - `packages/pii/ts/index.ts`
  - `packages/pii/test/zod-fence.test.ts`

#### Exact Specifications

1. **`packages/pii/ts/zod-walker.ts`:**
   - Parse annotation syntax `/@sensitive:([A-Z][A-Z0-9_]*)/` from `schema.description` (at leaf or wrapper level).
   - `extractSensitiveRules(schema: z.ZodTypeAny): SensitiveRule[]`:
     - Recursively unwraps `ZodOptional`, `ZodNullable`, `ZodDefault`, `ZodCatch`, `ZodReadonly`, `ZodBranded`, `ZodEffects` (`.schema`).
     - Propagates outer `@sensitive:<TYPE>` annotation across wrappers if present on the outer wrapper rather than inner leaf.
     - Traverses `ZodObject` `.shape` keys, `ZodArray` (`.element` with `"*"` path segment), and `ZodRecord` (`"*"` path segment).
     - Rejects unsupported/ambiguous `@sensitive` tag on an entire `ZodObject` unless leaf fields are annotated, throwing `GateError('GATE_PII_FAIL_CLOSED', EXIT_HARNESS_ERROR, ...)`.

2. **`packages/pii/ts/fence.ts`:**
   - Export `PiiFence<T>` extending `PiiScanner` from `@gate/core` (`scan(payload)`, `redact<U>(payload)`, `rehydrate(text, session)`).
   - `createZodPiiFence<TSchema extends z.ZodTypeAny>(schema: TSchema): PiiFence<z.infer<TSchema>>`:
     - Compiles `SensitiveRule[]` once at construction time.
     - `redact(payload)`: validates/serializes via `JSON.stringify(payload)` (failing closed with `GateError('GATE_PII_FAIL_CLOSED', EXIT_ASSERTION_FAILURE)` if serialization fails or returns `undefined`), calls native `redactJson(jsonStr, rules)`, parses `redactedJson`, returns `{ redacted, findings, session }` where `session` implements `PiiSession` (`sessionId`, `tokenCount`, `dispose()`).
     - `scan(payload)`: calls `redact(payload)`, immediately calls `session.dispose()` in `finally`, and returns `findings` (zero memory leak!).
     - `rehydrate(text, session)`: calls native `rehydrateText`, mapping native errors (`disposed`, unknown handle) to `GateError('GATE_PII_FAIL_CLOSED', EXIT_ASSERTION_FAILURE)`.
     - **Important:** Do NOT mutate caller's input object; always return new `redacted` object.

3. **E2E Tests (`packages/pii/test/zod-fence.test.ts`):**
   - Redacts `{ id: 'cust_99', fullName: 'Jane Doe', email: 'jane.doe@example.com' }` → `{ id: 'cust_99', fullName: '[PERSON_1]', email: '[EMAIL_1]' }` and rehydrates `'Sent invoice copy to [PERSON_1] at [EMAIL_1].'` cleanly.
   - Verifies nested arrays (`customers: [{ email }]`) redact and rehydrate.
   - Verifies `session.dispose()` makes subsequent `rehydrate()` throw `GateError` with `code === 'GATE_PII_FAIL_CLOSED'`.
   - Verifies `@gate/mcp`'s `expect(res).toHaveNoPII(fence)` fails on unredacted payload and passes on redacted payload.

#### Acceptance Criteria
- `cargo test --manifest-path packages/pii/Cargo.toml && pnpm lint && pnpm typecheck && pnpm test && pnpm build` exits `0`.
