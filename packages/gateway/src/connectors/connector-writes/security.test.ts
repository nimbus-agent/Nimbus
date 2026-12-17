// The four security triage rows (`security.ts`, connectors 0.25.0, Phase 12 slice 5): each row's tool,
// action type (the connector's own `mutates`, read from the installed source through the imported
// config), wave, transport, before read and preview keys; the model door's remote-content refusal on
// the note or comment; and the triage target table (T5).
import { describe, expect, test } from "bun:test";

import { stripComments } from "../../../../../scripts/structure-audit/lib.ts";
import { HITL_REQUIRED } from "../../engine/executor.ts";
import { serviceOf } from "../../engine/service-of.ts";
import type { ChatopsPolicy } from "../../policy/types.ts";
import { mcpClientToolKey } from "../lazy-mesh/tool-map.ts";
import {
  followedConstStatement,
  topLevelArgs,
  withSchemaArgumentDeclarations,
} from "../testing/connector-schema-source.ts";
import {
  installedConnectorsPackageRoot,
  readConnectorPackageSources,
  scanWriteToolRegistrations,
} from "../testing/connector-write-registrations.ts";
import { beforeReaderProblems } from "./before-reader.ts";
import { CONNECTOR_WRITE_ROWS } from "./index.ts";
import { isModelOfferableRow } from "./model-offerable.ts";
import {
  modelWriteRefusal,
  REMOTE_CONTENT_REFUSAL,
  remoteContentScannedKeys,
} from "./model-write-refusals.ts";
import { buildConnectorWritePreviewFrom, renderConnectorWritePreviewLines } from "./preview.ts";
import {
  gitguardianReadArgs,
  SECURITY_ROWS,
  SECURITY_TRIAGE_TARGETS,
  type SecurityTriageItem,
  securityTriageTarget,
  semgrepReadArgs,
} from "./security.ts";
import { type ConnectorWriteRow, previewTemplateKeys } from "./types.ts";

const NO_CHATOPS: ChatopsPolicy = { channels: new Map(), ownership: new Map() };

/** tool id, action type, connector, before-read tool, its argKeys, the preview's input keys. */
const EXPECTED = [
  [
    "semgrep_finding_triage",
    "semgrep.finding.triage",
    "semgrep",
    "semgrep_get",
    ["findingId", "issue_type"],
    ["findingId", "issue_type", "note", "reason", "state"],
  ],
  [
    "sonarqube_issue_transition",
    "sonarqube.issue.transition",
    "sonarqube",
    "sonarqube_get",
    ["issueKey"],
    ["comment", "issueKey", "transition"],
  ],
  [
    "sonarqube_hotspot_review",
    "sonarqube.hotspot.change_status",
    "sonarqube",
    "sonarqube_hotspot_get",
    ["hotspotKey"],
    ["comment", "hotspotKey", "resolution", "status"],
  ],
  [
    "gitguardian_incident_set_status",
    "gitguardian.incident.set_status",
    "gitguardian",
    "gitguardian_get",
    ["id"],
    ["id", "ignore_reason", "note", "secret_revoked", "status"],
  ],
] as const;

function rowOf(id: string): ConnectorWriteRow {
  const r = CONNECTOR_WRITE_ROWS.find((x) => x.toolId === id);
  if (r === undefined) throw new Error(`no row ${id}`);
  return r;
}

function previewLines(id: string, input: Record<string, unknown>): readonly string[] {
  const r = rowOf(id);
  const p = buildConnectorWritePreviewFrom(
    {
      type: r.actionType,
      origin: "model",
      payload: { mcpToolId: mcpClientToolKey(serviceOf(r.actionType), id), input },
    },
    CONNECTOR_WRITE_ROWS,
    () => "personal",
  );
  if (p === undefined) throw new Error(`no preview for ${id}`);
  expect(p.otherFields).toEqual([]);
  return renderConnectorWritePreviewLines(p);
}

const sorted = (xs: Iterable<string>): string[] => [...xs].sort((a, b) => a.localeCompare(b));

