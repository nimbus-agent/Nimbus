import { describe, expect, test } from "bun:test";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultTrivyConfig, type NimbusTrivyToml } from "../../config/trivy-toml.ts";
import type { SandboxPolicy } from "../../platform/sandbox/sandbox-policy.ts";
import {
  resolveTrivyBinary,
  TRIVY_DISABLED_REASON,
  trivyCachePath,
  trivyDatabaseMissing,
  trivyPreflight,
} from "./trivy-preflight.ts";

const BIN = join(tmpdir(), "nimbus-fake", "trivy");

function setup(over: Partial<NimbusTrivyToml> = {}): {
  cache: string;
  cleanup: () => void;
  seen: SandboxPolicy[];
  run: (opts?: {
    binary?: string | undefined;
    confine?: (p: SandboxPolicy) => string | null;
  }) => string | null;
} {
  const root = mkdtempSync(join(tmpdir(), "trivy-pre-"));
  const cache = join(root, "trivy-cache");
  const seen: SandboxPolicy[] = [];
  const cfg: NimbusTrivyToml = { ...defaultTrivyConfig(), enabled: true, ...over };
  return {
    cache,
    seen,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
    run: (opts = {}) =>
      trivyPreflight({
        config: () => cfg,
        cacheDir: cache,
        sandbox: {
          canConfine: (p) => {
            seen.push(p);
            return (opts.confine ?? (() => null))(p);
          },
        },
        resolveBinary: () => ("binary" in opts ? opts.binary : BIN),
      }),
  };
}

function putDb(cache: string, nextUpdate: string | null, withDb = true): void {
  mkdirSync(join(cache, "db"), { recursive: true });
  if (nextUpdate !== null) {
    writeFileSync(
      join(cache, "db", "metadata.json"),
      JSON.stringify({ Version: 2, NextUpdate: nextUpdate }),
    );
  }
  if (withDb) writeFileSync(join(cache, "db", "trivy.db"), "x");
}

describe("trivyPreflight (T9)", () => {
  test("a registered Trivy switched off in config refuses first, before any lookup", () => {
    const s = setup({ enabled: false });
    try {
      expect(s.run()).toBe(TRIVY_DISABLED_REASON);
      // The cli test (connector-status-trivy.test.ts) mirrors this exact text.
      expect(TRIVY_DISABLED_REASON).toBe("Trivy is disabled ([trivy] enabled = false)");
      expect(s.seen).toHaveLength(0);
    } finally {
      s.cleanup();
    }
  });

  test("the binary is missing", () => {
    const s = setup();
    try {
      const reason = s.run({ binary: undefined });
      expect(reason).toContain("Trivy is not installed");
      expect(s.seen).toHaveLength(0);
    } finally {
      s.cleanup();
    }
  });

  test("a scan policy the sandbox cannot confine names the reason", () => {
    const s = setup();
    try {
      const reason = s.run({ confine: () => "bwrap is missing" });
      expect(reason).toBe("the sandbox cannot confine Trivy on this machine: bwrap is missing");
      expect(s.seen).toHaveLength(1);
      expect(s.seen[0]?.permissions.network).toEqual([]);
    } finally {
      s.cleanup();
    }
  });

  test("a download policy the sandbox cannot confine, while online, says to go offline", () => {
    const s = setup();
    try {
      const reason = s.run({
        confine: (p) => (p.permissions.network.length > 0 ? "no host filter" : null),
      });
      expect(reason).toContain("no host filter");
      expect(reason).toContain("updates need a sandbox that can filter the network");
      expect(reason).toContain("set [trivy] offline = true and place a database");
      expect(s.seen).toHaveLength(2);
    } finally {
      s.cleanup();
    }
  });

  test("offline never asks about the download policy; a missing database is the reason", () => {
    const s = setup({ offline: true });
    try {
      const reason = s.run({
        confine: (p) => (p.permissions.network.length > 0 ? "no host filter" : null),
      });
      expect(s.seen).toHaveLength(1);
      expect(reason).toBe(
        `Trivy's vulnerability database is missing; set [trivy] offline = false once, or place one in ${join(s.cache, "db")}`,
      );
    } finally {
      s.cleanup();
    }
  });

  test("offline with a present database is ready, even one past its NextUpdate", () => {
    const s = setup({ offline: true });
    try {
      putDb(s.cache, "2020-01-01T00:00:00Z");
      expect(s.run()).toBeNull();
    } finally {
      s.cleanup();
    }
  });

  test("offline: a leftover db.old-* is restored BEFORE the database check sees no db (T3)", () => {
    const s = setup({ offline: true });
    try {
      putDb(s.cache, "2020-01-01T00:00:00Z");
      renameSync(join(s.cache, "db"), join(s.cache, "db.old-0123abcd"));
      expect(s.run()).toBeNull();
      expect(existsSync(join(s.cache, "db", "trivy.db"))).toBe(true);
      expect(existsSync(join(s.cache, "db.old-0123abcd"))).toBe(false);
    } finally {
      s.cleanup();
    }
  });

  test("offline: a hand-placed hard-linked trivy.db is refused with its own reason, not 'missing'", () => {
    const s = setup({ offline: true });
    try {
      putDb(s.cache, "2030-01-01T00:00:00Z");
      linkSync(join(s.cache, "db", "trivy.db"), join(s.cache, "second-name"));
      expect(s.run()).toBe(
        `Trivy's database at ${join(s.cache, "db")} is refused: it contains a hard-linked file`,
      );
    } finally {
      s.cleanup();
    }
  });

  test("offline: a leftover db.old-* beside a valid db is swept", () => {
    const s = setup({ offline: true });
    try {
      putDb(s.cache, "2030-01-01T00:00:00Z");
      mkdirSync(join(s.cache, "db.old-0123abcd"));
      expect(s.run()).toBeNull();
      expect(existsSync(join(s.cache, "db.old-0123abcd"))).toBe(false);
    } finally {
      s.cleanup();
    }
  });

  test("online with no database yet is ready (the first pass downloads it)", () => {
    const s = setup();
    try {
      expect(s.run()).toBeNull();
      expect(s.seen).toHaveLength(2);
    } finally {
      s.cleanup();
    }
  });
});

