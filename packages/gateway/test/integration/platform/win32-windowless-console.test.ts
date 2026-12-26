/**
 * A background gateway on Windows has no console, and a child it starts with an inherited stream
 * used to get a real one: a terminal window on every `nimbus start`. This drives the real
 * `ensureWindowlessConsole()` in a real console-less process (`console-less-parent.ts`), and the
 * real sandbox helper where it is built.
 *
 * Nothing here can open a window: see the fixture's header.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { canonicalPath } from "../../../src/platform/sandbox/canonical-path.ts";
import { buildRevokeGrantsArgv, profileNameFor } from "../../../src/platform/sandbox/win32-argv.ts";
import { rmDirWithRetry } from "../../helpers/rm-dir-with-retry.ts";

const IS_WINDOWS = process.platform === "win32";
const IS_CI = process.env["CI"] === "true";
const FIXTURE = join(import.meta.dir, "../../fixtures/win32-console/console-less-parent.ts");
const HELPER =
  process.env["NIMBUS_SANDBOX_HELPER_PATH"] ??
  join(import.meta.dir, "../../../src-native/sandbox-helper-win32/nimbus-sandbox-helper.exe");
const helperBuilt = IS_WINDOWS && existsSync(HELPER);

type Count = { up?: boolean; consoleCount?: number; exit?: number | null; error?: string };
type Seen = {
  pid: number;
  before?: number;
  outcome?: string;
  after?: { count: number; window: boolean };
  afterHolder?: number;
  probeExit?: number | null;
  probe?: { pid: number; consolePids: number[]; window: boolean };
  sandboxedPipes?: Count;
  sandboxedConsoleStderr?: Count;
  wrappedConsoleStderr?: Count & { markerOnConsole?: boolean };
  error?: string;
};

let dir = "";
let seen: Seen | undefined;

async function runConsoleLessParent(): Promise<Seen> {
  const out = join(dir, "seen.json");
  const log = openSync(join(dir, "parent.log"), "a");
  // `detached` is DETACHED_PROCESS on Windows: the child has no console, like the real gateway.
  try {
    spawn(process.execPath, [FIXTURE, out, helperBuilt ? HELPER : ""], {
      detached: true,
      windowsHide: true,
      stdio: ["ignore", log, log],
    }).unref();
  } finally {
    // An open handle keeps the folder from being removed on Windows.
    closeSync(log);
  }
  const deadline = Date.now() + 110_000;
  while (!existsSync(out)) {
    if (Date.now() > deadline) {
      throw new Error(`no result; parent log: ${readFileSync(join(dir, "parent.log"), "utf8")}`);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  // The file is written in one call, but give a slow disk a moment before parsing.
  await new Promise((r) => setTimeout(r, 100));
  return JSON.parse(readFileSync(out, "utf8")) as Seen;
}

describe.skipIf(!IS_WINDOWS)("a console-less gateway takes a console with no window", () => {
  beforeAll(async () => {
    dir = canonicalPath(mkdtempSync(join(tmpdir(), "nimbus-windowless-console-")));
    seen = await runConsoleLessParent();
  }, 120_000);

  afterAll(async () => {
    if (helperBuilt && seen !== undefined) {
      // The three profiles the fixture's sandboxed runs created, and their grant on the temp dir.
      for (const id of ["a", "b", "c"].map((n) => `consoletest-${n}-${String(seen?.pid)}`)) {
        const policy = { id, permissions: { filesystem: { read: [], write: [] }, network: [] } };
        spawnSync(HELPER, buildRevokeGrantsArgv(policy, { cwd: dir }), { windowsHide: true });
        spawnSync(HELPER, ["--delete-profile", profileNameFor(policy)], { windowsHide: true });
      }
    }
    if (dir !== "") await rmDirWithRetry(dir);
  });

  test("it starts with no console, and ends attached to one that has no window", () => {
    expect(seen?.error).toBeUndefined();
    expect(seen?.before).toBe(0);
    expect(seen?.outcome).toBe("attached");
    expect(seen?.after?.window).toBe(false);
    expect(seen?.after?.count).toBeGreaterThanOrEqual(1);
  });

  test("a child launched with an inherited stream shares that console instead of getting its own", () => {
    expect(seen?.probeExit).toBe(0);
    expect(seen?.probe?.consolePids).toContain(seen?.pid ?? -1);
    expect(seen?.probe?.window).toBe(false);
  });

  test("the console outlives the holder: once it is gone the gateway is alone on it", () => {
    expect(seen?.afterHolder).toBe(1);
  });
});

describe.skipIf(!helperBuilt)(
  "the sandbox helper keeps its child off the launcher's console",
  () => {
    test("a sandboxed child whose streams are pipes and files gets a console of its own", () => {
      expect(seen?.sandboxedPipes?.error).toBeUndefined();
      expect(seen?.sandboxedPipes?.up).toBe(true);
      // The launcher and the helper. A third process would be the sandboxed child.
      expect(seen?.sandboxedPipes?.consoleCount).toBe(2);
      expect(seen?.sandboxedPipes?.exit).toBe(0);
    });

    test("launched through the wrapper with stderr the console, the child is off it and its stderr still arrives", () => {
      expect(seen?.wrappedConsoleStderr?.error).toBeUndefined();
      expect(seen?.wrappedConsoleStderr?.up).toBe(true);
      // The launcher, the wrapper and the helper. A fourth process would be the sandboxed child.
      expect(seen?.wrappedConsoleStderr?.consoleCount).toBe(3);
      expect(seen?.wrappedConsoleStderr?.exit).toBe(0);
      expect(seen?.wrappedConsoleStderr?.markerOnConsole).toBe(true);
    });

    test("a direct helper launch that hands it the console itself leaves the child there, and it still runs", () => {
      expect(seen?.sandboxedConsoleStderr?.error).toBeUndefined();
      expect(seen?.sandboxedConsoleStderr?.up).toBe(true);
      expect(seen?.sandboxedConsoleStderr?.consoleCount).toBe(3);
      expect(seen?.sandboxedConsoleStderr?.exit).toBe(0);
    });
  },
);

// CI builds the helper on its Windows legs; a leg that did not must fail rather than skip the suite.
describe.skipIf(!IS_WINDOWS || !IS_CI)("CI precondition", () => {
  test("the sandbox helper is built", () => {
    expect(helperBuilt).toBe(true);
  });
});
