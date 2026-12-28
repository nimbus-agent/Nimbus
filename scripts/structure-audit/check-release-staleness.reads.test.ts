import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { readChannel } from "./check-release-staleness/channel-reads.ts";
import {
  readConsumer,
  readIntended,
  readNpmLatest,
  readPublished,
  readTaggedRelease,
} from "./check-release-staleness/release-reads.ts";
import type { PackageSpec, TrainSpec } from "./check-release-staleness/train-manifest.ts";

/** `gh` is answered by the first entry whose text occurs in the command line; unmatched fails. */
type Answer = [match: string, stdout: string, httpStatus?: number];

const spies: { mockRestore: () => void }[] = [];
afterEach(() => {
  for (const s of spies.splice(0)) s.mockRestore();
});

function fakeGh(...answers: Answer[]): void {
  const run = (args: string[]) => {
    const hit = answers.find(([match]) => args.join(" ").includes(match));
    const failed = hit === undefined || hit[2] !== undefined;
    return {
      success: !failed,
      stdout: Buffer.from(failed ? "" : (hit?.[1] ?? "")),
      stderr: Buffer.from(hit?.[2] === undefined ? "" : `gh: nope (HTTP ${hit[2]})`),
    };
  };
  spies.push(spyOn(Bun, "spawnSync").mockImplementation(run as never));
}

function fakeFetch(answer: () => Response): void {
  spies.push(
    spyOn(globalThis, "fetch").mockImplementation((async () =>
      answer()) as unknown as typeof fetch),
  );
}

const b64 = (text: string) => Buffer.from(text).toString("base64");

const TRAIN: TrainSpec = {
  name: "t",
  source: { manifestRepo: "o/r", manifestFile: "m.json", manifestKey: ".", releaseAsset: "a.tgz" },
  channels: [],
};

const RELEASES = JSON.stringify([
  [
    {
      tag_name: "v1.2.0",
      draft: false,
      prerelease: false,
      published_at: "2026-01-02T00:00:00Z",
      assets: [{ name: "a.tgz" }],
    },
  ],
]);

const PKG: PackageSpec = {
  name: "p",
  npm: "@x/y",
  repo: "o/pkg",
  tagPattern: "^v(\\d+\\.\\d+\\.\\d+)$",
  consumers: [],
};

describe("readIntended", () => {
  test("reads the manifest version and the age of its bump", () => {
    fakeGh(
      ["contents/m.json", b64(JSON.stringify({ ".": "1.3.0" }))],
      ["commits?path=", new Date(Date.now() - 7_200_000).toISOString()],
    );
    const r = readIntended(TRAIN);
    expect(r.intended).toBe("1.3.0");
    expect(Math.round(r.intendedBumpAgeHours)).toBe(2);
  });

  test("answers an empty version and an unbounded age when the reads fail", () => {
    fakeGh();
    expect(readIntended(TRAIN)).toEqual({
      intended: "",
      intendedBumpAgeHours: Number.POSITIVE_INFINITY,
    });
  });
});

describe("the release list", () => {
  test("gives the published head and the tagged release", () => {
    fakeGh(["releases?per_page=100", RELEASES]);
    expect(readPublished(TRAIN)?.version).toBe("1.2.0");
    expect(readTaggedRelease(PKG)).toMatchObject({ status: "read", release: { version: "1.2.0" } });
  });

  test("tells a missing repo from a transient failure and from a bad body", () => {
    fakeGh(["releases", "", 404]);
    expect(readTaggedRelease(PKG)).toEqual({ release: null, status: "absent" });
    fakeGh(["releases", "", 502]);
    expect(readPublished(TRAIN)).toBeNull();
    fakeGh(["releases", "not json"]);
    expect(readTaggedRelease(PKG)).toEqual({ release: null, status: "indeterminate" });
  });
});

