import { afterEach, describe, expect, it } from "bun:test";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type PanicClient,
  type PanicIo,
  parsePanicArgs,
  REAL_PANIC_FILES,
  runPanicWithIo,
} from "./panic.ts";

const SECRET = "s3cr3t-cli-panic-sentinel-0xBEEF";

const COUNTS = {
  lan_stop: 1,
  chatops_stop: 0,
  http_bearers: 2,
  delegations: 1,
  federation_grants: 3,
  lan_pairings: 1,
  identity_key: 1,
  signing_keys: 2,
};

const PEERS = [{ peerId: "peer:a", name: "laptop", fingerprint: "ab".repeat(16) }];
const ROTATION = [
  {
    source: "connector",
    service: "github",
    credential: "personal access token",
    rotateAt: "https://github.com/settings/tokens",
  },
];

/** A plan as the gateway answers it, plus a field the CLI must never print (seeded secret). */
const SELF_FP = "ef".repeat(16);
const PLAN = {
  counts: COUNTS,
  peers: PEERS,
  policyAnchor: true,
  selfFingerprint: SELF_FP,
  rotation: ROTATION,
  leak: SECRET,
};

/** This machine's identity fingerprint from BEFORE the run (the key its peers still trust). */
const OLD_SELF_FP = "0a".repeat(16);

function runResult(anyFailed = false) {
  return {
    runId: "run-1",
    steps: Object.entries(COUNTS).map(([step, count]) => ({
      step,
      outcome: anyFailed && step === "lan_stop" ? "failed" : count > 0 ? "done" : "nothing_to_do",
      count,
      ...(anyFailed && step === "lan_stop" ? { error: "stop failed" } : {}),
    })),
    counts: COUNTS,
    peers: PEERS,
    selfFingerprint: OLD_SELF_FP,
    anyFailed,
    summaryAudited: true,
    restore: ["Set a new HTTP write token: `nimbus vault set http_api.deployment_token`."],
    rotation: ROTATION,
    shareOldFingerprint: "cd".repeat(16),
    notes: ["the identity key takes effect at the next gateway start"],
    vaultValue: SECRET,
  };
}

type Call = { method: string; params: unknown };

function fakeIo(
  opts: {
    tty?: boolean;
    answers?: string[];
    state?: boolean;
    startOk?: boolean;
    reply?: (method: string) => unknown;
    connectFails?: boolean;
  } = {},
) {
  const calls: Call[] = [];
  const asked: string[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const answers = [...(opts.answers ?? [])];
  let running = opts.state ?? true;
  let exitCode = 0;
  let started = 0;
  let connected = 0;
  let disconnected = 0;
  const client: PanicClient = {
    connect: async () => {
      connected++;
      if (opts.connectFails === true) throw new Error("connect ECONNREFUSED");
    },
    disconnect: async () => {
      disconnected++;
    },
    call: async <T>(method: string, params?: unknown): Promise<T> => {
      calls.push({ method, params });
      if (method === "session.declareKind") return {} as T;
      const r = opts.reply?.(method) ?? (method === "panic.plan" ? PLAN : runResult());
      if (r instanceof Error) throw r;
      return r as T;
    },
  };
  const io: PanicIo = {
    isTty: opts.tty ?? false,
    ask: async (q) => {
      asked.push(q);
      const a = answers.shift();
      if (a === undefined) throw new Error("unexpected question");
      return a;
    },
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    setExitCode: (n) => {
      exitCode = n;
    },
    readState: async () => (running ? { socketPath: "sock" } : undefined),
    makeClient: () => client,
    startGateway: async () => {
      started++;
      if (opts.startOk === true) running = true;
      return opts.startOk === true;
    },
    files: REAL_PANIC_FILES,
    demo: false,
  };
  return {
    io,
    calls,
    asked,
    out: () => out.join(""),
    err: () => err.join(""),
    exitCode: () => exitCode,
    started: () => started,
    connected: () => connected,
    disconnected: () => disconnected,
  };
}

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "nimbus-panic-cli-"));
  dirs.push(d);
  return d;
}

