import { describe, expect, test } from "bun:test";
import {
  assertScanIsMeaningful,
  checkBriefingConfinement,
  checkChatopsWatcherNoticeCaller,
  checkChatopsWatcherPinned,
  checkFinopsConfinement,
  checkStandingApprovals,
  type FileEntry,
} from "./check-nimbus-invariants.ts";
import { iterateSourceFiles } from "./lib.ts";

describe("D45 - the morning briefing delivers locally only (OR-10-11)", () => {
  const file = (relPath: string, contents: string): FileEntry => ({ relPath, contents });
  const SRC = "packages/gateway/src/";
  const RUNNER = `${SRC}briefing/briefing-runner.ts`;
  const BUILD = `${SRC}agents/_lib/briefing-build.ts`;
  const QUERIES = `${SRC}agents/_lib/briefing-queries.ts`;
  const GOOD: FileEntry[] = [
    file(
      RUNNER,
      [
        'import { emitGatewayEvent } from "../ipc/gateway-events.ts";',
        'import { showWithOutcome } from "../platform/notifications/notifications-runtime.ts";',
        'import { synthesize } from "../agents/_lib/synthesize.ts";',
        'import { dbRun } from "../db/write.ts";',
        'import type { X } from "../connectors/health.ts";',
        'import { type A, type B } from "../connectors/x.ts";',
        "",
      ].join("\n"),
    ),
    file(BUILD, 'import { queryOncallNow } from "../../index/oncall-now-query.ts";\n'),
    file(`${SRC}ipc/gateway-events.ts`, 'import type { H } from "../connectors/health.ts";\n'),
    file(
      `${SRC}briefing/briefing-runner.test.ts`,
      'import { x } from "../chatops/x.ts";\nfetch("u");\n',
    ),
    file(
      RUNNER.replace("runner", "comment"),
      '// import { x } from "../chatops/x.ts"; fetch("u")\nconst s = "fetch(";\ndb.fetch(1);\n',
    ),
  ];
  const rules = (files: FileEntry[]): string[] =>
    checkBriefingConfinement(files).map((v) => v.rule);
  const bad = (path: string, contents: string): FileEntry[] => [...GOOD, file(path, contents)];

  test("the control passes", () => {
    expect(checkBriefingConfinement(GOOD)).toEqual([]);
  });

  test.each([
    'import { x } from "../chatops/x.ts";',
    'import { x } from "../egress/x.ts";',
    'import { x } from "../federation/x.ts";',
    'import { x } from "../share/x.ts";',
    'import { x } from "../connectors/x.ts";',
    'import { type A, b } from "../connectors/x.ts";',
    'const m = await import("../chatops/x.ts");',
    'const m = require("../egress/x.ts");',
    'export { x } from "../connectors/x.ts";',
    'import type { X } from "../chatops/x.ts";',
  ])("a forbidden import is flagged: %s", (body) => {
    expect(rules(bad(RUNNER, body))).toEqual(["briefing-forbidden-import"]);
    expect(rules(bad(QUERIES, body))).toEqual(["briefing-forbidden-import"]);
  });

  test.each([
    'fetch("https://x");',
    'globalThis.fetch("https://x");',
    'Bun.fetch("https://x");',
    'const w = new WebSocket("wss://x");',
    "const x = new XMLHttpRequest();",
    'import { get } from "node:http";',
    'import { get } from "node:https";',
    'import h from "node:http2";',
    'import n from "node:net";',
    'import t from "node:tls";',
    'import d from "node:dgram";',
    'import { fetch } from "undici";',
    'import "node:http";',
    'import"node:https";',
    "const outbound = fetch;",
    'const outbound = fetch; outbound("https://x");',
    'const f = globalThis["fetch"];',
    "const g = (fetch);",
    "const b = fetch.bind(globalThis);",
    "const { fetch: f } = globalThis;",
    "const w = window;",
    "const s = self;",
    "function fetch() {}",
  ])("a network primitive is flagged: %s", (body) => {
    expect(rules(bad(RUNNER, body))).toContain("briefing-no-network");
  });

  test.each([
    'import "../chatops/x.ts";',
    'import"../egress/x.ts";',
    'import "../federation/x.ts";',
    "import '../share/x.ts';",
    'import "../connectors/x.ts";',
    'a(); import "../chatops/x.ts";',
  ])("a side-effect import of a forbidden path is flagged: %s", (body) => {
    expect(rules(bad(RUNNER, body))).toEqual(["briefing-forbidden-import"]);
  });

  test("a side-effect import of an allowed path is not flagged", () => {
    expect(rules(bad(RUNNER, 'import "../db/write.ts";'))).toEqual([]);
  });

  test("a file outside the scope, a test, a comment and a string are not scanned", () => {
    expect(
      rules(bad(`${SRC}ipc/other.ts`, 'import { x } from "../chatops/x.ts"; fetch("u");')),
    ).toEqual([]);
    expect(
      rules(bad(`${SRC}agents/_lib/render.ts`, 'import { x } from "../../chatops/x.ts";')),
    ).toEqual([]);
    expect(rules(bad(`${SRC}briefing/x.test.ts`, 'fetch("u");'))).toEqual([]);
  });

  test("the real repository satisfies the rule and the checker visits both halves of its scope", async () => {
    const files: FileEntry[] = [];
    for await (const f of iterateSourceFiles())
      files.push({ relPath: f.relPath, contents: f.contents });
    expect(checkBriefingConfinement(files)).toEqual([]);
    const visited = files.filter(
      (f) =>
        !f.relPath.endsWith(".test.ts") &&
        (f.relPath.startsWith(`${SRC}briefing/`) ||
          /agents\/_lib\/briefing[\w.-]*\.ts$/.test(f.relPath)),
    );
    expect(visited.some((f) => f.relPath.startsWith(`${SRC}briefing/`))).toBe(true);
    expect(visited.some((f) => f.relPath.includes("agents/_lib/briefing"))).toBe(true);
  });

  test("D44(d) separation: firedBy schedule is allowed under briefing/, trigger schedule is still refused", () => {
    const ok = checkStandingApprovals([
      file(`${SRC}briefing/x.ts`, 'const r = { firedBy: "schedule" };\n'),
    ]);
    expect(ok.map((v) => v.rule)).not.toContain("standing-unattended-confined");
    const no = checkStandingApprovals([
      file(`${SRC}briefing/x.ts`, 'const r = { trigger: "schedule" };\n'),
    ]);
    expect(no.map((v) => v.rule)).toContain("standing-unattended-confined");
  });
});

