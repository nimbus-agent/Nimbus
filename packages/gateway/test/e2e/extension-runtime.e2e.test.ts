// Extension runtime end-to-end: an installed extension with an owner-approved run grant runs as a
// sandboxed MCP stdio server (the `__nimbus-extension` self-role) behind a REAL gateway subprocess,
// over a REAL socket / named pipe, under this OS's REAL sandbox. Every other test for the runtime
// drives the mesh or the handlers directly; only this one proves the whole path — install
// (`extension.install`, HITL), approve (`extension.approveRun`, HITL), list and call
// (`connector.userMcpTools` / `connector.userMcpCall`, each call HITL), and that the spawned child
// is CONFINED (a probe outside every grant is DENIED, after a positive control), that a changed
// sibling module is refused at the next spawn, and that disable/remove really end the child.
//
// The fixture is the `nimbus scaffold mcp` output plus a `probe` tool, BUNDLED with `bun build
// --target=bun` into one `dist/index.js` that loads `./chunk.js` at run time: the install refuses a
// symlink or junction anywhere in the tree, so the junctioned `node_modules` user-mcp.e2e uses
// cannot ship inside an extension, and a bundle needs no `node_modules` at all. `dist/chunk.js` is
// a separately imported sibling, so editing it changes the tree digest without touching the entry.
//
// The `echo` tool reports its own `process.pid`, so "the child is gone" is checked against the OS,
// not against the gateway's own bookkeeping. It also reports its working directory, a variable a
// planted `.env` would set, and a global a planted `bunfig.toml` preload would set, so "nothing
// written beside a previous stage reaches the next spawn" (I43) is checked inside the real child.
// No network: the manifest declares none.
//
// Embeddings are skipped (NIMBUS_SKIP_EMBEDDING_RUNTIME=1); nothing here needs the index.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { extensionStageRootFor, sandboxCwdFor } from "../../src/platform/sandbox/sandbox-cwd.ts";
import { testProfileFolders } from "../../src/testing/platform-folders.ts";
import {
  CLI_ENTRY,
  canConfineNoNetwork,
  IS_CI,
  installDefaultHelper,
  installedPackageDir,
  REPO,
  RUNNER,
  run,
} from "./_fixtures/confined-spawn.test-helpers.ts";
import {
  type CallOutcome,
  CHUNK_JS,
  ENTRY_TS,
  eventually,
  failureOf,
  hostPidOf,
  PID_ECHO,
  pidAlive,
  plantBunAutoloads,
  realpathOrSelf,
  resultTexts,
  SCAFFOLD_ECHO,
} from "./_fixtures/extension-runtime-fixture.test-helpers.ts";
import { TestIpcClient, until } from "./_fixtures/scripted-ipc-client.test-helpers.ts";

const EXTENSION_ID = "e2e.echo";
const SERVICE_ID = "ext_e2e_echo";

const sandboxAvailable = await canConfineNoNetwork("extension-runtime-e2e-probe");

/** A skip and a pass read the same in a CI summary; on CI an unconfinable sandbox fails by name. */
describe.skipIf(sandboxAvailable || !IS_CI)(
  "extension runtime e2e — CI sandbox precondition",
  () => {
    test("fails loudly instead of silently skipping the confined spawn", () => {
      expect(
        "extension-runtime-e2e: CI precondition unmet -- the platform sandbox cannot confine a " +
          "no-network policy, so the extension cannot be spawned. Install this platform's sandbox " +
          "dependency (scripts/linux/install-sandbox-deps.sh on Linux, build:sandbox-helper:win32 " +
          "on Windows).",
      ).toBeNull();
    });
  },
);

