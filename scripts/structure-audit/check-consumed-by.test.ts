import { describe, expect, test } from "bun:test";
import { REPO_ROOT } from "../lib/root.ts";
import { CREDENTIAL_REGISTRY, type CredentialEntry } from "../release/credential-registry";
import { consumedByProblems, undeclaredSecretProblems } from "./check-consumed-by.ts";
import { readWorkflowFiles } from "./check-workflow-run-triggers.ts";

const RELEASE = ".github/workflows/release.yml";
const REPO = ".github/workflows/publish-linux-repo.yml";

function entry(over: Partial<CredentialEntry>): CredentialEntry {
  return {
    name: "GPG_PASSPHRASE",
    state: "required",
    location: { scope: "repo", repo: "Nimbus" },
    product: "actions",
    type: "signing-key",
    owner: "@someone",
    consumedBy: [RELEASE],
    maxAgeDays: null,
    hardDeadline: null,
    note: "a test entry",
    ...over,
  };
}

const expression = (name: string) => `$${`{{ secrets.${name} }}`}`;
const reads = (name: string) => `env:\n  VALUE: ${expression(name)}\n`;

describe("consumedByProblems", () => {
  test("a register that lists exactly the workflows that read the secret has no problem", () => {
    const workflows = [{ path: RELEASE, text: reads("GPG_PASSPHRASE") }];
    expect(consumedByProblems([entry({})], workflows)).toEqual([]);
  });

  test("a workflow that reads the secret and is not listed", () => {
    const workflows = [RELEASE, REPO].map((path) => ({ path, text: reads("GPG_PASSPHRASE") }));
    expect(consumedByProblems([entry({})], workflows)).toEqual([
      `GPG_PASSPHRASE is read by ${REPO}, which its consumedBy does not list`,
    ]);
  });

  test("a listed workflow that names the secret only in a comment", () => {
    const workflows = [
      { path: RELEASE, text: reads("GPG_PASSPHRASE") },
      { path: REPO, text: `      # token: ${expression("GPG_PASSPHRASE")}\n` },
    ];
    expect(consumedByProblems([entry({ consumedBy: [RELEASE, REPO] })], workflows)).toEqual([
      `GPG_PASSPHRASE lists ${REPO}, which does not read it`,
    ]);
  });

  test("a secret that the register does not have, GitHub's own token aside", () => {
    const workflows = [{ path: RELEASE, text: reads("NEW_TOKEN") + reads("GITHUB_TOKEN") }];
    expect(consumedByProblems([], workflows)).toEqual([
      `NEW_TOKEN is read by ${RELEASE} but is not in credential-registry.ts`,
    ]);
  });

  test("a secret deleted on purpose that a workflow reads again", () => {
    const deleted = entry({ name: "NPM_TOKEN", state: "forbidden", consumedBy: [] });
    const workflows = [{ path: RELEASE, text: reads("NPM_TOKEN") }];
    expect(consumedByProblems([deleted], workflows)).toHaveLength(1);
  });

  test("another repository's files are not in this checkout, so they are not compared", () => {
    const org = entry({
      location: { scope: "org" },
      consumedBy: [RELEASE, "nimbus-sdk/.github/workflows/release.yml"],
    });
    const elsewhere = entry({
      name: "VSCE_PAT",
      location: { scope: "repo", repo: "nimbus-vscode" },
      consumedBy: [".github/workflows/publish.yml"],
    });
    const workflows = [{ path: RELEASE, text: reads("GPG_PASSPHRASE") }];
    expect(consumedByProblems([org, elsewhere], workflows)).toEqual([]);
  });
});

describe("undeclaredSecretProblems", () => {
  const called = (triggers: string, secret: string) => [
    { path: RELEASE, text: `on:\n${triggers}\njobs:\n  a:\n    token: ${expression(secret)}\n` },
  ];
  const DECLARES_SONAR =
    "  workflow_call:\n    secrets:\n      SONAR_TOKEN:\n        required: false";

  test("a called workflow that reads a secret it does not declare", () => {
    expect(undeclaredSecretProblems(called(DECLARES_SONAR, "CODECOV_TOKEN"))).toEqual([
      `${RELEASE} reads CODECOV_TOKEN, which its workflow_call does not declare`,
    ]);
    expect(undeclaredSecretProblems(called("  workflow_call:", "CODECOV_TOKEN"))).toHaveLength(1);
  });

  test("a declared secret, and a workflow that also starts by itself", () => {
    expect(undeclaredSecretProblems(called(DECLARES_SONAR, "SONAR_TOKEN"))).toEqual([]);
    const both = "  workflow_call:\n  workflow_dispatch:";
    expect(undeclaredSecretProblems(called(both, "CODECOV_TOKEN"))).toEqual([]);
  });
});

test("the register and the workflows of this repository agree", () => {
  const workflows = readWorkflowFiles(REPO_ROOT);
  expect(workflows.length).toBeGreaterThan(10);
  expect(consumedByProblems(CREDENTIAL_REGISTRY, workflows)).toEqual([]);
  expect(undeclaredSecretProblems(workflows)).toEqual([]);
});
