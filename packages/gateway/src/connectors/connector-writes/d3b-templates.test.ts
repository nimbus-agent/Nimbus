// Phase 9.7 D3b: the seven deploy-trigger and mobile-release rows (connectors 0.10.0): their
// template keys against the installed source, their readers, the Netlify and TestFlight guards,
// their confirm texts and the model-door refusals. Reply fixtures follow the connector's own
// projections for `vercel_project_production_get`, `netlify_deploy_list`, `bitrise_build_latest`,
// `codemagic_build_latest`, `testflight_beta_groups_list` and `testflight_build_groups_get`
// (checked against the installed source below). The tests named "documented shape" use the
// vendors' documented JSON for `vercel_get`, `netlify_get` and `firebase_get`, which the connector
// returns raw and which are NOT verified against a live account.

import { describe, expect, test } from "bun:test";
import { dirname } from "node:path";
import { stripComments } from "../../../../../scripts/structure-audit/lib.ts";
import { isReadOnlyToolId } from "../../share/read-tool-registry.ts";
import { isConnectorWriteToolId } from "../connector-write-registry.ts";
import {
  declaredInputKeys,
  withSchemaArgumentDeclarations,
} from "../testing/connector-schema-source.ts";
import {
  installedConnectorsPackageRoot,
  readConnectorPackageSources,
  scanWriteToolRegistrations,
} from "../testing/connector-write-registrations.ts";
import { installedConnectorSource } from "../testing/installed-connector-source.ts";
import { beforeReaderProblems } from "./before-reader.ts";
import { renderConfirmText } from "./confirm.ts";
import { DEPLOY_MOBILE_ROWS } from "./deploy-mobile.ts";
import { isModelOfferableRow } from "./model-offerable.ts";
import { IDS, type Id, MIN, rowOf } from "./testing/d3b-templates.test-helpers.ts";
import { previewTemplateKeys } from "./types.ts";

/** The input keys the installed 0.11.0 source declares for each write (sorted). */
const DECLARED: Readonly<Record<Id, readonly string[]>> = {
  vercel_deployment_redeploy: ["deploymentId", "target", "withLatestCommit"],
  vercel_deployment_promote: ["deploymentId", "projectId"],
  netlify_build_trigger: ["branch", "clearCache", "production", "siteId"],
  bitrise_build_trigger: ["appSlug", "branch", "workflow"],
  codemagic_build_trigger: ["appId", "branch", "workflowId"],
  testflight_build_distribute: ["allowPublicLink", "appId", "betaGroupIds", "buildId"],
  firebase_app_distribution_distribute: ["appId", "groupAliases", "releaseId", "testerEmails"],
};

/** The reader of each row: the read tool, the keys `args` sends, the second read's tool and keys. */
const READERS: Readonly<
  Record<
    Id,
    {
      readonly tool: string;
      readonly sent: readonly string[];
      readonly also?: { readonly tool: string; readonly sent: readonly string[] };
    }
  >
> = {
  vercel_deployment_redeploy: { tool: "vercel_get", sent: ["idOrUrl"] },
  vercel_deployment_promote: {
    tool: "vercel_project_production_get",
    sent: ["projectId"],
    also: { tool: "vercel_get", sent: ["idOrUrl"] },
  },
  netlify_build_trigger: {
    tool: "netlify_get",
    sent: ["siteId"],
    also: { tool: "netlify_deploy_list", sent: ["perPage", "siteId"] },
  },
  bitrise_build_trigger: { tool: "bitrise_build_latest", sent: ["appSlug", "branch", "workflow"] },
  codemagic_build_trigger: {
    tool: "codemagic_build_latest",
    sent: ["appId", "branch", "workflowId"],
  },
  testflight_build_distribute: {
    tool: "testflight_beta_groups_list",
    sent: ["appId", "limit"],
    also: { tool: "testflight_build_groups_get", sent: ["buildId"] },
  },
  firebase_app_distribution_distribute: { tool: "firebase_get", sent: ["appId", "releaseId"] },
};

const sources = readConnectorPackageSources(installedConnectorsPackageRoot());
const scan = scanWriteToolRegistrations(sources);
const codeByFile = new Map(sources.map((s) => [s.rel, stripComments(s.text)]));

function writeRegistration(toolId: string): { file: string; keys: string[] } {
  const reg = scan.registrations.find((r) => r.id === toolId);
  if (reg === undefined)
    throw new Error(`${toolId}: not a registered write in the installed package`);
  const code = codeByFile.get(reg.file) ?? "";
  const call = code.slice(reg.span[0], reg.span[1] + 1);
  return {
    file: reg.file,
    keys: declaredInputKeys(withSchemaArgumentDeclarations(sources, code, call, reg.file)),
  };
}

