import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { ingestClip } from "../clips/clip-ingest.ts";
import { PairingWindowController } from "../clips/pairing-window.ts";
import { upsertIndexedItem } from "../index/item-store.ts";
import { LocalIndex } from "../index/local-index.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import { dispatchClipRpc } from "./clip-rpc.ts";

function fakeVault(seed: Record<string, string> = {}): NimbusVault {
  const store = new Map(Object.entries(seed));
  return {
    get: async (k) => store.get(k) ?? null,
    set: async (k, v) => void store.set(k, v),
    delete: async (k) => void store.delete(k),
    listKeys: async () => [...store.keys()],
  };
}

function deps() {
  return {
    pairing: new PairingWindowController({ nowMs: () => 1000, genCode: () => "654321" }),
    vault: fakeVault(),
    briefsEnabled: false,
  };
}

describe("dispatchClipRpc", () => {
  test("clip.pair opens a window and returns the code + label", async () => {
    const d = deps();
    const out = await dispatchClipRpc("clip.pair", { label: "chrome" }, d);
    expect(out).toEqual({
      kind: "hit",
      value: {
        code: "654321",
        expiresAtMs: 1000 + 120_000,
        label: "chrome",
        scopes: ["clip", "briefs"],
      },
    });
    expect(d.pairing.isOpen()).toBe(true);
  });

  test("clip.pair echoes the gatewayUrl when httpBaseUrl is wired", async () => {
    const d = { ...deps(), httpBaseUrl: "http://127.0.0.1:7474" };
    const out = await dispatchClipRpc("clip.pair", { label: "chrome" }, d);
    expect(out).toEqual({
      kind: "hit",
      value: {
        code: "654321",
        expiresAtMs: 1000 + 120_000,
        label: "chrome",
        scopes: ["clip", "briefs"],
        gatewayUrl: "http://127.0.0.1:7474",
      },
    });
  });

  test("clip.pair with no scopes opens the window with LEGACY_SCOPES", async () => {
    // ABSENT is a decision — an operator who did not think about scopes gets today's capability,
    // never tomorrow's. MISSPELLED is NOT a decision; see the next tests.
    const d = deps();
    const out = await dispatchClipRpc("clip.pair", { label: "chrome" }, d);
    expect(out).toEqual({
      kind: "hit",
      value: {
        code: "654321",
        expiresAtMs: 1000 + 120_000,
        label: "chrome",
        scopes: ["clip", "briefs"],
      },
    });
  });

  test("clip.pair carries an explicit scope list onto the window", async () => {
    const d = deps();
    await dispatchClipRpc("clip.pair", { label: "chrome", scopes: ["clip", "agents"] }, d);
    expect(d.pairing.confirm("654321")).toEqual({
      label: "chrome",
      scopes: ["clip", "agents"],
    });
  });

  test("clip.pair REJECTS an unrecognised scope instead of dropping it", async () => {
    const d = deps();
    await expect(
      dispatchClipRpc("clip.pair", { label: "chrome", scopes: ["clip", "telepathy"] }, d),
    ).rejects.toThrow(/telepathy/);
    // Nothing was minted, and no window was opened on a request we refused.
    expect(d.pairing.isOpen()).toBe(false);
  });

  test("clip.pair rejects a wholly-invalid list rather than falling back to LEGACY_SCOPES", async () => {
    // The silent-over-grant guard: ["telepathy"] must NOT become ["clip","briefs"]. An operator
    // asking for something narrow and being handed the default set is the failure this change
    // exists to prevent.
    const d = deps();
    await expect(
      dispatchClipRpc("clip.pair", { label: "chrome", scopes: ["telepathy"] }, d),
    ).rejects.toThrow(/telepathy/);
    expect(d.pairing.isOpen()).toBe(false);
  });

  test("clip.pair refuses an ipc:-prefixed label and opens no pairing window", async () => {
    // `ipc:` is the reserved egress source_id prefix for IPC callers (items.fetch); a window must
    // never open for a label `addApiToken` would refuse to mint at confirm time.
    const d = deps();
    await expect(dispatchClipRpc("clip.pair", { label: "ipc:x" }, d)).rejects.toThrow(/ipc:/);
    expect(d.pairing.isOpen()).toBe(false);
  });

  test("clip.pair still opens a window for the label browser", async () => {
    const d = deps();
    const out = await dispatchClipRpc("clip.pair", { label: "browser" }, d);
    expect(out).toMatchObject({ kind: "hit", value: { label: "browser" } });
    expect(d.pairing.isOpen()).toBe(true);
  });

  test("clip.pair rejects an explicitly EMPTY scope list", async () => {
    // `[]` is an operator statement, not an omission. Refuse rather than guess between
    // "no capability" and "default capability".
    const d = deps();
    await expect(
      dispatchClipRpc("clip.pair", { label: "chrome", scopes: [] }, d),
    ).rejects.toThrow();
    expect(d.pairing.isOpen()).toBe(false);
  });

  test("clip.scopes updates an existing label and reports the stored set", async () => {
    const d = {
      ...deps(),
      vault: fakeVault({
        "http_api.web_clipper_tokens": JSON.stringify({ chrome: { token: "t", scopes: ["clip"] } }),
      }),
    };
    const out = await dispatchClipRpc(
      "clip.scopes",
      { label: "chrome", scopes: ["clip", "agents"] },
      d,
    );
    expect(out).toEqual({ kind: "hit", value: { updated: true, scopes: ["clip", "agents"] } });
  });

  test("clip.scopes on an unknown label reports updated:false", async () => {
    const d = deps();
    const out = await dispatchClipRpc("clip.scopes", { label: "nope", scopes: ["clip"] }, d);
    expect(out).toEqual({ kind: "hit", value: { updated: false, scopes: [] } });
  });

  test("clip.scopes with an invalid scope list throws even when the label is empty", async () => {
    // Scope validation must run before the empty-label short-circuit — an empty label must not
    // mask a bad scope list as a soft "updated: false" miss.
    const d = deps();
    await expect(
      dispatchClipRpc("clip.scopes", { label: "", scopes: ["telepathy"] }, d),
    ).rejects.toThrow(/telepathy/);
  });

  test("clip.status reports each device's scopes, and a LEGACY entry reads as clip+briefs", async () => {
    const d = {
      ...deps(),
      vault: fakeVault({
        "http_api.web_clipper_tokens": JSON.stringify({ chrome: "legacy-token" }),
      }),
    };
    const out = (await dispatchClipRpc("clip.status", {}, d)) as {
      kind: string;
      value: { devices: Array<{ label: string; scopes: string[] }> };
    };
    expect(out.value.devices[0]?.scopes).toEqual(["clip", "briefs"]);
  });

  test("clip.pair omits gatewayUrl when httpBaseUrl is absent", async () => {
    const out = await dispatchClipRpc("clip.pair", { label: "chrome" }, deps());
    expect((out as { value: Record<string, unknown> }).value).not.toHaveProperty("gatewayUrl");
  });

  test("clip.pair defaults the label when omitted", async () => {
    const out = await dispatchClipRpc("clip.pair", {}, deps());
    expect(out).toMatchObject({ kind: "hit" });
    expect((out as { value: { label: string } }).value.label).toMatch(/^device-/);
  });

  test("clip.status lists fingerprints, never raw tokens", async () => {
    const d = {
      ...deps(),
      vault: fakeVault({ "http_api.web_clipper_tokens": '{"chrome":"secret-tok"}' }),
    };
    const out = await dispatchClipRpc("clip.status", {}, d);
    const value = (out as { value: { devices: Array<{ label: string; fingerprint: string }> } })
      .value;
    expect(value.devices[0]?.label).toBe("chrome");
    expect(JSON.stringify(value)).not.toContain("secret-tok");
  });

  test("clip.status echoes briefsEnabled: false", async () => {
    const out = await dispatchClipRpc("clip.status", {}, { ...deps(), briefsEnabled: false });
    expect((out as { value: { briefsEnabled: boolean } }).value.briefsEnabled).toBe(false);
  });

  test("clip.status echoes briefsEnabled: true", async () => {
    const out = await dispatchClipRpc("clip.status", {}, { ...deps(), briefsEnabled: true });
    expect((out as { value: { briefsEnabled: boolean } }).value.briefsEnabled).toBe(true);
  });

  test("clip.revoke removes a label", async () => {
    const d = { ...deps(), vault: fakeVault({ "http_api.web_clipper_tokens": '{"chrome":"t"}' }) };
    const out = await dispatchClipRpc("clip.revoke", { label: "chrome" }, d);
    expect(out).toEqual({ kind: "hit", value: { revoked: 1 } });
  });

  test("clip.pair with an empty-string label falls back to a generated device label", async () => {
    const out = await dispatchClipRpc("clip.pair", { label: "" }, deps());
    expect((out as { value: { label: string } }).value.label).toMatch(/^device-[0-9a-f]{6}$/);
  });

  test("clip.revoke with no label → revoked 0 (no vault touch)", async () => {
    const out = await dispatchClipRpc("clip.revoke", {}, deps());
    expect(out).toEqual({ kind: "hit", value: { revoked: 0 } });
  });

  test("non-object params are tolerated (asRecord → {})", async () => {
    const out = await dispatchClipRpc("clip.status", null, deps());
    expect(out).toMatchObject({ kind: "hit" });
  });

  test("unknown method → miss", async () => {
    expect(await dispatchClipRpc("clip.nope", {}, deps())).toEqual({ kind: "miss" });
  });
});

