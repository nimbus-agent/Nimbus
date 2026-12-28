import { describe, expect, it } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildBwrapArgv,
  createLinuxSandboxRunner,
  decideNetworkMode,
  observerHooks,
  ownExecutableBind,
  resolverFileToBind,
} from "./linux.ts";
import { rootDirFlags } from "./linux-forwarder.ts";
import { resolveHelperPath } from "./linux-helper-path.ts";
import type { ForwardEntry } from "./net-forward-host.ts";
import type { SandboxPolicy } from "./sandbox-policy.ts";
import { basePolicy } from "./testing/linux.test-helpers.ts";

// Real, unique temp root for the fake sandbox cwd string (S5443). buildBwrapArgv
// is pure argv construction — the cwd is never written to.
const TMP_ROOT = mkdtempSync(join(tmpdir(), "nimbus-sandbox-linux-test-"));
const CWD = join(TMP_ROOT, "cwd");

describe("observerHooks", () => {
  const STATS = { startedAtMs: 0, durationMs: 1, bytesToHost: 1, bytesFromHost: 1 };

  it("gives the forwarder no hooks when the spawn has no observer", () => {
    expect(observerHooks(undefined)).toEqual({});
  });

  it("reports a closed relay as used, a refusal as refused, and skips a nameless entry", () => {
    const seen: string[] = [];
    const hooks = observerHooks({
      used: (host, port) => seen.push(`used ${host}:${String(port)}`),
      refused: (name) => seen.push(`refused ${name}`),
      unmatched: (ip, port) => seen.push(`unmatched ${ip}:${String(port)}`),
      markObserved: () => seen.push("observed"),
    });
    const entry: ForwardEntry = {
      host: "api.github.com",
      port: 443,
      trust: "package",
      loopbackIp: "127.0.0.2",
    };
    hooks.onConnectionClosed?.(entry, STATS);
    hooks.onConnectionClosed?.({ ...entry, host: null }, STATS);
    hooks.onRefusedName?.("undeclared.invalid");
    expect(seen).toEqual(["used api.github.com:443", "refused undeclared.invalid"]);
  });
});

describe("decideNetworkMode", () => {
  it("returns 'no-net' when permissions.network is empty", () => {
    expect(decideNetworkMode(basePolicy({ network: [] }), { helperAvailable: true })).toBe(
      "no-net",
    );
  });
  it("returns 'per-host' when helper is available and network non-empty", () => {
    expect(decideNetworkMode(basePolicy({ network: ["a.com"] }), { helperAvailable: true })).toBe(
      "per-host",
    );
  });
  it("returns 'fallback' when helper is missing and network non-empty", () => {
    expect(decideNetworkMode(basePolicy({ network: ["a.com"] }), { helperAvailable: false })).toBe(
      "fallback",
    );
  });
  it("counts wildcards as a declared network", () => {
    const policy: SandboxPolicy = {
      ...basePolicy(),
      firstPartyPolicy: true,
      firstPartyWildcardHosts: ["*-run.googleapis.com"],
    };
    expect(decideNetworkMode(policy, { helperAvailable: true })).toBe("per-host");
    expect(decideNetworkMode(policy, { helperAvailable: false })).toBe("fallback");
  });
});

describe("ownExecutableBind", () => {
  const TARBALL = "/home/owner/.local/bin/nimbus-gateway";

  it("binds this executable's one file, never its directory", () => {
    expect(ownExecutableBind(TARBALL, TARBALL)).toEqual(["--ro-bind", TARBALL, TARBALL]);
  });

  it("an AppImage's mount gets the same", () => {
    const mounted = "/tmp/.mount_nimbusAbC/usr/bin/nimbus-gateway";
    expect(ownExecutableBind(mounted, mounted)).toEqual(["--ro-bind", mounted, mounted]);
  });

  it("adds nothing under /usr, which every view binds", () => {
    const installed = "/usr/lib/nimbus/bin/nimbus-gateway";
    expect(ownExecutableBind(installed, installed)).toEqual([]);
  });

  it("adds nothing for any other command: a policy decides what that can see", () => {
    expect(ownExecutableBind("/home/owner/bin/server", TARBALL)).toEqual([]);
    expect(ownExecutableBind("aws", TARBALL)).toEqual([]);
  });
});