describe("parsePanicArgs", () => {
  it("parses each flag", () => {
    expect(parsePanicArgs([])).toEqual({
      plan: false,
      json: false,
      yes: false,
      force: false,
    });
    expect(parsePanicArgs(["--plan", "--json", "--out", "card.txt", "--force"])).toEqual({
      plan: true,
      json: true,
      yes: false,
      force: true,
      out: "card.txt",
    });
    expect(parsePanicArgs(["--yes"])).toMatchObject({ yes: true });
    expect(parsePanicArgs(["-y"])).toMatchObject({ yes: true });
  });

  it("refuses an unknown flag, --out without --plan or a value, and --force without --out", () => {
    expect(() => parsePanicArgs(["--bogus"])).toThrow("Usage: nimbus panic");
    expect(() => parsePanicArgs(["--out", "x"])).toThrow("--out only with --plan");
    expect(() => parsePanicArgs(["--plan", "--out"])).toThrow("Usage: nimbus panic");
    expect(() => parsePanicArgs(["--plan", "--force"])).toThrow("--force only with --out");
    expect(() => parsePanicArgs(["run"])).toThrow("Usage: nimbus panic");
  });
});

describe("nimbus panic (run)", () => {
  it("non-TTY without --yes: exit 2, no question, no gateway contact", async () => {
    const f = fakeIo({ tty: false });
    await runPanicWithIo([], f.io);
    expect(f.exitCode()).toBe(2);
    expect(f.err()).toContain("--yes");
    expect(f.asked).toEqual([]);
    expect(f.connected()).toBe(0);
    expect(f.calls).toEqual([]);
  });

  it("--yes declares kind cli first, then runs with the confirm word, without asking", async () => {
    const f = fakeIo({ tty: false });
    await runPanicWithIo(["--yes"], f.io);
    expect(f.calls.map((c) => c.method)).toEqual(["session.declareKind", "panic.run"]);
    expect(f.calls[0]?.params).toEqual({ kind: "cli" });
    expect(f.calls[1]?.params).toEqual({ confirm: "panic" });
    expect(f.asked).toEqual([]);
    expect(f.exitCode()).toBe(0);
    expect(f.disconnected()).toBe(1);
  });

  it("TTY: the typed word `panic` runs; anything else changes nothing", async () => {
    const yes = fakeIo({ tty: true, answers: ["panic"] });
    await runPanicWithIo([], yes.io);
    expect(yes.asked[0]).toContain("panic");
    expect(yes.calls.map((c) => c.method)).toContain("panic.run");

    const no = fakeIo({ tty: true, answers: ["y"] });
    await runPanicWithIo([], no.io);
    expect(no.calls).toEqual([]);
    expect(no.exitCode()).toBe(1);
    expect(no.err()).toContain("Nothing changed");
  });

  it("renders the step table, then rotation, then restore, then notes; no seeded secret", async () => {
    const f = fakeIo();
    await runPanicWithIo(["--yes"], f.io);
    const text = f.out();
    const iTable = text.indexOf("http_bearers");
    const iRot = text.indexOf("https://github.com/settings/tokens");
    const iRestore = text.indexOf("nimbus vault set http_api.deployment_token");
    const iNotes = text.indexOf("Notes:");
    expect(iTable).toBeGreaterThan(-1);
    expect(iRot).toBeGreaterThan(iTable);
    expect(iRestore).toBeGreaterThan(iRot);
    expect(iNotes).toBeGreaterThan(iRestore);
    expect(text).toContain("nimbus team revoke-peer");
    expect(text).toContain("ab".repeat(16));
    expect(text).toContain("cd".repeat(16));
    expect(text).not.toContain(SECRET);
    expect(f.err()).not.toContain(SECRET);
  });

  it("--json prints the PanicResult (known fields only, no seeded secret)", async () => {
    const f = fakeIo();
    await runPanicWithIo(["--yes", "--json"], f.io);
    const parsed = JSON.parse(f.out()) as Record<string, unknown>;
    const { vaultValue: _dropped, ...expected } = runResult();
    expect(parsed).toEqual(expected);
    expect(f.out()).not.toContain(SECRET);
  });

  it("prints this machine's OLD fingerprint for `nimbus team revoke-peer` on the other machines", async () => {
    const f = fakeIo();
    await runPanicWithIo(["--yes"], f.io);
    expect(f.out()).toContain(
      `This machine's old fingerprint (for \`nimbus team revoke-peer\` on your other machines): ${OLD_SELF_FP}`,
    );
    const none = fakeIo({
      reply: (m) => (m === "panic.run" ? { ...runResult(), selfFingerprint: null } : {}),
    });
    await runPanicWithIo(["--yes"], none.io);
    expect(none.out()).not.toContain("old fingerprint");
  });

  it("a failed step exits non-zero and says so", async () => {
    const f = fakeIo({ reply: (m) => (m === "panic.run" ? runResult(true) : undefined) });
    await runPanicWithIo(["--yes"], f.io);
    expect(f.exitCode()).toBe(1);
    expect(f.out()).toContain("SOME STEPS FAILED");
    expect(f.out()).toContain("stop failed");
  });

  it("a gateway refusal (ERR_PANIC_RUNNING) is printed and exits 1, always disconnecting", async () => {
    const f = fakeIo({
      reply: (m) =>
        m === "panic.run" ? new Error("ERR_PANIC_RUNNING: a panic run is already in progress") : {},
    });
    await runPanicWithIo(["--yes"], f.io);
    expect(f.exitCode()).toBe(1);
    expect(f.err()).toContain("already in progress");
    expect(f.disconnected()).toBe(1);
  });
});

