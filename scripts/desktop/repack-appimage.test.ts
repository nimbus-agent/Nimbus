// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are GitHub Actions `${{ }}` expressions and shell `${VAR}` text read from the workflows and the script, not JS templates.
// The AppImage repack (scripts/desktop/repack-appimage.sh): linuxdeploy patchelfs every ELF in the
// AppImage's usr/bin and a patched Bun-compiled binary segfaults, so both desktop workflows put
// the staged gateway, CLI and sandbox helper back after `tauri build`, before anything checks,
// smokes or signs the AppImage. The pack itself needs a real AppImage and linuxdeploy's packer, so
// it runs on CI (and was proven in WSL); these tests pin the wiring and the script's refusals.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { load as loadYaml } from "js-yaml";

const REPO = join(import.meta.dir, "..", "..");
const SCRIPT = join(import.meta.dir, "repack-appimage.sh");
const scriptText = readFileSync(SCRIPT, "utf8");
const bash = Bun.which("bash");
const scratch = mkdtempSync(join(tmpdir(), "nimbus-repack-appimage-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

interface Step {
  name?: string;
  if?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
}

function stepsOf(file: string, job: string): Step[] {
  const doc = loadYaml(readFileSync(join(REPO, ".github", "workflows", file), "utf8")) as {
    jobs: Record<string, { steps?: Step[] }>;
  };
  return doc.jobs[job]?.steps ?? [];
}

const REPACK_ARGS =
  '--bundle "packages/ui/src-tauri/target/${TRIPLE}/release/bundle" --staged packages/ui/src-tauri/binaries --triple "$TRIPLE"';

describe("release-desktop.yml", () => {
  const steps = stepsOf("release-desktop.yml", "build-desktop");
  const index = (name: string): number => steps.findIndex((s) => s.name === name);
  const build = index("Build the desktop app");
  const fetch = index("Checkout the Linux packaging scripts (Linux)");
  const repack = index("Put the staged binaries back into the AppImage (Linux)");

  test("repacks right after the build, before the byte check, the smoke and the updater signature", () => {
    expect(build).toBeGreaterThanOrEqual(0);
    expect(fetch).toBeGreaterThanOrEqual(0);
    expect(fetch).toBeLessThan(build);
    expect(repack).toBe(build + 1);
    expect(repack).toBeLessThan(index("Check the bundled binaries are the staged ones"));
    expect(repack).toBeLessThan(index("Prove the upgrade over a headless install (Linux)"));
    expect(repack).toBeLessThan(index("Sign the updater artifact"));
  });

  test("takes the script from the workflow's commit, so an older tag's dispatch gets it", () => {
    const step = steps[fetch];
    expect(step?.if).toBe("runner.os == 'Linux'");
    expect(step?.uses).toMatch(/^actions\/checkout@[0-9a-f]{40}$/);
    expect(step?.with?.["ref"]).toBe("${{ github.sha }}");
    expect(step?.with?.["path"]).toBe(".workflow-scripts");
    expect(step?.with?.["sparse-checkout"]).toBe(
      "scripts/desktop/fetch-appimage-tools.sh\nscripts/desktop/repack-appimage.sh\n",
    );
    expect(step?.with?.["persist-credentials"]).toBe(false);
    expect(steps[repack]?.if).toBe("runner.os == 'Linux'");
    expect(steps[repack]?.run).toBe(
      `bash .workflow-scripts/scripts/desktop/repack-appimage.sh ${REPACK_ARGS}`,
    );
  });
});

describe("desktop-linux-upgrade-smoke.yml", () => {
  const steps = stepsOf("desktop-linux-upgrade-smoke.yml", "upgrade-smoke");
  const at = (needle: string): number => steps.findIndex((s) => s.run?.includes(needle));

  test("repacks with the branch's script right after the build, before the package checks", () => {
    const repack = at("scripts/desktop/repack-appimage.sh");
    expect(repack).toBe(at("bunx tauri build") + 1);
    expect(repack).toBeLessThan(at("scripts/desktop/linux-package-checks.sh"));
    expect(steps[repack]?.run).toBe(`bash scripts/desktop/repack-appimage.sh ${REPACK_ARGS}`);
  });
});

describe("repack-appimage.sh", () => {
  test("puts back exactly the three Bun-compiled and helper binaries and checks the result", () => {
    expect(scriptText).toContain("STEMS=(nimbus-gateway nimbus nimbus-sandbox-helper)");
    expect(scriptText).toContain('install -m 0755 "$(staged_of "$stem")" "$appdir/usr/bin/$stem"');
    expect(scriptText).toContain('chmod -R a+rX "$appdir"');
    expect(scriptText).toContain("export APPIMAGE_EXTRACT_AND_RUN=1");
    // The packer tauri build used, from its tool cache, and only that one.
    expect(scriptText).toContain(
      '"${XDG_CACHE_HOME:-$HOME/.cache}"/tauri/linuxdeploy-plugin-appimage*.AppImage',
    );
    expect(scriptText).toContain('cmp "$check/squashfs-root/usr/bin/$stem" "$(staged_of "$stem")"');
    expect(scriptText).toContain('"$check/squashfs-root/usr/bin/nimbus" --version');
  });

  const run = (args: string[], env: Record<string, string> = {}) => {
    if (bash === null) throw new Error("bash is required");
    const proc = Bun.spawnSync([bash, SCRIPT, ...args], {
      env: { ...process.env, ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    return { code: proc.exitCode, err: proc.stderr.toString() };
  };

  test.skipIf(bash === null)("refuses without its three arguments", () => {
    const r = run(["--bundle", scratch]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("--bundle, --staged and --triple are required");
  });

  test.skipIf(bash === null)("refuses a bundle without exactly one AppImage", () => {
    const bundle = join(scratch, "empty-bundle");
    mkdirSync(join(bundle, "appimage"), { recursive: true });
    const r = run([
      "--bundle",
      bundle,
      "--staged",
      scratch,
      "--triple",
      "x86_64-unknown-linux-gnu",
    ]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("expected one .AppImage under");
  });

  test.skipIf(bash === null)("refuses when tauri build's packer is not in the cache", () => {
    const bundle = join(scratch, "one-appimage");
    mkdirSync(join(bundle, "appimage"), { recursive: true });
    writeFileSync(join(bundle, "appimage", "Nimbus_1.0.0_amd64.AppImage"), "x");
    const r = run(
      ["--bundle", bundle, "--staged", scratch, "--triple", "x86_64-unknown-linux-gnu"],
      {
        XDG_CACHE_HOME: join(scratch, "no-cache"),
      },
    );
    expect(r.code).toBe(1);
    expect(r.err).toContain("expected the linuxdeploy-plugin-appimage tauri build used");
  });

  test.skipIf(bash === null)("refuses a missing staged binary before touching the AppImage", () => {
    const bundle = join(scratch, "no-staged");
    mkdirSync(join(bundle, "appimage"), { recursive: true });
    const image = join(bundle, "appimage", "Nimbus_1.0.0_amd64.AppImage");
    writeFileSync(image, "untouched");
    const plugin = join(scratch, "plugin.AppImage");
    writeFileSync(plugin, "#!/bin/sh\nexit 0\n");
    const r = run([
      "--bundle",
      bundle,
      "--staged",
      join(scratch, "staged-none"),
      "--triple",
      "x86_64-unknown-linux-gnu",
      "--plugin",
      plugin,
    ]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("no staged");
    expect(readFileSync(image, "utf8")).toBe("untouched");
  });
});
