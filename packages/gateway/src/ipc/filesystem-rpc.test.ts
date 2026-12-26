import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createMemoryIndexDb } from "../connectors/connector-sync-test-helpers.ts";
import { dispatchFilesystemRpc, FilesystemRpcError } from "./filesystem-rpc.ts";
import { checkLanMethodAllowed } from "./lan-rpc.ts";
import type { ClientKind } from "./server/client-kind.ts";
import type { ServerCtx } from "./server/context.ts";
import { tryDispatchFilesystemRpc } from "./server/dispatchers/local-surface-rpcs.ts";

type HitOf<V> = { kind: "hit"; value: V };

describe("dispatchFilesystemRpc", () => {
  test("miss for an unknown method", async () => {
    const out = await dispatchFilesystemRpc("foo.bar", {}, { configDir: tmpdir() });
    expect(out.kind).toBe("miss");
  });

  test("rejects a non-object params", async () => {
    await expect(
      dispatchFilesystemRpc("filesystem.ensureRoot", "nope", { configDir: tmpdir() }),
    ).rejects.toBeInstanceOf(FilesystemRpcError);
  });

  test("rejects a missing path", async () => {
    await expect(
      dispatchFilesystemRpc("filesystem.ensureRoot", {}, { configDir: tmpdir() }),
    ).rejects.toBeInstanceOf(FilesystemRpcError);
  });

  test("rejects a path that does not resolve", async () => {
    const cfg = mkdtempSync(join(tmpdir(), "fsrpc-"));
    await expect(
      dispatchFilesystemRpc(
        "filesystem.ensureRoot",
        { path: join(tmpdir(), "definitely-missing-xyz-42") },
        { configDir: cfg },
      ),
    ).rejects.toBeInstanceOf(FilesystemRpcError);
  });

  test("rejects a non-git directory", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fsrpc-nogit-"));
    await expect(
      dispatchFilesystemRpc("filesystem.ensureRoot", { path: dir }, { configDir: dir }),
    ).rejects.toBeInstanceOf(FilesystemRpcError);
  });

  test("rejects a path that is a file, not a directory", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fsrpc-file-"));
    const file = join(dir, "a.ts");
    writeFileSync(file, "x\n");
    await expect(
      dispatchFilesystemRpc("filesystem.ensureRoot", { path: file }, { configDir: dir }),
    ).rejects.toBeInstanceOf(FilesystemRpcError);
  });

  test("registers a git repo idempotently", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fsrpc-git-"));
    mkdirSync(join(dir, ".git"));
    const cfg = mkdtempSync(join(tmpdir(), "fsrpc-cfg-"));

    const first = (await dispatchFilesystemRpc(
      "filesystem.ensureRoot",
      { path: dir },
      { configDir: cfg },
    )) as HitOf<{ path: string; added: boolean }>;
    expect(first.kind).toBe("hit");
    expect(first.value.added).toBe(true);

    const second = (await dispatchFilesystemRpc(
      "filesystem.ensureRoot",
      { path: dir },
      { configDir: cfg },
    )) as HitOf<{ path: string; added: boolean }>;
    expect(second.value.added).toBe(false);
    expect(second.value.path).toBe(first.value.path);
  });
});

describe("filesystem.rootsStatus", () => {
  function context(kind?: ClientKind) {
    const cfg = mkdtempSync(join(tmpdir(), "fsrpc-status-"));
    writeFileSync(
      join(cfg, "nimbus.toml"),
      `[[filesystem.roots]]\npath = "${join(cfg, "absent").replaceAll("\\", "/")}"\n`,
    );
    return { configDir: cfg, db: createMemoryIndexDb(), clientKind: kind };
  }

  test("answers the local owner's connections, the undeclared one included", async () => {
    for (const kind of [undefined, "cli", "ui", "editor", "unknown"] as const) {
      const out = await dispatchFilesystemRpc("filesystem.rootsStatus", {}, context(kind));
      expect(out.kind === "hit" && (out.value as { roots: unknown[] }).roots).toHaveLength(1);
    }
  });

  test("refuses every outside kind: the paths carry the owner's name", async () => {
    for (const kind of ["mcp", "http", "chatops", "fleet", "push"] as const) {
      await expect(
        dispatchFilesystemRpc("filesystem.rootsStatus", {}, context(kind)),
      ).rejects.toThrow("local owner");
    }
  });

  test("is refused over LAN, whatever a peer was granted", () => {
    for (const allowWrite of [false, true]) {
      expect(() =>
        checkLanMethodAllowed("filesystem.rootsStatus", {
          peerId: "p",
          writeAllowed: allowWrite,
        }),
      ).toThrow();
    }
  });
});

describe("filesystem.rootsStatus through the dispatcher", () => {
  const serverCtx = (kind: ClientKind): ServerCtx =>
    ({
      options: {
        configDir: mkdtempSync(join(tmpdir(), "fsrpc-route-")),
        localIndex: { getDatabase: () => createMemoryIndexDb() },
      },
      getClientKind: () => kind,
    }) as unknown as ServerCtx;

  test("is routed with the connection's own kind", async () => {
    const out = await tryDispatchFilesystemRpc(
      serverCtx("cli"),
      "filesystem.rootsStatus",
      {},
      "c1",
    );
    expect(out).toEqual({ roots: [] });
    await expect(
      tryDispatchFilesystemRpc(serverCtx("mcp"), "filesystem.rootsStatus", {}, "c1"),
    ).rejects.toThrow("local owner");
  });
});
