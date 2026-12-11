import { describe, expect, test } from "bun:test";

import { databricksHost } from "./databricks-host.ts";

describe("databricksHost", () => {
  test.each([
    ["https://dbc-a1b2c3d4-e5f6.cloud.databricks.com", "dbc-a1b2c3d4-e5f6.cloud.databricks.com"],
    ["https://dbc-a1b2c3d4-e5f6.cloud.databricks.com/", "dbc-a1b2c3d4-e5f6.cloud.databricks.com"],
    [
      "  https://ADB-1234567890123456.7.AzureDatabricks.net  ",
      "adb-1234567890123456.7.azuredatabricks.net",
    ],
    ["https://1234567890123456.7.gcp.databricks.com", "1234567890123456.7.gcp.databricks.com"],
  ])("%s → %s", (raw, host) => {
    expect(databricksHost(raw)).toEqual({ hostname: host, origin: `https://${host}` });
  });

  test.each([
    "http://dbc-1.cloud.databricks.com",
    "https://user:pw@dbc-1.cloud.databricks.com",
    "https://@dbc-1.cloud.databricks.com",
    "https://dbc-1.cloud.databricks.com:443",
    "https://dbc-1.cloud.databricks.com/api",
    "https://dbc-1.cloud.databricks.com?q=1",
    "https://dbc-1.cloud.databricks.com?",
    "https://dbc-1.cloud.databricks.com#f",
    "https://.cloud.databricks.com",
    "https://cloud.databricks.com",
    "https://dbc-1.cloud.databricks.com.attacker.net",
    "https://evil.example.com",
    "https://dbc-1.cloud.databricks.us",
    "https://-bad.cloud.databricks.com",
    `https://${"a".repeat(240)}.cloud.databricks.com`,
    "dbc-1.cloud.databricks.com",
    "dapi0123456789abcdef",
    "",
  ])("refuses %p", (raw) => {
    expect(databricksHost(raw)).toBeNull();
  });
});
