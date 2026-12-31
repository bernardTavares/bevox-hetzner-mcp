# Spec — A server renamed by hand is not a missing server

- **Date:** 2026-12-30
- **Status:** proposed
- **Issue:** #6
- **Touches:** `core/src/reconciler/{drift,plan,reconcile,composite-provider}.ts`, `core/src/agent/{approval-gate,tools}.ts`, `ServerSchema` (one optional, core-only field). No database migration. It amends the drift and approval sections of `2026-05-17-bevox-hetzner-mcp-design.md`.

## Problem

Desired and observed servers were matched by name only. A declared server renamed in the Hetzner console became two items, drift for the new name and a create for the old one, and the create was applied without approval: a second, paid server.

Two wiring details made it worse:

- `composite.observe("manifest")` asked each provider only once. HetznerCloud owns networks, servers and volumes, so it only returned networks: every `apply_manifest` planned from "no servers exist" and then stored that empty list as the observed servers.
- The `service` scope merges the declared servers in as references but never lists servers, so its periodic cycle planned a create for each of them. The provider's lookup by name made that harmless until a server was renamed.

So the second server appeared at the next periodic reconcile cycle (`RECONCILE_INTERVAL_MS`, 60 s by default), without anyone running an apply.

## Decision

1. **Recognise the rename.** Observed servers carry `previous_names`: the names their `hcloud_id` was recorded under in earlier snapshots. A declared server absent by name, but listed in the `previous_names` of an undeclared server, yields ONE drift item for the declared entity, `renamed (from <declared>, to <observed>)`, and no create. Nothing is renamed, created or deleted.
2. **When the link ends.** If the new name is declared, the rename is accepted and the old name is free. If another server takes the old name, the name belongs to that server.
3. **Safety net.** `defaultIsSensitive(item, plan)`: a server create needs approval when the same plan also contains server drift. It covers renames that were never recorded, and it holds for `apply_manifest` and for the periodic cycles.
4. **Look before creating.** The manifest scope observes every kind of every provider. A scope that does not list servers lists them before it plans a server create; if the listing fails, it creates none.
5. **`provision_server` for a renamed server** returns a `conflict` error instead of `applied` or an approval that would create nothing.

## Tests

`core/src/agent/renamed-server.test.ts`.
