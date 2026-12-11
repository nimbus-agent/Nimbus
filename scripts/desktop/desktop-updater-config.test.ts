/**
 * Phase 9 slice 4a: the desktop updater's pinned configuration. The installed app trusts exactly
 * what `tauri.conf.json` says here, so a drift is a security change: another endpoint, a dropped
 * `requireSignedVersion` (a replayed older release), or a key the release does not sign with.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parsePublicKey } from "./verify-updater-signature.ts";

const ROOT = join(import.meta.dir, "..", "..");
const TAURI_DIR = join(ROOT, "packages", "ui", "src-tauri");
const WORKFLOW = readFileSync(join(ROOT, ".github", "workflows", "release-desktop.yml"), "utf8");

interface UpdaterConf {
  pubkey: string;
  endpoints: string[];
  requireSignedVersion?: boolean;
  windows?: { installMode?: string };
  [k: string]: unknown;
}

function conf(): { plugins: { updater: UpdaterConf } } {
  return JSON.parse(readFileSync(join(TAURI_DIR, "tauri.conf.json"), "utf8"));
}

describe("tauri.conf.json plugins.updater", () => {
  const updater = conf().plugins.updater;

  test("reads only the release's desktop-latest.json, over https", () => {
    expect(updater.endpoints).toEqual([
      "https://github.com/nimbus-agent/Nimbus/releases/latest/download/desktop-latest.json",
    ]);
  });

  test("binds each update to the version it was signed for", () => {
    expect(updater.requireSignedVersion).toBe(true);
  });

  test("allows no insecure transport, invalid certificates or downgrades", () => {
    for (const k of Object.keys(updater)) {
      expect(k.toLowerCase()).not.toContain("dangerous");
      expect(k.toLowerCase()).not.toContain("downgrade");
    }
  });

  test("pins the owner's updater key (minisign id 57D9C10D16D1369A)", () => {
    const pub = parsePublicKey(updater.pubkey);
    expect(Buffer.from(pub.keyId).reverse().toString("hex").toUpperCase()).toBe("57D9C10D16D1369A");
  });

  test("runs the Windows installer passively (progress, no prompts)", () => {
    expect(updater.windows?.installMode).toBe("passive");
  });
});

describe("the updater key never reaches tauri build", () => {
  test("no Tauri config turns on createUpdaterArtifacts", () => {
    const configs = readdirSync(TAURI_DIR).filter((f) => /^tauri(\..+)?\.conf\.json$/.test(f));
    expect(configs).toContain("tauri.conf.json");
    for (const f of configs) {
      expect(readFileSync(join(TAURI_DIR, f), "utf8")).not.toContain("createUpdaterArtifacts");
    }
    // The workflow comment names it; only a JSON key (an inline --config) would turn it on.
    expect(WORKFLOW).not.toContain(`"createUpdaterArtifacts"`);
    expect(WORKFLOW).not.toContain(`\\"createUpdaterArtifacts\\"`);
  });

  test("only the signing step receives the key", () => {
    const uses = WORKFLOW.split("\n").filter((l) =>
      l.includes("secrets.TAURI_SIGNING_PRIVATE_KEY"),
    );
    expect(uses).toHaveLength(2);
    const step = WORKFLOW.slice(WORKFLOW.indexOf("- name: Sign the updater artifact"));
    const body = step.slice(0, step.indexOf("\n      - name:", 1));
    expect(body).toContain("secrets.TAURI_SIGNING_PRIVATE_KEY }}");
    expect(body).toContain("secrets.TAURI_SIGNING_PRIVATE_KEY_PASSWORD }}");
    expect(body).toContain('tauri signer sign --app-version "$VERSION"');
    expect(body).toContain("verify-updater-signature.ts");
  });

  test("the build job runs in the release environment and uploads the signatures", () => {
    expect(WORKFLOW).toContain("    environment: release\n");
    expect(WORKFLOW).toContain("bundle/nsis/*-setup.exe*");
    expect(WORKFLOW).toContain("bundle/macos/*.app.tar.gz*");
    expect(WORKFLOW).toContain("bundle/appimage/*.AppImage*");
  });
});

describe("the renderer cannot reach the updater plugin", () => {
  // The plugin's own JS commands (check, download, install, download_and_install) would install
  // without the channel guard, the gateway stop and the rollback record, and on a .deb/.rpm would
  // run pkexec dpkg/rpm. The app reaches it only through desktop_update_run.rs.
  test("no capability grants an updater: permission", () => {
    const dir = join(TAURI_DIR, "capabilities");
    const files = readdirSync(dir);
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      expect(readFileSync(join(dir, f), "utf8")).not.toMatch(/["']updater:/);
    }
  });
});
