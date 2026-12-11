// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are GitHub Actions `${{ }}` expressions read from the workflow, not JS templates.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { load as loadYaml } from "js-yaml";

import { REPO_ROOT } from "../structure-audit/lib.ts";

/**
 * Phase 9 slice 7a: the dispatch-only check that proves the Apple Developer ID secrets before a
 * release depends on them. The secrets reach only the steps that sign, never the job (where
 * `bun install`, the Rust build and the started gateway would see them).
 */

interface Step {
  readonly name?: string;
  readonly run?: string;
  readonly env?: Record<string, string>;
}
interface Job {
  readonly environment?: string;
  readonly permissions?: Record<string, string>;
  readonly "timeout-minutes"?: number;
  readonly env?: Record<string, string>;
  readonly strategy?: { readonly matrix?: { readonly include?: readonly { runner?: string }[] } };
  readonly steps?: readonly Step[];
}

const text = readFileSync(
  join(REPO_ROOT, ".github", "workflows", "desktop-macos-signing-check.yml"),
  "utf8",
);
const doc = loadYaml(text) as {
  readonly on: Record<string, unknown>;
  readonly permissions: Record<string, string>;
  readonly jobs: Record<string, Job>;
};
const job = doc.jobs["signing-check"] as Job;
const steps = job.steps ?? [];
const ALL = [
  "APPLE_CERT_P12_BASE64",
  "APPLE_CERT_PASSWORD",
  "APPLE_DEVELOPER_ID_APP",
  "APPLE_DEVELOPER_ID_INSTALLER",
  "APPLE_NOTARY_ID",
  "APPLE_NOTARY_PASSWORD",
  "APPLE_TEAM_ID",
];

function step(name: string): Step {
  const s = steps.find((x) => x.name === name);
  if (s === undefined) throw new Error(`no step "${name}"`);
  return s;
}

describe("desktop-macos-signing-check.yml", () => {
  test("runs only when dispatched, in the release environment, read-only, with a timeout", () => {
    expect(Object.keys(doc.on)).toEqual(["workflow_dispatch"]);
    expect(doc.permissions).toEqual({});
    expect(job.environment).toBe("release");
    expect(job.permissions).toEqual({ contents: "read" });
    expect(job["timeout-minutes"]).toBeGreaterThan(0);
  });

  test("covers both macOS arches", () => {
    const runners = (job.strategy?.matrix?.include ?? []).map((m) => m.runner).sort();
    expect(runners).toEqual(["macos-15", "macos-15-intel"]);
  });

  test("no secret is set at job level; each signing step gets only what it uses", () => {
    expect(Object.keys(job.env ?? {}).filter((k) => k.startsWith("APPLE_"))).toEqual([]);
    expect(Object.keys(step("Require every signing secret").env ?? {}).sort()).toEqual(ALL);
    expect(
      Object.keys(step("Sign, notarize and staple the app and the disk image").env ?? {}).sort(),
    ).toEqual(ALL.filter((n) => n !== "APPLE_DEVELOPER_ID_INSTALLER"));
    expect(
      Object.keys(
        step("Build, sign and notarize a headless .pkg from the same binaries").env ?? {},
      ).sort(),
    ).toEqual(ALL);
    const withSecrets = steps.filter((s) => JSON.stringify(s.env ?? {}).includes("secrets."));
    expect(withSecrets).toHaveLength(3);
  });

  test("checks Gatekeeper on the app, the disk image and the .pkg, and runs the signed binaries", () => {
    const all = steps.map((s) => s.run ?? "").join("\n");
    expect(all).toContain('spctl -a -vv -t exec "$BUNDLE/macos/Nimbus.app"');
    expect(all).toContain("spctl -a -vv -t open --context context:primary-signature");
    expect(all).toContain("spctl -a -vv -t install");
    expect(all).toContain("unset NIMBUS_SQLITE_PATH");
    expect(all).toContain('grep -qF "Vector search:" <<<"$doc"');
    // A [fail] Vector search line must not pass: require the load and the app's own SQLite.
    expect(all).toContain('grep -qF "[ok] Vector search: sqlite-vec loaded" <<<"$doc"');
    expect(all).toContain('grep -qF "Nimbus.app/Contents/Frameworks/libsqlite3.dylib" <<<"$doc"');
    // The .pkg's payload is signed before it is packaged, as release.yml does.
    const pkg = step("Build, sign and notarize a headless .pkg from the same binaries").run ?? "";
    expect(pkg.indexOf("sign-macos-bun.sh")).toBeLessThan(
      pkg.indexOf("package-macos-installer.sh"),
    );
    expect(pkg.indexOf("package-macos-installer.sh")).toBeLessThan(pkg.indexOf("sign-macos.sh"));
  });
});
