# Plan — A server renamed by hand is not a missing server

Spec: `docs/specs/2026-12-30-renamed-server.md`.

## Task 1 — tests (red)

`core/src/agent/renamed-server.test.ts`, over the real seam, router, adapter, catalog and gate: rename through `apply_manifest`, later cycles, the drift sweep, the `service` cycle and `provision_server`; the safety net through `apply_manifest` and the periodic cycles; a plain new server unchanged.

## Task 2 — recognise the rename

1. `ServerSchema.previous_names`; `carryServerNames` in `drift.ts`, used by `reconcile()` and `runDriftSweep()`.
2. `detectDrift` reports `renamed`; `plan()` emits that item and skips the create.
3. `reconcileToEnvelope` returns `conflict` when the requested entity is the renamed one.

## Task 3 — observe servers before planning a create

1. The manifest meta-scope observes once per kind, not once per provider.
2. `planCycle` lists servers in scopes that do not own them, only when a server create is planned.

## Task 4 — safety net

`defaultIsSensitive(item, plan)`; the gate passes the whole plan to the predicate.
