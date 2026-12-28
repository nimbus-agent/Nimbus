import { describe, expect, test } from "bun:test";
import { upsertIndexedItem } from "../index/item-store.ts";
import { dispatchClipRpc } from "./clip-rpc.ts";
import { deps, fakeVault, seedClip } from "./testing/clip-rpc.test-helpers.ts";
import { seededDb } from "./testing/index-db.test-helpers.ts";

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