function seededDb(): Database {
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  return db;
}

function seedClip(
  db: Database,
  o: {
    url: string;
    title: string;
    body: string;
    mode: "article" | "selection";
    tags: string[];
    capturedAt: number;
  },
): string {
  return ingestClip(db, {
    url: o.url,
    title: o.title,
    body: o.body,
    mode: o.mode,
    tags: o.tags,
    capturedAt: o.capturedAt,
  }).id;
}

describe("dispatchClipRpc — clip.list", () => {
  test("lists web_clip items newest-first with tags/mode/wordCount", async () => {
    const db = seededDb();
    seedClip(db, {
      url: "https://a.com/1",
      title: "Older",
      body: "one two three",
      mode: "article",
      tags: ["x"],
      capturedAt: 1000,
    });
    seedClip(db, {
      url: "https://b.com/2",
      title: "Newer",
      body: "four five",
      mode: "article",
      tags: ["rust", "async"],
      capturedAt: 2000,
    });
    const out = await dispatchClipRpc("clip.list", {}, { ...deps(), db });
    const clips = (out as { value: { clips: Array<Record<string, unknown>> } }).value.clips;
    expect(clips.map((c) => c["title"])).toEqual(["Newer", "Older"]);
    expect(clips[0]).toMatchObject({ tags: ["rust", "async"], mode: "article", wordCount: 2 });
    expect(typeof clips[0]?.["clippedAt"]).toBe("number");
    db.close();
  });

  test("a clip that fits reports truncated:false and omits sourceWordCount", async () => {
    const db = seededDb();
    seedClip(db, {
      url: "https://a.com/1",
      title: "Short",
      body: "one two three",
      mode: "article",
      tags: [],
      capturedAt: 1000,
    });
    const out = await dispatchClipRpc("clip.list", {}, { ...deps(), db });
    const clips = (out as { value: { clips: Array<Record<string, unknown>> } }).value.clips;
    expect(clips[0]?.["truncated"]).toBe(false);
    expect(clips[0]).not.toHaveProperty("sourceWordCount");
    db.close();
  });

  test("an over-cap clip reports truncated:true with both word counts (#1005)", async () => {
    const db = seededDb();
    seedClip(db, {
      url: "https://a.com/long",
      title: "Long",
      body: Array.from({ length: 20_000 }, () => "w").join(" "),
      mode: "article",
      tags: [],
      capturedAt: 1000,
    });
    const out = await dispatchClipRpc("clip.list", {}, { ...deps(), db });
    const clips = (out as { value: { clips: Array<Record<string, unknown>> } }).value.clips;
    expect(clips[0]?.["truncated"]).toBe(true);
    expect(clips[0]?.["sourceWordCount"]).toBe(20_000);
    // The whole point: the two numbers disagree, and a caller can see that they do.
    expect(clips[0]?.["wordCount"]).toBeLessThan(clips[0]?.["sourceWordCount"] as number);
    db.close();
  });

  test("a legacy row with no truncation keys reads as not truncated", async () => {
    const db = seededDb();
    const id = seedClip(db, {
      url: "https://a.com/legacy",
      title: "Legacy",
      body: "one two",
      mode: "article",
      tags: [],
      capturedAt: 1000,
    });
    // Rewrite the metadata to the pre-#1005 shape — no `truncated`, no
    // `sourceWordCount`. Absent keys must read as "complete", not as unknown.
    db.query("UPDATE item SET metadata = ? WHERE id = ?").run(
      JSON.stringify({ tags: [], mode: "article", wordCount: 2, clippedAt: 1000 }),
      id,
    );
    const out = await dispatchClipRpc("clip.list", {}, { ...deps(), db });
    const clips = (out as { value: { clips: Array<Record<string, unknown>> } }).value.clips;
    expect(clips[0]?.["truncated"]).toBe(false);
    db.close();
  });

  test("--tag filters in SQL and survives past the LIMIT boundary", async () => {
    const db = seededDb();
    // 3 newest UNTAGGED clips + 1 OLDER tagged clip. An in-memory filter after LIMIT 2
    // would return the 2 newest untagged → 0 matches. SQL filtering must still find the tagged one.
    seedClip(db, {
      url: "https://a.com/x",
      title: "Tagged-old",
      body: "b",
      mode: "article",
      tags: ["rust"],
      capturedAt: 1000,
    });
    seedClip(db, {
      url: "https://a.com/1",
      title: "U1",
      body: "b",
      mode: "article",
      tags: [],
      capturedAt: 3000,
    });
    seedClip(db, {
      url: "https://a.com/2",
      title: "U2",
      body: "b",
      mode: "article",
      tags: [],
      capturedAt: 4000,
    });
    seedClip(db, {
      url: "https://a.com/3",
      title: "U3",
      body: "b",
      mode: "article",
      tags: [],
      capturedAt: 5000,
    });
    const out = await dispatchClipRpc("clip.list", { tag: "rust", limit: 2 }, { ...deps(), db });
    const clips = (out as { value: { clips: Array<Record<string, unknown>> } }).value.clips;
    expect(clips.map((c) => c["title"])).toEqual(["Tagged-old"]);
    db.close();
  });

  test("respects --limit", async () => {
    const db = seededDb();
    for (let i = 0; i < 5; i++) {
      seedClip(db, {
        url: `https://a.com/${i}`,
        title: `T${i}`,
        body: "b",
        mode: "article",
        tags: [],
        capturedAt: 1000 + i,
      });
    }
    const out = await dispatchClipRpc("clip.list", { limit: 2 }, { ...deps(), db });
    expect((out as { value: { clips: unknown[] } }).value.clips).toHaveLength(2);
    db.close();
  });

  test("tolerates malformed metadata (tags empty, never throws)", async () => {
    const db = seededDb();
    const id = seedClip(db, {
      url: "https://a.com/1",
      title: "T",
      body: "b",
      mode: "article",
      tags: ["x"],
      capturedAt: 1000,
    });
    db.run("UPDATE item SET metadata = '{not json' WHERE id = ?", [id]);
    const out = await dispatchClipRpc("clip.list", {}, { ...deps(), db });
    const clips = (out as { value: { clips: Array<Record<string, unknown>> } }).value.clips;
    expect(clips[0]).toMatchObject({ tags: [], mode: "", wordCount: 0 });
    db.close();
  });

  test("--tag filter does not crash when another row has malformed metadata", async () => {
    const db = seededDb();
    // A valid tagged clip + a second clip whose metadata is later corrupted to invalid JSON.
    seedClip(db, {
      url: "https://a.com/1",
      title: "Good",
      body: "b",
      mode: "article",
      tags: ["rust"],
      capturedAt: 2000,
    });
    const bad = seedClip(db, {
      url: "https://a.com/2",
      title: "Bad",
      body: "b",
      mode: "article",
      tags: [],
      capturedAt: 1000,
    });
    db.run("UPDATE item SET metadata = '{not json' WHERE id = ?", [bad]);
    // Without the json_valid guard, json_each would raise "malformed JSON" and abort this query.
    const out = await dispatchClipRpc("clip.list", { tag: "rust" }, { ...deps(), db });
    const clips = (out as { value: { clips: Array<Record<string, unknown>> } }).value.clips;
    expect(clips.map((c) => c["title"])).toEqual(["Good"]);
    db.close();
  });

  test("returns empty when db is absent (fail-soft)", async () => {
    const out = await dispatchClipRpc("clip.list", {}, deps());
    expect(out).toEqual({ kind: "hit", value: { clips: [] } });
  });
});

