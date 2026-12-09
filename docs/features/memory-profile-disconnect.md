# Scoped profile disconnect

Part of #742. Agent Config → Memória lists registered profiles separately from activation. A registered profile is not evidence of an installed connection and does not identify a data owner or organization. The private wireframe was approved with “está bom” in the issue's Codex chat; the approved PNG SHA-256 is `091745d1ede5b55c1e19b3072296a92fbb4abe779215e702c496b5b9d2a7e805`. This increment follows its individual-disconnect concept without adding the broader #721 memory workspace.

## Contract and safety boundary

`GET /api/memory/accounts` returns only registry-derived opaque IDs and cleaned labels. It does not run setup or inspect data, authentication or installed wiring. `GET /api/memory/plan?action=deactivate&accountIds=<one-id>` resolves exactly one current registered folder. An explicit empty, unknown or multiple selection is refused; it never falls back to global deactivate. Omitting accountIds retains the existing whole-installation action.

The embedded CLI's read-only `disconnect-profile --agent claude-code --config-dir <registered-folder> --json` is the capability check. The adapter accepts only protocol v1, the exact requested root, a SHA-256 digest and an untouched `planned` or `noop` preview. Unknown commands, unsupported layouts, malformed replies and failed reads remain unavailable. There is no guessed minimum version, environment override or fallback to uninstall.

Confirmation rebuilds the preview and compares the Console planDigest. The queued command carries `--apply --yes --expected-plan-digest <upstream-digest>` so the upstream CLI revalidates filesystem identities/content after waiting in the queue. The queue key binds target and plan, avoiding reuse of another profile's or global deactivate's job. The Console never edits hooks, MCP, instructions or skills. The scoped path does not probe, stop or install the service, write memory configuration, or infer organization ownership.

The UI disables Confirm for unsupported, loading, failed and noop previews. A stale plan requires another explicit confirmation. HTTP acceptance means queued, not completed; only the exact job's successful exit reports completion. A lost POST response blocks resend. Failed, canceled or timed-out jobs warn of possible partial changes and require a fresh preview rather than automatic retry. Raw upstream paths, recovery metadata and output are not rendered.

Disconnect affects future sessions. Existing sessions may retain access; it is not active-session revocation. Shared data remains shared and is not purged or partitioned.

## Distribution and acceptance limit

The current official bundle remains pinned to **v3.5.1** and refuses the scoped command. The matching upstream implementation currently supports exclusive relocated standalone Claude profiles; the default profile, plugins and unsafe/ambiguous layouts are refused. Source support and fixture success do not make the feature available in an installed Console release.

Production availability requires an official upstream release with both macOS architecture archives, LICENSE and verified published checksums, the existing release compatibility checks, an explicit bundle-pin/hash update and a rebuilt/distributed Console. No fork binary or test override is shipped. AC-2 remains partial until the supported release reaches users, and unsupported layouts remain explicit limitations. Do not close #742 from this increment alone.

Validation uses fake process/unit fixtures, local HTTP fixtures and an isolated headless UI fixture. A separate executable fixture drives the real Console reader/actions/executor against the locally compiled upstream binary with a temporary canonical HOME, two synthetic profiles and data sentinels; no real installation, activation, login, credential or session is involved. Evidence files in the private chat include `issue-742-disconnect-light.png`, `issue-742-disconnect-dark.png`, list/unsupported variants and `issue-742-disconnect-qa.json`.
