import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Readable } from "node:stream";
import { clearFixture, setFixture } from "../../test/helpers/cli-mocks.ts";
import { createMockIpcClient } from "../../test/helpers/mock-ipc-client.ts";
import { runExtensionRemove, setupExtensionTests } from "./testing/extension.test-helpers.ts";

const { out } = setupExtensionTests();

beforeEach(() => {
  Object.defineProperty(process.stdin, "isTTY", {
    configurable: true,
    writable: true,
    value: true,
  });
});

describe("runExtensionRemove", () => {
  const origIsTty = process.stdout.isTTY;
  const origStdinTty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");

  /** The remove offer needs both ends to be a terminal (attended). */
  function setStdinTty(value: boolean): void {
    Object.defineProperty(process.stdin, "isTTY", { configurable: true, value });
  }

  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    Object.defineProperty(process.stdout, "isTTY", {
      configurable: true,
      value: origIsTty,
    });
    if (origStdinTty === undefined) delete (process.stdin as { isTTY?: boolean }).isTTY;
    else Object.defineProperty(process.stdin, "isTTY", origStdinTty);
    clearFixture();
  });

  test("throws on missing id", async () => {
    const { client } = createMockIpcClient([]);
    await expect(runExtensionRemove(client, ["remove"], [])).rejects.toThrow(/extension remove/);
  });

  test("refuses to remove without --yes in non-TTY mode", async () => {
    Object.defineProperty(process.stdout, "isTTY", {
      configurable: true,
      value: false,
    });
    const { client } = createMockIpcClient([]);
    await expect(runExtensionRemove(client, ["remove", "my.ext"], ["my.ext"])).rejects.toThrow(
      /Refusing to remove without confirmation/,
    );
  });

  test("--yes happy path prints ok envelope", async () => {
    Object.defineProperty(process.stdout, "isTTY", {
      configurable: true,
      value: false,
    });
    const { client, calls } = createMockIpcClient([{ ok: true }]);
    await runExtensionRemove(client, ["remove", "my.ext", "--yes"], ["my.ext"]);
    expect(calls[0]?.method).toBe("extension.remove");
    expect(calls[0]?.params).toEqual({ id: "my.ext" });
  });

  test("propagates IPC errors with --yes", async () => {
    Object.defineProperty(process.stdout, "isTTY", {
      configurable: true,
      value: false,
    });
    const { client } = createMockIpcClient([new Error("remove failed")]);
    await expect(
      runExtensionRemove(client, ["remove", "my.ext", "--yes"], ["my.ext"]),
    ).rejects.toThrow(/remove failed/);
  });

  test("-y short flag also bypasses prompt", async () => {
    Object.defineProperty(process.stdout, "isTTY", {
      configurable: true,
      value: false,
    });
    const { client, calls } = createMockIpcClient([{ ok: true }]);
    await runExtensionRemove(client, ["remove", "x", "-y"], ["x"]);
    expect(calls).toHaveLength(1);
  });

  test("TTY mode with confirm-true completes removal", async () => {
    Object.defineProperty(process.stdout, "isTTY", {
      configurable: true,
      value: true,
    });
    setFixture({ clackAnswer: true });
    const { client, calls } = createMockIpcClient([{ ok: true }]);
    await runExtensionRemove(client, ["remove", "my.ext"], ["my.ext"]);
    expect(calls).toHaveLength(1);
  });

  test("TTY mode with confirm-false aborts removal (prints Cancelled)", async () => {
    Object.defineProperty(process.stdout, "isTTY", {
      configurable: true,
      value: true,
    });
    setFixture({ clackAnswer: false });
    const { client, calls } = createMockIpcClient([]);
    await runExtensionRemove(client, ["remove", "my.ext"], ["my.ext"]);
    expect(calls).toHaveLength(0);
    expect(out.stdout).toContain("Cancelled.");
  });

  const orphaned = { ok: true, orphanedDependencies: ["inner", "code.a"] };
  const offer = "Also remove 2 package(s) installed only for pack: inner, code.a? [y/N] ";
  const kept =
    "Kept inner, code.a, installed only for pack; remove them with: nimbus extension remove inner && nimbus extension remove code.a";
  const mustNotAsk = {
    confirm: async (): Promise<boolean> => {
      throw new Error("must not ask");
    },
  };

  /** Runs `fn` with stderr captured; returns what it wrote. */
  async function withStderr(fn: () => Promise<void>): Promise<string> {
    const errs: string[] = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = (chunk: string | Uint8Array): boolean => {
      errs.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
      return true;
    };
    try {
      await fn();
    } finally {
      process.stderr.write = origWrite;
    }
    return errs.join("");
  }

  test("TTY: the offer answered yes removes each orphan in order, with no further offer", async () => {
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
    setStdinTty(true);
    setFixture({ clackAnswer: true });
    const questions: string[] = [];
    const { client, calls } = createMockIpcClient([
      orphaned,
      { ok: true, orphanedDependencies: ["ignored"] },
      { ok: true, orphanedDependencies: [] },
    ]);
    const err = await withStderr(() =>
      runExtensionRemove(client, ["remove", "pack"], ["pack"], {
        confirm: async (q) => {
          questions.push(q);
          return true;
        },
      }),
    );
    expect(questions).toEqual([offer]);
    expect(calls.map((c) => c.params)).toEqual([{ id: "pack" }, { id: "inner" }, { id: "code.a" }]);
    expect(err).toContain("Removed inner.");
    expect(err).toContain("Removed code.a.");
  });

  test("TTY: the offer answered no keeps the orphans and names them", async () => {
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
    setStdinTty(true);
    setFixture({ clackAnswer: true });
    const questions: string[] = [];
    const { client, calls } = createMockIpcClient([orphaned]);
    const err = await withStderr(() =>
      runExtensionRemove(client, ["remove", "pack"], ["pack"], {
        confirm: async (q) => {
          questions.push(q);
          return false;
        },
      }),
    );
    expect(questions).toEqual([offer]);
    expect(calls).toHaveLength(1);
    expect(err).toContain(kept);
  });

  test("stdout a TTY but stdin not: no offer, and the Kept line names the removals", async () => {
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
    setStdinTty(false);
    setFixture({ clackAnswer: true });
    const { client, calls } = createMockIpcClient([orphaned]);
    const err = await withStderr(() =>
      runExtensionRemove(client, ["remove", "pack"], ["pack"], mustNotAsk),
    );
    expect(calls).toHaveLength(1);
    expect(err).toContain(kept);
  });

  test("the default offer asks on stderr, so stdout stays JSON after a no", async () => {
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
    setFixture({ clackAnswer: true });
    const input = new Readable({ read() {} });
    Object.defineProperty(input, "isTTY", { configurable: true, value: true });
    const origStdin = process.stdin;
    Object.defineProperty(process, "stdin", { value: input, configurable: true });
    const rawStdout: string[] = [];
    const origStdoutWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk: string | Uint8Array): boolean => {
      rawStdout.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
      return true;
    };
    try {
      const { client, calls } = createMockIpcClient([orphaned]);
      const err = await withStderr(async () => {
        const pending = runExtensionRemove(client, ["remove", "pack"], ["pack"]);
        setTimeout(() => input.push("n\n"), 10);
        await pending;
      });
      expect(calls).toHaveLength(1);
      expect(err).toContain(offer);
      expect(err).toContain(kept);
      expect(rawStdout.join("")).toBe("");
      expect(JSON.parse(out.stdout)).toEqual(orphaned);
    } finally {
      process.stdout.write = origStdoutWrite;
      Object.defineProperty(process, "stdin", { value: origStdin, configurable: true });
    }
  });

  test("TTY: --clean-deps keeps the removal's confirmation and removes the orphans without the offer", async () => {
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
    setFixture({ clackAnswer: true });
    const { client, calls } = createMockIpcClient([orphaned, { ok: true }, { ok: true }]);
    await withStderr(() =>
      runExtensionRemove(client, ["remove", "pack", "--clean-deps"], ["pack"], mustNotAsk),
    );
    expect(calls.map((c) => c.params)).toEqual([{ id: "pack" }, { id: "inner" }, { id: "code.a" }]);
  });

  test("TTY: --clean-deps with the removal declined removes nothing", async () => {
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
    setFixture({ clackAnswer: false });
    const { client, calls } = createMockIpcClient([]);
    await runExtensionRemove(client, ["remove", "pack", "--clean-deps"], ["pack"], mustNotAsk);
    expect(calls).toHaveLength(0);
    expect(out.stdout).toContain("Cancelled.");
  });

  test("TTY: no orphans asks nothing", async () => {
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
    setFixture({ clackAnswer: true });
    const { client, calls } = createMockIpcClient([{ ok: true, orphanedDependencies: [] }]);
    await runExtensionRemove(client, ["remove", "pack"], ["pack"], mustNotAsk);
    expect(calls).toHaveLength(1);
  });

  test("--yes --json without --clean-deps names the orphans on stderr; stdout stays JSON", async () => {
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
    const { client, calls } = createMockIpcClient([orphaned]);
    const err = await withStderr(() =>
      runExtensionRemove(client, ["remove", "pack", "--yes", "--json"], ["pack"], mustNotAsk),
    );
    expect(calls).toHaveLength(1);
    expect(err).toContain(kept);
    expect(JSON.parse(out.stdout)).toEqual(orphaned);
  });

  test("--clean-deps --yes removes the orphans without asking, in a script; stdout stays JSON", async () => {
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: false });
    const { client, calls } = createMockIpcClient([orphaned, { ok: true }, { ok: true }]);
    const err = await withStderr(() =>
      runExtensionRemove(client, ["remove", "pack", "--yes", "--clean-deps"], ["pack"], mustNotAsk),
    );
    expect(calls.map((c) => c.params)).toEqual([{ id: "pack" }, { id: "inner" }, { id: "code.a" }]);
    expect(err).toContain("Removed code.a.");
    expect(JSON.parse(out.stdout)).toEqual(orphaned);
  });

  test("an orphan that fails to remove is reported, the rest still go, and the exit code is 1", async () => {
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: false });
    const priorExitCode = process.exitCode;
    process.exitCode = 0;
    try {
      const { client, calls } = createMockIpcClient([
        orphaned,
        new Error("Extension not found"),
        { ok: true },
      ]);
      const err = await withStderr(() =>
        runExtensionRemove(client, ["remove", "pack", "--yes", "--clean-deps"], ["pack"]),
      );
      expect(calls.map((c) => c.params)).toEqual([
        { id: "pack" },
        { id: "inner" },
        { id: "code.a" },
      ]);
      expect(err).toContain("Could not remove inner: Extension not found");
      expect(err).toContain("Removed code.a.");
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = priorExitCode ?? 0;
    }
  });

  test("every orphan removed leaves the exit code alone", async () => {
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: false });
    const priorExitCode = process.exitCode;
    process.exitCode = 0;
    try {
      const { client } = createMockIpcClient([orphaned, { ok: true }, { ok: true }]);
      await withStderr(() =>
        runExtensionRemove(client, ["remove", "pack", "--yes", "--clean-deps"], ["pack"]),
      );
      expect(process.exitCode).toBe(0);
    } finally {
      process.exitCode = priorExitCode ?? 0;
    }
  });

  test("an older gateway's result without orphanedDependencies offers nothing", async () => {
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: false });
    const { client, calls } = createMockIpcClient([{ ok: true }]);
    const err = await withStderr(() =>
      runExtensionRemove(client, ["remove", "pack", "--yes", "--clean-deps"], ["pack"]),
    );
    expect(calls).toHaveLength(1);
    expect(err).not.toContain("Kept");
  });
});

