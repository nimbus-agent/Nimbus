import { afterEach, describe, expect, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildDesktopManifest,
  expectedPublished,
  latestDownloadNames,
  main,
  publishedName,
  stageDesktopAssets,
  UPDATER_PLATFORMS,
  verifiedSignatures,
} from "./desktop-release-assets.ts";

const FIXTURES = join(import.meta.dir, "fixtures", "updater-sig");
/** The throwaway key of slice 4a's fixture: artifact.bin is signed with it for version 1.2.3. */
const TEST_PUB = readFileSync(join(FIXTURES, "test.key.pub"), "utf8");

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "desktop-assets-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** The four artifacts as download-artifact lays them out, one file per bundle (any content). */
function bundles(v: string, opts: { asc: boolean; updater: boolean }): string {
  const root = tmp();
  const put = (leg: string, sub: string, name: string) => {
    const d = join(root, `nimbus-desktop-${leg}`, sub);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, name), name);
  };
  const linux = [`Nimbus_${v}_amd64.AppImage`, `Nimbus_${v}_amd64.deb`, `Nimbus-${v}-1.x86_64.rpm`];
  const subs = ["appimage", "deb", "rpm"];
  linux.forEach((n, i) => {
    put("linux-x64", subs[i] ?? "", n);
    if (opts.asc) put("linux-x64", subs[i] ?? "", `${n}.asc`);
  });
  if (opts.updater) put("linux-x64", "appimage", `Nimbus_${v}_amd64.AppImage.sig`);
  put("windows-x64", "nsis", `Nimbus_${v}_x64-setup.exe`);
  if (opts.updater) put("windows-x64", "nsis", `Nimbus_${v}_x64-setup.exe.sig`);
  for (const [leg, arch] of [
    ["macos-arm64", "aarch64"],
    ["macos-x64", "x64"],
  ] as const) {
    put(leg, "dmg", `Nimbus_${v}_${arch}.dmg`);
    if (opts.updater) {
      put(leg, "macos", `Nimbus_${v}_${arch}.app.tar.gz`);
      put(leg, "macos", `Nimbus_${v}_${arch}.app.tar.gz.sig`);
    }
  }
  return root;
}

describe("publishedName", () => {
  test("maps every bundle kind to its nimbus-desktop name", () => {
    const v = "12.5.0";
    expect(publishedName(`Nimbus_${v}_amd64.AppImage`, v)).toBe(
      "nimbus-desktop-linux-x86_64.AppImage",
    );
    expect(publishedName(`Nimbus_${v}_amd64.AppImage.sig`, v)).toBe(
      "nimbus-desktop-linux-x86_64.AppImage.sig",
    );
    expect(publishedName(`Nimbus_${v}_amd64.AppImage.asc`, v)).toBe(
      "nimbus-desktop-linux-x86_64.AppImage.asc",
    );
    expect(publishedName(`Nimbus_${v}_amd64.deb`, v)).toBe(`nimbus-desktop_${v}_amd64.deb`);
    expect(publishedName(`Nimbus-${v}-1.x86_64.rpm.asc`, v)).toBe(
      `nimbus-desktop-${v}-x86_64.rpm.asc`,
    );
    expect(publishedName(`Nimbus_${v}_x64-setup.exe`, v)).toBe(
      "nimbus-desktop-windows-x64-setup.exe",
    );
    expect(publishedName(`Nimbus_${v}_aarch64.dmg`, v)).toBe("nimbus-desktop-macos-arm64.dmg");
    expect(publishedName(`Nimbus_${v}_x64.dmg`, v)).toBe("nimbus-desktop-macos-x64.dmg");
    expect(publishedName(`Nimbus_${v}_aarch64.app.tar.gz.sig`, v)).toBe(
      "nimbus-desktop-macos-arm64.app.tar.gz.sig",
    );
  });

  test("refuses another version's bundle, an unknown file and a signature the kind never carries", () => {
    expect(() => publishedName("Nimbus_12.4.0_amd64.deb", "12.5.0")).toThrow(
      "not a desktop bundle",
    );
    expect(() => publishedName("notes.txt", "12.5.0")).toThrow("not a desktop bundle");
    expect(() => publishedName("Nimbus_12.5.0_amd64.deb.sig", "12.5.0")).toThrow(
      "not a desktop bundle",
    );
    expect(() => publishedName("Nimbus_12.5.0_x64.dmg.asc", "12.5.0")).toThrow(
      "not a desktop bundle",
    );
  });

  test("refuses a prerelease or malformed version", () => {
    expect(() => publishedName("Nimbus_12.5.0-rc.1_amd64.deb", "12.5.0-rc.1")).toThrow("x.y.z");
    expect(() => publishedName("x", "v12.5.0")).toThrow("x.y.z");
  });
});

