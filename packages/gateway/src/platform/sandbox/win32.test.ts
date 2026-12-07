import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildSandboxDiagPayload } from "../../ipc/diagnostics-rpc.ts";
import { canonicalPath } from "./canonical-path.ts";
import { type SandboxPolicy, sandboxWrapperOnlyEnv } from "./sandbox-policy.ts";
import {
  capabilitiesForPolicy,
  createWin32SandboxRunner,
  helperPath,
  profileNameFor,
} from "./win32.ts";

// NO `describe.skipIf(process.platform !== "win32")` here — deliberately.
// `win32.ts` calls only cross-platform Node APIs (`existsSync`, `spawnSync`) to probe for the
// helper binary, never a Windows-only FFI: on a non-Windows CI runner the probe simply finds no
// `nimbus-sandbox-helper.exe` and takes the same "unavailable" branch a real Windows box takes
// when the helper is missing. The AppContainer profile name + capability list are pure
// string/array derivation. Gating this file on the host platform made it read 0% on the
// CI-Linux-authoritative coverage run, which is what put it on the coverage-floor exclusion
// list. Re-add a skip ONLY for a case that requires the helper to actually be present and
// runnable (the `helper.available === true` branch), which no CI runner can exercise.

// Real, unique temp root for the fake spawn cwd (S5443). `spawn` throws before
// touching the filesystem — this path is never written to. It is still removed in
// afterAll: mkdtempSync creates the directory for real, and a suite that never
// reclaims it leaves one behind per run (see the temp-dir leak audit, #972/#973).
const TMP_ROOT = mkdtempSync(join(tmpdir(), "nimbus-sandbox-win32-test-"));
afterAll(() => {
  rmSync(TMP_ROOT, { recursive: true, force: true });
});

function policy(perms: Partial<SandboxPolicy["permissions"]> = {}): SandboxPolicy {
  return {
    id: "com.nimbus.test",
    permissions: { network: [], filesystem: { read: [], write: [] }, ...perms },
  };
}

describe("win32 sandbox", () => {
  it("derives the profile name from the extension id", () => {
    expect(profileNameFor({ id: "com.nimbus.github" })).toBe("nimbus-ext-com.nimbus.github");
  });

  it("returns internetClient capability when permissions.network is non-empty", () => {
    const caps = capabilitiesForPolicy(policy({ network: ["api.github.com"] }));
    expect(caps).toContain("internetClient");
  });

  it("returns empty capability list when permissions.network is empty", () => {
    const caps = capabilitiesForPolicy(policy());
    expect(caps).toEqual([]);
  });

  it("grants internetClient exactly once regardless of how many hosts are declared", () => {
    const caps = capabilitiesForPolicy(
      policy({ network: ["api.github.com", "gitlab.com", "slack.com"] }),
    );
    expect(caps).toEqual(["internetClient"]);
  });
});

