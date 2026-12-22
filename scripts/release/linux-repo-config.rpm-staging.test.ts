import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_RETAINED_RELEASES,
  downloadVerifiedRpm,
  rpmAssetName,
  stableVersionsNewestFirst,
  stageRetainedRpms,
} from "./linux-repo-config.ts";

describe("stableVersionsNewestFirst", () => {
  test("keeps only stable v tags, newest first by semver and not by string", () => {
    expect(
      stableVersionsNewestFirst([
        "v9.2.1",
        "v10.14.1",
        "v10.2.0",
        "v11.0.0-rc.1",
        "client-v1.0.0",
        "site-10.14.1-1-1",
        "not-a-version",
      ]),
    ).toEqual(["10.14.1", "10.2.0", "9.2.1"]);
  });
});

describe("stageRetainedRpms", () => {
  function stage(
    tags: readonly string[],
    currentVersion: string,
    retain: number | undefined,
    missing: readonly string[] = [],
  ): string[] {
    const fetched: string[] = [];
    stageRetainedRpms({
      tags,
      currentVersion,
      retain,
      fetchRpm: (version) => {
        fetched.push(version);
        return !missing.includes(version);
      },
    });
    return fetched;
  }

  test("fetches the newest releases up to retain, never the one already staged", () => {
    expect(stage(["v4.0.0", "v3.0.0", "v2.0.0", "v1.0.0"], "4.0.0", 3)).toEqual(["3.0.0", "2.0.0"]);
  });

  test("an abandoned release with no assets costs no slot: the next one fills it", () => {
    expect(stage(["v4.0.0", "v3.0.0", "v2.0.0", "v1.0.0"], "4.0.0", 3, ["3.0.0"])).toEqual([
      "3.0.0",
      "2.0.0",
      "1.0.0",
    ]);
  });

  test("re-publishing an old tag still fetches the newest, so retention can keep them", () => {
    expect(stage(["v4.0.0", "v3.0.0", "v2.0.0", "v1.0.0"], "1.0.0", 3)).toEqual([
      "4.0.0",
      "3.0.0",
      "2.0.0",
    ]);
  });

  test("retain 1 fetches nothing when the release being published is the newest", () => {
    expect(stage(["v2.0.0", "v1.0.0"], "2.0.0", 1)).toEqual([]);
  });

  test("the default retention applies when none is configured", () => {
    const tags = ["v5.0.0", "v4.0.0", "v3.0.0", "v2.0.0", "v1.0.0"];
    expect(stage(tags, "5.0.0", undefined)).toHaveLength(DEFAULT_RETAINED_RELEASES - 1);
  });

  test("a failure while fetching stops the publish", () => {
    expect(() =>
      stageRetainedRpms({
        tags: ["v2.0.0", "v1.0.0"],
        currentVersion: "2.0.0",
        retain: 2,
        fetchRpm: () => {
          throw new Error("checksum mismatch");
        },
      }),
    ).toThrow("checksum mismatch");
  });
});

describe("downloadVerifiedRpm", () => {
  const VERSION = "1.2.3";
  const RPM = rpmAssetName(VERSION);
  const BODY = "rpm body";
  const SHA = new Bun.CryptoHasher("sha256").update(BODY).digest("hex");

  function withDir<T>(run: (dir: string) => T): T {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-linux-repo-"));
    try {
      return run(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** A stand-in for `gh release download`: writes what the release holds into `--dir`. */
  function gh(files: Record<string, string>, result: { status: number; stderr: string }) {
    return (args: readonly string[]) => {
      const dir = args[args.indexOf("--dir") + 1] ?? "";
      for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
      return result;
    };
  }
  const OK = { status: 0, stderr: "" };

  test("moves a verified RPM into the yum tree and leaves nothing else there", () => {
    withDir((dir) => {
      const run = gh({ [RPM]: BODY, SHA256SUMS: `${SHA}  ${RPM}\n` }, OK);
      expect(downloadVerifiedRpm(VERSION, dir, run)).toBe(true);
      expect(readdirSync(dir)).toEqual([RPM]);
      expect(readFileSync(join(dir, RPM), "utf8")).toBe(BODY);
    });
  });

  test("a checksum mismatch throws and stages nothing", () => {
    withDir((dir) => {
      const wrong = "0".repeat(64);
      const run = gh({ [RPM]: BODY, SHA256SUMS: `${wrong}  ${RPM}\n` }, OK);
      expect(() => downloadVerifiedRpm(VERSION, dir, run)).toThrow("checksum mismatch");
      expect(readdirSync(dir)).toEqual([]);
    });
  });

  // The second message is what gh 2.96.0 printed for a real release whose assets match no pattern.
  for (const stderr of ["no assets to download", "no assets match the file pattern"]) {
    test(`a release gh answers with "${stderr}" is missing, not a failure`, () => {
      withDir((dir) => {
        const run = gh({}, { status: 1, stderr });
        expect(downloadVerifiedRpm(VERSION, dir, run)).toBe(false);
        expect(readdirSync(dir)).toEqual([]);
      });
    });
  }

  test("a release holding SHA256SUMS but no RPM is missing", () => {
    withDir((dir) => {
      expect(downloadVerifiedRpm(VERSION, dir, gh({ SHA256SUMS: "" }, OK))).toBe(false);
      expect(readdirSync(dir)).toEqual([]);
    });
  });

  test("an RPM with no SHA256SUMS throws: nothing unverified is ever published", () => {
    withDir((dir) => {
      expect(() => downloadVerifiedRpm(VERSION, dir, gh({ [RPM]: BODY }, OK))).toThrow(
        "SHA256SUMS",
      );
      expect(readdirSync(dir)).toEqual([]);
    });
  });

  test("any other gh failure throws rather than quietly shrinking the channel", () => {
    withDir((dir) => {
      const run = gh({}, { status: 1, stderr: "HTTP 503: Service Unavailable" });
      expect(() => downloadVerifiedRpm(VERSION, dir, run)).toThrow("503");
    });
  });
});
