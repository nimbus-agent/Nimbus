import { describe, expect, type mock, test } from "bun:test";
import {
  AgentsRpcError,
  dispatchAgentsRpc,
  EXTERNAL_AGENT_NAMES,
  resolveExternalAgentMethod,
} from "./agents-rpc.ts";
import type { ClientKind } from "./server/client-kind.ts";
import { freshDb, makeCtx } from "./testing/agents-rpc.test-helpers.ts";

describe("the externally-invokable agent set", () => {
  test("the external agent set is exactly thirteen and excludes the six", () => {
    expect(EXTERNAL_AGENT_NAMES).toHaveLength(13);
    for (const excluded of [
      "preflight",
      "premortem",
      "whyPeek",
      "negotiate",
      "changelog",
      "standup",
    ]) {
      expect(EXTERNAL_AGENT_NAMES).not.toContain(excluded);
      expect(resolveExternalAgentMethod(excluded)).toBeNull();
    }
  });

  test("resolveExternalAgentMethod does not resolve prototype keys", () => {
    for (const k of ["constructor", "toString"]) expect(resolveExternalAgentMethod(k)).toBeNull();
  });

  test("is exactly the thirteen asynchronous, non-preflight, non-premortem agents", () => {
    expect([...EXTERNAL_AGENT_NAMES]).toEqual([
      "catchup",
      "conflicts",
      "decisions",
      "excellence",
      "expert",
      "ghost",
      "glossary",
      "huddle",
      "impact",
      "janitor",
      "oncall",
      "ownership",
      "why",
    ]);
  });

  test("premortem is not reachable over any external surface", () => {
    // `runPremortem` writes paused watcher rows (and can delete tombstones via `repropose`)
    // with no HITL gate — an external caller must not be able to trigger that unprompted,
    // the same reasoning `agents.preflight` is excluded for. Also carried over from the MCP tool
    // surface, which defines no premortem tool.
    expect(resolveExternalAgentMethod("premortem")).toBeNull();
    expect(EXTERNAL_AGENT_NAMES).not.toContain("premortem");
  });

  test("preflight is not reachable over any external surface", () => {
    // I24: agents.preflight is the federated-action path. A caller that can invoke it can queue
    // consent prompts on the owner's machine — an external caller must never originate one.
    expect(resolveExternalAgentMethod("preflight")).toBeNull();
    expect(EXTERNAL_AGENT_NAMES).not.toContain("preflight");
  });

  test("whyPeek is not reachable over any external surface", () => {
    // Synchronous by design (the why-lens hover): it returns its payload inline and calls notify
    // NEVER, so on the {runId}+poll contract it would create a run that can never complete and
    // would poll until the TTL turned a success into a 410. Exposing it needs its own
    // inline-result route, which is a later decision — not a second response shape bolted on here.
    expect(resolveExternalAgentMethod("whyPeek")).toBeNull();
    expect(EXTERNAL_AGENT_NAMES).not.toContain("whyPeek");
  });

  test("agents.negotiate is NOT on the external agent surface", () => {
    // Unlike the three exclusions above, negotiate is a pure read with no side effects — it is
    // excluded for a different reason: combined with `--person`, external exposure would let any
    // holder of the `agents` token/scope assemble a contribution dossier on any indexed person
    // without the owner initiating it. CLI and Tauri are same-machine, owner-initiated; the local
    // HTTP API and ChatOps are not.
    expect(resolveExternalAgentMethod("negotiate")).toBeNull();
    expect(EXTERNAL_AGENT_NAMES).not.toContain("negotiate");
  });

  test("ghost and huddle stay in, as they did for MCP", () => {
    expect(resolveExternalAgentMethod("ghost")).toBe("agents.ghost");
    expect(resolveExternalAgentMethod("huddle")).toBe("agents.huddle");
  });

  test("the resolver is prototype-safe and rejects anything unserved", () => {
    // A caller-supplied path segment reaches this. `Object.hasOwn` (not `in`) is what stops
    // "constructor" / "__proto__" / "toString" resolving against the object prototype.
    for (const junk of ["__proto__", "constructor", "toString", "", "expert.extra", "Expert"]) {
      expect(resolveExternalAgentMethod(junk)).toBeNull();
    }
  });

  test("every published name resolves back to a served method", () => {
    // The list and the resolver are two derivations of the same map; this pins them together so a
    // name cannot be advertised by GET /v1/agents and then 404 on invocation.
    for (const name of EXTERNAL_AGENT_NAMES) {
      expect(resolveExternalAgentMethod(name)).toBe(`agents.${name}`);
    }
  });
});

