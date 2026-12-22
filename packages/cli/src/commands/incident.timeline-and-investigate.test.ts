import { describe, expect, test } from "bun:test";
import { runIncidentWith } from "./incident.ts";
import { INCIDENT_USAGE, parseIncidentArgs } from "./incident-format.ts";
import { harness, summary, T } from "./testing/incident.test-helpers.ts";

describe("incident timeline and the cascade (IC4)", () => {
  test("timeline parses its id, --version and --json, and refuses anything else", () => {
    expect(parseIncidentArgs(["timeline", "inc_x"])).toEqual({
      verb: "timeline",
      json: false,
      id: "inc_x",
    });
    expect(parseIncidentArgs(["timeline", "inc_x", "--version", "3", "--json"])).toEqual({
      verb: "timeline",
      json: true,
      id: "inc_x",
      version: 3,
    });
    for (const bad of [
      ["timeline"],
      ["timeline", "a", "b"],
      ["timeline", "a", "--version"],
      ["timeline", "a", "--version", "0"],
      ["timeline", "a", "--version", "x"],
      ["timeline", "a", "--version", "1", "--version", "2"],
      ["timeline", "a", "--json", "--json"],
      ["timeline", "a", "--bogus"],
    ]) {
      expect(parseIncidentArgs(bad), bad.join(" ")).toBeUndefined();
    }
    expect(INCIDENT_USAGE).toContain("incident timeline <id>");
    expect(INCIDENT_USAGE).toContain("--cascade");
  });

  test("list --cascade parses once and sends cascade: true", () => {
    expect(parseIncidentArgs(["list", "--cascade"])).toMatchObject({ verb: "list", cascade: true });
    expect(parseIncidentArgs(["list", "--cascade", "--cascade"])).toBeUndefined();
  });

  test("timeline prints every line with a clock label, strips control characters, and declares cli first", async () => {
    const h = harness({
      "incident.timeline": {
        recordId: "inc_0123456789abcdef",
        version: 1,
        currentVersion: 2,
        events: [
          { atMs: T, atBasis: "source", kind: "opened", text: "Opened: bad\u001b[31m title" },
        ],
        notes: ["note\u001b[0m one"],
      },
    });
    const code = await runIncidentWith(
      h.ipc,
      { verb: "timeline", json: false, id: "inc_x", version: 1 },
      h.sink,
    );
    expect(code).toBe(0);
    expect(h.calls.map((c) => c.method)).toEqual(["session.declareKind", "incident.timeline"]);
    expect(h.calls[1]?.params).toEqual({ id: "inc_x", version: 1 });
    const text = h.out.join("");
    expect(text).toContain("version 1 of 2 (an older version: what was known then)");
    expect(text).toContain("2026-11-12 08:30:00 UTC (source) opened: Opened: bad[31m title");
    expect(text).not.toContain("\u001b");
    expect(text).toContain("Note: note[0m one");
    const j = harness({
      "incident.timeline": { recordId: "r", version: 1, currentVersion: 1, events: [], notes: [] },
    });
    expect(await runIncidentWith(j.ipc, { verb: "timeline", json: true, id: "r" }, j.sink)).toBe(0);
    expect(JSON.parse(j.out.join(""))).toMatchObject({ recordId: "r" });
  });

  test("a timeline of an unknown id exits 1 with the gateway's message", async () => {
    const h = harness({
      "incident.timeline": new Error("ERR_INCIDENT_NOT_FOUND: no record is stored for that id"),
    });
    expect(await runIncidentWith(h.ipc, { verb: "timeline", json: false, id: "x" }, h.sink)).toBe(
      1,
    );
    expect(h.err.join("")).toContain("ERR_INCIDENT_NOT_FOUND");
  });

  test("list --cascade prints the groups after the list; an unreadable ranking says so", async () => {
    const h = harness({
      "incident.list": {
        status: "ok",
        records: [summary()],
        sources: [],
        groups: [
          {
            relationLabel: "ranked by declared depends_on, then shared deployment, then open time",
            reachCapped: false,
            members: [
              { recordId: "inc_a", role: "root", title: "db\u001b[31m down", service: "db" },
              { recordId: "inc_b", role: "downstream", title: "api slow", service: null },
            ],
          },
        ],
      },
    });
    expect(
      await runIncidentWith(
        h.ipc,
        { verb: "list", json: false, open: false, cascade: true },
        h.sink,
      ),
    ).toBe(0);
    expect(h.calls[1]?.params).toEqual({ cascade: true });
    const text = h.out.join("");
    expect(text).toContain("Cascade 1: ranked by declared depends_on");
    expect(text).toContain("root candidate  inc_a  db  db[31m down");
    expect(text).toContain("downstream      inc_b  (unbound)  api slow");
    expect(text).not.toContain("\u001b");
    const bad = harness({
      "incident.list": { status: "ok", records: [summary()], sources: [], groups: null },
    });
    await runIncidentWith(
      bad.ipc,
      { verb: "list", json: false, open: false, cascade: true },
      bad.sink,
    );
    expect(bad.out.join("")).toContain("could not be ranked");
    const none = harness({
      "incident.list": { status: "ok", records: [summary()], sources: [], groups: [] },
    });
    await runIncidentWith(
      none.ipc,
      { verb: "list", json: false, open: false, cascade: true },
      none.sink,
    );
    expect(none.out.join("")).toContain("No cascade");
  });

  test("show prints the live cascade block after the stored Markdown, cleaned", async () => {
    const h = harness({
      "incident.get": {
        record: {
          summary: summary(),
          markdown: "# Incident Payments",
          versions: [],
          cascade: {
            status: "ok",
            markdown: "## Cascade\n\n- This record is the ranked root candidate\u001b[31m of 2",
          },
        },
      },
    });
    expect(
      await runIncidentWith(h.ipc, { verb: "show", json: false, id: "inc_x" }, h.sink, T),
    ).toBe(0);
    const text = h.out.join("");
    expect(text.indexOf("# Incident Payments")).toBeLessThan(text.indexOf("## Cascade"));
    expect(text).not.toContain("\u001b");
    const un = harness({
      "incident.get": {
        record: {
          summary: summary(),
          markdown: "# I",
          versions: [],
          cascade: { status: "unavailable" },
        },
      },
    });
    await runIncidentWith(un.ipc, { verb: "show", json: false, id: "inc_x" }, un.sink, T);
    expect(un.out.join("")).toContain("could not be ranked");
  });
});

