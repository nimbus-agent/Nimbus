// Phase 9.7 C3: the typed previews and before-readers of the five wave-3 flag and alert writes
// (LaunchDarkly toggle and rollout, Flagsmith state set, Jira Operations alert acknowledge and
// close). Each row's template keys are its tool's input-schema keys in `@nimbus-dev/connectors`
// 0.6.0, checked twice (a spelled-out constant AND the installed source). The LaunchDarkly reply
// fixtures are built by the connector's own `projectFlagState`, loaded from the installed source.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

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
  C3_ROWS,
  type C3Row,
  CLEAN,
  DECLARED_KEYS,
  READERS,
  rowOf,
  TEMPLATE_KEYS,
} from "./testing/c3-templates.test-helpers.ts";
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
  return declaredInputKeys(withSchemaArgumentDeclarations(sources, code, call));
}

function declaredReadKeys(toolId: string): string[] {
  const hits = sources.flatMap((s) => {
    const code = codeByFile.get(s.rel) ?? "";
    const call = registrationCallOf(code, toolId);
    return call === undefined ? [] : [{ code, call }];
  });
  if (hits.length !== 1) throw new Error(`${toolId}: registered in ${String(hits.length)} files`);
  const [hit] = hits;
  if (hit === undefined) throw new Error(toolId);
  return declaredInputKeys(withSchemaArgumentDeclarations(sources, hit.code, hit.call));
}

const ACK_SUMMARY =
  "Ask Jira Service Management Operations to acknowledge alert abc-123 (Atlassian accepts the request and runs it asynchronously; Nimbus does not confirm it took effect; it cannot be un-acknowledged through Nimbus)";
const CLOSE_SUMMARY =
  "Ask Jira Service Management Operations to close alert abc-123 (Atlassian accepts the request and runs it asynchronously; Nimbus does not confirm it took effect; it cannot be reopened through Nimbus)";

const GOLDEN: Readonly<Record<C3Row, readonly string[]>> = {
  launchdarkly_flag_toggle: [
    "Service: launchdarkly",
    "Credential: personal",
    "Target:  production: default/new-checkout",
    "In environment production: turn LaunchDarkly flag new-checkout on or off (requested: on = false; project default)",
    "",
    '  Environment: "production"',
    '  projectKey: "default"',
    '  flagKey: "new-checkout"',
    "  Turn it on (true) or off (false): false",
  ],
  launchdarkly_flag_rollout_set: [
    "Service: launchdarkly",
    "Credential: personal",
    "Target:  production: default/new-checkout",
    "In environment production: set the percentage rollout of LaunchDarkly flag new-checkout (project default); every variation's percentage is listed below",
    "",
    '  Environment: "production"',
    '  projectKey: "default"',
    '  flagKey: "new-checkout"',
    '  Rollout (percent per variation id, must total 100): [{"variationId":"v-a","percent":40},{"variationId":"v-b","percent":60}]',
  ],
  flagsmith_feature_state_set: [
    "Service: flagsmith",
    "Credential: personal",
    "Target:  env-key-1: feature 42",
    "In environment env-key-1: enable or disable Flagsmith feature 42 (requested: enabled = true) and set its value when one is given",
    "",
    '  Environment: "env-key-1"',
    "  Feature id (the preview cannot show its name): 42",
    "  enabled: true",
    "  value: (not set: the value is left as it is)",
  ],
  jira_ops_alert_acknowledge: [
    "Service: jira",
    "Credential: personal",
    "Target:  abc-123",
    ACK_SUMMARY,
    "",
    '  Alert id (not a tinyId or alias): "abc-123"',
  ],
  jira_ops_alert_close: [
    "Service: jira",
    "Credential: personal",
    "Target:  abc-123",
    CLOSE_SUMMARY,
    "",
    '  Alert id (not a tinyId or alias): "abc-123"',
  ],
};

function previewOf(
  toolId: C3Row,
  input: Record<string, unknown>,
  before?: ConnectorWritePreview["before"],
): ConnectorWritePreview {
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
  return before === undefined ? p : { ...p, before };
}

const sortedKeys = (keys: Iterable<string>): string[] =>
  [...keys].sort((a, b) => a.localeCompare(b));

