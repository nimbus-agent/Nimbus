import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { auditAllowlistSize } from "./check-status-drift/allowlist.ts";
import { auditLanAdmittedSet } from "./check-status-drift/lan-admitted.ts";
import { auditWriteRouteSurface } from "./check-status-drift/write-routes.ts";

const roots: string[] = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function repo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "status-drift-"));
  roots.push(root);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}

describe("auditAllowlistSize", () => {
  const RS = "packages/ui/src-tauri/src/gateway_bridge_tests.rs";
  const SEC = "docs/SECURITY-INVARIANTS.md";
  const SKILL = ".claude/commands/nimbus-tauri-allowlist.md";
  const asserted = "assert_eq!(ALLOWED_METHODS.len(), 5);";

  test("skips a tree without both sides, and reports a Rust file with no assertion", () => {
    expect(auditAllowlistSize(repo({}))).toEqual([]);
    expect(auditAllowlistSize(repo({ [RS]: "", [SEC]: "" }))).toEqual([
      "could not find the ALLOWED_METHODS.len() assertion",
    ]);
  });

  test("names each stale count and each missing statement", () => {
    const errors = auditAllowlistSize(
      repo({
        [RS]: asserted,
        [SEC]: "4, the current `allowlist_exact_size`",
        [SKILL]: "Currently 4 entries",
      }),
    );
    expect(errors).toHaveLength(3);
    expect(errors[0]).toContain("is 4");
    expect(errors[1]).toContain('"Currently N entries" says 4');
    expect(errors[2]).toContain("no `ALLOWED_METHODS.len() == N` statement found");
  });
});

describe("auditLanAdmittedSet", () => {
  const files = (lan: string, fed: string, sec: string, server = "") => ({
    "packages/gateway/src/ipc/lan-rpc.ts": lan,
    "packages/gateway/src/ipc/federation-rpc.ts": fed,
    "docs/SECURITY-INVARIANTS.md": sec,
    "packages/gateway/src/federation/federation-server.ts": server,
  });

  test("skips a tree without the sources, and fails a scan that finds no handler", () => {
    expect(auditLanAdmittedSet(repo({}))).toEqual([]);
    expect(auditLanAdmittedSet(repo(files("", "", "")))).toEqual([
      "resolved zero federation handlers — the scan is broken",
    ]);
  });

  const served = '  "federation.query": q,\n  "federation.invoke": i,';
  const direct = 'if (method === "federation.purge") {}';

  test("counts every served method not denied, and flags a stale claim or size", () => {
    const sec = "only federation.query and federation.expertise are admitted\nadmitted set **ten**";
    const errors = auditLanAdmittedSet(repo(files("", served, sec, direct)));
    expect(errors).toHaveLength(2);
    expect(errors[0]).toContain("3 (three) are: federation.invoke, federation.purge");
    expect(errors[1]).toContain('stated as "ten"');
  });

  test("admits nothing when the whole namespace is denied", () => {
    const sec = "only federation.query / federation.expertise are answerable";
    const errors = auditLanAdmittedSet(repo(files('"federation"', served, sec)));
    expect(errors).toEqual([expect.stringContaining("over LAN — 0 are: ")]);
  });
});

describe("auditWriteRouteSurface", () => {
  const ALLOW = "packages/gateway/src/ipc/http-write-routes/allowlist.ts";
  const docs = (text: string) => ({
    "docs/SECURITY-INVARIANTS.md": text,
    "docs/cli/gateway.md": `**Write endpoints**\n${text}\nAll read endpoints`,
    "docs/cli/ci-cd.md": "",
    ".claude/commands/nimbus-http-write-surface.md": text,
    ".claude/commands/nimbus-federation-identity.md": "",
  });
  const code = `const ROUTE_A = "POST /a";\nexport const WRITE_ROUTE_ALLOWLIST = Object.freeze([ROUTE_A]);`;

  test("skips a tree without the sources", () => {
    expect(auditWriteRouteSurface(repo({}))).toEqual([]);
  });

  test("fails a list it cannot find, resolve or fill", () => {
    const run = (source: string) => auditWriteRouteSurface(repo({ [ALLOW]: source, ...docs("") }));
    expect(run("")[0]).toContain("could not find WRITE_ROUTE_ALLOWLIST");
    expect(run("WRITE_ROUTE_ALLOWLIST = Object.freeze([ROUTE_B])")).toEqual([
      "ROUTE_B: could not resolve its route literal",
      "resolved zero write routes — the scan is broken",
    ]);
  });

  test("passes docs that agree, and names a stale count, length and missing route", () => {
    const good = "one entries\nPOST /a";
    expect(auditWriteRouteSurface(repo({ [ALLOW]: code, ...docs(good) }))).toEqual([]);
    const stale = "WRITE_ROUTE_ALLOWLIST has 2 routes; WRITE_ROUTE_ALLOWLIST.length === 2";
    const errors = auditWriteRouteSurface(repo({ [ALLOW]: code, ...docs(stale) }));
    expect(errors.filter((e) => e.includes("is stale"))).toHaveLength(3);
    expect(errors.filter((e) => e.includes("length === 2"))).toHaveLength(3);
    expect(errors.filter((e) => e.includes("missing from the enumeration"))).toHaveLength(3);
  });
});
