/**
 * core/src/agent/renamed-server.test.ts
 *
 * Issue #6 — a declared server renamed by hand must never become a second,
 * paid server. Spec: docs/specs/2026-12-30-renamed-server.md.
 *
 * Drives the REAL desired-state seam, composite router, observed adapter,
 * tool catalog and approval gate over an in-memory cloud whose servers carry
 * a numeric id, so a rename keeps the id and changes only the name — exactly
 * what the Hetzner console does.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import type pg from "pg";

import { ALL_TOOLS, __mintVerifiedCredentialForTest } from "./capability.js";
import { createApprovalGate, type Clock } from "./approval-gate.js";
import { createToolCatalog, type ToolCatalog } from "./tools.js";
import type { WriteEnvelope } from "./envelope.js";
import { reconcile, runDriftSweep } from "../reconciler/reconcile.js";
import { compositeProvider } from "../reconciler/composite-provider.js";
import { observedAdapter } from "../reconciler/observed-adapter.js";
import type { DesiredState } from "../domain/desired-state.js";
import type { PlanItem } from "../domain/entities.js";
import type { ApplyResult, PlanAction, Provider } from "../providers/provider.js";
import {
  createDesiredStateSeam,
  type DesiredStateSeam,
} from "../store/desired-state-seam.js";
import { getTestPool, resetSchema, closeTestPool } from "../../test/fakes/pg-harness.js";
import { runMigrations } from "../store/db.js";

let pool: pg.Pool;
beforeAll(() => {
  pool = getTestPool();
});
afterAll(async () => {
  await closeTestPool();
});
beforeEach(async () => {
  await resetSchema(pool);
  await runMigrations(pool);
});

const clock: Clock = { now: () => new Date("2026-12-30T00:00:00.000Z") };

/** In-memory cloud: servers keep their id across a rename, as on Hetzner. */
function makeCloud(servers: { id: number; name: string }[]) {
  const others = new Set<string>();
  let nextId = 1000;
  const created: string[] = [];
  const provider: Provider = {
    name: "cloud",
    async observe(scope) {
      if (scope !== "server") return { scope, entities: [] };
      return {
        scope,
        entities: servers.map((s) => ({
          key: `server:${s.name}`,
          payload: {
            name: s.name,
            type: "cx22",
            location: "nbg1",
            image: "ubuntu-24.04",
            ssh_keys: [],
            labels: {},
            network: "priv",
            hcloud_id: s.id,
          },
        })),
      };
    },
    async apply(action: PlanAction): Promise<ApplyResult> {
      const [kind, name] = action.entity.split(":") as [string, string];
      const exists =
        kind === "server"
          ? servers.some((s) => s.name === name)
          : others.has(action.entity);
      if (exists) return { entity: action.entity, op: action.op, changed: false };
      if (kind === "server") {
        servers.push({ id: ++nextId, name });
        created.push(name);
      } else {
        others.add(action.entity);
      }
      return { entity: action.entity, op: action.op, changed: true };
    },
    async verify() {
      return true;
    },
  };
  return {
    created,
    router: compositeProvider({
      network: provider,
      server: [provider],
      volume: provider,
      service: provider,
    }),
    rename(from: string, to: string) {
      servers.find((s) => s.name === from)!.name = to;
    },
    remove(name: string) {
      servers.splice(servers.findIndex((s) => s.name === name), 1);
    },
  };
}
type Cloud = ReturnType<typeof makeCloud>;

function makeCatalog(cloud: Cloud, seam: DesiredStateSeam): ToolCatalog {
  return createToolCatalog({
    pool,
    provider: cloud.router,
    observedAdapter,
    loadDesired: seam.loadDesired,
    writeDesired: seam.writeDesired,
    makeGate: (isSensitive) => createApprovalGate({ pool, clock, isSensitive }),
  });
}

/** The periodic reconcile / drift sweep, wired as server.ts wires them. */
function periodic(cloud: Cloud, seam: DesiredStateSeam) {
  const deps = {
    pool,
    provider: cloud.router,
    gate: createApprovalGate({ pool, clock }),
    observedAdapter,
    loadDesired: seam.loadDesired,
  };
  const actor = "agent:reconciler";
  return {
    cycle: (scope: string) => reconcile(deps)({ scope, actor }),
    sweep: (scope: string) => runDriftSweep(deps)({ scope, actor }),
  };
}

const credential = __mintVerifiedCredentialForTest(
  "agent:vox",
  ALL_TOOLS as unknown as string[],
);

const manifestWith = (...names: string[]): DesiredState => ({
  networks: [{ name: "priv", ip_range: "10.0.0.0/16", subnets: [] }],
  servers: names.map((name) => ({
    name,
    type: "cx22",
    location: "nbg1",
    image: "ubuntu-24.04",
    network: "priv",
  })),
  volumes: [],
  services: [],
});

const applyManifest = async (
  cat: ToolCatalog,
  manifest: DesiredState,
): Promise<WriteEnvelope> =>
  (await cat.executeTool(
    "apply_manifest",
    { manifest },
    { credential, scope: "manifest" },
  )) as WriteEnvelope;

const diff = async (cat: ToolCatalog): Promise<PlanItem[]> =>
  (
    (await cat.executeTool("diff", {}, { credential, scope: "server" })) as {
      data: PlanItem[];
    }
  ).data;

