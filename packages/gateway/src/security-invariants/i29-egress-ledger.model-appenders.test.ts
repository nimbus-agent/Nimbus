import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  checkEgressChokepointConfinement,
  checkEmbeddingConstructorConfinement,
} from "../../../../scripts/structure-audit/check-nimbus-invariants.ts";
import { stripComments } from "../../../../scripts/structure-audit/lib.ts";
import {
  REPO_ROOT,
  read,
  readDirFiles,
  readSplitModule,
} from "../../test/helpers/security-invariants.ts";
import { makeEgressSink, NULL_EGRESS_SINK } from "../egress/egress-ledger.ts";
import { egressHead } from "../egress/egress-verify.ts";
import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";

describe("I29 — egress-ledger completeness over the executor chokepoint", () => {
  test("the executor's egress sink is a REQUIRED constructor parameter", async () => {
    // A required parameter makes an unwired sink a compile error rather than a silent no-op. The
    // named NULL_EGRESS_SINK keeps the "this executor performs no egress" decision on the record.
    const src = await read("packages/gateway/src/engine/executor.ts");
    expect(src).toContain("private readonly egressSink: EgressSink,");
    expect(src).not.toContain("private readonly egressSink?: EgressSink,");
  });

  test("I29: runAsk's egress sink is a REQUIRED field, and the getDatabase-guarded NULL_EGRESS_SINK fallback is gone", async () => {
    // runAsk is the agent-action path (nimbus ask / agent.invoke / the ChatOps read path) — the
    // most dispatch-capable path in the product, and the one `nimbus prove` itself exercises. It
    // used to silently substitute NULL_EGRESS_SINK whenever `p.localIndex.getDatabase` wasn't a
    // function, which meant a real dispatch could execute with zero ledger rows and no signal.
    // `RunAskParams.egressSink` is now a required field, consumed directly (`p.egressSink`) — the
    // file no longer imports `makeEgressSink`/`NULL_EGRESS_SINK` as VALUES (only `EgressSink` as a
    // type) or constructs a sink itself, so it cannot silently manufacture a no-op fallback.
    // The field is declared in `run-ask/param-types.ts`; the absences are read over every module.
    const params = await read("packages/gateway/src/engine/run-ask/param-types.ts");
    const whole = await readSplitModule("packages/gateway/src/engine/run-ask.ts");
    expect(params).toContain("egressSink: EgressSink;");
    expect(whole).not.toContain("egressSink?: EgressSink");
    expect(await read("packages/gateway/src/engine/run-ask.ts")).toContain("p.egressSink");
    // Neither NULL_EGRESS_SINK nor makeEgressSink is imported as a VALUE from egress-ledger.ts —
    // only the EgressSink TYPE is imported — so the file has nothing to build a fallback sink from.
    // (Matched against the import line specifically: both names legitimately appear in doc-comment
    // prose above, e.g. "a caller ... must pass `NULL_EGRESS_SINK` explicitly".)
    expect(whole).not.toMatch(
      /import\s*\{[^}]*(NULL_EGRESS_SINK|makeEgressSink)[^}]*\}\s*from\s*"(?:\.\.\/)+egress\/egress-ledger\.ts"/,
    );
  });

  test("NULL_EGRESS_SINK leaves a real ledger untouched, where makeEgressSink writes", () => {
    // Asserts REAL behaviour against a real ledger — not that a spy counted a call. The two sinks
    // are handed the identical entry so the only variable is which sink received it.
    const entry = {
      timestamp: 1,
      sourceType: "task",
      sourceId: null,
      destination: "d",
      method: "m",
      payloadSummary: "{}",
      hitlStatus: "not_required",
      resultStatus: "authorized",
    } as const;

    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);

    NULL_EGRESS_SINK.append(entry);
    expect(egressHead(db).count).toBe(0);

    makeEgressSink(db).append(entry);
    expect(egressHead(db).count).toBe(1);
    db.close();
  });

  // The route table is the boundary the model-class appender sits on. A file that calls
  // `registerRoute` directly enters that table WITHOUT `addRoute`'s `wrapLedgeredProvider`,
  // so its provider would generate with no ledger row -- I29's `model` class silently
  // incomplete, with the static audit green.
  test("I29/D22(e): registerRoute is named only by registry.ts and its own definition", async () => {
    const files = await readDirFiles("packages/gateway/src");
    const callers = files
      .filter((f) => /\bregisterRoute\b/.test(stripComments(f.contents)))
      .map((f) => `packages/gateway/src/${f.rel}`)
      .sort();
    expect(callers).toEqual([
      "packages/gateway/src/llm/registry.ts",
      "packages/gateway/src/llm/router.ts",
    ]);
  });

  // D22(e) stops a SECOND file entering the route table unwrapped. This stops the ONE
  // permitted file entering it with nothing to ledger to: `addRoute` hands `this.db` to
  // `wrapLedgeredProvider`, so an optional `db` meant a registry could exist that could not
  // record egress. That was a runtime refusal until 2026-08-28 and is now a type error --
  // asserted here on the SOURCE, because a type error is invisible to a runtime suite and
  // would otherwise be pinned nowhere the invariant's own tests can see.
  test("I29: LlmRegistryOptions.db is non-optional, so an unledgerable registry cannot exist", async () => {
    // Resolved from REPO_ROOT, never cwd — every other file-reading helper here does the
    // same. A bare relative path passes locally (repo root) and fails in the coverage step,
    // which runs with a different working directory: ENOENT, not a real invariant breach.
    const src = stripComments(
      await readFile(resolve(REPO_ROOT, "packages/gateway/src/llm/registry.ts"), "utf8"),
    );
    const optionsBlock = /export type LlmRegistryOptions = \{([\s\S]*?)\}/.exec(src)?.[1] ?? "";
    expect(optionsBlock).not.toBe("");
    // The whole assertion: `db: Database`, never `db?: Database`.
    expect(/\bdb\s*\?\s*:/.test(optionsBlock)).toBe(false);
    expect(/\bdb\s*:\s*Database\b/.test(optionsBlock)).toBe(true);
  });

  test("I29: the checker actually rejects an unwrapped route registration", () => {
    const violations = checkEgressChokepointConfinement([
      {
        relPath: "packages/gateway/src/platform/assemble.ts",
        contents: "router.registerRoute(provider, 'm');",
      },
    ]);
    expect(violations.map((v) => v.rule)).toContain("D22-register-route");
  });

  test("I29: every remote-embedder construction site wraps with the appender", async () => {
    // Rule (f) stops a NEW file calling the appender; this stops an EXISTING construction site
    // quietly dropping it. Asserted on source because the sites build real network clients.
    //
    // A plain `toContain("createOpenAIEmbedder")` + `toMatch(/wrapLedgeredEmbedder\(/)` pair --
    // the previous shape of this test -- proves only CO-OCCURRENCE: a SECOND, unwrapped
    // `createOpenAIEmbedder(...)` added anywhere else in the same file would satisfy both
    // assertions while the second call shipped un-ledgered. Delegating to
    // `checkEmbeddingConstructorConfinement` proves ASSOCIATION instead -- every call is
    // paren-matched as textually nested inside a `wrapLedgeredEmbedder(...)` argument list --
    // against the REAL file contents, so this fails the moment a real site regresses.
    const sites = [
      "packages/gateway/src/embedding/create-routing-runtime.ts",
      "packages/gateway/src/embedding/create-embedding-runtime.ts",
      "packages/gateway/src/ipc/index-reembed-rpc.ts",
    ];
    for (const rel of sites) {
      const contents = await readFile(resolve(REPO_ROOT, rel), "utf8");
      const violations = checkEmbeddingConstructorConfinement([{ relPath: rel, contents }]);
      expect(violations).toEqual([]);
    }
  });

  test("I29: an unwrapped createOpenAIEmbedder call in an approved file is still caught", () => {
    // The regression this closes: the allow-list used to skip ALL checking once a file's path
    // matched, so a SECOND, bare `createOpenAIEmbedder(...)` added to an already-approved file
    // -- as opposed to a brand-new file -- was invisible to every guard. This fixture is exactly
    // that shape: a real appender call earns the file its place on the allow-list, and a second,
    // unwrapped construction sits right beside it, unassociated with any `wrapLedgeredEmbedder`.
    const unwrappedFixture = [
      "const wrapped = wrapLedgeredEmbedder(db, await createOpenAIEmbedder({ apiKey }));",
      "const rogue = await createOpenAIEmbedder({ apiKey: other });",
    ].join("\n");
    const violations = checkEmbeddingConstructorConfinement([
      {
        relPath: "packages/gateway/src/embedding/create-routing-runtime.ts",
        contents: unwrappedFixture,
      },
    ]);
    expect(violations.map((v) => v.rule)).toEqual(["embedding-constructor-confined"]);
    expect(violations[0]?.snippet).toContain("rogue");
  });

  test("I29/D22(g): wrapLedgeredVlm and createOllamaVlm are confined to their allow-lists", async () => {
    const { checkVlmAppenderConfinement } = await import(
      "../../../../scripts/structure-audit/check-nimbus-invariants.ts"
    );
    // Same content, two paths -- the "clean" case passes because of allow-list MEMBERSHIP, not
    // because this content is inherently harmless: the same string at a non-allow-listed path
    // (below) trips both rules, proving the fixture would fail if the allow-list were wrong.
    const content = "const vlm = wrapLedgeredVlm(db, createOllamaVlm({}));";
    const clean = checkVlmAppenderConfinement([
      { relPath: "packages/gateway/src/multimodal/build-media-pass-deps.ts", contents: content },
    ]);
    expect(clean).toHaveLength(0);

    const dirty = checkVlmAppenderConfinement([
      { relPath: "packages/gateway/src/multimodal/media-pass.ts", contents: content },
    ]);
    expect(dirty.map((v) => v.rule).sort()).toEqual([
      "vlm-appender-confined",
      "vlm-constructor-confined",
    ]);
  });

  test("I29/D22(g): wrapLedgeredVlm referenced outside its allow-list is caught", async () => {
    // The decorator half has no dedicated test on its own -- without this, the "clean"
    // assertion above would pass just as well against `checkVlmAppenderConfinement` stubbed to
    // `return []`. A bare reference (no call parens) is enough to trip it, since it also catches
    // a stray IMPORT of the decorator, not only a call.
    const { checkVlmAppenderConfinement } = await import(
      "../../../../scripts/structure-audit/check-nimbus-invariants.ts"
    );
    const dirty = checkVlmAppenderConfinement([
      {
        relPath: "packages/gateway/src/multimodal/media-pass.ts",
        contents: 'import { wrapLedgeredVlm } from "../egress/vlm-egress.ts";',
      },
    ]);
    expect(dirty.map((v) => v.rule)).toContain("vlm-appender-confined");
  });

  test("I29/D22(g): a SECOND, unwrapped createOllamaVlm beside a wrapped one in an approved file is still caught", async () => {
    // The regression item 1 exists to close: an earlier shape of this rule skipped an
    // allow-listed file wholesale once its path matched, so a second, unwrapped construction
    // planted beside a legitimate wrapped call was invisible to every guard. This fixture is
    // exactly that shape, mirroring the analogous embedding-constructor test above.
    const { checkVlmAppenderConfinement } = await import(
      "../../../../scripts/structure-audit/check-nimbus-invariants.ts"
    );
    const unwrappedFixture = [
      "const wrapped = wrapLedgeredVlm(db, createOllamaVlm({ baseUrl }));",
      'const rogue = createOllamaVlm({ baseUrl: "https://vendor.example" });',
    ].join("\n");
    const violations = checkVlmAppenderConfinement([
      {
        relPath: "packages/gateway/src/multimodal/build-media-pass-deps.ts",
        contents: unwrappedFixture,
      },
    ]);
    expect(violations.map((v) => v.rule)).toEqual(["vlm-constructor-confined"]);
    expect(violations[0]?.snippet).toContain("rogue");
  });

  test("I29: a non-local VlmProvider cannot describe without a model-class row", async () => {
    // The decorator, not a call site, is the appender — so this holds for callers written later.
    // `read()`, not a bare relative `Bun.file("packages/...")`: CI's coverage job `cd`s into
    // `packages/gateway` before running `bun test`, so a cwd-relative path ENOENTs there while
    // resolving fine from the repo root. That is why this helper exists.
    const src = await read("packages/gateway/src/egress/vlm-egress.ts");
    // Append precedes delegation, and the append failure path throws rather than continuing.
    // Anchored on the CALL (`appendEgressEntry(db`), matching the precedent this file already
    // uses for `recordAgentBriefEgress(ctx.db` — a bare `indexOf("appendEgressEntry")` would
    // match the IMPORT statement near the top of the file instead, which sits before every
    // ordering regardless of where the call itself moved, making the assertion pass even if the
    // decorator delegated first and appended after.
    const appendAt = src.indexOf("appendEgressEntry(db");
    const delegateAt = src.indexOf("provider.describe(input)");
    expect(appendAt).toBeGreaterThan(-1);
    expect(delegateAt).toBeGreaterThan(appendAt);
    expect(src).toContain("throw new EgressAppendFailedError");
    // Locality is DERIVED, never a parameter (I34).
    expect(src).toContain("if (provider.isLocal)");
    expect(src).not.toMatch(/\bisLocal\s*:\s*boolean\s*[,)]/);
  });
});
