import { describe, expect, test } from "bun:test";
import {
  checkChatopsReplySurfaceInvariant,
  checkChatopsUnwrappedPost,
  checkConnectorSpawnIsHidden,
  checkRunConfinedConfinement,
  checkSyncContextNoRawHandles,
} from "./check-nimbus-invariants.ts";
import { iterateSourceFiles } from "./lib.ts";

describe("D23 — runConfined confinement (I33)", () => {
  const GATE = "packages/gateway/src/exec/exec-gate.ts";
  const RUN = "packages/gateway/src/exec/exec-run.ts";

  test("flags a runConfined call outside the exec gate", () => {
    const v = checkRunConfinedConfinement([
      {
        relPath: "packages/gateway/src/ipc/some-rpc.ts",
        contents: `const r = await runConfined(runner, cmd, args, opts);`,
      },
    ]);
    expect(v.some((x) => x.rule === "D23-runconfined-callsite")).toBe(true);
  });

  test("allows the gate and the definition file", () => {
    const v = checkRunConfinedConfinement([
      { relPath: GATE, contents: `const result = await runConfined(deps.runner, cmd, args, {});` },
      { relPath: RUN, contents: `export function runConfined(runner, cmd, args, opts) {}` },
    ]);
    expect(v).toHaveLength(0);
  });

  test("ignores .test.ts files", () => {
    const v = checkRunConfinedConfinement([
      {
        relPath: "packages/gateway/src/exec/exec-run.test.ts",
        contents: `const p = runConfined(fakeRunner(child), "bun", [], BASE);`,
      },
    ]);
    expect(v).toHaveLength(0);
  });

  test("does not flag a mere mention in a comment", () => {
    const v = checkRunConfinedConfinement([
      {
        relPath: "packages/gateway/src/engine/executor.ts",
        contents: `// see runConfined(...) for the confined-spawn path\nconst x = 1;`,
      },
    ]);
    expect(v).toHaveLength(0);
  });
});

describe("D24 — a syncable cannot reach a raw vault or db handle", () => {
  const syncable = (contents: string) => [
    { relPath: "packages/gateway/src/connectors/evil-sync.ts", contents },
  ];

  test("flags ctx.vault in a syncable", () => {
    const v = checkSyncContextNoRawHandles(syncable('const t = ctx.vault.get("slack.token");\n'));
    expect(v.map((x) => x.rule)).toEqual(["sync-context-no-raw-handles"]);
  });

  test("flags ctx.db in a syncable", () => {
    expect(checkSyncContextNoRawHandles(syncable("ctx.db.query('SELECT 1');\n"))).toHaveLength(1);
  });

  test("a capability call is clean", () => {
    expect(checkSyncContextNoRawHandles(syncable('await ctx.getSecret("api_token");\n'))).toEqual(
      [],
    );
  });

  test("lazy-mesh is out of scope — it holds a real vault by design", () => {
    const v = checkSyncContextNoRawHandles([
      {
        relPath: "packages/gateway/src/connectors/lazy-mesh/credential-orchestration.ts",
        contents: 'const t = ctx.vault.get("figma.team_id");\n',
      },
    ]);
    expect(v).toEqual([]);
  });

  test("the capability factory itself is exempt — it is what holds the handles", () => {
    const v = checkSyncContextNoRawHandles([
      {
        relPath: "packages/gateway/src/sync/sync-capabilities.ts",
        contents: "readConnectorSecret(deps.vault, serviceId, keyName);\nctx.db;\n",
      },
    ]);
    expect(v).toEqual([]);
  });

  test("no syncable in the real repository reaches a handle", async () => {
    // The fixtures above prove the rule can fire; this proves the repository satisfies it.
    const files: { relPath: string; contents: string }[] = [];
    for await (const f of iterateSourceFiles()) {
      files.push({ relPath: f.relPath, contents: f.contents });
    }
    expect(checkSyncContextNoRawHandles(files)).toEqual([]);
  });
});

