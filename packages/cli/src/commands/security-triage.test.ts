import { describe, expect, test } from "bun:test";

import {
  parseTriageArgs,
  runTriageWith,
  TRIAGE_TTY_REFUSAL,
  TRIAGE_USAGE,
  TRIAGE_YES_REFUSAL,
  type TriageArgs,
} from "./security-triage.ts";

const TTY = { stdin: true, stdout: true };

function sink() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, sink: { out: (s: string) => out.push(s), err: (s: string) => err.push(s) } };
}

function client(reply: unknown | ((m: string) => unknown)) {
  const calls: { method: string; params: unknown }[] = [];
  return {
    calls,
    c: {
      call: async <T>(method: string, params?: unknown): Promise<T> => {
        calls.push({ method, params });
        const r = typeof reply === "function" ? (reply as (m: string) => unknown)(method) : reply;
        if (r instanceof Error) throw r;
        return r as T;
      },
    },
  };
}

function parsed(argv: string[]): TriageArgs {
  const a = parseTriageArgs(argv);
  if ("error" in a) throw new Error(a.error);
  return a;
}

describe("parseTriageArgs", () => {
  test("a finding, a verb and every flag", () => {
    expect(
      parsed([
        "gitguardian:77",
        "resolve",
        "--revoked",
        "yes",
        "--note",
        "rotated in vault",
        "--json",
      ]),
    ).toEqual({
      finding: "gitguardian:77",
      verb: "resolve",
      revoked: true,
      note: "rotated in vault",
      json: true,
    });
    expect(parsed(["sonarqube:HS-1", "review", "--resolution", "acknowledged"])).toEqual({
      finding: "sonarqube:HS-1",
      verb: "review",
      resolution: "acknowledged",
      json: false,
    });
    expect(parsed(["semgrep:abc", "suppress", "--reason", "false_positive"])).toMatchObject({
      reason: "false_positive",
    });
    expect(parsed(["gitguardian:77", "resolve", "--revoked", "no"])).toMatchObject({
      revoked: false,
    });
    // An empty note is passed through: the gateway refuses it, with its reason.
    expect(parsed(["semgrep:abc", "review", "--note", ""])).toMatchObject({ note: "" });
  });

  test("usage errors: a missing finding or verb, an unknown verb or flag, a repeat, a bad value", () => {
    const bad = [
      [],
      ["semgrep:abc"],
      ["semgrep:abc", "ignore"],
      ["semgrep:abc", "review", "--force"],
      ["semgrep:abc", "review", "--reason"],
      ["semgrep:abc", "review", "--note", "a", "--note", "b"],
      ["semgrep:abc", "review", "--revoked", "maybe"],
      ["semgrep:abc", "review", "--resolution", "SAFE"],
      ["semgrep:abc", "review", "extra"],
      ["--json", "review"],
    ];
    for (const argv of bad) {
      const a = parseTriageArgs(argv);
      expect("error" in a, argv.join(" ")).toBe(true);
    }
  });

  test("--yes, -y and a scripted consent source are refused: a person approves each triage", () => {
    for (const flag of [
      "--yes",
      "-y",
      "--script-consent-source=allow",
      "--script-consent-source",
    ]) {
      expect(parseTriageArgs(["semgrep:abc", "review", flag])).toEqual({
        error: TRIAGE_YES_REFUSAL,
      });
    }
  });
});

describe("runTriageWith", () => {
  test("no terminal: refused before the gateway is called", async () => {
    const s = sink();
    const k = client({});
    for (const tty of [
      { stdin: false, stdout: true },
      { stdin: true, stdout: false },
    ]) {
      expect(await runTriageWith(k.c, parsed(["semgrep:abc", "review"]), s.sink, tty)).toBe(2);
    }
    expect(k.calls).toEqual([]);
    expect(s.err.join("")).toContain(TRIAGE_TTY_REFUSAL);
  });

  test("declares the cli kind, then sends the triage with exactly the flags given", async () => {
    const s = sink();
    const k = client((m: string) =>
      m === "security.triage"
        ? {
            outcome: "executed",
            finding: "gitguardian:77",
            actionType: "gitguardian.incident.set_status",
          }
        : {},
    );
    const code = await runTriageWith(
      k.c,
      parsed(["gitguardian:77", "resolve", "--revoked", "no", "--note", "rotated"]),
      s.sink,
      TTY,
    );
    expect(code).toBe(0);
    expect(k.calls).toEqual([
      { method: "session.declareKind", params: { kind: "cli" } },
      {
        method: "security.triage",
        params: { finding: "gitguardian:77", verb: "resolve", revoked: false, note: "rotated" },
      },
    ]);
    expect(s.out.join("")).toContain("Done: gitguardian.incident.set_status on gitguardian:77.");
  });

  test("GitGuardian's partial outcome is printed: the status changed, the note did not", async () => {
    const s = sink();
    const k = client({
      outcome: "executed",
      finding: "gitguardian:77",
      actionType: "gitguardian.incident.set_status",
      partial: "failed: 403",
    });
    expect(
      await runTriageWith(k.c, parsed(["gitguardian:77", "reopen", "--note", "x"]), s.sink, TTY),
    ).toBe(0);
    expect(s.err.join("")).toContain(
      "The status changed, but the note was not posted (failed: 403).",
    );
  });

  test("a rejection and a refusal exit 1 and say why, stripped for the terminal", async () => {
    const rejected = sink();
    expect(
      await runTriageWith(
        client({
          outcome: "rejected",
          finding: "semgrep:abc",
          actionType: "semgrep.finding.triage",
          reason: "declined\u001b[2J",
        }).c,
        parsed(["semgrep:abc", "review"]),
        rejected.sink,
        TTY,
      ),
    ).toBe(1);
    expect(rejected.err.join("")).toBe("Not sent: declined[2J\n");
    const refused = sink();
    expect(
      await runTriageWith(
        client({
          outcome: "refused",
          finding: "snyk:S1",
          actionType: null,
          reason: "snyk:S1 is not a finding Nimbus can triage",
        }).c,
        parsed(["snyk:S1", "suppress"]),
        refused.sink,
        TTY,
      ),
    ).toBe(1);
    expect(refused.err.join("")).toBe(
      "Refused (nothing was sent): snyk:S1 is not a finding Nimbus can triage\n",
    );
  });

  test("--json prints the reply as is; the exit code follows the outcome", async () => {
    const s = sink();
    const reply = { outcome: "refused", finding: "x", actionType: null, reason: "no" };
    expect(
      await runTriageWith(client(reply).c, parsed(["x", "review", "--json"]), s.sink, TTY),
    ).toBe(1);
    expect(JSON.parse(s.out.join(""))).toEqual(reply);
  });

  test("a gateway error exits 1 with its message", async () => {
    const s = sink();
    const k = client((m: string) =>
      m === "security.triage" ? new Error("ERR_SECURITY_TRIAGE_UNAVAILABLE: none") : {},
    );
    expect(await runTriageWith(k.c, parsed(["semgrep:abc", "review"]), s.sink, TTY)).toBe(1);
    expect(s.err.join("")).toContain("ERR_SECURITY_TRIAGE_UNAVAILABLE: none");
  });

  test("the usage names every verb and flag", () => {
    for (const word of ["suppress", "review", "resolve", "reopen", "--reason", "--resolution"]) {
      expect(TRIAGE_USAGE).toContain(word);
    }
    expect(TRIAGE_USAGE).toContain("--revoked yes|no");
  });
});