/** The bug this bind fixes: a gateway outside /usr, as a tarball installs it, started no connector. */
describe.skipIf(process.platform !== "linux" || !existsSync("/usr/bin/bwrap"))(
  "a child that is this executable, outside every bound tree, with an empty policy",
  () => {
    function exitOf(cmd: string, ownExecutable: string): Promise<number | null> {
      const runner = createLinuxSandboxRunner({ ownExecutable });
      const cwd = join(mkdtempSync(join(TMP_ROOT, "own-exec-")), "cwd");
      mkdirSync(cwd);
      const child = runner.spawn(cmd, [], { policy: basePolicy(), env: {}, cwd, stdio: "ignore" });
      return new Promise((done) => child.once("exit", (code) => done(code)));
    }

    function installedCopy(): string {
      const dir = join(realpathSync(mkdtempSync(join(TMP_ROOT, "home-"))), ".local", "bin");
      mkdirSync(dir, { recursive: true });
      const copy = join(dir, "nimbus-gateway");
      copyFileSync(realpathSync("/usr/bin/true"), copy);
      chmodSync(copy, 0o755);
      return copy;
    }

    it("starts", async () => {
      const copy = installedCopy();
      expect(await exitOf(copy, copy)).toBe(0);
    });

    it("the same file does not start when it is not this executable, so the test proves the bind", async () => {
      const copy = installedCopy();
      expect(await exitOf(copy, "/usr/bin/nothing-else")).not.toBe(0);
    });
  },
);

/**
 * `networkObserved` is what the runner did, never what the policy asked for. Without a helper a
 * network policy takes the fallback (the whole network, no forwarder), so nothing is observed.
 * Runs where bwrap is and no helper resolves; the forwarder's true case is in
 * linux-forwarder-network.test.ts, which needs the built helper.
 */
describe.skipIf(
  process.platform !== "linux" ||
    !existsSync("/usr/bin/bwrap") ||
    resolveHelperPath(process.execPath, process.env, existsSync) !== null,
)("a spawn with no forwarder is never marked observed", () => {
  function marksOf(policy: SandboxPolicy): Promise<{ code: number | null; marks: number }> {
    let marks = 0;
    const runner = createLinuxSandboxRunner();
    const cwd = join(mkdtempSync(join(TMP_ROOT, "observe-")), "cwd");
    mkdirSync(cwd);
    const child = runner.spawn("/usr/bin/true", [], {
      policy,
      env: {},
      cwd,
      stdio: "ignore",
      observer: {
        used: () => undefined,
        refused: () => undefined,
        unmatched: () => undefined,
        markObserved: () => (marks += 1),
      },
    });
    return new Promise((done) => child.once("exit", (code) => done({ code, marks })));
  }

  it("the fallback, a network policy with no helper", async () => {
    const policy = basePolicy({ network: ["api.github.com"] });
    // The premise, so this cannot pass on a spawn that took some other path.
    expect(decideNetworkMode(policy, { helperAvailable: false })).toBe("fallback");
    expect(await marksOf(policy)).toEqual({ code: 0, marks: 0 });
  });

  it("a policy with no network", async () => {
    expect(await marksOf(basePolicy())).toEqual({ code: 0, marks: 0 });
  });
});

