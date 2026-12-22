// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are source text for the scanner to parse.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  auditConnectorHosts,
  type ConnectorHostGaps,
  type ConnectorSignals,
  type HandRead,
} from "./check-connector-hosts.ts";

describe("auditConnectorHosts", () => {
  const dirs: string[] = [];

  function fixture(files: Record<string, string>): string {
    const root = mkdtempSync(join(tmpdir(), "connector-hosts-"));
    dirs.push(root);
    for (const [rel, text] of Object.entries(files)) {
      const p = join(root, rel);
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, text);
    }
    return root;
  }

  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  function gaps(over: Partial<ConnectorHostGaps> = {}): ConnectorHostGaps {
    return {
      manifestsWithoutConnector: {},
      connectorsWithoutManifest: {},
      literalGaps: [],
      knownUnreachable: [],
      handRead: {},
      ...over,
    };
  }

  function covering(over: Partial<ConnectorSignals> = {}): HandRead {
    return {
      reaches: "foo.com",
      decision: "declared",
      covers: { env: [], cli: [], dynamicUrls: [], ...over },
    };
  }

  function run(
    root: string,
    manifests: Record<string, readonly string[]>,
    g: ConnectorHostGaps = gaps(),
  ) {
    return auditConnectorHosts({ packageRoot: root, repoRoot: root, manifests, gaps: g });
  }

  test("clean when every literal host is declared, and counts what it scanned", () => {
    const root = fixture({ "connectors/foo/src/tools.ts": 'fetch("https://api.foo.com/v1");' });
    const r = run(root, { foo: ["api.foo.com"] });
    expect(r.problems).toEqual([]);
    expect(r.connectorsScanned).toBe(1);
    expect(r.filesScanned).toBe(1);
  });

  test("an empty package is a failure, never a clean pass", () => {
    const root = fixture({ "package.json": "{}" });
    expect(run(root, {}).problems.join("\n")).toContain("no connectors");
  });

  test("a missing connectors directory is a failure", () => {
    const root = fixture({ "package.json": "{}" });
    expect(run(join(root, "nope"), {}).problems.join("\n")).toContain("no connectors");
  });

  test("an undeclared host fails and names the connector", () => {
    const root = fixture({ "connectors/foo/src/tools.ts": 'fetch("https://api.foo.com/v1");' });
    expect(run(root, { foo: [] }).problems.join("\n")).toContain("foo: api.foo.com");
  });

  test("a test file does not count", () => {
    const root = fixture({ "connectors/foo/src/tools.test.ts": 'fetch("https://api.foo.com");' });
    expect(run(root, { foo: [] }).problems).toEqual([]);
  });

  test("a shared file the connector imports is scanned, transitively", () => {
    const root = fixture({
      "connectors/foo/src/tools.ts": 'import "../../../shared/a.ts";',
      "shared/a.ts": 'import "./b.ts";',
      "shared/b.ts": 'fetch("https://api.shared.com");',
    });
    expect(run(root, { foo: [] }).problems.join("\n")).toContain("foo: api.shared.com");
  });

  test("a shared file the connector does NOT import does not count against it", () => {
    const root = fixture({
      "connectors/foo/src/tools.ts": "export const a = 1;",
      "shared/b.ts": 'fetch("https://api.shared.com");',
    });
    expect(run(root, { foo: [] }).problems).toEqual([]);
  });

  test("a manifest key matches its directory across - and _ and spelling", () => {
    const root = fixture({
      "connectors/google-drive/src/a.ts": 'fetch("https://drive.foo.com");',
      "connectors/monte-carlo/src/a.ts": 'fetch("https://mc.foo.com");',
    });
    const r = run(root, { google_drive: ["drive.foo.com"], montecarlo: ["mc.foo.com"] });
    expect(r.problems).toEqual([]);
  });

  test("a manifest with no directory fails unless recorded", () => {
    const root = fixture({ "connectors/foo/src/a.ts": "" });
    expect(run(root, { foo: [], ghost: [] }).problems.join("\n")).toContain("ghost");
    expect(
      run(
        root,
        { foo: [], ghost: [] },
        gaps({ manifestsWithoutConnector: { ghost: "built elsewhere" } }),
      ).problems,
    ).toEqual([]);
  });

  test("a directory with no manifest fails unless recorded, and is still scanned", () => {
    const root = fixture({ "connectors/orphan/src/a.ts": 'fetch("https://api.orphan.com");' });
    expect(run(root, {}).problems.join("\n")).toContain("orphan");
    const recorded = gaps({
      connectorsWithoutManifest: { orphan: { reason: "spawn only", network: [] } },
    });
    expect(run(root, {}, recorded).problems.join("\n")).toContain("orphan: api.orphan.com");
    const declared = gaps({
      connectorsWithoutManifest: { orphan: { reason: "spawn only", network: ["api.orphan.com"] } },
    });
    expect(run(root, {}, declared).problems).toEqual([]);
  });

  test("a recorded gap excuses its host", () => {
    const root = fixture({ "connectors/foo/src/a.ts": 'const d = "see https://docs.foo.com";' });
    const g = gaps({
      literalGaps: [
        { connector: "foo", host: "docs.foo.com", kind: "not called", reason: "a link" },
      ],
    });
    expect(run(root, { foo: [] }, g).problems).toEqual([]);
  });

  test("a gap nothing needs any more fails, so the file cannot rot", () => {
    const root = fixture({ "connectors/foo/src/a.ts": "export const a = 1;" });
    const g = gaps({
      literalGaps: [
        { connector: "foo", host: "docs.foo.com", kind: "not called", reason: "a link" },
      ],
    });
    expect(run(root, { foo: [] }, g).problems.join("\n")).toContain("stale");
  });

  test("a gap for a host now declared is stale too", () => {
    const root = fixture({ "connectors/foo/src/a.ts": 'fetch("https://api.foo.com");' });
    const g = gaps({
      literalGaps: [{ connector: "foo", host: "api.foo.com", kind: "not called", reason: "x" }],
    });
    expect(run(root, { foo: ["api.foo.com"] }, g).problems.join("\n")).toContain("stale");
  });

  test("declared at spawn must really be in the file it names", () => {
    const source = { "connectors/foo/src/a.ts": 'fetch("https://api.foo.com");' };
    const g = gaps({
      literalGaps: [
        {
          connector: "foo",
          host: "api.foo.com",
          kind: "declared at spawn",
          reason: "bot only",
          file: "spawn.ts",
        },
      ],
    });
    const absent = fixture({ ...source, "spawn.ts": "nothing here" });
    expect(run(absent, { foo: [] }, g).problems.join("\n")).toContain("spawn.ts");
    const present = fixture({ ...source, "spawn.ts": 'const h = "api.foo.com";' });
    expect(run(present, { foo: [] }, g).problems).toEqual([]);
  });

  test("a connector that shells out needs a hand-read record that names the command", () => {
    const root = fixture({
      "connectors/foo/src/a.ts":
        'import "../../../shared/nimbus-spawn.ts"; run(["aws", "ecs", "x"]);',
    });
    expect(run(root, { foo: [] }).problems.join("\n")).toContain("foo: shells out");
    expect(
      run(root, { foo: [] }, gaps({ handRead: { foo: covering({ cli: ["aws ecs"] }) } })).problems,
    ).toEqual([]);
  });

  test("a shell-out with no readable command is still a signal", () => {
    const root = fixture({
      "connectors/foo/src/a.ts": 'import "../../../shared/nimbus-spawn.ts";',
    });
    const out = run(root, { foo: [] }, gaps({ handRead: { foo: covering() } })).problems;
    expect(out.join("\n")).toContain("not readable");
  });

  test("a connector with a dynamic URL or a host from an env var needs a hand-read record", () => {
    const dynamic = fixture({ "connectors/foo/src/a.ts": "const u = `https://${h}/x`;" });
    expect(run(dynamic, { foo: [] }).problems.join("\n")).toContain("foo: builds a URL");
    const env = fixture({ "connectors/foo/src/a.ts": 'const b = requiredBaseUrl("FOO_URL");' });
    expect(run(env, { foo: [] }).problems.join("\n")).toContain("FOO_URL");
  });

  test("concatenation alone now needs a hand read, where it used to pass", () => {
    const root = fixture({
      "connectors/foo/src/a.ts": 'const H = "api.foo.internal"; fetch("https://" + H + "/v1");',
    });
    expect(run(root, { foo: [] }).problems.join("\n")).toContain("foo: builds a URL");
  });

  test("a bump adding an env var fails a connector that already has a hand read", () => {
    const root = fixture({
      "connectors/foo/src/a.ts": 'const a = env("FOO_URL"); const b = env("FOO_ALT_URL");',
    });
    const out = run(
      root,
      { foo: [] },
      gaps({ handRead: { foo: covering({ env: ["FOO_URL"] }) } }),
    ).problems.join("\n");
    expect(out).toContain("FOO_ALT_URL is new since the hand read");
    expect(out).toContain("Read it again");
  });

  test("a bump adding a CLI service fails a connector that already has a hand read", () => {
    const root = fixture({
      "connectors/foo/src/a.ts":
        'import "../../../shared/nimbus-spawn.ts"; j(["ecs", "x"]); j(["s3", "ls"]);',
    });
    const out = run(
      root,
      { foo: [] },
      gaps({ handRead: { foo: covering({ cli: ["ecs"] }) } }),
    ).problems.join("\n");
    expect(out).toContain("CLI command s3 is new since the hand read");
  });

  test("a bump adding a dynamic URL fails a connector that already has a hand read", () => {
    const root = fixture({
      "connectors/foo/src/a.ts": "const a = `https://${h}/x`; const b = `https://up.${h}/y`;",
    });
    const out = run(
      root,
      { foo: [] },
      gaps({ handRead: { foo: covering({ dynamicUrls: ["https://${}/x"] }) } }),
    ).problems.join("\n");
    expect(out).toContain("https://up.${}/y is new since the hand read");
  });

  test("a recorded signal the scan no longer sees fails as stale", () => {
    const root = fixture({ "connectors/foo/src/a.ts": "export const a = 1;" });
    const out = run(
      root,
      { foo: [] },
      gaps({
        handRead: {
          foo: covering({ env: ["FOO_URL"], cli: ["aws ecs"], dynamicUrls: ["https://${}"] }),
        },
      }),
    ).problems;
    expect(out).toHaveLength(3);
    for (const problem of out) expect(problem).toContain("stale handRead");
  });

  test("a bare host declared at spawn is excused, and checked against the file", () => {
    const g = gaps({
      literalGaps: [
        {
          connector: "foo",
          host: "imap.foo.com",
          kind: "declared at spawn",
          reason: "non-443",
          file: "spawn.ts",
        },
      ],
    });
    const root = fixture({
      "connectors/foo/src/a.ts": 'const h = "imap.foo.com";',
      "spawn.ts": 'const e = "imap.foo.com:993";',
    });
    expect(run(root, { foo: [] }, g).problems).toEqual([]);
    expect(run(root, { foo: ["imap.foo.com:993"] }, g).problems.join("\n")).toContain("stale gap");
  });

  test("a record for a connector that does not exist fails", () => {
    const root = fixture({ "connectors/foo/src/a.ts": "" });
    const g = gaps({
      handRead: { gone: covering() },
      knownUnreachable: [{ connector: "gone2", hosts: "x", kind: "redirect only", reason: "r" }],
    });
    const out = run(root, { foo: [] }, g).problems.join("\n");
    expect(out).toContain("gone");
    expect(out).toContain("gone2");
  });
});
