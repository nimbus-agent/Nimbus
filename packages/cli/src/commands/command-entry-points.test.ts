import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { clearFixture, FAKE_SOCKET_PATH, setFixture } from "../../test/helpers/cli-mocks.ts";
import { createStreamCapture } from "../../test/helpers/stream-capture.ts";

// Imported AFTER cli-mocks, so the gateway state and IPC client are the in-process fakes.
const { CliExit } = await import("../lib/cli-exit.ts");
const { runIacCmd } = await import("./iac.ts");
const { runTeamSchedule } = await import("./team-schedule.ts");
const { runSecurityTriageCommand, TRIAGE_TTY_REFUSAL } = await import("./security-triage.ts");
const { runFlagsCommand } = await import("./flags.ts");
const { runCausesCommand } = await import("./incident-causes.ts");
const { runPostmortemCommand } = await import("./incident-postmortem.ts");
const { runRunbookCommand } = await import("./incident-runbook.ts");
const { runUpdateCommand } = await import("./incident-update.ts");
const { runIncidentCommand } = await import("./incident.ts");
const { runOncallHandoff } = await import("./oncall-handoff.ts");
const { runOncallNow } = await import("./oncall-now.ts");
const { runScheduleCmd } = await import("./schedule.ts");
const { runServicesCommand } = await import("./services.ts");
const { runStatuspageCommand } = await import("./statuspage.ts");

const { stdoutChunks, stderrChunks, install, restore } = createStreamCapture();

/** A running gateway that refuses every method, with terminal control bytes in the reason. */
function refusingGateway(methods: string[]): void {
  setFixture({
    gatewayState: { socketPath: FAKE_SOCKET_PATH },
    ipcClient: {
      call: async (method: string): Promise<unknown> => {
        methods.push(method);
        throw new Error("refused\u001b[2J by the gateway");
      },
      connect: async (): Promise<void> => {},
      disconnect: async (): Promise<void> => {},
      onNotification: (): void => {},
    },
  });
}

async function exitCodeOf(run: Promise<void>): Promise<number> {
  try {
    await run;
    return 0;
  } catch (e) {
    if (e instanceof CliExit) return e.code;
    throw e;
  }
}

interface EntryPoint {
  readonly name: string;
  readonly run: (argv: string[]) => Promise<void>;
  readonly argv: string[];
  readonly badArgv: string[];
  readonly usageExit: number;
}

const ENTRY_POINTS: readonly EntryPoint[] = [
  {
    name: "nimbus flags list",
    run: runFlagsCommand,
    argv: ["list"],
    badArgv: ["nope"],
    usageExit: 1,
  },
  {
    name: "nimbus incident causes",
    run: runCausesCommand,
    argv: [],
    badArgv: ["--nope"],
    usageExit: 1,
  },
  {
    name: "nimbus incident postmortem",
    run: runPostmortemCommand,
    argv: ["INC1"],
    badArgv: [],
    usageExit: 1,
  },
  {
    name: "nimbus incident runbook",
    run: runRunbookCommand,
    argv: ["INC1"],
    badArgv: [],
    usageExit: 1,
  },
  {
    name: "nimbus incident update",
    run: runUpdateCommand,
    argv: ["INC1"],
    badArgv: [],
    usageExit: 1,
  },
  {
    name: "nimbus oncall handoff",
    run: runOncallHandoff,
    argv: [],
    badArgv: ["--nope"],
    usageExit: 1,
  },
  { name: "nimbus oncall now", run: runOncallNow, argv: [], badArgv: ["--nope"], usageExit: 1 },
  { name: "nimbus schedule", run: runScheduleCmd, argv: ["list"], badArgv: ["nope"], usageExit: 2 },
  {
    name: "nimbus services",
    run: runServicesCommand,
    argv: ["list"],
    badArgv: ["nope"],
    usageExit: 1,
  },
  {
    name: "nimbus statuspage",
    run: runStatuspageCommand,
    argv: ["draft"],
    badArgv: ["nope"],
    usageExit: 1,
  },
  {
    name: "nimbus incident",
    run: runIncidentCommand,
    argv: ["list"],
    badArgv: ["nope"],
    usageExit: 1,
  },
  {
    name: "nimbus iac drift",
    run: (argv) => runIacCmd(argv),
    argv: ["drift", "--latest"],
    badArgv: ["nope"],
    usageExit: 2,
  },
];

describe("command entry points", () => {
  beforeEach(() => {
    stdoutChunks.length = 0;
    stderrChunks.length = 0;
    install();
  });
  afterEach(() => {
    restore();
    clearFixture();
  });

  for (const entry of ENTRY_POINTS) {
    test(`${entry.name}: a usage error goes to stderr and calls nothing`, async () => {
      const methods: string[] = [];
      refusingGateway(methods);
      expect(await exitCodeOf(entry.run(entry.badArgv))).toBe(entry.usageExit);
      expect(stderrChunks.join("").toLowerCase()).toContain("usage:");
      expect(stdoutChunks).toEqual([]);
      expect(methods).toEqual([]);
    });

    test(`${entry.name}: a gateway refusal reaches stderr without control bytes and exits 1`, async () => {
      const methods: string[] = [];
      refusingGateway(methods);
      expect(await exitCodeOf(entry.run(entry.argv))).toBe(1);
      expect(methods.length).toBeGreaterThan(0);
      expect(stderrChunks.join("")).toContain("by the gateway");
      expect(stderrChunks.join("")).not.toContain("\u001b[2J");
      expect(stdoutChunks).toEqual([]);
    });
  }
});

/** These report through `process.exitCode` or a returned code rather than by throwing `CliExit`. */
describe("command entry points that return their exit code", () => {
  const before = process.exitCode;
  beforeEach(() => {
    stdoutChunks.length = 0;
    stderrChunks.length = 0;
    process.exitCode = 0;
    install();
  });
  afterEach(() => {
    restore();
    clearFixture();
    process.exitCode = before ?? 0;
  });

  test("nimbus team schedule refuses a peer-less call without asking the peer", async () => {
    const methods: string[] = [];
    refusingGateway(methods);
    await runTeamSchedule([]);
    expect(process.exitCode).not.toBe(0);
    expect(methods.filter((m) => m.startsWith("federation."))).toEqual([]);
    expect(stderrChunks.join("").toLowerCase()).toContain("usage:");
  });

  test("nimbus security triage with a bad finding argument is a usage error", async () => {
    const methods: string[] = [];
    refusingGateway(methods);
    expect(await runSecurityTriageCommand([])).toBe(2);
    expect(methods).toEqual([]);
    expect(stderrChunks.join("")).toContain("Usage: nimbus security triage <finding>");
  });

  test("nimbus security triage without a terminal calls nothing", async () => {
    const methods: string[] = [];
    refusingGateway(methods);
    const tty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
    try {
      expect(await runSecurityTriageCommand(["f1", "resolve"])).toBe(2);
    } finally {
      if (tty === undefined) Reflect.deleteProperty(process.stdin, "isTTY");
      else Object.defineProperty(process.stdin, "isTTY", tty);
    }
    expect(methods).toEqual([]);
    expect(stderrChunks.join("")).toContain(TRIAGE_TTY_REFUSAL);
    expect(stdoutChunks).toEqual([]);
  });
});
