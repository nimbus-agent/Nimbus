import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { LINUX_RESOURCE_DIR, linuxPackagingFiles } from "./linux-packaging.ts";
import {
  executeStagingPlan,
  expectedSidecarPaths,
  expectedStagedPaths,
  planDesktopStaging,
  readDesktopVersion,
  type StageInputs,
  verifyStagedLayout,
} from "./stage-desktop-sidecars.ts";
import { isObject, type Json } from "./tauri-conf-test-helpers.ts";

/**
 * The Linux half of desktop staging (Phase 9 slice 3c): the generated package scripts, wrappers,
 * channel markers and `tauri build --config` overlay, and `tauri.linux.conf.json`'s declaration
 * of them. Every test injects `platform: "linux"` and writes only under a temp dir, so it runs on
 * every OS; nothing here runs a rendered script or a package tool.
 */

const TMP = mkdtempSync(join(tmpdir(), "nimbus-desktop-stage-linux-"));
afterAll(() => {
  rmSync(TMP, { recursive: true, force: true });
});

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const TAURI_DIR = join(REPO_ROOT, "packages", "ui", "src-tauri");
const LINUX = "x86_64-unknown-linux-gnu";
const V = "12.4.0";

let dirCounter = 0;
function freshDir(label: string): string {
  dirCounter += 1;
  const dir = join(TMP, `${label}-${String(dirCounter)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function posixRel(from: string, to: string): string {
  return relative(from, to).split("\\").join("/");
}

/** A Linux plan whose copy sources exist, staged into a fresh `out`. */
function materialize(version: string): {
  plan: ReturnType<typeof planDesktopStaging>;
  out: string;
} {
  const src = freshDir("src");
  const side = join(src, "side");
  mkdirSync(side, { recursive: true });
  const stage: StageInputs = {
    platform: "linux",
    targetTriple: LINUX,
    gatewayPath: join(src, "gw"),
    cliPath: join(src, "cli"),
    sidecarDir: side,
  };
  const out = freshDir("out");
  const plan = planDesktopStaging(stage, out, version);
  for (const c of plan.copies) writeFileSync(c.from, `bytes of ${basename(c.from)}`);
  return { plan, out };
}

describe("readDesktopVersion", () => {
  test("reads tauri.conf.json's version, and throws on an invalid one", () => {
    expect(readDesktopVersion()).toMatch(/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/);
    const bad = join(freshDir("conf"), "tauri.conf.json");
    writeFileSync(bad, JSON.stringify({ version: "x" }));
    expect(() => readDesktopVersion(bad)).toThrow(bad);
    const none = join(freshDir("conf"), "tauri.conf.json");
    writeFileSync(none, JSON.stringify({ productName: "Nimbus" }));
    expect(() => readDesktopVersion(none)).toThrow(none);
    const missing = join(freshDir("conf"), "absent.json");
    expect(() => readDesktopVersion(missing)).toThrow(missing);
  });
});

describe("planDesktopStaging on Linux", () => {
  test("generates the 13 packaging files under linux/", () => {
    const out = "out";
    const plan = planDesktopStaging(
      { platform: "linux", targetTriple: LINUX, gatewayPath: "", cliPath: "", sidecarDir: "" },
      out,
      V,
    );
    expect(plan.generated.map((g) => posixRel(out, g.path))).toEqual(
      linuxPackagingFiles(V).map((f) => `linux/${f.name}`),
    );
    expect(plan.generated).toHaveLength(13);
    for (const [platform, triple] of [
      ["darwin", "aarch64-apple-darwin"],
      ["win32", "x86_64-pc-windows-msvc"],
    ] as const) {
      const other = planDesktopStaging(
        { platform, targetTriple: triple, gatewayPath: "", cliPath: "", sidecarDir: "" },
        out,
        V,
      );
      expect(other.generated).toEqual([]);
    }
  });

  test("expectedStagedPaths is expectedSidecarPaths plus the generated paths", () => {
    const out = freshDir("expected");
    const sidecars = expectedSidecarPaths("linux", LINUX, out);
    const all = expectedStagedPaths("linux", LINUX, out, V);
    expect(all).toEqual([
      ...sidecars,
      ...linuxPackagingFiles(V).map((f) => join(out, "linux", f.name)),
    ]);
    expect(sidecars.map((p) => basename(p))).toContain("nimbus-channel");
  });

  test("an invalid version is refused before anything is planned", () => {
    expect(() =>
      planDesktopStaging(
        { platform: "linux", targetTriple: LINUX, gatewayPath: "", cliPath: "", sidecarDir: "" },
        "out",
        "not-a-version",
      ),
    ).toThrow("not-a-version");
  });
});

describe("executeStagingPlan on Linux", () => {
  test("writes each generated file's content and chmods it to its mode", () => {
    const { plan, out } = materialize(V);
    const calls = new Map<string, number>();
    executeStagingPlan(plan, "linux", { chmod: (path, mode) => calls.set(path, mode) });
    expect(readFileSync(join(out, "linux", "nimbus-channel-apt"), "utf8")).toBe("apt");
    expect(readFileSync(join(out, "linux", "nimbus-channel-yum"), "utf8")).toBe("yum");
    for (const f of linuxPackagingFiles(V)) {
      expect(readFileSync(join(out, "linux", f.name), "utf8")).toBe(f.content);
    }
    expect(calls.get(join(out, "linux", "nimbus"))).toBe(0o755);
    expect(calls.get(join(out, "linux", "deb-postinst"))).toBe(0o755);
    expect(calls.get(join(out, "linux", "packages.conf.json"))).toBe(0o644);
    expect(calls.get(join(out, "linux", "rpm-pre"))).toBe(0o644);
  });

  test("on Windows the generated files are written but nothing is chmodded", () => {
    const { plan, out } = materialize(V);
    const calls: string[] = [];
    // The plan is Linux's; executing it with platform win32 isolates the chmod skip.
    executeStagingPlan(plan, "win32", { chmod: (path) => calls.push(path) });
    expect(calls).toEqual([]);
    expect(readFileSync(join(out, "linux", "nimbus-channel-apt"), "utf8")).toBe("apt");
  });
});

describe("verifyStagedLayout on Linux", () => {
  const stale = (path: string, version: string): string =>
    `${path} (stale: not what version ${version} renders)`;

  test("reports a missing generated file, and nothing for a current staging", () => {
    const { plan, out } = materialize(V);
    executeStagingPlan(plan, "linux", { chmod: () => undefined });
    expect(verifyStagedLayout("linux", LINUX, out, V)).toEqual([]);

    rmSync(join(out, "linux", "deb-prerm"));
    expect(verifyStagedLayout("linux", LINUX, out, V)).toEqual([join(out, "linux", "deb-prerm")]);
  });

  test("a staging for another version reports every file that version renders differently", () => {
    const { plan, out } = materialize("12.3.0");
    executeStagingPlan(plan, "linux", { chmod: () => undefined });
    const current = new Map(linuxPackagingFiles(V).map((f) => [f.name, f.content]));
    const differing = linuxPackagingFiles("12.3.0")
      .filter((f) => current.get(f.name) !== f.content)
      .map((f) => f.name);
    // The version-embedding files: the overlay's relations, the deb preinst and the rpm %pre.
    expect(differing).toEqual(["deb-preinst", "rpm-pre", "packages.conf.json"]);
    expect(verifyStagedLayout("linux", LINUX, out, V)).toEqual(
      differing.map((name) => stale(join(out, "linux", name), V)),
    );
  });

  test("a same-version renderer change (bytes differ, version equal) is stale", () => {
    const { plan, out } = materialize(V);
    executeStagingPlan(plan, "linux", { chmod: () => undefined });
    // As an older build of linux-packaging.ts would have left them: same V, other bytes.
    const postinst = join(out, "linux", "deb-postinst");
    writeFileSync(postinst, `${readFileSync(postinst, "utf8")}# older renderer\n`);
    const overlay = join(out, "linux", "packages.conf.json");
    writeFileSync(overlay, "{ not json");
    expect(verifyStagedLayout("linux", LINUX, out, V)).toEqual([
      stale(postinst, V),
      stale(overlay, V),
    ]);
  });
});