describe("nimbus panic: a failed connection", () => {
  it("is reported with the command prefix, exits 1 and still disconnects", async () => {
    const f = fakeIo({ connectFails: true });
    await runPanicWithIo(["--yes"], f.io);
    expect(f.err()).toContain("nimbus panic: connect ECONNREFUSED");
    expect(f.exitCode()).toBe(1);
    expect(f.calls).toEqual([]);
    expect(f.disconnected()).toBe(1);
  });
});

describe("nimbus panic: gateway down", () => {
  it("non-TTY: prints how to start it and exits 1 without prompting or starting", async () => {
    const f = fakeIo({ tty: false, state: false });
    await runPanicWithIo(["--yes"], f.io);
    expect(f.exitCode()).toBe(1);
    expect(f.err()).toContain("nimbus start");
    expect(f.asked).toEqual([]);
    expect(f.started()).toBe(0);
  });

  it("TTY, answer no: prints how to start it and exits 1", async () => {
    const f = fakeIo({ tty: true, state: false, answers: ["n"] });
    await runPanicWithIo(["--plan"], f.io);
    expect(f.asked[0]).toContain("Start the gateway now? [y/N]");
    expect(f.started()).toBe(0);
    expect(f.exitCode()).toBe(1);
    expect(f.err()).toContain("nimbus start");
  });

  it("TTY, answer yes: starts it, then continues", async () => {
    const f = fakeIo({ tty: true, state: false, answers: ["y"], startOk: true });
    await runPanicWithIo(["--plan"], f.io);
    expect(f.started()).toBe(1);
    expect(f.calls.map((c) => c.method)).toEqual(["session.declareKind", "panic.plan"]);
    expect(f.exitCode()).toBe(0);
  });

  it("TTY, start fails: exits 1", async () => {
    const f = fakeIo({ tty: true, state: false, answers: ["yes"], startOk: false });
    await runPanicWithIo(["--plan"], f.io);
    expect(f.started()).toBe(1);
    expect(f.exitCode()).toBe(1);
    expect(f.calls).toEqual([]);
  });
});