describe("createWin32SandboxRunner", () => {
  // The probe resolves `NIMBUS_SANDBOX_HELPER_PATH ?? <next to process.execPath>`, and the
  // default-path cases below assert the "probe found nothing" branch. That branch is reachable
  // only while the variable is UNSET, and this suite used to just assume it would be.
  //
  // It is not, in a shared process. Two files assign it at module TOP LEVEL with no cleanup —
  // `test/integration/platform/sandbox/exec-sandbox.test.ts` and `test/e2e/exec-e2e.test.ts` —
  // both pointing at `src-native/sandbox-helper-win32/nimbus-sandbox-helper.exe`, which on
  // Windows CI is a real, working binary because the workflow builds it before the run. Once
  // either module is imported, every test in the process that reads the variable sees it.
  // Reproduced directly: with that path exported, the two cases below fail; with it cleared,
  // they pass. That is what these hooks guarantee.
  //
  // Whichever file wins the import order, this suite no longer depends on the answer. afterEach
  // RESTORES rather than deletes — the two files set it for their own use, and this suite must
  // not become the reason they stop working.
  //
  // The DEFAULT path has the filesystem version of the same trap. `tool-run.e2e.test.ts` and
  // `user-mcp.e2e.test.ts` copy the built helper next to `process.execPath` (shared, real state)
  // and remove it afterwards best-effort. On a Windows CI runner that removal can fail — a
  // running executable cannot be deleted, only renamed — and the stray copy then turns the two
  // default-path cases below red for the rest of the process, including the retry. So whatever
  // sits at the default path is moved aside for each case and put back afterwards: renaming,
  // unlike deleting, works on a file another process still has open.
  const defaultHelper = join(dirname(process.execPath), "nimbus-sandbox-helper.exe");
  const asideHelper = `${defaultHelper}.win32-test-aside`;
  let priorHelperPath: string | undefined;
  beforeEach(() => {
    priorHelperPath = process.env["NIMBUS_SANDBOX_HELPER_PATH"];
    delete process.env["NIMBUS_SANDBOX_HELPER_PATH"];
    if (existsSync(defaultHelper)) renameSync(defaultHelper, asideHelper);
  });
  afterEach(() => {
    if (priorHelperPath === undefined) delete process.env["NIMBUS_SANDBOX_HELPER_PATH"];
    else process.env["NIMBUS_SANDBOX_HELPER_PATH"] = priorHelperPath;
    if (existsSync(asideHelper)) renameSync(asideHelper, defaultHelper);
  });

  it("reports the win32 platform tag", () => {
    expect(createWin32SandboxRunner().platform).toBe("win32");
  });

  it("still fails closed when the helper is absent — never spawns unconfined", () => {
    const prev = process.env["NIMBUS_SANDBOX_HELPER_PATH"];
    process.env["NIMBUS_SANDBOX_HELPER_PATH"] = join(TMP_ROOT, "definitely-not-here.exe");
    try {
      const runner = createWin32SandboxRunner();
      expect(runner.isFullyActive()).toBe(false);
      expect(runner.degradedReason()).toContain("not found");
      expect(() =>
        runner.spawn("bun", ["x.js"], {
          policy: policy(),
          env: {},
          cwd: join(TMP_ROOT, "ext-cwd"),
        }),
      ).toThrow(/refusing to spawn unsandboxed/);
    } finally {
      if (prev === undefined) delete process.env["NIMBUS_SANDBOX_HELPER_PATH"];
      else process.env["NIMBUS_SANDBOX_HELPER_PATH"] = prev;
    }
  });

  it("reports itself as not fully active when the default helper path has nothing at it", () => {
    // Exercises the DEFAULT path — `dirname(process.execPath)`, the bun binary running this
    // test, which has no nimbus-sandbox-helper.exe next to it — so the probe takes the same
    // "found nothing" branch as a real Windows box with the helper uninstalled.
    //
    // This once read "no NIMBUS_SANDBOX_HELPER_PATH override here", as though not setting the
    // variable were the same as it being unset. It is not, in a shared process: see the hooks
    // at the top of this describe, which are what actually guarantee the precondition.
    expect(createWin32SandboxRunner().isFullyActive()).toBe(false);
  });

  it("explains the degradation instead of returning null", () => {
    const reason = createWin32SandboxRunner().degradedReason();
    expect(reason).not.toBeNull();
    expect(reason).toContain("not found");
  });
});

