import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { CO_OWNED_ENTITY_TYPES } from "../../packages/gateway/src/graph/relationship-graph.ts";
import {
  assertScanIsMeaningful,
  checkEmbeddingConstructorConfinement,
  checkFlatUpsertGraphEntityCoOwnedTypes,
  type FileEntry,
  RULE_ANCHORS,
} from "./check-nimbus-invariants.ts";
import { REPO_ROOT, stripComments } from "./lib.ts";

describe("D22(f) second allow-list — the embedding CONSTRUCTOR is confined", () => {
  const file = (relPath: string, contents: string) => [{ relPath, contents }];

  // The gap this closes: a bare `createOpenAIEmbedder(...)` call, with no mention of
  // `wrapLedgeredEmbedder` anywhere in the file, spells nothing `checkEmbeddingAppenderConfinement`
  // matches -- that rule only sees a file that ALREADY calls the decorator. A fourth construction
  // site written without it is exactly the I29 regression both rules exist to prevent.
  test("flags createOpenAIEmbedder constructed outside the allowed sites, even with no wrapLedgeredEmbedder mention", () => {
    const v = checkEmbeddingConstructorConfinement(
      file("packages/gateway/src/agents/rogue.ts", "const e = createOpenAIEmbedder({ apiKey });\n"),
    );
    expect(v.map((x) => x.rule)).toEqual(["embedding-constructor-confined"]);
  });

  // The definition site is exempt outright -- there is no wrapping to check on a declaration.
  test("the definition site is allowed unconditionally", () => {
    expect(
      checkEmbeddingConstructorConfinement(
        file(
          "packages/gateway/src/embedding/openai-embedder.ts",
          "export async function createOpenAIEmbedder(options) {}\n",
        ),
      ),
    ).toEqual([]);
  });

  // The three real construction sites pass ONLY when the call is actually nested inside a
  // wrapLedgeredEmbedder(...) argument list -- proving association, not mere file membership.
  test("the three construction sites pass when the call is wrapped", () => {
    const sites = [
      "packages/gateway/src/embedding/create-routing-runtime.ts",
      "packages/gateway/src/embedding/create-embedding-runtime.ts",
      "packages/gateway/src/ipc/index-reembed-rpc.ts",
    ];
    for (const relPath of sites) {
      expect(
        checkEmbeddingConstructorConfinement(
          file(relPath, "wrapLedgeredEmbedder(db, await createOpenAIEmbedder({ apiKey }));\n"),
        ),
      ).toEqual([]);
    }
  });

  // The regression this rule now closes: being on the allow-list used to skip the whole file, so
  // a SECOND, bare construction beside a real wrapped one was invisible. Same file, same allowed
  // path, one wrapped call and one bare call -- only the bare one should be flagged.
  test("an unwrapped createOpenAIEmbedder call inside an approved file is still flagged", () => {
    for (const relPath of [
      "packages/gateway/src/embedding/create-routing-runtime.ts",
      "packages/gateway/src/embedding/create-embedding-runtime.ts",
      "packages/gateway/src/ipc/index-reembed-rpc.ts",
    ]) {
      const contents = [
        "wrapLedgeredEmbedder(db, await createOpenAIEmbedder({ apiKey }));",
        "const rogue = await createOpenAIEmbedder({ apiKey: other });",
      ].join("\n");
      const v = checkEmbeddingConstructorConfinement(file(relPath, contents));
      expect(v.map((x) => x.rule)).toEqual(["embedding-constructor-confined"]);
      expect(v[0]?.snippet).toContain("rogue");
    }
  });

  // A `${...}` substitution is executable code, and the embed request it issues is a real,
  // unledgered outbound call no matter what the template does with the stringified result -- so a
  // construction hidden in one is exactly the egress this rule exists to catch.
  // `stripStringLiterals` used to blank substitution bodies along with the surrounding template
  // text, which made this a one-line way to walk past the guard. Reported by CodeRabbit on #1384.
  test("an unwrapped createOpenAIEmbedder inside a template substitution is flagged", () => {
    const v = checkEmbeddingConstructorConfinement(
      file(
        "packages/gateway/src/agents/rogue.ts",
        // biome-ignore lint/suspicious/noTemplateCurlyInString: source-text fixture under audit
        "const log = `vec=${await createOpenAIEmbedder({ apiKey }).embed(texts)}`;",
      ),
    );
    expect(v.map((x) => x.rule)).toEqual(["embedding-constructor-confined"]);
  });

  test("an unwrapped construction inside a substitution in an APPROVED file is still flagged", () => {
    const contents = [
      "wrapLedgeredEmbedder(db, await createOpenAIEmbedder({ apiKey }));",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: source-text fixture under audit
      "const rogue = `vec=${await createOpenAIEmbedder({ apiKey: other }).embed(t)}`;",
    ].join("\n");
    const v = checkEmbeddingConstructorConfinement(
      file("packages/gateway/src/embedding/create-routing-runtime.ts", contents),
    );
    expect(v.map((x) => x.rule)).toEqual(["embedding-constructor-confined"]);
    expect(v[0]?.snippet).toContain("rogue");
  });

  // The counterpart bound: a construction WRAPPED inside a substitution is still association, not
  // co-occurrence -- the paren match has to survive the substitution being preserved.
  test("a wrapped construction inside a substitution passes", () => {
    expect(
      checkEmbeddingConstructorConfinement(
        file(
          "packages/gateway/src/embedding/create-routing-runtime.ts",
          // biome-ignore lint/suspicious/noTemplateCurlyInString: source-text fixture under audit
          "const e = `${wrapLedgeredEmbedder(db, await createOpenAIEmbedder({ apiKey }))}`;",
        ),
      ),
    ).toEqual([]);
  });

  // Template PROSE must still be inert: the rule must not start matching a call-shaped sentence
  // that merely sits in a message string.
  test("the constructor named in template prose is NOT flagged", () => {
    expect(
      checkEmbeddingConstructorConfinement(
        file(
          "packages/gateway/src/agents/rogue.ts",
          "throw new Error(`call createOpenAIEmbedder( only via the wrapper`);",
        ),
      ),
    ).toEqual([]);
  });
});

