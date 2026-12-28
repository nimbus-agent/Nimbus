import { describe, expect, test } from "bun:test";
import {
  checkActuationConfinement,
  checkComputerUseBindingConfinement,
  checkDriverImportConfinement,
  checkMediaGrantStoreConfinement,
  checkRemoteVlmConfinement,
  type FileEntry,
} from "./check-nimbus-invariants.ts";

describe("D26 — computer-use actuation confinement", () => {
  const file = (relPath: string, contents: string): FileEntry => ({ relPath, contents });

  test("D26(a) flags performActuation called outside the gate", () => {
    const v = checkActuationConfinement([
      file("packages/gateway/src/agents/rogue.ts", "await performActuation(lane, req);"),
    ]);
    expect(v.length).toBe(1);
    expect(v[0]?.rule).toBe("D26-actuation-callsite");
  });

  test("D26(a) allows the gate and the definition file", () => {
    expect(
      checkActuationConfinement([
        file("packages/gateway/src/computer-use/cu-gate.ts", "await performActuation(lane, req);"),
        file(
          "packages/gateway/src/computer-use/cu-actuate.ts",
          "export async function performActuation(",
        ),
      ]),
    ).toEqual([]);
  });

  test("D26(a) flags an ALIASED import used to bypass the call-text scan", () => {
    // Review finding: `import { performActuation as invoke }` followed by `invoke(lane, req)`
    // contains no `performActuation(` call-shaped text anywhere -- a call-text-only scan stays
    // silent while a second, unauthorized path to the host exists. Closed at the import: the
    // symbol may not even ENTER SCOPE outside the gate, under any local name.
    const v = checkActuationConfinement([
      file(
        "packages/gateway/src/agents/rogue.ts",
        [
          'import { performActuation as invoke } from "../computer-use/cu-actuate.ts";',
          "await invoke(lane, req);",
        ].join("\n"),
      ),
    ]);
    expect(v.length).toBe(1);
    expect(v[0]?.rule).toBe("D26-actuation-import");
    expect(v[0]?.snippet).toContain("performActuation as invoke");
  });

  test("D26(a) still flags a direct INVOCATION inside cu-actuate.ts itself, not just its declaration", () => {
    // Review finding: the earlier shape allow-listed the WHOLE `cu-actuate.ts` file, so a second,
    // illegitimate direct call added anywhere in that file (below the real declaration) went
    // undetected. Only the declaration line is exempt now — a call-shaped line elsewhere in the
    // same file must still be flagged.
    const v = checkActuationConfinement([
      file(
        "packages/gateway/src/computer-use/cu-actuate.ts",
        [
          "export async function performActuation(",
          "  lane,",
          "  req,",
          ") {",
          "  return null;",
          "}",
          "",
          "// a second, illegitimate direct call bypassing the gate entirely",
          "await performActuation(lane, req);",
        ].join("\n"),
      ),
    ]);
    expect(v.length).toBe(1);
    expect(v[0]?.rule).toBe("D26-actuation-callsite");
    expect(v[0]?.snippet).toContain("await performActuation(lane, req);");
  });

  test("D26(b) flags a driver import outside cu-lanes/", () => {
    // (a) alone does NOT carry this: a new file could construct its own BrowserContext and call
    // page.click() directly, bypassing the gate entirely. Same gap D22(d) closes for emitters.
    const v = checkDriverImportConfinement([
      file("packages/gateway/src/agents/rogue.ts", `import { chromium } from "playwright-core";`),
    ]);
    expect(v.length).toBe(1);
    expect(v[0]?.rule).toBe("D26-driver-import");
  });

  test("D26(b) catches the DYNAMIC import form too", () => {
    const v = checkDriverImportConfinement([
      file("packages/gateway/src/agents/rogue.ts", `const p = await import("playwright-core");`),
    ]);
    expect(v.length).toBe(1);
  });

  test("D26(b) allows the lane driver", () => {
    expect(
      checkDriverImportConfinement([
        file(
          "packages/gateway/src/computer-use/cu-lanes/browser.ts",
          `import { chromium } from "playwright-core";`,
        ),
      ]),
    ).toEqual([]);
  });

  test("D26(b) covers automation libraries beyond the ONE this repo tried and rejected", () => {
    // The rule matched `playwright`/`playwright-core` only. Narrowing a guard to the single library
    // someone happened to evaluate means it has to be re-widened the day anyone adds another.
    for (const lib of [
      "puppeteer",
      "puppeteer-core",
      "chrome-remote-interface",
      "chrome-launcher",
    ]) {
      const v = checkDriverImportConfinement([
        file("packages/gateway/src/agents/rogue.ts", `import x from "${lib}";`),
      ]);
      expect(v.length).toBe(1);
      expect(v[0]?.rule).toBe("D26-driver-import");
    }
  });

  test("D26(b) catches a RAW CDP client, which the library-only check missed entirely", () => {
    // The gap this closes, and it was a real one: the shipped driver is raw CDP over a WebSocket
    // with no dependency at all, so a file opening its own socket and clicking passed the old rule
    // SILENTLY -- disclosed in SECURITY-INVARIANTS.md rather than enforced. A CDP client cannot do
    // anything without NAMING a protocol method, whatever transport it reaches the browser over.
    for (const call of [
      `ws.send(JSON.stringify({ id: 1, method: "Input.dispatchMouseEvent" }));`,
      `await send("Page.navigate", { url });`,
      `conn.send('Runtime.evaluate', { expression });`,
      `const r = await cdp.send(\`Fetch.continueRequest\`, {});`,
    ]) {
      const v = checkDriverImportConfinement([file("packages/gateway/src/agents/rogue.ts", call)]);
      expect(v.length).toBe(1);
      expect(v[0]?.rule).toBe("D26-driver-import");
    }
  });

  test("D26(b) does NOT flag ordinary dotted strings that merely look protocol-shaped", () => {
    // Measured, not assumed: this pattern has zero matches across packages/gateway/src,
    // packages/cli/src and scripts/ outside cu-lanes/. These are the near misses.
    expect(
      checkDriverImportConfinement([
        file(
          "packages/gateway/src/ipc/x.ts",
          [
            `const m = "computer.sessionOpen";`,
            `const n = "agents.negotiate";`,
            `const o = "browser.request";`,
            `const q = "Page";`,
            `log.info("DOM.");`,
          ].join("\n"),
        ),
      ]),
    ).toEqual([]);
  });

  test("D26(b) exempts the lane directory for the CDP form too", () => {
    expect(
      checkDriverImportConfinement([
        file(
          "packages/gateway/src/computer-use/cu-lanes/cdp-session.ts",
          `conn.send("Target.attachToTarget", { targetId, flatten: true });`,
        ),
      ]),
    ).toEqual([]);
  });

  test("D26(c) flags openBrowserLane named outside its definition and the wiring site", () => {
    // The capability arrives as a FUNCTION VALUE, not as protocol text, so neither (a) nor (b) can
    // see it: any file that can import the lane constructor gets a live BrowserLane and can click
    // with no envelope, classification, consent or audit row.
    const v = checkDriverImportConfinement([
      file(
        "packages/gateway/src/agents/rogue.ts",
        `import { openBrowserLane } from "../computer-use/cu-lanes/browser.ts";`,
      ),
    ]);
    expect(v.length).toBe(1);
    expect(v[0]?.rule).toBe("D26-lane-constructor");
  });

  test("D26(c) allows the definition file and the single production wiring site", () => {
    expect(
      checkDriverImportConfinement([
        file(
          "packages/gateway/src/computer-use/cu-lanes/browser.ts",
          `export async function openBrowserLane(opts) {}`,
        ),
        file(
          "packages/gateway/src/platform/assemble/computer-use-boot.ts",
          `import { openBrowserLane } from "../../computer-use/cu-lanes/browser.ts";`,
        ),
      ]),
    ).toEqual([]);
  });

  test("D26(c) flags openTerminalLane named outside its definition and the wiring site", () => {
    // Same reasoning as the browser constructor, and the reason (c) had to be generalised rather
    // than left browser-only: a file that can import `openTerminalLane` gets a live shell and can
    // write to its stdin with no buffer, no consent and no audit row — while (a) sees no
    // `performActuation(` and (b) has no pattern for it at all, because the terminal lane's
    // capability is a plain child process rather than a named protocol.
    const v = checkDriverImportConfinement([
      file(
        "packages/gateway/src/agents/rogue.ts",
        `import { openTerminalLane } from "../computer-use/cu-lanes/terminal.ts";`,
      ),
    ]);
    expect(v.length).toBe(1);
    expect(v[0]?.rule).toBe("D26-lane-constructor");
  });

  test("D26(c) allows the terminal definition file and the same single wiring site", () => {
    expect(
      checkDriverImportConfinement([
        file(
          "packages/gateway/src/computer-use/cu-lanes/terminal.ts",
          `export async function openTerminalLane(opts) {}`,
        ),
        file(
          "packages/gateway/src/platform/assemble/computer-use-boot.ts",
          `import { openTerminalLane } from "../../computer-use/cu-lanes/terminal.ts";`,
        ),
      ]),
    ).toEqual([]);
  });

  test("D26(c) refuses the gateway's start itself: only its computer-use module wires a lane", () => {
    for (const name of ["openBrowserLane", "openTerminalLane"]) {
      const v = checkDriverImportConfinement([
        file("packages/gateway/src/platform/assemble.ts", `const open = ${name};`),
      ]);
      expect(v.map((x) => x.rule)).toEqual(["D26-lane-constructor"]);
    }
  });

  test("D26(c) does NOT let one lane's allow-list cover the other", () => {
    // The allow-lists are per-constructor: `cu-lanes/browser.ts` is not a licence to name the
    // TERMINAL constructor, and vice versa. A single shared allow-list would have made every file
    // under `cu-lanes/` able to reach every other lane's driver.
    const v = checkDriverImportConfinement([
      file(
        "packages/gateway/src/computer-use/cu-lanes/browser.ts",
        `import { openTerminalLane } from "./terminal.ts";`,
      ),
    ]);
    expect(v.length).toBe(1);
    expect(v[0]?.rule).toBe("D26-lane-constructor");
  });
});

