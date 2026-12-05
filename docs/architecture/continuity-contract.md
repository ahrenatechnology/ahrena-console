# Continuity contract increment

Status: inactive core contract, not a delivered account-switching feature. No HTTP route, opener, capture hook, process or credential is changed. `runtime/continuity.ts` reuses the existing identity model. The storage seam has one application consumer (`claimContinuity`) and a synthetic atomic-store test; there is no pretend production adapter.

## Guarantees within the contract

A claim binds the registered source workstream, account, organization, native session, checkout and checkpoint. Unknown account scopes and foreign organizations fail closed. An original-session claim requires its original account. A native-resume completion requires the same native ID plus official transport and history evidence; fresh continuation requires a different native ID. A recent verified account is separate from opening a profile. A checkpoint delivery receipt is separate from both.

Reservation is immutable. The store must atomically compare the workstream revision before any launch permission is granted. Concurrent requests receive at most one claim in the fixture. Repeating a pending request returns reconciliation-required, never a second launch. A fence rejects acknowledgements from a different claim. The independent control fixture is unchanged.

## Required adapter invariants and remaining integration

The adapter must load source binding from trusted durable storage, validate boundary input, verify login on the actual destination host/profile, and produce evidence from observed transport and history. Desktop `lastKnownAccountUuid` and a successful deep link are not verification. The proof types are trusted internal data, not signed authorization tokens. Thirty seconds is a conservative fixture freshness limit pending a real probe budget.

Implement the CAS store using existing SQLite transaction conventions (`BEGIN IMMEDIATE`) and append-only transition/receipt history. Persist completion using another CAS; never treat the returned reducer state as a durable commit. Persist request-ID receipts across completion/restarts. Keep a pending claim blocked on an ambiguous crash; reconcile actual destination/checkpoint receipt before recovery. No lease timeout/steal is implemented: timeout alone cannot prove an earlier launch did not happen. Add lease ownership and monotonic fencing with cancellation acknowledgement before supporting takeover. These are required before wiring production openers.

Next verified increment: SQLite adapter plus two-connection race/crash tests, durable receipt idempotency, and completion CAS. Then connect the existing session-open/work-session-open APIs to an inactive injected coordinator and test fake openers. Actual Desktop/SSH acceptance requires approved test accounts, two disposable repositories and an unaffected control session; no synthetic test here claims native session transport is supported.

## Automatic memory and performance plan

Use existing AI Memory workstreams/checkpoints. SessionStart/Stop host hooks should enqueue scoped structured checkpoints automatically after explicit feature setup; no per-checkpoint button. Preserve organization boundaries, provenance, revision and delivery receipts. Do not enable transcript spooling to achieve this: upstream single-tenant storage and pre-redaction events need separate isolation design.

Proposed worker budget for measurement: one active checkpoint build per organization/host, one replaceable pending update per workstream, global queue capacity 32, explicit backpressure and oldest-age metrics. Keep the last acknowledged checkpoint until replacement commits; never block UI requests on extraction. Fetch the minimal checkpoint needed by the destination within a configured token budget (start at 4k tokens for benchmarking), reserving conversation headroom. Overflow stores a scoped reference and omission manifest, not silent truncation. These are proposed defaults, not implemented behavior.

Issue #765 is largely perceived frontend speed and duplicate shell requests; it explicitly excludes changing the initial /api/changes handshake. Issue #758 is wall presentation, 30-second relative timestamps without refetch, motion and keyboard controls. Neither justifies adding polling or transcript processing to the request path. This increment performs no background work.

## Verification

Five baseline stub tests failed by assertion before implementation (`/tmp/continuity-red.txt`). Seven colocated contract tests plus ten architecture-register checks pass: 17/17 (`/tmp/continuity-green.txt`). Tests use only synthetic accounts, hosts, checkouts and session IDs; CAS is simulated, not a database concurrency proof.

Framework typing, promises, untyped-input and colocated-test hooks report zero failures for both changed TypeScript files. Module-boundary hook has three existing failures in attention route/server cycle and vendored smol-toml, unchanged from base. Nucleus tsconfig has strict=true, noUncheckedIndexedAccess=false. No full suite or UI validation was run.

## Issue scope and publication gate

Issue #292 proposes per-turn work context in the AWS hub/DynamoDB, hooks Stop/PreCompact, ingestion, TTL and resume_work. This local contract implements none of that infrastructure and does not close #292. The working branch name is only an initial association, not a completion claim. Before any PR, create or obtain authorization for a narrowly scoped issue/subtask for the local continuity claim and delivery contract, with links to #292 and an explicit exclusion of hub persistence and automatic capture. Issue #773 now owns this local increment, as a sub-issue of #292. The local branch is feat/773-continuity-contract. No PR has been created.