describe("nimbus panic --plan", () => {
  it("asks nothing, needs no --yes in a non-TTY, prints the card with the freeze reminder", async () => {
    const f = fakeIo({ tty: false });
    await runPanicWithIo(["--plan"], f.io);
    expect(f.calls.map((c) => c.method)).toEqual(["session.declareKind", "panic.plan"]);
    const text = f.out();
    expect(text).toContain("nothing was changed");
    expect(text).toContain("federation_grants");
    expect(text).toContain("personal access token");
    expect(text).toContain("This machine is the org policy anchor");
    expect(text).toContain("nimbus team revoke-peer");
    expect(text).toContain(`This machine's fingerprint: ${SELF_FP}`);
    expect(text).toContain(`nimbus team revoke-peer ${SELF_FP}`);
    expect(text).not.toContain(SECRET);
    expect(f.exitCode()).toBe(0);
  });

  it("no identity yet: says so instead of a fingerprint", async () => {
    const f = fakeIo({
      reply: (m) => (m === "panic.plan" ? { ...PLAN, selfFingerprint: null } : {}),
    });
    await runPanicWithIo(["--plan"], f.io);
    expect(f.out()).toContain("no federation identity yet");
    expect(f.out()).not.toContain(SELF_FP);
  });

  it("no freeze reminder without an anchor", async () => {
    const f = fakeIo({
      reply: (m) => (m === "panic.plan" ? { ...PLAN, policyAnchor: false } : {}),
    });
    await runPanicWithIo(["--plan"], f.io);
    expect(f.out()).not.toContain("nimbus policy freeze");
  });

  it("--plan --json prints the inventory (known fields only)", async () => {
    const f = fakeIo();
    await runPanicWithIo(["--plan", "--json"], f.io);
    const { leak: _dropped, ...expected } = PLAN;
    expect(JSON.parse(f.out())).toEqual(expected);
  });

  it("--out writes the card and prints its path; refuses an existing file unless --force", async () => {
    const dir = tempDir();
    const file = join(dir, "card.txt");
    const f = fakeIo();
    await runPanicWithIo(["--plan", "--out", file], f.io);
    expect(f.exitCode()).toBe(0);
    expect(f.out()).toContain(file);
    const card = readFileSync(file, "utf8");
    expect(card).toContain("federation_grants");
    expect(card).not.toContain(SECRET);

    writeFileSync(file, "keep me");
    const again = fakeIo();
    await runPanicWithIo(["--plan", "--out", file], again.io);
    expect(again.exitCode()).toBe(2);
    expect(again.err()).toContain("--force");
    expect(again.calls).toEqual([]);
    expect(readFileSync(file, "utf8")).toBe("keep me");

    const forced = fakeIo();
    await runPanicWithIo(["--plan", "--out", file, "--force"], forced.io);
    expect(forced.exitCode()).toBe(0);
    expect(readFileSync(file, "utf8")).toContain("federation_grants");
  });

  it("--out writes the card owner-only (0600), on create and on --force alike", async () => {
    // Windows has no POSIX mode bits (Node reports 0o666 or 0o444 whatever is asked), so the mode
    // is asserted on POSIX only; the write path is the same on every platform.
    const dir = tempDir();
    const file = join(dir, "card.txt");
    await runPanicWithIo(["--plan", "--out", file], fakeIo().io);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    const replaced = join(dir, "loose.txt");
    writeFileSync(replaced, "old", { mode: 0o644 });
    await runPanicWithIo(["--plan", "--out", replaced, "--force"], fakeIo().io);
    expect(readFileSync(replaced, "utf8")).toContain("federation_grants");
    if (process.platform !== "win32") expect(statSync(replaced).mode & 0o777).toBe(0o600);
  });

  it("--out --force replaces a symlink at the path instead of writing through it", async () => {
    const dir = tempDir();
    const target = join(dir, "elsewhere.txt");
    writeFileSync(target, "untouched");
    const link = join(dir, "card.txt");
    try {
      symlinkSync(target, link);
    } catch {
      // Windows without the symlink privilege cannot create one; nothing to replace there.
      return;
    }
    await runPanicWithIo(["--plan", "--out", link, "--force"], fakeIo().io);
    expect(readFileSync(target, "utf8")).toBe("untouched");
    // One descriptor, opened without following a link (ELOOP on POSIX if the path is still one),
    // then checked and read through: no window between the check and the read.
    const fd = openSync(link, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      expect(fstatSync(fd).isFile()).toBe(true);
      expect(readFileSync(fd, "utf8")).toContain("federation_grants");
    } finally {
      closeSync(fd);
    }
  });

  it("--out into a missing directory fails with exit 1 and writes nothing", async () => {
    const file = join(tempDir(), "no", "such", "card.txt");
    const f = fakeIo();
    await runPanicWithIo(["--plan", "--out", file], f.io);
    expect(f.exitCode()).toBe(1);
    expect(existsSync(file)).toBe(false);
  });
});
