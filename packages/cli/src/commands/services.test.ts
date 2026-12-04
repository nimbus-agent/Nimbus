import { describe, expect, test } from "bun:test";

import { CliExit } from "../lib/cli-exit.ts";
import { parseServicesArgs, runServicesCommand, runServicesWith } from "./services.ts";

function sink() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, sink: { out: (s: string) => out.push(s), err: (s: string) => err.push(s) } };
}

const PAY = {
  id: "pay",
  declared: true,
  sources: ["nimbus.toml", "catalog-info"],
  repos: ["github:acme/pay"],
  owners: [
    { value: "group:default/payments-team", source: "catalog-info" },
    { value: "group:default/sre", source: "catalog-info" },
  ],
  system: { value: "billing", source: "catalog-info" },
  lifecycle: null,
  codeowners: "found",
  notes: ["a note"],
};
const WEB = {
  id: "web",
  declared: true,
  sources: ["nimbus.toml"],
  repos: ["github:acme/web", "github:acme/web2"],
  owners: [],
  system: null,
  lifecycle: null,
  codeowners: "not fetched",
  notes: [],
};
const OPS = { ...WEB, id: "ops", repos: [], codeowners: "none" };

function ipc(result: unknown, calls: { method: string; params: unknown }[] = []) {
  return {
    call: async (method: string, params?: unknown) => {
      calls.push({ method, params });
      return result;
    },
  };
}

describe("parseServicesArgs", () => {
  test("list flags", () => {
    expect(
      parseServicesArgs([
        "list",
        "--owned-by",
        "payments-team",
        "--declared",
        "--source",
        "catalog-info",
        "--limit",
        "5",
        "--json",
      ]),
    ).toEqual({
      kind: "list",
      ownedBy: "payments-team",
      declared: true,
      source: "catalog-info",
      limit: 5,
      json: true,
    });
    expect(parseServicesArgs(["list"])).toEqual({ kind: "list", declared: false, json: false });
  });

  test("bad input is undefined", () => {
    for (const argv of [
      [],
      ["nope"],
      ["list", "--source", "cortex"],
      ["list", "--limit", "0"],
      ["list", "--owned-by"],
      ["list", "--wat"],
      ["show"],
      ["show", "a", "b"],
      ["show", "--json"],
    ]) {
      expect(parseServicesArgs(argv)).toBeUndefined();
    }
  });

  test("show", () => {
    expect(parseServicesArgs(["show", "pay", "--json"])).toEqual({
      kind: "show",
      id: "pay",
      json: true,
    });
  });
});