describe("D48 - FinOps cost code cannot leave the machine (spec § 6, OR-10-8)", () => {
  const file = (relPath: string, contents: string): FileEntry => ({ relPath, contents });
  const SRC = "packages/gateway/src/";
  const SERIES = `${SRC}finops/cost-series.ts`;
  const RETENTION = `${SRC}finops/cost-retention.ts`;
  const GOOD: FileEntry[] = [
    file(
      SERIES,
      [
        'import type { Database } from "bun:sqlite";',
        'import { DAY_MS } from "./cost-item-contract.ts";',
        'import type { X } from "../connectors/mapped-row.ts";',
        'import { createHash } from "node:crypto";',
        "",
      ].join("\n"),
    ),
    file(RETENTION, 'import { deleteItemByPrimaryKey } from "../index/item-store.ts";\n'),
    file(`${SRC}finops/cost-series.test.ts`, 'import { x } from "../chatops/x.ts";\nfetch("u");\n'),
    file(
      `${SRC}finops/comment.ts`,
      '// import { x } from "../chatops/x.ts"; fetch("u")\nconst s = "fetch(";\ndb.fetch(1);\n',
    ),
  ];
  const rules = (files: FileEntry[]): string[] => checkFinopsConfinement(files).map((v) => v.rule);
  const bad = (path: string, contents: string): FileEntry[] => [...GOOD, file(path, contents)];

  test("the control passes", () => {
    expect(checkFinopsConfinement(GOOD)).toEqual([]);
  });

  test.each([
    'import { x } from "../chatops/x.ts";',
    'import { x } from "../egress/x.ts";',
    'import { x } from "../federation/x.ts";',
    'import { x } from "../share/x.ts";',
    'import { x } from "../llm/x.ts";',
    'import { x } from "../engine/x.ts";',
    'import { x } from "../agents/x.ts";',
    'import { x } from "../connectors/x.ts";',
    'import { type A, b } from "../connectors/x.ts";',
    'const m = await import("../llm/x.ts");',
    'const m = require("../egress/x.ts");',
    'export { x } from "../connectors/x.ts";',
    'import type { X } from "../engine/x.ts";',
    'import "../connectors/x.ts";',
    "const m = await import(`../llm/x.ts`);",
    "const m = await import(`../llm/$types.ts`);",
  ])("a forbidden import is flagged: %s", (body) => {
    expect(rules(bad(SERIES, body))).toEqual(["finops-forbidden-import"]);
  });

  test.each([
    'fetch("https://x");',
    'globalThis.fetch("https://x");',
    'Bun.fetch("https://x");',
    'const w = new WebSocket("wss://x");',
    'import { get } from "node:http";',
    'import n from "node:net";',
    'import { fetch } from "undici";',
    "const outbound = fetch;",
    "const w = window;",
    "const m = await import(`node:https`);",
  ])("a network primitive is flagged: %s", (body) => {
    expect(rules(bad(SERIES, body))).toContain("finops-no-network");
  });

  test("an import( written inside a string is not an import", () => {
    expect(rules(bad(SERIES, 'const example = "import(`node:https`)";'))).toEqual([]);
    expect(rules(bad(SERIES, "const t = 'import(`../llm/x.ts`)';"))).toEqual([]);
  });

  test("a file outside finops/, a test, a comment and a string are not scanned", () => {
    expect(
      rules(
        bad(`${SRC}connectors/vantage-sync.ts`, 'import { x } from "../engine/x.ts"; fetch("u");'),
      ),
    ).toEqual([]);
    expect(rules(bad(`${SRC}finops/x.test.ts`, 'fetch("u");'))).toEqual([]);
  });

  test("the real repository satisfies the rule and the checker visits finops/", async () => {
    const files: FileEntry[] = [];
    for await (const f of iterateSourceFiles())
      files.push({ relPath: f.relPath, contents: f.contents });
    expect(checkFinopsConfinement(files)).toEqual([]);
    expect(
      files.some((f) => f.relPath.startsWith(`${SRC}finops/`) && !f.relPath.endsWith(".test.ts")),
    ).toBe(true);
    expect(assertScanIsMeaningful(files)).toEqual([]);
  });
});