describe("graph-entity-flat-coowned — flat upsertGraphEntity pinned away from co-owned types", () => {
  const flagged = (files: FileEntry[]): boolean =>
    checkFlatUpsertGraphEntityCoOwnedTypes(files).some(
      (x) => x.rule === "graph-entity-flat-coowned",
    );

  // The real shape, from graph-populator.ts before Task 3 converted it: multi-line, `type:` on the
  // line after the call opens. A same-line regex would miss this — the only shape in the tree —
  // and pass vacuously, so this is the primary case, not an edge case.
  // Driven off CO_OWNED_ENTITY_TYPES rather than a literal list: the rule builds its regex from
  // that constant, so a type added there must gain a case here automatically or this suite would
  // keep passing while covering one fewer type than the rule polices.
  test.each([...CO_OWNED_ENTITY_TYPES])(
    "flags a MULTI-LINE flat call with co-owned type %s",
    (type) => {
      const v = checkFlatUpsertGraphEntityCoOwnedTypes([
        {
          relPath: "packages/gateway/src/graph/graph-populator.ts",
          contents: `  const entityId = upsertGraphEntity(db, {\n    type: "${type}",\n    externalId: row.id,\n    label: row.title,\n  });\n`,
        },
      ]);
      expect(v.some((x) => x.rule === "graph-entity-flat-coowned")).toBe(true);
      expect(v[0]?.file).toBe("packages/gateway/src/graph/graph-populator.ts");
    },
  );

  test("a same-line flat call with a co-owned type is also flagged", () => {
    expect(
      flagged([
        {
          relPath: "packages/gateway/src/graph/graph-populator.ts",
          contents: 'upsertGraphEntity(db, { type: "source_file", externalId: e, label: l });\n',
        },
      ]),
    ).toBe(true);
  });

  // REGRESSION. `upsertGraphEntity<string>(...)` in a PRODUCTION file must be flagged. The
  // explicit type argument instantiates `T` as `string`, and `NonCoOwnedType<string>` collapses
  // back to `string` because a non-union never distributes — so the compiler guard accepts this
  // shape. Before the matcher grew its optional `<...>` segment the regex missed it too, which
  // meant one added type argument defeated BOTH layers. Verified against a real probe file: it
  // passed `audit:invariants` and `typecheck` before the fix, and fails the audit after it.
  test("a flat call with an EXPLICIT type argument is flagged in a production file", () => {
    expect(
      flagged([
        {
          relPath: "packages/gateway/src/graph/graph-populator.ts",
          contents:
            '  const id = upsertGraphEntity<string>(db, {\n    type: "person",\n    externalId: e,\n  });\n',
        },
      ]),
    ).toBe(true);
  });

  // The same shape in a `.test.ts` file stays allowed: the exemption is by FILE PATH, and the
  // fixture-only callers Tasks 1 and 3 established all live in test files. This pins that the
  // widened matcher did not turn those legitimate fixtures into violations.
  test("a flat call with an explicit type argument is still allowed in a test file", () => {
    expect(
      flagged([
        {
          relPath: "packages/gateway/src/agents/negotiate.test.ts",
          contents:
            '  const id = upsertGraphEntity<string>(db, {\n    type: "person",\n    externalId: e,\n  });\n',
        },
      ]),
    ).toBe(false);
  });

  test("a flat call with a NON-co-owned type (pr) is allowed", () => {
    expect(
      flagged([
        {
          relPath: "packages/gateway/src/graph/graph-populator.ts",
          contents:
            '  const prEntityId = upsertGraphEntity(db, {\n    type: "pr",\n    externalId: e,\n  });\n',
        },
      ]),
    ).toBe(false);
  });

  test("upsertGraphEntityNamespaced with a co-owned type is allowed — different identifier", () => {
    expect(
      flagged([
        {
          relPath: "packages/gateway/src/graph/graph-populator.ts",
          contents:
            '  const personEntityId = upsertGraphEntityNamespaced(db, {\n    type: "person",\n    writer: "symbols",\n  });\n',
        },
      ]),
    ).toBe(false);
  });

  test("relationship-graph.ts itself, where upsertGraphEntity is defined, is allowed", () => {
    expect(
      flagged([
        {
          relPath: "packages/gateway/src/graph/relationship-graph.ts",
          contents:
            'export function upsertGraphEntity(db, row) {\n  // type: "source_file" appears only in doc comments here\n}\n',
        },
      ]),
    ).toBe(false);
  });

  test("does not span into a SUBSEQUENT call — a legit call followed by a co-owned one attributes to the right site", () => {
    // A non-co-owned call, then (well past the 120-char window) a co-owned one. If the bound were
    // unbounded or too generous, the first call's window could reach the second call's `type:` and
    // either double-count or mis-attribute the line.
    const filler = "    // filler to push the next call past the match window\n".repeat(5);
    const contents =
      '  const prId = upsertGraphEntity(db, {\n    type: "pr",\n    externalId: e,\n    label: l,\n  });\n' +
      filler +
      '  const personId = upsertGraphEntity(db, {\n    type: "person",\n    externalId: e2,\n  });\n';
    const v = checkFlatUpsertGraphEntityCoOwnedTypes([
      { relPath: "packages/gateway/src/graph/graph-populator.ts", contents },
    ]);
    expect(v).toHaveLength(1);
    expect(v[0]?.rule).toBe("graph-entity-flat-coowned");
    // Attributed to the SECOND call's own opening line (`m.index` is the call-site match start,
    // not the `type:` line), not the first call.
    const line = v[0]?.line ?? -1;
    expect(contents.split("\n")[line - 1]).toContain("personId");
  });

  test("ignores test files — fixture-only co-owned writes keep the flat call by design", () => {
    // Established by Tasks 1/3: packages/gateway/src/agents/negotiate.test.ts calls
    // upsertGraphEntity<string>(db, { type: "person", ... }) with no metadata, purely to
    // materialise a node so a relation has an endpoint. Converting it would write a namespace
    // ("ownership"/"symbols") that describes neither the fixture nor anything it does.
    expect(
      flagged([
        {
          relPath: "packages/gateway/src/agents/negotiate.test.ts",
          contents:
            '  const ghost = upsertGraphEntity<string>(db, {\n    type: "person",\n    externalId: "git:jane@example.com",\n  });\n',
        },
      ]),
    ).toBe(false);
  });

  test("a commented-out flat co-owned call does not trip it — comments are stripped first", () => {
    expect(
      flagged([
        {
          relPath: "packages/gateway/src/graph/graph-populator.ts",
          contents: '  // upsertGraphEntity(db, { type: "source_file", externalId: e });\n',
        },
      ]),
    ).toBe(false);
  });

  // Asserts the ACTUAL bound — `[\s\S]{0,120}?` — not how fast the scan ran. A wall-clock
  // assertion cannot tell a bounded window from an unbounded-but-fast one, and is flaky on a
  // loaded CI runner. Both halves are needed: the far case alone would pass against a rule that
  // matched nothing at all.
  test("the match window is bounded at 120 characters, in both directions", () => {
    // The window opens right after the `(`, so `db, {` already spends 5 of the 120.
    const PREFIX = "db, {".length;
    const site = (gap: number): string =>
      `upsertGraphEntity(db, {${" ".repeat(gap)}type: "person", externalId: e });\n`;
    const scan = (gap: number): boolean =>
      flagged([{ relPath: "packages/gateway/src/graph/graph-populator.ts", contents: site(gap) }]);
    // Inside the window: flagged. Real call sites sit 10–12 characters in.
    expect(scan(10)).toBe(true);
    expect(scan(120 - PREFIX)).toBe(true);
    // One character past it: NOT flagged. A known, deliberate bound, asserted so it is inherited
    // rather than rediscovered — and the reason 120 is measured against real call sites rather
    // than guessed. `20_000` is the old pathological input, now asserted on its RESULT.
    expect(scan(120 - PREFIX + 1)).toBe(false);
    expect(scan(20_000)).toBe(false);
  });
});

