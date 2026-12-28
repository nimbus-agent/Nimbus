/**
 * `LinuxSecretToolVault` driven through a STAND-IN `secret-tool` (a small script run by the bun
 * binary) rather than the real libsecret keyring, so the vault's own spawn / stdin / exit-code
 * handling runs on every OS — the real-keyring round trip in `vault.test.ts` runs on Linux only.
 * Nothing here touches an OS credential store: the stand-in keeps its "keyring" in a JSON file
 * inside a per-test `mkdtemp` directory.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";

import {
  extractNimbusVaultKeysFromSecretToolSearchOutput,
  LinuxSecretToolVault,
  resolveSecretToolExecutable,
  SECRET_TOOL_FALLBACK_PATH,
  type SecretToolCommand,
  stdinSettled,
  writeToStdin,
} from "./linux.ts";

/**
 * argv: <stateDir> <mode> <secret-tool args...>. Every invocation's secret-tool argv is appended to
 * `argv.log`; `mode = "fail"` exits 3 without touching the store. `store` reads the secret from
 * STDIN, exactly as the real `secret-tool store` does.
 */
const FAKE_SECRET_TOOL = `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [stateDir, mode, cmd, ...args] = process.argv.slice(2);
appendFileSync(join(stateDir, "argv.log"), JSON.stringify([cmd, ...args]) + "\\n");
const storePath = join(stateDir, "store.json");
const store = existsSync(storePath) ? JSON.parse(readFileSync(storePath, "utf8")) : {};
const attr = (name) => {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
};
if (mode === "fail") {
  process.stderr.write("secret-tool: simulated failure\\n");
  process.exitCode = 3;
} else if (mode === "exit0") {
  process.exitCode = 0;
} else if (cmd === "store") {
  const value = await Bun.stdin.text();
  store[attr("nimbus-key")] = { label: attr("--label"), value };
  writeFileSync(storePath, JSON.stringify(store));
} else if (cmd === "lookup") {
  const entry = store[attr("nimbus-key")];
  if (entry === undefined || entry.locked) process.exitCode = 1;
  else process.stdout.write(entry.value + "\\n");
} else if (cmd === "clear") {
  delete store[attr("nimbus-key")];
  writeFileSync(storePath, JSON.stringify(store));
} else if (cmd === "search") {
  for (const [key, entry] of Object.entries(store)) {
    if ((attr("nimbus-key") ?? key) !== key) continue;
    process.stdout.write("[/org/freedesktop/secrets/collection/login/" + key + "]\\n");
    process.stdout.write("label = " + entry.label + "\\nsecret = " + entry.value + "\\n");
    process.stderr.write("attribute.application = nimbus\\nattribute.nimbus-key = " + key + "\\n");
  }
} else {
  process.exitCode = 2;
}
`;

const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

type FakeStore = Record<string, { label: string; value: string; locked?: boolean }>;

function fakeSecretTool(mode: "ok" | "fail" | "exit0" = "ok"): {
  command: SecretToolCommand;
  argvLog: () => string[][];
  store: () => FakeStore;
  /** Pre-populates the stand-in's keyring, as items another writer left there would. */
  seed: (entries: FakeStore) => void;
} {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-linux-vault-"));
  dirs.push(dir);
  const script = join(dir, "fake-secret-tool.mjs");
  writeFileSync(script, FAKE_SECRET_TOOL);
  return {
    command: () => [process.execPath, script, dir, mode],
    argvLog: () => {
      try {
        return readFileSync(join(dir, "argv.log"), "utf8")
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l) as string[]);
      } catch {
        return [];
      }
    },
    store: () => JSON.parse(readFileSync(join(dir, "store.json"), "utf8")),
    seed: (entries) => writeFileSync(join(dir, "store.json"), JSON.stringify(entries)),
  };
}

