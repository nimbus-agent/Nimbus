import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadAwsSecurityConfig, readAwsSecurityConfig } from "./aws-security-toml.ts";
import { resetLayeredConfigsForTests } from "./layered-config.ts";
import { mergeLayerDocs, parseLayerDoc } from "./layered-merge.ts";
import { checkPackFragment } from "./pack-settable.ts";

const read = (text: string) =>
  readAwsSecurityConfig(
    mergeLayerDocs([parseLayerDoc({ kind: "base", id: "base", path: "/x" }, text)]).sections,
  );
const NOTHING = { guardduty: false, security_hub: false, regions: [] };
const main = (line: string) => `[aws_security]\n${line}\n`;
const ELEVEN = Array.from({ length: 11 }, (_, i) => `"eu-west-${String(i + 1)}"`).join(", ");

describe("[aws_security]", () => {
  test("nothing is read from AWS until the owner says so", () => {
    expect(read("[deps]\nwatch_threshold = 0.5\n")).toEqual(NOTHING);
    expect(read("[aws_security]\n")).toEqual(NOTHING);
  });

  test("reads every key, and Regions of every form AWS uses", () => {
    expect(
      read(
        main(
          'guardduty = true\nsecurity_hub = true\nregions = ["eu-west-1", "us-gov-west-1", "ap-southeast-2", "us-iso-east-1", "eusc-de-east-1"]',
        ),
      ),
    ).toEqual({
      guardduty: true,
      security_hub: true,
      regions: ["eu-west-1", "us-gov-west-1", "ap-southeast-2", "us-iso-east-1", "eusc-de-east-1"],
    });
  });

  test.each([
    ["guardduty that is no boolean", main('guardduty = "yes"'), /guardduty must be true or false/],
    ["more than ten Regions", main(`regions = [${ELEVEN}]`), /regions: at most 10/],
    [
      "a repeat",
      main('regions = ["eu-west-1", "eu-west-1"]'),
      /regions: eu-west-1 is listed twice/,
    ],
    ["capitals", main('regions = ["EU-West-1"]'), /regions: "EU-West-1" is not an AWS Region/],
    ["a file for an argument", main('regions = ["file://x"]'), /regions: "file:\/\/x" is not/],
    ["an option for an argument", main('regions = ["--debug"]'), /regions: "--debug" is not/],
    ["a line end after a Region", main('regions = ["eu-west-1\\n"]'), /is not an AWS Region/],
    ["one Region without a list", main('regions = "eu-west-1"'), /regions must be a list/],
    ["an unknown key", main("inspector = true"), /unknown key "inspector"/],
    ["security_hub that is no boolean", main("security_hub = 1"), /security_hub must be true or/],
    ["a second table", main("guardduty = true") + main("guardduty = false"), /redefine/],
    ["a sub-table", "[aws_security.eu]\nx = 1\n", /only one \[aws_security\] table/],
    ["a list of tables", "[[aws_security]]\nguardduty = true\n", /only one \[aws_security\] table/],
  ])("refuses the whole section for %s", (_name, text, message) => {
    expect(() => read(text)).toThrow(message);
  });

  test("a role pack cannot set it", () => {
    expect(JSON.stringify(checkPackFragment(main("guardduty = true"), () => []))).toContain(
      "aws_security",
    );
  });
});

describe("loadAwsSecurityConfig", () => {
  const dirs: string[] = [];
  afterEach(() => {
    resetLayeredConfigsForTests();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const load = (text: string) => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-aws-security-"));
    dirs.push(dir);
    writeFileSync(join(dir, "nimbus.toml"), text);
    return loadAwsSecurityConfig(dir);
  };

  test("gives the config, or why it was refused", () => {
    expect(load(main("guardduty = true"))).toEqual({
      kind: "ok",
      config: { ...NOTHING, guardduty: true },
    });
    expect(load(main('regions = ["x"]'))).toEqual({
      kind: "error",
      message: '[aws_security].regions: "x" is not an AWS Region such as eu-west-1',
    });
  });
});
