import { describe, expect, test } from "bun:test";
import { createServer } from "node:net";
import { join } from "node:path";
import { explainStartFailure } from "./start-failure.ts";

function failure(message: string, more: Record<string, unknown>): Error {
  return Object.assign(new Error(message), more);
}

describe("explainStartFailure", () => {
  test("the real error of a second listener on the same socket is a plain sentence", async () => {
    const path =
      process.platform === "win32"
        ? `\\\\.\\pipe\\nimbus-start-failure-${process.pid}`
        : join("/tmp", `nimbus-start-failure-${process.pid}.sock`); // cross-platform-ok
    const first = createServer();
    await new Promise<void>((resolve) => first.listen(path, resolve));
    try {
      const err = await new Promise<Error>((resolve) => {
        createServer().once("error", resolve).listen(path);
      });
      const said = explainStartFailure(err, path);
      expect(said).toBeString();
      expect(said).toContain("already running");
      expect(said).toContain("nimbus status");
    } finally {
      await new Promise((resolve) => first.close(resolve));
    }
  });

  test("the refusal of a live unix socket, which names the path in its text, is one too", () => {
    const err = failure("another process is listening on /run/nimbus.sock", { code: "EADDRINUSE" });
    expect(explainStartFailure(err, "/run/nimbus.sock")).toContain("already running");
  });

  test("another port in use, another error and a thrown value stay as they are", () => {
    const port = failure("listen EADDRINUSE: address already in use 127.0.0.1:7475", {
      code: "EADDRINUSE",
      address: "127.0.0.1",
    });
    const other = failure("disk full", { code: "ENOSPC" });
    expect(explainStartFailure(port, "/run/nimbus.sock")).toBe(port);
    expect(explainStartFailure(other, "/run/nimbus.sock")).toBe(other);
    expect(explainStartFailure("boom", "/run/nimbus.sock")).toBe("boom");
  });
});