describe("buildBwrapArgv", () => {
  it("uses --unshare-net for no-net mode", () => {
    const argv = buildBwrapArgv(basePolicy(), { mode: "no-net", cwd: CWD });
    expect(argv).toContain("--unshare-net");
    expect(argv).not.toContain("--share-net");
  });
  it("uses --share-net for per-host and fallback", () => {
    const a1 = buildBwrapArgv(basePolicy({ network: ["a.com"] }), {
      mode: "per-host",
      cwd: CWD,
    });
    const a2 = buildBwrapArgv(basePolicy({ network: ["a.com"] }), {
      mode: "fallback",
      cwd: CWD,
    });
    expect(a1).toContain("--share-net");
    expect(a2).toContain("--share-net");
  });
  it("binds the cwd writable", () => {
    const argv = buildBwrapArgv(basePolicy(), { mode: "no-net", cwd: CWD });
    const bindIdx = argv.indexOf("--bind");
    expect(bindIdx).toBeGreaterThanOrEqual(0);
    expect(argv[bindIdx + 1]).toBe(CWD);
    expect(argv[bindIdx + 2]).toBe(CWD);
  });
  it("starts the child IN the cwd, not wherever bwrap falls back to", () => {
    const argv = buildBwrapArgv(basePolicy(), { mode: "no-net", cwd: CWD });
    const idx = argv.indexOf("--chdir");
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(argv[idx + 1]).toBe(CWD);
  });
  it("ro-binds filesystem.read entries", () => {
    const argv = buildBwrapArgv(basePolicy({ filesystem: { read: ["/home/u/docs"], write: [] } }), {
      mode: "no-net",
      cwd: CWD,
    });
    const idx = argv.findIndex((a, i) => a === "--ro-bind" && argv[i + 1] === "/home/u/docs");
    expect(idx).toBeGreaterThanOrEqual(0);
  });
});

describe("the root's program and library directories", () => {
  const MERGED = {
    readlink: (p: string): string | null =>
      ({ "/bin": "usr/bin", "/sbin": "usr/sbin", "/lib": "usr/lib", "/lib64": "usr/lib64" })[p] ??
      null,
    exists: (): boolean => false,
  };
  const SPLIT = {
    readlink: (): string | null => null,
    exists: (p: string): boolean => ["/bin", "/sbin", "/lib", "/lib64"].includes(p),
  };

  it("a merged-usr host gets its own links, since /usr is bound", () => {
    expect(rootDirFlags(MERGED)).toEqual([
      "--symlink",
      "usr/bin",
      "/bin",
      "--symlink",
      "usr/sbin",
      "/sbin",
      "--symlink",
      "usr/lib",
      "/lib",
      "--symlink",
      "usr/lib64",
      "/lib64",
    ]);
  });

  it("a split host gets each directory bound, and what it lacks is left out", () => {
    expect(rootDirFlags(SPLIT)).toEqual([
      "--ro-bind",
      "/bin",
      "/bin",
      "--ro-bind",
      "/sbin",
      "/sbin",
      "--ro-bind",
      "/lib",
      "/lib",
      "--ro-bind",
      "/lib64",
      "/lib64",
    ]);
  });

  it("a link out of /usr is bound through, since its target is not otherwise there", () => {
    const flags = rootDirFlags({
      readlink: (p) => (p === "/lib64" ? "/opt/lib64" : null),
      exists: () => false,
    });
    expect(flags.join(" ")).toContain("--ro-bind /lib64 /lib64");
  });

  it("every mode gets them, and every mode unshares the pid namespace that bounds a child's signals", () => {
    for (const mode of ["no-net", "per-host", "fallback"] as const) {
      const argv = buildBwrapArgv(basePolicy(), { mode, cwd: CWD, rootLookup: MERGED });
      expect(argv.join(" ")).toContain("--symlink usr/bin /bin");
      expect(argv).toContain("--unshare-pid");
    }
  });
});

