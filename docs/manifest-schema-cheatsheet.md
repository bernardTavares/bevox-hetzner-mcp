# Manifest Schema Cheatsheet

Operator reference for the declarative manifest (`apply_manifest` / `diff` /
`promote_manifest`) of `bevox-hetzner-mcp`.

> **Source of truth:** `core/src/domain/desired-state.ts`
> (`DesiredStateSchema` + the `Manifest*Schema` types). This page is a
> human-readable mirror of it — if the two disagree, **the code wins** and this
> page is the bug. Last checked against `main`: 2026-05-28.

---

## TL;DR — the traps

1. **Item schemas are NOT `.strict()`.** Any unknown field inside a
   `servers[]` / `volumes[]` / `services[]` / etc. item is **silently
   dropped** by Zod. `command:`, `restart:` and `depends_on:` **are supported**
   today (Phase 1, see Gaps); but any typo still vanishes without an error.
   Only the **top level** is strict (typo `servics:` → validation error).
2. **`env_from` no longer exists.** It was a dead field (declared, never
   consumed) and has been **removed** from the schema. Use
   `env: { KEY: "secret:<ref>" }` per key — the only secret channel that works.
3. **`server_selector` is not scheduling.** It becomes a label on the
   container; the daemon is single-host by design. It is neither affinity nor
   anti-affinity.

---

## Manifest shape

```yaml
# The top level is STRICT — an unknown key here = precondition error.
# Every collection is optional.
servers:   [ ... ]   # ManifestServerSchema[]
networks:  [ ... ]   # ManifestNetworkSchema[]
volumes:   [ ... ]   # ManifestVolumeSchema[]
services:  [ ... ]   # ManifestServiceSchema[]
dns:       [ ... ]   # ManifestDnsRecordSchema[]
backups:   [ ... ]   # ManifestBackupSchema[]
```

Identity per collection (a duplicate = precondition error, nothing is applied):

| Collection | Identity key                   |
|------------|--------------------------------|
| `servers`  | `name`                         |
| `networks` | `name`                         |
| `volumes`  | `name`                         |
| `services` | `name`                         |
| `dns`      | `zone` + `name` + `type`       |
| `backups`  | `target`                       |

---

## `servers[]`

| Field        | Type                    | Required | Notes                                                                 |
|--------------|-------------------------|:--------:|-----------------------------------------------------------------------|
| `name`       | `string` (min 1)        | ✅       | Identity.                                                             |
| `type`       | `string` (min 1)        | ✅       | E.g. `cx22`, `cx32`. No enum — the string is passed to Hetzner and fails there. |
| `location`   | `string` (min 1)        | ✅       | E.g. `nbg1`, `fsn1`, `hel1`.                                          |
| `network`    | `string` (min 1)        | ✅       | Name of a network declared in `networks[]`.                           |
| `image`      | `string`                | —        | **Optional** in the manifest (diverges from `ServerSchema`). Defaulted at provision time. |
| `ssh_keys`   | `string[]`              | —        | Names of SSH keys registered at Hetzner; injected when the server is created. |
| `labels`     | `record<string,string>` | —        |                                                                       |
| `user_data`  | `string`                | —        | Cloud-init passthrough → `user_data` of `POST /servers`. Handy for bringing the server up with Docker pre-installed (e.g. `#cloud-config` with `packages: [docker.io]` + `runcmd: [systemctl enable --now docker]`). Omitted ⇒ not sent. |

---

## `networks[]`

| Field      | Type             | Required | Notes                          |
|------------|------------------|:--------:|--------------------------------|
| `name`     | `string` (min 1) | ✅       |                                |
| `ip_range` | `string` (min 1) | ✅       | E.g. `10.0.0.0/16`.            |
| `subnets`  | `string[]`       | —        |                                |

---

## `volumes[]`

| Field        | Type             | Required | Notes                                                       |
|--------------|------------------|:--------:|-------------------------------------------------------------|
| `name`       | `string` (min 1) | ✅       |                                                             |
| `size`       | `string` (min 1) | ✅       | **See the exact format below.**                             |
| `fs`         | `string` (min 1) | ✅       | Becomes `format` in the Hetzner request body. No enum — see below. |
| `server`     | `string`         | —        | Server to attach the volume to.                             |
| `mount_path` | `string`         | —        | **Advisory/doc-only — NOT sent.** With `automount: true` (always) Hetzner formats a new volume once and mounts it at `/mnt/HC_Volume_<id>` (re-attach never reformats — data-safe). The effective path is always `/mnt/HC_Volume_<id>`. |

### `volumes[].size` — exact format

Parsed by `parseVolumeSize` (`hetzner-cloud.ts:356`). The number is read as
**GB**.

| Value          | Accepted? | Result |
|----------------|:---------:|--------|
| `"40G"`        | ✅        | 40 GB     |
| `"40g"`        | ✅        | 40 GB (case-insensitive) |
| `"40"`         | ✅        | 40 GB (bare integer)     |
| `" 40 G "`     | ✅        | 40 GB (spaces tolerated) |
| `"40GB"`       | ❌        | precondition error       |
| `"40 GiB"`     | ❌        | precondition error       |
| `"40000 MB"`   | ❌        | precondition error       |