describe("D27(a) remote VLM constructor confinement", () => {
  const file = (relPath: string, contents: string): FileEntry => ({ relPath, contents });
  const wiring = "packages/gateway/src/multimodal/build-media-pass-deps.ts";
  const definition = "packages/gateway/src/multimodal/vlm/remote/remote-vlm-shared.ts";

  test("passes at the wiring site when the call is inside a wrapLedgeredVlm argument list", () => {
    expect(
      checkRemoteVlmConfinement([
        file(wiring, "const p = wrapLedgeredVlm(db, createRemoteVlm({ vendor, apiKey }));"),
      ]),
    ).toEqual([]);
  });

  /** Ledgered is not gated, and unwrapped is not ledgered -- this catches the second failure. */
  test("FAILS at the wiring site when the construction is not wrapped", () => {
    expect(
      checkRemoteVlmConfinement([file(wiring, "const p = createRemoteVlm({ vendor, apiKey });")]),
    ).toHaveLength(1);
  });

  /**
   * Paren-matched per occurrence, not file-level: a second unwrapped construction planted beside a
   * legitimate wrapped one in an already-approved file was invisible to the file-level form of
   * this check, which is the exact hole D22(g) was widened to close.
   */
  test("FAILS on an unwrapped call sitting beside a wrapped one in the SAME file", () => {
    expect(
      checkRemoteVlmConfinement([
        file(
          wiring,
          "const a = wrapLedgeredVlm(db, createRemoteVlm({ vendor }));\nconst b = createRemoteVlm({ vendor });",
        ),
      ]),
    ).toHaveLength(1);
  });

  test("FAILS anywhere else, wrapped or not -- a new site demands a deliberate allow-list edit", () => {
    expect(
      checkRemoteVlmConfinement([
        file(
          "packages/gateway/src/engine/agent.ts",
          "const p = wrapLedgeredVlm(db, createRemoteVlm({ vendor }));",
        ),
      ]),
    ).toHaveLength(1);
  });

  test("exempts the factory's own definition -- there is nothing to wrap there", () => {
    expect(
      checkRemoteVlmConfinement([file(definition, "export function createRemoteVlm(opts) {}")]),
    ).toEqual([]);
  });

  test("a mention inside a comment or a string literal does not trip it", () => {
    expect(
      checkRemoteVlmConfinement([
        file(
          "packages/gateway/src/engine/agent.ts",
          '// createRemoteVlm( is discussed here\nconst s = "createRemoteVlm(";',
        ),
      ]),
    ).toEqual([]);
  });
});

