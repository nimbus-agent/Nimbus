import { describe, expect, test } from "bun:test";
import { createStreamCapture } from "../../test/helpers/stream-capture.ts";
import { CliExit } from "../lib/cli-exit.ts";
import { runOncallCommand } from "./oncall.ts";
import {
  ONCALL_HANDOFF_USAGE,
  type OncallHandoffIpc,
  runOncallHandoff,
  runOncallHandoffWith,
} from "./oncall-handoff.ts";
import { result } from "./testing/oncall-handoff.test-helpers.ts";

function fake(r: unknown): OncallHandoffIpc & { calls: [string, unknown][] } {
  const calls: [string, unknown][] = [];
  return {
    calls,
    async call(method, params) {
      calls.push([method, params]);
      if (r instanceof Error) throw r;
      return r;
    },
  };
}

function sink() {
  const s = { out: "", err: "" };
  return {
    s,
    sink: {
      out: (x: string) => {
        s.out += x;
      },
      err: (x: string) => {
        s.err += x;
      },
    },
  };
}

describe("runOncallHandoffWith", () => {
  test("sends only the given params, prints the brief, exits 0", async () => {
    const ipc = fake(result());
    const { s, sink: k } = sink();
    const code = await runOncallHandoffWith(
      ipc,
      { json: false, since: "-12h", until: "-1h", service: "checkout" },
      k,
    );
    expect(code).toBe(0);
    expect(ipc.calls).toEqual([
      ["session.declareKind", { kind: "cli" }],
      ["oncall.handoff", { since: "-12h", until: "-1h", service: "checkout" }],
    ]);
    expect(s.out).toContain("## Gaps");
    const bare = fake(result());
    await runOncallHandoffWith(bare, { json: false }, sink().sink);
    expect(bare.calls).toEqual([
      ["session.declareKind", { kind: "cli" }],
      ["oncall.handoff", {}],
    ]);
  });

  test("--json prints the result verbatim; no_match exits 1 in both modes", async () => {
    const r = result();
    const j = sink();
    expect(await runOncallHandoffWith(fake(r), { json: true }, j.sink)).toBe(0);
    expect(j.s.out).toBe(`${JSON.stringify(r)}\n`);

    const nm = result({ status: "no_match", service: "zzz", known: ["checkout", "billing"] });
    const jn = sink();
    expect(await runOncallHandoffWith(fake(nm), { json: true, service: "zzz" }, jn.sink)).toBe(1);
    const tn = sink();
    expect(await runOncallHandoffWith(fake(nm), { json: false, service: "zzz" }, tn.sink)).toBe(1);
    expect(tn.s.err).toContain('No configured service matches "zzz"');
    expect(tn.s.err).toContain("checkout, billing");
    const none = result({ status: "no_match", service: "zzz", known: [] });
    const tk = sink();
    await runOncallHandoffWith(fake(none), { json: false }, tk.sink);
    expect(tk.s.err).not.toContain("Configured services");
  });

  test("an IPC error prints {error} in json and the message otherwise, exit 1", async () => {
    const j = sink();
    expect(await runOncallHandoffWith(fake(new Error("boom")), { json: true }, j.sink)).toBe(1);
    expect(j.s.out).toBe('{"error":"boom"}\n');
    const t = sink();
    expect(await runOncallHandoffWith(fake(new Error("boom")), { json: false }, t.sink)).toBe(1);
    expect(t.s.err).toBe("boom\n");
    const n = sink();
    expect(await runOncallHandoffWith(fake("x" as never), { json: false }, n.sink)).toBe(1);
  });
});

describe("runOncallHandoff", () => {
  test("a bad argument prints the usage and exits 1 before touching the gateway", async () => {
    const orig = process.stderr.write.bind(process.stderr);
    let seen = "";
    process.stderr.write = ((c: string | Uint8Array) => {
      seen += String(c);
      return true;
    }) as typeof process.stderr.write;
    try {
      const err = await runOncallHandoff(["--bogus"]).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(CliExit);
      expect((err as CliExit).code).toBe(1);
    } finally {
      process.stderr.write = orig;
    }
    expect(seen).toContain(ONCALL_HANDOFF_USAGE);
  });

  test("--help prints the help and does not touch the gateway", async () => {
    const orig = process.stdout.write.bind(process.stdout);
    let seen = "";
    process.stdout.write = ((c: string | Uint8Array) => {
      seen += String(c);
      return true;
    }) as typeof process.stdout.write;
    try {
      await runOncallHandoff(["--help"]);
    } finally {
      process.stdout.write = orig;
    }
    expect(seen).toContain("Reads the local index only");
  });
});

describe("runOncallCommand handoff dispatch", () => {
  test("`handoff --bogus` never reaches the incident flag parser", async () => {
    const cap = createStreamCapture();
    cap.install();
    let thrown: unknown;
    try {
      await runOncallCommand(["handoff", "--bogus"]);
    } catch (e) {
      thrown = e;
    } finally {
      cap.restore();
    }
    expect(thrown).toBeInstanceOf(CliExit);
    expect(cap.stderrChunks.join("")).toContain("Usage: nimbus oncall handoff");
  });
});
