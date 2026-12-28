import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { IPCClient } from "../ipc-client/index.ts";
import { errnoCode, errorMessage } from "./extension-clone/context.ts";
import { runExtensionClone } from "./extension-clone.ts";
import {
  baseManifest,
  reply,
  setupExtensionCloneTests,
} from "./testing/extension-clone.test-helpers.ts";

const fixture = setupExtensionCloneTests();
const { stage, harness } = fixture;

/** What changes between the `--into` check and the write, and what the gateway may reply. */
describe("nimbus extension clone, when the ground moves under it", () => {
  test("a directory that appears while the package is fetched is left alone", async () => {
    const s = await stage(baseManifest("acme/tool"));
    const h = harness();
    const into = join(fixture.cwd, "tool");
    const client = {
      call: async () => {
        mkdirSync(into);
        writeFileSync(join(into, "mine.txt"), "mine");
        return reply(s);
      },
    } as unknown as IPCClient;
    expect(await runExtensionClone(["acme/tool"], { ...h.deps, client })).toBe(1);
    expect(h.err()).toBe(`${into} appeared while cloning; nothing was written\n`);
  });

  test("a reply that is not an object is an unexpected staging path", async () => {
    const h = harness();
    const client = { call: async () => "nonsense" } as unknown as IPCClient;
    expect(await runExtensionClone(["acme/tool"], { ...h.deps, client })).toBe(1);
    expect(h.err()).toBe("the gateway returned an unexpected staging path; nothing was written\n");
  });

  test("a failure the gateway did not name as a refusal is not swallowed", async () => {
    const h = harness({ error: new Error("socket closed") });
    await expect(runExtensionClone(["acme/tool"], h.deps)).rejects.toThrow("socket closed");
  });
});

describe("errnoCode", () => {
  test("is the code of a filesystem error, and nothing for a throw of nothing", () => {
    expect(errnoCode(Object.assign(new Error("x"), { code: "EEXIST" }))).toBe("EEXIST");
    expect(errnoCode(undefined)).toBeUndefined();
  });
});

describe("errorMessage", () => {
  test("is an Error's message, and the text of anything else thrown", () => {
    expect(errorMessage(new Error("boom"))).toBe("boom");
    expect(errorMessage("socket closed")).toBe("socket closed");
  });
});
