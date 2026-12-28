/** The gateway runs in another folder than the command, so a path to a file goes there in full. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { delimiter, join, resolve } from "node:path";

import { applyGcpConnectorAuth, applyKubernetesConnectorAuth } from "./auth-appliers-cloud.ts";
import type { ConnectorAuthParams } from "./auth-env.ts";

const FILE_VARS = [
  "NIMBUS_GCP_CREDENTIALS_JSON",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "NIMBUS_KUBECONFIG",
  "KUBECONFIG",
];

let saved: Array<string | undefined> = [];

beforeEach(() => {
  saved = FILE_VARS.map((name) => process.env[name]);
  for (const name of FILE_VARS) delete process.env[name];
});

afterEach(() => {
  FILE_VARS.forEach((name, i) => {
    const value = saved[i];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  });
});

const gcpPath = (flag?: string): string | undefined => {
  const p: ConnectorAuthParams = { service: "gcp" };
  applyGcpConnectorAuth(p, flag === undefined ? {} : { gcpCredentialsJson: flag });
  return p.gcpCredentialsJsonPath;
};

const kubePath = (flag?: string): string | undefined => {
  const p: ConnectorAuthParams = { service: "kubernetes" };
  applyKubernetesConnectorAuth(p, flag, undefined);
  return p.kubeconfigPath;
};

describe("a path to a credential file", () => {
  test.each([
    ["gcp", gcpPath],
    ["kubernetes", kubePath],
  ])("%s: a relative one is taken from the folder of the command", (_service, sent) => {
    expect(sent(join("keys", "file.json"))).toBe(join(process.cwd(), "keys", "file.json"));
    expect(sent("file.json")).toBe(join(process.cwd(), "file.json"));
  });

  test.each([
    ["gcp", gcpPath],
    ["kubernetes", kubePath],
  ])("%s: a full one stays as it is", (_service, sent) => {
    const full = resolve("keys", "file.json");
    expect(sent(full)).toBe(full);
  });

  test("one from the environment is treated the same", () => {
    process.env["GOOGLE_APPLICATION_CREDENTIALS"] = "sa.json";
    process.env["KUBECONFIG"] = "config";
    expect(gcpPath()).toBe(join(process.cwd(), "sa.json"));
    expect(kubePath()).toBe(join(process.cwd(), "config"));
  });

  test("KUBECONFIG may list several files: each is completed, and the list stays a list", () => {
    const full = resolve("a", "config");
    process.env["KUBECONFIG"] = ["one", full, "two"].join(delimiter);
    expect(kubePath()?.split(delimiter)).toEqual([
      join(process.cwd(), "one"),
      full,
      join(process.cwd(), "two"),
    ]);
  });
});