describe("the scan floor (every rule below it reports clean on an empty scan)", () => {
  // Every check in this file has the same shape: scan `files`, report what is out of place.
  // That shape reports "clean" when `files` is empty or has lost the subtree it polices, and
  // this auditor runs BEFORE the test suite precisely so it fails first. Proven, not assumed:
  // pointing `iterateSourceFiles`'s package glob at a directory that does not exist left 179
  // files scanned (its second glob, over the since-deleted `packages/mcp-connectors`, still
  // matched) and the pre-fix auditor exited 0 with zero errors, all fourteen D-rules silently
  // no-op.
  const entry = (relPath: string): FileEntry => ({ relPath, contents: "" });

  test("passes when every policed file is in the scanned set", () => {
    expect(assertScanIsMeaningful(RULE_ANCHORS.map(entry))).toEqual([]);
  });

  test("reports every anchor when the scan is empty", () => {
    expect(assertScanIsMeaningful([])).toEqual([...RULE_ANCHORS]);
  });

  test("a large scan that lost the gateway subtree still fails", () => {
    // The case a raw `files.length > 0` floor cannot catch, and the reason the floor is the
    // anchors rather than a count: 500 real files, none of them the ones the rules confine. Every
    // anchor is a gateway file, so a scan that kept the other packages' sources is this shape.
    const cliOnly = Array.from({ length: 500 }, (_, i) =>
      entry(`packages/cli/src/commands/c${String(i)}.ts`),
    );
    expect(assertScanIsMeaningful(cliOnly)).toEqual([...RULE_ANCHORS]);
  });

  test("names exactly the anchor that went missing, not all of them", () => {
    const allButExecutor = RULE_ANCHORS.filter(
      (a) => a !== "packages/gateway/src/engine/executor.ts",
    ).map(entry);
    expect(assertScanIsMeaningful(allButExecutor)).toEqual([
      "packages/gateway/src/engine/executor.ts",
    ]);
  });

  test("every anchor is a file that actually exists", async () => {
    // The floor is only as honest as its list: an anchor naming a file that was deleted or
    // renamed would fail the audit forever and get "fixed" by deleting the anchor, which is
    // how a floor quietly becomes shorter than the rule set it protects.
    const missing: string[] = [];
    for (const anchor of RULE_ANCHORS) {
      // Split before joining: the `/` in an anchor is not a path separator choice, it is the
      // scan-key format — `iterateSourceFiles` normalizes every relPath to `/` so the floor
      // can compare against it by string. This is the one place that key becomes a real
      // filesystem path, so it is the place to hand the components to `join`.
      if (!(await Bun.file(join(REPO_ROOT, ...anchor.split("/"))).exists())) missing.push(anchor);
    }
    expect(missing).toEqual([]);
  });

  test("run() consults the floor, and exits, before the first rule block", async () => {
    // The five assertions above prove the function; this one proves it is WIRED. Without it,
    // deleting the call from `run()` leaves all of them green — the auditor would go back to
    // exiting 0 on a scan that enforces nothing, which is the exact defect this floor exists
    // to prevent, so the test for it must not be the kind that cannot fail.
    const src = stripComments(
      await Bun.file(
        join(REPO_ROOT, "scripts", "structure-audit", "check-nimbus-invariants.ts"),
      ).text(),
    );
    // Slice from `run()` so the export declaration of the same name, which sits above it,
    // cannot satisfy the call-site match.
    const runAt = src.indexOf("async function run(");
    expect(runAt).toBeGreaterThan(-1);
    const runBody = src.slice(runAt);

    const floorAt = runBody.indexOf("assertScanIsMeaningful(files)");
    const bailAt = runBody.indexOf("process.exit(2)");
    // Every rule block in `run()` opens with this mode test; the first one is where enforcement
    // begins, so the floor and its bail-out both have to land ahead of it.
    const firstRuleAt = runBody.indexOf("if (mode ===");

    expect(floorAt).toBeGreaterThan(-1);
    expect(bailAt).toBeGreaterThan(-1);
    expect(firstRuleAt).toBeGreaterThan(-1);
    expect(floorAt).toBeLessThan(bailAt);
    expect(bailAt).toBeLessThan(firstRuleAt);
  });
});
