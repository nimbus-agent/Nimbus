import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runMediaPass } from "./media-pass.ts";
import { readCursor } from "./media-pass-state.ts";
import { cloudDeps, setupMediaPassTests } from "./testing/media-pass.test-helpers.ts";

/**
 * Host-EXACT, never a substring.
 *
 * `url.includes("photoslibrary.googleapis.com")` would also match
 * `https://evil.example/?x=photoslibrary.googleapis.com` — the precise host confusion the cloud
 * arm's credential rule exists to prevent. A fake that dispatches on a substring, or an assertion
 * that accepts one, is weaker than the code it guards: it would keep passing if the resolver
 * started sending its bearer to the wrong host. CodeQL flags the pattern
 * (`js/incomplete-url-substring-sanitization`) and is right to.
 */
function isHost(url: string, host: string): boolean {
  try {
    return new URL(url).host === host;
  } catch {
    return false;
  }
}

const fixture = setupMediaPassTests();
const { addDriveItem, addPhotosItem, deps } = fixture;

describe("runMediaPass — cloud budget, stop reasons and rendition (PR 3)", () => {
  function cloudScratchDir(): string {
    return mkdtempSync(join(tmpdir(), "nimbus-cloud-scratch-"));
  }

  test("deletes a cloud AV scratch file after a SUCCESSFUL understanding", async () => {
    addDriveItem("cav-ok", { modality: "av" });
    const scratchDir = cloudScratchDir();
    const summary = await runMediaPass(
      deps({
        scratchDir,
        cloudBytes: cloudDeps({ fetchFn: async () => new Response("video-bytes") }),
      }),
    );
    expect(summary.understood).toBe(1);
    expect(readdirSync(scratchDir).filter((n) => n.startsWith("nimbus-media-"))).toEqual([]);
  });

  test("deletes the scratch file even when understanding THROWS", async () => {
    addDriveItem("cav-throw", { modality: "av" });
    const scratchDir = cloudScratchDir();
    await runMediaPass(
      deps({
        scratchDir,
        cloudBytes: cloudDeps({ fetchFn: async () => new Response("video-bytes") }),
        gate: {
          enabled: true,
          capabilityDisabled: false,
          // Throws SYNCHRONOUSLY, unlike a throw from `understand()` — which `understandArtifact`
          // already catches internally and turns into `transcribe_failed`. This is the one call in
          // the gate NOT wrapped in a try/catch, so it is what actually exercises the throwing path
          // through this loop's own `finally`, rather than the ordinary skip branch.
          understanderFor: () => {
            throw new Error("model died");
          },
          gpu: { acquire: async () => () => undefined, touch: () => undefined },
        },
      }),
    ).catch(() => undefined);
    expect(readdirSync(scratchDir).filter((n) => n.startsWith("nimbus-media-"))).toEqual([]);
  });

  test("a google_photos candidate resolves its byte URL before fetching bytes — an indexed baseUrl would be expired", async () => {
    addPhotosItem("cphoto-a");
    const calls: string[] = [];
    const summary = await runMediaPass(
      deps({
        scratchDir: cloudScratchDir(),
        cloudBytes: cloudDeps({
          fetchFn: async (url) => {
            calls.push(url);
            if (isHost(url, "photoslibrary.googleapis.com")) {
              return new Response(JSON.stringify({ baseUrl: "https://photos.example.test/real" }), {
                status: 200,
                headers: { "content-type": "application/json" },
              });
            }
            return new Response("photo-bytes");
          },
        }),
      }),
    );
    expect(summary.understood).toBe(1);
    expect(calls.some((u) => isHost(u, "photoslibrary.googleapis.com"))).toBe(true);
    expect(calls.some((u) => u.startsWith("https://photos.example.test/real"))).toBe(true);
  });

  test("a google_photos fetch with preferRenditions records the downsized rendition; Drive never varies", async () => {
    addPhotosItem("crend-photo");
    addDriveItem("crend-drive");
    const summary = await runMediaPass(
      deps({
        scratchDir: cloudScratchDir(),
        preferRenditions: true,
        cloudBytes: cloudDeps({
          fetchFn: async (url) => {
            if (isHost(url, "photoslibrary.googleapis.com")) {
              return new Response(JSON.stringify({ baseUrl: "https://photos.example.test/real" }), {
                status: 200,
                headers: { "content-type": "application/json" },
              });
            }
            return new Response("bytes");
          },
        }),
      }),
    );
    expect(summary.understood).toBe(2);

    const rows = fixture.db
      .query<{ external_id: string; metadata: string | null; body: string }, []>(
        "SELECT external_id, metadata, body FROM item WHERE service='nimbus' AND type='image_understanding' ORDER BY external_id",
      )
      .all();
    expect(rows).toHaveLength(2);
    const drive = rows.find((r) => r.external_id.startsWith("google_drive:"));
    const photo = rows.find((r) => r.external_id.startsWith("google_photos:"));
    if (drive === undefined || photo === undefined) throw new Error("expected both rows");

    // Drive has no rendition to offer, so it stays "original" regardless of preferRenditions.
    expect(JSON.parse(drive.metadata ?? "{}")["rendition"]).toBe("original");
    expect(drive.body).toContain("Understood from the original file.");

    // Photos DOES vary, and the fetch requested the downsized suffix on the re-resolved baseUrl.
    expect(JSON.parse(photo.metadata ?? "{}")["rendition"]).toBe("w2048-h2048");
    expect(photo.body).toContain("downsized rendition");
  });

  test("BOTH outbound requests of a Photos candidate are ledgered — the resolve round-trip and the byte fetch", async () => {
    addPhotosItem("cledger-a");
    const rows: Array<{ destination: string; method: string; expectedBytes?: number | null }> = [];
    const summary = await runMediaPass(
      deps({
        scratchDir: cloudScratchDir(),
        cloudBytes: cloudDeps({
          appendEgress: (row) => {
            rows.push(row);
            return { rowHash: "h" };
          },
          fetchFn: async (url) => {
            if (isHost(url, "photoslibrary.googleapis.com")) {
              return new Response(JSON.stringify({ baseUrl: "https://photos.example.test/real" }), {
                status: 200,
                headers: { "content-type": "application/json" },
              });
            }
            return new Response("photo-bytes");
          },
        }),
      }),
    );
    expect(summary.understood).toBe(1);
    // Two real credentialed/pre-signed requests leave the machine per Photos candidate, so two
    // rows must exist and they must be distinguishable. One row for two requests was the gap.
    // The asymmetry is deliberate: the resolve round-trip carries no artifact bytes, so it
    // attaches no size, while the byte fetch discloses the size it expects to move.
    expect(rows).toEqual([
      { destination: "google_photos", method: "media.resolveByteUrl" },
      { destination: "google_photos", method: "media.fetchBytes", expectedBytes: null },
    ]);
  });

  test("a Drive candidate ledgers only its byte fetch — the resolver makes no round-trip to record", async () => {
    // A real indexed size, so this also proves the artifact's size REACHES the ledger seam
    // through the whole pass rather than being dropped somewhere between discovery and append.
    // The row's `expectedBytes` is what the artifact was believed to weigh when the request went
    // out — not a measurement of the transfer, which has not happened yet at append time.
    addDriveItem("cledger-drive", { sizeBytes: 390_842 });
    const rows: Array<{ destination: string; method: string; expectedBytes?: number | null }> = [];
    await runMediaPass(
      deps({
        scratchDir: cloudScratchDir(),
        cloudBytes: cloudDeps({
          appendEgress: (row) => {
            rows.push(row);
            return { rowHash: "h" };
          },
          fetchFn: async () => new Response("drive-bytes"),
        }),
      }),
    );
    expect(rows).toEqual([
      { destination: "google_drive", method: "media.fetchBytes", expectedBytes: 390_842 },
    ]);
  });

  test("a 429 AT RESOLVE stops the run like a 429 at fetch — it does not burn the page as per-item skips", async () => {
    // Three candidates, all resolving to the same provider-wide 429. The pre-fix behaviour treated
    // a resolver error as a per-item skip that ADVANCES: all three would be skipped, the cursor
    // would move past every one of them, and the run would report `completed` — so the CLI would
    // print no resume guidance for a page nothing was attempted on.
    addPhotosItem("crlr-a");
    addPhotosItem("crlr-b");
    addPhotosItem("crlr-c");
    let resolveCalls = 0;
    const summary = await runMediaPass(
      deps({
        scratchDir: cloudScratchDir(),
        cloudBytes: cloudDeps({
          fetchFn: async () => {
            resolveCalls += 1;
            return new Response("rate limited", { status: 429 });
          },
        }),
      }),
    );
    expect(summary.stopReason).toBe("rate_limited");
    expect(summary.skipped).toBe(0);
    expect(summary.skippedByReason.rate_limited).toBe(0);
    // Stopped on the FIRST one, not after walking the whole page.
    expect(resolveCalls).toBe(1);
    // The cursor is left where it was — untouched, so the very first candidate is RETRIED next
    // run rather than skipped past.
    expect(readCursor(fixture.db, "default")).toBeNull();
  });

  test("a NON-429 resolver error stays a per-item skip that advances", async () => {
    // The distinction I1 turns on: only `rate_limited` is provider-wide. A 500 on one artifact
    // says nothing about the next one, so the pass must keep going and record the skip.
    addPhotosItem("crls-a");
    addPhotosItem("crls-b");
    let resolveCalls = 0;
    const summary = await runMediaPass(
      deps({
        scratchDir: cloudScratchDir(),
        cloudBytes: cloudDeps({
          fetchFn: async () => {
            resolveCalls += 1;
            return new Response("server error", { status: 500 });
          },
        }),
      }),
    );
    expect(summary.stopReason).toBe("completed");
    expect(summary.skipped).toBe(2);
    expect(summary.skippedByReason.fetch_miss).toBe(2);
    expect(resolveCalls).toBe(2);
  });
});
