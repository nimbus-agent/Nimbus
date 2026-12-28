/** `nimbus connector auth <service> --help`: what each service needs for a sign-in. */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";

import { captureOutput } from "../../../test/helpers/cli-output.ts";
import { shouldInterceptHelp } from "../../lib/command-help.ts";
import { runConnector } from "../connector.ts";
import { SIGN_IN_FLAGS } from "./flags.ts";
import { FLAG_SIGN_IN_HELP, signInHelp } from "./sign-in-help.ts";

const out = captureOutput();
beforeEach(() => out.reset());
afterAll(() => out.restore());

async function printed(...args: string[]): Promise<string> {
  out.reset();
  await runConnector(args);
  return out.stdout;
}

describe("the help of one service", () => {
  test.each([
    ["google_drive", "NIMBUS_OAUTH_GOOGLE_CLIENT_ID"],
    ["google-calendar", "NIMBUS_OAUTH_GOOGLE_CLIENT_ID"],
    ["onedrive", "NIMBUS_OAUTH_MICROSOFT_CLIENT_ID"],
    ["slack", "NIMBUS_OAUTH_SLACK_CLIENT_ID"],
    ["notion", "NIMBUS_OAUTH_NOTION_CLIENT_ID"],
    ["gcp", "--gcp-credentials-json"],
    ["AWS", "--aws-profile"],
    ["cloud-carbon-footprint", "--api-base"],
  ])("%s names what it needs", async (service, needed) => {
    expect(await printed("auth", service, "--help")).toContain(needed);
  });

  test("a service with neither says who can answer, and claims nothing about the kind of sign-in", () => {
    for (const service of ["hubspot", "stripe", "no_such_service", "constructor"]) {
      const text = signInHelp(service);
      expect(text).toContain(`nimbus connector auth ${service}`);
      expect(text).toContain("nimbus vault set");
      expect(text).not.toContain("This connector uses a token");
    }
  });

  test("no service named: the browser sign-ins, and that every service has a help", async () => {
    const text = await printed("auth", "--help");
    expect(text).toContain("nimbus connector auth google_drive --help");
    expect(text).toContain("nimbus connector auth <service> --help");
  });
});

describe("the full help", () => {
  test("holds the entry of every service with sign-in flags", async () => {
    const help = await printed("help");
    for (const [service, entry] of Object.entries(FLAG_SIGN_IN_HELP)) {
      expect(help, service).toContain(entry);
    }
  });

  test("starts each entry with the name to type", () => {
    const unnamed = Object.entries(FLAG_SIGN_IN_HELP).filter(
      ([service, entry]) => !(entry.split(":")[0] ?? "").toLowerCase().includes(service),
    );
    expect(unnamed).toEqual([]);
  });

  test("names every sign-in flag the command reads", async () => {
    const help = await printed("help");
    expect(SIGN_IN_FLAGS.length).toBeGreaterThan(25);
    expect(SIGN_IN_FLAGS.filter((flag) => !help.includes(flag))).toEqual([]);
  });

  // The general help of the program answers `--help` first. It printed one line for these commands, for a month.
  test("every help command it recommends reaches the help it promises", async () => {
    const texts = `${await printed("help")}\n${await printed("auth", "--help")}`;
    const recommended = [...texts.matchAll(/^ +nimbus connector (auth [a-z_]+ --help)/gm)].map(
      (m) => (m[1] ?? "").split(" "),
    );
    expect(recommended.length).toBeGreaterThan(6);
    for (const args of recommended) {
      expect(shouldInterceptHelp("connector", args), args.join(" ")).toBe(false);
    }
  });
});