describe("readNpmLatest", () => {
  test("parses the registry document, and answers null for an error status or a throw", async () => {
    const doc = { "dist-tags": { latest: "2.0.0" }, time: { "2.0.0": "2026-01-01T00:00:00Z" } };
    fakeFetch(() => new Response(JSON.stringify(doc)));
    expect((await readNpmLatest("@x/y"))?.version).toBe("2.0.0");
    fakeFetch(() => new Response("", { status: 500 }));
    expect(await readNpmLatest("@x/y")).toBeNull();
    fakeFetch(() => {
      throw new Error("offline");
    });
    expect(await readNpmLatest("@x/y")).toBeNull();
  });
});

describe("readConsumer", () => {
  const consumer = { repo: "o/c", lockfile: "bun.lock" };
  const lock = b64(`{ "packages": { "@x/y": ["@x/y@1.0.0", "", {}, ""] } }`);

  test("reads the resolved version and whether a bump is open", () => {
    fakeGh(["contents/bun.lock", lock], ["pr list", "[]"]);
    expect(readConsumer(consumer, "@x/y")).toMatchObject({
      status: "read",
      resolved: "1.0.0",
      bumpPrOpen: false,
    });
  });

  test.each([
    ["the list cannot be read", undefined],
    ["the body is not JSON", "nope"],
    ["the body is not a list", "{}"],
    [
      "the page is full",
      JSON.stringify(Array(100).fill({ title: "unrelated", headRefName: "topic" })),
    ],
  ])("cannot tell whether a bump is open when %s", (_why, body) => {
    const answers: Answer[] = [["contents/bun.lock", lock]];
    if (body !== undefined) answers.push(["pr list", body]);
    fakeGh(...answers);
    expect(readConsumer(consumer, "@x/y").bumpPrOpen).toBeNull();
  });

  test("tells a missing lockfile from a package that is not in it", () => {
    fakeGh(["contents/bun.lock", "", 404]);
    expect(readConsumer(consumer, "@x/y").status).toBe("absent");
    fakeGh(["contents/bun.lock", b64("{}")]);
    expect(readConsumer(consumer, "@x/y").status).toBe("not-a-dependency");
  });
});

describe("readChannel", () => {
  test("reads a brew and a scoop version, and reports a failed read", async () => {
    fakeGh(["contents/f.rb", b64('  version "1.2.0"\n')]);
    expect(await readChannel({ kind: "brew", repo: "o/tap", path: "f.rb" }, null)).toMatchObject({
      status: "read",
      version: "1.2.0",
    });
    fakeGh(["contents/s.json", b64('{"version":"1.1.0"}')]);
    expect(await readChannel({ kind: "scoop", repo: "o/b", path: "s.json" }, null)).toMatchObject({
      version: "1.1.0",
    });
    fakeGh(["contents", "", 404]);
    expect(await readChannel({ kind: "brew", repo: "o/tap", path: "f.rb" }, null)).toMatchObject({
      status: "absent",
    });
  });

  test("reads the linux index from the served URL", async () => {
    fakeFetch(() => new Response("", { status: 503 }));
    expect(await readChannel({ kind: "linux", url: "https://example.test/P" }, null)).toMatchObject(
      {
        status: "indeterminate",
      },
    );
  });

  const winget = { kind: "winget" as const, wingetRepo: "o/winget", package: "A.B" };

  test("counts winget as covered by a merged manifest or an open PR", async () => {
    expect((await readChannel(winget, null)).covered).toBe(true);
    fakeGh(["contents/manifests", "3"]);
    expect((await readChannel(winget, "1.2.0")).covered).toBe(true);
    fakeGh(["contents/manifests", "", 404], ["pr list", "1"]);
    expect((await readChannel(winget, "1.2.0")).covered).toBe(true);
    fakeGh(["contents/manifests", "", 404], ["pr list", "0"]);
    expect((await readChannel(winget, "1.2.0")).covered).toBe(false);
  });

  test("does not call winget uncovered when neither read answers", async () => {
    fakeGh(["contents/manifests", "", 500]);
    const reading = await readChannel(winget, "1.2.0");
    expect(reading.status).toBe("indeterminate");
  });
});
