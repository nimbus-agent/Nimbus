import { expect, test } from "bun:test";
import { resolve } from "node:path";
import type { SyncContext } from "../../sync/types.ts";
import { loadApiKey, loadFolder, loadHostAndToken, loadToken } from "./simple-creds.ts";

const ctx = (secrets: Record<string, string>): SyncContext =>
  ({ getSecret: async (name: string) => secrets[name] ?? null }) as unknown as SyncContext;

test("each reads its own secret, trimmed", async () => {
  const all = ctx({ token: " t ", api_key: "k\n", host: "https://h/ ", dir: " data " });
  expect(await loadToken(all)).toEqual({ token: "t" });
  expect(await loadApiKey(all)).toEqual({ apiKey: "k" });
  expect(await loadHostAndToken(all)).toEqual({ host: "https://h", token: "t" });
  expect(await loadFolder(all)).toBe(resolve("data"));
});

test("blank, missing or half set up is not signed in", async () => {
  for (const c of [ctx({}), ctx({ token: " ", api_key: "", host: "h", dir: " " })]) {
    expect(await loadToken(c)).toBeNull();
    expect(await loadApiKey(c)).toBeNull();
    expect(await loadHostAndToken(c)).toBeNull();
    expect(await loadFolder(c)).toBeNull();
  }
  expect(await loadHostAndToken(ctx({ token: "t" }))).toBeNull();
});