describe("issue #6 — a server renamed by hand is recognised by its hcloud_id", () => {
  it("web-1 (id 42) observed as web-1-old (id 42): no create, one rename drift", async () => {
    const cloud = makeCloud([{ id: 42, name: "web-1" }]);
    const seam = createDesiredStateSeam();
    const cat = makeCatalog(cloud, seam);
    expect((await applyManifest(cat, manifestWith("web-1"))).status).toBe("applied");

    cloud.rename("web-1", "web-1-old");
    const env = await applyManifest(cat, manifestWith("web-1"));

    expect(cloud.created).toEqual([]);
    expect(env.status).toBe("applied");
    expect((await diff(cat)).filter((i) => i.entity.startsWith("server:"))).toEqual([
      expect.objectContaining({
        op: "drift",
        entity: "server:web-1",
        change: "server:web-1 renamed (from web-1, to web-1-old)",
      }),
    ]);
  });

  it("keeps recognising the rename on later cycles, after a sweep and after a second rename", async () => {
    const cloud = makeCloud([{ id: 42, name: "web-1" }]);
    const seam = createDesiredStateSeam();
    const cat = makeCatalog(cloud, seam);
    const { cycle, sweep } = periodic(cloud, seam);
    await applyManifest(cat, manifestWith("web-1"));

    cloud.rename("web-1", "web-1-old");
    const swept = await sweep("server");
    expect(swept.observedDrift).toEqual([{ entity: "server:web-1", kind: "renamed" }]);
    await cycle("server");
    cloud.rename("web-1-old", "web-1-older");
    await cycle("server");
    await cycle("server");
    await applyManifest(cat, manifestWith("web-1"));

    expect(cloud.created).toEqual([]);
  });

  it("the periodic service cycle, which never observes servers, does not create the old name", async () => {
    const cloud = makeCloud([{ id: 42, name: "web-1" }]);
    const seam = createDesiredStateSeam();
    await applyManifest(makeCatalog(cloud, seam), manifestWith("web-1"));

    cloud.rename("web-1", "web-1-old");
    await periodic(cloud, seam).cycle("service");

    expect(cloud.created).toEqual([]);
  });

  it("provision_server for the renamed server is an error, not a false applied", async () => {
    const cloud = makeCloud([{ id: 42, name: "web-1" }]);
    const seam = createDesiredStateSeam();
    const cat = makeCatalog(cloud, seam);
    await applyManifest(cat, manifestWith("web-1"));
    cloud.rename("web-1", "web-1-old");

    const env = (await cat.executeTool(
      "provision_server",
      { name: "web-1", type: "cx22", location: "nbg1", network: "priv" },
      { credential, scope: "server" },
    )) as WriteEnvelope;

    expect(env.status).toBe("error");
    expect(env.error?.code).toBe("conflict");
    expect(env.error?.message).toMatch(/renamed/);
    expect(cloud.created).toEqual([]);
  });

  it("declaring the new name accepts the rename; the old name can then be created again", async () => {
    const cloud = makeCloud([{ id: 42, name: "web-1" }]);
    const seam = createDesiredStateSeam();
    const cat = makeCatalog(cloud, seam);
    await applyManifest(cat, manifestWith("web-1"));
    cloud.rename("web-1", "web-1-old");

    await applyManifest(cat, manifestWith("web-1-old"));
    expect(cloud.created).toEqual([]);
    await applyManifest(cat, manifestWith("web-1", "web-1-old"));
    expect(cloud.created).toEqual(["web-1"]);
  });

  it("a name taken over by another machine is no longer tied to the renamed one", async () => {
    const cloud = makeCloud([
      { id: 42, name: "web-1" },
      { id: 43, name: "spare" },
    ]);
    const seam = createDesiredStateSeam();
    const cat = makeCatalog(cloud, seam);
    await applyManifest(cat, manifestWith("web-1"));
    cloud.rename("web-1", "web-1-old");
    cloud.rename("spare", "web-1");
    await applyManifest(cat, manifestWith("web-1"));
    cloud.remove("web-1");
    await applyManifest(cat, manifestWith("web-1"));

    // Id 43 (the last machine recorded as web-1) is gone: not a rename.
    // The undeclared web-1-old is still there, so the create waits.
    expect((await diff(cat)).filter((i) => i.entity === "server:web-1")).toEqual([
      expect.objectContaining({ op: "create" }),
    ]);
  });
});

describe("issue #6 — safety net: server create next to an undeclared server", () => {
  it("waits for approval under the default policy, then applies once approved", async () => {
    const cloud = makeCloud([{ id: 7, name: "unrelated" }]);
    const seam = createDesiredStateSeam();
    const cat = makeCatalog(cloud, seam);

    const env = await applyManifest(cat, manifestWith("web-9"));
    expect(env.status).toBe("pending_approval");
    expect(cloud.created).toEqual([]);

    await createApprovalGate({ pool, clock }).resolveApproval(
      env.approval_id!,
      "approved",
      "human:op",
    );
    expect((await applyManifest(cat, manifestWith("web-9"))).status).toBe("applied");
    expect(cloud.created).toEqual(["web-9"]);
  });

  it.each(["server", "service"])(
    "the periodic %s cycle leaves it waiting too",
    async (scope) => {
      const cloud = makeCloud([{ id: 7, name: "unrelated" }]);
      const seam = createDesiredStateSeam();
      const env = await applyManifest(makeCatalog(cloud, seam), manifestWith("web-9"));
      expect(env.status).toBe("pending_approval");

      await periodic(cloud, seam).cycle(scope);

      expect(cloud.created).toEqual([]);
    },
  );

  it("a new server with no undeclared servers is applied directly, as before", async () => {
    const cloud = makeCloud([{ id: 42, name: "web-1" }]);
    const seam = createDesiredStateSeam();
    const env = await applyManifest(
      makeCatalog(cloud, seam),
      manifestWith("web-1", "web-2"),
    );
    expect(env.status).toBe("applied");
    expect(cloud.created).toEqual(["web-2"]);
  });
});
