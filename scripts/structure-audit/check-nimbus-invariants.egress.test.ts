import { describe, expect, test } from "bun:test";
import {
  checkAgentEmitterImportConfinement,
  checkEgressChokepointConfinement,
  checkEmbeddingAppenderConfinement,
  checkRegistryAppenderConfinement,
  type FileEntry,
} from "./check-nimbus-invariants.ts";

describe("D22 — egress chokepoint confinement", () => {
  test("flags connectors.dispatch outside engine/executor.ts", () => {
    const files: FileEntry[] = [
      {
        relPath: "packages/gateway/src/rogue/bypass.ts",
        contents: "await this.connectors.dispatch(action);\n",
      },
    ];
    const v = checkEgressChokepointConfinement(files);
    expect(v.some((x) => x.rule === "D22-connectors-dispatch")).toBe(true);
  });

  test("allows connectors.dispatch inside engine/executor.ts", () => {
    const files: FileEntry[] = [
      {
        relPath: "packages/gateway/src/engine/executor.ts",
        contents: "await this.connectors.dispatch(action);\n",
      },
    ];
    expect(checkEgressChokepointConfinement(files)).toHaveLength(0);
  });

  test("flags appendEgressEntry referenced outside egress/*", () => {
    const files: FileEntry[] = [
      { relPath: "packages/gateway/src/rogue/x.ts", contents: "appendEgressEntry(db, e);\n" },
    ];
    const v = checkEgressChokepointConfinement(files);
    expect(v.some((x) => x.rule === "D22-egress-append")).toBe(true);
  });

  test("allows appendEgressEntry inside egress/*", () => {
    const files: FileEntry[] = [
      {
        relPath: "packages/gateway/src/egress/egress-prune.ts",
        contents: "appendEgressEntry(db, e);\n",
      },
    ];
    expect(checkEgressChokepointConfinement(files)).toHaveLength(0);
  });

  test("(c) flags recordAgentBriefEgress named outside its definition and single caller", () => {
    const files: FileEntry[] = [
      {
        relPath: "packages/gateway/src/ipc/clip-rpc.ts",
        contents: "recordAgentBriefEgress(db, args);\n",
      },
    ];
    const v = checkEgressChokepointConfinement(files);
    expect(v.some((x) => x.rule === "D22-agent-brief-egress")).toBe(true);
  });

  test("(c) allows recordAgentBriefEgress in its definition file and in agents-rpc.ts", () => {
    const files: FileEntry[] = [
      {
        relPath: "packages/gateway/src/egress/agent-brief-egress.ts",
        contents: "export function recordAgentBriefEgress(db, args) {}\n",
      },
      {
        relPath: "packages/gateway/src/ipc/agents-rpc.ts",
        contents: "recordAgentBriefEgress(ctx.db, { method, params });\n",
      },
    ];
    expect(checkEgressChokepointConfinement(files)).toHaveLength(0);
  });

  test("(c) an IMPORT of recordAgentBriefEgress elsewhere is flagged too — the name is pinned, not just the call", () => {
    // The rule matches the bare identifier deliberately: a file that imports the appender has
    // already acquired the capability, whether or not the call sits on the same line.
    const files: FileEntry[] = [
      {
        relPath: "packages/gateway/src/ipc/rogue-rpc.ts",
        contents: 'import { recordAgentBriefEgress } from "../egress/agent-brief-egress.ts";\n',
      },
    ];
    const v = checkEgressChokepointConfinement(files);
    expect(v.some((x) => x.rule === "D22-agent-brief-egress")).toBe(true);
  });
});

