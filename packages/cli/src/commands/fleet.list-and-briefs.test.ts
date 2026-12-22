import { expect, test } from "bun:test";
import { FLEET_EXIT_CODES, type FleetIpc, runFleetCommand } from "./fleet.ts";
import { sinkSpy } from "./testing/fleet.test-helpers.ts";

// ── Human-readable rendering. Every subcommand has a `--json` arm AND a text arm, and only the
// JSON arm was exercised. That is the half a person actually reads, and it is where the empty-vs-
// populated distinction lives: "no fleet briefs" and a list of briefs are different answers, and a
// renderer that printed nothing for both would have passed every test above.

test("fleet.list renders each configured job, including one that has never run", async () => {
  const client: FleetIpc = {
    call: async () => ({
      jobs: [
        {
          name: "morning-catchup",
          agent: "catchup",
          intervalSeconds: 86400,
          state: {
            jobId: "morning-catchup",
            lastAttemptAt: 1_757_200_000_000,
            lastSuccessAt: 1_757_200_000_000,
            consecutiveFailures: 0,
            backoffUntil: null,
            lastError: null,
          },
        },
        // `state: null` is the never-run case — it must render "never"/0 rather than crashing on
        // the optional chain or printing "undefined" at the user.
        { name: "weekly-owners", agent: "ownership", intervalSeconds: 604800, state: null },
      ],
    }),
  };
  const s = sinkSpy();
  const code = await runFleetCommand(client, { sub: "list", json: false }, s.sink);
  expect(code).toBe(FLEET_EXIT_CODES.ok);
  const text = s.out.join("");
  expect(text).toContain("morning-catchup  agent=catchup  interval=86400s");
  expect(text).toContain("weekly-owners  agent=ownership  interval=604800s");
  expect(text).toContain("last success=never");
  expect(text).toContain("consecutive failures=0");
  // The ISO timestamp is rendered from `lastSuccessAt`, not omitted, on the job that HAS run.
  expect(text).toContain(new Date(1_757_200_000_000).toISOString());
});

test("fleet.list with nothing configured says so rather than printing an empty block", async () => {
  const client: FleetIpc = { call: async () => ({ jobs: [] }) };
  const s = sinkSpy();
  const code = await runFleetCommand(client, { sub: "list", json: false }, s.sink);
  expect(code).toBe(FLEET_EXIT_CODES.ok);
  expect(s.out.join("")).toBe("no fleet jobs configured\n");
});

test("fleet.briefs renders one line per brief, newest-first order preserved", async () => {
  const client: FleetIpc = {
    call: async () => ({
      briefs: [
        {
          id: "b2",
          runId: "r1",
          jobId: "morning-catchup",
          agentMethod: "agents.catchup",
          briefMarkdown: "# later",
          findingsJson: "[]",
          synthesisJson: null,
          createdAt: 1_757_200_000_000,
        },
        {
          id: "b1",
          runId: "r1",
          jobId: "weekly-owners",
          agentMethod: "agents.ownership",
          briefMarkdown: null,
          findingsJson: "[]",
          synthesisJson: null,
          createdAt: 1_757_100_000_000,
        },
      ],
    }),
  };
  const s = sinkSpy();
  const code = await runFleetCommand(client, { sub: "briefs", json: false }, s.sink);
  expect(code).toBe(FLEET_EXIT_CODES.ok);
  expect(s.out).toEqual([
    `b2  morning-catchup  agents.catchup  ${new Date(1_757_200_000_000).toISOString()}\n`,
    `b1  weekly-owners  agents.ownership  ${new Date(1_757_100_000_000).toISOString()}\n`,
  ]);
});

test("briefs sends subjectKey and shows a subject only when it differs from the job", async () => {
  const calls: Array<{ method: string; params: unknown }> = [];
  const out: string[] = [];
  const ipc: FleetIpc = {
    call: async (method, params) => {
      calls.push({ method, params });
      return {
        briefs: [
          {
            id: "b1",
            runId: "r",
            jobId: "nightly",
            subjectKey: "nightly",
            agentMethod: "agents.catchup",
            briefMarkdown: null,
            findingsJson: "{}",
            synthesisJson: null,
            createdAt: 0,
          },
          {
            id: "b2",
            runId: "r",
            jobId: "bus",
            subjectKey: "paths:a",
            agentMethod: "agents.ownership",
            briefMarkdown: null,
            findingsJson: "{}",
            synthesisJson: null,
            createdAt: 0,
          },
        ],
      };
    },
  };
  await runFleetCommand(
    ipc,
    { sub: "briefs", subject: "paths:a", json: false },
    { out: (s) => out.push(s), err: () => {} },
  );
  expect(calls[0]?.params).toEqual({ subjectKey: "paths:a" });
  expect(out[0]).toBe(`b1  nightly  agents.catchup  ${new Date(0).toISOString()}\n`);
  expect(out[1]).toBe(`b2  bus  [paths:a]  agents.ownership  ${new Date(0).toISOString()}\n`);
});