describe("D25 — a connector cannot spawn without windowsHide", () => {
  const syncable = (contents: string) => [
    { relPath: "packages/gateway/src/connectors/evil-sync.ts", contents },
  ];

  test("flags a plain Bun.spawn in a connector", () => {
    const v = checkConnectorSpawnIsHidden(syncable('Bun.spawn(["aws", "s3", "ls"]);\n'));
    expect(v.map((x) => x.rule)).toEqual(["connector-spawn-must-be-hidden"]);
    expect(v[0]?.line).toBe(1);
  });

  test("flags a Bun.spawn SPLIT ACROSS LINES", () => {
    // The rule scanned line by line at first. `Bun` on one line and `.spawn` on the next is
    // valid TypeScript that matches NEITHER line, so an unhidden spawn slipped through while
    // the audit stayed green — the failure mode a guard must not have.
    const v = checkConnectorSpawnIsHidden(syncable('const p = Bun\n  .spawn(["aws"]);\n'));
    expect(v).toHaveLength(1);
    // Reported against the line the match STARTS on, derived from the offset.
    expect(v[0]?.line).toBe(1);
  });

  test("reports the correct line for a spawn further down the file", () => {
    const src = `${"const a = 1;\n".repeat(9)}Bun.spawn(["aws"]);\n`;
    expect(checkConnectorSpawnIsHidden(syncable(src))[0]?.line).toBe(10);
  });

  test("a commented-out Bun.spawn is not flagged", () => {
    // `stripComments` runs first, which is also what keeps this file's own explanatory
    // comments about `Bun.spawn` from tripping the rule.
    expect(
      checkConnectorSpawnIsHidden(
        syncable('// Bun.spawn is forbidden here\nspawnCapture(["aws"]);\n'),
      ),
    ).toEqual([]);
  });

  test("spawnCapture is clean", () => {
    expect(checkConnectorSpawnIsHidden(syncable('await spawnCapture(["aws"]);\n'))).toEqual([]);
  });

  test("the two injected-seam files stay exempt, and lazy-mesh is out of scope", () => {
    const files = [
      {
        relPath: "packages/gateway/src/connectors/blame-index-sync.ts",
        contents: "Bun.spawn(x);\n",
      },
      {
        relPath: "packages/gateway/src/connectors/filesystem-v2-sync/git.ts",
        contents: "Bun.spawn(x);\n",
      },
      {
        relPath: "packages/gateway/src/connectors/lazy-mesh/runner.ts",
        contents: "Bun.spawn(x);\n",
      },
      { relPath: "packages/gateway/src/connectors/evil-sync.test.ts", contents: "Bun.spawn(x);\n" },
    ];
    expect(checkConnectorSpawnIsHidden(files)).toEqual([]);
  });
});

