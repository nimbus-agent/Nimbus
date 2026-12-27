import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { clearFixture } from "../../test/helpers/cli-mocks.ts";
import { captureOutput } from "../../test/helpers/cli-output.ts";
import { createMockIpcClient } from "../../test/helpers/mock-ipc-client.ts";
import type { GrantPreviewItem } from "./media-grants-cmd.ts";
import {
  MAX_GRANT_LIMIT,
  parseAllowRemoteArgs,
  parseGrantsRevokeArgs,
  renderGrantList,
  renderGrantPreview,
  resolveGrantCandidates,
} from "./media-grants-cmd.ts";

const out = captureOutput();
afterAll(() => out.restore());

describe("parseAllowRemoteArgs", () => {
  test("accepts explicit item ids", () => {
    expect(parseAllowRemoteArgs(["item_42", "item_43"]).itemIds).toEqual(["item_42", "item_43"]);
  });

  /**
   * § 18.5: an unbounded "grant everything" must not be EXPRESSIBLE. A selector with no --limit is
   * a refusal, not a default -- a default would be a number the user never chose.
   */
  test("REFUSES a selector form with no --limit", () => {
    expect(() => parseAllowRemoteArgs(["--service", "onedrive"])).toThrow(/--limit/);
  });

  test("REFUSES a --limit above the cap", () => {
    expect(() => parseAllowRemoteArgs(["--service", "onedrive", "--limit", "5000"])).toThrow(
      /limit/,
    );
  });

  test("REFUSES mixing explicit ids with a selector", () => {
    expect(() => parseAllowRemoteArgs(["item_1", "--service", "onedrive"])).toThrow();
  });

  test("REFUSES --service with no value", () => {
    expect(() => parseAllowRemoteArgs(["--service"])).toThrow(/--service requires a value/);
  });

  /**
   * § 18.5/§ 19.6: an unrecognised --service would otherwise reach the preview's source label,
   * which reads anything outside the cloud set as "local" — a reassuring falsehood for bytes a
   * third party may hold. Refused before any limit rule, and naming the accepted set.
   */
  test("REFUSES an unknown --service rather than previewing it as a local source", () => {
    expect(() => parseAllowRemoteArgs(["--service", "slack", "--limit", "5"])).toThrow(
      'nimbus media allow-remote: unknown --service "slack" (expected one of: filesystem, google_drive, onedrive)',
    );
    // A recognised service with the same limit is accepted, so the refusal is about the name.
    expect(parseAllowRemoteArgs(["--service", "onedrive", "--limit", "5"]).service).toBe(
      "onedrive",
    );
  });

  test("REFUSES --since with no value", () => {
    expect(() => parseAllowRemoteArgs(["--since"])).toThrow(/--since requires a value/);
  });

  test("REFUSES a negative --since", () => {
    expect(() => parseAllowRemoteArgs(["--since", "-1", "--limit", "5"])).toThrow(
      /--since must be a non-negative number/,
    );
  });

  test("REFUSES a non-numeric --since", () => {
    expect(() => parseAllowRemoteArgs(["--since", "abc", "--limit", "5"])).toThrow(
      /--since must be a non-negative number/,
    );
  });

  test("REFUSES --limit with no value", () => {
    expect(() => parseAllowRemoteArgs(["--service", "onedrive", "--limit"])).toThrow(
      /--limit requires a value/,
    );
  });

  test("REFUSES a non-integer --limit", () => {
    expect(() => parseAllowRemoteArgs(["--service", "onedrive", "--limit", "3.5"])).toThrow(
      /--limit must be a positive integer/,
    );
  });

  test("REFUSES a zero --limit", () => {
    expect(() => parseAllowRemoteArgs(["--service", "onedrive", "--limit", "0"])).toThrow(
      /--limit must be a positive integer/,
    );
  });

  test("REFUSES an unknown flag", () => {
    expect(() => parseAllowRemoteArgs(["--bogus"])).toThrow(/unknown flag/);
  });

  test("skips a blank positional argument rather than treating it as an item id", () => {
    // The blank string must not become an itemId (which would put the parser into the explicit
    // form and make --service/--limit below an illegal mix).
    expect(parseAllowRemoteArgs(["", "--service", "onedrive", "--limit", "5"])).toEqual({
      itemIds: [],
      service: "onedrive",
      limit: 5,
    });
  });

  test("selector form carries --service, --since AND --limit together", () => {
    const parsed = parseAllowRemoteArgs(["--service", "onedrive", "--since", "7", "--limit", "10"]);
    expect(parsed).toEqual({ itemIds: [], service: "onedrive", sinceDays: 7, limit: 10 });
  });

  test("selector form with only --limit omits service and sinceDays entirely", () => {
    const parsed = parseAllowRemoteArgs(["--limit", "10"]);
    expect(parsed).toEqual({ itemIds: [], limit: 10 });
    expect("service" in parsed).toBe(false);
    expect("sinceDays" in parsed).toBe(false);
  });
});