describe("the four security triage rows", () => {
  test("each row: its tool, action type, Wave 3, mesh, before read and argKeys, preview keys", () => {
    expect(SECURITY_ROWS.map((r) => r.toolId)).toEqual(EXPECTED.map((e) => e[0]));
    for (const [id, actionType, service, readTool, argKeys, keys] of EXPECTED) {
      const r = rowOf(id);
      expect(r.actionType, id).toBe(actionType);
      expect(serviceOf(r.actionType), id).toBe(service);
      expect(r.transport, id).toBe("mesh");
      expect(r.wave, id).toBe(3);
      expect(r.confirm, id).toBeUndefined();
      expect(r.bound, id).toBeUndefined();
      expect(r.refuse, id).toBeUndefined();
      expect(r.before?.tool, id).toBe(readTool);
      expect(r.before?.argKeys, id).toEqual([...argKeys]);
      expect(r.before?.also, id).toBeUndefined();
      expect(beforeReaderProblems(r), id).toEqual([]);
      const t = r.preview;
      if (t === undefined) throw new Error(id);
      expect(sorted(previewTemplateKeys(t)), id).toEqual([...keys]);
      for (const f of t.fields) expect(f.kind, `${id}.${f.key}`).toBe("text");
      expect(HITL_REQUIRED.has(actionType), id).toBe(true);
      expect(isModelOfferableRow(r), id).toBe(true);
    }
  });

  test("each action type is the installed connector's `mutates`, read through the imported config", () => {
    const sources = readConnectorPackageSources(installedConnectorsPackageRoot());
    const scan = scanWriteToolRegistrations(sources);
    const code = new Map(sources.map((s) => [s.rel, stripComments(s.text)]));
    for (const [id, actionType, connector] of EXPECTED) {
      const regs = scan.registrations.filter(
        (r) => r.id === id && r.origin.split("/")[1] === connector,
      );
      expect(regs, id).toHaveLength(1);
      const reg = regs[0];
      if (reg === undefined) throw new Error(id);
      const fileCode = code.get(reg.file) ?? "";
      const call = fileCode.slice(reg.span[0], reg.span[1] + 1);
      const configName = topLevelArgs(call)[1] ?? "";
      // The config is declared in a sibling module (`triage.ts`, `status.ts`), not in tools.ts.
      expect(/\bmutates:/.test(call), id).toBe(false);
      const config = followedConstStatement(sources, fileCode, reg.file, configName) ?? "";
      expect(/\bmutates:\s*"([^"]*)"/.exec(config)?.[1], id).toBe(actionType);
      // And the input schema the preview keys are checked against is followed too.
      const declared = withSchemaArgumentDeclarations(sources, fileCode, call, reg.file);
      for (const k of previewTemplateKeys(
        rowOf(id).preview ?? { target: "", summary: "", fields: [] },
      )) {
        expect(declared.includes(`${k}:`), `${id}.${k}`).toBe(true);
      }
    }
  });

  test("golden preview: Semgrep shows `sast` for an absent issue type and the note verbatim", () => {
    expect(
      previewLines("semgrep_finding_triage", {
        findingId: 42,
        state: "ignored",
        reason: "false_positive",
        note: "test fixture, not *shipped*",
      }),
    ).toEqual([
      "Service: semgrep",
      "Credential: personal",
      "Target:  Semgrep finding 42",
      "Triage Semgrep finding 42: set its triage state to ignored",
      "",
      "  Finding id: 42",
      "  Issue type: sast",
      '  New triage state: "ignored"',
      '  Reason (only with ignored): "false_positive"',
      '  Note (posted to Semgrep as written): "test fixture, not *shipped*"',
    ]);
  });

  test("golden preview: GitGuardian names the incident and every input key", () => {
    expect(
      previewLines("gitguardian_incident_set_status", {
        id: 4242,
        status: "RESOLVED",
        secret_revoked: true,
      }),
    ).toEqual([
      "Service: gitguardian",
      "Credential: personal",
      "Target:  GitGuardian incident 4242",
      "Set GitGuardian secret incident 4242 to RESOLVED",
      "",
      "  Incident id: 4242",
      '  New status: "RESOLVED"',
      "  Secret revoked (only with RESOLVED): true",
      "  Ignore reason (only with IGNORED): (not set)",
      "  Note (posted to GitGuardian as written): (not set)",
    ]);
  });

  test("the before reads send only the id: Semgrep's issue_type only when the input carries one", () => {
    expect(semgrepReadArgs({ findingId: 42 })).toEqual({ findingId: 42 });
    expect(semgrepReadArgs({ findingId: "42", issue_type: "sca" })).toEqual({
      findingId: 42,
      issue_type: "sca",
    });
    expect(semgrepReadArgs({ findingId: 0 })).toBeUndefined();
    expect(semgrepReadArgs({ findingId: 1.5 })).toBeUndefined();
    expect(gitguardianReadArgs({ id: 7 })).toEqual({ id: 7 });
    expect(gitguardianReadArgs({ id: -1 })).toBeUndefined();
    expect(rowOf("sonarqube_issue_transition").before?.args({ issueKey: "AX-1" })).toEqual({
      issueKey: "AX-1",
    });
    expect(rowOf("sonarqube_hotspot_review").before?.args({ hotspotKey: "" })).toBeUndefined();
  });

  test("the prompt's before-state shows the status and the reason or resolution", () => {
    const mcp = (data: unknown) => ({ content: [{ type: "text", text: JSON.stringify(data) }] });
    const shown = (id: string, reply: unknown) =>
      rowOf(id).before?.select(mcp(reply), {}, undefined) ?? [];
    expect(
      shown("semgrep_finding_triage", {
        status: "open",
        triage_state: "ignored",
        triage_reason: "no_time",
      }),
    ).toEqual([
      { label: "Status", value: "open" },
      { label: "Triage state", value: "ignored" },
      { label: "Triage reason", value: "no_time" },
    ]);
    expect(
      shown("sonarqube_issue_transition", {
        issueStatus: "ACCEPTED",
        status: "RESOLVED",
        resolution: "WONTFIX",
        type: "VULNERABILITY",
      }).map((f) => f.label),
    ).toEqual(["Issue status", "Status", "Resolution", "Type"]);
    expect(shown("sonarqube_hotspot_review", { status: "REVIEWED", resolution: "SAFE" })).toEqual([
      { label: "Status", value: "REVIEWED" },
      { label: "Resolution", value: "SAFE" },
    ]);
    expect(
      shown("gitguardian_incident_set_status", {
        status: "IGNORED",
        secret_revoked: false,
        ignore_reason: "low_risk",
      }),
    ).toEqual([
      { label: "Status", value: "IGNORED" },
      { label: "Secret revoked", value: "false" },
      { label: "Ignore reason", value: "low_risk" },
    ]);
  });
});