describe("D22(d) — agent emitter import confinement", () => {
  const flagged = (files: FileEntry[]): boolean =>
    checkAgentEmitterImportConfinement(files).some((x) => x.rule === "D22-agent-emitter-import");

  test("flags a STATIC emitter import outside agents-rpc.ts", () => {
    expect(
      flagged([
        {
          relPath: "packages/gateway/src/ipc/http-server.ts",
          contents: 'import { emitWhyBrief } from "../agents/why.ts";\n',
        },
      ]),
    ).toBe(true);
  });

  test("flags a DYNAMIC emitter import outside agents-rpc.ts", () => {
    // Without this arm the rule is defeated by a one-character change from `import x from` to
    // `await import(`, which would be a bypass hiding in plain sight.
    expect(
      flagged([
        {
          relPath: "packages/gateway/src/ipc/http-server.ts",
          contents: 'const m = await import("../agents/why.ts");\n',
        },
      ]),
    ).toBe(true);
  });

  test("flags a require() emitter import outside agents-rpc.ts", () => {
    // Not theoretical: Bun resolves `require("../agents/why.ts")` from a TypeScript module and
    // returns the live emitter — verified by running it. A rule matching only the two `import`
    // spellings would have left this door open while reporting green.
    expect(
      flagged([
        {
          relPath: "packages/gateway/src/ipc/http-server.ts",
          contents: 'const m = require("../agents/why.ts");\n',
        },
      ]),
    ).toBe(true);
  });

  test("require() of an agents/_lib path is still allowed", () => {
    expect(
      flagged([
        {
          relPath: "packages/gateway/src/federation/peer-fanout.ts",
          contents: 'const m = require("../agents/_lib/findings.ts");\n',
        },
      ]),
    ).toBe(false);
  });

  // An emitter nested one directory deep. `[\w-]` cannot cross a `/`, so the earlier flat pattern
  // matched `../agents/why.ts` and missed `../agents/briefs/summary.ts` — every emitter would
  // leave this rule's sight the day someone grouped them into folders. All three resolution forms
  // are covered, because two of them being fixed is how the next blind spot starts.
  test.each([
    ["static", 'import { emitSummaryBrief } from "../agents/briefs/summary.ts";\n'],
    ["dynamic", 'const m = await import("../agents/briefs/summary.ts");\n'],
    ["require", 'const m = require("../agents/briefs/summary.ts");\n'],
  ])("flags a %s emitter import from a SUBDIRECTORY of agents/", (_form, contents) => {
    expect(flagged([{ relPath: "packages/gateway/src/ipc/http-server.ts", contents }])).toBe(true);
  });

  test("a nested agents/_lib path is still allowed", () => {
    // The `_lib/` lookahead sits immediately after `/agents/`, so nesting must not smuggle a
    // shared helper back into scope — nor push one out of the exclusion.
    expect(
      flagged([
        {
          relPath: "packages/gateway/src/federation/peer-fanout.ts",
          contents: 'import { x } from "../agents/_lib/findings/shape.ts";\n',
        },
      ]),
    ).toBe(false);
  });

  test("the subdirectory pattern is linear, not quadratic", () => {
    // `[\w-]*(?:\/[\w-]+)*` is a quantifier next to a quantifier. It is safe because each
    // iteration must consume a literal `/` that `[\w-]` cannot match, but "it is safe because"
    // is an argument, and an argument is not a measurement.
    const pathological = `import x from "../agents/${"a".repeat(20_000)}`;
    const started = performance.now();
    flagged([{ relPath: "packages/gateway/src/ipc/http-server.ts", contents: pathological }]);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  test("allows every emitter import in agents-rpc.ts — the one door", () => {
    expect(
      flagged([
        {
          relPath: "packages/gateway/src/ipc/agents-rpc.ts",
          contents:
            'import { emitWhyBrief } from "../agents/why.ts";\nimport { runWhyPeek } from "../agents/why-peek.ts";\n',
        },
      ]),
    ).toBe(false);
  });

  test("allows agents/_lib imports from anywhere — types and shared helpers, not emitters", () => {
    // federation/peer-fanout.ts imports _lib/findings.ts (a type) and
    // ipc/index-demo-symbol-rpc.ts imports _lib/demo-symbol.ts (a helper). Both are legitimate and
    // must stay legitimate, or the rule would force a pointless re-plumbing of unrelated code.
    expect(
      flagged([
        {
          relPath: "packages/gateway/src/federation/peer-fanout.ts",
          contents: 'import type { GapNote } from "../agents/_lib/findings.ts";\n',
        },
        {
          relPath: "packages/gateway/src/ipc/index-demo-symbol-rpc.ts",
          contents: 'import { pickDemoSymbol } from "../agents/_lib/demo-symbol.ts";\n',
        },
      ]),
    ).toBe(false);
  });

  test("allows an emitter importing a sibling emitter — internal, not a second entry point", () => {
    expect(
      flagged([
        {
          relPath: "packages/gateway/src/agents/why.ts",
          contents: 'import { emitGhostBrief } from "./ghost.ts";\n',
        },
      ]),
    ).toBe(false);
  });

  test("ignores test files, matching every sibling rule", () => {
    expect(
      flagged([
        {
          relPath: "packages/gateway/src/ipc/some.test.ts",
          contents: 'import { emitWhyBrief } from "../agents/why.ts";\n',
        },
      ]),
    ).toBe(false);
  });

  test("a commented-out import does not trip it — comments are stripped first", () => {
    expect(
      flagged([
        {
          relPath: "packages/gateway/src/ipc/http-server.ts",
          contents: '// import { emitWhyBrief } from "../agents/why.ts";\n',
        },
      ]),
    ).toBe(false);
  });
});

describe("D22(h) \u2014 the registry appender and fetch are confined", () => {
  const file = (relPath: string, contents: string) => [{ relPath, contents }];

  test("the allowed files pass", () => {
    expect(
      checkRegistryAppenderConfinement([
        ...file(
          "packages/gateway/src/egress/registry-egress.ts",
          "export function recordRegistryEgress() {}\n",
        ),
        ...file(
          "packages/gateway/src/extensions/registry/registry-fetch.ts",
          "recordRegistryEgress(db, a);\nawait fetch(u);\n",
        ),
      ]),
    ).toEqual([]);
  });

  test("a recordRegistryEgress call in another gateway file fails", () => {
    const v = checkRegistryAppenderConfinement(
      file("packages/gateway/src/agents/rogue.ts", "recordRegistryEgress(db, a);\n"),
    );
    expect(v.map((x) => x.rule)).toEqual(["registry-appender-confined"]);
  });

  test("a fetch( in extensions/install-from-local.ts fails", () => {
    const v = checkRegistryAppenderConfinement(
      file(
        "packages/gateway/src/extensions/install-from-local.ts",
        "const r = await fetch(url);\n",
      ),
    );
    expect(v.map((x) => x.rule)).toEqual(["registry-fetch-confined"]);
  });

  test("a commented-out call, a test file and fetchFn( do not trip it", () => {
    expect(
      checkRegistryAppenderConfinement([
        ...file(
          "packages/gateway/src/extensions/a.ts",
          "// fetch(url)\nawait deps.fetchFn(url);\n",
        ),
        ...file(
          "packages/gateway/src/extensions/a.test.ts",
          "fetch(url);\nrecordRegistryEgress();\n",
        ),
      ]),
    ).toEqual([]);
  });

  test("the former legacy fetcher files have no exemption left", () => {
    // `publisher-keys.ts`, `registry-client.ts` and `sync.ts` were temporarily exempt while the
    // unwired publisher-key fetcher existed; it is deleted, so a fetch there is a violation again.
    for (const f of ["publisher-keys", "registry-client", "sync"]) {
      expect(
        checkRegistryAppenderConfinement(
          file(`packages/gateway/src/extensions/${f}.ts`, "await fetch(url);\n"),
        ).map((x) => x.rule),
      ).toEqual(["registry-fetch-confined"]);
    }
  });
});

describe("D22(f) — the embedding appender is confined", () => {
  const file = (relPath: string, contents: string) => [{ relPath, contents }];

  test("flags wrapLedgeredEmbedder called outside the allowed sites", () => {
    const v = checkEmbeddingAppenderConfinement(
      file("packages/gateway/src/agents/rogue.ts", "wrapLedgeredEmbedder(db, e);\n"),
    );
    expect(v.map((x) => x.rule)).toEqual(["embedding-appender-confined"]);
  });

  test("the three construction sites and the definition are allowed", () => {
    const allowed = [
      "packages/gateway/src/embedding/create-routing-runtime.ts",
      "packages/gateway/src/embedding/create-embedding-runtime.ts",
      "packages/gateway/src/ipc/index-reembed-rpc.ts",
      "packages/gateway/src/egress/embedding-egress.ts",
    ];
    for (const relPath of allowed) {
      expect(
        checkEmbeddingAppenderConfinement(file(relPath, "wrapLedgeredEmbedder(db, e);\n")),
      ).toEqual([]);
    }
  });

  // No "split across lines" test here, unlike D25's checkConnectorSpawnIsHidden. D25's regex is
  // /\bBun\s*\.\s*spawn\b/ -- the `\s*` legitimately spans a newline inserted between `Bun` and
  // `.spawn`, so a naive per-line loop misses `Bun\n  .spawn(...)` and only a whole-source scan
  // catches it; that is a real property to test. D22_EMBED_WRAP_RE is the bare identifier
  // /\bwrapLedgeredEmbedder\b/: a JS/TS identifier token cannot itself contain a newline, so
  // `wrapLedgeredEmbedder` always sits fully on one line even when the CALL that follows it is
  // split (`wrapLedgeredEmbedder\n  (db, e)`) -- a naive per-line loop matches that line just as
  // well as a whole-source scan does. There is no input on which the two implementations
  // disagree, so no test can discriminate them; a test asserting they do would look like coverage
  // of a gap it does not actually cover. The whole-source scan is kept anyway, for consistency
  // with D25 and D22(e) and in case this regex ever grows a `\s*` of its own.
});
