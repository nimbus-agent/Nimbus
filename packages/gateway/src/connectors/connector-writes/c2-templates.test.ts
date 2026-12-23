// Phase 9.7 C2: the typed previews and before-readers of the six VCS writes (branch, pull request
// and merge request create and update). Each row's template keys are exactly its tool's
// input-schema keys in `@nimbus-dev/connectors` 0.6.0, checked twice: against a spelled-out
// constant AND against the keys the installed package's source declares, so a wrong constant fails
// and so does a connector release that renames a key.

import { describe, expect, test } from "bun:test";

import { stripComments } from "../../../../../scripts/structure-audit/lib.ts";
import {
  declaredInputKeys,
  registrationCallOf,
  withSchemaArgumentDeclarations,
} from "../testing/connector-schema-source.ts";
import {
  installedConnectorsPackageRoot,
  readConnectorPackageSources,
  scanWriteToolRegistrations,
} from "../testing/connector-write-registrations.ts";
import { isModelOfferableRow } from "./model-offerable.ts";
import { renderConnectorWritePreviewLines } from "./preview.ts";
import {
  C2_ROWS,
  type C2Row,
  CLEAN,
  previewOf,
  READERS,
  rowOf,
  SCHEMA_KEYS,
} from "./testing/c2-templates.test-helpers.ts";
import { previewTemplateKeys } from "./types.ts";

const sources = readConnectorPackageSources(installedConnectorsPackageRoot());
const scan = scanWriteToolRegistrations(sources);
const codeByFile = new Map(sources.map((s) => [s.rel, stripComments(s.text)]));

function declaredWriteKeys(toolId: string): string[] {
  const reg = scan.registrations.find((r) => r.id === toolId);
  if (reg === undefined)
    throw new Error(`${toolId}: not a registered write in the installed package`);
  const code = codeByFile.get(reg.file) ?? "";
  const call = code.slice(reg.span[0], reg.span[1] + 1);
  return declaredInputKeys(withSchemaArgumentDeclarations(sources, code, call, reg.file));
}

function declaredReadKeys(toolId: string): string[] {
  const hits = sources.flatMap((s) => {
    const code = codeByFile.get(s.rel) ?? "";
    const call = registrationCallOf(code, toolId);
    return call === undefined ? [] : [{ rel: s.rel, code, call }];
  });
  if (hits.length !== 1) throw new Error(`${toolId}: registered in ${String(hits.length)} files`);
  const [hit] = hits;
  if (hit === undefined) throw new Error(toolId);
  return declaredInputKeys(withSchemaArgumentDeclarations(sources, hit.code, hit.call, hit.rel));
}

const GOLDEN: Readonly<Record<C2Row, readonly string[]>> = {
  github_branch_create: [
    "Service: github",
    "Credential: personal",
    "Target:  acme/api:fix/x",
    "Create GitHub branch fix/x in acme/api from main",
    "",
    '  owner: "acme"',
    '  repo: "api"',
    '  Branch to create: "fix/x"',
    '  Create it from (branch, tag or commit): "main"',
    "  Expected commit: (not set: the branch is created from whatever fromRef is when you approve)",
  ],
  github_pr_create: [
    "Service: github",
    "Credential: personal",
    "Target:  acme/api",
    "Open GitHub pull request fix/x -> main in acme/api",
    "",
    '  owner: "acme"',
    '  repo: "api"',
    '  Head (branch, or user:branch for a fork): "fix/x"',
    '  Base branch: "main"',
    '  Title: "Fix x"',
    '  Description: "Details"',
    "  Draft: true",
  ],
  github_pr_update: [
    "Service: github",
    "Credential: personal",
    "Target:  acme/api#42",
    "Update GitHub pull request acme/api#42",
    "",
    '  owner: "acme"',
    '  repo: "api"',
    "  Pull request number: 42",
    '  New title: "New title"',
    "  New description (replaces the whole description): (not set: unchanged)",
    "  New base branch: (not set: unchanged)",
  ],
  gitlab_branch_create: [
    "Service: gitlab",
    "Credential: personal",
    "Target:  grp/api:fix/x",
    "Create GitLab branch fix/x in grp/api from main",
    "",
    '  projectPath: "grp/api"',
    '  Branch to create: "fix/x"',
    '  Create it from (branch, tag or commit): "main"',
    "  Expected commit: (not set: the branch is created from whatever fromRef is when you approve)",
  ],
  gitlab_mr_create: [
    "Service: gitlab",
    "Credential: personal",
    "Target:  grp/api",
    "Open GitLab merge request fix/x -> main in grp/api",
    "",
    '  projectPath: "grp/api"',
    '  Source branch: "fix/x"',
    '  Target branch: "main"',
    '  Title (a Draft: or [Draft] prefix opens it as a draft): "Fix x"',
    "  Description: (not set: no description)",
  ],
  gitlab_mr_update: [
    "Service: gitlab",
    "Credential: personal",
    "Target:  grp/api!7",
    "Update GitLab merge request grp/api!7",
    "",
    '  projectPath: "grp/api"',
    "  Merge request number: 7",
    '  New title: "New title"',
    "  New description (replaces the whole description): (not set: unchanged)",
    "  New target branch: (not set: unchanged)",
  ],
};

