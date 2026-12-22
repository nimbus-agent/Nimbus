import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import net from "node:net";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";
import { LocalIndex } from "../index/local-index.ts";
import { MockVault } from "../vault/mock.ts";
import { ConsentDisconnectedError } from "./consent.ts";
import { createIpcServer } from "./server/index.ts";
import { appendAndTakeFirstLine, rpcCall, testListenPath } from "./testing/ipc.test-helpers.ts";

describe("ipc server integration", () => {
  test("consent.request and consent.respond for same client", async () => {
    const listenPath = testListenPath();
    const clientIds: string[] = [];
    const server = createIpcServer({
      listenPath,
      vault: new MockVault(),
      version: "t",
      onClientConnected: (id) => {
        clientIds.push(id);
      },
    });
    await server.start();

    try {
      if (platform() === "win32") {
        let buf = "";
        const sock = net.createConnection(listenPath);
        await new Promise<void>((resolve, reject) => {
          sock.on("connect", () => resolve());
          sock.on("error", reject);
        });
        await new Promise<void>((r) => setImmediate(r));
        expect(clientIds).toHaveLength(1);
        const idA = clientIds[0];
        if (idA === undefined) {
          throw new Error("expected client id");
        }

        let consentP!: Promise<{ approved: boolean; answerSource: string }>;
        const notifLine = await new Promise<string>((resolve, reject) => {
          sock.on("data", (b: Buffer) => {
            const { next, line } = appendAndTakeFirstLine(buf, b.toString("utf8"));
            buf = next;
            if (line !== undefined) {
              resolve(line);
            }
          });
          const t = setTimeout(() => reject(new Error("timeout")), 5000);
          consentP = server.consent.requestConsent(idA, {
            requestId: "r-consent-1",
            prompt: "Test?",
          });
          void consentP.finally(() => clearTimeout(t));
        });

        const notif = JSON.parse(notifLine) as { method?: string };
        expect(notif.method).toBe("consent.request");

        sock.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "consent.respond",
            params: { requestId: "r-consent-1", approved: true },
          })}\n`,
        );

        await expect(consentP).resolves.toEqual({ approved: true, answerSource: "unknown" });
        sock.end();
      } else {
        let buf = "";
        let consentP!: Promise<{ approved: boolean; answerSource: string }>;
        const sock = await Bun.connect({
          unix: listenPath,
          socket: {
            data(_socket, chunk: Uint8Array) {
              buf += new TextDecoder().decode(chunk);
            },
          },
        });
        await new Promise((r) => setTimeout(r, 0));
        expect(clientIds).toHaveLength(1);
        const idA = clientIds[0];
        if (idA === undefined) {
          throw new Error("expected client id");
        }

        const notifLine = await new Promise<string>((resolve, reject) => {
          const iv = setInterval(() => {
            const i = buf.indexOf("\n");
            if (i >= 0) {
              clearInterval(iv);
              resolve(buf.slice(0, i));
            }
          }, 5);
          const to = setTimeout(() => {
            clearInterval(iv);
            reject(new Error("timeout"));
          }, 5000);
          consentP = server.consent.requestConsent(idA, {
            requestId: "r-consent-1",
            prompt: "Test?",
          });
          void consentP.finally(() => clearTimeout(to));
        });

        const notif = JSON.parse(notifLine) as { method?: string };
        expect(notif.method).toBe("consent.request");

        sock.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "consent.respond",
            params: { requestId: "r-consent-1", approved: true },
          })}\n`,
        );

        await expect(consentP).resolves.toEqual({ approved: true, answerSource: "unknown" });
        sock.end();
      }
    } finally {
      await server.stop();
    }
  });

  test("extension.install over IPC asks the owner first, and installs nothing unanswered", async () => {
    const listenPath = testListenPath();
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const localIndex = new LocalIndex(db);

    const tmp = mkdtempSync(join(tmpdir(), "nimbus-ipc-ext-"));
    const extensionsDir = join(tmp, "extensions");
    const src = join(tmp, "src");
    mkdirSync(join(src, "dist"), { recursive: true });
    writeFileSync(
      join(src, "nimbus.extension.json"),
      JSON.stringify({
        id: "ipc.ext.demo",
        version: "2.0.0",
        entry: "dist/index.js",
      }),
      "utf8",
    );
    writeFileSync(join(src, "dist", "index.js"), "export const x = 1\n", "utf8");

    const server = createIpcServer({
      listenPath,
      vault: new MockVault(),
      version: "t",
      localIndex,
      dataDir: tmp,
      configDir: tmp,
      extensionsDir,
    });
    await server.start();
    try {
      // The first line the server sends is the HITL prompt, not a result: the gate runs before
      // anything is copied (Non-Negotiable 2). The helper then closes the socket without
      // answering, which the consent coordinator treats as a refusal.
      const line = await rpcCall(listenPath, "extension.install", { sourcePath: src });
      const notif = JSON.parse(line) as { method?: string; params?: { prompt?: string } };
      expect(notif.method).toBe("consent.request");
      expect(notif.params?.prompt).toContain("extension.install");
      expect(notif.params?.prompt).toContain("ipc.ext.demo");
    } finally {
      await server.stop();
    }
    expect(existsSync(join(extensionsDir, "ipc.ext.demo"))).toBe(false);
  });

  test("pending consent rejects when client disconnects", async () => {
    const listenPath = testListenPath();
    const clientIds: string[] = [];
    const server = createIpcServer({
      listenPath,
      vault: new MockVault(),
      version: "t",
      onClientConnected: (id) => {
        clientIds.push(id);
      },
    });
    await server.start();

    try {
      if (platform() === "win32") {
        const sock = net.createConnection(listenPath);
        await new Promise<void>((resolve, reject) => {
          sock.on("connect", () => resolve());
          sock.on("error", reject);
        });
        await new Promise<void>((r) => setImmediate(r));
        const idA = clientIds[0];
        if (idA === undefined) {
          throw new Error("expected client id");
        }
        const consentP = server.consent.requestConsent(idA, {
          requestId: "r-disc",
          prompt: "x",
        });
        await new Promise<void>((r) => setTimeout(r, 50));
        sock.destroy();
        await expect(consentP).rejects.toBeInstanceOf(ConsentDisconnectedError);
      } else {
        const sock = await Bun.connect({
          unix: listenPath,
          socket: {
            data() {},
          },
        });
        await new Promise((r) => setTimeout(r, 0));
        const idA = clientIds[0];
        if (idA === undefined) {
          throw new Error("expected client id");
        }
        const consentP = server.consent.requestConsent(idA, {
          requestId: "r-disc",
          prompt: "x",
        });
        await new Promise((r) => setTimeout(r, 50));
        sock.end();
        await expect(consentP).rejects.toBeInstanceOf(ConsentDisconnectedError);
      }
    } finally {
      await server.stop();
    }
  });
});