// I29/D22(c) — the agent brief egress chokepoint. `freshDb()` runs the real migration set
// (LocalIndex.ensureSchema → V44), so `egress_ledger` is the shipped table, not a fixture copy.
describe("I29 — externally-originated agent briefs are ledgered", () => {
  test("a CLI-originated agents call appends NO egress row", async () => {
    const db = freshDb();
    await dispatchAgentsRpc(
      "agents.expert",
      { topicOrFile: "x" },
      { ...makeCtx(db), caller: { clientId: "c1", kind: "cli" as const } },
    );
    const n = db.query(`SELECT COUNT(*) AS n FROM egress_ledger`).get() as { n: number };
    expect(n.n).toBe(0);
  });

  test("a callerless (in-process/test) agents call appends NO egress row", async () => {
    const db = freshDb();
    await dispatchAgentsRpc("agents.expert", { topicOrFile: "x" }, makeCtx(db));
    const n = db.query(`SELECT COUNT(*) AS n FROM egress_ledger`).get() as { n: number };
    expect(n.n).toBe(0);
  });

  test("an MCP-originated agents call appends exactly one egress row", async () => {
    const db = freshDb();
    await dispatchAgentsRpc(
      "agents.expert",
      { topicOrFile: "x" },
      { ...makeCtx(db), caller: { clientId: "c1", kind: "mcp" as const } },
    );
    const rows = db
      .query(`SELECT source_type, source_id, method FROM egress_ledger`)
      .all() as Array<{ source_type: string; source_id: string | null; method: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.source_type).toBe("mcp");
    expect(rows[0]?.source_id).toBe("c1");
    expect(rows[0]?.method).toBe("agents.expert");
  });

  test("the append happens BEFORE the brief work — a failed append emits no brief (fail-closed)", async () => {
    // Drop the ledger table so the append throws. The dispatch must propagate the error rather
    // than serve an unrecorded brief; a ledger the brief can outrun is decorative.
    const db = freshDb();
    db.exec(`DROP TABLE egress_ledger`);
    const ctx = { ...makeCtx(db), caller: { clientId: "c1", kind: "mcp" as const } };
    await expect(
      dispatchAgentsRpc("agents.expert", { topicOrFile: "x" }, ctx),
    ).rejects.toBeInstanceOf(Error);
    // Nothing was emitted: no briefReady (or any) notification fired.
    expect((ctx.notify as ReturnType<typeof mock>).mock.calls).toHaveLength(0);
  });

  test("an MCP-originated call to an UNRECOGNISED agents.* method appends NO row and still misses", async () => {
    // The append is gated on membership of the handler map, not on the `agents.` prefix. Gating on
    // the prefix wrote a `result_status='authorized'` row for work that never ran (the call then
    // fails -32601) — `nimbus prove` over-counting is the same defect this feature exists to close,
    // pointed the other way. It also let an arbitrary, caller-controlled, UNBOUNDED `method` string
    // reach a hashed append-only column: `payload_summary` is capped at 256 bytes, `method` is not,
    // and the local socket has no frame-size cap.
    const db = freshDb();
    const long = `agents.${"z".repeat(4096)}`;
    for (const method of ["agents.bogus", "agents.", "agents.expertX", long]) {
      const outcome = await dispatchAgentsRpc(
        method,
        { topicOrFile: "x" },
        { ...makeCtx(db), caller: { clientId: "c1", kind: "mcp" as const } },
      );
      expect({ method, kind: outcome.kind }).toEqual({ method, kind: "miss" });
    }
    const n = db.query(`SELECT COUNT(*) AS n FROM egress_ledger`).get() as { n: number };
    expect(n.n).toBe(0);
  });

  test("an HTTP-originated agents call appends exactly one source_type='http' row", async () => {
    // The second transport. Attribution is stronger here than over stdio: there is no connection to
    // hand-shake, so `kind` is a literal the gateway sets after verifying a bearer token, and
    // `clientId` is that token's verified label — both server-derived, neither caller-supplied.
    const db = freshDb();
    await dispatchAgentsRpc(
      "agents.expert",
      { topicOrFile: "x" },
      { ...makeCtx(db), caller: { clientId: "chrome-work", kind: "http" as const } },
    );
    const rows = db
      .query(`SELECT source_type, source_id, method, destination FROM egress_ledger`)
      .all() as Array<{
      source_type: string;
      source_id: string | null;
      method: string;
      destination: string;
    }>;
    expect(rows).toEqual([
      {
        source_type: "http",
        source_id: "chrome-work",
        method: "agents.expert",
        destination: "http",
      },
    ]);
  });

  test("a federation-touching agent over HTTP keeps its distinguishable destination", async () => {
    const db = freshDb();
    await dispatchAgentsRpc(
      "agents.ghost",
      { file: "auth.ts" },
      { ...makeCtx(db), caller: { clientId: "chrome", kind: "http" as const } },
    ).catch(() => undefined);
    const rows = db.query(`SELECT destination FROM egress_ledger`).all() as Array<{
      destination: string;
    }>;
    expect(rows.map((r) => r.destination)).toEqual(["http+federation"]);
  });

  test("an HTTP-originated call to an UNRECOGNISED method appends NO row and still misses", async () => {
    // The generalisation from an equality to a lookup must not widen WHAT is appended for, only
    // WHO. Membership of the served handler map still gates the append on every transport.
    const db = freshDb();
    const outcome = await dispatchAgentsRpc(
      "agents.bogus",
      {},
      { ...makeCtx(db), caller: { clientId: "chrome", kind: "http" as const } },
    );
    expect(outcome.kind).toBe("miss");
    const n = db.query(`SELECT COUNT(*) AS n FROM egress_ledger`).get() as { n: number };
    expect(n.n).toBe(0);
  });

  test("a failed HTTP append emits no brief either — fail-closed on both transports", async () => {
    const db = freshDb();
    db.exec(`DROP TABLE egress_ledger`);
    const ctx = { ...makeCtx(db), caller: { clientId: "chrome", kind: "http" as const } };
    await expect(
      dispatchAgentsRpc("agents.expert", { topicOrFile: "x" }, ctx),
    ).rejects.toBeInstanceOf(Error);
    expect((ctx.notify as ReturnType<typeof mock>).mock.calls).toHaveLength(0);
  });

  test("membership-gating did not narrow the append below the served set", async () => {
    // The complement of the test above. `agents.whyPeek` is the one worth pinning: it is
    // synchronous and returns its answer inline rather than via a briefReady notification, so a
    // narrowing that keyed on "async agents" would drop it — and it is still gateway-synthesised
    // content handed to the caller's model. The append runs before the handler, so the row must
    // exist whether or not the handler itself succeeds on this bare context.
    const db = freshDb();
    await dispatchAgentsRpc(
      "agents.whyPeek",
      { ref: "src/a.ts:1" },
      { ...makeCtx(db), caller: { clientId: "c1", kind: "mcp" as const } },
    ).catch(() => undefined);
    const rows = db.query(`SELECT method FROM egress_ledger`).all() as Array<{ method: string }>;
    expect(rows.map((r) => r.method)).toEqual(["agents.whyPeek"]);
  });
});