describe("runExtensionRemove --force (T2 PR 4)", () => {
  const origIsTty = process.stdout.isTTY;
  let stderrOutput: string[] = [];
  const origStderrWrite = process.stderr.write.bind(process.stderr);

  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    Object.defineProperty(process.stdout, "isTTY", {
      configurable: true,
      value: origIsTty,
    });
    process.stderr.write = origStderrWrite;
    stderrOutput = [];
    clearFixture();
  });

  test("--force passes force:true in payload + writes warning to stderr", async () => {
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: false });
    process.stderr.write = (chunk: string | Uint8Array): boolean => {
      stderrOutput.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
      return true;
    };
    const { client, calls } = createMockIpcClient([{ ok: true }]);
    await runExtensionRemove(client, ["remove", "my.ext", "--yes", "--force"], ["my.ext"]);
    expect(calls[0]?.method).toBe("extension.remove");
    expect(calls[0]?.params).toEqual({ id: "my.ext", force: true });
    const errOut = stderrOutput.join("");
    expect(errOut).toContain("--force");
  });

  test("prints actionable message on reverse_dep_blocked and exits 1", async () => {
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: false });
    process.stderr.write = (chunk: string | Uint8Array): boolean => {
      stderrOutput.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
      return true;
    };
    const origExit = process.exit.bind(process);
    process.exit = ((code?: number) => {
      throw new Error(`process.exit(${code ?? ""})`);
    }) as typeof process.exit;
    try {
      const { client } = createMockIpcClient([
        new Error("reverse_dep_blocked: dep-a requires my.ext"),
      ]);
      await expect(
        runExtensionRemove(client, ["remove", "my.ext", "--yes"], ["my.ext"]),
      ).rejects.toThrow("process.exit(1)");
      const errOut = stderrOutput.join("");
      expect(errOut).toContain("reverse_dep_blocked");
      expect(errOut).toContain("--force");
    } finally {
      process.exit = origExit;
    }
  });
});