describe("LinuxSecretToolVault through a stand-in secret-tool", () => {
  test("set/get/listKeys/delete round-trip; the secret travels on stdin, never argv", async () => {
    const fake = fakeSecretTool();
    const vault = new LinuxSecretToolVault(fake.command);

    await vault.set("ci.alpha", "s3cr3t-alpha-value");
    await vault.set("github.pat", "ghp_beta_value");

    // The stand-in recorded the value it read from STDIN, under the Nimbus label.
    expect(fake.store()["ci.alpha"]).toEqual({
      label: "Nimbus: ci.alpha",
      value: "s3cr3t-alpha-value",
    });
    // ...and no argv the vault ever passed carries a secret (a process listing would show it).
    const argvText = JSON.stringify(fake.argvLog());
    expect(argvText).not.toContain("s3cr3t-alpha-value");
    expect(argvText).not.toContain("ghp_beta_value");
    expect(fake.argvLog()[0]).toEqual([
      "store",
      "--label",
      "Nimbus: ci.alpha",
      "application",
      "nimbus",
      "nimbus-key",
      "ci.alpha",
    ]);

    // `lookup` output ends in a newline; the vault strips exactly that one.
    expect(await vault.get("ci.alpha")).toBe("s3cr3t-alpha-value");

    // No prefix and an EMPTY prefix both return every key, sorted; a prefix filters.
    expect(await vault.listKeys()).toEqual(["ci.alpha", "github.pat"]);
    expect(await vault.listKeys("")).toEqual(["ci.alpha", "github.pat"]);
    expect(await vault.listKeys("github.")).toEqual(["github.pat"]);
    expect(await vault.listKeys("slack.")).toEqual([]);

    await vault.delete("ci.alpha");
    expect(await vault.get("ci.alpha")).toBeNull();
    expect(await vault.listKeys()).toEqual(["github.pat"]);
    expect(fake.argvLog().map((argv) => argv[0])).toEqual([
      "store",
      "store",
      "lookup",
      "search",
      "search",
      "search",
      "search",
      "clear",
      "lookup",
      "search",
    ]);
  });

  test("a key that was never stored reads as null (lookup exits non-zero)", async () => {
    const fake = fakeSecretTool();
    const vault = new LinuxSecretToolVault(fake.command);
    expect(await vault.get("never.stored")).toBeNull();
    // The null came from a real lookup that missed, not from a get that never asked.
    expect(fake.argvLog()).toEqual([
      ["lookup", "application", "nimbus", "nimbus-key", "never.stored"],
    ]);
  });

  test("an item whose LABEL is not Nimbus's own is still listed, through its nimbus-key attribute", async () => {
    // The stand-in, like `secret-tool search`, prints the label on stdout and the attributes on
    // stderr. An item labelled by some other writer (or an older label format) is visible ONLY
    // through the attribute, which is why `listKeys` captures stderr at all.
    const fake = fakeSecretTool();
    fake.seed({ "legacy.key": { label: "Some other label", value: "legacy-value" } });
    const vault = new LinuxSecretToolVault(fake.command);
    expect(await vault.listKeys()).toEqual(["legacy.key"]);
    expect(await vault.listKeys("other.")).toEqual([]);
  });

  test("holdsNothing tells a missing item from a lookup that failed, and never says a value", async () => {
    const fake = fakeSecretTool();
    fake.seed({
      "github.pat": { label: "Nimbus: github.pat", value: "v" },
      "jira.token": { label: "Nimbus: jira.token", value: "v", locked: true },
    });
    const vault = new LinuxSecretToolVault(fake.command);
    expect(await vault.holdsNothing("github.api_base")).toBe(true);
    expect(await vault.holdsNothing("github.pat")).toBe(false);
    // Its unlock was cancelled: a lookup is as silent as for one that is not there.
    expect(await vault.get("jira.token")).toBeNull();
    expect(await vault.holdsNothing("jira.token")).toBe(false);
    const failing = new LinuxSecretToolVault(fakeSecretTool("fail").command);
    expect(await failing.holdsNothing("github.api_base")).toBe(false);
    expect(await failing.listKeysOrNull()).toBeNull();
    const absentTool = new LinuxSecretToolVault(() => [join(tmpdir(), "no-such-secret-tool")]);
    expect(await absentTool.holdsNothing("github.api_base")).toBe(false);
    expect(await absentTool.listKeysOrNull()).toBeNull();
    expect(await vault.listKeysOrNull()).toEqual(await vault.listKeys());
    expect(await vault.listKeysOrNull()).toContain("github.pat");
  });

  test("a failing secret-tool: set rejects without echoing the secret; reads degrade", async () => {
    const fake = fakeSecretTool("fail");
    const vault = new LinuxSecretToolVault(fake.command);

    const err = await vault.set("ci.gamma", "gamma-secret-value").then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe("Vault operation failed");
    expect((err as Error).message).not.toContain("gamma-secret-value");

    expect(await vault.get("ci.gamma")).toBeNull();
    // A non-zero `search` exit is "no keys", not an exception.
    expect(await vault.listKeys()).toEqual([]);
    // `clear` failing (e.g. the key is absent) is a no-op, not an error.
    await expect(vault.delete("ci.gamma")).resolves.toBeUndefined();
    expect(fake.argvLog().map((argv) => argv[0])).toEqual(["store", "lookup", "search", "clear"]);
  });

  test("a store that exits 0 without reading a value larger than the pipe buffer: set rejects", async () => {
    const vault = new LinuxSecretToolVault(fakeSecretTool("exit0").command);
    const big = "s".repeat(4 * 1024 * 1024);
    const err = await vault.set("ci.big", big).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe("Vault operation failed");
    // A read writes nothing to stdin, so the same early exit is not a write failure.
    expect(await vault.get("ci.big")).toBe("");
  });

  test("an executable that cannot be spawned at all: set rejects, the rest degrade", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-linux-vault-missing-"));
    dirs.push(dir);
    const missing = join(dir, "no-such-secret-tool");
    const vault = new LinuxSecretToolVault(() => [missing]);

    const err = await vault.set("ci.delta", "delta-secret-value").then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(Error);
    // The spawn failure itself surfaces — it is not mislabelled as a secret-tool exit code.
    expect((err as NodeJS.ErrnoException).code).toBe("ENOENT");
    expect((err as Error).message).not.toBe("Vault operation failed");
    expect((err as Error).message).not.toContain("delta-secret-value");

    expect(await vault.get("ci.delta")).toBeNull();
    expect(await vault.listKeys("ci.")).toEqual([]);
    await expect(vault.delete("ci.delta")).resolves.toBeUndefined();
  });

  test("an invalid key is refused before anything is spawned", async () => {
    const fake = fakeSecretTool();
    const vault = new LinuxSecretToolVault(fake.command);
    await expect(vault.set("Not A Key", "v")).rejects.toThrow("Invalid vault key format");
    await expect(vault.get("Not A Key")).rejects.toThrow("Invalid vault key format");
    await expect(vault.delete("Not A Key")).rejects.toThrow("Invalid vault key format");
    expect(fake.argvLog()).toEqual([]);
  });
});