describe("runServicesWith", () => {
  test("list renders a table with the first owner, its source, and the counts", async () => {
    const s = sink();
    const calls: { method: string; params: unknown }[] = [];
    const code = await runServicesWith(
      ipc({ services: [PAY, WEB, OPS], matched: 5, notFetched: 1 }, calls),
      { kind: "list", declared: true, source: "catalog-info", json: false },
      s.sink,
    );
    expect(code).toBe(0);
    expect(calls).toEqual([
      { method: "services.list", params: { declared: true, source: "catalog-info" } },
    ]);
    const text = s.out.join("");
    expect(text).toContain("SERVICE\tOWNER (SOURCE)\tREPOS\tSOURCES\n");
    expect(text).toContain(
      "pay\tgroup:default/payments-team (catalog-info) +1\t1\tnimbus.toml, catalog-info\n",
    );
    expect(text).toContain("web\t— (CODEOWNERS not fetched)\t2\tnimbus.toml\n");
    expect(text).toContain("ops\t— (none)\t0\tnimbus.toml\n");
    expect(text).toContain("showing 3 of 5; use --limit for more\n");
    expect(text).toContain(
      "1 declared service's repo files are not fetched yet (they are fetched on the next GitHub or GitLab sync)\n",
    );
  });

  test("an empty list says so", async () => {
    const s = sink();
    await runServicesWith(
      ipc({ services: [], matched: 0, notFetched: 0 }),
      { kind: "list", declared: false, json: false },
      s.sink,
    );
    expect(s.out.join("")).toBe(
      "No services match. Services come from [ci.service.<id>] / [metrics.dora.<id>] in nimbus.toml and catalog-info.yaml in their repos.\n",
    );
  });

  test("--json passes the result through", async () => {
    const s = sink();
    const r = { services: [PAY], matched: 1, notFetched: 0 };
    await runServicesWith(ipc(r), { kind: "list", declared: false, json: true }, s.sink);
    expect(JSON.parse(s.out.join(""))).toEqual(r);
  });

  test("show prints every field with its source", async () => {
    const s = sink();
    expect(
      await runServicesWith(
        ipc({ service: PAY }),
        { kind: "show", id: "pay", json: false },
        s.sink,
      ),
    ).toBe(0);
    expect(s.out.join("")).toBe(
      [
        "service: pay (declared)",
        "sources: nimbus.toml, catalog-info",
        "owner: group:default/payments-team (catalog-info)",
        "owner: group:default/sre (catalog-info)",
        "system: billing (catalog-info)",
        "repo: github:acme/pay",
        "codeowners: found",
        "note: a note",
        "",
      ].join("\n"),
    );
  });

  test("show of an unowned catalog-only service", async () => {
    const s = sink();
    await runServicesWith(
      ipc({ service: { ...OPS, declared: false, sources: ["catalog-info"] } }),
      { kind: "show", id: "ops", json: false },
      s.sink,
    );
    expect(s.out.join("")).toContain(
      "service: ops (catalog-info only)\nsources: catalog-info\nowner: none\n",
    );
  });

  test("show of a service whose repos are not fetched says so on the owner line", async () => {
    const s = sink();
    await runServicesWith(ipc({ service: WEB }), { kind: "show", id: "web", json: false }, s.sink);
    expect(s.out.join("")).toContain("owner: none (CODEOWNERS not fetched)\n");
  });

  test("list states for a failed fetch and an unsupported provider", async () => {
    const s = sink();
    await runServicesWith(
      ipc({
        services: [
          { ...OPS, id: "f", codeowners: "fetch failed" },
          { ...OPS, id: "u", codeowners: "unsupported provider" },
        ],
        matched: 2,
        notFetched: 0,
      }),
      { kind: "list", declared: false, json: false },
      s.sink,
    );
    const text = s.out.join("");
    expect(text).toContain("f\t— (repo files could not be fetched)\t");
    expect(text).toContain("u\t— (CODEOWNERS is read only from GitHub and GitLab)\t");
  });

  test("show --json and an unknown id", async () => {
    const s = sink();
    await runServicesWith(ipc({ service: PAY }), { kind: "show", id: "pay", json: true }, s.sink);
    expect(JSON.parse(s.out.join(""))).toEqual({ service: PAY });
    const u = sink();
    expect(
      await runServicesWith(ipc({ service: null }), { kind: "show", id: "x", json: false }, u.sink),
    ).toBe(1);
    expect(u.err.join("")).toBe('nimbus services show: no service "x"\n');
  });

  test("an IPC error exits 1 with the message", async () => {
    const s = sink();
    const failing = {
      call: async () => {
        throw new Error("boom");
      },
    };
    expect(
      await runServicesWith(failing, { kind: "list", declared: false, json: false }, s.sink),
    ).toBe(1);
    expect(s.err.join("")).toBe("nimbus services: boom\n");
  });
});

test("runServicesCommand prints usage and exits 1 on bad input", async () => {
  await expect(runServicesCommand(["nope"])).rejects.toBeInstanceOf(CliExit);
});

describe("Backstage (Phase 8 S1c)", () => {
  test("--source backstage parses", () => {
    expect(parseServicesArgs(["list", "--source", "backstage"])).toEqual({
      kind: "list",
      declared: false,
      source: "backstage",
      json: false,
    });
  });

  test("show prints the catalog_ref", async () => {
    const s = sink();
    await runServicesWith(
      ipc({ service: { ...PAY, catalogRef: "component:default/pay-v2" } }),
      { kind: "show", id: "pay", json: false },
      s.sink,
    );
    expect(s.out.join("")).toContain("catalog_ref: component:default/pay-v2\n");
  });
});

test("--limit above 1000 is refused before any IPC", () => {
  expect(parseServicesArgs(["list", "--limit", "1001"])).toBeUndefined();
  expect(parseServicesArgs(["list", "--limit", "1000"])).toMatchObject({ limit: 1000 });
});