**Safe rule:** use `"40G"`.

### `volumes[].fs`

`z.string().min(1)` — **no enum, no validation**. The string goes straight to
Hetzner Cloud volume create as `format`. Hetzner accepts `ext4` or `xfs`; any
other value passes Zod and **fails at the Hetzner API**, not in the parser.
Convention: `ext4`.

---

## `services[]`

| Field             | Type                    | Required | Notes                                                          |
|-------------------|-------------------------|:--------:|----------------------------------------------------------------|
| `name`            | `string` (min 1)        | ✅       | Identity.                                                      |
| `image`           | `string` (min 1)        | ✅       | E.g. `postgres:16-alpine`.                                     |
| `replicas`        | `number` (int > 0)      | ✅       | Containers per service.                                        |
| `command`         | `string[]`              | —        | argv → Engine `Cmd`. E.g. `["redis-server", "--appendonly", "yes"]`. Omitted ⇒ the image's `CMD` is used. |
| `restart`         | `no\|on-failure\|always\|unless-stopped` | — | → `HostConfig.RestartPolicy`. Omitted ⇒ not set (Engine default). |
| `depends_on`      | `string[]` \| `{ name, wait_healthy_timeout }[]` | — | Orders services among themselves (dependency before dependent). Cycle / unknown ref → `precondition`. Before creating the dependent, `apply()` waits for the deps' `State.Health.Status` to become `healthy` (`wait_healthy_timeout` defaults to 120s). No HEALTHCHECK on the dep → degraded-skip (`service.wait_skipped`); timeout → fail-safe abort (`service.dep_health_timeout`, nothing created/deleted, reconverges). |
| `healthcheck`     | `{ test: string[], interval?, timeout?, retries?, start_period? }` | — | Compose-style → `ContainerCreate.Healthcheck` (durations `"<N>s"`/`"<N>m"` → ns). Overrides the image's HEALTHCHECK. Useful for upstream images without a HEALTHCHECK (e.g. `postgres:16-alpine`) that `depends_on` needs to wait on. |
| `env`             | `record<string,string>` | —        | **The only secret channel that works.** See below.             |
| `ports`           | `string[]`              | —        | `"80"` → `80/tcp`; `"443/tcp"` kept as is.                     |
| `volumes`         | `string[]`              | —        | Docker bind strings (`HostConfig.Binds`). **Recommended form for Hetzner persistence: `"<volume-name>:<container_path>"`** — `<volume-name>` is a declared `volumes[]` entry; on apply it resolves to `/mnt/HC_Volume_<hcloud_id>:<container_path>` (the real automount). An absolute host path (`"/srv/x:/data"`) and a bare name (`"data"`) pass AS-IS (back-compat). First cycle (volume not observed yet) → AS-IS, converges on the next cycle (not atomic). See `2026-06-01-volume-hetzner-bind-automount.md`. |
| `server_selector` | `record<string,unknown>`| —        | **A label, not scheduling.** See below.                        |

### Secrets — the only pattern that works

```yaml
services:
  - name: bevox-harness
    image: ghcr.io/bevox/bevox-agent-harness:latest
    replicas: 1
    env:
      LOG_LEVEL: info                              # literal
      DATABASE_URL: "secret:harness-database-url"  # resolved at apply
      OPENAI_API_KEY: "secret:openai-api-key"
```

- Detection regex: `/^secret:(.+)$/` (`docker.ts:150`). `secret:` followed by
  any non-empty string.