describe("resolveSecretToolExecutable", () => {
  test("prefers the PATH hit", () => {
    const probed: string[] = [];
    const got = resolveSecretToolExecutable(
      (bin) => {
        probed.push(bin);
        return "/opt/libsecret/bin/secret-tool";
      },
      () => {
        throw new Error("the fallback path must not be probed when PATH resolves");
      },
    );
    expect(got).toBe("/opt/libsecret/bin/secret-tool");
    expect(probed).toEqual(["secret-tool"]);
  });

  test("falls back to the fixed path when PATH has no hit but the file exists", () => {
    const probedPaths: string[] = [];
    const got = resolveSecretToolExecutable(
      () => null,
      (p) => {
        probedPaths.push(p);
        return true;
      },
    );
    expect(got).toBe(SECRET_TOOL_FALLBACK_PATH);
    expect(probedPaths).toEqual([SECRET_TOOL_FALLBACK_PATH]);
  });

  test("an EMPTY PATH hit counts as no hit; with no fallback file the answer is null", () => {
    expect(
      resolveSecretToolExecutable(
        () => "",
        () => false,
      ),
    ).toBeNull();
  });
});

describe("extractNimbusVaultKeysFromSecretToolSearchOutput (blank keys)", () => {
  test("a label or attribute whose key is only whitespace is skipped, not recorded as ''", () => {
    const out = "label = Nimbus:   \nlabel = Nimbus: real.key\n";
    const err = "attribute.nimbus-key =  \nattribute.nimbus-key = other.key\n";
    expect(extractNimbusVaultKeysFromSecretToolSearchOutput(out, err)).toEqual([
      "other.key",
      "real.key",
    ]);
  });
});