describe("renderGrantPreview", () => {
  const items: GrantPreviewItem[] = [
    {
      itemId: "i1",
      title: "chart.png",
      sizeBytes: 390_842,
      modifiedAt: 1_700_000_000_000,
      service: "onedrive",
      alreadyGranted: false,
    },
    {
      itemId: "i2",
      title: "diagram.png",
      sizeBytes: null,
      modifiedAt: 1_700_000_000_000,
      service: "onedrive",
      alreadyGranted: true,
    },
  ];

  /** § 18.5: "20 items" is a count, not consent. The preview ENUMERATES. */
  test("enumerates every artifact by title, never just a count", () => {
    const out = renderGrantPreview({ items, vendor: "openai" });
    expect(out).toContain("chart.png");
    expect(out).toContain("diagram.png");
  });

  /**
   * § 18.5, new in PR 4: since the cloud arm shipped, approving a grant authorises a CROSS-VENDOR
   * transfer -- bytes stored with one provider sent to a different one. The preview names both ends.
   */
  test("names BOTH ends of the transfer", () => {
    const out = renderGrantPreview({ items, vendor: "openai" });
    expect(out).toContain("source onedrive");
    expect(out).toContain("destination openai");
  });

  test("a local artifact reads 'source local'", () => {
    const first = items[0];
    if (first === undefined) throw new Error("fixture");
    const out = renderGrantPreview({
      items: [{ ...first, service: "filesystem" }],
      vendor: "openai",
    });
    expect(out).toContain("source local");
  });

  /** § 19.6: a count that silently includes rows the run did not write is a dishonest preview. */
  test("separates newly matched from already-granted", () => {
    const out = renderGrantPreview({ items, vendor: "openai" });
    expect(out).toMatch(/1 new/);
    expect(out).toMatch(/1 already granted/);
  });
});

describe("renderGrantList", () => {
  test("names the vendor per grant — the whole point is which third party may see what", () => {
    const out = renderGrantList([
      { itemId: "i1", title: "chart.png", modelVendor: "openai", grantedAt: 1_700_000_000_000 },
    ]);
    expect(out).toContain("openai");
    expect(out).toContain("chart.png");
  });

  test("an empty list says so plainly rather than printing a bare header", () => {
    expect(renderGrantList([])).toMatch(/no active grants/i);
  });

  test("a grant whose source item left the index shows a placeholder, not a blank title", () => {
    const out = renderGrantList([
      { itemId: "i1", title: null, modelVendor: "openai", grantedAt: 1_700_000_000_000 },
    ]);
    expect(out).toContain("(item no longer indexed)");
  });

  test("one malformed grantedAt renders as unknown instead of making the whole list throw", () => {
    // `grants list` is the only surface a user has to find (and then revoke) a grant, so one bad
    // persisted row must not take the rest of the list down with a RangeError.
    const out = renderGrantList([
      { itemId: "bad", title: "broken.png", modelVendor: "gemini", grantedAt: Number.NaN },
      { itemId: "ok", title: "chart.png", modelVendor: "openai", grantedAt: 1_700_000_000_000 },
    ]);
    expect(out).toBe(
      [
        "  broken.png — gemini (granted unknown (NaN), item bad)",
        `  chart.png — openai (granted ${new Date(1_700_000_000_000).toISOString()}, item ok)`,
      ].join("\n"),
    );
  });
});