// ── tauri.linux.conf.json declares exactly the staged Linux packaging files ──────────────────

function obj(v: Json | undefined, what: string): { [k: string]: Json } {
  if (!isObject(v)) throw new Error(`tauri.linux.conf.json: ${what} is not an object`);
  return v;
}

function linuxBundle(): { [k: string]: Json } {
  const conf = JSON.parse(readFileSync(join(TAURI_DIR, "tauri.linux.conf.json"), "utf8")) as Json;
  return obj(obj(conf, "the root")["bundle"], "bundle");
}

const SCRIPT_KEYS = [
  "preInstallScript",
  "postInstallScript",
  "preRemoveScript",
  "postRemoveScript",
];

describe("tauri.linux.conf.json declares the generated files", () => {
  const bundle = linuxBundle();
  const linux = obj(bundle["linux"], "bundle.linux");
  const appimage = obj(linux["appimage"], "bundle.linux.appimage");
  const deb = obj(linux["deb"], "bundle.linux.deb");
  const rpm = obj(linux["rpm"], "bundle.linux.rpm");
  const channel = `${LINUX_RESOURCE_DIR}/nimbus-channel`;

  test("every files source and script path is a staged path", () => {
    const staged = new Set(
      expectedStagedPaths("linux", LINUX, "binaries", V).map((p) => p.split("\\").join("/")),
    );
    const declared: string[] = [];
    for (const section of [appimage, deb, rpm]) {
      declared.push(...Object.values(obj(section["files"], "files")).map(String));
    }
    for (const section of [deb, rpm]) {
      for (const key of SCRIPT_KEYS) declared.push(String(section[key]));
    }
    // appimage's marker; deb's and rpm's marker + two wrappers; four scripts each.
    expect(declared).toHaveLength(1 + 3 + 3 + 4 + 4);
    for (const d of declared) expect(staged.has(d)).toBe(true);
    expect(deb["preInstallScript"]).toBe("binaries/linux/deb-preinst");
    expect(rpm["preInstallScript"]).toBe("binaries/linux/rpm-pre");
  });

  // Phase 9 slice 4b-1 (3c's R6): Tauri's default rpm payload is gzip 6. zstd 19 keeps the desktop rpm
  // small on the release and in the dnf repo; tauri-utils reads it as `{ type, level }`.
  test("the rpm payload is zstd 19", () => {
    expect(rpm["compression"]).toEqual({ type: "zstd", level: 19 });
  });

  test("each package installs its own channel marker, and resources carries none", () => {
    const resources = obj(bundle["resources"], "bundle.resources");
    expect(resources).toEqual({ "binaries/vec0.so": "vec0.so" });
    expect(obj(appimage["files"], "appimage.files")).toEqual({
      [channel]: "binaries/nimbus-channel",
    });
    expect(obj(deb["files"], "deb.files")).toEqual({
      [channel]: "binaries/linux/nimbus-channel-apt",
      "/usr/local/bin/nimbus": "binaries/linux/nimbus",
      "/usr/local/bin/nimbus-gateway": "binaries/linux/nimbus-gateway",
    });
    expect(obj(rpm["files"], "rpm.files")).toEqual({
      [channel]: "binaries/linux/nimbus-channel-yum",
      "/usr/local/bin/nimbus": "binaries/linux/nimbus",
      "/usr/local/bin/nimbus-gateway": "binaries/linux/nimbus-gateway",
    });
  });

  // Owner ruling 2026-12-08: the rpm never replaces nimbus-headless on its own. A failed %pre
  // does not stop dnf5's obsolete-erase, so an Obsoletes could erase a NEWER headless; the shared
  // /usr/local/bin files make rpm refuse a plain install instead, and `dnf swap` is the upgrade.
  test("relations: bubblewrap on both, no rpm relation to headless, the deb's versioned ones are the overlay's", () => {
    expect(deb["depends"]).toEqual(["bubblewrap"]);
    expect(rpm["depends"]).toEqual(["bubblewrap"]);
    for (const key of ["obsoletes", "provides", "conflicts"]) expect(key in rpm).toBe(false);
    for (const key of ["provides", "conflicts", "replaces"]) expect(key in deb).toBe(false);
  });

  test("the deb names a Section, which reprepro needs to take it into the apt repo", () => {
    expect(deb["section"]).toBe("utils");
  });

  test("no destination is both a resource and a files entry", () => {
    const resources = obj(bundle["resources"], "bundle.resources");
    const resourceDests = Object.values(resources).map(
      (to) => `${LINUX_RESOURCE_DIR}/${String(to)}`,
    );
    for (const section of [appimage, deb, rpm]) {
      for (const dest of Object.keys(obj(section["files"], "files"))) {
        expect(resourceDests).not.toContain(dest);
      }
    }
  });
});
