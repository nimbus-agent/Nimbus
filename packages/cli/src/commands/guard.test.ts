import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type GuardClient, renderGuardStatus, runGuard, runGuardWithClient } from "./guard.ts";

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
  const closers = new Set<(err: Error) => void>();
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
    offNotification: (m: string, cb: (n: unknown) => void) => {
      if (subs.get(m) === cb) subs.delete(m);
    },
    onClose: (cb: (err: Error) => void) => {
      closers.add(cb);
    },
    offClose: (cb: (err: Error) => void) => {
      closers.delete(cb);
    },
  } as unknown as GuardClient;
  return {
    client,
    calls,
    emit: (m: string, p: unknown) => subs.get(m)?.(p),
    close: (err: Error) => {
      for (const cb of [...closers]) cb(err);
    },
    listeners: () => subs.size + closers.size,
  };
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

test("rebuild fails when the gateway connection closes after the job started", async () => {
  const f = fake({
    "session.declareKind": () => ({}),
    "guard.rebuild": () => {
      setTimeout(() => f.close(new Error("socket closed")), 0);
      return { jobId: "j1" };
    },
  });
  const o = io();
  await expect(runGuardWithClient(["rebuild"], f.client, o.io)).rejects.toThrow(
    "gateway connection closed during the job: socket closed",
  );
  expect(f.listeners()).toBe(0);
});

test("a settled rebuild removes its handlers, so a later close changes nothing", async () => {
  const f = fake({
    "session.declareKind": () => ({}),
    "guard.rebuild": () => {
      queueMicrotask(() =>
        f.emit("guard.rebuildDone", { jobId: "j1", items: 2, marked: 1, durationMs: 5 }),
      );
      return { jobId: "j1" };
    },
  });
  const o = io();
  expect(await runGuardWithClient(["rebuild"], f.client, o.io)).toBe(0);
  expect(f.listeners()).toBe(0);
  f.close(new Error("late"));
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

test("an unknown flag or a missing subcommand prints usage and exits 2", async () => {
  for (const argv of [["status", "--yaml"], []]) {
    const f = fake({});
    const o = io();
    expect(await runGuardWithClient(argv, f.client, o.io)).toBe(2);
    expect(f.calls).toEqual([]);
  }
});

test("status text says none for no own domains and 0 for a kind the gateway left out", () => {
  const text = renderGuardStatus({
    ...STATUS,
    ownDomains: [],
    fingerprints: { email: 1 } as never,
  });
  expect(text).toContain("Own domains: none");
  expect(text).toContain("phone: 0");
  expect(text).toContain("Fingerprints built: 2026-12-21T00:00:00.000Z");
});

test("rebuild --json prints the done document and no progress lines", async () => {
  const done = { jobId: "j1", items: 2, marked: 1, durationMs: 5 };
  const f = fake({
    "session.declareKind": () => ({}),
    "guard.rebuild": () => {
      queueMicrotask(() => f.emit("guard.rebuildProgress", { jobId: "j1", done: 1, total: 2 }));
      queueMicrotask(() => f.emit("guard.rebuildDone", done));
      return { jobId: "j1" };
    },
  });
  const o = io();
  expect(await runGuardWithClient(["rebuild", "--json"], f.client, o.io)).toBe(0);
  expect(JSON.parse(o.out.join(""))).toEqual(done);
});

test("rebuild --json that stopped early prints the document and the warning, exit 1", async () => {
  const done = { jobId: "j1", items: 1, marked: 0, complete: false, durationMs: 1 };
  const f = fake({
    "session.declareKind": () => ({}),
    "guard.rebuild": () => {
      queueMicrotask(() => f.emit("guard.rebuildDone", done));
      return { jobId: "j1" };
    },
  });
  const o = io();
  expect(await runGuardWithClient(["rebuild", "--json"], f.client, o.io)).toBe(1);
  expect(JSON.parse(o.out.join(""))).toEqual(done);
  expect(o.err.join("")).toContain("Rebuild stopped early");
});

describe("runGuard", () => {
  let saved: typeof process.exitCode;
  beforeEach(() => {
    saved = process.exitCode;
    process.exitCode = 0;
  });
  afterEach(() => {
    process.exitCode = saved;
  });

  test("runs on the injected connection and leaves the exit code alone on success", async () => {
    const f = fake({ "session.declareKind": () => ({}), "guard.status": () => STATUS });
    const o = io();
    await runGuard(["status"], { withIpc: (fn) => fn(f.client), io: o.io });
    expect(o.out.join("")).toContain("Own domains: acme.io, acme.dev");
    expect(process.exitCode).toBe(0);
  });

  test("a non-zero code becomes the exit code", async () => {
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
    await runGuard(["rebuild"], { withIpc: (fn) => fn(f.client), io: o.io });
    expect(process.exitCode).toBe(1);
  });

  test("bad arguments print usage and exit 2 without connecting to the gateway", async () => {
    for (const argv of [["nope"], ["status", "--yaml"], []]) {
      process.exitCode = 0;
      let connected = false;
      const o = io();
      await runGuard(argv, {
        withIpc: () => {
          connected = true;
          return Promise.reject(new Error("gateway is not running"));
        },
        io: o.io,
      });
      expect(connected).toBe(false);
      expect(o.err.join("")).toContain("Usage: nimbus guard");
      expect(process.exitCode).toBe(2);
    }
  });

  test("a failure to reach the gateway is printed and exits 1", async () => {
    for (const thrown of [new Error("gateway is not running"), "plain"]) {
      process.exitCode = 0;
      const o = io();
      await runGuard(["status"], { withIpc: () => Promise.reject(thrown), io: o.io });
      expect(o.err.join("")).toContain(
        `nimbus guard: ${thrown instanceof Error ? thrown.message : thrown}`,
      );
      expect(process.exitCode).toBe(1);
    }
  });
});
