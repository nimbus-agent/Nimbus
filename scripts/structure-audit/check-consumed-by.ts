/**
 * Preflight gate: the manifest's Nimbus-scoped entries and this repo's workflow
 * `secrets.*` references must agree, file by file: whoever moves or replaces a
 * secret works from `consumedBy`.
 *
 * Monorepo-only by design. Extending it across the other 17 repos would require
 * reading their workflow files, i.e. `contents: read` — the permission
 * deliberately withheld so the auditor App cannot read code. Paying for
 * validation of a documentation field with a code-read grant is a bad trade.
 */
import { load as loadYaml } from "js-yaml";
import { REPO_ROOT } from "../lib/root.ts";
import { CREDENTIAL_REGISTRY, type CredentialEntry } from "../release/credential-registry";
import { readWorkflowFiles, type WorkflowFile } from "./check-workflow-run-triggers.ts";

/** Secrets GitHub injects itself; never declared in the manifest. */
const BUILTIN = new Set(["GITHUB_TOKEN"]);

/** The secrets a workflow reads. A line that is a comment reads nothing. */
function secretsRead(text: string): Set<string> {
  const code = text.replaceAll(/^\s*#.*$/gm, "");
  const names = [...code.matchAll(/secrets\.([A-Z0-9_]+)/g)].map((m) => m[1] ?? "");
  return new Set(names.filter((name) => !BUILTIN.has(name)));
}

/** One line per disagreement between the register and the workflows. */
export function consumedByProblems(
  registry: readonly CredentialEntry[],
  workflows: readonly WorkflowFile[],
): string[] {
  const readers = new Map<string, string[]>();
  for (const { path, text } of workflows) {
    for (const name of secretsRead(text)) {
      readers.set(name, [...(readers.get(name) ?? []), path]);
    }
  }
  const declared = registry.filter(
    (e) => e.product === "actions" && (e.location.scope === "org" || e.location.repo === "Nimbus"),
  );
  const names = new Set(declared.map((e) => e.name));

  const problems: string[] = [];
  for (const [name, paths] of readers) {
    if (!names.has(name)) {
      problems.push(`${name} is read by ${paths.join(", ")} but is not in credential-registry.ts`);
    }
  }
  for (const { name, consumedBy } of declared) {
    const paths = readers.get(name) ?? [];
    for (const path of paths.filter((p) => !consumedBy.includes(p))) {
      problems.push(`${name} is read by ${path}, which its consumedBy does not list`);
    }
    // Any other path is a satellite's file ("nimbus-sdk/.github/..."), which is not in this checkout.
    const local = consumedBy.filter((p) => p.startsWith(".github/"));
    for (const path of local.filter((p) => !paths.includes(p))) {
      problems.push(`${name} lists ${path}, which does not read it`);
    }
  }
  return problems;
}

type WorkflowTriggers = { on?: Record<string, { secrets?: Record<string, unknown> } | null> };

/**
 * GitHub passes a called workflow only the secrets its `workflow_call` declares; any other reads
 * as an empty string, with no error. A workflow with a second trigger can still get it that way.
 */
export function undeclaredSecretProblems(workflows: readonly WorkflowFile[]): string[] {
  return workflows.flatMap(({ path, text }) => {
    const triggers = (loadYaml(text) as WorkflowTriggers).on;
    if (triggers === undefined || Object.keys(triggers).join() !== "workflow_call") return [];
    const declared = Object.keys(triggers["workflow_call"]?.secrets ?? {});
    return [...secretsRead(text)]
      .filter((name) => !declared.includes(name))
      .map((name) => `${path} reads ${name}, which its workflow_call does not declare`);
  });
}

if (import.meta.main) {
  const workflows = readWorkflowFiles(REPO_ROOT);
  const problems = [
    ...consumedByProblems(CREDENTIAL_REGISTRY, workflows),
    ...undeclaredSecretProblems(workflows),
  ];
  if (problems.length > 0) {
    console.error("audit:consumed-by: FAILED");
    for (const p of problems) console.error(`  - ${p}`);
    process.exitCode = 1;
  } else {
    console.log(
      `audit:consumed-by: OK (${CREDENTIAL_REGISTRY.length} entries, ${workflows.length} workflows)`,
    );
  }
}
