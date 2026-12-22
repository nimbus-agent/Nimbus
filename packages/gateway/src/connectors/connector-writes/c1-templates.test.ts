// Phase 9.7 C1: the typed previews and before-readers of the eight Wave 3 file, pull request and
// incident rows (Drive move, rename and trash, the OneDrive move, the GitHub pull request close and
// the three PagerDuty incident writes). Each row's template keys are exactly its tool's input-schema
// keys in `@nimbus-dev/connectors` 0.6.0, checked twice: against a spelled-out constant AND against
// the keys the installed package's source declares (read as text the way `manifest.sync.test.ts`
// reads it), so a wrong constant fails and so does a connector release that renames a key.

import { describe, expect, test } from "bun:test";

import { stripComments } from "../../../../../scripts/structure-audit/lib.ts";
import { serviceOf } from "../../engine/service-of.ts";
import { mcpClientToolKey } from "../lazy-mesh/tool-map.ts";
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
import { CONNECTOR_WRITE_ROWS } from "./index.ts";
import { isModelOfferableRow } from "./model-offerable.ts";
import {
  buildConnectorWritePreviewFrom,
  type ConnectorWritePreview,
  renderConnectorWritePreviewLines,
} from "./preview.ts";
import {
  C1_ROWS,
  type C1Row,
  CLEAN,
  READERS,
  rowOf,
  SCHEMA_KEYS,
} from "./testing/c1-templates.test-helpers.ts";
import { previewTemplateKeys } from "./types.ts";

const sources = readConnectorPackageSources(installedConnectorsPackageRoot());
const scan = scanWriteToolRegistrations(sources);
const codeByFile = new Map(sources.map((s) => [s.rel, stripComments(s.text)]));

/** The input keys the installed package declares for the WRITE tool `toolId`. */
function declaredWriteKeys(toolId: string): string[] {
  const reg = scan.registrations.find((r) => r.id === toolId);
  if (reg === undefined)
    throw new Error(`${toolId}: not a registered write in the installed package`);
  const code = codeByFile.get(reg.file) ?? "";
  const call = code.slice(reg.span[0], reg.span[1] + 1);
  return declaredInputKeys(withSchemaArgumentDeclarations(sources, code, call, reg.file));
}

/** The input keys the installed package declares for the READ tool `toolId` (exactly one file registers it). */
function declaredReadKeys(toolId: string): string[] {
  const hits = sources.flatMap((s) => {
    const code = codeByFile.get(s.rel) ?? "";
    const call = registrationCallOf(code, toolId);
    return call === undefined ? [] : [{ code, call, rel: s.rel }];
  });
  if (hits.length !== 1) throw new Error(`${toolId}: registered in ${String(hits.length)} files`);
  const [hit] = hits;
  if (hit === undefined) throw new Error(toolId);
  return declaredInputKeys(withSchemaArgumentDeclarations(sources, hit.code, hit.call, hit.rel));
}

const GOLDEN: Readonly<Record<C1Row, readonly string[]>> = {
  gdrive_file_move: [
    "Service: google_drive",
    "Credential: personal",
    "Target:  F1",
    "Move Google Drive file F1 into folder D2",
    "",
    '  File id: "F1"',
    '  New folder id: "D2"',
    '  Folder to remove it from: "D1"',
  ],
  gdrive_file_rename: [
    "Service: google_drive",
    "Credential: personal",
    "Target:  F1",
    "Rename Google Drive file F1",
    "",
    '  File id: "F1"',
    '  New name: "Q3 plan.md"',
  ],
  gdrive_file_trash: [
    "Service: google_drive",
    "Credential: personal",
    "Target:  F1",
    "Move Google Drive file F1 to the Drive trash (it can be restored from the trash for 30 days)",
    "",
    '  File id: "F1"',
  ],
  onedrive_item_move: [
    "Service: onedrive",
    "Credential: personal",
    "Target:  I1",
    "Move OneDrive item I1 into folder P2",
    "",
    '  Item id: "I1"',
    '  New folder id: "P2"',
    '  New name: "report.docx"',
  ],
  github_pr_close: [
    "Service: github",
    "Credential: personal",
    "Target:  acme/api#42",
    "Close GitHub pull request acme/api#42 without merging",
    "",
    '  owner: "acme"',
    '  repo: "api"',
    "  Pull request number: 42",
  ],
  pd_incident_acknowledge: [
    "Service: pagerduty",
    "Credential: personal",
    "Target:  PABC123",
    "Acknowledge PagerDuty incident PABC123 (it cannot be un-acknowledged through Nimbus)",
    "",
    '  Incident id: "PABC123"',
  ],
  pd_incident_resolve: [
    "Service: pagerduty",
    "Credential: personal",
    "Target:  PABC123",
    "Resolve PagerDuty incident PABC123 (it cannot be reopened through Nimbus)",
    "",
    '  Incident id: "PABC123"',
  ],
  pd_incident_escalate: [
    "Service: pagerduty",
    "Credential: personal",
    "Target:  PABC123",
    "Escalate PagerDuty incident PABC123 to level 2 (it cannot be de-escalated through Nimbus)",
    "",
    '  Incident id: "PABC123"',
    "  Escalation level (1 to 20): 2",
  ],
};