- **One ref → one string.** There is no "1 ref → N env vars" expansion (this is
  not Kubernetes' `envFrom: secretRef`). Each env var needs its own
  `KEY: "secret:<ref>"` mapping.
- The resolved value only exists inside `apply()`, gated by the `ApplyContext`.
  The `plan` / `dry_run` / labels keep only the `secret:<name>` ref, never the
  value (secrets-resolution invariant).

Populating the sops file (host shell, not the daemon):

```bash
SOPS_AGE_KEY_FILE=~/.config/bevox/age.key \
  sops --set '["harness-database-url"] "postgres://harness:pw@postgres:5432/bevox_harness"' \
  ~/.config/bevox/secrets.enc.yaml
```

### `server_selector` — what it really is

`z.record(z.unknown())` → becomes `bevox.selector.<k>=<v>` labels on the
container (`docker.ts:312-314`). **It is NOT a scheduling / affinity
primitive.** The daemon is single-host by design (one `SSH_HOST` in `.env` →
every container goes to that host). `server_selector` is metadata for
inspection/observability. Hard pinning is implicit (1 daemon = 1 host).
Multi-host would require Block B (not shipped).

---

## `dns[]`

| Field   | Type                | Required | Notes                          |
|---------|---------------------|:--------:|--------------------------------|
| `zone`  | `string` (min 1)    | ✅       |                                |
| `name`  | `string` (min 1)    | ✅       |                                |
| `type`  | `string` (min 1)    | ✅       | `A`, `AAAA`, `CNAME`, … (no enum). |
| `value` | `string` (min 1)    | ✅       |                                |
| `ttl`   | `number` (int > 0)  | —        |                                |

---

## `backups[]`

| Field       | Type             | Required | Notes                                  |
|-------------|------------------|:--------:|----------------------------------------|
| `target`    | `string` (min 1) | ✅       | Protected resource (identity key).     |
| `schedule`  | `string` (min 1) | ✅       | Cron.                                  |
| `retention` | `string` (min 1) | ✅       |                                        |
| `repo`      | `string`         | —        | Optional at declare time.              |

---

## Known gaps (as of 2026-05-28)

Fix spec: [`docs/specs/2026-05-28-manifest-schema-gaps.md`](specs/2026-05-28-manifest-schema-gaps.md) (Accepted).

| # | Gap | Status | Detail |
|---|-----|:------:|--------|
| 1 | **`command` missing** | ✅ **resolved (Phase 1)** | `services[].command: string[]` → Engine `Cmd`. Supports `redis --appendonly yes`, `postgres -c ...` without a custom image. |
| 2 | **`depends_on` + healthcheck-wait** | ✅ **resolved** | Intra-`service` DAG ordering: ✅ Phase 1 (cycle/unknown ref → `precondition`). Wait-for-healthy (waits on `State.Health.Status`, 120s timeout, degraded-skip without HEALTHCHECK, fail-safe abort on timeout): ✅ Phase 2.0. Declarative `services[].healthcheck`: ✅ Phase 2.1. |
| 3 | **`env_from` dead** | ✅ **resolved (Phase 1)** | Field **removed** from the schema/fixture/docs. Correct pattern: `env: { KEY: "secret:<ref>" }` per key. Graceful removal (non-strict item schema → legacy manifests strip it without an error). |
| 4 | **`restart` policy missing** | ✅ **resolved (Phase 1)** | `services[].restart` (enum) → `HostConfig.RestartPolicy`. |
| 5 | **Init / one-shot containers missing** | ⚪ out of scope | Migrations via the `run_migrations` tool (shipped, PR #27). Other one-shots: YAGNI. |
| 6 | **`size` / `fs` not validated in the schema** | ⚪ doc-only | `size` accepts formats the provider later rejects; `fs` accepts any string that Hetzner later rejects. This cheatsheet documents the valid formats. |

### The silent-strip trap

The comment in `desired-state.ts:27-31` documents the choice: item schemas are
non-strict **for forward-compat** (a manifest written for a newer parser parses
on an older parser). The side effect is that **every typo still disappears
without a warning**. With Phase 1, `command`/`restart`/`depends_on` are now
real fields — they no longer vanish; only genuine typos (`commnd:`) and
unsupported fields are still stripped silently.

---

## Example manifest (valid today)

```yaml
networks:
  - name: bevox-net
    ip_range: 10.0.0.0/16

servers:
  - name: harness-prod-1
    type: cx32
    location: nbg1
    network: bevox-net
    image: ubuntu-24.04

volumes:
  - name: pg-data
    size: "40G"          # "40G" is the safe format
    fs: ext4
    server: harness-prod-1
    # mount_path is advisory/doc-only (not sent). With automount the volume is
    # mounted at /mnt/HC_Volume_<id>; the service bind below resolves that path.
  - name: redis-data
    size: "5G"
    fs: ext4
    server: harness-prod-1

services:
  - name: postgres
    image: postgres:16-alpine
    replicas: 1
    command: ["postgres", "-c", "max_connections=200"]   # argv → Cmd (gap #1)
    restart: always                                       # gap #4
    env:
      POSTGRES_USER: bevox
      POSTGRES_PASSWORD: "secret:harness-pg-password"
      POSTGRES_DB: bevox_harness
    ports: ["5432"]
    # "<volume-name>:<container_path>" → resolves to /mnt/HC_Volume_<id>:...
    volumes: ["pg-data:/var/lib/postgresql/data"]
  - name: redis
    image: redis:7-alpine
    replicas: 1
    command: ["redis-server", "--appendonly", "yes"]      # AOF without a custom image
    restart: always
    ports: ["6379"]
    volumes: ["redis-data:/data"]
  - name: bevox-harness
    image: ghcr.io/bevox/bevox-agent-harness:latest
    replicas: 1
    restart: on-failure
    depends_on: ["postgres", "redis"]                     # ordered after its deps (gap #2)
    env:
      LOG_LEVEL: info
      DATABASE_URL: "secret:harness-database-url"
      OPENAI_API_KEY: "secret:openai-api-key"
    ports: ["8080"]

backups:
  - target: pg-data
    schedule: "0 3 * * *"
    retention: "7d"
```

---

## How to validate before applying

- The parser runs in `apply_manifest` / `diff` / `promote_manifest`. An invalid
  manifest fails with `ReconcileError("precondition")` citing `path: message`
  and (for YAML errors) `line, column`.
- To check without applying: `diff { source: "observed" }` parses the manifest
  and reports the plan without mutating anything.
- **Remember the silent-strip:** supported fields (`command`, `restart`,
  `depends_on`, etc.) are applied; but a **typo** (`commnd:`) or an unsupported
  field inside an item still disappears without a warning. Check this
  cheatsheet to see what is actually supported.