describe("D17-chatops-unwrapped-post — buildConnectorPost may only appear as an argument to buildLedgeredChatPosts", () => {
  test("D17 rejects a buildConnectorPost call that is not an argument to buildLedgeredChatPosts", () => {
    const v = checkChatopsUnwrappedPost([
      {
        relPath: "packages/gateway/src/chatops/chatops-boot.ts",
        contents: "const post = buildConnectorPost(runTool, fn);\n",
      },
    ]);
    expect(v.map((x) => x.rule)).toEqual(["D17-chatops-unwrapped-post"]);
  });

  test("D17 accepts the inline form", () => {
    const v = checkChatopsUnwrappedPost([
      {
        relPath: "packages/gateway/src/chatops/chatops-boot.ts",
        contents:
          "const posts = buildLedgeredChatPosts(db, buildConnectorPost(runTool, fn), salt);\n",
      },
    ]);
    expect(v).toEqual([]);
  });

  // THE TEST THAT MATTERS. A file-level "does this file contain a wrapped call?" early-return
  // skips the whole file when BOTH forms are present -- and the one file that legitimately
  // contains a wrapped call is `chatops-boot.ts`, i.e. exactly the file where an added unwrapped
  // call would be invisible. Counting the two tokens does not fix it either: a wrapped call whose
  // argument is something else keeps the counts equal while the bypass survives.
  // A `(` inside a REGEX body survives `stripStringLiterals` (its documented known limitation),
  // so the wrapper's paren depth never closes. The span must then be DROPPED, not stretched to
  // end-of-statement -- stretching it would swallow the later raw call and pass it as wrapped,
  // which is a silent false negative in the one guard meant to catch an unledgered post.
  test("D17 does not let an unclosed span (regex paren) launder a later raw call", () => {
    const v = checkChatopsUnwrappedPost([
      {
        relPath: "packages/gateway/src/chatops/chatops-boot.ts",
        contents:
          "const posts = buildLedgeredChatPosts(db, /[(]/, buildConnectorPost(a, b), salt), " +
          "sneaky = buildConnectorPost(c, d);\n",
      },
    ]);
    expect(v.length).toBeGreaterThan(0);
    expect(v[0]?.rule).toBe("D17-chatops-unwrapped-post");
  });

  test("D17 catches an unwrapped call in a file that ALSO has a wrapped one", () => {
    const v = checkChatopsUnwrappedPost([
      {
        relPath: "packages/gateway/src/chatops/chatops-boot.ts",
        contents:
          "const posts = buildLedgeredChatPosts(db, buildConnectorPost(runTool, fn), salt);\n" +
          "const sneaky = buildConnectorPost(runTool, fn);\n",
      },
    ]);
    expect(v.length).toBe(1);
    expect(v[0]?.line).toBe(2);
  });

  test("D17 catches a wrapper call whose argument is NOT buildConnectorPost", () => {
    // Proves per-file token COUNTING is defeated here: both tokens appear once (1 wrapper, 1
    // post), so a count-based check would see balanced totals and pass this. It does not exercise
    // the within-statement positional-pairing logic above -- both calls here are separate
    // `;`-terminated statements, so plain per-statement scoping already catches the second one on
    // its own. A single statement that interleaves a wrapper and an unwrapped call in a passing
    // order is the brief's explicitly accepted residual bound (a lexical guard, not a parser) and
    // is deliberately not tested here.
    const v = checkChatopsUnwrappedPost([
      {
        relPath: "packages/gateway/src/chatops/chatops-boot.ts",
        contents:
          "const posts = buildLedgeredChatPosts(db, somethingElse, salt);\n" +
          "const post = buildConnectorPost(runTool, fn);\n",
      },
    ]);
    expect(v.length).toBe(1);
  });

  // Regression: ordinal/positional pairing (the Nth post pairs with the Nth wrapper) let a
  // comma-separated declaration with TWO wrapped calls plus ONE raw call through — the raw call's
  // ordinal happened to line up with the SECOND wrapper, which had already closed its own
  // parenthesis span earlier in the statement, so the raw call "paired" with a wrapper it sat
  // entirely outside of. Direct containment must reject the raw call regardless of where it falls
  // relative to an unrelated, already-closed wrapper call earlier in the same statement.
  test("D17 rejects a raw call that ordinally lines up with an unrelated, already-closed wrapper (two wrapped + one raw in one statement)", () => {
    const v = checkChatopsUnwrappedPost([
      {
        relPath: "packages/gateway/src/chatops/chatops-boot.ts",
        contents:
          "const a = buildLedgeredChatPosts(db, buildConnectorPost(runTool, fn), salt1)," +
          " c = buildLedgeredChatPosts(db, somethingElse, salt2)," +
          " sneaky = buildConnectorPost(runTool, fn);\n",
      },
    ]);
    expect(v.map((x) => x.rule)).toEqual(["D17-chatops-unwrapped-post"]);
  });

  // Regression: a `;` INSIDE a string-literal argument must not fragment one statement into two.
  // Before stripStringLiterals was composed in, `stripComments` alone left the `;def"` fragment
  // live, so `.split(";")` cut this single correctly-wrapped call into two segments -- the wrapper
  // token landed in the first segment and the buildConnectorPost( call landed in the second with
  // no wrapper visible there, a false positive on code that is correct.
  test("D17 does not fragment a statement on a semicolon inside a string literal", () => {
    const v = checkChatopsUnwrappedPost([
      {
        relPath: "packages/gateway/src/chatops/chatops-boot.ts",
        contents:
          'const posts = buildLedgeredChatPosts(db, "abc;def", buildConnectorPost(runTool, fn), salt);\n',
      },
    ]);
    expect(v).toEqual([]);
  });
});

