import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { DESKTOP_CHECK_REQUESTED_NOTIFICATION } from "../../packages/gateway/src/ipc/updater-rpc.ts";
import { REPO_ROOT } from "../structure-audit/lib.ts";

/**
 * Phase 9 slice 4c-1: `nimbus update` in a desktop install reaches the app through one gateway
 * notification. The gateway sends it by name and the bridge matches it by name, in two languages,
 * so a rename on one side would silently stop the app from checking.
 */
describe("updater.desktopCheckRequested is named the same on both sides", () => {
  const src = join(REPO_ROOT, "packages", "ui", "src-tauri", "src");
  const bridge = readFileSync(join(src, "bridge_notifications.rs"), "utf8");

  test("the bridge's constant is the gateway's notification name", () => {
    expect(bridge).toContain(
      `pub const DESKTOP_CHECK_REQUESTED: &str = "${DESKTOP_CHECK_REQUESTED_NOTIFICATION}";`,
    );
  });

  test("the bridge hands it to the app's updater, which checks and installs nothing", () => {
    expect(bridge).toContain(
      "DESKTOP_CHECK_REQUESTED => crate::desktop_update_run::check_on_request(app),",
    );
    const run = readFileSync(join(src, "desktop_update_run.rs"), "utf8");
    const body = run.slice(run.indexOf("pub fn check_on_request"));
    const fn = body.slice(0, body.indexOf("\n}\n"));
    expect(fn).toContain("check_now(&app).await");
    expect(fn).toContain("record_check(&app, &state, found)");
    expect(fn).not.toContain(".install(");
    expect(fn).not.toContain("desktop_update_install");
    expect(fn).toContain("channel(app) != UpdateChannel::Managed");
  });
});