describe("parseGrantsRevokeArgs", () => {
  test("--vendor narrows the revocation; without it every vendor's grant on the item goes", () => {
    expect(parseGrantsRevokeArgs(["i1", "--vendor", "openai"]).modelVendor).toBe("openai");
    expect(parseGrantsRevokeArgs(["i1"]).modelVendor).toBeUndefined();
  });

  test("REFUSES with no item id rather than revoking everything", () => {
    expect(() => parseGrantsRevokeArgs([])).toThrow();
  });

  test("REFUSES --vendor with no value", () => {
    expect(() => parseGrantsRevokeArgs(["i1", "--vendor"])).toThrow(/--vendor requires a value/);
  });

  test("REFUSES an unknown flag", () => {
    expect(() => parseGrantsRevokeArgs(["i1", "--bogus"])).toThrow(/unknown flag/);
  });

  test("only the FIRST positional argument is taken as the item id", () => {
    expect(parseGrantsRevokeArgs(["i1", "i2"]).itemId).toBe("i1");
  });
});

/**
 * The Critical from review: an explicit item id outside the scan window used to be silently
 * defaulted to `service: "unknown"`, which `renderGrantPreview`'s `sourceLabel` then rendered as
 * "source local" for a photo that might actually live in OneDrive. A consent preview must
 * never assert a source it cannot substantiate, so an unresolved id is now reported separately
 * rather than turned into a fabricated row at all.
 */
