import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { applyConnectorAuthParamsForService } from "./auth-appliers.ts";
import type { ConnectorAuthParams } from "./auth-env.ts";
import { parseFlags } from "./flags.ts";
import { signInHelp } from "./sign-in-help.ts";

const KEYS = ["NIMBUS_AZURE_DEVOPS_ORG", "NIMBUS_AZURE_DEVOPS_TOKEN"] as const;
let original: (string | undefined)[];
beforeEach(() => {
  original = KEYS.map((k) => process.env[k]);
  for (const k of KEYS) delete process.env[k];
});
afterEach(() => {
  for (const [i, k] of KEYS.entries()) {
    const value = original[i];
    if (value === undefined) delete process.env[k];
    else process.env[k] = value;
  }
});

function applied(...args: string[]): ConnectorAuthParams {
  const p: ConnectorAuthParams = { service: "azure_devops" };
  applyConnectorAuthParamsForService("azure_devops", p, parseFlags(args));
  return p;
}

describe("nimbus connector auth azure_devops", () => {
  test("takes the flags, then the environment", () => {
    process.env["NIMBUS_AZURE_DEVOPS_ORG"] = "env-org";
    process.env["NIMBUS_AZURE_DEVOPS_TOKEN"] = "env-token";
    expect(applied("--org", "acme", "--token", "t")).toEqual({
      service: "azure_devops",
      org: "acme",
      personalAccessToken: "t",
    });
    expect(applied()).toMatchObject({ org: "env-org", personalAccessToken: "env-token" });
  });

  test.each([
    ["the organization", ["--token", "t"], "--org"],
    ["the token", ["--org", "acme"], "https://dev.azure.com/acme/_usersSettings/tokens"],
  ])("without %s it says what is missing and where to get it", (_name, args, text) => {
    expect(() => applied(...args)).toThrow(text);
  });

  test("the address in the hint is only built from a plain name", () => {
    expect(() => applied("--org", "https://dev.azure.com/acme")).toThrow(
      "https://dev.azure.com/<organization>/_usersSettings/tokens",
    );
  });

  test("its help names both, and the rights the token needs", () => {
    const help = signInHelp("azure_devops");
    for (const part of [
      "--org",
      "--token",
      ...KEYS,
      "Work Items (Read)",
      "Project and Team (Read)",
      "Code (Read)",
      "Build (Read)",
    ]) {
      expect(help).toContain(part);
    }
  });
});
