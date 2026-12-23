import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { createKubernetesSyncable } from "../../../src/connectors/kubernetes-sync.ts";
import {
  type ConnectorSyncFixture,
  createConnectorSyncFixture,
} from "../../helpers/connector-sync-harness.ts";

const ENSURE_MCP = { ensureKubernetesMcpRunning: async (): Promise<void> => {} };
const CURSOR_PREFIX = "nimbus-k8s1:";
const KUBECONFIG_PATH = "/var/secrets/kubeconfig.yaml";

function encodeCursor(payload: unknown): string {
  return CURSOR_PREFIX + Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

const ZERO_RV_CURSOR = encodeCursor({ resourceVersion: "0" });

async function withIsolatedFixture(
  fn: (fixture: ConnectorSyncFixture) => Promise<void>,
): Promise<void> {
  const isolated = createConnectorSyncFixture();
  isolated.fetchMock.install();
  isolated.spawnMock.install();
  try {
    await fn(isolated);
  } finally {
    isolated.cleanup();
  }
}

describe("kubernetes-sync — credential short-circuits", () => {
  test("no vault keys → noop, no spawn", async () => {
    await withIsolatedFixture(async (iso) => {
      const res = await createKubernetesSyncable(ENSURE_MCP).sync(
        iso.createSyncContext("kubernetes"),
        null,
      );
      expect(res.itemsUpserted).toBe(0);
      expect(iso.spawnMock.calls).toHaveLength(0);
      expect(res.cursor).toBeNull();
    });
  });

  test("empty kubeconfig → noop", async () => {
    await withIsolatedFixture(async (iso) => {
      await iso.vault.set("kubernetes.kubeconfig", "");
      await createKubernetesSyncable(ENSURE_MCP).sync(iso.createSyncContext("kubernetes"), null);
      expect(iso.spawnMock.calls).toHaveLength(0);
    });
  });

  test("whitespace kubeconfig → noop", async () => {
    await withIsolatedFixture(async (iso) => {
      await iso.vault.set("kubernetes.kubeconfig", "   ");
      await createKubernetesSyncable(ENSURE_MCP).sync(iso.createSyncContext("kubernetes"), null);
      expect(iso.spawnMock.calls).toHaveLength(0);
    });
  });

  test("noop preserves incoming cursor", async () => {
    await withIsolatedFixture(async (iso) => {
      const res = await createKubernetesSyncable(ENSURE_MCP).sync(
        iso.createSyncContext("kubernetes"),
        "preserved-cursor",
      );
      expect(res.cursor).toBe("preserved-cursor");
    });
  });
});

describe("kubernetes-sync — with shared fixture", () => {
  let fixture: ConnectorSyncFixture;

  beforeEach(async () => {
    fixture = createConnectorSyncFixture();
    fixture.fetchMock.install();
    fixture.spawnMock.install();
    await fixture.vault.set("kubernetes.kubeconfig", KUBECONFIG_PATH);
  });

  afterEach(() => {
    fixture.cleanup();
  });

  describe("spawn invocation", () => {
    test("argv without --context: get deployments -A -o json", async () => {
      fixture.spawnMock.respond("kubectl", { exitCode: 0, stdout: '{"items":[]}' });
      await createKubernetesSyncable(ENSURE_MCP).sync(
        fixture.createSyncContext("kubernetes"),
        null,
      );
      expect(fixture.spawnMock.calls[0]!.binary).toBe("kubectl");
      expect(fixture.spawnMock.calls[0]!.argv).toEqual(["get", "deployments", "-A", "-o", "json"]);
    });

    test("argv with --context when kubernetes.context is set", async () => {
      await fixture.vault.set("kubernetes.context", "prod-cluster");
      fixture.spawnMock.respond("kubectl", { exitCode: 0, stdout: '{"items":[]}' });
      await createKubernetesSyncable(ENSURE_MCP).sync(
        fixture.createSyncContext("kubernetes"),
        null,
      );
      expect(fixture.spawnMock.calls[0]!.argv).toEqual([
        "--context",
        "prod-cluster",
        "get",
        "deployments",
        "-A",
        "-o",
        "json",
      ]);
    });

    test("whitespace context is trimmed and used", async () => {
      await fixture.vault.set("kubernetes.context", "  prod-cluster  ");
      fixture.spawnMock.respond("kubectl", { exitCode: 0, stdout: '{"items":[]}' });
      await createKubernetesSyncable(ENSURE_MCP).sync(
        fixture.createSyncContext("kubernetes"),
        null,
      );
      expect(fixture.spawnMock.calls[0]!.argv).toEqual([
        "--context",
        "prod-cluster",
        "get",
        "deployments",
        "-A",
        "-o",
        "json",
      ]);
    });

    test("whitespace-only context → --context omitted", async () => {
      await fixture.vault.set("kubernetes.context", "   ");
      fixture.spawnMock.respond("kubectl", { exitCode: 0, stdout: '{"items":[]}' });
      await createKubernetesSyncable(ENSURE_MCP).sync(
        fixture.createSyncContext("kubernetes"),
        null,
      );
      expect(fixture.spawnMock.calls[0]!.argv).not.toContain("--context");
    });

    test("env contains KUBECONFIG = kubeconfig path", async () => {
      fixture.spawnMock.respond("kubectl", { exitCode: 0, stdout: '{"items":[]}' });
      await createKubernetesSyncable(ENSURE_MCP).sync(
        fixture.createSyncContext("kubernetes"),
        null,
      );
      expect(fixture.spawnMock.calls[0]!.env["KUBECONFIG"]).toBe(KUBECONFIG_PATH);
    });

    test("kubeconfig is trimmed before being passed to env", async () => {
      await fixture.vault.set("kubernetes.kubeconfig", `  ${KUBECONFIG_PATH}  `);
      fixture.spawnMock.respond("kubectl", { exitCode: 0, stdout: '{"items":[]}' });
      await createKubernetesSyncable(ENSURE_MCP).sync(
        fixture.createSyncContext("kubernetes"),
        null,
      );
      expect(fixture.spawnMock.calls[0]!.env["KUBECONFIG"]).toBe(KUBECONFIG_PATH);
    });

    const failure = (): Promise<string> =>
      createKubernetesSyncable(ENSURE_MCP)
        .sync(fixture.createSyncContext("kubernetes"), null)
        .then(
          () => "no failure",
          (e: unknown) => String(e),
        );

    test("a failing kubectl fails the sync, without repeating its words, and removes nothing", async () => {
      const stdout = JSON.stringify({ items: [{ metadata: { namespace: "a", name: "b" } }] });
      let first = true;
      const once = () => first;
      fixture.spawnMock.respond("kubectl", { exitCode: 0, stdout }, { argvMatch: once });
      fixture.spawnMock.respond("kubectl", { exitCode: 1, stderr: "user jane at 10.0.0.1" });
      expect(await failure()).toBe("no failure");
      first = false;
      const text = await failure();
      expect(text).toContain("kubectl get deployments exited 1");
      expect(text).not.toContain("jane");
      expect(fixture.db.query("SELECT COUNT(*) AS n FROM item").get()).toEqual({ n: 1 });
    });

    test("an answer that is not a list of deployments fails the sync", async () => {
      let current = "";
      for (const stdout of ["not-json", "[1,2,3]", '{"items":"x"}', '{"metadata":{}}']) {
        current = stdout;
        const argvMatch = () => current === stdout;
        fixture.spawnMock.respond("kubectl", { exitCode: 0, stdout }, { argvMatch });
        expect(await failure()).toContain("something other than a list");
      }
    });
  });

  describe("indexing", () => {
    test("upserts deployment with external_id `deploy:<ns>/<name>` and title `<ns>/<name>`", async () => {
      fixture.spawnMock.respond("kubectl", {
        exitCode: 0,
        stdout: JSON.stringify({
          metadata: { resourceVersion: "12345" },
          items: [
            {
              metadata: { namespace: "default", name: "frontend" },
            },
          ],
        }),
      });
      const res = await createKubernetesSyncable(ENSURE_MCP).sync(
        fixture.createSyncContext("kubernetes"),
        null,
      );
      expect(res.itemsUpserted).toBe(1);
      const row = fixture.db
        .query<
          { external_id: string; title: string; body_preview: string | null; metadata: string },
          []
        >(
          "SELECT external_id, title, body_preview, metadata FROM item WHERE service = 'kubernetes'",
        )
        .get();
      expect(row?.external_id).toBe("deploy:default/frontend");
      expect(row?.title).toBe("default/frontend");
      expect(row?.body_preview).toBe("deployment");
      const meta = JSON.parse(row?.metadata ?? "{}") as Record<string, unknown>;
      expect(meta.namespace).toBe("default");
      expect(meta.name).toBe("frontend");
      expect(meta.kind).toBe("Deployment");
      expect(res.cursor).toBe(encodeCursor({ resourceVersion: "12345" }));
    });

    test("missing list metadata → cursor falls back to zero-rv", async () => {
      fixture.spawnMock.respond("kubectl", {
        exitCode: 0,
        stdout: JSON.stringify({
          items: [{ metadata: { namespace: "default", name: "f" } }],
        }),
      });
      const res = await createKubernetesSyncable(ENSURE_MCP).sync(
        fixture.createSyncContext("kubernetes"),
        null,
      );
      expect(res.itemsUpserted).toBe(1);
      expect(res.cursor).toBe(ZERO_RV_CURSOR);
    });

    test("list metadata is not a record → cursor falls back to zero-rv", async () => {
      fixture.spawnMock.respond("kubectl", {
        exitCode: 0,
        stdout: JSON.stringify({
          metadata: "not-a-record",
          items: [],
        }),
      });
      const res = await createKubernetesSyncable(ENSURE_MCP).sync(
        fixture.createSyncContext("kubernetes"),
        null,
      );
      expect(res.cursor).toBe(ZERO_RV_CURSOR);
    });

    test("deployment missing namespace → skipped", async () => {
      fixture.spawnMock.respond("kubectl", {
        exitCode: 0,
        stdout: JSON.stringify({
          items: [
            { metadata: { name: "no-ns" } },
            { metadata: { namespace: "kube-system", name: "ok" } },
          ],
        }),
      });
      const res = await createKubernetesSyncable(ENSURE_MCP).sync(
        fixture.createSyncContext("kubernetes"),
        null,
      );
      expect(res.itemsUpserted).toBe(1);
      const row = fixture.db
        .query<{ external_id: string }, []>(
          "SELECT external_id FROM item WHERE service = 'kubernetes'",
        )
        .get();
      expect(row?.external_id).toBe("deploy:kube-system/ok");
    });

    test("deployment missing name → skipped", async () => {
      fixture.spawnMock.respond("kubectl", {
        exitCode: 0,
        stdout: JSON.stringify({
          items: [
            { metadata: { namespace: "default" } },
            { metadata: { namespace: "default", name: "ok" } },
          ],
        }),
      });
      const res = await createKubernetesSyncable(ENSURE_MCP).sync(
        fixture.createSyncContext("kubernetes"),
        null,
      );
      expect(res.itemsUpserted).toBe(1);
    });

    test("deployment missing metadata → skipped", async () => {
      fixture.spawnMock.respond("kubectl", {
        exitCode: 0,
        stdout: JSON.stringify({
          items: [{ spec: { replicas: 3 } }, { metadata: { namespace: "default", name: "ok" } }],
        }),
      });
      const res = await createKubernetesSyncable(ENSURE_MCP).sync(
        fixture.createSyncContext("kubernetes"),
        null,
      );
      expect(res.itemsUpserted).toBe(1);
    });

    test("non-record items (string/number/null) → skipped", async () => {
      fixture.spawnMock.respond("kubectl", {
        exitCode: 0,
        stdout: JSON.stringify({
          items: ["string", 42, null, { metadata: { namespace: "default", name: "ok" } }],
        }),
      });
      const res = await createKubernetesSyncable(ENSURE_MCP).sync(
        fixture.createSyncContext("kubernetes"),
        null,
      );
      expect(res.itemsUpserted).toBe(1);
    });
  });

  describe("workload checks and pruning", () => {
    let run = 0;
    const sync = async (items: unknown[]) => {
      run += 1;
      const mine = run;
      const stdout = JSON.stringify({ items });
      const argvMatch = () => run === mine; // the mock answers with the first match, so each run has its own
      fixture.spawnMock.respond("kubectl", { exitCode: 0, stdout }, { argvMatch });
      return createKubernetesSyncable(ENSURE_MCP).sync(
        fixture.createSyncContext("kubernetes"),
        null,
      );
    };
    const deployment = (name: string, spec?: unknown, labels?: unknown) => ({
      metadata: { namespace: "shop", name, creationTimestamp: "2026-01-02T03:04:05Z" },
      ...(spec === undefined ? {} : { spec: { template: { metadata: { labels }, spec } } }),
    });
    const row = (name: string): Record<string, unknown> => {
      const r = fixture.db
        .query("SELECT metadata, modified_at FROM item WHERE external_id = ?")
        .get(`deploy:shop/${name}`) as { metadata: string; modified_at: number };
      return { ...(JSON.parse(r.metadata) as Record<string, unknown>), at: r.modified_at };
    };

    test("each check, from containers, init containers and the pod", async () => {
      await fixture.vault.set("kubernetes.context", "prod-eks");
      const c = (securityContext: unknown) => ({ name: "c", securityContext });
      const cases: ReadonlyArray<readonly [string, unknown, readonly string[]]> = [
        ["clean", { containers: [c({ runAsUser: 1000 })] }, []],
        ["priv", { initContainers: [c({ privileged: true })] }, ["privileged-container"]],
        ["net", { hostNetwork: true, hostPID: true }, ["host-network", "host-pid"]],
        ["path", { volumes: [{ hostPath: { path: "/" } }] }, ["host-path-volume"]],
        ["root", { containers: [c({ runAsUser: 0 })] }, ["runs-as-root"]],
        ["podroot", { securityContext: { runAsUser: 0 }, containers: [c({})] }, ["runs-as-root"]],
        [
          "overridden",
          { securityContext: { runAsUser: 0 }, containers: [c({ runAsUser: 5 })] },
          [],
        ],
        ...["SYS_ADMIN", "CAP_SYS_ADMIN", "ALL"].map(
          (cap, i) =>
            [
              `cap${String(i)}`,
              { containers: [c({ capabilities: { add: ["NET_RAW", cap] } })] },
              ["sys-admin-capability"],
            ] as const,
        ),
        ["odd", { containers: "x", volumes: [null], securityContext: 3 }, []],
      ];
      await sync(cases.map(([name, spec]) => deployment(name, spec)));
      for (const [name, , checks] of cases) expect(row(name)["checks"]).toEqual(checks);
      expect(row("clean")["context"]).toBe("prod-eks");
      expect(row("clean")["at"]).toBe(Date.parse("2026-01-02T03:04:05Z"));
    });

    test("a workload with no pod spec has no checks key, and nothing but the label is stored", async () => {
      const spec = {
        containers: [
          {
            name: "c",
            image: "img-x",
            args: ["--pw=arg-x"],
            env: [{ name: "PW", value: "env-x" }],
          },
        ],
      };
      await sync([
        deployment("bare"),
        deployment("full", spec, { app: "old", "app.kubernetes.io/name": "pay" }),
        deployment("empty", spec, { app: "shop", "app.kubernetes.io/name": "" }),
      ]);
      expect("checks" in row("bare")).toBe(false);
      expect(row("bare")["service_label"]).toBeNull();
      expect(row("full")["service_label"]).toBe("pay");
      expect(row("empty")["service_label"]).toBe("shop");
      expect(JSON.stringify(row("full"))).not.toMatch(/img-x|arg-x|env-x/);
    });

    test("a deleted deployment is removed, but only after a listing read in full", async () => {
      await sync([deployment("a"), deployment("b")]);
      expect((await sync([deployment("a"), { metadata: { name: "no-ns" } }])).itemsDeleted).toBe(0);
      expect((await sync([deployment("a")])).itemsDeleted).toBe(1);
      expect((await sync([])).itemsDeleted).toBe(1);
    });
  });

  describe("full-cycle", () => {
    test("3 deployments → 3 rows, bytesTransferred = stdout length, emits no notifications", async () => {
      const stdout = JSON.stringify({
        metadata: { resourceVersion: "999" },
        items: [
          { metadata: { namespace: "default", name: "a" } },
          { metadata: { namespace: "default", name: "b" } },
          { metadata: { namespace: "kube-system", name: "c" } },
        ],
      });
      fixture.spawnMock.respond("kubectl", { exitCode: 0, stdout });
      const res = await createKubernetesSyncable(ENSURE_MCP).sync(
        fixture.createSyncContext("kubernetes"),
        null,
      );
      expect(res.itemsUpserted).toBe(3);
      expect(res.bytesTransferred).toBe(stdout.length);
      expect(res.cursor).toBe(encodeCursor({ resourceVersion: "999" }));
      expect(fixture.notifications.emitted).toHaveLength(0);
      const rows = fixture.db
        .query<{ external_id: string }, []>(
          "SELECT external_id FROM item WHERE service = 'kubernetes' ORDER BY external_id",
        )
        .all();
      expect(rows.map((r) => r.external_id)).toEqual([
        "deploy:default/a",
        "deploy:default/b",
        "deploy:kube-system/c",
      ]);
    });
  });
});
