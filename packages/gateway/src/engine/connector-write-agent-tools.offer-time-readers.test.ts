import { describe, expect, test } from "bun:test";
import {
  SYNTH_PREPARE_IDS,
  SYNTH_PREPARE_TOOL,
  synthBound,
} from "../connectors/connector-writes/bound-fixtures.test-helpers.ts";
import { CONNECTOR_WRITE_ROWS } from "../connectors/connector-writes/index.ts";
import {
  type ConnectorWriteRow,
  row,
  withBefore,
  withBound,
  withConfirm,
  withPreview,
} from "../connectors/connector-writes/types.ts";
import { WAVE4_BEFORE_REFUSAL } from "./before-state.ts";
import {
  buildConnectorWriteAgentTools,
  DECLINED_RESULT_TEXT,
} from "./connector-write-agent-tools.ts";
import {
  argocdListing,
  call,
  entry,
  type FakeExecutor,
  keys,
  NONE,
  SYNC,
  SYNC_KEY,
  SYNC_NAME,
  SYNC_TEMPLATE,
  schema,
  setupConnectorWriteAgentToolsTests,
  wrapSpy,
} from "./testing/connector-write-agent-tools.test-helpers.ts";
import type { ActionResult, PlannedAction } from "./types.ts";

const fixture = setupConnectorWriteAgentToolsTests();
const { fakeSource } = fixture;

// ---------- the before-state reader at offer time (spec § 5.4) ----------

describe("a row's before reader at offer time", () => {
  const READ_KEY = "argocd_argocd_app_get";
  const reader = {
    tool: "argocd_app_get",
    argKeys: ["name"],
    args: (input: Readonly<Record<string, unknown>>) => ({ name: input["name"] }),
    select: () => [],
  };
  // A wave 4 row is offered only with a confirm target as well (Phase 9.7 D0a).
  const withReader = (wave: 2 | 3 | 4): ConnectorWriteRow =>
    withConfirm(
      withBefore(
        withPreview(row("argocd_app_sync", "argocd.app.sync", "write", wave), SYNC_TEMPLATE),
        reader,
      ),
      { template: "{name}" },
    );
  type OptsExecutor = FakeExecutor & { opts: unknown[] };
  function optsExecutor(): OptsExecutor {
    const ex: OptsExecutor = {
      actions: [],
      opts: [],
      execute: async (action: PlannedAction, ...rest: unknown[]) => {
        ex.actions.push(action);
        ex.opts.push(rest);
        return { status: "ok", result: "done" };
      },
    };
    return ex;
  }

  test("wave 4 with its read tool listed is offered, and execute gets no option", async () => {
    const src = fakeSource([withReader(4)], {
      argocd: argocdListing({ [READ_KEY]: entry("Get an app") }),
    });
    const ex = optsExecutor();
    const tools = await buildConnectorWriteAgentTools(src, () => ex, wrapSpy().wrap, NONE);
    expect(keys(tools)).toEqual([SYNC_NAME]);
    await call(tools, SYNC_NAME, { name: "web" });
    expect(ex.opts).toEqual([[]]);
  });

  test("wave 4 whose read tool is missing from the listing is NOT offered (one warning)", async () => {
    const src = fakeSource([withReader(4)], { argocd: argocdListing() });
    const tools = await buildConnectorWriteAgentTools(src, () => undefined, wrapSpy().wrap, NONE);
    expect(keys(tools)).toEqual([]);
    expect(src.warnings.map((w) => w.msg)).toEqual([
      "connector write before-state reader is not in its server's listing; not offered",
    ]);
  });

  test("wave 2 whose read tool is missing is offered, and the executor is told (before: failed)", async () => {
    const src = fakeSource([withReader(2)], { argocd: argocdListing() });
    const ex = optsExecutor();
    const tools = await buildConnectorWriteAgentTools(src, () => ex, wrapSpy().wrap, NONE);
    expect(keys(tools)).toEqual([SYNC_NAME]);
    await call(tools, SYNC_NAME, { name: "web" });
    expect(ex.opts).toEqual([[{ beforeReaderUnlisted: true }]]);
    expect(ex.actions[0]?.origin).toBe("model");
  });

  test("a listed key that is not a plain object counts as missing", async () => {
    const src = fakeSource([withReader(4)], { argocd: argocdListing({ [READ_KEY]: "nope" }) });
    const tools = await buildConnectorWriteAgentTools(src, () => undefined, wrapSpy().wrap, NONE);
    expect(keys(tools)).toEqual([]);
  });
});

