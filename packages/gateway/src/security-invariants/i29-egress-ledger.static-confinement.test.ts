import { describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";
import { checkAgentEmitterImportConfinement } from "../../../../scripts/structure-audit/check-nimbus-invariants.ts";
import { REPO_ROOT, read } from "../../test/helpers/security-invariants.ts";
import { COVERAGE_CLASSES, THIS_BINARY_COVERAGE } from "../egress/egress-coverage.ts";
import { EGRESS_SOURCE_TYPES, MARKER_SOURCE_TYPES } from "../egress/egress-source-type.ts";

describe("I29 — egress-ledger completeness over the executor chokepoint", () => {
  test("D22 confines connectors.dispatch to executor.ts, the egress append to egress/*, the agent brief append to agents-rpc.ts, emitter imports to agents-rpc.ts, and registerRoute to llm/registry.ts", async () => {
    const audit = await read("scripts/structure-audit/check-nimbus-invariants.ts");
    expect(audit).toContain("D22-connectors-dispatch");
    expect(audit).toContain("D22-egress-append");
    expect(audit).toContain("D22-agent-brief-egress");
    expect(audit).toContain("D22-agent-emitter-import");
    // (e) — the route-table chokepoint. Unlike (a), this one does NOT rest on its own name alone:
    // the "checker actually rejects an unwrapped route registration" test below drives
    // `checkEgressChokepointConfinement` directly, so a deleted rule body fails there too.
    expect(audit).toContain("D22-register-route");

    // The five assertions above are string-presence checks, and all five of those strings are
    // `rule:` literals INSIDE the check functions — so they scan for a token that lives in the
    // definition being scanned for. Deleting the `run()` block that INVOKES the checks leaves
    // every one of them green while `audit:invariants` stops executing D22 entirely.
    //
    // Rules (b), (c) and (e) survive that by luck or by design: (b) and (c) each have an
    // independent tree-scan further down this file, and (e) is driven directly through
    // `checkEgressChokepointConfinement` by the "rejects an unwrapped route registration" test.
    // Rule (a), the `connectors.dispatch` confinement, has none — so its only enforcement is
    // the invocation, and its only assertion was the presence of its own name.
    //
    // Same wiring shape as the scan-floor assertion in the audit script's own suite: prove the
    // function is CALLED, not merely that it exists.
    // Assert the INDEX, not the slice. `indexOf` returning -1 makes `slice(-1)` the last character
    // of the file — non-empty, so `expect(runBody).not.toBe("")` passes and the failure that
    // follows reads as "the invocation is missing" when the real cause is that `run` was renamed
    // or removed.
    const runAt = audit.indexOf("async function run(");
    expect(runAt).toBeGreaterThan(-1);
    const runBody = audit.slice(runAt);
    for (const invocation of [
      "checkEgressChokepointConfinement(files)",
      "checkAgentEmitterImportConfinement(files)",
      // D10-wrap-spec is per-SITE as of #1219, which makes its invocation worth pinning too:
      // it is the only thing standing between a dropped `wrap(` and an unsandboxed MCP child.
      "checkWrapServerSpecInvariant(files)",
    ]) {
      expect(runBody).toContain(invocation);
    }
  });

  test("D22(d): the emitter-import rule flags ALL THREE module-resolution forms", async () => {
    // Rule (c) pins the CALLER of the appender, which catches a second file ACQUIRING the appender
    // — but not a second file that serves a brief WITHOUT calling it. That path spells nothing (c)
    // matches: it would append no row, serve the brief, and leave audit:invariants green. This file
    // predicted that gap in prose before it was closed; rule (d) closes it.
    //
    // Both forms are required. A static-only regex is defeated by the one-character change from
    // `import x from "…"` to `await import("…")` — a bypass hiding in plain sight, and the reason
    // this asserts the two constants exist rather than trusting one pattern to cover both.
    const audit = await read("scripts/structure-audit/check-nimbus-invariants.ts");
    expect(audit).toContain("D22_EMITTER_STATIC_RE");
    expect(audit).toContain("D22_EMITTER_DYNAMIC_RE");
    // `require` is the third spelling, and Bun honours it from a .ts module — a rule matching only
    // the two `import` forms reported green while that door stood open.
    expect(audit).toContain("D22_EMITTER_REQUIRE_RE");

    // ...and the rule is exercised, not merely declared. A name-presence assertion passes for a
    // regex that is defined and never wired into the check, which is exactly the state this rule
    // was in before the `require` gap was closed. Each form is planted and the audit must flag it.
    for (const contents of [
      'import { emitWhyBrief } from "../agents/why.ts";',
      'const m = await import("../agents/why.ts");',
      'const m = require("../agents/why.ts");',
    ]) {
      const violations = checkAgentEmitterImportConfinement([
        { relPath: "packages/gateway/src/ipc/http-server.ts", contents: `${contents}\n` },
      ]);
      expect({ contents, flagged: violations.map((v) => v.rule) }).toEqual({
        contents,
        flagged: ["D22-agent-emitter-import"],
      });
    }
    // The negative control: the allowed door and the excluded `_lib` path must NOT be flagged, or
    // the loop above would pass for a rule that simply rejects everything.
    expect(
      checkAgentEmitterImportConfinement([
        {
          relPath: "packages/gateway/src/ipc/agents-rpc.ts",
          contents: 'import { emitWhyBrief } from "../agents/why.ts";\n',
        },
        {
          relPath: "packages/gateway/src/federation/peer-fanout.ts",
          contents: 'import type { GapNote } from "../agents/_lib/findings.ts";\n',
        },
      ]),
    ).toEqual([]);
    expect(audit).toContain("checkAgentEmitterImportConfinement");
  });

  test("D22(d): agents/_lib re-exports no emitter — the gap the import regex cannot see", async () => {
    // A regex over import SPECIFIERS does not follow re-export chains. Were an emitter re-exported
    // through `agents/_lib/`, a file could import it from the EXCLUDED path and rule (d) would miss
    // — the same shape as D22's recorded wrapper/façade limit. That gap is closed by ASSERTION
    // here, not by trusting the import rule to cover something it structurally cannot.
    //
    // Resolved from REPO_ROOT (which derives from this helper's own location), never the process CWD: a
    // CWD-relative read passes from the repo root and throws ENOENT under CI's sharded runner,
    // which is how a guard ends up dead in the only place it has to work.
    const libDir = resolve(REPO_ROOT, "packages/gateway/src/agents/_lib");
    const entries = await readdir(libDir);
    const offenders: string[] = [];
    for (const f of entries) {
      if (!f.endsWith(".ts") || f.endsWith(".test.ts")) continue;
      const src = await readFile(resolve(libDir, f), "utf8");
      // Any re-export whose specifier climbs out of _lib and back into agents/ itself.
      if (/export\s[^;]*from\s+["'`]\.\.\/[A-Za-z][\w-]*\.ts["'`]/.test(src)) offenders.push(f);
    }
    expect(offenders).toEqual([]);
    // Guard the guard: if the directory scan finds nothing, the assertion above is vacuous.
    expect(entries.filter((f) => f.endsWith(".ts")).length).toBeGreaterThan(5);
  });

  test("I29: the D22 comment does not claim totality it cannot enforce", async () => {
    // D22 matches a literal string; it cannot see `inner.dispatch(action)`. Claiming otherwise is
    // the defect Phase 1 fixes — a label that leads its mechanism.
    const src = await read("scripts/structure-audit/check-nimbus-invariants.ts");
    expect(src).not.toContain("no escape hatch");
    expect(src).toContain("matches the literal string");
  });

  test("appendEgressEntry( is called only from files under packages/gateway/src/egress/", async () => {
    // A source scan of the CALL form, not the bare identifier: matching `appendEgressEntry\(`
    // (with the open paren) means an import (`import { appendEgressEntry } from ...`) or a
    // comment mentioning the name cannot satisfy — or falsely trip — this guard. Only an actual
    // invocation counts. Scans production `.ts` AND `.tsx` (fix 4 — `packages/gateway/src` has no
    // `.tsx` today, so this is forward-looking hardening; without it, a future `appendEgressEntry(`
    // call in a production `.tsx` outside `egress/` would silently bypass this guard by extension
    // alone) and excludes `.test.ts`/`.test.tsx`. The relative path is derived via `relative()` +
    // `sep` from `node:path` rather than manual slicing/backslash normalization, so it holds up
    // across platforms. Mirrors the production D22 static audit's scope
    // (`checkEgressChokepointConfinement` in check-nimbus-invariants.ts), which also exempts
    // test files — egress-adjacent tests (e.g. `ipc/egress-rpc.test.ts`) legitimately call
    // it directly to seed fixture rows.
    const dir = resolve(REPO_ROOT, "packages/gateway/src");
    const entries = await readdir(dir, { recursive: true, withFileTypes: true });
    const offenders: string[] = [];
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const isSourceFile = entry.name.endsWith(".ts") || entry.name.endsWith(".tsx");
      const isTestFile = entry.name.endsWith(".test.ts") || entry.name.endsWith(".test.tsx");
      if (!isSourceFile || isTestFile) continue;
      const parentDir = "path" in entry && typeof entry.path === "string" ? entry.path : dir;
      const abs = resolve(parentDir, entry.name);
      const relFromGatewaySrc = relative(dir, abs).split(sep).join("/");
      const contents = await readFile(abs, "utf8");
      if (contents.includes("appendEgressEntry(") && !relFromGatewaySrc.startsWith("egress/")) {
        offenders.push(relFromGatewaySrc);
      }
    }
    expect(offenders).toEqual([]);
  });

  test("I29/D22(c): recordAgentBriefEgress is named by exactly two production files", async () => {
    // The MCP brief chokepoint is TOTAL only if the appender has one caller. Scanned the same way
    // as the `appendEgressEntry(` guard above — a `readdir` walk of production `.ts`/`.tsx` under
    // `packages/gateway/src`, with `relative()` + `sep` so the paths hold up on every platform —
    // rather than shelling out to `rg`, which is not guaranteed present on a CI runner.
    //
    // The BARE identifier is matched, not the call form: a file that merely imports the appender
    // has already acquired the capability. That is the same regex the production D22 rule (c)
    // uses, with ONE deliberate difference — the static audit strips comments first, this scan
    // does not. So naming the appender in a doc comment elsewhere fails HERE and not there. That
    // asymmetry is the conservative direction and is kept on purpose (it also keeps this guard
    // free of a comment-stripper of its own to drift); refer to the module path
    // `egress/agent-brief-egress.ts` in prose rather than the bare symbol.
    const dir = resolve(REPO_ROOT, "packages/gateway/src");
    const entries = await readdir(dir, { recursive: true, withFileTypes: true });
    const namers: string[] = [];
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const isSourceFile = entry.name.endsWith(".ts") || entry.name.endsWith(".tsx");
      const isTestFile = entry.name.endsWith(".test.ts") || entry.name.endsWith(".test.tsx");
      if (!isSourceFile || isTestFile) continue;
      const parentDir = "path" in entry && typeof entry.path === "string" ? entry.path : dir;
      const abs = resolve(parentDir, entry.name);
      const contents = await readFile(abs, "utf8");
      if (contents.includes("recordAgentBriefEgress")) {
        namers.push(relative(dir, abs).split(sep).join("/"));
      }
    }
    expect(namers.sort()).toEqual(["egress/agent-brief-egress.ts", "ipc/agents-rpc.ts"]);
  });

  test("I29: the MCP brief append runs BEFORE the dispatch and is not swallowed", async () => {
    // Ordering and the absence of a try/catch are the whole property: an append that runs after
    // the handler, or one whose failure is caught, records a brief that has already been served.
    //
    // The scanned region runs from the FUNCTION HEADER to the dispatch, not from the append to the
    // dispatch. An append-to-dispatch window plus a `catch` check was evadable twice over: a `try
    // {` opened before the append with its `catch` placed after the dispatch sits entirely outside
    // such a window at both ends, so neither the opener nor the handler is ever looked at. Widening
    // the region is what makes the added `try` assertion bite; the `try` assertion alone on the
    // narrow window would have proved nothing.
    const src = await read("packages/gateway/src/ipc/agents-rpc.ts");
    const fnAt = src.indexOf("export async function dispatchAgentsRpc(");
    const appendAt = src.indexOf("recordAgentBriefEgress(ctx.db");
    const dispatchAt = src.indexOf("dispatchByMethod<AgentsRpcContext>");
    expect(fnAt).toBeGreaterThan(-1);
    expect(appendAt).toBeGreaterThan(-1);
    expect(dispatchAt).toBeGreaterThan(-1);
    expect(fnAt).toBeLessThan(appendAt);
    expect(appendAt).toBeLessThan(dispatchAt);
    const guardedRegion = src.slice(fnAt, dispatchAt);
    expect(guardedRegion).not.toContain("catch");
    expect(guardedRegion).not.toContain("try");
    // The ledgered set is the SERVED set: the append is gated on membership of the handler map the
    // dispatch itself consumes, never on the `agents.` namespace prefix. Prefix-gating appended an
    // `authorized` row for an unrecognised method that then failed -32601, so `nimbus prove`
    // over-counted, and it admitted an unbounded caller-controlled `method` into a hashed,
    // append-only column (`payload_summary` is capped at 256 bytes; `method` is not).
    expect(guardedRegion).toContain("Object.hasOwn(AGENTS_RPC_HANDLERS, method)");
    expect(guardedRegion).not.toContain('method.startsWith("agents.")');
    // The caller kind is server-derived (`ctx.caller`), never read out of the RPC params. The
    // condition is a lookup over a TOTAL map rather than an equality on one transport, so a new
    // client kind is a compile error rather than a silently unledgered surface — see
    // egress/egress-bearing-kinds.ts.
    expect(src).toContain("egressSourceTypeForClientKind(ctx.caller?.kind)");
    // ...and the kind is never reconstructed from the payload. Asserted as an absence because the
    // presence check above would still pass if a params-derived fallback were added beside it.
    expect(src).not.toMatch(/params\s*\.\s*kind/);
    expect(src).not.toMatch(/\bp\.kind\b/);
  });

  test("I29: COVERAGE_CLASSES is exactly the non-marker source types", () => {
    // The two lists are separate declarations, so a tenth source type can land in one and not the
    // other. That mismatch is silent: an egress-bearing class with no coverage entry is never
    // claimed and never noticed. This is the assertion that makes adding a class a deliberate act.
    // Compared as plain strings: the two arrays have different (deliberately non-overlapping)
    // literal-union element types, so `toEqual` would not typecheck on the narrow types.
    const nonMarker: string[] = EGRESS_SOURCE_TYPES.filter((t) => !MARKER_SOURCE_TYPES.has(t));
    const classes: string[] = [...COVERAGE_CLASSES];
    expect(classes.sort()).toEqual(nonMarker.sort());
  });

  test("I29: every coverage class claiming non-none has a landed appender", () => {
    // `mcp` and `http` are per-call because recordAgentBriefEgress serves BOTH transports and its
    // dispatcher condition ships in the same commit as this claim. `sync` is now `per-run`: BOTH of
    // its injection seams (`sync/scheduler.ts`'s `appendSyncEgress`, `sync/targeted-fetch.ts`'s
    // `appendEgress`) are wired in the same commit as this raise — `platform/assemble.ts`'s only
    // production `new SyncScheduler(...)` passes `appendSyncEgress`, and `http-sidecar-boot.ts`'s
    // `buildTargetedFetchItem` is the sole builder of `targetedFetch`'s deps (shared by the HTTP route
    // and `items.fetch`; see i29-items-fetch-egress.test.ts) — both closures around ONE appender, `recordSyncEgress`.
    // `per-run`, not `per-call`, because the scheduler side appends ONE row per paginated run (many upstream calls), the weaker of the two shapes this class actually backs.
    // (A THIRD closure around the same appender landed in a later commit than this raise, and
    // serves TWO more callers: `multimodal/cloud-url-resolver.ts`'s append before the credentialed
    // byte-URL resolve round-trip and `multimodal/cloud-bytes.ts`'s per-attempt cloud byte-fetch
    // append. A later commit added a FIFTH caller directly, with no closure of its own:
    // `ipc/connector-rpc-handlers/auth-verify.ts`'s `verifyBeforeStoreWithScopes`, before the pre-store
    // credential probe — so the class has FIVE callers behind one appender. None changes the
    // `per-run` granularity, since none is weaker than the scheduler's already-weakest shape.)
    // `model` is now the FIFTH non-`none` class, backed by FOUR appenders: the route-table
    // provider wrapper (`egress/model-egress.ts`'s `wrapLedgeredProvider`, applied at
    // `LlmRegistry.addRoute`, covering `LlmRouter.generate`/`generateMarkdown`/every
    // `selectProvider()` caller — synthesis among them, via `agents/_lib/synthesis-llm.ts` under
    // `[agents] synthesis = "local"` or `"allow-remote"`, reached in production from
    // `ipc/server/dispatchers.ts` and `agent-runs/agent-http-invoke.ts`'s
    // `buildAgentSynthesisRunner`); the Mastra engine agent (`egress/mastra-model-egress.ts`'s
    // `wrapLedgeredMastraModel`, since that agent resolves its model through `@mastra/core` outside
    // the route table entirely); remote embeddings (`egress/embedding-egress.ts`'s
    // `wrapLedgeredEmbedder`, applied at each of the embedding pipeline's three construction sites);
    // and vision (`egress/vlm-egress.ts`'s `wrapLedgeredVlm`, the same decorator shape applied to a
    // `VlmProvider` — confined to its own file plus `multimodal/build-media-pass-deps.ts` by static
    // D22(g), with no remote `VlmProvider` constructed yet in production, so this appender ships
    // before the caller that will exercise it, same as the other three did in their turn).
    // The local-vs-remote split is enforced INSIDE each wrapper — derived from `provider.isLocal` /
    // the embedder's own locality, never a caller-supplied boolean — so a wiring mistake at a call
    // site cannot fabricate a `model` row for a local generation, embed, or vision describe. It is
    // `per-call` over all four, and the class still carries no NAMED exclusion: a local provider, a
    // locally-run Mastra model, a local embedder (MiniLM), or a local VLM (Ollama) each append
    // nothing by design, not as a gap — that is the bound that survives, not a claim that no vector,
    // prompt, or image can ever leave unrecorded.
    // `chatops` is now the SIXTH non-`none` class, per-call, and unlike `mcp`/`http` it is NOT
    // narrower than its name: its appender (`egress/chatops-egress.ts`'s `buildLedgeredChatPosts`)
    // decorates the single `post` closure that every chat consumer shares, so one row is appended
    // per outbound post regardless of which consumer sent it.
    // `browser` is the SEVENTH non-`none` class, `per-run`, RAISED in the same commit as its
    // production caller — `computer-use/cu-lanes/browser.ts`'s `openBrowserLane`, which wraps the
    // CDP-backed context it constructs and enables `Fetch` interception THROUGH the wrapper, so
    // every request is decided and ledgered before it is allowed to proceed. `per-run` rather than
    // `per-call`: one row per (destination origin, verdict) pair, so a row can stand for many
    // requests to that origin. This entry was raised ONCE before, early and wrongly — on the
    // reasoning that the appender's own commit would follow immediately, which it did not, because
    // the driver task was re-planned mid-slice — and was restored to `none` until a caller existed.
    // That caller now exists and is pinned by the D26(c) test in the I35 block below.
    // `tool` is the EIGHTH non-`none` class, `per-call`, RAISED in the same commit that gave
    // `recordToolEgress` its production caller — `toolgen/toolgen-broker.ts`'s brokered-fetch
    // handler, wired onto the spawned tool's stdio protocol by `toolgen-client.ts`'s
    // `spawnGeneratedTool`. Per this file's own rule, never ahead of that landing (I39).
    // `registry` (NINTH, `per-call`), `iac_cost` (TENTH, `per-run`, Phase 8 S5c) and `clip_fetch`
    // (ELEVENTH, `per-call`) were each RAISED in the commit that gave their appender its one
    // production caller: `registry-fetch.ts` (D22(h)), `connectors/lazy-mesh/iac-cost-runner.ts`
    // (D22 iac-cost), `clips/pdf/pdf-fetch.ts` (D22 clip-fetch).
    // `peer`/`session` stay `none` until THEIR appenders land — raising an entry without a landed
    // appender behind it is a review moment, not a test to re-bank. (An earlier version of this
    // comment pointed to an `EgressCompleteness.tier` note removed in #1057.)
    const claimed = COVERAGE_CLASSES.filter((c) => THIS_BINARY_COVERAGE[c] !== "none");
    expect([...claimed].sort()).toEqual([
      "browser",
      "chatops",
      "clip_fetch",
      "http",
      "iac_cost",
      "mcp",
      "model",
      "registry",
      "sync",
      "task",
      "tool",
    ]);
  });
});