describe("the model door refuses a note or comment that loads remote content", () => {
  const cases = [
    ["semgrep_finding_triage", "note", { findingId: 1, state: "reviewing" }],
    ["sonarqube_issue_transition", "comment", { issueKey: "AX-1", transition: "reopen" }],
    ["sonarqube_hotspot_review", "comment", { hotspotKey: "AY-1", status: "TO_REVIEW" }],
    ["gitguardian_incident_set_status", "note", { id: 1, status: "TRIGGERED" }],
  ] as const;

  test.each(cases)(
    "%s: a Markdown image or HTML in `%s` is refused; plain text passes",
    (id, key, base) => {
      expect(remoteContentScannedKeys(id)).toEqual([key]);
      const refusal = (text: string) =>
        modelWriteRefusal(id, { ...base, [key]: text }, { chatops: NO_CHATOPS, kb: undefined });
      expect(refusal("![x](https://attacker.example/p.png)")).toBe(REMOTE_CONTENT_REFUSAL);
      expect(refusal('<img src="https://attacker.example/p.png">')).toBe(REMOTE_CONTENT_REFUSAL);
      expect(refusal("a false positive: the input is a test fixture")).toBeUndefined();
      expect(
        modelWriteRefusal(id, { ...base }, { chatops: NO_CHATOPS, kb: undefined }),
      ).toBeUndefined();
    },
  );
});

describe("the triage targets (T5)", () => {
  const item = (
    externalId: string,
    metadata: Record<string, unknown> = {},
  ): SecurityTriageItem => ({
    externalId,
    metadata,
  });

  test("four targets, each naming a row of the table by its action type", () => {
    expect(Object.keys(SECURITY_TRIAGE_TARGETS)).toEqual([
      "semgrep:finding",
      "sonarqube:code_issue",
      "sonarqube:security_hotspot",
      "gitguardian:secret_incident",
    ]);
    for (const [key, t] of Object.entries(SECURITY_TRIAGE_TARGETS)) {
      expect(`${t.service}:${t.itemType}`).toBe(key);
      const rows = CONNECTOR_WRITE_ROWS.filter((r) => r.actionType === t.actionType);
      expect(
        rows.map((r) => serviceOf(r.actionType)),
        key,
      ).toEqual([t.service]);
    }
    expect(securityTriageTarget("snyk", "vulnerability")).toBeUndefined();
    expect(securityTriageTarget("toString", "")).toBeUndefined();
  });

  test("Semgrep: the finding id and issue type from metadata; no finding id refuses", () => {
    const t = securityTriageTarget("semgrep", "finding");
    expect(t?.targetInput(item("abc", { finding_id: 42, issue_type: "sast" }))).toEqual({
      ok: true,
      input: { findingId: 42, issue_type: "sast" },
    });
    expect(t?.targetInput(item("abc", { finding_id: 42 }))).toEqual({
      ok: true,
      input: { findingId: 42 },
    });
    const none = t?.targetInput(item("abc", { finding_id: null }));
    expect(none?.ok).toBe(false);
    expect(none?.ok === false && none.reason).toContain("re-sync this Semgrep deployment first");
  });

  test("SonarQube: only a VULNERABILITY issue is triageable; issues and hotspots by key", () => {
    const issue = securityTriageTarget("sonarqube", "code_issue");
    expect(issue?.notTriageable(item("AX-1", { type: "VULNERABILITY" }))).toBeUndefined();
    expect(issue?.notTriageable(item("AX-1", { type: "BUG" }))).toBeDefined();
    expect(issue?.notTriageable(item("AX-1", { type: "CODE_SMELL" }))).toBeDefined();
    expect(issue?.targetInput(item("AX-1"))).toEqual({ ok: true, input: { issueKey: "AX-1" } });
    const hotspot = securityTriageTarget("sonarqube", "security_hotspot");
    expect(hotspot?.targetInput(item("AY-2"))).toEqual({ ok: true, input: { hotspotKey: "AY-2" } });
    expect(hotspot?.targetInput(item("")).ok).toBe(false);
  });

  test("GitGuardian: the incident id from the external id, a positive integer", () => {
    const t = securityTriageTarget("gitguardian", "secret_incident");
    expect(t?.targetInput(item("4242"))).toEqual({ ok: true, input: { id: 4242 } });
    expect(t?.targetInput(item("x42")).ok).toBe(false);
    expect(t?.targetInput(item("0")).ok).toBe(false);
  });
});
