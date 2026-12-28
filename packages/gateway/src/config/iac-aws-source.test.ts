import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadIacAwsSourceFromConfigDir, parseIacAwsSource } from "./iac-aws-source.ts";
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
      expect(parseIacAwsSource(src)).toEqual({ kind: "off" });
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
      expect(parseIacAwsSource(`[iac]\naws_role_arn = "${arn}" # deploys\n`)).toEqual(role(arn));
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
      expect({ src, got: parseIacAwsSource(src).kind }).toEqual({ src, got: "invalid" });
    }
  });
});

describe("[iac] aws_vault_path", () => {
  const PATH = "aws/creds/nimbus-deploy";
  const ADDR = "https://vault.example.com:8200";
  const file = (path = PATH, addr = ADDR, more = ""): string =>
    `[iac]\naws_vault_path = "${path}"\nvault_addr = "${addr}"\n${more}`;

  test("a path and an address, with or without a namespace", () => {
    expect(parseIacAwsSource(file())).toEqual({ kind: "vault", path: PATH, addr: ADDR });
    expect(
      parseIacAwsSource(file("team/aws/sts/x", `${ADDR}/`, 'vault_namespace = "admin/eu"\n')),
    ).toEqual({ kind: "vault", path: "team/aws/sts/x", addr: ADDR, namespace: "admin/eu" });
  });

  test("plain http only on this machine", () => {
    for (const host of ["127.0.0.1:8200", "[::1]:8200", "localhost:8200"]) {
      expect(parseIacAwsSource(file(PATH, `http://${host}`)).kind).toBe("vault");
    }
    expect(parseIacAwsSource(file(PATH, "http://vault.example.com")).kind).toBe("invalid");
  });

  test("a missing half, a second source or a value that is not exactly one of these is invalid", () => {
    for (const src of [
      `[iac]\naws_vault_path = "${PATH}"\n`,
      `[iac]\nvault_addr = "${ADDR}"\n`,
      `[iac]\nvault_namespace = "admin"\n`,
      file(PATH, ADDR, `aws_role_arn = "${ARN}"\n`),
      file(PATH, ADDR, 'vault_namespace = ""\n'),
      file(PATH, ADDR, 'vault_namespace = "../root"\n'),
      file(PATH, ADDR, `vault_addr = "${ADDR}"\n`),
      file().replace("vault_path", "\\u0076ault_path"),
      file("aws/creds"),
      file("aws/roles/x"),
      file("/aws/creds/x"),
      file("aws/creds/x/"),
      file("aws/../creds/x"),
      file("-aws/creds/x"),
      file("aws/creds/x y"),
      file(PATH, `${ADDR}/v1`),
      file(PATH, `${ADDR}?a=b`),
      file(PATH, `${ADDR}#a`),
      file(PATH, "https://me:pw@vault.example.com"),
      file(PATH, "vault.example.com:8200"),
      file(PATH, "ftp://vault.example.com"),
      `[iac]\naws_vault_path = "${PATH}"\n[other]\nvault_addr = "${ADDR}"\n`,
    ]) {
      expect({ src, got: parseIacAwsSource(src).kind }).toEqual({ src, got: "invalid" });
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
    expect(loadIacAwsSourceFromConfigDir(dir)).toEqual({ kind: "off" });
    writeFileSync(join(dir, "nimbus.toml"), `[iac]\naws_role_arn = "${ARN}"\n`);
    expect(loadIacAwsSourceFromConfigDir(dir)).toEqual(role(ARN));
  });

  test("the active profile's role wins over the base one, and an invalid base is not hidden by it", () => {
    writeFileSync(join(dir, ".nimbus-profile"), "work");
    const other = ARN.replace("NimbusDeploy", "Work");
    writeFileSync(join(dir, "nimbus.toml"), `[iac]\naws_role_arn = "${ARN}"\n`);
    writeFileSync(join(dir, "nimbus.work.toml"), `[iac]\naws_role_arn = "${other}"\n`);
    expect(loadIacAwsSourceFromConfigDir(dir)).toEqual(role(other));
    writeFileSync(join(dir, "nimbus.toml"), '[iac]\naws_role_arn = ""\n');
    forgetLayeredConfigForTests(dir);
    expect(loadIacAwsSourceFromConfigDir(dir)).toEqual({ kind: "invalid" });
  });

  test("a profile that names a source gives all of it: nothing is combined with the base file", () => {
    writeFileSync(join(dir, ".nimbus-profile"), "work");
    writeFileSync(join(dir, "nimbus.toml"), `[iac]\naws_role_arn = "${ARN}"\n`);
    writeFileSync(
      join(dir, "nimbus.work.toml"),
      '[iac]\naws_vault_path = "aws/creds/x"\nvault_addr = "https://v.example.com"\n',
    );
    expect(loadIacAwsSourceFromConfigDir(dir)).toEqual({
      kind: "vault",
      path: "aws/creds/x",
      addr: "https://v.example.com",
    });
    writeFileSync(join(dir, "nimbus.work.toml"), '[iac]\naws_vault_path = "aws/creds/x"\n');
    forgetLayeredConfigForTests(dir);
    expect(loadIacAwsSourceFromConfigDir(dir)).toEqual({ kind: "invalid" });
  });

  test("a config path that exists but cannot be read as a file is invalid", () => {
    mkdirSync(join(dir, "nimbus.toml"));
    expect(loadIacAwsSourceFromConfigDir(dir)).toEqual({ kind: "invalid" });
  });
});
