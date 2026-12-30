import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetLayeredConfigsForTests } from "../config/layered-config.ts";
import { createMemoryIndexDb } from "../connectors/connector-sync-test-helpers.ts";
import { pagesReadMs } from "../index/paging-read-store.ts";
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
  expect(() => caps.notePagesRead(1)).toThrow("no notePagesRead");
});

test("only a paging sync may say that the pages were read, and it gets nothing else here", () => {
  const db = createMemoryIndexDb();
  for (const service of ["pagerduty", "jira"] as const) {
    const caps = buildAlertSyncCapabilities(db, service, {});
    caps.notePagesRead(7);
    expect(pagesReadMs(db, service)).toBe(7);
    expect(() => caps.alertEpisodes(0)).toThrow(`alertEpisodes is not available to "${service}".`);
  }
  for (const service of ["github", "prometheus"]) {
    const caps = buildAlertSyncCapabilities(db, service, {});
    expect(() => caps.notePagesRead(7)).toThrow(`notePagesRead is not available to "${service}".`);
  }
});
