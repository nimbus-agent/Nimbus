import { describe, expect, test } from "bun:test";
import { iterateSourceFiles } from "../lib.ts";
import type { FileEntry } from "./_shared.ts";
import { checkIacAwsCredentialConfinement, IAC_AWS_SOURCE } from "./iac-aws-credential.ts";
import { RULE_ANCHORS } from "./rule-anchors.ts";

const MESH = "packages/gateway/src/connectors/lazy-mesh/";
const rules = (relPath: string, contents: string): string[] =>
  checkIacAwsCredentialConfinement([{ relPath, contents }]).map((v) => v.rule);

describe("D54 - an iac child's AWS credential comes from one module", () => {
  test("the runner and its folder may not read the stored credential, by any of its names", () => {
    for (const code of [
      "const c = await loadAwsCreds(vault);",
      "const c = await awsCredentialsExtra(ctx);",
      'const c = await readConnectorSecret(vault, "aws", "secret_access_key");',
      'const c = await readConnectorSecret (vault, "aws", "secret_access_key");',
      'const c = await vault.get("aws.secret_access_key");',
    ]) {
      expect(rules(`${MESH}iac-runner.ts`, code)).toEqual(["iac-stored-aws-credential-confined"]);
      expect(rules(`${MESH}iac-runner/iac-new.ts`, code)).toHaveLength(1);
      expect(rules(IAC_AWS_SOURCE, code)).toEqual([]);
      // The aws connector and the syncs keep using it: they are not iac children.
      expect(rules(`${MESH}phase3-cloud.ts`, code)).toEqual([]);
      expect(rules(`${MESH}iac-runner/iac-new.ts`, `// ${code}`)).toEqual([]);
    }
  });

  test("the appender is named by its module and the source alone", () => {
    const code = "recordCredentialEgress(db, args);";
    expect(rules(`${MESH}mesh.ts`, code)).toEqual(["credential-appender-confined"]);
    expect(rules(IAC_AWS_SOURCE, code)).toEqual([]);
    expect(rules("packages/gateway/src/egress/credential-egress.ts", code)).toEqual([]);
  });

  test("the real tree is clean, and the source is in the scan", async () => {
    const files: FileEntry[] = [];
    for await (const f of iterateSourceFiles()) files.push(f);
    expect(files.some((f) => f.relPath === IAC_AWS_SOURCE)).toBe(true);
    expect(RULE_ANCHORS).toContain(IAC_AWS_SOURCE);
    expect(checkIacAwsCredentialConfinement(files)).toEqual([]);
  });
});