describe("C3 typed previews: the five flag and alert rows", () => {
  test("the five rows are mesh, wave 3, templated, offerable and have a reader", () => {
    expect(C3_ROWS).toHaveLength(5);
    for (const id of C3_ROWS) {
      const r = rowOf(id);
      expect(r.transport, id).toBe("mesh");
      expect(r.wave, id).toBe(3);
      expect(r.preview, id).toBeDefined();
      expect(r.registeredAs, id).toBeUndefined();
      expect(r.before, id).toBeDefined();
      expect(isModelOfferableRow(r), id).toBe(true);
    }
  });

  for (const id of C3_ROWS) {
    test(`golden lines: ${id}`, () => {
      const p = previewOf(id, CLEAN[id]);
      expect(renderConnectorWritePreviewLines(p)).toEqual([...GOLDEN[id]]);
      expect(p.otherFields).toEqual([]);
    });
  }

  test("the environment is the first thing after the summary, for both flag providers", () => {
    for (const id of [
      "launchdarkly_flag_toggle",
      "launchdarkly_flag_rollout_set",
      "flagsmith_feature_state_set",
    ] as const) {
      const lines = renderConnectorWritePreviewLines(previewOf(id, CLEAN[id]));
      expect(lines[4], id).toBe("");
      expect(lines[5], id).toMatch(/^ {2}Environment: /);
      expect(lines[3], id).toMatch(/^In environment /);
    }
  });

  test("the alert summaries do not claim the effect: asynchronous, not confirmed", () => {
    for (const id of ["jira_ops_alert_acknowledge", "jira_ops_alert_close"] as const) {
      const text = renderConnectorWritePreviewLines(previewOf(id, CLEAN[id])).join("\n");
      expect(text, id).toContain("asynchronously");
      expect(text, id).toContain("does not confirm");
      expect(text, id).toMatch(/^Ask Jira Service Management Operations to /m);
      // never a completed claim
      expect(text, id).not.toMatch(/\b(acknowledged|closed)\./);
      expect(text, id).not.toMatch(/\b(is|was|has been) (acknowledged|closed)/);
    }
  });

  test("the template keys equal the top-level 0.6.0 schema keys", () => {
    for (const id of C3_ROWS) {
      const t = rowOf(id).preview;
      if (t === undefined) throw new Error(id);
      expect(sortedKeys(previewTemplateKeys(t)), id).toEqual([...TEMPLATE_KEYS[id]]);
    }
  });

  test("the spelled-out keys equal what the installed package source declares (not circular)", () => {
    for (const id of C3_ROWS) {
      const declared = declaredWriteKeys(id);
      expect(declared.length, `${id}: the schema shape was not recognised`).toBeGreaterThan(0);
      expect(declared, id).toEqual([...DECLARED_KEYS[id]]);
    }
  });

  test("the readers are registered tools; args sends only the keys the tool declares; argKeys adds the write keys the select reads", () => {
    for (const id of C3_ROWS) {
      const want = READERS[id];
      const reader = rowOf(id).before;
      if (reader === undefined) throw new Error(id);
      expect(reader.tool, id).toBe(want.tool);
      // (1) the tool's own read schema
      expect(declaredReadKeys(reader.tool), id).toEqual([...want.keys]);
      // (2) what the reader sends
      const sent = reader.args(CLEAN[id]);
      expect(sortedKeys(Object.keys(sent ?? {})), id).toEqual([...want.keys]);
      // (3) what the reader declares: those plus the keys the select / guard read
      expect(sortedKeys(reader.argKeys), id).toEqual(sortedKeys([...want.keys, ...want.extra]));
    }
  });
});

describe("C3 readers' args", () => {
  test("LaunchDarkly: three non-empty strings, else no read", () => {
    const r = rowOf("launchdarkly_flag_toggle").before;
    expect(r?.args(CLEAN.launchdarkly_flag_toggle)).toEqual({
      projectKey: "default",
      flagKey: "new-checkout",
      environmentKey: "production",
    });
    for (const k of ["projectKey", "flagKey", "environmentKey"]) {
      for (const bad of ["", 7, null, undefined, {}]) {
        expect(
          r?.args({ ...CLEAN.launchdarkly_flag_toggle, [k]: bad }),
          `${k}=${String(bad)}`,
        ).toBeUndefined();
      }
    }
  });

  test("Flagsmith: a positive integer featureId (digit strings are fine), else no read", () => {
    const r = rowOf("flagsmith_feature_state_set").before;
    expect(r?.args({ environmentKey: "e", featureId: "42" })).toEqual({
      environmentKey: "e",
      featureId: 42,
    });
    for (const bad of [0, -1, 1.5, "4x", "", null, undefined, {}]) {
      expect(r?.args({ environmentKey: "e", featureId: bad }), String(bad)).toBeUndefined();
    }
    expect(r?.args({ environmentKey: "", featureId: 1 })).toBeUndefined();
  });

  test("Jira alert: a non-empty string alertId, else no read", () => {
    for (const id of ["jira_ops_alert_acknowledge", "jira_ops_alert_close"] as const) {
      const r = rowOf(id).before;
      expect(r?.args({ alertId: "a1" })).toEqual({ alertId: "a1" });
      for (const bad of ["", 3, null, undefined]) {
        expect(r?.args({ alertId: bad }), `${id} ${String(bad)}`).toBeUndefined();
      }
    }
  });
});

describe("C3: the connector's own honesty is still in the installed package", () => {
  const read = (rel: string): string =>
    readFileSync(join(installedConnectorsPackageRoot(), "connectors", rel), "utf8");

  test("Jira alert tools say the action is asynchronous and return accepted, not completion", () => {
    const text = read(join("jira", "src", "tools.ts"));
    for (const id of ["jira_ops_alert_acknowledge", "jira_ops_alert_close"]) {
      const i = text.indexOf(`registerWriteTool(
    "${id}"`);
      expect(i, id).toBeGreaterThan(0);
      const desc = text.slice(i, text.indexOf("alertIdSchema", i));
      expect(desc, id).toContain("asynchronous");
      expect(desc, id).toContain("accepted");
    }
  });

  test("the LaunchDarkly result carries confirmed (false means accepted but not shown)", () => {
    const text = read(join("launchdarkly", "src", "tools.ts"));
    expect(text).toContain("confirmed: confirmed(response)");
    expect(text).toContain("the server accepted the write");
  });

  test("the Flagsmith write says confirmed is false when the reply does not show the new state", () => {
    const text = read(join("flagsmith", "src", "tools.ts"));
    expect(text).toContain("does not show the new state");
    expect(text).toContain("`confirmed`");
  });
});
