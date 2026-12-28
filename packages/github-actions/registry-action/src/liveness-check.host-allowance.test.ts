import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { signIndex, validatePublish } from "../../../registry-format/src/index.ts";
import * as gitTree from "./git-tree.ts";
import type { ActionIo } from "./report.ts";
import { runSign } from "./sign.ts";
import {
  LIVENESS_KEY,
  setIndexLivenessKey,
  setupLivenessCheckTests,
} from "./testing/liveness-check.test-helpers.ts";
import {
  makeExtension,
  makeRegistryRepo,
  pushMaintainer,
  type RegistryRepo,
  ROOT_KEY_INPUT,
  writePublish,
} from "./testing/registry-repo.ts";

setDefaultTimeout(60_000);

const fixture = setupLivenessCheckTests();
const { check } = fixture;

describe("the run-wide host allowance", () => {
  const hostsOf = (prefix: string, n: number): string[] =>
    Array.from({ length: n }, (_, i) => `${prefix}${String(i)}.example.com`);

  /** A fresh registry holding the given packages, signed, and naming a liveness key. */
  async function registryWith(
    pkgs: ReadonlyArray<{ id: string; network: string[] }>,
  ): Promise<RegistryRepo> {
    const r = await makeRegistryRepo(join(fixture.tmp, "big"));
    for (const o of pkgs) writePublish(r.maintainer, await makeExtension(fixture.scratch, o));
    pushMaintainer(r, "main", "publish");
    const io: ActionIo = { annotate: () => {}, summary: () => {}, log: () => {} };
    await runSign(
      { workspace: r.workspace, rootKey: ROOT_KEY_INPUT },
      {
        validate: validatePublish,
        sign: signIndex,
        git: gitTree,
        io,
        tmpdir: () => fixture.scratch,
      },
    );
    await setIndexLivenessKey(r, LIVENESS_KEY);
    return r;
  }

  test("two packages whose hosts together exceed the cap: the second gets no hosts", async () => {
    fixture.repo = await registryWith([
      { id: "acme/first", network: hostsOf("a", 300) },
      { id: "acme/second", network: hostsOf("b", 300) },
    ]);
    const r = await check();
    expect(r.extensions["acme/first@1.0.0"]?.hosts).toEqual({ declared: 300, answered: 300 });
    expect(r.extensions["acme/second@1.0.0"]).toBeDefined();
    expect(r.extensions["acme/second@1.0.0"]?.hosts).toBeUndefined();
    expect(fixture.probed).toHaveLength(300);
    expect(
      fixture.logs.some(
        (l) => l.includes("acme/second@1.0.0") && l.includes("run host allowance spent"),
      ),
    ).toBe(true);
  });

  test("a package over the cap alone gets no hosts, and spends none of the allowance", async () => {
    fixture.repo = await registryWith([
      { id: "acme/a-huge", network: hostsOf("h", 501) },
      { id: "acme/b-small", network: hostsOf("s", 5) },
    ]);
    const r = await check();
    expect(r.extensions["acme/a-huge@1.0.0"]?.hosts).toBeUndefined();
    expect(r.extensions["acme/b-small@1.0.0"]?.hosts).toEqual({ declared: 5, answered: 5 });
    expect(
      fixture.logs.some((l) => l.includes("acme/a-huge@1.0.0") && l.includes("more than 500")),
    ).toBe(true);
    for (const e of Object.values(r.extensions)) {
      if (e.hosts !== undefined) expect(e.hosts.answered).toBeLessThanOrEqual(e.hosts.declared);
    }
  });
});

describe("an index that names no liveness key", () => {
  test("runs no extension code and probes nothing, and writes an empty results file", async () => {
    await setIndexLivenessKey(fixture.repo, undefined);
    const r = await check();
    expect(r.extensions).toEqual({});
    expect(fixture.calls).toEqual([]);
    expect(fixture.probed).toEqual([]);
    expect(JSON.parse(readFileSync(fixture.out, "utf8"))).toEqual({
      format: 1,
      nimbusVersion: "10.14.1",
      extensions: {},
    });
    expect(
      fixture.logs.some((l) => l.startsWith("::notice::") && l.includes("set-liveness-key")),
    ).toBe(true);
  });
});
