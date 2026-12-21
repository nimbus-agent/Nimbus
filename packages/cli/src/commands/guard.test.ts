import { expect, test } from "bun:test";
import { type GuardClient, renderGuardStatus, runGuardWithClient } from "./guard.ts";

const STATUS = {
  builtAt: Date.UTC(2026, 11, 21),
  stale: false,
  markedItems: 4,
  fingerprints: { email: 3, phone: 1, name: 2, text: 9 },
  ownDomains: ["acme.io", "acme.dev"],
  reveals: 0,
};

function fake(handlers: Record<string, (p: unknown) => unknown>) {
  const calls: string[] = [];
  const subs = new Map<string, (n: unknown) => void>();
  const client = {
    call: (method: string, params?: unknown) => {
      calls.push(method);
      const h = handlers[method];
      return h === undefined
        ? Promise.reject(new Error(`no ${method}`))
        : Promise.resolve(h(params));
    },
    onNotification: (m: string, cb: (n: unknown) => void) => {
      subs.set(m, cb);
    },
  } as unknown as GuardClient;
  return { client, calls, emit: (m: string, p: unknown) => subs.get(m)?.(p) };
}

function io() {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { out: (s: string) => out.push(s), err: (s: string) => err.push(s) }, out, err };
}

test("status text lists marked items, fingerprints per kind and own domains", async () => {
  const f = fake({ "session.declareKind": () => ({}), "guard.status": () => STATUS });
  const o = io();
  expect(await runGuardWithClient(["status"], f.client, o.io)).toBe(0);
  expect(f.calls[0]).toBe("session.declareKind");
  const text = o.out.join("");
  expect(text).toContain("Customer items with fingerprints (at the last rebuild): 4");
  expect(text).toContain("email: 3");
  expect(text).toContain("text: 9");
  expect(text).toContain("Own domains: acme.io, acme.dev");
  expect(text).not.toContain("out of date");
});

test("status says out of date when stale or never built", () => {
  expect(renderGuardStatus({ ...STATUS, stale: true })).toContain(
    "out of date (never built, marked stale, or a rebuild is running or was stopped) - run `nimbus guard rebuild` unless one is running",
  );
  expect(renderGuardStatus({ ...STATUS, builtAt: null })).toContain("out of date");
});

test("status --json prints the document", async () => {
  const f = fake({ "session.declareKind": () => ({}), "guard.status": () => STATUS });
  const o = io();
  await runGuardWithClient(["status", "--json"], f.client, o.io);
  expect(JSON.parse(o.out.join(""))).toEqual(STATUS);
});

test("rebuild waits for the done notification", async () => {
  const f = fake({
    "session.declareKind": () => ({}),
    "guard.rebuild": () => {
      queueMicrotask(() => f.emit("guard.rebuildProgress", { jobId: "j1", done: 1, total: 2 }));
      queueMicrotask(() =>
        f.emit("guard.rebuildDone", { jobId: "j1", items: 2, marked: 1, durationMs: 5 }),
      );
      return { jobId: "j1" };
    },
  });
  const o = io();
  expect(await runGuardWithClient(["rebuild"], f.client, o.io)).toBe(0);
  expect(o.out.join("")).toContain("Rebuilt fingerprints for 2 item(s); 1 customer");
});

test("a bad subcommand prints usage and exits 2 without calling the gateway", async () => {
  const f = fake({});
  const o = io();
  expect(await runGuardWithClient(["nope"], f.client, o.io)).toBe(2);
  expect(f.calls).toEqual([]);
  expect(o.err.join("")).toContain("Usage: nimbus guard");
});

test("a rebuild that stopped early says so and exits non-zero", async () => {
  const f = fake({
    "session.declareKind": () => ({}),
    "guard.rebuild": () => {
      queueMicrotask(() =>
        f.emit("guard.rebuildDone", {
          jobId: "j1",
          items: 1,
          marked: 0,
          complete: false,
          durationMs: 1,
        }),
      );
      return { jobId: "j1" };
    },
  });
  const o = io();
  expect(await runGuardWithClient(["rebuild"], f.client, o.io)).toBe(1);
  expect(o.err.join("")).toContain("Rebuild stopped early; fingerprints are out of date.");
  expect(o.out.join("")).not.toContain("Rebuilt fingerprints");
});
