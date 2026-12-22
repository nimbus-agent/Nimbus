import { describe, expect, test } from "bun:test";
import { type IncidentIpc, runIncidentWith } from "./incident.ts";
import {
  type DryRunReply,
  formatDryRun,
  formatProposals,
  parseRemediationArgs,
  runRemediation,
  TTY_REFUSAL,
} from "./incident-remediate.ts";
import { ACT, PRP, proposal, REC, reply } from "./testing/incident-remediate.test-helpers.ts";

const TTY = { stdin: true, stdout: true };
const NO_TTY = { stdin: false, stdout: false };

function harness(replies: Record<string, unknown | ((p: unknown) => unknown)>) {
  const out: string[] = [];
  const err: string[] = [];
  const calls: { method: string; params: unknown }[] = [];
  const ipc = {
    call: async (method: string, params?: unknown) => {
      calls.push({ method, params });
      if (method === "session.declareKind") return {};
      const r = replies[method];
      if (r instanceof Error) throw r;
      return typeof r === "function" ? (r as (p: unknown) => unknown)(params) : r;
    },
  } as unknown as IncidentIpc;
  return {
    out,
    err,
    calls,
    ipc,
    sink: { out: (s: string) => out.push(s), err: (s: string) => err.push(s) },
  };
}

describe("running", () => {
  test("remediate with no --pick only lists: one read, nothing is run, no terminal needed", async () => {
    const h = harness({ "incident.proposals": reply() });
    const code = await runIncidentWith(
      h.ipc,
      { verb: "remediate", json: false, id: REC },
      h.sink,
      0,
      NO_TTY,
    );
    expect(code).toBe(0);
    expect(h.calls.map((c) => c.method)).toEqual(["session.declareKind", "incident.proposals"]);
    // The owner listing keeps its reviving behaviour: no `revive` param.
    expect(h.calls[1]?.params).toEqual({ id: REC });
    expect(h.out.join("")).toContain("1. [reversible]");
  });

  test("--json prints the reply as is", async () => {
    const h = harness({ "incident.proposals": reply() });
    await runIncidentWith(h.ipc, { verb: "remediate", json: true, id: REC }, h.sink, 0, NO_TTY);
    expect(JSON.parse(h.out.join("")).recordId).toBe(REC);
  });

  test("--pick without a terminal is refused before any call, exit 2", async () => {
    const h = harness({});
    const code = await runRemediation(
      h.ipc,
      { verb: "remediate", json: false, id: REC, pick: "1" },
      h.sink,
      NO_TTY,
    );
    expect(code).toBe(2);
    expect(h.calls).toEqual([]);
    expect(h.err.join("")).toContain(TTY_REFUSAL);
    const half = await runRemediation(h.ipc, { verb: "undo", actionId: ACT }, h.sink, {
      stdin: true,
      stdout: false,
    });
    expect(half).toBe(2);
    expect(h.calls).toEqual([]);
  });

  test("--pick N runs the Nth OPEN proposal by its id, prints the action and the undo hint", async () => {
    const h = harness({
      "incident.proposals": reply({
        proposals: [proposal({ status: "denied", id: "prp_3333333333333333" }), proposal()],
      }),
      "incident.remediate": {
        proposalId: PRP,
        actionId: ACT,
        status: "executed",
        nonHuman: false,
        undoable: true,
      },
    });
    const code = await runIncidentWith(
      h.ipc,
      { verb: "remediate", json: false, id: REC, pick: "1" },
      h.sink,
      0,
      TTY,
    );
    expect(code).toBe(0);
    expect(h.calls.at(-1)).toEqual({
      method: "incident.remediate",
      params: { id: REC, proposalId: PRP },
    });
    expect(h.out.join("")).toContain(`Done. Action ${ACT}. Undo with: nimbus incident undo ${ACT}`);
    expect(h.out.join("")).toContain("Running [reversible] rollback_deploy");
  });

  test("--pick prp_... picks by id; an unknown pick calls nothing and exits 1", async () => {
    const ok = harness({
      "incident.proposals": reply(),
      "incident.remediate": {
        proposalId: PRP,
        actionId: ACT,
        status: "executed",
        nonHuman: false,
        undoable: false,
      },
    });
    expect(
      await runRemediation(
        ok.ipc,
        { verb: "remediate", json: false, id: REC, pick: PRP },
        ok.sink,
        TTY,
      ),
    ).toBe(0);
    expect(ok.out.join("")).toContain(`Done. Action ${ACT}.`);
    expect(ok.out.join("")).not.toContain("Undo with");
    for (const pick of ["2", "prp_ffffffffffffffff"]) {
      const h = harness({ "incident.proposals": reply() });
      expect(
        await runRemediation(h.ipc, { verb: "remediate", json: false, id: REC, pick }, h.sink, TTY),
      ).toBe(1);
      expect(h.calls.map((c) => c.method)).toEqual(["incident.proposals"]);
      expect(h.err.join("")).toContain("No such proposal is open");
    }
  });

  test("a decline, a failure and a non-human approval exit 1 with their reason", async () => {
    for (const [status, reason, nonHuman, expected] of [
      ["denied", "the owner declined", false, "Not run: the owner declined"],
      ["failed", "boom", false, "Failed: boom"],
      ["denied", "x", true, "the approval did not come from a person"],
      ["failed", undefined, false, "Failed: no reason given"],
    ] as const) {
      const h = harness({
        "incident.proposals": reply(),
        "incident.remediate": {
          proposalId: PRP,
          actionId: ACT,
          status,
          reason,
          nonHuman,
          undoable: false,
        },
      });
      expect(
        await runRemediation(
          h.ipc,
          { verb: "remediate", json: false, id: REC, pick: "1" },
          h.sink,
          TTY,
        ),
      ).toBe(1);
      expect(h.err.join("")).toContain(expected);
    }
  });

  test("undo: done, declined, failed, non-human", async () => {
    const done = harness({ "incident.undo": { actionId: ACT, status: "undone", nonHuman: false } });
    expect(await runRemediation(done.ipc, { verb: "undo", actionId: ACT }, done.sink, TTY)).toBe(0);
    expect(done.out.join("")).toContain(`Undone. Action ${ACT} was reversed.`);
    expect(done.calls[0]).toEqual({ method: "incident.undo", params: { actionId: ACT } });
    for (const [status, reason, nonHuman, expected] of [
      ["denied", "no", false, "Not undone: no"],
      ["failed", "down", false, "Undo failed: down"],
      ["denied", "x", true, "the approval did not come from a person"],
      ["failed", undefined, false, "no reason given"],
    ] as const) {
      const h = harness({ "incident.undo": { actionId: ACT, status, reason, nonHuman } });
      expect(await runRemediation(h.ipc, { verb: "undo", actionId: ACT }, h.sink, TTY)).toBe(1);
      expect(h.err.join("")).toContain(expected);
    }
  });

  test("advisory: status reads, on and off set; --json prints the reply", async () => {
    const h = harness({
      "incident.advisory": { advisory: true },
      "incident.advisorySet": (p: unknown) => ({ advisory: (p as { on: boolean }).on }),
    });
    expect(
      await runRemediation(
        h.ipc,
        { verb: "advisory", json: false, action: "status" },
        h.sink,
        NO_TTY,
      ),
    ).toBe(0);
    expect(h.out.join("")).toContain("Advisory mode is ON");
    await runRemediation(h.ipc, { verb: "advisory", json: false, action: "off" }, h.sink, NO_TTY);
    expect(h.calls.at(-1)).toEqual({ method: "incident.advisorySet", params: { on: false } });
    expect(h.out.join("")).toContain("Advisory mode is off.");
    await runRemediation(h.ipc, { verb: "advisory", json: true, action: "on" }, h.sink, NO_TTY);
    expect(h.calls.at(-1)).toEqual({ method: "incident.advisorySet", params: { on: true } });
    expect(h.out.at(-1)).toBe('{"advisory":true}\n');
  });

  test("a gateway refusal is printed (stripped) and exits 1, as a JSON error with --json", async () => {
    const h = harness({
      "incident.remediate": new Error("ERR_ADVISORY_MODE: advisory mode is on\u001b[0m"),
      "incident.proposals": reply(),
    });
    expect(
      await runIncidentWith(
        h.ipc,
        { verb: "remediate", json: false, id: REC, pick: "1" },
        h.sink,
        0,
        TTY,
      ),
    ).toBe(1);
    expect(h.err.join("")).toContain("ERR_ADVISORY_MODE: advisory mode is on");
    expect(h.err.join("")).not.toContain("\u001b");
    const j = harness({ "incident.proposals": new Error("ERR_INCIDENT_NOT_FOUND: no") });
    expect(
      await runIncidentWith(j.ipc, { verb: "remediate", json: true, id: REC }, j.sink, 0, TTY),
    ).toBe(1);
    expect(JSON.parse(j.out.join(""))).toEqual({ error: "ERR_INCIDENT_NOT_FOUND: no" });
    const u = harness({ "incident.undo": new Error("ERR_UNDO_REFUSED: x") });
    expect(await runIncidentWith(u.ipc, { verb: "undo", actionId: ACT }, u.sink, 0, TTY)).toBe(1);
    expect(u.err.join("")).toContain("ERR_UNDO_REFUSED: x");
  });
});