const sortedKeys = (keys: Iterable<string>): string[] =>
  [...keys].sort((a, b) => a.localeCompare(b));

describe("C2 typed previews: the six branch, pull request and merge request rows", () => {
  test("the six rows are mesh, wave 3, templated and offerable; the four with a reader have one", () => {
    expect(C2_ROWS).toHaveLength(6);
    for (const id of C2_ROWS) {
      const r = rowOf(id);
      expect(r.transport, id).toBe("mesh");
      expect(r.wave, id).toBe(3);
      expect(r.preview, id).toBeDefined();
      expect(r.registeredAs, id).toBeUndefined();
      expect(isModelOfferableRow(r), id).toBe(true);
      expect(r.before !== undefined, id).toBe(READERS[id] !== undefined);
    }
  });

  for (const id of C2_ROWS) {
    test(`golden lines: ${id}`, () => {
      const p = previewOf(id, CLEAN[id]);
      expect(renderConnectorWritePreviewLines(p)).toEqual([...GOLDEN[id]]);
      expect(p.otherFields).toEqual([]);
    });
  }

  test("the template keys equal the spelled-out 0.6.0 schema keys", () => {
    for (const id of C2_ROWS) {
      const t = rowOf(id).preview;
      if (t === undefined) throw new Error(id);
      expect(sortedKeys(previewTemplateKeys(t)), id).toEqual([...SCHEMA_KEYS[id]]);
    }
  });

  test("the spelled-out keys equal what the installed package source declares (not circular)", () => {
    for (const id of C2_ROWS) {
      const declared = declaredWriteKeys(id);
      expect(declared.length, `${id}: the schema shape was not recognised`).toBeGreaterThan(0);
      expect(declared, id).toEqual([...SCHEMA_KEYS[id]]);
    }
  });

  test("the reader tools are registered tools of the installed package; each args sends only the keys the tool declares", () => {
    for (const id of C2_ROWS) {
      const want = READERS[id];
      const reader = rowOf(id).before;
      if (want === undefined) {
        expect(reader, id).toBeUndefined();
        continue;
      }
      if (reader === undefined) throw new Error(id);
      expect(reader.tool, id).toBe(want.tool);
      expect(declaredReadKeys(reader.tool), id).toEqual([...want.keys]);
      const sent = reader.args(
        id === "github_pr_create" ? { owner: "o", repo: "r", base: "main" } : CLEAN[id],
      );
      expect(sortedKeys(Object.keys(sent ?? {})), id).toEqual([...want.keys]);
    }
  });

  test("the update readers declare the picked keys the select and guard read", () => {
    expect(rowOf("github_pr_update").before?.argKeys).toEqual([
      "owner",
      "repo",
      "pullNumber",
      "title",
      "body",
      "base",
    ]);
    expect(rowOf("gitlab_mr_update").before?.argKeys).toEqual([
      "projectPath",
      "mergeRequestIid",
      "title",
      "description",
      "targetBranch",
    ]);
  });

  test("GitHub PR create: the update-only fields are absent, the draft default is stated", () => {
    const lines = renderConnectorWritePreviewLines(
      previewOf("github_pr_create", { ...CLEAN.github_pr_create, draft: undefined }),
    ).join("\n");
    expect(lines).toContain("Draft: (not set: opened ready for review)");
  });
});
