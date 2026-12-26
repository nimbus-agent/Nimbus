/**
 * BUG-03: `nimbus prove --since <dur>` used to make a SECOND, unwindowed `egress.proveWindow` call
 * whenever the window held egress, printing the headline twice and listing the oldest 1000 rows of
 * the whole ledger. The window is now asked once and answers both the headline and the rows.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { clearFixture, FAKE_SOCKET_PATH, setFixture } from "../../test/helpers/cli-mocks.ts";
import { captureOutput } from "../../test/helpers/cli-output.ts";
import { createMockIpcClient } from "../../test/helpers/mock-ipc-client.ts";

const { runProve } = await import("./prove.ts");

const COVERED = {
  coverage: { mcp: "per-call", task: "per-call", session: "none", sync: "none" },
  indeterminate: false,
};
const UNCOVERED = {
  coverage: { mcp: "none", task: "none", session: "none", sync: "none" },
  indeterminate: true,
};
const ROW = {
  timestamp: 1700000000000,
  destination: "email",
  method: "email.send",
  resultStatus: "authorized",
};

const out = captureOutput();
afterAll(() => {
  out.restore();
});

function wired(responses: unknown[]): ReturnType<typeof createMockIpcClient> {
  const ipc = createMockIpcClient(responses);
  setFixture({
    gatewayState: { socketPath: FAKE_SOCKET_PATH },
    ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
  });
  return ipc;
}

describe("runProve --since (no query)", () => {
  beforeEach(() => {
    out.reset();
    process.exitCode = 0;
  });
  afterEach(() => {
    clearFixture();
    process.exitCode = 0;
  });

  it("asks for the window once, with since and until, and prints the headline once", async () => {
    const ipc = wired([
      {
        rows: [ROW],
        rowsTotal: 1,
        rowsTruncated: false,
        completeness: { ...COVERED, outboundEgressEvents: 1 },
        verify: { ok: true },
      },
    ]);
    await runProve(["--since", "7d"]);
    expect(ipc.calls.map((c) => c.method)).toEqual(["egress.proveWindow"]);
    const params = ipc.calls[0]?.params as { since?: number; until?: number } | undefined;
    expect(typeof params?.since).toBe("number");
    expect(typeof params?.until).toBe("number");
    expect(out.stdout.split("outbound egress events").length - 1).toBe(1);
    expect(out.stdout).toContain("outbound egress events in this window");
    expect(out.stdout).not.toContain("during this query");
    expect(out.stdout).toContain("email.send");
  });

  it("an indeterminate window prints its headline once, names why, and exits 1", async () => {
    const ipc = wired([
      {
        rows: [ROW],
        completeness: { ...UNCOVERED, outboundEgressEvents: 1 },
        verify: { ok: true },
      },
    ]);
    await runProve(["--since", "7d"]);
    expect(ipc.calls).toHaveLength(1);
    expect(out.stdout.split("indeterminate").length - 1).toBe(1);
    expect(out.stdout).toContain("no readable boot marker at or before the start of this window");
    expect(process.exitCode).toBe(1);
  });

  it("a window that starts before the ledger does says when the ledger starts and what to run", async () => {
    wired([
      {
        rows: [ROW],
        completeness: {
          ...UNCOVERED,
          outboundEgressEvents: 1,
          firstBootMarkerAt: Date.UTC(2026, 11, 23, 19, 24, 58),
        },
        verify: { ok: true },
      },
    ]);
    await runProve(["--since", "7d"]);
    expect(out.stdout).toContain("indeterminate — cannot prove zero egress");
    expect(out.stdout).toContain(
      "this window starts before the ledger's first boot marker (2026-12-23 19:24:58 UTC)",
    );
    expect(out.stdout).toContain("nimbus egress");
    expect(process.exitCode).toBe(1);
  });

  it("with no query and no --since it reports the whole ledger, as nimbus egress does", async () => {
    // It used to ask for the window [now, now]: always 0, whatever the ledger held.
    const ipc = wired([
      {
        rows: [ROW],
        rowsTotal: 1,
        rowsTruncated: false,
        completeness: { ...COVERED, outboundEgressEvents: 1 },
        verify: { ok: true },
      },
    ]);
    await runProve([]);
    expect(ipc.calls.map((c) => c.method)).toEqual(["egress.proveWindow"]);
    // No `since` and no `until`: the gateway reads that as the whole ledger.
    expect(ipc.calls[0]?.params).toEqual({});
    expect(out.stdout).toContain(
      "outbound egress events in this window, in the covered classes: 1",
    );
    expect(out.stdout).toContain("email.send");
  });

  it("an empty query string is no query either", async () => {
    const ipc = wired([
      { rows: [], completeness: { ...COVERED, outboundEgressEvents: 0 }, verify: { ok: true } },
    ]);
    await runProve([""]);
    expect(ipc.calls.map((c) => c.method)).toEqual(["egress.proveWindow"]);
    expect(ipc.calls[0]?.params).toEqual({});
  });

  it("a marker row in the listing is labelled as not counted", async () => {
    wired([
      {
        rows: [
          { ...ROW, sourceType: "boot", method: "egress.boot" },
          { ...ROW, sourceType: "registry", method: "trust.feed" },
        ],
        rowsTotal: 2,
        rowsTruncated: false,
        completeness: { ...COVERED, outboundEgressEvents: 1 },
        verify: { ok: true },
      },
    ]);
    await runProve(["--since", "7d"]);
    const line = (method: string): string =>
      out.stdout.split("\n").find((l) => l.includes(method)) ?? "";
    expect(line("egress.boot")).toContain("marker, not counted");
    expect(line("egress.boot")).not.toContain("authorized");
    expect(line("trust.feed")).toContain("authorized");
    expect(line("trust.feed")).not.toContain("marker");
  });

  it("--json prints the gateway's reply and nothing else, with a query or without", async () => {
    const reply = {
      rows: [ROW],
      rowsTotal: 1,
      rowsTruncated: false,
      completeness: { ...COVERED, outboundEgressEvents: 1 },
      verify: { ok: true },
    };
    for (const args of [["--json"], ["--since", "7d", "--json"], ["--json", "what time is it"]]) {
      out.reset();
      const hasQuery = args.includes("what time is it");
      const ipc = wired(hasQuery ? [{}, reply] : [reply]);
      await runProve(args);
      // `--json` is a flag, never the query.
      expect(ipc.calls.map((c) => c.method)).toEqual(
        hasQuery ? ["agent.invoke", "egress.proveWindow"] : ["egress.proveWindow"],
      );
      expect(JSON.parse(out.stdout)).toEqual(reply);
      expect(out.stdout).not.toContain("outbound egress events");
      expect(process.exitCode).toBe(0);
    }
  });

  it("--json with a scripted consent decision keeps stdout to the reply: the decision line is on stderr", async () => {
    const reply = {
      rows: [],
      rowsTotal: 0,
      rowsTruncated: false,
      completeness: { ...COVERED, outboundEgressEvents: 0 },
      verify: { ok: true },
    };
    const dir = mkdtempSync(join(tmpdir(), "prove-json-consent-"));
    const source = join(dir, "decisions.jsonl");
    writeFileSync(source, '{"approved":false}\n', "utf8");
    const handlers = new Map<string, (params: unknown) => unknown>();
    const methods: string[] = [];
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        // The query raises one consent request while `agent.invoke` is pending, as the gateway does.
        call: async (method: string) => {
          methods.push(method);
          if (method === "agent.invoke") {
            await handlers.get("consent.request")?.({ requestId: "r1", prompt: "Send it?" });
            return {};
          }
          return method === "egress.proveWindow" ? reply : {};
        },
        onNotification: (event: string, handler: (params: unknown) => unknown) => {
          handlers.set(event, handler);
        },
        connect: () => {},
        disconnect: () => {},
      },
    });
    const written = { out: "", err: "" };
    const origOut = process.stdout.write.bind(process.stdout);
    const origErr = process.stderr.write.bind(process.stderr);
    const prevSource = process.env["NIMBUS_SCRIPT_CONSENT_SOURCE"];
    process.env["NIMBUS_SCRIPT_CONSENT_SOURCE"] = source;
    process.stdout.write = ((chunk: unknown) => {
      written.out += String(chunk);
      return true;
    }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: unknown) => {
      written.err += String(chunk);
      return true;
    }) as typeof process.stderr.write;
    try {
      await runProve(["--json", "send the report"]);
    } finally {
      process.stdout.write = origOut;
      process.stderr.write = origErr;
      if (prevSource === undefined) delete process.env["NIMBUS_SCRIPT_CONSENT_SOURCE"];
      else process.env["NIMBUS_SCRIPT_CONSENT_SOURCE"] = prevSource;
      rmSync(dir, { recursive: true, force: true });
    }
    expect(methods).toEqual(["agent.invoke", "consent.respond", "egress.proveWindow"]);
    expect(written.out).toBe("");
    expect(written.err).toContain("[scripted: reject]");
    expect(JSON.parse(out.stdout)).toEqual(reply);
  });

  it("--json keeps the text form's exit code: an unprovable window exits 1", async () => {
    const indeterminate = {
      rows: [],
      completeness: { ...UNCOVERED, outboundEgressEvents: 0 },
      verify: { ok: true },
    };
    wired([indeterminate]);
    await runProve(["--since", "7d", "--json"]);
    expect(JSON.parse(out.stdout)).toEqual(indeterminate);
    expect(process.exitCode).toBe(1);

    out.reset();
    process.exitCode = 0;
    const broken = {
      rows: [],
      completeness: { ...COVERED, outboundEgressEvents: 0 },
      verify: { ok: false, brokenAt: 3 },
    };
    wired([broken]);
    await runProve(["--json"]);
    expect(JSON.parse(out.stdout)).toEqual(broken);
    expect(process.exitCode).toBe(1);
  });

  it("--json with --receipt carries the receipt in the reply", async () => {
    const reply = {
      rows: [],
      completeness: { ...COVERED, outboundEgressEvents: 0 },
      verify: { ok: true },
      receipt: { digest: "abc123", sigB64: "c2ln", pubkeyB64: "k" },
    };
    const ipc = wired([reply]);
    await runProve(["--json", "--receipt"]);
    expect((ipc.calls[0]?.params as { sign?: boolean } | undefined)?.sign).toBe(true);
    expect((JSON.parse(out.stdout) as { receipt?: unknown }).receipt).toEqual(reply.receipt);
    expect(out.stdout).not.toContain("receipt: digest=");
  });

  it("--receipt asks the one windowed call to sign and prints the receipt", async () => {
    const ipc = wired([
      {
        rows: [ROW],
        completeness: { ...COVERED, outboundEgressEvents: 1 },
        verify: { ok: true },
        receipt: { digest: "abc123", sigB64: "c2lnbmF0dXJlLXNpZ25hdHVyZQ==", pubkeyB64: "k" },
      },
    ]);
    await runProve(["--since", "1d", "--receipt"]);
    expect(ipc.calls).toHaveLength(1);
    expect((ipc.calls[0]?.params as { sign?: boolean } | undefined)?.sign).toBe(true);
    expect(out.stdout).toContain("receipt: digest=abc123");
  });

  it("--receipt prints the receipt for a zero-egress window too (that is the proof)", async () => {
    wired([
      {
        rows: [],
        completeness: { ...COVERED, outboundEgressEvents: 0 },
        verify: { ok: true },
        receipt: { digest: "zero000", sigB64: "c2lnbmF0dXJlLXNpZ25hdHVyZQ==", pubkeyB64: "k" },
      },
    ]);
    await runProve(["--since", "1d", "--receipt"]);
    expect(out.stdout).toContain("in the covered classes: 0");
    expect(out.stdout).toContain("receipt: digest=zero000");
    expect(out.stdout).not.toContain("showing the oldest");
  });
});