describe("stdinSettled", () => {
  /** Whether `promise` has resolved, asked after every callback that is already due has run. */
  async function hasResolved(promise: Promise<void>): Promise<boolean> {
    let resolved = false;
    void promise.then(() => {
      resolved = true;
    });
    await new Promise((done) => setImmediate(done));
    return resolved;
  }

  const NEVER = 2 ** 30;

  test("the stream's close alone is not enough: the write's own callback is awaited too", async () => {
    const child = new EventEmitter();
    const stream = new Writable();
    const written = Promise.withResolvers<void>();
    const settled = stdinSettled(child, stream, written.promise, NEVER);

    child.emit("close");
    stream.emit("close");
    expect(await hasResolved(settled)).toBe(false);
    written.resolve();
    expect(await hasResolved(settled)).toBe(true);
  });

  test("the write's callback alone is not enough: the stream's close is awaited too", async () => {
    const stream = new Writable();
    const settled = stdinSettled(new EventEmitter(), stream, Promise.resolve(), NEVER);

    expect(await hasResolved(settled)).toBe(false);
    stream.emit("close");
    expect(await hasResolved(settled)).toBe(true);
  });

  test("a read, which writes nothing, waits for the stream's close only", async () => {
    const stream = new Writable();
    const settled = stdinSettled(new EventEmitter(), stream, undefined, NEVER);

    stream.emit("close");
    expect(await hasResolved(settled)).toBe(true);
  });

  test("a stream that never closes holds the call for the bound after the child's close, no longer", async () => {
    const child = new EventEmitter();
    const settled = stdinSettled(child, new Writable(), new Promise(() => {}), 1);

    await Bun.sleep(20);
    expect(await hasResolved(settled)).toBe(false); // the bound starts with the child's close
    child.emit("close");
    await settled;
  });
});

describe("writeToStdin", () => {
  type Written = (error?: Error | null) => void;

  /** Writes to a stream that handles its one chunk as `take` says, and waits for it to close. */
  async function outcome(take: (stream: Writable, written: Written) => void) {
    const stream = new Writable({
      write(_chunk, _encoding, written) {
        take(this, written);
      },
    });
    let events = 0;
    stream.on("error", () => {
      events += 1;
    });
    const closed = new Promise<void>((done) => stream.once("close", () => done()));
    const write = writeToStdin(stream, "v");
    stream.end();
    await Promise.all([write.done, closed]);
    return { failed: write.failed(), events };
  }

  const broken = (): Error => Object.assign(new Error("broken pipe"), { code: "EPIPE" });

  // What Bun does when the child has gone and the stream was destroyed before the write ended.
  test("a failure only the write's callback gets counts", async () => {
    const got = await outcome((stream, written) => {
      stream.destroy();
      setImmediate(() => written(broken()));
    });
    expect(got).toEqual({ failed: true, events: 0 });
  });

  test("a failure only the error event gets counts", async () => {
    const got = await outcome((stream, written) => {
      written();
      stream.destroy(broken());
    });
    expect(got).toEqual({ failed: true, events: 1 });
  });

  test("a value the stream took whole did not fail", async () => {
    const got = await outcome((_stream, written) => written());
    expect(got).toEqual({ failed: false, events: 0 });
  });

  test("done waits for the write's callback", async () => {
    let written: Written | undefined;
    const stream = new Writable({
      write(_chunk, _encoding, callback) {
        written = callback;
      },
    });
    let done = false;
    const write = writeToStdin(stream, "v");
    void write.done.then(() => {
      done = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(done).toBe(false);
    written?.();
    await write.done;
    expect(done).toBe(true);
  });
});