describe("D27(b) media_grant table confinement", () => {
  const file = (relPath: string, contents: string): FileEntry => ({ relPath, contents });
  const store = "packages/gateway/src/multimodal/media-grant-store.ts";
  const sql = "packages/gateway/src/index/media-grant-v59-sql.ts";

  test("allows the store and the V59 SQL module", () => {
    expect(
      checkMediaGrantStoreConfinement([
        file(store, "SELECT id FROM media_grant WHERE revoked_at IS NULL"),
        file(sql, "CREATE TABLE IF NOT EXISTS media_grant ("),
      ]),
    ).toEqual([]);
  });

  test.each([
    ["a read", "SELECT 1 FROM media_grant"],
    ["a write", "INSERT INTO media_grant (id) VALUES (?)"],
    ["an update", "UPDATE media_grant SET revoked_at = ?"],
  ])("FAILS on %s from anywhere else", (_n, sqlText) => {
    expect(
      checkMediaGrantStoreConfinement([
        file("packages/gateway/src/ipc/server/dispatchers.ts", sqlText),
      ]),
    ).toHaveLength(1);
  });

  /**
   * All three are valid SQLite identifier-quoting forms and all three are something a person
   * types by hand -- not a "dynamically assembled identifier": that is a materially different,
   * and much narrower, residual than a bare-identifier regex actually leaves.
   */
  test.each([
    ["double-quoted", 'SELECT 1 FROM "media_grant"'],
    ["backtick-quoted", "SELECT 1 FROM `media_grant`"],
    ["bracket-quoted", "SELECT 1 FROM [media_grant]"],
  ])("FAILS on the %s SQLite form from anywhere else", (_n, sqlText) => {
    expect(
      checkMediaGrantStoreConfinement([
        file("packages/gateway/src/ipc/server/dispatchers.ts", sqlText),
      ]),
    ).toHaveLength(1);
  });

  /**
   * Widening the trailing match to swallow an optional closing quote must not also widen it to
   * swallow a longer identifier sharing this prefix -- `\b` alone does not guard that once a quote
   * character can sit in the boundary position, since `\b` never fires between two non-word
   * characters.
   */
  test("does NOT trip on a longer table name sharing the same prefix", () => {
    expect(
      checkMediaGrantStoreConfinement([
        file("packages/gateway/src/ipc/server/dispatchers.ts", "SELECT 1 FROM media_grant_history"),
      ]),
    ).toEqual([]);
  });

  /** Proves stripComments is actually exercised for THIS rule, not merely shared and untested here. */
  test("a mention inside a comment does not trip it", () => {
    expect(
      checkMediaGrantStoreConfinement([
        file(
          "packages/gateway/src/ipc/server/dispatchers.ts",
          "// see FROM media_grant in the store for the active-row filter",
        ),
      ]),
    ).toEqual([]);
  });
});

