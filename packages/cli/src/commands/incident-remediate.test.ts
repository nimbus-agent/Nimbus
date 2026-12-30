import { describe, expect, test } from "bun:test";
import { INCIDENT_USAGE, parseIncidentArgs } from "./incident-format.ts";
import { formatProposals, parseRemediationArgs } from "./incident-remediate.ts";
import { ACT, PRP, proposal, REC, reply } from "./testing/incident-remediate.test-helpers.ts";

describe("parsing", () => {
  test("remediate: an id, optional --pick (number or proposal id) and --json, in any order", () => {
    expect(parseRemediationArgs("remediate", [REC])).toEqual({
      verb: "remediate",
      json: false,
      id: REC,
    });
    expect(parseRemediationArgs("remediate", [REC, "--json"])).toEqual({
      verb: "remediate",
      json: true,
      id: REC,
    });
    expect(parseRemediationArgs("remediate", ["--pick", "2", REC])).toEqual({
      verb: "remediate",
      json: false,
      id: REC,
      pick: "2",
    });
    expect(parseRemediationArgs("remediate", [REC, "--pick", PRP])).toMatchObject({ pick: PRP });
  });

  test("remediate: a missing id, a bad or repeated pick, a run with --json, a second id and unknown flags are usage errors", () => {
    for (const bad of [
      [],
      ["--pick", "1"],
      [REC, "--pick"],
      [REC, "--pick", "x"],
      [REC, "--pick", "1000"],
      [REC, "--pick", "prp_short"],
      [REC, "--pick", "1", "--pick", "2"],
      [REC, "--pick", "1", "--json"],
      [REC, "--json", "--json"],
      [REC, "other"],
      [REC, "--force"],
    ]) {
      expect(parseRemediationArgs("remediate", bad)).toBeUndefined();
    }
  });

  test("--yes, -y and every --script-consent-source spelling are usage errors on every verb", () => {
    for (const flag of ["--yes", "-y", "--script-consent-source", "--script-consent-source=ci"]) {
      expect(parseRemediationArgs("remediate", [REC, "--pick", "1", flag])).toBeUndefined();
      expect(parseRemediationArgs("undo", [ACT, flag])).toBeUndefined();
      expect(parseRemediationArgs("advisory", ["on", flag])).toBeUndefined();
    }
  });

  test("undo takes no id or one act_ id; advisory takes on, off or status", () => {
    expect(parseRemediationArgs("undo", [ACT])).toEqual({ verb: "undo", actionId: ACT });
    for (const bad of [["act_x"], [REC], [ACT, "x"], ["--act"]]) {
      expect(parseRemediationArgs("undo", bad)).toBeUndefined();
    }
    expect(parseRemediationArgs("advisory", ["on"])).toEqual({
      verb: "advisory",
      json: false,
      action: "on",
    });
    expect(parseRemediationArgs("advisory", ["status", "--json"])).toEqual({
      verb: "advisory",
      json: true,
      action: "status",
    });
    for (const bad of [[], ["maybe"], ["on", "off"], ["on", "--json", "--json"]]) {
      expect(parseRemediationArgs("advisory", bad)).toBeUndefined();
    }
    expect(parseRemediationArgs("list", [])).toBeUndefined();
    expect(parseRemediationArgs(undefined, [])).toBeUndefined();
  });

  test("parseIncidentArgs reaches them, and the usage text names them", () => {
    expect(parseIncidentArgs(["remediate", REC])).toMatchObject({ verb: "remediate" });
    expect(parseIncidentArgs(["undo", ACT])).toMatchObject({ verb: "undo" });
    expect(parseIncidentArgs(["advisory", "off"])).toMatchObject({ verb: "advisory" });
    expect(INCIDENT_USAGE).toContain("nimbus incident remediate");
    expect(INCIDENT_USAGE).toContain("nimbus incident undo");
    expect(INCIDENT_USAGE).toContain("nimbus incident advisory");
  });
});

