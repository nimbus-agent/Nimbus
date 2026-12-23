import { expect, test } from "bun:test";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { socketAnswers } from "./vault-setup-role.ts";

test("socketAnswers sees a listening gateway, and a missing socket as none", async () => {
  const name = `nimbus-setup-${String(process.pid)}`;
  const path =
    process.platform === "win32" ? `\\\\.\\pipe\\${name}` : join(tmpdir(), `${name}.sock`);
  expect(await socketAnswers(path)).toBe(false);
  const server = createServer();
  await new Promise<void>((done) => server.listen(path, done));
  try {
    expect(await socketAnswers(path)).toBe(true);
  } finally {
    await new Promise((done) => server.close(done));
  }
});