describe("stageDesktopAssets", () => {
  test("a complete set stages under the published names", () => {
    const out = join(tmp(), "stage");
    const staged = stageDesktopAssets({
      inDir: bundles("12.5.0", { asc: true, updater: true }),
      outDir: out,
      version: "12.5.0",
      requireAsc: true,
      updater: true,
    });
    expect(readdirSync(out).sort()).toEqual(staged);
    expect(staged).toEqual(expectedPublished("12.5.0", { requireAsc: true, updater: true }));
    expect(staged).toHaveLength(15);
    expect(readFileSync(join(out, "nimbus-desktop-windows-x64-setup.exe"), "utf8")).toBe(
      "Nimbus_12.5.0_x64-setup.exe",
    );
  });

  test("a missing leg is refused and nothing is staged", () => {
    const inDir = bundles("12.5.0", { asc: true, updater: true });
    rmSync(join(inDir, "nimbus-desktop-macos-x64"), { recursive: true });
    const out = join(tmp(), "stage");
    expect(() =>
      stageDesktopAssets({
        inDir,
        outDir: out,
        version: "12.5.0",
        requireAsc: true,
        updater: true,
      }),
    ).toThrow("missing: nimbus-desktop-macos-x64.app.tar.gz");
    expect(existsSync(out)).toBe(false);
  });

  test("a missing GPG signature is refused when they are required", () => {
    expect(() =>
      stageDesktopAssets({
        inDir: bundles("12.5.0", { asc: false, updater: true }),
        outDir: join(tmp(), "stage"),
        version: "12.5.0",
        requireAsc: true,
        updater: true,
      }),
    ).toThrow("nimbus-desktop-linux-x86_64.AppImage.asc");
  });

  test("a duplicate and an extra file are refused", () => {
    const inDir = bundles("12.5.0", { asc: true, updater: true });
    const extra = join(inDir, "nimbus-desktop-linux-x64", "elsewhere");
    mkdirSync(extra);
    copyFileSync(
      join(inDir, "nimbus-desktop-linux-x64", "deb", "Nimbus_12.5.0_amd64.deb"),
      join(extra, "Nimbus_12.5.0_amd64.deb"),
    );
    const opts = {
      inDir,
      outDir: join(tmp(), "s"),
      version: "12.5.0",
      requireAsc: true,
      updater: true,
    };
    expect(() => stageDesktopAssets(opts)).toThrow(
      "two files publish as nimbus-desktop_12.5.0_amd64.deb",
    );

    const inDir2 = bundles("12.5.0", { asc: true, updater: true });
    const winSig = join(
      inDir2,
      "nimbus-desktop-windows-x64",
      "nsis",
      "Nimbus_12.5.0_x64-setup.exe.sig",
    );
    rmSync(winSig);
    expect(() => stageDesktopAssets({ ...opts, inDir: inDir2, outDir: join(tmp(), "s2") })).toThrow(
      "missing: nimbus-desktop-windows-x64-setup.exe.sig",
    );
  });

  test("a tag cut before slice 4a stages without tarballs or .sig, and refuses one that has them", () => {
    const staged = stageDesktopAssets({
      inDir: bundles("12.3.0", { asc: true, updater: false }),
      outDir: join(tmp(), "stage"),
      version: "12.3.0",
      requireAsc: true,
      updater: false,
    });
    expect(staged.some((n) => n.endsWith(".sig") || n.endsWith(".app.tar.gz"))).toBe(false);
    expect(() =>
      stageDesktopAssets({
        inDir: bundles("12.3.0", { asc: true, updater: true }),
        outDir: join(tmp(), "stage2"),
        version: "12.3.0",
        requireAsc: true,
        updater: false,
      }),
    ).toThrow("unexpected desktop files");
  });
});

describe("buildDesktopManifest", () => {
  const signatures = Object.fromEntries(
    Object.keys(UPDATER_PLATFORMS).map((k) => [k, `sig-${k}\n`]),
  );

  test("Tauri's static manifest: every platform, its signature, a URL on the version's tag", () => {
    const m = buildDesktopManifest({
      version: "12.5.0",
      pubDate: "2026-12-10T00:00:00.000Z",
      repository: "nimbus-agent/Nimbus",
      signatures,
    });
    expect(m.version).toBe("12.5.0");
    expect(m.notes).toBe("https://github.com/nimbus-agent/Nimbus/releases/tag/v12.5.0");
    expect(Object.keys(m.platforms).sort()).toEqual([
      "darwin-aarch64",
      "darwin-x86_64",
      "linux-x86_64",
      "windows-x86_64",
    ]);
    expect(m.platforms["darwin-aarch64"]).toEqual({
      signature: "sig-darwin-aarch64",
      url: "https://github.com/nimbus-agent/Nimbus/releases/download/v12.5.0/nimbus-desktop-macos-arm64.app.tar.gz",
    });
    expect(m.platforms["windows-x86_64"]?.url).toEndWith(
      "/v12.5.0/nimbus-desktop-windows-x64-setup.exe",
    );
  });

  test("refuses a missing platform, a prerelease and a bad date", () => {
    const base = {
      version: "12.5.0",
      pubDate: "2026-12-10T00:00:00Z",
      repository: "a/b",
      signatures,
    };
    const { "linux-x86_64": _dropped, ...partial } = signatures;
    expect(() => buildDesktopManifest({ ...base, signatures: partial })).toThrow("linux-x86_64");
    expect(() => buildDesktopManifest({ ...base, version: "12.5.0-rc.1" })).toThrow("x.y.z");
    expect(() => buildDesktopManifest({ ...base, pubDate: "soon" })).toThrow(
      "not an RFC 3339 date",
    );
    expect(() => buildDesktopManifest({ ...base, pubDate: "2026-12-10 00:00:00" })).toThrow(
      "RFC 3339",
    );
    expect(() => buildDesktopManifest({ ...base, repository: "a/b/c" })).toThrow("owner/repo");
  });
});

