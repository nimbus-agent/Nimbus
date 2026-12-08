import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import {
  type CliIo,
  executeStagingPlan,
  expectedSidecarPaths,
  expectedStagedPaths,
  planDesktopStaging,
  runCli,
  type StageInputs,
  verifyStagedLayout,
} from "./stage-desktop-sidecars.ts";

const TMP = mkdtempSync(join(tmpdir(), "nimbus-desktop-stage-"));
afterAll(() => {
  rmSync(TMP, { recursive: true, force: true });
});

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const TAURI_DIR = join(REPO_ROOT, "packages", "ui", "src-tauri");
const SCRIPT = fileURLToPath(new URL("./stage-desktop-sidecars.ts", import.meta.url));

const WIN = "x86_64-pc-windows-msvc";
const MAC = "aarch64-apple-darwin";
const LINUX = "x86_64-unknown-linux-gnu";

let dirCounter = 0;
function freshDir(label: string): string {
  dirCounter += 1;
  const dir = join(TMP, `${label}-${String(dirCounter)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function inputs(platform: NodeJS.Platform, targetTriple: string): StageInputs {
  const ext = platform === "win32" ? ".exe" : "";
  return {
    platform,
    targetTriple,
    gatewayPath: join("in", `gw${ext}`),
    cliPath: join("in", `cli${ext}`),
    sidecarDir: join("in", "side"),
  };
}

function destNames(platform: NodeJS.Platform, triple: string): string[] {
  const plan = planDesktopStaging(inputs(platform, triple), "out");
  return plan.copies.map((c) => basename(c.to)).sort();
}

describe("planDesktopStaging", () => {
  test("win32: triple-suffixed .exe sidecars, the sandbox helper and vec0.dll", () => {
    const plan = planDesktopStaging(inputs("win32", WIN), "out");
    expect(destNames("win32", WIN)).toEqual([
      `nimbus-gateway-${WIN}.exe`,
      `nimbus-sandbox-helper-${WIN}.exe`,
      `nimbus-${WIN}.exe`,
      "vec0.dll",
    ]);
    const gw = plan.copies.find((c) => basename(c.to) === `nimbus-gateway-${WIN}.exe`);
    expect(gw?.from).toBe(join("in", "gw.exe"));
    expect(gw?.to).toBe(join("out", `nimbus-gateway-${WIN}.exe`));
    const helper = plan.copies.find((c) => basename(c.to).startsWith("nimbus-sandbox-helper"));
    expect(helper?.from).toBe(join("in", "side", "nimbus-sandbox-helper.exe"));
  });

  test("darwin aarch64: no sandbox helper; vec0.dylib and libsqlite3.dylib copied", () => {
    expect(destNames("darwin", MAC)).toEqual([
      "libsqlite3.dylib",
      `nimbus-${MAC}`,
      `nimbus-gateway-${MAC}`,
      "vec0.dylib",
    ]);
    const plan = planDesktopStaging(inputs("darwin", MAC), "out");
    const sqlite = plan.copies.find((c) => basename(c.to) === "libsqlite3.dylib");
    expect(sqlite?.from).toBe(join("in", "side", "libsqlite3.dylib"));
  });

  test("linux: the sandbox helper (no extension) and vec0.so", () => {
    expect(destNames("linux", LINUX)).toEqual([
      `nimbus-gateway-${LINUX}`,
      `nimbus-sandbox-helper-${LINUX}`,
      `nimbus-${LINUX}`,
      "vec0.so",
    ]);
  });

  test("the channel marker is nimbus-channel holding exactly `desktop`", () => {
    for (const [platform, triple] of [
      ["win32", WIN],
      ["darwin", MAC],
      ["linux", LINUX],
    ] as const) {
      const plan = planDesktopStaging(inputs(platform, triple), "out");
      expect(plan.marker.path).toBe(join("out", "nimbus-channel"));
      expect(plan.marker.content).toBe("desktop");
    }
  });
});

/** Real source files for a plan, so `executeStagingPlan` has something to copy. */
function materialize(
  platform: NodeJS.Platform,
  triple: string,
): { plan: ReturnType<typeof planDesktopStaging>; out: string } {
  const src = freshDir("src");
  const side = join(src, "side");
  mkdirSync(side, { recursive: true });
  const ext = platform === "win32" ? ".exe" : "";
  const stage: StageInputs = {
    platform,
    targetTriple: triple,
    gatewayPath: join(src, `gw${ext}`),
    cliPath: join(src, `cli${ext}`),
    sidecarDir: side,
  };
  const out = freshDir("out");
  const plan = planDesktopStaging(stage, out);
  for (const c of plan.copies) writeFileSync(c.from, `bytes of ${basename(c.from)}`);
  return { plan, out };
}

describe("executeStagingPlan", () => {
  test("copies every file and writes the marker with no newline", () => {
    const { plan, out } = materialize("linux", LINUX);
    executeStagingPlan(plan, "linux", { chmod: () => undefined });
    for (const c of plan.copies) {
      expect(readFileSync(c.to, "utf8")).toBe(readFileSync(c.from, "utf8"));
    }
    expect(readFileSync(join(out, "nimbus-channel"), "utf8")).toBe("desktop");
    expect(verifyStagedLayout("linux", LINUX, out)).toEqual([]);
  });

  test("every staged executable gets 0o755 off Windows, and nothing is chmodded on Windows", () => {
    for (const [platform, triple] of [
      ["linux", LINUX],
      ["darwin", MAC],
    ] as const) {
      const { plan } = materialize(platform, triple);
      const calls: Array<{ path: string; mode: number }> = [];
      executeStagingPlan(plan, platform, { chmod: (path, mode) => calls.push({ path, mode }) });
      const execs = plan.copies.map((c) => c.to).filter((p) => basename(p).startsWith("nimbus"));
      const generated = new Set(plan.generated.map((g) => g.path));
      const copyCalls = calls.filter((c) => !generated.has(c.path));
      expect(copyCalls.map((c) => c.path).sort()).toEqual(execs.sort());
      expect(copyCalls.every((c) => c.mode === 0o755)).toBe(true);
      // Linux also chmods each generated packaging file to its own mode; elsewhere there are none.
      expect(calls.filter((c) => generated.has(c.path))).toEqual(
        plan.generated.map((g) => ({ path: g.path, mode: g.mode })),
      );
      expect(generated.size).toBe(platform === "linux" ? 13 : 0);
    }
    const { plan: winPlan } = materialize("win32", WIN);
    const winCalls: string[] = [];
    executeStagingPlan(winPlan, "win32", { chmod: (path) => winCalls.push(path) });
    expect(winCalls).toEqual([]);

    // The real mode bit, where the host has one. Windows has no POSIX execute bit to read back,
    // so there the injected-chmod assertions above are the whole proof — nothing is skipped.
    if (process.platform !== "win32") {
      const { plan: realPlan } = materialize("linux", LINUX);
      executeStagingPlan(realPlan, "linux");
      const gw = realPlan.copies.find((c) => basename(c.to).startsWith("nimbus-gateway"));
      expect(gw).toBeDefined();
      if (gw !== undefined) expect(statSync(gw.to).mode & 0o777).toBe(0o755);
    }
  });
});

describe("verifyStagedLayout", () => {
  test("an empty directory lists every expected staged path", () => {
    const out = freshDir("empty");
    expect(
      verifyStagedLayout("win32", WIN, out)
        .map((p) => basename(p))
        .sort(),
    ).toEqual([
      "nimbus-channel",
      `nimbus-gateway-${WIN}.exe`,
      `nimbus-sandbox-helper-${WIN}.exe`,
      `nimbus-${WIN}.exe`,
      "vec0.dll",
    ]);
    expect(
      verifyStagedLayout("darwin", MAC, out)
        .map((p) => basename(p))
        .sort(),
    ).toEqual([
      "libsqlite3.dylib",
      `nimbus-${MAC}`,
      "nimbus-channel",
      `nimbus-gateway-${MAC}`,
      "vec0.dylib",
    ]);
    for (const p of verifyStagedLayout("linux", LINUX, out)) expect(p.startsWith(out)).toBe(true);
  });
});

function fakeIo(
  platform: NodeJS.Platform,
  triple: string,
): CliIo & { stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    platform,
    hostTriple: () => triple,
    runDev: () => {
      throw new Error("--dev must not run in this test");
    },
    out: (s) => stdout.push(s),
    err: (s) => stderr.push(s),
    stdout,
    stderr,
  };
}

describe("runCli", () => {
  test("a missing input exits non-zero, names the file and points at desktop:stage --dev", async () => {
    const side = freshDir("side");
    const missing = join(freshDir("in"), "nimbus-gateway.exe");
    const io = fakeIo("win32", WIN);
    const code = await runCli(
      [
        "--gateway",
        missing,
        "--cli",
        missing,
        "--sidecar-dir",
        side,
        "--target-triple",
        WIN,
        "--out",
        freshDir("out"),
      ],
      io,
    );
    expect(code).not.toBe(0);
    const msg = io.stderr.join("");
    expect(msg).toContain(missing);
    expect(msg).toContain("bun run desktop:stage -- --dev");
  });

  test("--verify on an empty directory exits 1 with every missing path and the hint", async () => {
    const out = freshDir("verify");
    const io = fakeIo("linux", LINUX);
    const code = await runCli(["--verify", "--out", out], io);
    expect(code).toBe(1);
    const msg = io.stderr.join("");
    for (const p of verifyStagedLayout("linux", LINUX, out)) expect(msg).toContain(p);
    expect(msg).toContain("bun run desktop:stage -- --dev");
  });

  test("--verify on a complete layout exits 0", async () => {
    const { plan, out } = materialize("linux", LINUX);
    executeStagingPlan(plan, "linux", { chmod: () => undefined });
    const io = fakeIo("linux", LINUX);
    expect(await runCli(["--verify", "--out", out, "--target-triple", LINUX], io)).toBe(0);
  });

  test("an unknown flag is rejected by name, with the valid flags listed", async () => {
    const io = fakeIo("linux", LINUX);
    const code = await runCli(["--verfy", "--out", freshDir("typo")], io);
    expect(code).not.toBe(0);
    const msg = io.stderr.join("");
    expect(msg).toContain('"--verfy"');
    for (const f of [
      "--verify",
      "--dev",
      "--gateway",
      "--cli",
      "--sidecar-dir",
      "--target-triple",
      "--out",
    ]) {
      expect(msg).toContain(f);
    }
    expect(io.stdout).toEqual([]);
  });

  test("the real CLI process exits non-zero on a missing input", () => {
    const missing = join(freshDir("in"), "absent-gateway");
    const proc = Bun.spawnSync(
      [
        process.execPath,
        SCRIPT,
        "--gateway",
        missing,
        "--cli",
        missing,
        "--sidecar-dir",
        freshDir("side"),
        "--target-triple",
        LINUX,
        "--out",
        freshDir("out"),
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(proc.exitCode).not.toBe(0);
    const msg = proc.stderr.toString();
    expect(msg).toContain(missing);
    expect(msg).toContain("bun run desktop:stage -- --dev");
  });
});

// ── The four Tauri config files must declare exactly what the stager stages ─────────────────

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

function isObject(v: Json | undefined): v is { [k: string]: Json } {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** RFC 7396 JSON merge patch — how Tauri lays `tauri.<os>.conf.json` over the base. */
function mergePatch(target: Json, patch: Json): Json {
  if (!isObject(patch)) return patch;
  const result: { [k: string]: Json } = isObject(target) ? { ...target } : {};
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete result[k];
    else result[k] = mergePatch(result[k] ?? null, v);
  }
  return result;
}

function readConf(name: string): Json {
  return JSON.parse(readFileSync(join(TAURI_DIR, name), "utf8")) as Json;
}

function stringList(v: Json | undefined): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is string => typeof x === "string");
}

function declaredStagedNames(platform: NodeJS.Platform, triple: string, osFile: string): string[] {
  const merged = mergePatch(readConf("tauri.conf.json"), readConf(osFile));
  const bundle = isObject(merged) ? merged["bundle"] : undefined;
  if (!isObject(bundle)) throw new Error("no bundle section");
  const ext = platform === "win32" ? ".exe" : "";
  const sources: string[] = [];
  for (const bin of stringList(bundle["externalBin"])) sources.push(`${bin}-${triple}${ext}`);
  const resources = bundle["resources"];
  if (isObject(resources)) {
    for (const [from, to] of Object.entries(resources)) {
      // The destination must be the bare file name: the gateway resolves these beside its own exe,
      // so a destination like "lib/vec0.dll" would install where nothing looks.
      expect(to).toBe(basename(from));
      // A tracked source file (the Windows install helper and its lib,
      // nsis/nimbus-install-helper.ps1 and nsis/nimbus-install-helper-lib.ps1) is bundled from
      // the repo, not staged: it must exist in the checkout instead.
      if (!from.startsWith("binaries/")) {
        expect(existsSync(join(TAURI_DIR, from))).toBe(true);
        continue;
      }
      sources.push(from);
    }
  }
  const mac = bundle["macOS"];
  if (platform === "darwin" && isObject(mac)) sources.push(...stringList(mac["frameworks"]));
  // Linux packages: each format's `files` sources and its maintainer `*Script` paths.
  const linux = bundle["linux"];
  for (const format of ["appimage", "deb", "rpm"]) {
    const section = platform === "linux" && isObject(linux) ? linux[format] : undefined;
    if (!isObject(section)) continue;
    const files = section["files"];
    if (isObject(files)) sources.push(...Object.values(files).map(String));
    for (const [k, v] of Object.entries(section)) {
      if (k.endsWith("Script") && typeof v === "string") sources.push(v);
    }
  }
  for (const s of sources) expect(s.startsWith("binaries/")).toBe(true);
  // The deb and rpm share the wrapper sources.
  return [...new Set(sources.map((s) => s.slice("binaries/".length)))].sort();
}

describe("Tauri config files agree with the stager", () => {
  const empty = freshDir("conf");
  for (const [platform, triple, osFile] of [
    ["win32", WIN, "tauri.windows.conf.json"],
    ["darwin", MAC, "tauri.macos.conf.json"],
    ["linux", LINUX, "tauri.linux.conf.json"],
  ] as const) {
    test(`${osFile}: declared externalBin/resources/frameworks/files == expectedStagedPaths`, () => {
      // `linux/packages.conf.json` is the `tauri build --config` overlay: passed, never declared.
      const overlay = "linux/packages.conf.json";
      const staged = expectedStagedPaths(platform, triple, empty).map((p) =>
        relative(empty, p).split("\\").join("/"),
      );
      expect(staged.includes(overlay)).toBe(platform === "linux");
      const declared = declaredStagedNames(platform, triple, osFile);
      expect(declared).not.toContain(overlay);
      expect(declared).toEqual(staged.filter((p) => p !== overlay).sort());
    });
  }

  test("the base declares no bundle.targets (each OS file sets its own)", () => {
    const base = readConf("tauri.conf.json");
    const bundle = isObject(base) ? base["bundle"] : undefined;
    expect(isObject(bundle) && "targets" in bundle).toBe(false);
  });

  test("the macOS merge keeps the base's macOS keys", () => {
    const merged = mergePatch(readConf("tauri.conf.json"), readConf("tauri.macos.conf.json"));
    const bundle = isObject(merged) ? merged["bundle"] : undefined;
    const mac = isObject(bundle) ? bundle["macOS"] : undefined;
    expect(isObject(mac) && mac["minimumSystemVersion"]).toBe("13.0");
  });

  test("setup-rust-tauri creates a placeholder for every staged name, per OS", () => {
    const action = readFileSync(
      join(REPO_ROOT, ".github", "actions", "setup-rust-tauri", "action.yml"),
      "utf8",
    );
    // The shell's own `${triple}` stands in for the triple, so plan with that literal text.
    const shellTriple = "$" + "{triple}";
    for (const [platform, runnerOs] of [
      ["win32", "Windows"],
      ["darwin", "macOS"],
      ["linux", "Linux"],
    ] as const) {
      const arm = new RegExp(`^\\s*${runnerOs}\\)\\s*\\n\\s*names="([^"]*)"`, "m").exec(action);
      expect(arm).not.toBeNull();
      const declared = (arm?.[1] ?? "")
        .split(/\s+/)
        .filter((n) => n !== "")
        .sort();
      // tauri-build checks only externalBin/resources/frameworks: the sidecars and the marker.
      const expected = expectedSidecarPaths(platform, shellTriple, empty)
        .map((p) => basename(p))
        .sort();
      expect(declared).toEqual(expected);
    }
  });

  test("the staged directory is git-ignored", () => {
    expect(readFileSync(join(TAURI_DIR, ".gitignore"), "utf8")).toMatch(/^\/binaries\/$/m);
  });
});