// ---------- B2a: a second read at offer time, and a guard's refusal ----------

describe("a two-read reader at offer time, and a guard refusal at call time (B2a)", () => {
  const { guard: _guard, ...NO_GUARD_READER } = {
    tool: "argocd_app_get",
    argKeys: ["name"],
    args: (input: Readonly<Record<string, unknown>>) => ({ name: input["name"] }),
    also: {
      tool: "argocd_app_history_list",
      argKeys: ["name"],
      args: (input: Readonly<Record<string, unknown>>) => ({ name: input["name"] }),
    },
    guard: { reason: "x", appliesTo: () => true, allows: () => true },
    select: () => [],
  };
  const READ_KEY = "argocd_argocd_app_get";
  const ALSO_KEY = "argocd_argocd_app_history_list";
  const GUARD_REASON = "the model cannot sync this app; ask the owner";
  const twoReads = {
    tool: "argocd_app_get",
    argKeys: ["name"],
    args: (input: Readonly<Record<string, unknown>>) => ({ name: input["name"] }),
    also: {
      tool: "argocd_app_history_list",
      argKeys: ["name"],
      args: (input: Readonly<Record<string, unknown>>) => ({ name: input["name"] }),
    },
    guard: { reason: GUARD_REASON, appliesTo: () => true, allows: () => true },
    select: () => [],
  };
  const twoReadRow = (wave: 2 | 3 | 4): ConnectorWriteRow =>
    withConfirm(
      withBefore(
        withPreview(row("argocd_app_sync", "argocd.app.sync", "write", wave), SYNC_TEMPLATE),
        twoReads,
      ),
      { template: "{name}" },
    );
  type OptsExecutor = FakeExecutor & { opts: unknown[] };
  function optsExecutor(result: ActionResult = { status: "ok", result: "done" }): OptsExecutor {
    const ex: OptsExecutor = {
      actions: [],
      opts: [],
      execute: async (action: PlannedAction, ...rest: unknown[]) => {
        ex.actions.push(action);
        ex.opts.push(rest);
        return result;
      },
    };
    return ex;
  }

  test("both read tools listed: offered, and execute gets no option", async () => {
    const src = fakeSource([twoReadRow(4)], {
      argocd: argocdListing({ [READ_KEY]: entry("Get"), [ALSO_KEY]: entry("History") }),
    });
    const ex = optsExecutor();
    const tools = await buildConnectorWriteAgentTools(src, () => ex, wrapSpy().wrap, NONE);
    expect(keys(tools)).toEqual([SYNC_NAME]);
    await call(tools, SYNC_NAME, { name: "web" });
    expect(ex.opts).toEqual([[]]);
  });

  test("also.tool missing from the listing at wave 2: offered with beforeReaderUnlisted", async () => {
    const src = fakeSource([twoReadRow(2)], {
      argocd: argocdListing({ [READ_KEY]: entry("Get") }),
    });
    const ex = optsExecutor();
    const tools = await buildConnectorWriteAgentTools(src, () => ex, wrapSpy().wrap, NONE);
    expect(keys(tools)).toEqual([SYNC_NAME]);
    await call(tools, SYNC_NAME, { name: "web" });
    expect(ex.opts).toEqual([[{ beforeReaderUnlisted: true }]]);
  });

  test("also.tool missing (or not a plain object) at wave 4: not offered", async () => {
    for (const also of [{}, { [ALSO_KEY]: "nope" }]) {
      const src = fakeSource([twoReadRow(4)], {
        argocd: argocdListing({ [READ_KEY]: entry("Get"), ...also }),
      });
      const tools = await buildConnectorWriteAgentTools(src, () => undefined, wrapSpy().wrap, NONE);
      expect(keys(tools)).toEqual([]);
    }
  });

  test("a rejection carrying the row's guard reason is { refused: reason }; any other is declined", async () => {
    const listing = argocdListing({ [READ_KEY]: entry("Get"), [ALSO_KEY]: entry("History") });
    const guarded = optsExecutor({ status: "rejected", reason: GUARD_REASON });
    let tools = await buildConnectorWriteAgentTools(
      fakeSource([twoReadRow(2)], { argocd: listing }),
      () => guarded,
      wrapSpy().wrap,
      NONE,
    );
    expect(await call(tools, SYNC_NAME, { name: "web" })).toEqual({ refused: GUARD_REASON });
    const declined = optsExecutor({ status: "rejected", reason: "User declined consent gate." });
    tools = await buildConnectorWriteAgentTools(
      fakeSource([twoReadRow(2)], { argocd: listing }),
      () => declined,
      wrapSpy().wrap,
      NONE,
    );
    expect(await call(tools, SYNC_NAME, { name: "web" })).toEqual({
      declined: DECLINED_RESULT_TEXT,
    });
  });

  test("D1: a Wave 4 row's unread-state rejection is { refused: WAVE4_BEFORE_REFUSAL }, not declined, since no prompt happened; a lower wave never passes it back", async () => {
    const listing = argocdListing({ [READ_KEY]: entry("Get"), [ALSO_KEY]: entry("History") });
    const w4ex = optsExecutor({ status: "rejected", reason: WAVE4_BEFORE_REFUSAL });
    let tools = await buildConnectorWriteAgentTools(
      fakeSource([{ ...twoReadRow(4), before: NO_GUARD_READER }], {
        argocd: listing,
      }),
      () => w4ex,
      wrapSpy().wrap,
      NONE,
    );
    expect(await call(tools, SYNC_NAME, { name: "web" })).toEqual({
      refused: WAVE4_BEFORE_REFUSAL,
    });
    tools = await buildConnectorWriteAgentTools(
      fakeSource([{ ...twoReadRow(3), before: NO_GUARD_READER }], {
        argocd: listing,
      }),
      () => w4ex,
      wrapSpy().wrap,
      NONE,
    );
    expect(await call(tools, SYNC_NAME, { name: "web" })).toEqual({
      declined: DECLINED_RESULT_TEXT,
    });
  });

  test("a row WITHOUT a guard never passes a rejection reason back, even one equal to another row's guard", async () => {
    const ex = optsExecutor({ status: "rejected", reason: GUARD_REASON });
    const tools = await buildConnectorWriteAgentTools(
      fakeSource([SYNC], { argocd: argocdListing() }),
      () => ex,
      wrapSpy().wrap,
      NONE,
    );
    expect(await call(tools, SYNC_NAME, { name: "web" })).toEqual({
      declined: DECLINED_RESULT_TEXT,
    });
  });
});

