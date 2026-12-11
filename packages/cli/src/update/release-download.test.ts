import { describe, expect, test } from "bun:test";

import {
  checkBase,
  compareVersions,
  downloadReleaseFile,
  type FetchLike,
  resolveLatestTag,
} from "./release-download.ts";

const BASE = "https://example.test/o/r";

function redirect(location: string, status = 302): FetchLike {
  return async () => new Response(null, { status, headers: { location } });
}

describe("resolveLatestTag", () => {
  test("takes the tag from the /releases/latest redirect", async () => {
    const tag = await resolveLatestTag({
      base: BASE,
      fetch: redirect(`${BASE}/releases/tag/v12.7.0`),
    });
    expect(tag).toBe("v12.7.0");
  });

  test("refuses a pre-release, a non-tag and a non-redirect", async () => {
    for (const f of [
      redirect(`${BASE}/releases/tag/v12.7.0-rc.1`),
      redirect(`${BASE}/releases`),
      redirect(`${BASE}/releases/tag/v12.7.0`, 200),
    ]) {
      await expect(resolveLatestTag({ base: BASE, fetch: f })).rejects.toThrow();
    }
  });
});

describe("checkBase", () => {
  test("accepts https, and loopback http only when a test allows it", () => {
    const f: FetchLike = async () => new Response();
    expect(() => checkBase({ base: BASE, fetch: f })).not.toThrow();
    expect(() => checkBase({ base: "http://127.0.0.1:9/x", fetch: f })).toThrow("not https");
    expect(() =>
      checkBase({ base: "http://127.0.0.1:9/x", fetch: f, allowHttpLoopback: true }),
    ).not.toThrow();
    expect(() =>
      checkBase({ base: "http://evil.test/x", fetch: f, allowHttpLoopback: true }),
    ).toThrow();
  });
});

describe("downloadReleaseFile", () => {
  test("reads a file from the tag's download directory", async () => {
    let asked = "";
    const body = await downloadReleaseFile(
      {
        base: BASE,
        fetch: async (url) => {
          asked = url;
          return new Response("hello");
        },
      },
      "v1.2.3",
      "SHA256SUMS",
    );
    expect(asked).toBe(`${BASE}/releases/download/v1.2.3/SHA256SUMS`);
    expect(new TextDecoder().decode(body)).toBe("hello");
  });

  test("refuses a missing file and one past 1 MiB", async () => {
    await expect(
      downloadReleaseFile(
        { base: BASE, fetch: async () => new Response("no", { status: 404 }) },
        "v1.2.3",
        "x",
      ),
    ).rejects.toThrow("HTTP 404");
    const big = new Uint8Array(1024 * 1024 + 1);
    await expect(
      downloadReleaseFile({ base: BASE, fetch: async () => new Response(big) }, "v1.2.3", "x"),
    ).rejects.toThrow("larger than");
  });
});

describe("compareVersions", () => {
  test("orders releases and puts a pre-release before its release", () => {
    expect(compareVersions("12.7.0", "12.6.9")).toBe(1);
    expect(compareVersions("12.6.0", "12.6.0")).toBe(0);
    expect(compareVersions("v9.10.0", "9.9.0")).toBe(1);
    expect(compareVersions("12.7.0", "12.7.0-rc.1")).toBe(1);
    expect(compareVersions("12.7.0-rc.1", "12.7.0")).toBe(-1);
    expect(compareVersions("1.0.0", "2.0.0")).toBe(-1);
  });
});
