# Memory account selection (#742)

This is a partial delivery of #742, not closure of AC-1 through AC-4. It adds the core activation contract; the approved UI and safe individual disconnect remain outstanding. The documented cross-owner risk is not evidence of an observed leak.

## Selection contract

`GET /api/memory/plan?action=activate` returns every accepted registered configuration folder with `id`, sanitized `name`, `selected`, `dir` and its read-only setup plan. Omission selects all, retaining the existing default. Pass `accountIds=<id>,<id>` to plan a subset, then the same `accountIds` array with `planDigest` to confirm. An empty selection is refused; duplicate, unknown, removed or non-ID inputs never enqueue a job. Selection on global actions is refused before any process starts. Internally these conditions are `no-selection`, `invalid-selection` and `account-selection-unsupported`; at the HTTP boundary they map to the existing `rejected` reason with specific pt-BR error text, preserving the closed public response enum. Malformed request IDs remain `invalid-query` or `invalid-body`.

A profile has a directory and a nullable current `accountId`; several profiles may belong to the same Claude account. The selector therefore identifies the configuration folder, using the first 32 hex digits of its SHA-256, rather than assuming that an account or organization identifies one folder. The ID is opaque to the client, not a security credential or an organization boundary. Paths sent by a client are never interpreted. `CLAUDE_CONFIG_DIR` is resolved only against the freshly read registry. The digest binds the ordered registry folder IDs, sanitized labels, paths, selected flags and executable steps. Reordering the request IDs does not alter the plan; changing a label, registry folder or selection does.

The plan lists every folder for the selector, but only selected folders have executable setup steps. The first **selected** folder installs/starts the service after init, embeddings-off and authentication; subsequent selected folders use `setup --yes --agent claude-code --no-service`. In v3.5.1 [setup.rs](https://github.com/akitaonrails/ai-memory/blob/v3.5.1/crates/ai-memory-cli/src/commands/setup.rs), lines 273–274 skip service setup with that flag, while 941–943 and 1193 onward still perform the server self-check. Using it on the first setup without a running server would fail. Global Claude skills resolve to `$CLAUDE_CONFIG_DIR/skills` when configured ([install_skills.rs](https://github.com/akitaonrails/ai-memory/blob/v3.5.1/crates/ai-memory-cli/src/commands/install_skills.rs), 451–458).

This increment retains the existing `already-running` refusal. It is initial/stopped activation selection, not a live attach/detach manager. Deselecting a previously wired folder does not uninstall it. Consent names the selected folders and explicitly says that accounts already wired to the same memory can still read it. It does not claim to enumerate existing wiring.

## Why individual disconnect is blocked

Source checked on 2026-12-06: bundled **v3.5.1** (`scripts/fetch-ai-memory.mjs`) and latest published **v3.7.3** (published 2026-12-05). Neither supports an account-scoped uninstall:

- [v3.5.1 uninstall.rs](https://github.com/akitaonrails/ai-memory/blob/v3.5.1/crates/ai-memory-cli/src/commands/uninstall.rs): `build_plan` at 206 sweeps supported agents; `skill_roots` at 697 includes default/global roots and adds `CLAUDE_CONFIG_DIR` at 743–746, rather than replacing the default roots. `run` at 936 plans removal of the shared service at 963–971. Full or hooks-only uninstall also clears shared hook credentials (927, 1055, 1090).
- [v3.7.3 uninstall.rs](https://github.com/akitaonrails/ai-memory/blob/v3.7.3/crates/ai-memory-cli/src/commands/uninstall.rs) retains these behaviors in `build_plan`, `skill_roots`, `clears_hook_credentials` and `run`.
- [v3.5.1 CLI](https://github.com/akitaonrails/ai-memory/blob/v3.5.1/crates/ai-memory-cli/src/cli.rs) (1517–1557) and [v3.7.3 CLI](https://github.com/akitaonrails/ai-memory/blob/v3.7.3/crates/ai-memory-cli/src/cli.rs) (1539–1579): `--only` selects hooks/MCP/instructions/skills, not an agent or account. `--profile` is an OMP profile. There is no `uninstall --agent` option. Running several `--only` commands would still sweep shared files and credentials.

Changing HOME to hide those effects is not an isolation contract. The core must not implement its own cleanup of upstream-owned wiring. The required next capability is an upstream account/agent-scoped uninstall that preserves global/default and neighboring wiring, shared service, credentials and data, plus a verified bundle update. Until then, AC-2 is not satisfied. An explicit account selection cannot accidentally fall back to the existing global deactivate action.

The new fixtures prove refusal leaves both synthetic account files and a synthetic data sentinel untouched, with zero child processes. They do **not** claim that real upstream uninstall is isolated; it is deliberately never executed. Existing global deactivate remains a whole-installation action.

## Data ownership decision for this increment

Keep the existing single data directory only as an explicitly shared memory pool. Selecting accounts limits new wiring; it does not partition stored data or enforce an owner boundary. Do not infer an organization from a profile path, label, OAuth account, or selection ID. ADR 0006 already distinguishes the account/organization pair from the configuration directory and from session provenance.

Separate data directories for different owners/organizations are the appropriate direction when cross-owner isolation is required, but `--data-dir` alone is insufficient: each pool also needs an explicit owner/group declaration, independently addressed service, authentication, hook/MCP routing, migration and removal semantics. This PR introduces no grouping inference and moves no existing memory. That architecture needs its own decision before enabling cross-owner use; selection is not a substitute for it.

## Acceptance and evidence boundary

- AC-1: core selection/default/empty refusal and digest are tested; UI selection and disabled Confirm await the wireframe gate.
- AC-2: blocked by upstream uninstall semantics; refusal/preservation fixtures are tested, not successful disconnect.
- AC-3: API consent names selected labels and explains existing shared wiring; displaying it awaits UI approval.
- AC-4: IDs are validated and resolved to fresh registered folders only; request paths, duplicates and missing IDs are rejected.

Only synthetic temporary homes/data and fake processes were used. No real activation, login, OAuth, transcript copy, service operation or user configuration mutation was performed. The issue must stay open.
