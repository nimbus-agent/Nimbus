import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetLayeredConfigsForTests } from "./layered-config.ts";
import { loadNimbusMonitoringFromConfigDir, parseNimbusTomlMonitoring } from "./monitoring-toml.ts";

const dirs: string[] = [];
afterEach(() => {
  resetLayeredConfigsForTests();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function read(source: string): { label: string; messages: string[] } {
  const messages: string[] = [];
  const cfg = parseNimbusTomlMonitoring(source, (m) => messages.push(m));
  return { label: cfg.serviceLabel, messages };
}

test("the label that names the service is `service` unless the owner names another", () => {
  expect(read("")).toEqual({ label: "service", messages: [] });
  expect(read('[monitoring]\nservice_label = "team" # ours')).toEqual({
    label: "team",
    messages: [],
  });
  expect(read('[other]\nservice_label = "team"')).toEqual({ label: "service", messages: [] });
});

test.each(['"a) or (b"', '""', '"1st"', '"a-b"', `"${"x".repeat(65)}"`, '["service"]'])(
  "%s is no label name: the default applies and one message says so",
  (value) => {
    const out = read(`[monitoring]\nservice_label = ${value}`);
    expect(out.label).toBe("service");
    expect(out.messages).toHaveLength(1);
    expect(out.messages[0]).toContain("[monitoring].service_label");
  },
);

test("the settings folder is read, and a missing file gives the default", () => {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-monitoring-toml-"));
  dirs.push(dir);
  expect(loadNimbusMonitoringFromConfigDir(dir)).toEqual({ serviceLabel: "service" });
  resetLayeredConfigsForTests();
  writeFileSync(join(dir, "nimbus.toml"), '[monitoring]\nservice_label = "app"\n');
  expect(loadNimbusMonitoringFromConfigDir(dir)).toEqual({ serviceLabel: "app" });
});