describe("dispatchClipRpc — clip.delete", () => {
  test("deletes a single clip by id", async () => {
    const db = seededDb();
    const id = seedClip(db, {
      url: "https://a.com/1",
      title: "T",
      body: "b",
      mode: "article",
      tags: [],
      capturedAt: 1,
    });
    const out = await dispatchClipRpc("clip.delete", { target: id }, { ...deps(), db });
    expect(out).toEqual({ kind: "hit", value: { deleted: 1, matched: 1 } });
    expect(db.query("SELECT 1 FROM item WHERE id = ?").get(id)).toBeNull();
    db.close();
  });

  test("deleting by URL removes the article + all selections from that page", async () => {
    const db = seededDb();
    seedClip(db, {
      url: "https://a.com/p",
      title: "Article",
      body: "full",
      mode: "article",
      tags: [],
      capturedAt: 1,
    });
    seedClip(db, {
      url: "https://a.com/p",
      title: "Sel1",
      body: "sel one",
      mode: "selection",
      tags: [],
      capturedAt: 2,
    });
    seedClip(db, {
      url: "https://a.com/p",
      title: "Sel2",
      body: "sel two",
      mode: "selection",
      tags: [],
      capturedAt: 3,
    });
    const out = await dispatchClipRpc(
      "clip.delete",
      { target: "https://a.com/p" },
      { ...deps(), db },
    );
    expect((out as { value: { deleted: number } }).value.deleted).toBe(3);
    expect(db.query("SELECT COUNT(*) c FROM item WHERE type='web_clip'").get()).toEqual({ c: 0 });
    db.close();
  });

  test("--all deletes only web_clip rows, leaving other nimbus items", async () => {
    const db = seededDb();
    seedClip(db, {
      url: "https://a.com/1",
      title: "T",
      body: "b",
      mode: "article",
      tags: [],
      capturedAt: 1,
    });
    upsertIndexedItem(db, {
      service: "nimbus",
      type: "note",
      externalId: "note:keep",
      title: "Keep me",
      bodyPreview: "not a clip",
      modifiedAt: 1,
      syncedAt: 1,
      metadata: {},
    });
    const out = await dispatchClipRpc("clip.delete", { all: true }, { ...deps(), db });
    expect((out as { value: { deleted: number } }).value.deleted).toBe(1);
    expect(db.query("SELECT COUNT(*) c FROM item").get()).toEqual({ c: 1 });
    db.close();
  });

  test("dryRun reports the match count without deleting", async () => {
    const db = seededDb();
    seedClip(db, {
      url: "https://a.com/1",
      title: "T",
      body: "b",
      mode: "article",
      tags: [],
      capturedAt: 1,
    });
    const out = await dispatchClipRpc(
      "clip.delete",
      { all: true, dryRun: true },
      { ...deps(), db },
    );
    expect(out).toEqual({ kind: "hit", value: { deleted: 0, matched: 1 } });
    expect(db.query("SELECT COUNT(*) c FROM item WHERE type='web_clip'").get()).toEqual({ c: 1 });
    db.close();
  });

  test("empty / blank target deletes nothing (no query)", async () => {
    const db = seededDb();
    seedClip(db, {
      url: "https://a.com/1",
      title: "T",
      body: "b",
      mode: "article",
      tags: [],
      capturedAt: 1,
    });
    expect(await dispatchClipRpc("clip.delete", { target: "" }, { ...deps(), db })).toEqual({
      kind: "hit",
      value: { deleted: 0, matched: 0 },
    });
    expect(await dispatchClipRpc("clip.delete", { target: "   " }, { ...deps(), db })).toEqual({
      kind: "hit",
      value: { deleted: 0, matched: 0 },
    });
    db.close();
  });

  test("a nimbus: id for a NON-clip item is not deletable via clip.delete", async () => {
    const db = seededDb();
    upsertIndexedItem(db, {
      service: "nimbus",
      type: "note",
      externalId: "note:keep",
      title: "Keep me",
      bodyPreview: "x",
      modifiedAt: 1,
      syncedAt: 1,
      metadata: {},
    });
    const nonClipId = db.query("SELECT id FROM item WHERE type='note'").get() as { id: string };
    const out = await dispatchClipRpc("clip.delete", { target: nonClipId.id }, { ...deps(), db });
    expect(out).toEqual({ kind: "hit", value: { deleted: 0, matched: 0 } });
    expect(db.query("SELECT 1 FROM item WHERE id = ?").get(nonClipId.id)).not.toBeNull();
    db.close();
  });

  test("non-existent target → deleted 0 (idempotent)", async () => {
    const db = seededDb();
    const out = await dispatchClipRpc(
      "clip.delete",
      { target: "https://nowhere.example/x" },
      { ...deps(), db },
    );
    expect(out).toEqual({ kind: "hit", value: { deleted: 0, matched: 0 } });
    db.close();
  });

  test("delete throws when db is absent (never a false 'Deleted 0')", async () => {
    await expect(dispatchClipRpc("clip.delete", { all: true }, deps())).rejects.toThrow(
      "Clip index unavailable.",
    );
  });
});