describe("D26(d) - the model's computer-use binding stays confined (I35, OR-MCU-1/2)", () => {
  const file = (relPath: string, contents: string): FileEntry => ({ relPath, contents });
  const SRC = "packages/gateway/src/";
  const GOOD: FileEntry[] = [
    file(`${SRC}computer-use/cu-tools.ts`, "export function buildComputerUseTools() {}"),
    file(`${SRC}engine/agent.ts`, "buildComputerUseTools(); getAgentRequestComputerUse();"),
    file(
      `${SRC}engine/agent-request-context.ts`,
      "computerUse?: X; export function getAgentRequestComputerUse() {}",
    ),
    file(`${SRC}engine/run-ask.ts`, "store.computerUse = binding;"),
    file(`${SRC}computer-use/cu-gate.ts`, "export function liveSessionLane() {}"),
    file(
      `${SRC}platform/assemble/computer-use-boot.ts`,
      "liveSessionLane(); cuActionConsent.requestVerdictFor();",
    ),
    file(`${SRC}ipc/server/inline-handlers.ts`, "export const COMPUTER_USE_OFFER_BY_KIND = {};"),
    file(`${SRC}computer-use/cu-unicast-broker.ts`, "requestFor() {} requestVerdictFor() {}"),
  ];
  const rules = (files: FileEntry[]): string[] =>
    checkComputerUseBindingConfinement(files).map((v) => v.rule);

  test("the sanctioned layout is clean", () => {
    expect(checkComputerUseBindingConfinement(GOOD)).toEqual([]);
  });

  test.each([
    "buildComputerUseTools();",
    "store.computerUse = x;",
    "getAgentRequestComputerUse();",
    "liveSessionLane();",
    "COMPUTER_USE_OFFER_BY_KIND.cli;",
    "broker.requestFor();",
    "broker.requestVerdictFor();",
  ])("%s is refused outside its sites", (body) => {
    for (const site of ["ipc/other.ts", "platform/assemble.ts"]) {
      expect(rules([...GOOD, file(`${SRC}${site}`, body)]), site).toEqual([
        "computer-use-binding-confined",
      ]);
    }
  });

  test("a comment, a string and a test file are not uses", () => {
    expect(
      rules([
        ...GOOD,
        file(`${SRC}ipc/x.ts`, '// liveSessionLane() is read elsewhere\nconst m = "requestFor";'),
        file(`${SRC}ipc/x.test.ts`, "liveSessionLane();"),
      ]),
    ).toEqual([]);
  });
});