describe("D3b rows: shape and offerability", () => {
  test("seven Wave 4 mesh rows, each with a preview, a reader and a confirm, all offerable and none a bare write", () => {
    expect(DEPLOY_MOBILE_ROWS.map((r) => r.toolId)).toEqual([...IDS]);
    for (const id of IDS) {
      const r = rowOf(id);
      expect(r.wave, id).toBe(4);
      expect(r.transport, id).toBe("mesh");
      expect(r.preview, id).toBeDefined();
      expect(r.before, id).toBeDefined();
      expect(r.confirm, id).toBeDefined();
      expect(r.bound, id).toBeUndefined();
      expect(isConnectorWriteToolId(id), id).toBe(true);
      expect(isModelOfferableRow(r), id).toBe(true);
      expect(beforeReaderProblems(r), id).toEqual([]);
    }
  });

  test("the template keys equal the installed schema keys, and the spelled-out keys equal the source", () => {
    for (const id of IDS) {
      const declared = writeRegistration(id).keys;
      expect(declared.length, `${id}: the schema shape was not recognised`).toBeGreaterThan(0);
      expect(
        [...declared].sort((a, b) => a.localeCompare(b)),
        id,
      ).toEqual([...DECLARED[id]]);
      expect(
        [...previewTemplateKeys(rowOf(id).preview ?? { target: "", summary: "", fields: [] })].sort(
          (a, b) => a.localeCompare(b),
        ),
        id,
      ).toEqual([...DECLARED[id]]);
    }
  });

  test("every reader is a registered read of the SAME connector, a read the dispatcher accepts, and sends only keys the read declares", () => {
    for (const id of IDS) {
      const reader = rowOf(id).before;
      if (reader === undefined) throw new Error(id);
      const want = READERS[id];
      const reads = [
        { read: reader, want },
        ...(reader.also === undefined || want.also === undefined
          ? []
          : [{ read: reader.also, want: want.also }]),
      ];
      expect(reader.also === undefined, id).toBe(want.also === undefined);
      for (const { read, want: w } of reads) {
        expect(read.tool, id).toBe(w.tool);
        expect(isReadOnlyToolId(read.tool), `${id}: ${read.tool}`).toBe(true);
        expect(isConnectorWriteToolId(read.tool), id).toBe(false);
        const sent = read.args(MIN[id]);
        expect(sent, `${id}: args refused the minimal input`).toBeDefined();
        expect(
          Object.keys(sent ?? {}).sort((a, b) => a.localeCompare(b)),
          id,
        ).toEqual([...w.sent]);
        // The read is registered in the same connector directory as the write.
        const dir = dirname(dirname(writeRegistration(id).file));
        const file = sources.find(
          (s) => dirname(dirname(s.rel)) === dir && s.text.includes(`"${read.tool}"`),
        );
        expect(file, `${id}: ${read.tool} is not registered in ${dir}`).toBeDefined();
      }
    }
  });

  test("the two _latest readers are read-only only by the explicit id list", () => {
    expect(isReadOnlyToolId("bitrise_build_latest")).toBe(true);
    expect(isReadOnlyToolId("codemagic_build_latest")).toBe(true);
    expect(isReadOnlyToolId("vercel_deployment_latest")).toBe(false);
  });

  test("the connector projections the fixtures follow still carry these keys (installed source)", () => {
    const text = (rel: string): string => sources.find((s) => s.rel.endsWith(rel))?.text ?? "";
    for (const k of ["slug", "status_text", "branch", "triggered_workflow", "triggered_at"]) {
      expect(installedConnectorSource("bitrise"), k).toContain(k);
    }
    for (const k of ["workflowId", "index", "createdAt", "finishedAt", "scanned"]) {
      expect(installedConnectorSource("codemagic"), k).toContain(k);
    }
    for (const k of ["isInternalGroup", "publicLinkEnabled", "groups"]) {
      expect(installedConnectorSource("testflight"), k).toContain(k);
    }
    for (const k of ["commit_ref", "context", "published_at", "error_message"]) {
      expect(installedConnectorSource("netlify"), k).toContain(k);
    }
    for (const k of ["readyState", "production", "projectId"]) {
      expect(installedConnectorSource("vercel"), k).toContain(k);
    }
    // The production branch the Netlify guard reads is the one the connector's own search reads.
    expect(text("netlify/src/search-filter.ts")).toContain('"build_settings", "repo_branch"');
  });
});

describe("D3b confirm texts", () => {
  const text = (id: Id, input: Record<string, unknown>) => {
    const r = renderConfirmText(rowOf(id), input);
    return r.ok ? r.text : r.reason;
  };

  test("each renders for a realistic input", () => {
    expect(text("vercel_deployment_redeploy", MIN.vercel_deployment_redeploy)).toBe(
      "vercel/redeploy 12345678 production",
    );
    expect(text("vercel_deployment_promote", MIN.vercel_deployment_promote)).toBe(
      "vercel/promote 89abcdef 00000001",
    );
    expect(text("netlify_build_trigger", MIN.netlify_build_trigger)).toBe("netlify/build 55555555");
    expect(text("bitrise_build_trigger", MIN.bitrise_build_trigger)).toBe(
      "bitrise/build 1234abcd release/1.2 deploy",
    );
    expect(text("codemagic_build_trigger", MIN.codemagic_build_trigger)).toBe(
      "codemagic/build 00000abc ios main",
    );
    expect(text("testflight_build_distribute", MIN.testflight_build_distribute)).toBe(
      "testflight/distribute 1234567890 222-3333",
    );
    expect(
      text("firebase_app_distribution_distribute", MIN.firebase_app_distribution_distribute),
    ).toBe("firebase/distribute 1:123456789:android:abc rel_1");
  });

  test("a Netlify production publish types a different text from a branch build", () => {
    const branch = text("netlify_build_trigger", MIN.netlify_build_trigger);
    const prod = text("netlify_build_trigger", {
      siteId: MIN.netlify_build_trigger["siteId"],
      production: true,
    });
    expect(prod).toBe("netlify/publish production 55555555");
    expect(prod).not.toBe(branch);
  });

  test("a value holding a space is refused, not shortened", () => {
    expect(
      text("bitrise_build_trigger", { ...MIN.bitrise_build_trigger, branch: "a b" }),
    ).toContain("confirm:");
    expect(
      text("codemagic_build_trigger", { ...MIN.codemagic_build_trigger, workflowId: "a b" }),
    ).toContain("confirm:");
  });

  test("a branch long enough to pass 200 characters is refused as too long to type", () => {
    expect(
      text("bitrise_build_trigger", { ...MIN.bitrise_build_trigger, branch: "b".repeat(220) }),
    ).toBe("confirm: the target is too long to type");
  });
});
