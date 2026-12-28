import { describe, expect, test } from "bun:test";
import { memVault, newIndex } from "../../test/fixtures/data-test-helpers.ts";
import { resolvePersonForSync } from "../people/linker.ts";
import { upsertBlameLines } from "../security/blame-store.ts";
import { dispatchDataRpc } from "./data-rpc.ts";

// The 12.7.3 Windows smoke pass: the Delete dialog said "Deletes 0 items" for `blame` while the
// delete erased 73,277 blame lines. The preview now carries the count the CLI prints.
describe("data.getDeletePreflight blame lines", () => {
  test("counts the blame cache for blame and filesystem, and 0 for any other service", async () => {
    const idx = newIndex();
    upsertBlameLines(idx.rawDb, "/repo", "a.ts", [
      { lineNo: 1, commitSha: "c1", authorName: "A", authorEmail: "a@x", authorTimeMs: 1 },
      { lineNo: 2, commitSha: "c2", authorName: "B", authorEmail: "b@x", authorTimeMs: 2 },
    ]);
    const ctx: Parameters<typeof dispatchDataRpc>[2] = {
      index: idx,
      vault: memVault(),
      platform: "linux",
      nimbusVersion: "0.0.0-test",
    };
    const count = async (service: string): Promise<unknown> => {
      const r = await dispatchDataRpc("data.getDeletePreflight", { service }, ctx);
      return r.kind === "hit" ? (r.value as { blameLineCount?: number }).blameLineCount : "miss";
    };
    expect(await count("blame")).toBe(2);
    expect(await count("filesystem")).toBe(2);
    expect(await count("github")).toBe(0);
  });
});

test("data.getDeletePreflight counts the people only that service led to", async () => {
  const idx = newIndex();
  resolvePersonForSync(idx.rawDb, { githubLogin: "sam", displayName: "Sam" });
  const ctx: Parameters<typeof dispatchDataRpc>[2] = {
    index: idx,
    vault: memVault(),
    platform: "linux",
    nimbusVersion: "0.0.0-test",
  };
  const r = await dispatchDataRpc("data.getDeletePreflight", { service: "github" }, ctx);
  expect(r).toMatchObject({ kind: "hit", value: { itemCount: 0, peopleCount: 1 } });
});

// v12.7.3 smoke pass: a relative `output` was written inside the gateway's working folder.
describe("data.export and data.import refuse relative paths", () => {
  test("before any approval is asked or file is read", async () => {
    const ctx: Parameters<typeof dispatchDataRpc>[2] = {
      index: newIndex(),
      vault: memVault(),
      platform: "linux",
      nimbusVersion: "0.0.0-test",
    };
    await expect(
      dispatchDataRpc("data.export", { output: "rel/out.tar.gz", passphrase: "pw" }, ctx),
    ).rejects.toThrow("output must be an absolute path");
    await expect(
      dispatchDataRpc("data.import", { bundlePath: "rel/in.tar.gz", passphrase: "pw" }, ctx),
    ).rejects.toThrow("bundlePath must be an absolute path");
  });
});