describe("D17 (Phase 9.7 D0c) — the confirmation modal opener", () => {
  const boot = "packages/gateway/src/chatops/chatops-boot.ts";

  test("D17 rejects the slack_views_open literal outside the transport", () => {
    const v = checkChatopsReplySurfaceInvariant([
      { relPath: boot, contents: 'await runTool("slack", "slack_views_open", { view });\n' },
    ]);
    expect(v.map((x) => x.rule)).toEqual(["D17-chatops-reply-surface"]);
  });

  test("D17 allows the slack_views_open literal inside the transport", () => {
    const v = checkChatopsReplySurfaceInvariant([
      {
        relPath: "packages/gateway/src/chatops/transport/connector-post.ts",
        contents: 'const SLACK_VIEWS_OPEN = "slack_views_open";\n',
      },
    ]);
    expect(v).toEqual([]);
  });

  test("D17 rejects a buildConnectorViewsOpen call bound to a name", () => {
    const v = checkChatopsUnwrappedPost([
      { relPath: boot, contents: "const open = buildConnectorViewsOpen(runTool);\n" },
    ]);
    expect(v.map((x) => x.rule)).toEqual(["D17-chatops-unwrapped-post"]);
  });

  test("D17 accepts buildConnectorViewsOpen inline in buildLedgeredConfirmModal", () => {
    const v = checkChatopsUnwrappedPost([
      {
        relPath: boot,
        contents:
          "const posts = buildLedgeredChatPosts(db, buildConnectorPost(runTool, fn), salt);\n" +
          "const modal = buildLedgeredConfirmModal(db, buildConnectorViewsOpen(runTool), salt);\n",
      },
    ]);
    expect(v).toEqual([]);
  });

  test("D17 rejects a modal opener wrapped by the chat-post ledger (the wrong wrapper)", () => {
    const v = checkChatopsUnwrappedPost([
      {
        relPath: boot,
        contents:
          "const posts = buildLedgeredChatPosts(db, buildConnectorViewsOpen(runTool), salt);\n",
      },
    ]);
    expect(v.map((x) => x.rule)).toEqual(["D17-chatops-unwrapped-post"]);
  });

  test("D17 rejects a chat post wrapped by the modal ledger (the wrong wrapper)", () => {
    const v = checkChatopsUnwrappedPost([
      {
        relPath: boot,
        contents:
          "const modal = buildLedgeredConfirmModal(db, buildConnectorPost(runTool, fn), salt);\n",
      },
    ]);
    expect(v.map((x) => x.rule)).toEqual(["D17-chatops-unwrapped-post"]);
  });

  test("D17 catches an unwrapped modal opener in a file that also has a wrapped one", () => {
    const v = checkChatopsUnwrappedPost([
      {
        relPath: boot,
        contents:
          "const modal = buildLedgeredConfirmModal(db, buildConnectorViewsOpen(runTool), salt);\n" +
          "const sneaky = buildConnectorViewsOpen(runTool);\n",
      },
    ]);
    expect(v.length).toBe(1);
    expect(v[0]?.line).toBe(2);
  });
});