// The probe's "a helper IS present" arms. Same reasoning as the file-header comment: nothing here
// needs Windows, only a file at NIMBUS_SANDBOX_HELPER_PATH that answers `--check-caps`. The cases
// that need a real executable stand-in are `skipIf(win32)` — skipped on WINDOWS, not on Linux —
// so they still run, and still count, on the CI-Linux-authoritative coverage run.
describe("createWin32SandboxRunner — helper probe outcomes", () => {
  let tmp: string;
  let origHelperPath: string | undefined;

  /** Executable POSIX stand-in for nimbus-sandbox-helper.exe. */
  function installFakeHelper(body: string): string {
    const helper = join(tmp, "fake-sandbox-helper");
    writeFileSync(helper, `#!/bin/sh\n${body}`);
    chmodSync(helper, 0o755);
    process.env["NIMBUS_SANDBOX_HELPER_PATH"] = helper;
    return helper;
  }

  beforeEach(() => {
    // Fresh mkdtemp per test, removed by its own full path — never the Nimbus config/data dirs.
    tmp = mkdtempSync(join(tmpdir(), "nimbus-sandbox-win32-probe-"));
    origHelperPath = process.env["NIMBUS_SANDBOX_HELPER_PATH"];
  });

  afterEach(() => {
    if (origHelperPath === undefined) delete process.env["NIMBUS_SANDBOX_HELPER_PATH"];
    else process.env["NIMBUS_SANDBOX_HELPER_PATH"] = origHelperPath;
    rmSync(tmp, { recursive: true, force: true });
  });

  const NO_NET_POLICY = {
    id: "canconfine-probe",
    permissions: { network: [], filesystem: { read: [], write: [] } },
  };
  const NET_POLICY = {
    id: "canconfine-probe",
    permissions: { network: ["example.com"], filesystem: { read: [], write: [] } },
  };

  it("canConfine reports the helper's reason when the helper is unusable", () => {
    // Unlike Linux, the Windows helper IS the confinement -- it creates the AppContainer profile
    // and applies the ACLs -- so without it NO policy is enforceable, network-bearing or not.
    process.env["NIMBUS_SANDBOX_HELPER_PATH"] = process.execPath;
    const runner = createWin32SandboxRunner();
    expect(runner.canConfine(NO_NET_POLICY)).toContain("cannot create an AppContainer profile");
    expect(runner.canConfine(NET_POLICY)).toContain("cannot create an AppContainer profile");
  });

  it.skipIf(process.platform === "win32")(
    "canConfine accepts BOTH policy shapes once the helper answers OK",
    () => {
      installFakeHelper("echo OK\nexit 0\n");
      const runner = createWin32SandboxRunner();
      // The all-or-nothing `internetClient` asymmetry is a documented platform caveat reported by
      // degradedReason(), not an unenforceable policy -- so canConfine does not report it.
      expect(runner.canConfine(NO_NET_POLICY)).toBeNull();
      expect(runner.canConfine(NET_POLICY)).toBeNull();
      expect(runner.degradedReason()).toContain("all-or-nothing");
    },
  );

  it.skipIf(process.platform === "win32")(
    "a working helper reports all_or_nothing, because internetClient cannot name a host",
    () => {
      installFakeHelper("echo OK\nexit 0\n");
      const runner = createWin32SandboxRunner();
      expect(runner.isFullyActive()).toBe(true);
      expect(runner.networkRefused?.()).toBe(false);
      expect(buildSandboxDiagPayload(runner).platform_capabilities.network).toBe("all_or_nothing");
    },
  );

  it("an unusable helper reports refusing, because spawn refuses every child", () => {
    process.env["NIMBUS_SANDBOX_HELPER_PATH"] = join(tmp, "absent-helper");
    const runner = createWin32SandboxRunner();
    expect(runner.isFullyActive()).toBe(false);
    expect(() =>
      runner.spawn("x", [], { policy: NET_POLICY, cwd: tmp, env: {}, stdio: "ignore" }),
    ).toThrow("refusing to spawn unsandboxed");
    expect(buildSandboxDiagPayload(runner).platform_capabilities.network).toBe("refusing");
  });

  it("refuses a helper that exits 0 but does not answer exactly OK", () => {
    // process.execPath is the bun binary running this test: it exists, and it answers an
    // unrecognised flag with its own help text on stdout and a 0 exit. Present-but-wrong is
    // precisely the shape this arm has to reject — a truthy exit is not a capability check.
    process.env["NIMBUS_SANDBOX_HELPER_PATH"] = process.execPath;
    const runner = createWin32SandboxRunner();
    expect(runner.isFullyActive()).toBe(false);
    expect(runner.degradedReason()).toContain("cannot create an AppContainer profile");
    expect(runner.degradedReason()).toContain("<no stderr>");
  });

  it.skipIf(process.platform === "win32")(
    "surfaces the helper's own stderr when the capability check fails",
    () => {
      installFakeHelper('echo "AppContainer creation denied by policy" >&2\nexit 1\n');
      const reason = createWin32SandboxRunner().degradedReason();
      expect(reason).toContain("cannot create an AppContainer profile");
      expect(reason).toContain("AppContainer creation denied by policy");
      expect(reason).not.toContain("<no stderr>");
    },
  );

  it.skipIf(process.platform === "win32")(
    "reports <no stderr> when the helper cannot be executed at all",
    () => {
      // Exists, so the not-found arm is skipped, but is not executable: spawnSync comes back with
      // an error and NULL stdio rather than a status, which the `?? \"\"` fallback has to absorb.
      const helper = join(tmp, "not-executable");
      writeFileSync(helper, "not a program");
      chmodSync(helper, 0o644);
      process.env["NIMBUS_SANDBOX_HELPER_PATH"] = helper;

      const runner = createWin32SandboxRunner();
      expect(runner.isFullyActive()).toBe(false);
      expect(runner.degradedReason()).toContain("<no stderr>");
    },
  );

  it.skipIf(process.platform === "win32")(
    "goes fully active when the helper answers OK, and still discloses the network asymmetry",
    () => {
      installFakeHelper('[ "$1" = "--check-caps" ] && echo OK\nexit 0\n');
      const runner = createWin32SandboxRunner();
      expect(runner.isFullyActive()).toBe(true);
      // Fully active is NOT undegraded: per-host network filtering stays all-or-nothing.
      expect(runner.degradedReason()).toContain("per-host network filtering is all-or-nothing");
    },
  );

  it.skipIf(process.platform === "win32")(
    "spawns THROUGH the helper, passing the derived argv ahead of the child command",
    async () => {
      const argvOut = join(tmp, "argv.txt");
      installFakeHelper(
        [
          'if [ "$1" = "--check-caps" ]; then',
          "  echo OK",
          "  exit 0",
          "fi",
          ': > "$ARGV_OUT"',
          'for a in "$@"; do printf \'%s\\n\' "$a" >> "$ARGV_OUT"; done',
          "exit 0",
        ].join("\n"),
      );
      const cwd = join(tmp, "ext-cwd");
      mkdirSync(cwd);

      const runner = createWin32SandboxRunner();
      const child = runner.spawn("child-cmd", ["--grant-read", "x"], {
        policy: policy({ network: ["api.github.com"] }),
        env: { ARGV_OUT: argvOut, PATH: process.env["PATH"] ?? "" },
        cwd,
      });
      await new Promise<void>((res) => child.on("close", () => res()));

      // The bare `--` is load-bearing: without it the child's own `--grant-read` would be
      // re-parsed by the helper as one of ITS flags.
      expect(readFileSync(argvOut, "utf8").split("\n").slice(0, -1)).toEqual([
        "--profile",
        "nimbus-ext-com.nimbus.test",
        "--cwd",
        // `canonicalPath`, not the raw `cwd`: the runner canonicalises via `realpathSync.native`
        // before handing the path to the helper, and on macOS `/var/folders/...` resolves to
        // `/private/var/folders/...` — the same symlink case `canonical-path.ts` documents. This
        // suite is a unit test of the Windows argv construction and runs on every platform, so
        // asserting the raw path made it fail on macOS only. Calling the SAME helper production
        // calls is what stops the expectation drifting from the behaviour again.
        canonicalPath(cwd),
        "--capability",
        "internetClient",
        "--",
        "child-cmd",
        "--grant-read",
        "x",
      ]);
    },
  );
});