/** Every updater file of a staged directory is the 4a fixture, signed for 1.2.3 with TEST_PUB. */
function signedStage(): string {
  const dir = tmp();
  for (const file of Object.values(UPDATER_PLATFORMS)) {
    copyFileSync(join(FIXTURES, "artifact.bin"), join(dir, file));
    copyFileSync(join(FIXTURES, "artifact.bin.sig"), join(dir, `${file}.sig`));
  }
  return dir;
}

describe("verifiedSignatures", () => {
  test("returns the .sig text by platform when each verifies for the version", () => {
    const sigs = verifiedSignatures(signedStage(), "1.2.3", TEST_PUB);
    const sigText = readFileSync(join(FIXTURES, "artifact.bin.sig"), "utf8");
    expect(Object.keys(sigs).sort()).toEqual(Object.keys(UPDATER_PLATFORMS).sort());
    expect(sigs["linux-x86_64"]).toBe(sigText);
  });

  test("a signature for another version, a changed file and a missing .sig are refused", () => {
    expect(() => verifiedSignatures(signedStage(), "1.2.4", TEST_PUB)).toThrow(
      "signed for version 1.2.3, expected 1.2.4",
    );
    const changed = signedStage();
    writeFileSync(join(changed, "nimbus-desktop-macos-x64.app.tar.gz"), "tampered");
    expect(() => verifiedSignatures(changed, "1.2.3", TEST_PUB)).toThrow("does not match the file");
    const noSig = signedStage();
    rmSync(join(noSig, "nimbus-desktop-windows-x64-setup.exe.sig"));
    expect(() => verifiedSignatures(noSig, "1.2.3", TEST_PUB)).toThrow("no signature file");
  });

  test("the key the app pins refuses the test key's signatures", () => {
    const conf = JSON.parse(
      readFileSync(
        join(import.meta.dir, "..", "..", "packages", "ui", "src-tauri", "tauri.conf.json"),
        "utf8",
      ),
    ) as { plugins: { updater: { pubkey: string } } };
    expect(() => verifiedSignatures(signedStage(), "1.2.3", conf.plugins.updater.pubkey)).toThrow(
      "but the app pins key",
    );
  });
});

describe("main", () => {
  test("manifest mode writes a verified manifest", () => {
    const dir = signedStage();
    const conf = join(tmp(), "tauri.conf.json");
    writeFileSync(conf, JSON.stringify({ plugins: { updater: { pubkey: TEST_PUB } } }));
    const out = join(tmp(), "desktop-latest.json");
    const code = main(
      ["manifest", "--dir", dir, "--version", "1.2.3", "--out", out, "--conf", conf],
      { GITHUB_REPOSITORY: "nimbus-agent/Nimbus" },
    );
    expect(code).toBe(0);
    const m = JSON.parse(readFileSync(out, "utf8")) as { version: string; platforms: object };
    expect(m.version).toBe("1.2.3");
    expect(Object.keys(m.platforms)).toHaveLength(4);
  });

  test("a failing check exits 1 and writes nothing; no mode exits 2", () => {
    const out = join(tmp(), "desktop-latest.json");
    const conf = join(tmp(), "tauri.conf.json");
    writeFileSync(conf, JSON.stringify({ plugins: { updater: { pubkey: TEST_PUB } } }));
    expect(
      main(
        ["manifest", "--dir", signedStage(), "--version", "9.9.9", "--out", out, "--conf", conf],
        {},
      ),
    ).toBe(1);
    expect(existsSync(out)).toBe(false);
    expect(main(["publish", "--version", "1.2.3"], {})).toBe(2);
  });
});

test("latestDownloadNames lists only unversioned names, with their signatures", () => {
  const names = latestDownloadNames();
  expect(names).toContain("nimbus-desktop-windows-x64-setup.exe");
  expect(names).toContain("nimbus-desktop-linux-x86_64.AppImage.asc");
  expect(names).toContain("nimbus-desktop-macos-arm64.app.tar.gz.sig");
  expect(names).toContain("SHA256SUMS-desktop.asc");
  expect(names.some((n) => n.includes("nimbus-desktop_") || /\d+\.\d+\.\d+/.test(n))).toBe(false);
});
