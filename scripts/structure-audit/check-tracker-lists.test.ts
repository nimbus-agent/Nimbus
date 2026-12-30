/**
 * The trackers are listed once, in `packages/gateway/src/trackers/registry.ts`. This fails when
 * another gateway file names two of them in one list, so a new tracker cannot be missed by a reader.
 */

import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { REPO_ROOT } from "./lib.ts";
import { trackerListLines } from "./tracker-list-scan.ts";

const GATEWAY = "packages/gateway/src/";

/** Where the list lives, and the connectors, which are written one per provider. */
const EXEMPT_FOLDERS = ["trackers/", "connectors/"].map((f) => GATEWAY + f);

/**
 * Lists that are about something other than which trackers there are. Each names its exact count, so
 * one more list in the same file still fails.
 */
const ALLOWED: Readonly<Record<string, { readonly lists: number; readonly why: string }>> = {
  "agents/_lib/briefing-work.ts": {
    lists: 1,
    why: "builds of Azure DevOps beside the pull requests on GitHub",
  },
  "catalog/catalog-list.ts": { lists: 1, why: "the connector catalogue" },
  "catalog/connector-catalog-meta.ts": { lists: 1, why: "the connector catalogue" },
  "config/section-loaders.ts": { lists: 1, why: "every config section's loader" },
  "engine/question-sources.ts": { lists: 1, why: "connector names that are no English words" },
  "extensions/connector-requirements.ts": { lists: 1, why: "the sign-in flags, per connector" },
  "index/item-set-store.ts": {
    lists: 1,
    why: "which item sets a sync may sweep: Jira's on-call shifts, Linear's projects",
  },
  "index/source-catchup-v74-sql.ts": { lists: 1, why: "a frozen migration" },
  "ipc/connector-rpc-handlers/auth-gateway-only.ts": { lists: 1, why: "sign-in, per connector" },
  "ipc/connector-rpc-handlers/auth.ts": { lists: 2, why: "sign-in, per connector" },
  "ipc/index-rebody-rpc/eligibility.ts": {
    lists: 2,
    why: "REBODY_IMPROVABLE_TYPES: which connector item types write a full body; the code hosts' pull requests",
  },
  "metrics/dora-config.ts": { lists: 3, why: "the hosts a service's repository may be on" },
  "metrics/dora/deploys.ts": { lists: 1, why: "the hosts a service's repository may be on" },
  "metrics/service-identity.ts": { lists: 1, why: "the hosts a service's repository may be on" },
  "panic/panic-rotation-table.ts": { lists: 1, why: "every connector's credential" },
  "people/linker.ts": { lists: 1, why: "person handles" },
  "platform/assemble/http-sidecar-boot.ts": {
    lists: 2,
    why: "opening one item by its address, per connector host",
  },
  "prreview/prreview-build.ts": { lists: 1, why: "the code hosts whose pull requests are read" },
  "sync/connector-configured.ts": { lists: 1, why: "which connector is set up" },
  "sync/fetch-host-boundary.ts": { lists: 5, why: "each connector's host and credential" },
  "sync/rate-limiter.ts": { lists: 2, why: "every provider's request budget" },
  "teamvault/connector-session.ts": { lists: 1, why: "every connector's credential" },
};

function isProduction(path: string): boolean {
  return !/\.test\.ts$|test-helpers|\/testing\/|\/__fixtures__\//.test(path);
}

async function listsByFile(): Promise<Record<string, number>> {
  const found: Record<string, number> = {};
  const glob = new Bun.Glob(`${GATEWAY}**/*.ts`);
  for await (const match of glob.scan({ cwd: REPO_ROOT })) {
    const path = match.replaceAll("\\", "/");
    if (!isProduction(path) || EXEMPT_FOLDERS.some((f) => path.startsWith(f))) continue;
    const lines = trackerListLines(path, await Bun.file(join(REPO_ROOT, path)).text());
    if (lines.length > 0) found[path.slice(GATEWAY.length)] = lines.length;
  }
  return found;
}

describe("the gateway keeps one list of trackers", () => {
  test("no other file names two trackers in one list", async () => {
    const allowed = Object.fromEntries(Object.entries(ALLOWED).map(([f, a]) => [f, a.lists]));
    // A new entry here: read the trackers from `trackers/registry.ts` instead. If the list is about
    // something else, add the file to ALLOWED and say what.
    expect(await listsByFile()).toEqual(allowed);
  }, 60_000);
});

describe("the scan finds a second list (planted cases)", () => {
  test.each([
    ["an array", `const t = ["jira", "linear"];`],
    ["a union type", `type T = "jira" | "github";`],
    ["an object's keys", `const t = { jira: 1, linear: 2 };`],
    ["a set of ticket keys", `const t = new Set(["jira:issue", "github:issue"]);`],
    ["pairs", `const t = new Map([["jira:issue", 1], ["linear:issue", 2]]);`],
    ["entries", `const t = [{ service: "jira", v: 1 }, { service: "linear", v: 1 }];`],
    ["entries with quoted keys", `const t = [{ "service": "jira" }, { "service": "linear" }];`],
    ["switch cases", `switch (s) { case "jira": break; case "linear": break; }`],
    ["comparisons", `const t = s === "jira" || (x && s === "linear");`],
    ["a chain inside another", `const t = (s === "jira" || s === "linear") && enabled;`],
    ["a chain in parentheses", `const t = ((s === "jira" || s === "linear"));`],
    ["SQL", "const q = `SELECT 1 FROM item WHERE service IN ('jira','linear')`;"],
  ])("%s", (_name, source) => {
    expect(trackerListLines("planted.ts", source)).toEqual([1]);
  });

  test.each([
    ["one tracker", `const t = ["jira", "slack"];`],
    ["other item types", `const t = ["jira:alert", "github:pr"];`],
    ["prose", `const t = "Jira and Linear";`],
    ["separate lists", `const a = ["jira"]; const b = ["linear"];`],
  ])("leaves %s alone", (_name, source) => {
    expect(trackerListLines("planted.ts", source)).toEqual([]);
  });
});