/**
 * The SHAPE bound on `agents.oncall`, which is invariant `I36`'s mechanism applied to a different
 * leak.
 *
 * `agents.oncall` is externally PERMITTED — unlike `agents.standup`, which is excluded outright —
 * but its zero-parameter form resolves the LOCAL OWNER's identity. Served to a bearer token over
 * HTTP, an MCP client or a shared ChatOps room, that form is meaningless in one direction and
 * leaky in the other: the caller cannot ask about itself, so it would receive the OWNER's active
 * incident and its assignee list. These tests pin the bound on the SHAPE rather than the method,
 * which is what lets the explicit shapes stay externally useful.
 */
describe("agents.oncall — the external shape bound", () => {
  const EXTERNAL: readonly ClientKind[] = ["http", "mcp", "chatops"];
  const LOCAL: readonly ClientKind[] = ["cli", "ui", "editor", "unknown", "fleet"];
  // Refused the owner-scoped shape. `push` is LOCAL but always names its incident, so it loses none.
  const OWNER_SCOPED_REFUSED: readonly ClientKind[] = [...EXTERNAL, "push"];

  test("the kind lists together cover every ClientKind exactly", () => {
    const ALL: Record<ClientKind, true> = {
      cli: true,
      ui: true,
      editor: true,
      unknown: true,
      fleet: true,
      push: true,
      mcp: true,
      http: true,
      chatops: true,
    };
    expect([...OWNER_SCOPED_REFUSED, ...LOCAL].sort()).toEqual(
      (Object.keys(ALL) as ClientKind[]).sort(),
    );
  });

  function ctxAs(kind: ClientKind | undefined) {
    const base = makeCtx(freshDb());
    return kind === undefined ? base : { ...base, caller: { clientId: "c1", kind } };
  }

  test.each(OWNER_SCOPED_REFUSED.map((k) => [k] as const))(
    "%s: the zero-parameter owner-scoped shape is REFUSED",
    async (kind) => {
      const out = await dispatchAgentsRpc("agents.oncall", {}, ctxAs(kind)).catch(
        (e: unknown) => e,
      );
      expect(out).toBeInstanceOf(AgentsRpcError);
      expect((out as AgentsRpcError).message).toContain("requires incidentId or service");
    },
  );

  test.each(OWNER_SCOPED_REFUSED.map((k) => [k] as const))(
    "%s: an explicit --service IS served (the bound is the shape, not the method)",
    async (kind) => {
      // Reaches the agent and refuses for the RIGHT reason — no incident in an empty index —
      // rather than being turned away at the parameter gate.
      const out = await dispatchAgentsRpc(
        "agents.oncall",
        { service: "checkout" },
        ctxAs(kind),
      ).catch((e: unknown) => e);
      expect(out).toBeInstanceOf(AgentsRpcError);
      expect((out as AgentsRpcError).message).toContain("ERR_ONCALL_NO_ACTIVE_INCIDENT");
    },
  );

  test.each(LOCAL.map((k) => [k] as const))(
    "%s: the owner-scoped shape is ALLOWED and reaches the agent",
    async (kind) => {
      // `unknown` is in this list deliberately: `session.declareKind` is called by exactly one
      // client in this repo (the MCP adapter), so the plain CLI arrives undeclared. Refusing
      // `unknown` would refuse the command's primary use, and every kind that MUST be refused is
      // derived by the gateway and can never be declared.
      const out = await dispatchAgentsRpc("agents.oncall", {}, ctxAs(kind)).catch(
        (e: unknown) => e,
      );
      expect(out).toBeInstanceOf(AgentsRpcError);
      // Reached identity resolution / selection rather than the parameter gate.
      expect((out as AgentsRpcError).message).not.toContain("requires incidentId or service");
    },
  );

  test("an ABSENT caller descriptor is allowed, coherently with `unknown`", async () => {
    // The socket dispatcher sets `caller` unconditionally, so `undefined` is reachable only from
    // an in-process caller or a unit test — strictly more local than the socket. Refusing it while
    // allowing `unknown` would be incoherent (both mean "no kind declared") and would buy nothing
    // an attacker could not sidestep by connecting to the socket.
    const out = await dispatchAgentsRpc("agents.oncall", {}, ctxAs(undefined)).catch(
      (e: unknown) => e,
    );
    expect((out as AgentsRpcError).message).not.toContain("requires incidentId or service");
  });

  test("incidentId and service together are rejected", async () => {
    const out = await dispatchAgentsRpc(
      "agents.oncall",
      { incidentId: "a", service: "b" },
      ctxAs("cli"),
    ).catch((e: unknown) => e);
    expect((out as AgentsRpcError).message).toContain("not both");
  });

  test("rejects malformed parameter types rather than coercing them", async () => {
    for (const params of [
      { incidentId: 7 },
      { incidentId: "" },
      { service: 7 },
      { service: "" },
      { sinceMs: -1 },
      { sinceMs: 1.5 },
      { sinceMs: "3d" },
    ]) {
      const out = await dispatchAgentsRpc("agents.oncall", params, ctxAs("cli")).catch(
        (e: unknown) => e,
      );
      expect(out).toBeInstanceOf(AgentsRpcError);
      expect((out as AgentsRpcError).rpcCode).toBe(-32602);
    }
  });

  test("a non-object payload is rejected", async () => {
    for (const params of [null, [], "x"]) {
      const out = await dispatchAgentsRpc("agents.oncall", params, ctxAs("cli")).catch(
        (e: unknown) => e,
      );
      expect(out).toBeInstanceOf(AgentsRpcError);
    }
  });

  test("an unknown incident id refuses with its OWN error, not the no-incident one", async () => {
    // "That id does not exist" and "nothing is assigned to you" have different fixes; collapsing
    // them would send a user hunting for an incident when they mistyped an id.
    const out = await dispatchAgentsRpc(
      "agents.oncall",
      { incidentId: "no-such-item" },
      ctxAs("cli"),
    ).catch((e: unknown) => e);
    expect((out as AgentsRpcError).message).toContain("ERR_ONCALL_INCIDENT_NOT_FOUND");
  });
});