describe("helperPath", () => {
  const EXE = String.raw`C:\Nimbus\nimbus-gateway.exe`;
  const SIDE_HELPER = String.raw`D:\side\nimbus-sandbox-helper.exe`;
  const env = { NIMBUS_SIDECAR_DIR: String.raw`D:\side` };

  it("finds the helper in NIMBUS_SIDECAR_DIR when the override is unset", () => {
    expect(helperPath(EXE, env, (p) => p === SIDE_HELPER)).toBe(SIDE_HELPER);
  });

  it("returns a set override verbatim, never the sidecar helper", () => {
    const e = { ...env, NIMBUS_SANDBOX_HELPER_PATH: String.raw`E:\missing.exe` };
    expect(helperPath(EXE, e, (p) => p === SIDE_HELPER)).toBe(String.raw`E:\missing.exe`);
  });

  it("defaults beside the exe when nothing exists", () => {
    expect(helperPath(EXE, {}, () => false)).toBe(String.raw`C:\Nimbus\nimbus-sandbox-helper.exe`);
  });

  it("the Windows wrapper, seeing only what the gateway forwards, finds the same helper (I15)", () => {
    // The wrapper calls helperPath with its own env, which the I1 allowlist builds without
    // NIMBUS_SIDECAR_DIR; only `sandboxWrapperOnlyEnv` carries it across. The Windows helper confines
    // every child, so a no-network spawn needs it as much as a networked one.
    const gatewayEnv = { ...env, PATH: String.raw`C:\Windows`, GITHUB_PAT: "x" };
    const found = (p: string): boolean => p === SIDE_HELPER;
    const gw = helperPath(EXE, gatewayEnv, found);
    expect(gw).toBe(SIDE_HELPER);
    for (const network of [true, false]) {
      const wrapperEnv = sandboxWrapperOnlyEnv(gatewayEnv, "win32", network);
      expect(wrapperEnv).toEqual(env);
      expect(helperPath(EXE, wrapperEnv, found)).toBe(gw);
    }
  });
});
