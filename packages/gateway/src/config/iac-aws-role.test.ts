import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadIacAwsRoleFromConfigDir, parseIacAwsRole } from "./iac-aws-role.ts";
import { forgetLayeredConfigForTests } from "./layered-config.ts";

const ARN = "arn:aws:iam::123456789012:role/NimbusDeploy";
const role = (arn: string) => ({ kind: "role" as const, arn });

describe("[iac] aws_role_arn", () => {
  test("not mentioned, or only in a comment: off", () => {
    for (const src of [
      "",
      '[iac]\ncost_estimator = "history"\n',
      `[iac]\n# aws_role_arn = "${ARN}"\n`,
    ]) {
      expect(parseIacAwsRole(src)).toEqual({ kind: "off" });
    }
  });

  test("one role ARN in [iac], in each partition and with a path", () => {
    for (const arn of [
      ARN,
      "arn:aws-cn:iam::123456789012:role/x",
      "arn:aws-us-gov:iam::123456789012:role/team/infra/deploy+1",
      "arn:aws:iam::123456789012:role/team!ops/Deploy",
      `arn:aws:iam::123456789012:role/${"p".repeat(510)}/${"n".repeat(64)}`,
    ]) {
      expect(parseIacAwsRole(`[iac]\naws_role_arn = "${arn}" # deploys\n`)).toEqual(role(arn));
    }
  });

  test("any other spelling or value is invalid, never off", () => {
    const line = `aws_role_arn = "${ARN}"`;
    for (const src of [
      `[iac]\n${line}\n${line}\n`,
      `[iac]\n${line}\n[other]\n[iac]\n${line}\n`,
      `${line}\n`,
      `iac.${line}\n`,
      `iac = { ${line} }\n`,
      `[ iac ]\n${line}\n`,
      `[iac.drift]\n${line}\n`,
      `[iac]\n"aws_role_arn" = "${ARN}"\n`,
      `[iac]\n"aws_\\u0072ole_arn" = "${ARN}"\n`,
      `[iac]\n"aws_\\U00000072ole_arn" = "${ARN}"\n`,
      `[iac]\n"aws_\\x72ole_arn" = "${ARN}"\n`,
      `["\\u0069ac"]\n${line}\n`,
      `[iac]\naws_role_arn = "arn:aws:iam::123456789012:role/${"p".repeat(511)}/x"\n`,
      `[iac]\naws_role_arn = "arn:aws:iam::123456789012:role/${"n".repeat(65)}"\n`,
      '[iac]\naws_role_arn = ""\n',
      "[iac]\naws_role_arn = true\n",
      "[iac]\naws_role_arn =\n",
      `[iac]\naws_role_arn = ["${ARN}"]\n`,
      '[iac]\naws_role_arn = "arn:aws:iam::123456789012:user/me"\n',
      '[iac]\naws_role_arn = "arn:aws:iam::1234:role/x"\n',
      '[iac]\naws_role_arn = "arn:aws:iam::123456789012:role/a b"\n',
      `[iac]\naws_role_arn = "${ARN} --profile admin"\n`,
    ]) {
      expect({ src, got: parseIacAwsRole(src).kind }).toEqual({ src, got: "invalid" });
    }
  });
});

describe("the owner's files", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nimbus-iac-role-"));
  });
  afterEach(() => {
    forgetLayeredConfigForTests(dir);
    rmSync(dir, { recursive: true, force: true });
  });

  test("no file: off; a file with the key: the role", () => {
    expect(loadIacAwsRoleFromConfigDir(dir)).toEqual({ kind: "off" });
    writeFileSync(join(dir, "nimbus.toml"), `[iac]\naws_role_arn = "${ARN}"\n`);
    expect(loadIacAwsRoleFromConfigDir(dir)).toEqual(role(ARN));
  });

  test("the active profile's role wins over the base one, and an invalid base is not hidden by it", () => {
    writeFileSync(join(dir, ".nimbus-profile"), "work");
    const other = ARN.replace("NimbusDeploy", "Work");
    writeFileSync(join(dir, "nimbus.toml"), `[iac]\naws_role_arn = "${ARN}"\n`);
    writeFileSync(join(dir, "nimbus.work.toml"), `[iac]\naws_role_arn = "${other}"\n`);
    expect(loadIacAwsRoleFromConfigDir(dir)).toEqual(role(other));
    writeFileSync(join(dir, "nimbus.toml"), '[iac]\naws_role_arn = ""\n');
    forgetLayeredConfigForTests(dir);
    expect(loadIacAwsRoleFromConfigDir(dir)).toEqual({ kind: "invalid" });
  });

  test("a config path that exists but cannot be read as a file is invalid", () => {
    mkdirSync(join(dir, "nimbus.toml"));
    expect(loadIacAwsRoleFromConfigDir(dir)).toEqual({ kind: "invalid" });
  });
});
