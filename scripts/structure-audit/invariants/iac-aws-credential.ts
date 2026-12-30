// Static rule D54 (Phase 12 Wave 5, invariant I68): the AWS credential of an iac child comes from one module.
// docs/SECURITY-INVARIANTS.md describes it.
import { stripComments } from "../lib.ts";
import type { FileEntry, Violation } from "./_shared.ts";

const SRC = "packages/gateway/src/";
export const IAC_AWS_SOURCE = `${SRC}connectors/lazy-mesh/iac-runner/iac-jit-aws.ts`;
export const IAC_VAULT_SOURCE = `${SRC}connectors/lazy-mesh/iac-runner/iac-jit-vault.ts`;
export const AWS_TOOL_SOURCE = `${SRC}connectors/lazy-mesh/aws-tool-credential.ts`;
const EGRESS = `${SRC}egress/credential-egress.ts`;
const APPENDER_HOMES: ReadonlySet<string> = new Set([
  EGRESS,
  IAC_AWS_SOURCE,
  IAC_VAULT_SOURCE,
  AWS_TOOL_SOURCE,
]);
const RUNNER_TREE = `${SRC}connectors/lazy-mesh/iac-runner`;

// (a) The `credential` appender is named by its module and the three credential sources alone (the third resolves the
//     AWS connectors' stored profile): anywhere else it is a request
//     they do not make, or a forged row. (b) `iac-runner.ts` and its folder read the stored AWS credential, by
//     helper or by Vault key, in the AWS source alone. (c) The HashiCorp Vault token is
//     read in the source that asks HashiCorp Vault, alone.
// Stated bound: a text scan over comment-stripped source; an alias evades it. The runtime half is the I68 test, which
// looks for the stored secret in every child's environment.
const APPENDER = /\brecordCredentialEgress\b/g;
const HCV_TOKEN = /["'`]hashicorp_vault\.token["'`]/g;
const STORED =
  /\bloadAwsCreds\b|\bawsCredentialsExtra\b|readConnectorSecret\s*\([^)]*["'`]aws["'`]|["'`]aws\.(?:access_key_id|secret_access_key|profile)["'`]/g;

function hits(f: FileEntry, re: RegExp, rule: string): Violation[] {
  const stripped = stripComments(f.contents);
  const original = f.contents.split("\n");
  return [...stripped.matchAll(re)].map((m) => {
    const line = stripped.slice(0, m.index).split("\n").length;
    return { rule, file: f.relPath, line, snippet: (original[line - 1] ?? "").trim() };
  });
}

export function checkIacAwsCredentialConfinement(files: readonly FileEntry[]): Violation[] {
  return files.flatMap((f) => {
    if (!f.relPath.startsWith(SRC) || f.relPath.endsWith(".test.ts")) return [];
    const inRunner = f.relPath === `${RUNNER_TREE}.ts` || f.relPath.startsWith(`${RUNNER_TREE}/`);
    return [
      ...(APPENDER_HOMES.has(f.relPath) ? [] : hits(f, APPENDER, "credential-appender-confined")),
      ...(f.relPath === IAC_VAULT_SOURCE ? [] : hits(f, HCV_TOKEN, "hashicorp-token-confined")),
      ...(inRunner && f.relPath !== IAC_AWS_SOURCE
        ? hits(f, STORED, "iac-stored-aws-credential-confined")
        : []),
    ];
  });
}