describe("resolveGrantCandidates", () => {
  afterEach(() => clearFixture());

  test("marks an id outside the scan window as unresolved, never defaulting it to local", async () => {
    const ipc = createMockIpcClient([{ items: [], meta: { limit: 1000, total: 0 } }]);
    const result = await resolveGrantCandidates(ipc.client, { itemIds: ["missing-id"] });
    expect(result.unresolvedIds).toEqual(["missing-id"]);
    expect(result.rows).toEqual([]);
  });

  test("resolves an id the scan DOES find, and scopes the scan to media services/types", async () => {
    const ipc = createMockIpcClient([
      {
        items: [
          {
            indexPrimaryKey: "i1",
            name: "chart.png",
            service: "onedrive",
            sizeBytes: 100,
            modifiedAt: 42,
          },
        ],
        meta: { limit: 1000, total: 1 },
      },
    ]);
    const result = await resolveGrantCandidates(ipc.client, { itemIds: ["i1"] });
    expect(result.unresolvedIds).toEqual([]);
    expect(result.rows).toEqual([
      {
        itemId: "i1",
        title: "chart.png",
        sizeBytes: 100,
        modifiedAt: 42,
        service: "onedrive",
      },
    ]);
    const call = ipc.calls[0];
    expect(call?.method).toBe("index.queryItems");
    const params = call?.params as { services?: string[]; types?: string[] };
    // Scoped to media-bearing services/types, never the whole index — this is what keeps
    // ordinary unrelated activity from evicting the target out of the scan window.
    expect(params.services).toContain("onedrive");
    expect(params.services).not.toBeUndefined();
    expect(params.types).not.toBeUndefined();
  });

  test("falls back to the item's external `id` field when indexPrimaryKey is absent", async () => {
    const ipc = createMockIpcClient([
      {
        items: [{ id: "i1", title: "diagram.png", service: "onedrive", modifiedAt: 5 }],
        meta: { limit: 1000, total: 1 },
      },
    ]);
    const result = await resolveGrantCandidates(ipc.client, { itemIds: ["i1"] });
    expect(result.rows).toEqual([
      { itemId: "i1", title: "diagram.png", sizeBytes: null, modifiedAt: 5, service: "onedrive" },
    ]);
  });

  test("silently drops a scanned row missing itemId/title/service rather than throwing", async () => {
    const ipc = createMockIpcClient([
      {
        // No indexPrimaryKey/id, and a raw non-object entry too — both must be dropped, not thrown.
        items: [
          { name: "no-id.png", service: "onedrive" },
          "not-an-object",
          { indexPrimaryKey: "i2", name: "no-service.png" }, // missing `service`
          { indexPrimaryKey: "i1", title: "chart.png", service: "onedrive" }, // title fallback
        ],
        meta: { limit: 1000, total: 4 },
      },
    ]);
    const result = await resolveGrantCandidates(ipc.client, { itemIds: ["i1"] });
    expect(result.rows).toEqual([
      {
        itemId: "i1",
        title: "chart.png",
        sizeBytes: null,
        modifiedAt: 0,
        service: "onedrive",
      },
    ]);
  });

  test("a non-array `items` field in the response resolves to zero candidates", async () => {
    const ipc = createMockIpcClient([{ items: "not-an-array", meta: { limit: 1000, total: 0 } }]);
    const result = await resolveGrantCandidates(ipc.client, { itemIds: ["i1"] });
    expect(result.rows).toEqual([]);
    expect(result.unresolvedIds).toEqual(["i1"]);
  });

  test("selector form with BOTH --service and --since sets services and sinceMs", async () => {
    const ipc = createMockIpcClient([{ items: [], meta: { limit: 5, total: 0 } }]);
    await resolveGrantCandidates(ipc.client, {
      itemIds: [],
      service: "google_drive",
      sinceDays: 7,
      limit: 5,
    });
    const params = ipc.calls[0]?.params as {
      services?: string[];
      sinceMs?: number;
      limit: number;
    };
    expect(params.services).toEqual(["google_drive"]);
    expect(typeof params.sinceMs).toBe("number");
    expect(params.limit).toBe(5);
  });

  test("selector form with NEITHER --service nor --since is still scoped to media items", async () => {
    const ipc = createMockIpcClient([{ items: [], meta: { limit: 5, total: 0 } }]);
    await resolveGrantCandidates(ipc.client, { itemIds: [], limit: 5 });
    const params = ipc.calls[0]?.params as Record<string, unknown>;
    // A leftover Google Photos item must not be offered, let alone previewed as "source local".
    expect(params["services"]).toEqual(["filesystem", "google_drive", "onedrive"]);
    expect(params["types"]).toEqual(["media_av", "media_image", "file"]);
    expect("sinceMs" in params).toBe(false);
    expect(params["limit"]).toBe(5);
  });

  test("--service google_photos, a removed connector, is an unknown service", () => {
    expect(() => parseAllowRemoteArgs(["--service", "google_photos", "--limit", "5"])).toThrow(
      /unknown --service "google_photos"/,
    );
  });

  test("selector form with no --limit at all defaults the IPC request to MAX_GRANT_LIMIT", async () => {
    // Bypasses parseAllowRemoteArgs (which always sets `limit` in selector form) to exercise
    // resolveGrantCandidates's own defensive `parsed.limit ?? MAX_GRANT_LIMIT` fallback directly.
    const ipc = createMockIpcClient([{ items: [], meta: { limit: MAX_GRANT_LIMIT, total: 0 } }]);
    await resolveGrantCandidates(ipc.client, { itemIds: [] });
    const params = ipc.calls[0]?.params as { limit: number };
    expect(params.limit).toBe(MAX_GRANT_LIMIT);
  });
});
