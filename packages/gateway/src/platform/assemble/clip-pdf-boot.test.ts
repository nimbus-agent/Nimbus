import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Logger } from "pino";
import { resetLayeredConfigsForTests } from "../../config/layered-config.ts";
import { LocalIndex } from "../../index/local-index.ts";
import type { PlatformPaths } from "../paths.ts";
import { bootClipPdf } from "./clip-pdf-boot.ts";
import type { HttpSidecarOpts } from "./http-sidecar.ts";

let dir: string;
let db: Database;

beforeEach(() => {
  resetLayeredConfigsForTests();
  dir = mkdtempSync(join(tmpdir(), "nimbus-clip-pdf-boot-"));
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
});

afterEach(() => {
  resetLayeredConfigsForTests();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function paths(demo: boolean): PlatformPaths {
  return {
    configDir: dir,
    sandboxDir: join(dir, "sandbox"),
    ...(demo ? { demo: true as const } : {}),
  } as PlatformPaths;
}

function boot(demo: boolean): {
  httpSidecarOpts: HttpSidecarOpts;
  stops: Array<() => void>;
  warns: string[];
} {
  const httpSidecarOpts: HttpSidecarOpts = {};
  const stops: Array<() => void> = [];
  const warns: string[] = [];
  bootClipPdf({
    db,
    paths: paths(demo),
    sandboxRunner: undefined,
    httpSidecarOpts,
    sidecarStops: stops,
    syncLogger: { warn: (m: unknown) => warns.push(String(m)) } as unknown as Pick<Logger, "warn">,
  });
  return { httpSidecarOpts, stops, warns };
}

const REQ = { url: "https://pub.example/a.pdf", capturedAt: 1 };

describe("bootClipPdf", () => {
  test("a demo-rooted gateway mounts nothing (I41)", () => {
    const b = boot(true);
    expect(b.httpSidecarOpts.clipPdf).toBeUndefined();
    expect(b.stops).toHaveLength(0);
  });

  test("otherwise sets the one service and pushes the runner's stop", async () => {
    const b = boot(false);
    expect(b.httpSidecarOpts.clipPdf).toBeDefined();
    expect(b.stops).toHaveLength(1);
    b.stops[0]?.();
  });

  test("the service reads the process environment: a proxy there refuses the clip", async () => {
    const saved = process.env["HTTPS_PROXY"];
    process.env["HTTPS_PROXY"] = "http://proxy.invalid:3128";
    try {
      const service = boot(false).httpSidecarOpts.clipPdf;
      expect(await service?.acquire(REQ, "laptop")).toEqual({
        ok: false,
        error: "proxy_configured",
      });
    } finally {
      if (saved === undefined) delete process.env["HTTPS_PROXY"];
      else process.env["HTTPS_PROXY"] = saved;
    }
  });

  test("an unconfinable extractor refuses before any download, warning once per reason", async () => {
    const proxies = [
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "ALL_PROXY",
      "http_proxy",
      "https_proxy",
      "all_proxy",
    ];
    const saved = proxies.map((k) => [k, process.env[k]] as const);
    for (const k of proxies) delete process.env[k];
    try {
      const b = boot(false);
      for (let i = 0; i < 2; i++) {
        expect(await b.httpSidecarOpts.clipPdf?.acquire(REQ, "laptop")).toEqual({
          ok: false,
          error: "extract_unavailable",
        });
      }
      expect(b.warns).toHaveLength(1);
      expect(db.query("SELECT COUNT(*) AS n FROM egress_ledger").get()).toEqual({ n: 0 });
    } finally {
      for (const [k, v] of saved) if (v !== undefined) process.env[k] = v;
    }
  });
});