describe("--dry-run (Phase 17)", () => {
  const DRY: DryRunReply = {
    proposalId: PRP,
    toolId: "argocd_app_rollback",
    before: { status: "ok", fields: [{ label: "Sync", value: "Synced[31m" }], notShown: 2 },
    prediction: {
      verdict: "would_change",
      text: "the application moves from history 7 back to the revision of history 6",
    },
    label: "Predicted from a live read; the provider was not asked to simulate the change.",
  };

  test("parses only with --pick; may print JSON; repeated or pick-less is a usage error", () => {
    expect(parseRemediationArgs("remediate", [REC, "--pick", "1", "--dry-run"])).toEqual({
      verb: "remediate",
      json: false,
      id: REC,
      pick: "1",
      dryRun: true,
    });
    expect(
      parseRemediationArgs("remediate", ["--dry-run", REC, "--pick", PRP, "--json"]),
    ).toMatchObject({
      json: true,
      dryRun: true,
    });
    expect(parseRemediationArgs("remediate", [REC, "--dry-run"])).toBeUndefined();
    expect(
      parseRemediationArgs("remediate", [REC, "--pick", "1", "--dry-run", "--dry-run"]),
    ).toBeUndefined();
    expect(
      parseRemediationArgs("remediate", [REC, "--pick", "1", "--dry-run", "--yes"]),
    ).toBeUndefined();
  });

  test("runs without a terminal: lists, then calls incident.dryRun once, never incident.remediate", async () => {
    const h = harness({ "incident.proposals": reply(), "incident.dryRun": DRY });
    const code = await runRemediation(
      h.ipc,
      { verb: "remediate", json: false, id: REC, pick: "1", dryRun: true },
      h.sink,
      NO_TTY,
    );
    expect(code).toBe(0);
    expect(h.calls.map((c) => c.method)).toEqual(["incident.proposals", "incident.dryRun"]);
    // The dry run's listing revives nothing: no denied or expired proposal is reopened, no TTL renewed.
    expect(h.calls[0]?.params).toEqual({ id: REC, revive: false });
    expect(h.calls[1]?.params).toEqual({ id: REC, proposalId: PRP });
    const text = h.out.join("");
    expect(text).toContain(
      "Predicted outcome: would change - the application moves from history 7",
    );
    expect(text).toContain("Sync: Synced[31m");
    expect(text).not.toContain("");
    expect(text).toContain("(2 more not shown)");
    expect(text).toContain("Nothing was run.");
  });

  test("--json prints the reply; a missing pick exits 1 without a dry run", async () => {
    const h = harness({ "incident.proposals": reply(), "incident.dryRun": DRY });
    await runRemediation(
      h.ipc,
      { verb: "remediate", json: true, id: REC, pick: PRP, dryRun: true },
      h.sink,
      NO_TTY,
    );
    expect(JSON.parse(h.out.join("")).prediction.verdict).toBe("would_change");
    const miss = harness({ "incident.proposals": reply({ proposals: [] }) });
    const code = await runRemediation(
      miss.ipc,
      { verb: "remediate", json: false, id: REC, pick: "1", dryRun: true },
      miss.sink,
      NO_TTY,
    );
    expect(code).toBe(1);
    expect(miss.calls.map((c) => c.method)).toEqual(["incident.proposals"]);
    for (const before of [
      { status: "refused", reason: "policy requires approval" },
      { status: "unavailable", reason: "failed" },
    ] as const) {
      const h2 = harness({ "incident.proposals": reply(), "incident.dryRun": { ...DRY, before } });
      const failed = await runRemediation(
        h2.ipc,
        { verb: "remediate", json: false, id: REC, pick: "1", dryRun: true },
        h2.sink,
        NO_TTY,
      );
      expect(failed, before.status).toBe(1);
    }
  });

  test("formats an unread, a refused and a reader-less dry run, and the listing names what --dry-run does", () => {
    const p = proposal();
    expect(formatDryRun(p, { ...DRY, before: { status: "no_reader" } })).toContain(
      "this action has no reader, so nothing was read",
    );
    expect(
      formatDryRun(p, {
        ...DRY,
        before: { status: "unavailable", reason: "failed" },
        prediction: { verdict: "none", text: "the current state could not be read" },
      }),
    ).toContain("Current state: unavailable (failed)");
    expect(formatDryRun(p, { ...DRY, before: { status: "refused", reason: "no" } })).toContain(
      "Current state: refused (no)",
    );
    for (const [kind, want] of [
      ["predicted", "(here: the outcome is predicted)"],
      ["current_state", "(here: the current state only, no prediction)"],
      ["none", "(here: nothing can be read)"],
    ] as const) {
      expect(formatProposals(reply({ proposals: [proposal({ dryRun: kind })] }))).toContain(want);
    }
  });
});
