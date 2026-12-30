import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetLayeredConfigsForTests } from "../config/layered-config.ts";
import { createMemoryIndexDb } from "../connectors/connector-sync-test-helpers.ts";
import { buildAlertSyncCapabilities, refusingAlertSyncCapabilities } from "./alert-capabilities.ts";

const dirs: string[] = [];
afterEach(() => {
  resetLayeredConfigsForTests();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

test("only a monitoring sync may read stored alerts and the monitoring settings", () => {
  const caps = buildAlertSyncCapabilities(createMemoryIndexDb(), "github", {});
  expect(() => caps.alertEpisodes(0)).toThrow('alertEpisodes is not available to "github".');
  expect(() => caps.monitoringSettings()).toThrow(
    'monitoringSettings is not available to "github".',
  );
});

test("a monitoring sync reads its alerts, and the settings as they are now", () => {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-alert-caps-"));
  dirs.push(dir);
  writeFileSync(join(dir, "nimbus.toml"), '[monitoring]\nservice_label = "app"\n');
  const caps = buildAlertSyncCapabilities(createMemoryIndexDb(), "prometheus", { configDir: dir });
  expect(caps.alertEpisodes(0)).toEqual([]);
  expect(caps.monitoringSettings()).toEqual({ serviceLabel: "app" });
});

test("without a settings folder the defaults apply", () => {
  const caps = buildAlertSyncCapabilities(createMemoryIndexDb(), "prometheus", {});
  expect(caps.monitoringSettings()).toEqual({ serviceLabel: "service" });
});

test("the refusing variant names what was asked for", () => {
  const caps = refusingAlertSyncCapabilities((what) => {
    throw new Error(`no ${what}`);
  });
  expect(() => caps.alertEpisodes(0)).toThrow("no alertEpisodes");
  expect(() => caps.monitoringSettings()).toThrow("no monitoringSettings");
});