function previewOf(toolId: C1Row, input: Record<string, unknown>): ConnectorWritePreview {
  const r = rowOf(toolId);
  const p = buildConnectorWritePreviewFrom(
    {
      type: r.actionType,
      origin: "model",
      payload: { mcpToolId: mcpClientToolKey(serviceOf(r.actionType), toolId), input },
    },
    CONNECTOR_WRITE_ROWS,
    () => "personal",
  );
  if (p === undefined) throw new Error(`no preview for ${toolId}`);
  return p;
}

function fieldValue(p: ConnectorWritePreview, label: string): string | undefined {
  return p.fields.find((f) => f.label === label)?.value;
}

const sortedKeys = (keys: Iterable<string>): string[] =>
  [...keys].sort((a, b) => a.localeCompare(b));

describe("C1 typed previews: the eight Wave 3 file, pull request and incident rows", () => {
  test("the eight rows are mesh, wave 3, templated, offerable and each has a before-reader", () => {
    expect(C1_ROWS).toHaveLength(8);
    for (const id of C1_ROWS) {
      const r = rowOf(id);
      expect(r.transport, id).toBe("mesh");
      expect(r.wave, id).toBe(3);
      expect(r.preview, id).toBeDefined();
      expect(r.before, id).toBeDefined();
      expect(r.registeredAs, id).toBeUndefined();
      expect(isModelOfferableRow(r), id).toBe(true);
    }
  });

  for (const id of C1_ROWS) {
    test(`golden lines: ${id}`, () => {
      const p = previewOf(id, CLEAN[id]);
      expect(renderConnectorWritePreviewLines(p)).toEqual([...GOLDEN[id]]);
      expect(p.otherFields).toEqual([]);
    });
  }

  test("the template keys equal the spelled-out 0.6.0 schema keys", () => {
    for (const id of C1_ROWS) {
      const t = rowOf(id).preview;
      if (t === undefined) throw new Error(id);
      expect(sortedKeys(previewTemplateKeys(t)), id).toEqual([...SCHEMA_KEYS[id]]);
    }
  });

  test("the spelled-out keys equal what the installed package source declares (not circular)", () => {
    for (const id of C1_ROWS) {
      const declared = declaredWriteKeys(id);
      expect(declared.length, `${id}: the schema shape was not recognised`).toBeGreaterThan(0);
      expect(declared, id).toEqual([...SCHEMA_KEYS[id]]);
      const t = rowOf(id).preview;
      if (t === undefined) throw new Error(id);
      expect(sortedKeys(previewTemplateKeys(t)), id).toEqual(declared);
    }
  });

  test("the key reader can fail: a key the schema lacks, or a schema it cannot read, is caught", () => {
    expect(declaredWriteKeys("pd_incident_escalate")).not.toEqual(["incidentId"]);
    expect(declaredWriteKeys("pd_incident_acknowledge")).not.toContain("escalationLevel");
    expect(declaredInputKeys("const x = { a: 1 };")).toEqual([]);
    expect(() => declaredWriteKeys("not_a_registered_tool")).toThrow(/not a registered write/);
  });

  test("the before-reader tools are registered tools of the installed package, and read the keys they declare", () => {
    for (const id of C1_ROWS) {
      const reader = rowOf(id).before;
      const want = READERS[id];
      if (reader === undefined || want === undefined) throw new Error(id);
      expect(reader.tool, id).toBe(want.tool);
      // The installed schema of the read tool: a rename in a later connector release fails here.
      expect(declaredReadKeys(reader.tool), id).toEqual([...want.keys]);
      // The keys the reader's `args` produces are exactly that schema's keys.
      const produced = [reader, ...(reader.also === undefined ? [] : [reader.also])].map((read) => {
        const out = read.args(CLEAN[id]);
        return sortedKeys(Object.keys(out ?? {}));
      });
      for (const keys of produced) expect(keys, id).toEqual([...want.keys]);
    }
  });

  test("the escalate template is its own: the level is required, acknowledge and resolve carry none", () => {
    expect(rowOf("pd_incident_escalate").preview?.summary).toContain("{escalationLevel}");
    expect(rowOf("pd_incident_acknowledge").preview?.summary).not.toContain("{escalationLevel}");
    expect(rowOf("pd_incident_resolve").preview?.summary).not.toContain("{escalationLevel}");
    // Without a level the preview says so rather than inventing one.
    const p = previewOf("pd_incident_escalate", { incidentId: "PABC123" });
    expect(renderConnectorWritePreviewLines(p).join("\n")).toContain("level (not set)");
  });

  test("the Drive move preview states the hidden removal of the first folder", () => {
    const p = previewOf("gdrive_file_move", { fileId: "F1", newParentId: "D2" });
    expect(fieldValue(p, "Folder to remove it from")).toBe(
      "(not set: the connector removes the file's FIRST current folder)",
    );
  });

  test("the OneDrive move preview says an unset new name keeps the name", () => {
    const p = previewOf("onedrive_item_move", { itemId: "I1", newParentId: "P2" });
    expect(fieldValue(p, "New name")).toBe("(not set: keeps its name)");
  });

  test("an extra key is reported under Other fields, not dropped", () => {
    const p = previewOf("gdrive_file_rename", { ...CLEAN.gdrive_file_rename, extra: "x" });
    expect(p.otherFields.map((f) => f.key)).toEqual(["extra"]);
  });

  test("no field is markdown or secret: the owner sees the exact characters", () => {
    for (const id of C1_ROWS) {
      for (const f of rowOf(id).preview?.fields ?? [])
        expect(f.kind, `${id}.${f.key}`).toBe("text");
    }
  });
});
