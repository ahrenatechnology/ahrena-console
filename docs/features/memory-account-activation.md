# Memory account activation

Part of #742; the broader Memory page and its tabs remain #721.

## Design approval and placement

Seguim reviewed the private `issue-742-wireframe.png` and approved it with “está bom” in the owning Codex chat on 2026-12-06, before this UI implementation. The approved image has SHA-256 `091745d1ede5b55c1e19b3072296a92fbb4abe779215e702c496b5b9d2a7e805`. The private image is not published by this change.

The entry is a **Memória entre sessões** card in the existing **Agent Config → Memória** tab, separate from the native memory files. This is the smallest existing entry point: the served UI has no Tools page yet. It does not rename Decisions, add a new navigation item or implement the #721 page.

## Behavior

The stopped server offers an activation dialog. The first plan defaults to all registry accounts. Every selection change invalidates the old digest immediately and requests a new plan with only account IDs. Empty selection, loading and failed reads disable Confirmar. Late responses from an old selection or a closed dialog cannot restore an obsolete plan.

The consent comes from the core and names the selected accounts. Capture details and exact plan steps are expandable before confirmation. The POST contains only `accountIds` and the displayed `planDigest`. No path or setup payload is returned to the core. A stale-plan response displays the replacement plan and requires another explicit confirmation.

A 202 response means queued, not completed. The card follows the accepted job ID in the Tools queue and distinguishes success, failure, cancellation and timeout. A lost POST response is an uncertain outcome: the card does not automatically resend or offer an immediate second activation. It asks the person to inspect the state. Running, unavailable and unreadable server states do not offer activation. No service is stopped automatically.

Account selection is not account connection status or owner/organization isolation. Individual disconnect remains explicitly unavailable because the pinned upstream uninstall can affect the shared service and other agents. No global deactivate command is offered as a per-account substitute. Previously captured data and prior wiring are not represented as removed by deselection.

## Verification and remaining acceptance criteria

- The new UI test first failed because the feature module did not exist, then passed after implementation.
- Focused DOM tests exercise registry selection, consent, payload, invalidation, stale plans, retries, empty registry, late responses, navigation placement, focus/Escape/Tab and exact queue job outcomes.
- Isolated headless fixture QA covers the real component in light and dark themes, with no real core, accounts, credentials or activation. Both dialog themes pass axe with zero violations. Loading, read failure, empty registry and empty selection have screenshots in the owning chat's private outputs.
- Full core tests remain the responsibility of CI.

This increment supplies the activation UI for #742/AC-1 and AC-3 and consumes the core's AC-4 contract. AC-2 is still blocked on safe account-local disconnection; #742 must remain open. Real activation and end-user runtime acceptance were not exercised.