describe("D44(g) — a workflow `when` guard stays out of the approval check and its module stays pure (I55)", () => {
  const file = (relPath: string, contents: string): FileEntry => ({ relPath, contents });
  const SRC = "packages/gateway/src/";
  const GUARD = `${SRC}automation/workflow-guard.ts`;
  const STEP = `${SRC}engine/standing-rule-step.ts`;
  const RUNNER = `${SRC}automation/workflow-runner.ts`;
  const DERIVE = `${SRC}standing/standing-rule-derive.ts`;
  const RPC = `${SRC}ipc/standing-rpc.ts`;
  const OTHER = `${SRC}ipc/other.ts`;
  const GOOD_GUARD = [
    'import { sanitisePreviewText } from "../connectors/connector-writes/sanitise.ts";',
    'import type { WorkflowGuard } from "./workflow-steps.ts";',
    "export function evaluateGuard() {}",
    "export function guardRequiresPresence() {}",
    "export function guardRuleLines() {}",
  ].join("\n");
  const GOOD: FileEntry[] = [
    file(GUARD, GOOD_GUARD),
    file(STEP, "export function standingRuleStep(action) { return action.payload; }\n"),
    file(RUNNER, "evaluateGuard(step.when, q); guardRequiresPresence(step.when);\n"),
    file(DERIVE, "guardRequiresPresence(step.when); guardRuleLines(step.when, steps);\n"),
    file(RPC, "guardRequiresPresence(step.when); guardRuleLines(step.when, steps);\n"),
  ];
  const rules = (files: FileEntry[]): string[] => [
    ...new Set(checkStandingApprovals(files).map((v) => v.rule)),
  ];
  const swap = (path: string, contents: string): FileEntry[] =>
    GOOD.map((f) => (f.relPath === path ? file(path, contents) : f));

  test("the control: the allowed shape is clean", () => {
    expect(checkStandingApprovals(GOOD)).toEqual([]);
  });

  test("FAILS when the guard module imports an executor, a vault, a network or a model module", () => {
    for (const imp of [
      'import { ToolExecutor } from "../engine/executor.ts";',
      'import { vault } from "../vault/index.ts";',
      'import { appendEgress } from "../egress/egress-ledger.ts";',
      'import http from "node:http";',
      'import "../x.ts";',
      'const m = await import("../x.ts");',
    ]) {
      expect(rules(swap(GUARD, `${GOOD_GUARD}\n${imp}\n`)), imp).toEqual([
        "standing-guard-confined",
      ]);
    }
    expect(rules(swap(GUARD, `${GOOD_GUARD}\nconst r = fetch("x");\n`))).toEqual([
      "standing-guard-confined",
    ]);
  });

  test("FAILS when the standing-rule step reads a when or names the guard module", () => {
    for (const body of [
      "const g = step.when;",
      "const { when } = step;",
      'const g = step["when"];',
      "const g = step['when'];",
      "const g = step[ `when` ];",
      'import { evaluateGuard } from "../automation/workflow-guard.ts";',
    ]) {
      expect(rules(swap(STEP, `${body}\nexport function standingRuleStep() {}\n`)), body).toContain(
        "standing-guard-confined",
      );
    }
    expect(
      rules(
        swap(
          STEP,
          "// when a guard (workflow-guard) holds\nexport function standingRuleStep() {}\n",
        ),
      ),
    ).toEqual([]);
  });

  test("FAILS when a guard function is named outside the runner, derivation and the standing RPC", () => {
    for (const fn of ["evaluateGuard", "guardRequiresPresence", "guardRuleLines"]) {
      expect(rules([...GOOD, file(OTHER, `${fn}(x);`)]), fn).toEqual(["standing-guard-confined"]);
    }
    expect(rules([...GOOD, file(OTHER, "// evaluateGuard guardRequiresPresence")])).toEqual([]);
  });
});

