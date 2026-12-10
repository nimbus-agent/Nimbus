import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureOutput } from "../../test/helpers/cli-output.ts";
import { createMockIpcClient } from "../../test/helpers/mock-ipc-client.ts";
import { runExtensionInstall } from "./extension.ts";

/**
 * Phase 9 slice 5a: the gateway refuses a relative `publisherKeyPath`, so the CLI sends an
 * absolute one. An absolute key path is sent as it is (the relative case is in extension.test.ts).
 */
const out = captureOutput();
const origIsTty = process.stdout.isTTY;

beforeEach(() => {
  out.reset();
  Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: false });
});
afterEach(() => {
  Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: origIsTty });
});
afterAll(() => {
  out.restore();
});

test("an absolute --publisher-key is sent unchanged", async () => {
  const key = join(tmpdir(), "nimbus-pub.key");
  const { client, calls } = createMockIpcClient([{ id: "a", version: "1", installPath: "/p" }]);
  await runExtensionInstall(client, ["install", ".", "--publisher-key", key, "--yes"], ["."]);
  expect(calls[0]?.params).toMatchObject({ publisherKeyPath: key });
});
