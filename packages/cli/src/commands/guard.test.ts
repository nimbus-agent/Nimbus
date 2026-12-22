import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { NO_ANSWER_LINE, ownerTerminalRefusal } from "../lib/owner-terminal.ts";
import {
  type GuardClient,
  parseRevealFor,
  renderGuardStatus,
  runGuard,
  runGuardWithClient,
} from "./guard.ts";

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
  const params: unknown[] = [];
  const subs = new Map<string, (n: unknown) => void>();
  const closers = new Set<(err: Error) => void>();
  const client = {
    call: (method: string, params_?: unknown) => {
      calls.push(method);
      params.push(params_);
      const h = handlers[method];
      return h === undefined
        ? Promise.reject(new Error(`no ${method}`))
        : Promise.resolve(h(params_));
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
    params,
    subscribed: (m: string) => subs.has(m),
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

describe("reveal", () => {
  const EXPIRES = Date.UTC(2026, 11, 22, 15, 30);

  test("--for takes 30m, 1h, 24h or minutes, more than zero and at most 24 hours", () => {
    expect(parseRevealFor("30m")).toBe(1_800_000);
    expect(parseRevealFor("1h")).toBe(3_600_000);
    expect(parseRevealFor("24h")).toBe(86_400_000);
    expect(parseRevealFor("90")).toBe(5_400_000);
    expect(parseRevealFor("1440")).toBe(86_400_000);
    for (const bad of ["25h", "1441", "0", "0m", "1d", "1.5h", "-1h", "h", "", "1 h", "30s"]) {
      expect(parseRevealFor(bad)).toBeUndefined();
    }
  });

  test("an approved reveal asks through the prompt handler and prints the expiry in local time", async () => {
    const f = fake({
      "session.declareKind": () => ({}),
      "guard.reveal": () => ({ revealed: true, itemId: "zendesk:1", expiresAt: EXPIRES }),
    });
    const o = io();
    expect(await runGuardWithClient(["reveal", "zendesk:1", "--for", "30m"], f.client, o.io)).toBe(
      0,
    );
    expect(f.calls).toEqual(["session.declareKind", "guard.reveal"]);
    expect(f.params[1]).toEqual({ itemId: "zendesk:1", forMs: 1_800_000 });
    // The consent handler is the connection's (`connectionOptions`), never a second one added here.
    expect(f.subscribed("consent.request")).toBe(false);
    expect(o.out.join("")).toBe(
      `Revealed zendesk:1 to agents until ${new Date(EXPIRES).toLocaleString()}: its customer email, phone and name show wherever they appear. \`nimbus guard reveal --revoke zendesk:1\` ends it sooner.\n`,
    );
  });

  test("ruling F-3: a reveal approved while the guard is out of date says it applies after the rebuild", async () => {
    const f = fake({
      "session.declareKind": () => ({}),
      "guard.reveal": () => ({
        revealed: true,
        itemId: "zendesk:1",
        expiresAt: EXPIRES,
        appliesAfterRebuild: true,
      }),
    });
    const o = io();
    expect(await runGuardWithClient(["reveal", "zendesk:1"], f.client, o.io)).toBe(0);
    expect(o.out.at(-1)).toBe(
      "The guard is rebuilding its fingerprints: the reveal takes effect once the rebuild finishes (`nimbus guard status`).\n",
    );
  });

  test("without --for the gateway's default applies", async () => {
    const f = fake({
      "session.declareKind": () => ({}),
      "guard.reveal": () => ({ revealed: true, itemId: "zendesk:1", expiresAt: EXPIRES }),
    });
    await runGuardWithClient(["reveal", "zendesk:1"], f.client, io().io);
    expect(f.params[1]).toEqual({ itemId: "zendesk:1" });
  });

  test("a decline, an unanswered prompt, a non-person answer and a late approval exit 1 and say so", async () => {
    for (const [reason, line] of [
      ["declined", "nimbus: reveal declined; nothing was revealed\n"],
      ["no_answer", `nimbus: ${NO_ANSWER_LINE}\n`],
      [
        "not_a_person",
        "nimbus: only a person at a terminal can approve a reveal, and this answer did not come from one; nothing was revealed\n",
      ],
      [
        "expired",
        "nimbus: the reveal's time ran out before it was approved; nothing was revealed\n",
      ],
    ] as const) {
      const f = fake({
        "session.declareKind": () => ({}),
        "guard.reveal": () => ({ revealed: false, itemId: "zendesk:1", reason }),
      });
      const o = io();
      expect(await runGuardWithClient(["reveal", "zendesk:1"], f.client, o.io)).toBe(1);
      expect(o.err.join("")).toBe(line);
      expect(o.out).toEqual([]);
    }
  });

  test("--list prints each reveal's end in local time, or none; --json the document", async () => {
    const list = { reveals: [{ itemId: "zendesk:1", expiresAt: EXPIRES, revealedAt: 1 }] };
    const f = fake({ "session.declareKind": () => ({}), "guard.revealList": () => list });
    const o = io();
    expect(await runGuardWithClient(["reveal", "--list"], f.client, o.io)).toBe(0);
    expect(o.out.join("")).toBe(`zendesk:1  until ${new Date(EXPIRES).toLocaleString()}\n`);
    expect(f.subscribed("consent.request")).toBe(false);
    const j = io();
    await runGuardWithClient(["reveal", "--list", "--json"], f.client, j.io);
    expect(JSON.parse(j.out.join(""))).toEqual(list);
    const none = fake({
      "session.declareKind": () => ({}),
      "guard.revealList": () => ({ reveals: [] }),
    });
    const n = io();
    await runGuardWithClient(["reveal", "--list"], none.client, n.io);
    expect(n.out.join("")).toBe("No active reveals.\n");
  });

  test("--revoke ends a reveal with no prompt", async () => {
    for (const [revoked, text] of [
      [true, "Revoked the reveal of zendesk:1.\n"],
      [false, "No active reveal for zendesk:1.\n"],
    ] as const) {
      const f = fake({
        "session.declareKind": () => ({}),
        "guard.revealRevoke": () => ({ revoked }),
      });
      const o = io();
      expect(await runGuardWithClient(["reveal", "--revoke", "zendesk:1"], f.client, o.io)).toBe(0);
      expect(f.params[1]).toEqual({ itemId: "zendesk:1" });
      expect(f.subscribed("consent.request")).toBe(false);
      expect(o.out.join("")).toBe(text);
    }
  });

  describe("through runGuard", () => {
    let saved: typeof process.exitCode;
    beforeEach(() => {
      saved = process.exitCode;
      process.exitCode = 0;
    });
    afterEach(() => {
      process.exitCode = saved;
    });

    test("with no interactive terminal it prints the owner-terminal refusal, exits 2 and never connects", async () => {
      for (const tty of [
        { stdin: false, stdout: false },
        { stdin: true, stdout: false },
        { stdin: false, stdout: true },
      ]) {
        process.exitCode = 0;
        let connected = false;
        const o = io();
        await runGuard(["reveal", "zendesk:1"], {
          withIpc: () => {
            connected = true;
            return Promise.reject(new Error("unexpected"));
          },
          io: o.io,
          tty,
        });
        expect(connected).toBe(false);
        expect(o.err.join("")).toBe(
          "nimbus guard reveal needs an interactive terminal for owner approval\nNothing was sent to the gateway.\n",
        );
        expect(o.err.join("")).toStartWith(ownerTerminalRefusal("nimbus guard reveal"));
        expect(process.exitCode).toBe(2);
      }
    });

    test("--list and --revoke need no terminal; reveal at a terminal connects", async () => {
      const noTty = { stdin: false, stdout: false };
      for (const argv of [
        ["reveal", "--list"],
        ["reveal", "--revoke", "zendesk:1"],
      ]) {
        const f = fake({
          "session.declareKind": () => ({}),
          "guard.revealList": () => ({ reveals: [] }),
          "guard.revealRevoke": () => ({ revoked: true }),
        });
        await runGuard(argv, { withIpc: (fn) => fn(f.client), io: io().io, tty: noTty });
        expect(process.exitCode).toBe(0);
      }
      const f = fake({
        "session.declareKind": () => ({}),
        "guard.reveal": () => ({ revealed: false, itemId: "zendesk:1", reason: "declined" }),
      });
      await runGuard(["reveal", "zendesk:1"], {
        withIpc: (fn) => fn(f.client),
        io: io().io,
        tty: { stdin: true, stdout: true },
      });
      expect(f.calls).toContain("guard.reveal");
      expect(process.exitCode).toBe(1);
    });

    test("bad reveal arguments print usage and exit 2 without connecting", async () => {
      for (const argv of [
        ["reveal"],
        ["reveal", "--for", "1h"],
        ["reveal", "zendesk:1", "--for"],
        ["reveal", "zendesk:1", "--for", "25h"],
        ["reveal", "zendesk:1", "--for", "1d"],
        ["reveal", "zendesk:1", "--yes"],
        ["reveal", "zendesk:1", "--for", "1h", "--yes"],
        ["reveal", "--list", "zendesk:1"],
        ["reveal", "--revoke"],
        ["reveal", "--revoke", "a", "b"],
      ]) {
        process.exitCode = 0;
        let connected = false;
        const o = io();
        await runGuard(argv, {
          withIpc: () => {
            connected = true;
            return Promise.reject(new Error("unexpected"));
          },
          io: o.io,
          tty: { stdin: true, stdout: true },
        });
        expect(connected).toBe(false);
        expect(o.err.join("")).toContain(
          "nimbus guard reveal <item-id> [--for <30m|1h|24h|minutes>]",
        );
        expect(process.exitCode).toBe(2);
      }
    });
  });
});