describe("D17(c) — postWatcherNotice is referenced only by chatops-boot and assemble", () => {
  const call = "await chatopsBoot.postWatcherNotice(ns, text);\n";

  test("rejects a reference in another production module", () => {
    const v = checkChatopsWatcherNoticeCaller([
      { relPath: "packages/gateway/src/automation/watcher-chat-notifier.ts", contents: call },
      { relPath: "packages/gateway/src/engine/agent.ts", contents: call },
    ]);
    expect(v.map((x) => x.rule)).toEqual([
      "D17-chatops-watcher-notice-caller",
      "D17-chatops-watcher-notice-caller",
    ]);
  });

  test("accepts the two allowed files and ignores comments and tests", () => {
    const v = checkChatopsWatcherNoticeCaller([
      { relPath: "packages/gateway/src/chatops/chatops-boot.ts", contents: call },
      { relPath: "packages/gateway/src/platform/assemble.ts", contents: call },
      {
        relPath: "packages/gateway/src/automation/watcher-chat-notifier.ts",
        contents: "// postWatcherNotice is bound by assemble\n",
      },
      { relPath: "packages/gateway/src/x.test.ts", contents: call },
    ]);
    expect(v).toEqual([]);
  });
});

describe("D17(d) - the pinned watcher channel is built and passed only by the chatops boot wiring", () => {
  const src = "packages/gateway/src/";
  const uses = [
    'const t = { kind: "watcherPinned" };\n',
    "const t = { kind: `watcherPinned` as const };\n",
    "const t = { kind: 'watcherPinned' };\n",
    "const c = deps.watcherPinnedChannel;\n",
    "await chatopsBoot.postWatcherNoticePinned(text);\n",
  ];

  test("rejects each identifier in another production module", () => {
    for (const body of uses) {
      const v = checkChatopsWatcherPinned([
        { relPath: `${src}automation/watcher-chat-notifier.ts`, contents: body },
        { relPath: `${src}engine/agent.ts`, contents: body },
        { relPath: `${src}ipc/automation-rpc.ts`, contents: body },
      ]);
      expect(v.map((x) => x.rule)).toEqual([
        "D17-chatops-watcher-pinned",
        "D17-chatops-watcher-pinned",
        "D17-chatops-watcher-pinned",
      ]);
    }
  });

  test("accepts the four allowed files and ignores comments and tests", () => {
    const files = [
      "chatops/types.ts",
      "chatops/reply-dispatcher.ts",
      "chatops/chatops-boot.ts",
      "platform/assemble.ts",
    ];
    for (const body of uses) {
      expect(
        checkChatopsWatcherPinned(files.map((f) => ({ relPath: `${src}${f}`, contents: body }))),
      ).toEqual([]);
    }
    expect(
      checkChatopsWatcherPinned([
        {
          relPath: `${src}engine/agent.ts`,
          contents: "// watcherPinnedChannel postWatcherNoticePinned\n",
        },
        { relPath: `${src}x.test.ts`, contents: uses.join("") },
      ]),
    ).toEqual([]);
  });
});
