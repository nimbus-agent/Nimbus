import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadPostureTargetsFromConfigDir, parsePostureTargets } from "./posture-toml.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const EMPTY = { accounts: [], wizProjects: [], repos: [], cluster: false, criticality: null };
const in1 = (line: string): string => `[posture.target.a]\ncluster = true\n${line}\n`;

describe("[posture.target.<id>]", () => {
  test("every key, a quoted id, comments, and other sections around it", () => {
    const source = `
[wiz]
accounts = 7
[posture.target.aws-prod] # the shop
accounts = ["123456789012", "aws-prod"] # two spellings
wiz_projects = ["Payments"]
repos = ["GitHub:Acme/Infra", "github:acme/infra"]
cluster = true
criticality = "high"
[posture.target."other one"]
cluster = true
[llm]
cluster = maybe
`;
    expect(parsePostureTargets(source)).toEqual([
      {
        id: "aws-prod",
        accounts: ["123456789012", "aws-prod"],
        wizProjects: ["Payments"],
        repos: ["github:acme/infra"],
        cluster: true,
        criticality: "high",
      },
      { ...EMPTY, id: "other one", cluster: true },
    ]);
    expect(parsePostureTargets("")).toEqual([]);
  });

  test.each([
    [in1('acounts = ["1"]'), "acounts is not a known key"],
    [in1('accounts = "1"'), "accounts must be a one-line array"],
    [in1("accounts = ["), "accounts must be a one-line array"],
    [in1('repos = ["acme/infra"]'), "'acme/infra' must be <github"],
    ["[posture.target.a]\ncluster = yes\n", "cluster must be true or false"],
    [in1('criticality = "urgent"'), "criticality must be"],
    [in1('criticality = "high'), "cannot read"],
    [in1("just words"), "cannot read: just words"],
    [in1("[posture.target.a]"), "declared twice"],
    ["[posture.target.a]\n", "covers nothing"],
    ["[posture.target.a]\naccounts = []\n", "covers nothing"],
    ["[posture.target.]\n", "is not a [posture.target.<id>] table"],
    ["[posture]\n", "is not a [posture.target.<id>] table"],
    ["[posture.target.a\ncluster = true\n", "unclosed table header"],
    [in1("accounts = ['aws-prod]"), "write each value in quotes"],
    ["[posture.target.'prod]\ncluster = true\n", "is not a [posture.target.<id>] table"],
    [
      "[posture.target.'a']\ncluster = true\n[posture.target.a]\ncluster = true\n",
      "declared twice",
    ],
    ["[[posture.target.a]]\ncluster = true\n", "is not a [posture.target.<id>] table"],
    [in1("cluster = true"), "cluster is set twice"],
  ])("a bad entry is refused by name, never skipped: %j", (source, message) => {
    expect(() => parsePostureTargets(source)).toThrow(message);
  });

  test("single quotes say the same as double quotes", () => {
    for (const id of ["a#b", 'a"b']) {
      const [target] = parsePostureTargets(
        `[posture.target.'${id}'] # the "main" one\ncluster = true\n`,
      );
      expect(target?.id).toBe(id);
    }
    expect(parsePostureTargets("[posture.target.'prod']\naccounts = ['aws-prod', 'b']\n")).toEqual([
      { ...EMPTY, id: "prod", accounts: ["aws-prod", "b"] },
    ]);
  });

  test("a refused value is printed without its control characters", () => {
    expect(() => parsePostureTargets(in1('repos = ["a\u202eb"]'))).toThrow(String.raw`a\u{202e}b`);
  });

  test("the loader reads nimbus.toml, and throws on a bad entry", () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-posture-"));
    dirs.push(dir);
    expect(loadPostureTargetsFromConfigDir(dir)).toEqual([]);
    writeFileSync(join(dir, "nimbus.toml"), in1(""), "utf8");
    expect(loadPostureTargetsFromConfigDir(dir)).toEqual([{ ...EMPTY, id: "a", cluster: true }]);
    writeFileSync(join(dir, "nimbus.toml"), in1("x = 1"), "utf8");
    expect(() => loadPostureTargetsFromConfigDir(dir)).toThrow("x is not a known key");
  });
});