// ---------- B3: the Outlook draft is offered only when the server lists it (Mail.ReadWrite) ----------

describe("B3: the real Outlook draft row and the door's listing check (plan R7)", () => {
  const draftRow = (): ConnectorWriteRow => {
    const r = CONNECTOR_WRITE_ROWS.find((x) => x.toolId === "outlook_draft_create");
    if (r === undefined) throw new Error("no outlook_draft_create row");
    return r;
  };
  const draftSchema = schema({
    to: {},
    cc: {},
    bcc: {},
    subject: {},
    body: {},
    contentType: {},
  });

  test("a listing without outlook_draft_create (no Mail.ReadWrite): not offered, one warning per server generation", async () => {
    const src = fakeSource([draftRow()], {
      outlook: { outlook_outlook_mail_send: entry("send", schema({ to: {} })) },
    });
    const tools = await buildConnectorWriteAgentTools(src, () => undefined, wrapSpy().wrap, NONE);
    expect(keys(tools)).toEqual([]);
    expect(src.warnings.map((w) => w.bindings["toolId"])).toEqual(["outlook_draft_create"]);
    // The same generation again: no second warning.
    await buildConnectorWriteAgentTools(src, () => undefined, wrapSpy().wrap, NONE);
    expect(src.warnings).toHaveLength(1);
    // A restarted server (a new generation) is checked and warned again.
    src.epoch = fixture.nextEpoch++;
    await buildConnectorWriteAgentTools(src, () => undefined, wrapSpy().wrap, NONE);
    expect(src.warnings).toHaveLength(2);
  });

  test("with the tool listed (Mail.ReadWrite granted): offered as outlook__outlook_draft_create", async () => {
    const src = fakeSource([draftRow()], {
      outlook: { outlook_outlook_draft_create: entry("draft", draftSchema) },
    });
    const tools = await buildConnectorWriteAgentTools(src, () => undefined, wrapSpy().wrap, NONE);
    expect(keys(tools)).toEqual(["outlook__outlook_draft_create"]);
    expect(src.warnings).toEqual([]);
  });
});

