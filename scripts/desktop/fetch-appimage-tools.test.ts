// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell `${VAR}` text and GitHub Actions expressions read from the script and the workflows, not JS templates.
// The pinned AppImage build tools (scripts/desktop/fetch-appimage-tools.sh): `tauri build` downloads
// linuxdeploy, its AppImage plugin and AppRun into its tool cache with no checksum and skips any file
// already there, so both Linux desktop workflows put pinned, SHA-256-checked copies there first.
// The download itself needs the network, so these tests pin the table, the wiring, and the
// script's refusals with a fake `curl` on PATH.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { load as loadYaml } from "js-yaml";

const REPO = join(import.meta.dir, "..", "..");
const SCRIPT = join(import.meta.dir, "fetch-appimage-tools.sh");
const scriptText = readFileSync(SCRIPT, "utf8");
const bash = Bun.which("bash");
const scratch = mkdtempSync(join(tmpdir(), "nimbus-fetch-appimage-tools-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

interface Step {
  name?: string;
  if?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
}

function stepsOf(file: string, job: string): Step[] {
  const doc = loadYaml(readFileSync(join(REPO, ".github", "workflows", file), "utf8")) as {
    jobs: Record<string, { steps?: Step[] }>;
  };
  return doc.jobs[job]?.steps ?? [];
}

/** The TOOLS table rows: name, url, sha-256. */
function table(): { name: string; url: string; sha: string }[] {
  const block = /TOOLS=\(\n([\s\S]*?)\n\)/.exec(scriptText)?.[1] ?? "";
  return block
    .split("\n")
    .map((l) => l.trim().replace(/^"|"$/g, ""))
    .filter((l) => l !== "")
    .map((l) => {
      const [name = "", url = "", sha = ""] = l.split(" ");
      return { name, url, sha };
    });
}

describe("the pinned tool table", () => {
  const rows = table();

  test("names exactly the three files Tauri CLI 2.12.6's bundler looks for", () => {
    expect(rows.map((r) => r.name)).toEqual([
      "AppRun-x86_64",
      "linuxdeploy-07333c6-x86_64.AppImage",
      "linuxdeploy-plugin-appimage.AppImage",
    ]);
  });

  test("every row is an https URL on a fixed release with a full SHA-256", () => {
    for (const r of rows) {
      expect(r.url).toMatch(
        /^https:\/\/github\.com\/[^/]+\/[^/]+\/releases\/download\/[^/]+\/\S+$/,
      );
      expect(r.sha).toMatch(/^[0-9a-f]{64}$/);
      // `continuous` is republished in place: a digest pinned to it breaks on the next upload.
      expect(r.url).not.toContain("/continuous/");
    }
  });

  test("linuxdeploy's release tag and file name carry the same commit", () => {
    const ld = rows.find((r) => r.name.startsWith("linuxdeploy-07333c6"));
    expect(ld?.url).toContain("/releases/download/linuxdeploy-07333c6/linuxdeploy-x86_64.AppImage");
    expect(scriptText).toContain("linuxdeploy-07333c6-<arch>.AppImage");
  });
});

describe("the workflows fetch the pinned tools before tauri build", () => {
  test("release-desktop.yml: the scripts' checkout, then the fetch, before the build, on Linux only", () => {
    const steps = stepsOf("release-desktop.yml", "build-desktop");
    const index = (name: string): number => steps.findIndex((s) => s.name === name);
    const checkout = index("Checkout the Linux packaging scripts (Linux)");
    const fetch = index("Fetch the pinned AppImage build tools (Linux)");
    const build = index("Build the desktop app");
    expect(checkout).toBeGreaterThanOrEqual(0);
    expect(fetch).toBe(checkout + 1);
    expect(fetch).toBeLessThan(build);
    expect(steps[fetch]?.if).toBe("runner.os == 'Linux'");
    expect(steps[fetch]?.run).toBe(
      'bash .workflow-scripts/scripts/desktop/fetch-appimage-tools.sh --triple "$TRIPLE"',
    );
    expect(String(steps[checkout]?.with?.["sparse-checkout"])).toContain(
      "scripts/desktop/fetch-appimage-tools.sh",
    );
    expect(steps[checkout]?.with?.["ref"]).toBe("${{ github.sha }}");
  });

  test("desktop-linux-upgrade-smoke.yml: the branch's script, before its build", () => {
    const steps = stepsOf("desktop-linux-upgrade-smoke.yml", "upgrade-smoke");
    const at = (needle: string): number => steps.findIndex((s) => s.run?.includes(needle));
    const fetch = at("scripts/desktop/fetch-appimage-tools.sh");
    expect(fetch).toBeGreaterThanOrEqual(0);
    expect(fetch).toBeLessThan(at("bunx tauri build"));
    expect(steps[fetch]?.run).toBe(
      'bash scripts/desktop/fetch-appimage-tools.sh --triple "$TRIPLE"',
    );
  });
});

describe.skipIf(bash === null)("fetch-appimage-tools.sh refusals", () => {
  /** A `curl` that writes fixed bytes to its `--output`, so every digest mismatches. */
  function fakeCurlDir(): string {
    const dir = join(scratch, `bin-${String(Math.random()).slice(2)}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "curl"),
      '#!/usr/bin/env bash\nwhile [ "$#" -gt 0 ]; do [ "$1" = "--output" ] && out="$2"; shift; done\nprintf "not the tool" > "$out"\n',
      { mode: 0o755 },
    );
    return dir;
  }

  function run(args: string[], pathDir: string) {
    const sep = process.platform === "win32" ? ";" : ":";
    return Bun.spawnSync([bash ?? "bash", SCRIPT, ...args], {
      env: { ...process.env, PATH: `${pathDir}${sep}${process.env["PATH"] ?? ""}` },
      stdout: "pipe",
      stderr: "pipe",
    });
  }

  test("a digest mismatch fails and leaves neither the file nor its partial download", () => {
    const tools = join(scratch, "tools-mismatch");
    const r = run(["--tools-dir", tools], fakeCurlDir());
    expect(r.exitCode).toBe(1);
    expect(r.stderr.toString()).toContain("does not match the pinned");
    expect(existsSync(join(tools, "AppRun-x86_64"))).toBe(false);
    expect(existsSync(join(tools, "AppRun-x86_64.part"))).toBe(false);
  });

  test("a leftover tool in the cache is removed, never trusted", () => {
    const tools = join(scratch, "tools-leftover");
    mkdirSync(tools, { recursive: true });
    writeFileSync(join(tools, "AppRun-x86_64"), "an unverified copy");
    writeFileSync(join(tools, "linuxdeploy-plugin-appimage-old.AppImage"), "another");
    const r = run(["--tools-dir", tools], fakeCurlDir());
    expect(r.exitCode).toBe(1);
    expect(existsSync(join(tools, "AppRun-x86_64"))).toBe(false);
    expect(existsSync(join(tools, "linuxdeploy-plugin-appimage-old.AppImage"))).toBe(false);
  });

  test("refuses an architecture it has no digests for, and an unknown argument", () => {
    const tools = join(scratch, "tools-arch");
    const arch = run(["--tools-dir", tools, "--triple", "aarch64-unknown-linux-gnu"], scratch);
    expect(arch.exitCode).toBe(1);
    expect(arch.stderr.toString()).toContain(
      "no pinned AppImage tools for aarch64-unknown-linux-gnu",
    );
    const bad = run(["--bogus"], scratch);
    expect(bad.exitCode).toBe(1);
    expect(bad.stderr.toString()).toContain("unknown argument: --bogus");
  });
});
