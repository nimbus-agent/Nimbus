import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  carry,
  earlierStableTags,
  type Gh,
  type GhResult,
  MANIFEST,
  main,
  validManifestFor,
} from "./carry-desktop-manifest.ts";

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "carry-manifest-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const manifest = (v: string) =>
  JSON.stringify({ version: v, platforms: { "linux-x86_64": { url: "u", signature: "s" } } });

/** A fake `gh` over an in-memory set of releases: tag -> asset name -> content. */
function fakeGh(releases: Record<string, Record<string, string>>) {
  const calls: string[][] = [];
  const ok = (stdout = ""): GhResult => ({ status: 0, stdout, stderr: "" });
  const gh: Gh = (args) => {
    calls.push([...args]);
    const [, verb, tag] = args;
    if (verb === "list") return ok(Object.keys(releases).join("\n"));
    const assets = tag === undefined ? undefined : releases[tag];
    if (assets === undefined) return { status: 1, stdout: "", stderr: "release not found" };
    if (verb === "view") return ok(Object.keys(assets).join("\n"));
    if (verb === "download") {
      const dir = args[args.indexOf("--dir") + 1] ?? "";
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, MANIFEST), assets[MANIFEST] ?? "");
      return ok();
    }
    if (verb === "upload") {
      const path = args[3] ?? "";
      assets[MANIFEST] = readFileSync(path, "utf8");
      return ok();
    }
    return { status: 1, stdout: "", stderr: `unexpected ${verb}` };
  };
  return { gh, calls, releases };
}

describe("earlierStableTags", () => {
  test("only stable v* tags older than the current one, newest first", () => {
    expect(
      earlierStableTags("v12.5.0", [
        "v12.5.0",
        "sdk-3.0.0",
        "v12.4.0",
        "v12.10.0",
        "v12.4.1-rc.1",
        "client-0.24.0",
        "v9.2.1",
        "v12.3.0",
      ]),
    ).toEqual(["v12.4.0", "v12.3.0", "v9.2.1"]);
    expect(() => earlierStableTags("v12.5.0-rc.1", [])).toThrow("not a stable release tag");
  });
});

describe("validManifestFor", () => {
  test("a manifest must name its own release and list a platform", () => {
    expect(validManifestFor(manifest("12.4.0"), "v12.4.0")).toBe(true);
    expect(validManifestFor(manifest("12.5.0"), "v12.4.0")).toBe(false);
    expect(validManifestFor(JSON.stringify({ version: "12.4.0", platforms: {} }), "v12.4.0")).toBe(
      false,
    );
    expect(validManifestFor("not json", "v12.4.0")).toBe(false);
  });
});

describe("carry", () => {
  test("copies the newest earlier manifest, skipping releases without one and sdk-* tags", () => {
    const f = fakeGh({
      "v12.5.0": { SHA256SUMS: "x" },
      "sdk-9.0.0": { [MANIFEST]: manifest("9.0.0") },
      "v12.4.1": { SHA256SUMS: "x" },
      "v12.4.0": { [MANIFEST]: manifest("12.4.0") },
      "v12.3.0": { [MANIFEST]: manifest("12.3.0") },
    });
    expect(carry(f.gh, "o/r", "v12.5.0", tmp())).toEqual({ kind: "carried", from: "v12.4.0" });
    expect(f.releases["v12.5.0"]?.[MANIFEST]).toBe(manifest("12.4.0"));
    const upload = f.calls.find((c) => c[1] === "upload");
    expect(upload).not.toContain("--clobber");
  });

  test("leaves a release that already has a manifest alone, and never lists or uploads", () => {
    const f = fakeGh({
      "v12.5.0": { [MANIFEST]: manifest("12.5.0") },
      "v12.4.0": { [MANIFEST]: manifest("12.4.0") },
    });
    expect(carry(f.gh, "o/r", "v12.5.0", tmp())).toEqual({ kind: "present" });
    expect(f.releases["v12.5.0"]?.[MANIFEST]).toBe(manifest("12.5.0"));
    expect(f.calls.some((c) => c[1] === "list" || c[1] === "upload")).toBe(false);
  });

  test("never carries a newer release's manifest backwards", () => {
    const f = fakeGh({ "v12.4.2": {}, "v12.5.0": { [MANIFEST]: manifest("12.5.0") } });
    expect(carry(f.gh, "o/r", "v12.4.2", tmp())).toEqual({ kind: "none" });
  });

  test("refuses a manifest that does not describe its own release", () => {
    const f = fakeGh({ "v12.5.0": {}, "v12.4.0": { [MANIFEST]: manifest("12.9.9") } });
    expect(() => carry(f.gh, "o/r", "v12.5.0", tmp())).toThrow("does not describe v12.4.0");
    expect(f.releases["v12.5.0"]?.[MANIFEST]).toBeUndefined();
  });

  test("nothing to carry when no earlier release has one", () => {
    const f = fakeGh({ "v12.5.0": {}, "v12.4.0": { SHA256SUMS: "x" } });
    expect(carry(f.gh, "o/r", "v12.5.0", tmp())).toEqual({ kind: "none" });
  });
});

describe("main", () => {
  test("exit 0 on a carry, 1 on a failure, 2 without a tag", () => {
    const f = fakeGh({ "v12.5.0": {}, "v12.4.0": { [MANIFEST]: manifest("12.4.0") } });
    expect(main(["--tag", "v12.5.0"], f.gh, "o/r")).toBe(0);
    expect(main(["--tag", "v12.6.0"], f.gh, "o/r")).toBe(1);
    expect(main([], f.gh, "o/r")).toBe(2);
  });
});