describe("incident investigate (IC9a)", () => {
  const BIDI = String.fromCharCode(0x202e);
  const ESC = String.fromCharCode(0x1b);

  test("parses an id and --json, and refuses anything else", () => {
    expect(parseIncidentArgs(["investigate", "inc_x"])).toEqual({
      verb: "investigate",
      json: false,
      id: "inc_x",
    });
    expect(parseIncidentArgs(["investigate", "--json", "inc_x"])).toEqual({
      verb: "investigate",
      json: true,
      id: "inc_x",
    });
    for (const bad of [
      ["investigate"],
      ["investigate", "a", "b"],
      ["investigate", "a", "--json", "--json"],
      ["investigate", "--bogus"],
      ["investigate", "a", "--version", "2"],
    ]) {
      expect(parseIncidentArgs(bad)).toBeUndefined();
    }
    expect(INCIDENT_USAGE).toContain("incident investigate <id>");
  });

  test("declares cli first, calls incident.investigate, and prints the markdown stripped of controls and direction overrides", async () => {
    const h = harness({
      "incident.investigate": {
        investigation: {},
        markdown: `# Investigation: bad${ESC}[31m title${BIDI}\n\n## Gaps\n\n- a gap\n`,
      },
    });
    const code = await runIncidentWith(
      h.ipc,
      { verb: "investigate", json: false, id: "inc_x" },
      h.sink,
    );
    expect(code).toBe(0);
    expect(h.calls.map((c) => c.method)).toEqual(["session.declareKind", "incident.investigate"]);
    expect(h.calls[1]?.params).toEqual({ id: "inc_x" });
    const text = h.out.join("");
    expect(text).toContain("# Investigation: bad[31m title");
    expect(text).toContain("## Gaps");
    expect(text).not.toContain(ESC);
    expect(text).not.toContain(BIDI);
    expect(text.endsWith("\n")).toBe(true);
  });

  test("--json prints the reply verbatim; a gateway error exits 1", async () => {
    const j = harness({
      "incident.investigate": { investigation: { recordId: "r" }, markdown: "m" },
    });
    expect(await runIncidentWith(j.ipc, { verb: "investigate", json: true, id: "r" }, j.sink)).toBe(
      0,
    );
    expect(JSON.parse(j.out.join(""))).toMatchObject({ investigation: { recordId: "r" } });
    const e = harness({
      "incident.investigate": new Error("ERR_INCIDENT_NOT_FOUND: nothing indexed has that id"),
    });
    expect(
      await runIncidentWith(e.ipc, { verb: "investigate", json: false, id: "x" }, e.sink),
    ).toBe(1);
    expect(e.err.join("")).toContain("ERR_INCIDENT_NOT_FOUND");
  });
});