// ---------- B4a: the Outlook calendar create is offered only when listed (Calendars.ReadWrite) ----------

describe("B4a: the real Outlook calendar row and the door's listing check (plan Task A5)", () => {
  const calendarRow = (): ConnectorWriteRow => {
    const r = CONNECTOR_WRITE_ROWS.find((x) => x.toolId === "outlook_calendar_create");
    if (r === undefined) throw new Error("no outlook_calendar_create row");
    return r;
  };
  const calendarSchema = schema({
    subject: {},
    startDateTime: {},
    endDateTime: {},
    timeZone: {},
    body: {},
    attendees: {},
  });

  test("a listing without outlook_calendar_create (no Calendars.ReadWrite): not offered, one warning per server generation", async () => {
    const src = fakeSource([calendarRow()], {
      outlook: { outlook_outlook_mail_send: entry("send", schema({ to: {} })) },
    });
    const tools = await buildConnectorWriteAgentTools(src, () => undefined, wrapSpy().wrap, NONE);
    expect(keys(tools)).toEqual([]);
    expect(src.warnings.map((w) => w.bindings["toolId"])).toEqual(["outlook_calendar_create"]);
    await buildConnectorWriteAgentTools(src, () => undefined, wrapSpy().wrap, NONE);
    expect(src.warnings).toHaveLength(1);
    src.epoch = fixture.nextEpoch++;
    await buildConnectorWriteAgentTools(src, () => undefined, wrapSpy().wrap, NONE);
    expect(src.warnings).toHaveLength(2);
  });

  test("with the tool listed (Calendars.ReadWrite granted): offered as outlook__outlook_calendar_create", async () => {
    const src = fakeSource([calendarRow()], {
      outlook: { outlook_outlook_calendar_create: entry("calendar", calendarSchema) },
    });
    const tools = await buildConnectorWriteAgentTools(src, () => undefined, wrapSpy().wrap, NONE);
    expect(keys(tools)).toEqual(["outlook__outlook_calendar_create"]);
    expect(src.warnings).toEqual([]);
  });
});

// ---------- a bound row's prepare tool at offer time (Phase 9.7 D0b, I54) ----------

