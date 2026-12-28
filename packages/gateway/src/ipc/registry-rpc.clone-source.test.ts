import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { buildTestRegistry } from "../extensions/registry/__fixtures__/build-test-registry.ts";
import { dispatchRegistryRpc } from "./registry-rpc.ts";
import { fetchBag, setupRegistryRpcTests } from "./testing/registry-rpc.test-helpers.ts";

const scene = setupRegistryRpcTests();
const { pin } = scene;

describe("registry.cloneSource", () => {
  const clone = (params: unknown) =>
    dispatchRegistryRpc({
      method: "registry.cloneSource",
      params,
      db: scene.db,
      fetch: fetchBag(),
      cloneStagingDir: join(scene.tmp, "staging"),
    });

  async function publish(): Promise<void> {
    const dir = join(scene.tmp, "reg");
    await buildTestRegistry(dir, {
      id: "acme.tool",
      versions: [{ version: "1.0.0" }, { version: "1.1.0" }],
    });
    pin("main", dir);
  }

  test("takes the newest version from whichever registry has the id", async () => {
    await publish();
    expect(await clone({ id: "acme.tool" })).toMatchObject({
      kind: "hit",
      value: { id: "acme.tool", version: "1.1.0", registry: "main" },
    });
  });

  test("a named registry and version are the ones cloned", async () => {
    await publish();
    expect(await clone({ id: "acme.tool", registry: "main", version: "1.0.0" })).toMatchObject({
      kind: "hit",
      value: { version: "1.0.0", registry: "main" },
    });
  });

  test("a blank registry or version is refused by name before anything is fetched", async () => {
    await expect(clone({ id: "acme.tool", registry: " " })).rejects.toThrow(
      "ERR_INVALID_PARAMS: registry (non-empty string) required",
    );
    await expect(clone({ id: "acme.tool", version: 1 })).rejects.toThrow(
      "ERR_INVALID_PARAMS: version (non-empty string) required",
    );
  });
});