describe("the resolver file", () => {
  const bindOf = (argv: readonly string[], path: string): boolean =>
    argv.some((a, i) => a === "--ro-bind" && argv[i + 1] === path && argv[i + 2] === path);
  const STUB = "/run/systemd/resolve/stub-resolv.conf";

  it("a child on the host's network gets the file behind Ubuntu's symlink", () => {
    const argv = buildBwrapArgv(basePolicy({ network: ["a.com"] }), {
      mode: "fallback",
      cwd: CWD,
      resolverFile: STUB,
    });
    expect(bindOf(argv, STUB)).toBe(true);
  });

  it("a child behind the forwarder never does: it reads the generated file", () => {
    const argv = buildBwrapArgv(basePolicy({ network: ["a.com"] }), {
      mode: "per-host",
      cwd: CWD,
      resolverFile: STUB,
    });
    expect(bindOf(argv, STUB)).toBe(false);
  });

  it("a no-network child does not", () => {
    const argv = buildBwrapArgv(basePolicy(), { mode: "no-net", cwd: CWD, resolverFile: STUB });
    expect(bindOf(argv, STUB)).toBe(false);
  });

  it("nothing to bind adds nothing", () => {
    const argv = buildBwrapArgv(basePolicy({ network: ["a.com"] }), {
      mode: "fallback",
      cwd: CWD,
      resolverFile: null,
    });
    expect(argv).toEqual(
      buildBwrapArgv(basePolicy({ network: ["a.com"] }), { mode: "fallback", cwd: CWD }),
    );
  });

  it("resolverFileToBind returns a target outside the bound trees", () => {
    expect(resolverFileToBind(() => STUB)).toBe(STUB);
    expect(resolverFileToBind(() => "/run/NetworkManager/resolv.conf")).toBe(
      "/run/NetworkManager/resolv.conf",
    );
  });

  it("resolverFileToBind adds nothing for a target already bound", () => {
    expect(resolverFileToBind(() => "/etc/resolv.conf")).toBeNull();
    expect(resolverFileToBind(() => "/usr/lib/systemd/resolv.conf")).toBeNull();
  });

  it("resolverFileToBind adds nothing when the file cannot be resolved", () => {
    expect(
      resolverFileToBind(() => {
        throw new Error("ENOENT");
      }),
    ).toBeNull();
  });
});

describe("resolveHelperPath", () => {
  const OVERRIDE = "/opt/helper";
  const BESIDE = "/opt/nimbus/nimbus-sandbox-helper";
  const INSTALLED = "/usr/lib/nimbus/bin/nimbus-sandbox-helper";
  const EXEC = "/opt/nimbus/nimbus-gateway";
  const only =
    (...present: string[]) =>
    (p: string): boolean =>
      present.includes(p);

  it("an override wins over everything", () => {
    const env = { NIMBUS_SANDBOX_HELPER_PATH: OVERRIDE };
    expect(resolveHelperPath(EXEC, env, only(OVERRIDE, BESIDE, INSTALLED))).toBe(OVERRIDE);
  });
  it("an override naming nothing is null, and does not fall through to another binary", () => {
    const env = { NIMBUS_SANDBOX_HELPER_PATH: OVERRIDE };
    expect(resolveHelperPath(EXEC, env, only(BESIDE, INSTALLED))).toBeNull();
  });
  it("next, a helper beside the executable", () => {
    expect(resolveHelperPath(EXEC, {}, only(BESIDE, INSTALLED))).toBe(BESIDE);
  });
  it("next, the installed path", () => {
    expect(resolveHelperPath(EXEC, {}, only(INSTALLED))).toBe(INSTALLED);
  });
  it("else null", () => {
    expect(resolveHelperPath(EXEC, {}, only())).toBeNull();
  });
});

// Phase 28 AD5b-1 (I15). A regression pin of an order that already holds, not new logic: every read
// bind comes before every write bind, so when a read path sits INSIDE a write directory the later
// write bind covers it and the write wins. The owner approved writing the whole directory.
describe("buildBwrapArgv: a write directory is bound after every read path (the write wins)", () => {
  it("binds a read path nested in a write directory first, then the directory read-write", () => {
    const argv = buildBwrapArgv(
      basePolicy({
        filesystem: { read: ["/data/out/inner", "/data/out", "/ref"], write: ["/data/out"] },
      }),
      { mode: "no-net", cwd: CWD },
    );
    const at = (flag: string, path: string): number =>
      argv.findIndex((a, i) => a === flag && argv[i + 1] === path && argv[i + 2] === path);
    const write = at("--bind", "/data/out");
    expect(write).toBeGreaterThan(0);
    for (const read of ["/data/out/inner", "/data/out", "/ref"]) {
      const ro = at("--ro-bind", read);
      expect(ro).toBeGreaterThan(0);
      expect(ro).toBeLessThan(write);
    }
    // Nothing is bound after the write directory: it is the last word on that path.
    expect(argv.slice(write)).toEqual(["--bind", "/data/out", "/data/out"]);
  });
});