describe("a bound row's prepare tool at offer time", () => {
  const PREPARE_KEY = `argocd_${SYNTH_PREPARE_TOOL}`;
  const READ_KEY = "argocd_argocd_app_get";
  const reader = {
    tool: "argocd_app_get",
    argKeys: ["name"],
    args: (input: Readonly<Record<string, unknown>>) => ({ name: input["name"] }),
    select: () => [],
  };
  const boundRow = (wave: 2 | 3 | 4, withReader = false): ConnectorWriteRow => {
    const base = withPreview(
      row("argocd_app_sync", "argocd.app.sync", "write", wave),
      SYNC_TEMPLATE,
    );
    const bound = withBound(base, synthBound({ argKeys: ["name"] }), SYNTH_PREPARE_IDS);
    return withConfirm(withReader ? withBefore(bound, reader) : bound, { template: "{name}" });
  };
  type OptsExecutor = FakeExecutor & { opts: unknown[] };
  function optsExecutor(): OptsExecutor {
    const ex: OptsExecutor = {
      actions: [],
      opts: [],
      execute: async (action: PlannedAction, ...rest: unknown[]) => {
        ex.actions.push(action);
        ex.opts.push(rest);
        return { status: "ok", result: "done" };
      },
    };
    return ex;
  }

  test("wave 4 with its prepare tool listed (and no before reader) is offered, with no option", async () => {
    const src = fakeSource([boundRow(4)], {
      argocd: argocdListing({ [PREPARE_KEY]: entry("Plan") }),
    });
    const ex = optsExecutor();
    const tools = await buildConnectorWriteAgentTools(src, () => ex, wrapSpy().wrap, NONE);
    expect(keys(tools)).toEqual([SYNC_NAME]);
    await call(tools, SYNC_NAME, { name: "web" });
    expect(ex.opts).toEqual([[]]);
  });

  test("a bound row's description is the gateway's own: the connector's text, which names the bound field, is not passed on", async () => {
    const bound = synthBound({ argKeys: ["name"] }).binds.map((b) => b.field);
    expect(bound.length).toBeGreaterThan(0);
    const src = fakeSource([boundRow(4)], {
      argocd: {
        [SYNC_KEY]: entry(`Sync an app but only if the head is still ${bound.join(" and ")}`),
        [PREPARE_KEY]: entry("Plan"),
      },
    });
    const tools = await buildConnectorWriteAgentTools(
      src,
      () => optsExecutor(),
      wrapSpy().wrap,
      NONE,
    );
    const offered = tools[SYNC_NAME] as unknown as { description: string; inputSchema: unknown };
    for (const field of bound) {
      expect(offered.description).not.toContain(field);
      expect(JSON.stringify(offered.inputSchema)).not.toContain(field);
    }
    expect(offered.description).toContain("Every call asks the owner");
    expect(offered.description).toContain("pins it; never supply it");
    expect(offered.description).not.toContain("1 to 20 files"); // the commit caps are for the commit rows
  });

  test("wave 4 whose prepare tool is missing (or not a plain object) is NOT offered, with one warning", async () => {
    for (const extra of [{}, { [PREPARE_KEY]: "nope" }]) {
      const src = fakeSource([boundRow(4)], { argocd: argocdListing(extra) });
      const tools = await buildConnectorWriteAgentTools(src, () => undefined, wrapSpy().wrap, NONE);
      expect(keys(tools)).toEqual([]);
      expect(src.warnings.map((w) => w.msg)).toEqual([
        "connector write prepare tool is not in its server's listing; not offered",
      ]);
    }
  });

  test("wave 2 whose prepare tool is missing is offered and the executor is told", async () => {
    const src = fakeSource([boundRow(2)], { argocd: argocdListing() });
    const ex = optsExecutor();
    const tools = await buildConnectorWriteAgentTools(src, () => ex, wrapSpy().wrap, NONE);
    expect(keys(tools)).toEqual([SYNC_NAME]);
    await call(tools, SYNC_NAME, { name: "web" });
    expect(ex.opts).toEqual([[{ prepareToolUnlisted: true }]]);
  });

  test("a wave 2 row missing both its reader and its prepare tool is told both", async () => {
    const src = fakeSource([boundRow(2, true)], { argocd: argocdListing() });
    const ex = optsExecutor();
    const tools = await buildConnectorWriteAgentTools(src, () => ex, wrapSpy().wrap, NONE);
    await call(tools, SYNC_NAME, { name: "web" });
    expect(ex.opts).toEqual([[{ beforeReaderUnlisted: true, prepareToolUnlisted: true }]]);
  });

  test("a wave 4 row with a reader and a prepare tool both listed is offered", async () => {
    const src = fakeSource([boundRow(4, true)], {
      argocd: argocdListing({ [PREPARE_KEY]: entry("Plan"), [READ_KEY]: entry("Get") }),
    });
    const tools = await buildConnectorWriteAgentTools(src, () => undefined, wrapSpy().wrap, NONE);
    expect(keys(tools)).toEqual([SYNC_NAME]);
  });
});