describe("trivyDatabaseMissing", () => {
  test("missing, malformed, no NextUpdate and no trivy.db all count as missing", () => {
    const s = setup();
    try {
      expect(trivyDatabaseMissing(s.cache)).toBe(true);
      putDb(s.cache, null);
      expect(trivyDatabaseMissing(s.cache)).toBe(true);
      writeFileSync(join(s.cache, "db", "metadata.json"), "{not json");
      expect(trivyDatabaseMissing(s.cache)).toBe(true);
      writeFileSync(join(s.cache, "db", "metadata.json"), JSON.stringify({ Version: 2 }));
      expect(trivyDatabaseMissing(s.cache)).toBe(true);
      writeFileSync(
        join(s.cache, "db", "metadata.json"),
        JSON.stringify({ NextUpdate: "not a date" }),
      );
      expect(trivyDatabaseMissing(s.cache)).toBe(true);
      writeFileSync(
        join(s.cache, "db", "metadata.json"),
        JSON.stringify({ NextUpdate: "2030-01-01T00:00:00Z" }),
      );
      rmSync(join(s.cache, "db", "trivy.db"));
      expect(trivyDatabaseMissing(s.cache)).toBe(true);
      writeFileSync(join(s.cache, "db", "trivy.db"), "x");
      expect(trivyDatabaseMissing(s.cache)).toBe(false);
    } finally {
      s.cleanup();
    }
  });
});

describe("resolveTrivyBinary and trivyCachePath", () => {
  test("a configured path resolves through realpath; a missing or non-file path is undefined", () => {
    const root = mkdtempSync(join(tmpdir(), "trivy-bin-"));
    try {
      const real = join(root, "trivy");
      writeFileSync(real, "#!/bin/sh\n");
      expect(resolveTrivyBinary(real, () => null)).toBe(realpathSync(real));
      expect(resolveTrivyBinary(join(root, "nope"), () => real)).toBeUndefined();
      expect(resolveTrivyBinary(root, () => null)).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("without a configured path it uses the PATH lookup, then realpath", () => {
    const root = mkdtempSync(join(tmpdir(), "trivy-path-"));
    try {
      const real = join(root, "trivy");
      writeFileSync(real, "x");
      expect(resolveTrivyBinary(undefined, () => real)).toBe(realpathSync(real));
      expect(resolveTrivyBinary(undefined, () => null)).toBeUndefined();
      expect(resolveTrivyBinary(undefined, () => join(root, "gone"))).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("the cache is a sibling of the sandbox directory, never under the data directory", () => {
    expect(trivyCachePath({ sandboxDir: join("x", "data", "sandbox") })).toBe(
      join("x", "data", "trivy-cache"),
    );
  });
});
