import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The Linux sandbox helper in `release.yml`: built ONCE, in `build-gateway`, so it travels in the
 * `nimbus-gateway-linux-x64` artifact to every consumer (the headless bundle, the desktop release)
 * instead of each one running make. Moved out of `package-linux-installers.test.ts` (file-size cap).
 */
const REPO_ROOT = join(import.meta.dir, "..");

test("build-gateway builds the helper once, checks it is static, and the bundle reuses it", () => {
  const release = readFileSync(join(REPO_ROOT, ".github", "workflows", "release.yml"), "utf8");
  const jobStart = (name: string): number => release.indexOf(`\n  ${name}:\n`);
  const buildGateway = release.slice(jobStart("build-gateway"), jobStart("build-cli"));
  const publish = release.slice(jobStart("publish-release"), jobStart("update-manifest"));
  expect(buildGateway.length).toBeGreaterThan(0);
  expect(publish.length).toBeGreaterThan(0);
  // Built once, in build-gateway: only one make call in the whole workflow.
  expect(buildGateway).toContain("make -C packages/gateway/src-native/sandbox-helper");
  expect(release.split("make -C packages/gateway/src-native/sandbox-helper").length).toBe(2);
  // Captured, then matched with a here-string: a pipe into `grep -q` dies of SIGPIPE under pipefail.
  expect(buildGateway).toContain('helper_kind="$(file "$HELPER")"');
  expect(buildGateway).toContain("grep -q 'statically linked' <<< \"$helper_kind\"");
  expect(release).not.toContain('file "$HELPER" | grep');
  // It travels in the gateway artifact, and the headless bundle copies it from there.
  expect(buildGateway).toContain('cp "$HELPER" dist/nimbus-sandbox-helper');
  expect(publish).toContain(
    "cp dist/nimbus-gateway-linux-x64/nimbus-sandbox-helper dist/headless-bundle/nimbus-sandbox-helper",
  );
});
