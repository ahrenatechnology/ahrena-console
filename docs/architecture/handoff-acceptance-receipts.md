# Durable handoff acceptance receipts (#737)

This increment consumes the proposed AI Memory `memory_handoff_receipts` contract. It does not install or activate a binary, change the pinned version, accept handoffs from the Console, or backfill historical receipts. The current bundled v3.5.1 and published v3.7.3 do not offer this tool. Issue #737 remains open until the source is available and validated; synthetic fixtures are not a real acceptance receipt.

## Boundary and identity

`GET /api/memory/sessions/{sessionId}/receipts` accepts no query parameters. It is an owner-authenticated, local-only route and is absent from the remote credential allowlist. The core looks up the session in its own storage before reading AI Memory. A provider identity supplies its native `providerSessionId`; a legacy session uses its stored ID. Missing sessions, non-local machine/environment identities and provider-scoped IDs without their native identity fail closed. Neither a caller's project nor a cwd basename selects memory scope.

The first MCP call passes only that native `session_id` and a limit of 200. Upstream must resolve the session from its registered session table, enforce its owner and scope authorization, and reject missing, foreign or ambiguous records. This is not an organization/tenant boundary: this integration addresses the one local AI Memory instance. A Console account selection is not stored-data isolation.

The response must name `schema_version: 1`, `source: "ai-memory/handoff-acceptance-receipts/v1"`, workspace, project and canonical session ID. `canonicalMemorySessionId` mirrors upstream `SessionId::from_native` (UUID, or UUID-v5 in the OID namespace for other native IDs). This mapping proves response correlation, **not authentication**. Upstream owns authorization of receipt creation and the authoritative native-session registration. Subsequent pages explicitly pin the first response's workspace/project, and the adapter rejects scope or session changes.

## Metadata contract

Each receipt contains only `receipt_id`, `handoff_id`, nullable `from_session_id`, `accepted_by_session`, `accepted_by` (agent kind), `accepted_at` and `state: "accepted"`. The parser reprojects these fields and drops everything else. The API adds only the evidence label `ai-memory`; it does not copy a handoff body, transcript, path, operator identity or token. The token remains private to the existing `mcp-bridge --no-session-id` process, using its allowlisted environment.

The API distinguishes:

- `status: "available"`, receipts and `complete`: a validated durable ledger response.
- `status: "unsupported"`: the MCP tool does not exist (the RMCP `-32602` / exact `tool not found` response, or JSON-RPC `-32601`). It is not an empty history.
- `status: "failed"`: missing scope/session, malformed metadata, authorization failure, read failure or incompatible response. No dependency error text reaches the caller.

An available empty list means no receipts in this new ledger. It does not prove that legacy handoffs were never accepted. Context acceptance means the destination acknowledged context, not that the work finished or that a native conversation migrated. A different destination is a continuation in a new session; identical native identity is not relabeled as a new session.

## Pagination and tests

The source uses ascending decimal receipt IDs and keyset `after`. Each page is bounded at 200, IDs strictly increase, and the continuation cursor equals the last returned ID. `complete` is true only with no next cursor. The adapter makes at most 10 pages per request and reports `complete: false` when that budget is exhausted. Later failure or scope/cursor mismatch discards all accumulated receipts. Completeness describes the current read; it is not a transaction-wide historical snapshot.

Synthetic tests exercise body exclusion, UUID/native mapping, scope/session mismatch, pagination, partial history, missing-tool compatibility, failures without raw details, and lookup through the registered Console session. Route contract tests cover owner/remote gates. They do not claim a released upstream capability, live credential validation, a successful account migration or work completion.