describe("formatProposals", () => {
  test("the reversibility label is first on each entry; the reasons, evidence, blast radius and dry run follow", () => {
    const text = formatProposals(reply());
    expect(text).toContain(`Incident ${REC} (record version 3). Advisory mode: off.`);
    expect(text).toContain(
      `1. [reversible] rollback_deploy - argocd_app_rollback name=pay-app id=6  (${PRP})`,
    );
    expect(text).toContain(
      "\n   - Nimbus ran a rollback of this application here before\n   - The last deployment of its service before the alert, 5 min before it\n   - Timing only, not a proven cause.\n   evidence:",
    );
    expect(text).toContain(
      "evidence: deploy_before_open:argocd_history (deployment:d1, argocd:pay-app)",
    );
    expect(text).toContain(
      "blast radius: service payments, environment prod; checkout, web depend on it",
    );
    expect(text).toContain(
      "dry run: no dry run available; the preview shows the target's current state",
    );
    expect(text).toContain("Not available here:");
    expect(text).toContain("  - flag_revert: no flag history");
    expect(text).toContain(`nimbus incident remediate ${REC} --pick <n>`);
  });

  test("a gateway of an earlier version still sends its number: it is not printed", () => {
    const confidence = { terms: [{ name: "recency", weight: 75, met: true }], total: 75 };
    const { ranBefore: _r, reasons: _w, ...evidence } = proposal().evidence ?? {};
    const older = { ...proposal(), confidence: 75, evidence: { ...evidence, confidence } };
    const text = formatProposals(reply({ proposals: [older] }));
    expect(text).toContain("   evidence: deploy_before_open:argocd_history");
    expect(text).not.toMatch(/confidence|75|recency|scored/i);
  });

  test("an irreversible proposal says so, with its reason, before anything else on its line", () => {
    const text = formatProposals(
      reply({
        proposals: [
          proposal({
            kind: "close",
            toolId: "pd_incident_resolve",
            input: { incidentId: "PD1" },
            reversibility: "irreversible",
            irreversibleReason: "a PagerDuty incident cannot be reopened through Nimbus",
            evidence: { rule: "trigger_open", items: [] },
          }),
        ],
      }),
    );
    expect(text).toContain(
      "1. [IRREVERSIBLE: a PagerDuty incident cannot be reopened through Nimbus] close - pd_incident_resolve incidentId=PD1",
    );
  });

  test("unknown reversibility, no proposals, advisory on, past proposals with their action ids and undo state", () => {
    expect(
      formatProposals(
        reply({
          proposals: [proposal({ reversibility: "unknown", irreversibleReason: null })],
          unavailable: [],
        }),
      ),
    ).toContain("[reversibility unknown]");
    const none = formatProposals(reply({ proposals: [], advisory: true, unavailable: [] }));
    expect(none).toContain("Advisory mode: ON - nothing can be run");
    expect(none).toContain("No remediation is proposed for this record right now.");
    expect(none).not.toContain("Run one with");
    const past = formatProposals(
      reply({
        advisory: true,
        proposals: [
          proposal({ status: "executed", actionId: ACT, undoable: true }),
          proposal({
            id: "prp_1111111111111111",
            status: "executed",
            actionId: "act_1111111111111111",
            undoStatus: "undone",
          }),
          proposal({ id: "prp_2222222222222222", status: "denied" }),
        ],
      }),
    );
    expect(past).toContain(`[executed], action ${ACT}, undo it with: nimbus incident undo ${ACT}`);
    expect(past).toContain("[executed], action act_1111111111111111, undone");
    expect(past).toContain("[denied]");
  });

  test("provider text and control characters never reach the terminal raw", () => {
    const evil = `x\u001b[31m\nINJECT\u202e${"\u0007"}`;
    const text = formatProposals(
      reply({
        recordId: `inc_${evil}`,
        proposals: [
          proposal({
            kind: evil,
            input: { [evil]: evil, n: 5, o: { a: evil } },
            evidence: {
              rule: evil,
              items: [evil],
              blast: {
                service: evil,
                environment: evil,
                dependents: [evil],
                dependentsTruncated: true,
              },
              reasons: [evil],
              dryRun: evil,
            },
          }),
        ],
        unavailable: [{ kind: evil, code: "x", reason: evil }],
      }),
    );
    expect(text).not.toContain("\u001b");
    expect(text).not.toContain("\u202e");
    expect(text).not.toContain("\u0007");
    expect(text.split("\n").some((l) => l.trim() === "INJECT")).toBe(false);
    expect(text).toContain("and more depend on it");
  });

  test("a proposal with no evidence and an odd input prints without throwing", () => {
    const text = formatProposals(
      reply({ proposals: [proposal({ evidence: null, input: "scalar" })] }),
    );
    expect(text).toContain("1. [reversible]");
    const bare = formatProposals(
      reply({ proposals: [proposal({ evidence: { items: undefined } as never })] }),
    );
    expect(bare).toContain("1. [reversible]");
    const b2 = formatProposals(
      reply({
        proposals: [
          proposal({
            evidence: {
              rule: "r",
              blast: {
                service: null,
                environment: null,
                dependents: [],
                dependentsTruncated: false,
              },
            },
          }),
        ],
      }),
    );
    expect(b2).toContain("service unbound, environment unknown; no dependent service declared");
  });
});