test("list shows sweep info and an empty reason", async () => {
  const out: string[] = [];
  const ipc: FleetIpc = {
    call: async () => ({
      jobs: [
        {
          name: "bus",
          agent: "ownership",
          intervalSeconds: 60,
          state: null,
          sweep: {
            kind: "paths",
            maxSubjects: 20,
            pathPrefix: null,
            subjectsTotal: 0,
            cursor: null,
            emptyReason: "no roots",
            rotationExceedsRetention: null,
          },
        },
      ],
    }),
  };
  await runFleetCommand(
    ipc,
    { sub: "list", json: false },
    { out: (s) => out.push(s), err: () => {} },
  );
  expect(out.join("")).toContain("sweep=paths max=20 total=0");
  expect(out.join("")).toContain("empty: no roots");
});

// Finding 8 of the whole-branch review: the gateway asserts the `rotationExceedsRetention`
// BOOLEAN in its own tests, but nothing anywhere asserted the WARNING sentence a user actually
// sees printed for it. Sibling of the test above, same fixture shape, `rotationExceedsRetention`
// flipped to `true`.
test("list shows the rotation-exceeds-retention WARNING text", async () => {
  const out: string[] = [];
  const ipc: FleetIpc = {
    call: async () => ({
      jobs: [
        {
          name: "bus",
          agent: "ownership",
          intervalSeconds: 60,
          state: null,
          sweep: {
            kind: "paths",
            maxSubjects: 20,
            pathPrefix: null,
            subjectsTotal: 500,
            cursor: null,
            emptyReason: null,
            rotationExceedsRetention: true,
          },
        },
      ],
    }),
  };
  await runFleetCommand(
    ipc,
    { sub: "list", json: false },
    { out: (s) => out.push(s), err: () => {} },
  );
  expect(out.join("")).toContain(
    "WARNING: a full rotation outlasts retention; this sweep cannot report movement",
  );
});

test("fleet.briefs with no rows says so rather than printing nothing", async () => {
  const client: FleetIpc = { call: async () => ({ briefs: [] }) };
  const s = sinkSpy();
  const code = await runFleetCommand(client, { sub: "briefs", json: false }, s.sink);
  expect(code).toBe(FLEET_EXIT_CODES.ok);
  expect(s.out.join("")).toBe("no fleet briefs\n");
});

test("fleet.show prints the markdown body to stdout", async () => {
  const client: FleetIpc = {
    call: async () => ({
      brief: {
        id: "b1",
        runId: "r1",
        jobId: "morning-catchup",
        agentMethod: "agents.catchup",
        briefMarkdown: "# Catchup\n\nnothing moved.",
        findingsJson: "[]",
        synthesisJson: null,
        createdAt: 1_757_200_000_000,
      },
    }),
  };
  const s = sinkSpy();
  const code = await runFleetCommand(client, { sub: "show", id: "b1", json: false }, s.sink);
  expect(code).toBe(FLEET_EXIT_CODES.ok);
  expect(s.out.join("")).toBe("# Catchup\n\nnothing moved.\n");
  expect(s.err).toEqual([]);
});

test("fleet.show on a brief with findings but no synthesised body says so, not 'null'", async () => {
  // `brief_markdown` is nullable by design — a job can complete with findings and no synthesis
  // (I38 refusing a remote model is exactly that case). Printing the literal "null" here would be
  // the disclosure failure, on the surface a person reads.
  const client: FleetIpc = {
    call: async () => ({
      brief: {
        id: "b1",
        runId: "r1",
        jobId: "morning-catchup",
        agentMethod: "agents.catchup",
        briefMarkdown: null,
        findingsJson: "[]",
        synthesisJson: null,
        createdAt: 1_757_200_000_000,
      },
    }),
  };
  const s = sinkSpy();
  const code = await runFleetCommand(client, { sub: "show", id: "b1", json: false }, s.sink);
  expect(code).toBe(FLEET_EXIT_CODES.ok);
  expect(s.out.join("")).toBe("(no markdown body)\n");
});

test("fleet.show reports an unresolvable id on STDERR with the notFound code", async () => {
  const client: FleetIpc = { call: async () => ({ brief: null }) };
  const s = sinkSpy();
  const code = await runFleetCommand(client, { sub: "show", id: "nope", json: false }, s.sink);
  expect(code).toBe(FLEET_EXIT_CODES.notFound);
  expect(s.out).toEqual([]);
  expect(s.err.join("")).toBe("nimbus: no such brief, or it has expired: nope\n");
});