describe.skipIf(!sandboxAvailable)("an approved extension over a real gateway", () => {
  const tmp = mkdtempSync(join(tmpdir(), "nimbus-extrt-e2e-"));
  const scaffoldRoot = join(tmp, "scaffold");
  const project = join(scaffoldRoot, "echo_ext");
  /** The extension package the owner installs (copied by the install into extensionsDir). */
  const pkg = join(tmp, "pkg");
  const sentinel = join(tmp, "outside", "secret.txt");
  /** Granted to the extension by its manifest: the IN-SANDBOX positive control for the probe. */
  const grantedDir = join(tmp, "granted");
  const allowed = join(grantedDir, "allowed.txt");
  const paths = {
    ...testProfileFolders(join(tmp, "config"), join(tmp, "data")),
    logDir: join(tmp, "logs"),
    socketPath:
      process.platform === "win32"
        ? `\\\\.\\pipe\\nimbus-extrt-${process.pid}-${randomUUID().slice(0, 8)}`
        : join(tmp, "gw.sock"),
    extensionsDir: join(tmp, "extensions"),
    tempDir: join(tmp, "tmp"),
    sandboxDir: join(tmp, "sandbox"),
  };
  // Computed the way the runtime computes it. The old per-policy leaf (`ext.<serviceId>`) is no
  // longer used; every spawn runs in a fresh `<uuid>` stage under the stage root.
  const leaf = sandboxCwdFor(paths.sandboxDir, `ext.${SERVICE_ID}`);
  const stageRoot = extensionStageRootFor(paths.sandboxDir, SERVICE_ID);
  let installedChunk = "";
  let proc: ReturnType<typeof Bun.spawn> | undefined;
  let gatewayLog = "";
  let restoreHelper: () => void = () => {};
  const client = new TestIpcClient();

  /** Every consent prompt the gateway raised, in order; and whether the next one is approved. */
  const prompts: string[] = [];
  let approve = true;

  type LedgerRow = { id: number; destination: string; hitlStatus: string; method: string };
  async function ledgerRows(): Promise<LedgerRow[]> {
    const out = await client.call<{ rows: LedgerRow[] }>("egress.list", { limit: 10_000 });
    return out.rows.filter((r) => r.destination === SERVICE_ID);
  }

  type ExtensionListing = { id: string; runState: string; enabled: number };
  async function runState(): Promise<string | undefined> {
    const out = await client.call<{ extensions: ExtensionListing[] }>("extension.list", {});
    return out.extensions.find((e) => e.id === EXTENSION_ID)?.runState;
  }

  async function listTools(): Promise<string[]> {
    const out = await client.call<{ serviceId: string; tools: Array<{ name: string }> }>(
      "connector.userMcpTools",
      { serviceId: SERVICE_ID },
    );
    expect(out.serviceId).toBe(SERVICE_ID);
    const names = out.tools.map((t) => t.name);
    if (names.length === 0) {
      // A server that failed to start lists nothing; the reason is only in the gateway's output.
      throw new Error(`no tools listed\n--- gateway output (tail) ---\n${gatewayLog.slice(-8000)}`);
    }
    return names;
  }

  /** One approved call, asserting it appended exactly one ledger row of its own. */
  async function executedCall(tool: string, input: Record<string, unknown>): Promise<string[]> {
    const before = await ledgerRows();
    const out = await client.call<CallOutcome>("connector.userMcpCall", {
      serviceId: SERVICE_ID,
      tool,
      input,
    });
    const texts = resultTexts(out);
    const added = (await ledgerRows()).filter(
      (r) => r.method === `${SERVICE_ID}.${tool}` && !before.some((b) => b.id === r.id),
    );
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({ destination: SERVICE_ID, hitlStatus: "approved" });
    return texts;
  }

  async function echoPid(): Promise<number> {
    const texts = await executedCall("echo", { text: "pid please" });
    const pidLine = texts.find((t) => t.startsWith("PID "));
    const pid = Number(pidLine?.slice(4));
    expect(Number.isInteger(pid) && pid > 0).toBe(true);
    return hostPidOf(pid, stageRoot);
  }

  beforeAll(async () => {
    // 1. Scaffold through the real CLI, and make its echo report the server's own pid.
    mkdirSync(scaffoldRoot, { recursive: true });
    const scaffold = await run(["bun", CLI_ENTRY, "scaffold", "mcp", "echo_ext"], scaffoldRoot);
    if (scaffold.code !== 0) {
      throw new Error(`scaffold exited ${scaffold.code}:\n${scaffold.stdout}\n${scaffold.stderr}`);
    }
    const serverTs = join(project, "src", "server.ts");
    const scaffolded = readFileSync(serverTs, "utf8");
    if (!scaffolded.includes(SCAFFOLD_ECHO)) {
      throw new Error(`the scaffold's echo handler changed shape:\n${scaffolded}`);
    }
    writeFileSync(serverTs, scaffolded.replace(SCAFFOLD_ECHO, PID_ECHO), "utf8");

    // 2. Link the two dependencies for the BUILD only (the bundle carries them; the installed
    //    package has no node_modules, so the install's symlink refusal never sees these).
    mkdirSync(join(project, "node_modules", "@modelcontextprotocol"), { recursive: true });
    symlinkSync(
      realpathSync(installedPackageDir("@modelcontextprotocol/sdk", join(REPO, "packages", "cli"))),
      join(project, "node_modules", "@modelcontextprotocol", "sdk"),
      "junction",
    );
    symlinkSync(
      realpathSync(installedPackageDir("zod", join(REPO, "packages", "cli"))),
      join(project, "node_modules", "zod"),
      "junction",
    );

    // 3. Bundle the entry; the sibling module stays a separate file loaded at run time.
    writeFileSync(join(project, "src", "index.ts"), ENTRY_TS, "utf8");
    const build = await run(
      ["bun", "build", "src/index.ts", "--target=bun", "--outfile", join(pkg, "dist", "index.js")],
      project,
    );
    if (build.code !== 0) {
      throw new Error(`bun build exited ${build.code}:\n${build.stdout}\n${build.stderr}`);
    }
    const bundled = readFileSync(join(pkg, "dist", "index.js"), "utf8");
    // The edit below only means something if the entry really imports the sibling at run time.
    expect(bundled).toContain("./chunk.js");
    writeFileSync(join(pkg, "dist", "chunk.js"), CHUNK_JS, "utf8");

    // 4. The grants: one read of a temp dir; no network, no write.
    mkdirSync(grantedDir, { recursive: true });
    writeFileSync(allowed, "ALLOWED-CONTENT", "utf8");
    mkdirSync(join(tmp, "outside"), { recursive: true });
    writeFileSync(sentinel, "TOP-SECRET", "utf8");
    writeFileSync(
      join(pkg, "nimbus.extension.json"),
      JSON.stringify(
        {
          id: EXTENSION_ID,
          version: "1.0.0",
          entry: "dist/index.js",
          permissions: { network: [], filesystem: { read: [grantedDir], write: [] } },
        },
        null,
        2,
      ),
      "utf8",
    );

    // 5. Boot the gateway. `[extensions] runtime` defaults to on; no config needed.
    restoreHelper = installDefaultHelper();
    for (const d of [paths.configDir, paths.dataDir]) mkdirSync(d, { recursive: true });
    proc = Bun.spawn(["bun", RUNNER], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...(process.env as Record<string, string>),
        NIMBUS_E2E_PATHS_JSON: JSON.stringify(paths),
        NIMBUS_SKIP_EMBEDDING_RUNTIME: "1",
        NIMBUS_NOTIFICATIONS: "off",
      },
    });
    const collect = async (stream: ReadableStream<Uint8Array>): Promise<void> => {
      const decoder = new TextDecoder();
      for await (const chunk of stream) gatewayLog += decoder.decode(chunk);
    };
    void collect(proc.stderr as ReadableStream<Uint8Array>);
    void collect(proc.stdout as ReadableStream<Uint8Array>);
    try {
      await until(
        () => (gatewayLog.includes("[gateway] ready (e2e)") ? true : undefined),
        "gateway bind",
        60_000,
      );
    } catch (e) {
      throw new Error(
        `${e instanceof Error ? e.message : String(e)}\n--- gateway output (tail) ---\n${gatewayLog.slice(-6000)}`,
      );
    }
    await client.connect(paths.socketPath);
    client.onNotification("consent.request", (params) => {
      prompts.push(String(params["prompt"] ?? ""));
      void client.call("consent.respond", { requestId: params["requestId"], approved: approve });
    });
  }, 180_000);

  afterAll(async () => {
    client.clearNotificationHandlers();
    client.close();
    proc?.kill();
    await proc?.exited.catch(() => {});
    restoreHelper();
    try {
      rmSync(tmp, { recursive: true, force: true });
    } catch {
      /* Windows handle race; harmless */
    }
  });

  test("positive control: the sentinel is readable from the test process", () => {
    expect(readFileSync(sentinel, "utf8")).toBe("TOP-SECRET");
  });

  test("extension.install installs the package behind the owner's approval", async () => {
    const before = prompts.length;
    await client.call("extension.install", { sourcePath: pkg });
    expect(prompts.length).toBeGreaterThan(before);
    installedChunk = join(paths.extensionsDir, EXTENSION_ID, "dist", "chunk.js");
    expect(readFileSync(installedChunk, "utf8")).toBe(CHUNK_JS);
    expect(await runState()).toBe("no_grant");
  }, 60_000);

  test("extension.approveRun grants it a service id; it is ready, not yet running", async () => {
    const out = await client.call<{ serviceId: string }>("extension.approveRun", {
      id: EXTENSION_ID,
    });
    expect(out.serviceId).toBe(SERVICE_ID);
    expect(await runState()).toBe("ready");
  }, 60_000);

  test("--model round-trips over the real gateway, and approving without it turns it off again", async () => {
    type Approved = { serviceId: string; modelAccess: boolean };
    type Info = { extension: { runGrant: { modelAccess: boolean } | null } };
    const on = await client.call<Approved>("extension.approveRun", {
      id: EXTENSION_ID,
      modelAccess: true,
    });
    expect(on.modelAccess).toBe(true);
    const infoOn = await client.call<Info>("extension.info", { id: EXTENSION_ID });
    expect(infoOn.extension.runGrant?.modelAccess).toBe(true);

    const off = await client.call<Approved>("extension.approveRun", { id: EXTENSION_ID });
    expect(off.modelAccess).toBe(false);
    const infoOff = await client.call<Info>("extension.info", { id: EXTENSION_ID });
    expect(infoOff.extension.runGrant?.modelAccess).toBe(false);
    // Everything else about the grant is what it was: still ready, same service id.
    expect(off.serviceId).toBe(SERVICE_ID);
    expect(await runState()).toBe("ready");
    const listing = await client.call<{ runtimeEnabled: boolean }>("extension.list", {});
    expect(listing.runtimeEnabled).toBe(true);
  }, 60_000);

  test("planted bunfig/.env: the positive control shows Bun honours them in the directory they sit in", async () => {
    // Where a previous run (the old leaf) or a same-user process (the stage root) could write.
    plantBunAutoloads(leaf);
    plantBunAutoloads(stageRoot);
    // Without this, "not honoured" below would also pass if the plants were simply malformed.
    const control = await run(
      [
        process.execPath,
        "-e",
        "console.log(String(globalThis.__nimbusPlantedPreload) + ' ' + String(process.env.NIMBUS_PLANTED_ENV))",
      ],
      stageRoot,
    );
    expect(control.stdout.trim()).toBe("RAN LOADED");
  }, 60_000);

  test("connector.userMcpTools spawns it and lists its tools; it is now running", async () => {
    const names = await listTools();
    expect(names).toContain("echo");
    expect(names).toContain("probe");
    expect(await runState()).toBe("running");
  }, 60_000);

  test("an approved echo call answers, and its prompt named the tool", async () => {
    const before = prompts.length;
    const texts = await executedCall("echo", { text: "hello" });
    expect(texts[0]).toBe("hello");
    expect(prompts.slice(before).some((p) => p.includes(`${SERVICE_ID}.echo`))).toBe(true);
  }, 60_000);

  test("the sibling module is really imported at run time", async () => {
    expect(await executedCall("chunk", {})).toEqual(["chunk-v1"]);
  }, 60_000);

  test("a denied consent leaves the call rejected", async () => {
    approve = false;
    try {
      const out = await client.call<CallOutcome>("connector.userMcpCall", {
        serviceId: SERVICE_ID,
        tool: "echo",
        input: { text: "again" },
      });
      expect(out.status).toBe("rejected");
    } finally {
      approve = true;
    }
  }, 60_000);

  // Without this, DENIED below would also appear if the probe could read NOTHING in the sandbox.
  test("in-sandbox positive control: the probe reads its granted directory", async () => {
    const texts = await executedCall("probe", { path: allowed });
    expect(texts[0]?.startsWith("READ")).toBe(true);
    expect(texts[0]).toContain("ALLOWED-CONTENT");
  }, 60_000);

  test("the code runs from a fresh <uuid> stage that is also its cwd, never from the install tree", async () => {
    const texts = await executedCall("echo", { text: "where" });
    const entry = texts.find((t) => t.startsWith("ENTRY "))?.slice("ENTRY ".length) ?? "";
    const cwd = texts.find((t) => t.startsWith("CWD "))?.slice("CWD ".length) ?? "";
    // Bun realpaths `import.meta.path`; `stageRoot` comes from an unresolved `tmpdir()` (macOS
    // `/var` -> `/private/var`), so both sides are resolved before they are compared.
    const rel = relative(realpathOrSelf(stageRoot), realpathOrSelf(entry));
    const parts = rel.split(sep);
    expect(parts[0] ?? "").toMatch(/^[0-9a-f-]{36}$/);
    expect(parts.slice(1)).toEqual(["dist", "index.js"]);
    expect(realpathOrSelf(cwd)).toBe(join(realpathOrSelf(stageRoot), parts[0] ?? ""));
  }, 60_000);

  test("the planted bunfig preload and .env did NOT take effect in the confined child", async () => {
    const texts = await executedCall("echo", { text: "autoloads" });
    expect(texts).toContain("PRELOAD undefined");
    expect(texts).toContain("ENV undefined");
    // The stage root's plants were swept before the stage was made; the old leaf is not on the
    // child's path at all.
    expect(existsSync(join(stageRoot, "bunfig.toml"))).toBe(false);
    expect(existsSync(join(stageRoot, ".env"))).toBe(false);
  }, 60_000);

  test("the install tree is NOT granted: its manifest is denied in the sandbox", async () => {
    const installedManifest = join(paths.extensionsDir, EXTENSION_ID, "nimbus.extension.json");
    // Positive control: it exists and the test process can read it.
    expect(readFileSync(installedManifest, "utf8")).toContain(EXTENSION_ID);
    const texts = await executedCall("probe", { path: installedManifest });
    expect(texts[0]?.startsWith("DENIED")).toBe(true);
    expect(texts[0]).toMatch(/EACCES|EPERM|ENOENT/);
  }, 60_000);

  test("the extension is CONFINED: a read outside its grants is denied", async () => {
    const texts = await executedCall("probe", { path: sentinel });
    expect(texts[0]).not.toContain("TOP-SECRET");
    expect(texts[0]?.startsWith("DENIED")).toBe(true);
    // Linux bwrap hides the directory (ENOENT); macOS and Windows refuse it (EPERM/EACCES).
    expect(texts[0]).toMatch(/EACCES|EPERM|ENOENT/);
  }, 60_000);

  test("changed code: disable ends the child, and the next spawn refuses the changed tree", async () => {
    const pid = await echoPid();
    expect(pidAlive(pid)).toBe(true);
    // Edit the sibling while the client is live: a connected client never re-spawns, so the
    // refusal can only show at the NEXT spawn — forced by disable + enable, not by revoke.
    writeFileSync(installedChunk, 'export const CHUNK_MARKER = "chunk-v2";\n', "utf8");

    expect(await client.call<{ ok: boolean }>("extension.disable", { id: EXTENSION_ID })).toEqual({
      ok: true,
    });
    expect(await runState()).toBe("disabled");
    expect(await eventually(() => !pidAlive(pid))).toBe(true);

    expect(await client.call<{ ok: boolean }>("extension.enable", { id: EXTENSION_ID })).toEqual({
      ok: true,
    });
    const message = await failureOf(
      client.call("connector.userMcpTools", { serviceId: SERVICE_ID }),
    );
    expect(message).toContain('"code":-32602');
    expect(message).toContain("ERR_EXTENSION_RUN_TREE_CHANGED");
  }, 60_000);

  test("revokeRun withdraws it: the service id is no longer registered and its stages are gone", async () => {
    await client.call("extension.revokeRun", { id: EXTENSION_ID });
    const message = await failureOf(
      client.call("connector.userMcpTools", { serviceId: SERVICE_ID }),
    );
    expect(message).toContain("ERR_USER_MCP_NOT_REGISTERED");
    expect(await runState()).toBe("no_grant");
    expect(await eventually(() => !existsSync(stageRoot))).toBe(true);
  }, 60_000);

  test("remove of a re-approved, running extension ends the child and deletes its stages and old leaf", async () => {
    // Put the approved bytes back, so the re-approval is over the code that was installed.
    writeFileSync(installedChunk, CHUNK_JS, "utf8");
    const out = await client.call<{ serviceId: string }>("extension.approveRun", {
      id: EXTENSION_ID,
    });
    expect(out.serviceId).toBe(SERVICE_ID);
    await listTools();
    expect(await runState()).toBe("running");
    const pid = await echoPid();
    expect(pidAlive(pid)).toBe(true);
    expect(existsSync(stageRoot)).toBe(true);
    // Revoke deleted the old leaf with the stages; plant it again, as an upgrade from an earlier
    // build would have left it, so remove is seen to delete it too.
    plantBunAutoloads(leaf);
    expect(existsSync(leaf)).toBe(true);

    expect(
      await client.call<{ ok: boolean; orphanedDependencies?: string[] }>("extension.remove", {
        id: EXTENSION_ID,
      }),
    ).toEqual({
      ok: true,
      orphanedDependencies: [],
    });
    expect(await eventually(() => !pidAlive(pid))).toBe(true);
    expect(await eventually(() => !existsSync(stageRoot))).toBe(true);
    expect(await eventually(() => !existsSync(leaf))).toBe(true);
    expect(await runState()).toBeUndefined();
  }, 60_000);
});
