import { resolve } from "node:path";
import { trimTrailingSlash } from "../../string/strip-trailing-slashes.ts";
import type { SyncContext } from "../../sync/types.ts";

/** What a connector is signed in with; `null` when it is not set up. `ctx` reads the connector's own secrets only. */
type Loaded<T> = Promise<Readonly<T> | null>;

type SecretName = Parameters<SyncContext["getSecret"]>[0];

async function secretText(ctx: SyncContext, name: SecretName): Promise<string> {
  return (await ctx.getSecret(name))?.trim() ?? "";
}

export async function loadToken(ctx: SyncContext): Loaded<{ token: string }> {
  const token = await secretText(ctx, "token");
  return token === "" ? null : { token };
}

export async function loadApiKey(ctx: SyncContext): Loaded<{ apiKey: string }> {
  const apiKey = await secretText(ctx, "api_key");
  return apiKey === "" ? null : { apiKey };
}

export async function loadHostAndToken(ctx: SyncContext): Loaded<{ host: string; token: string }> {
  const host = await secretText(ctx, "host");
  const token = await secretText(ctx, "token");
  return host === "" || token === "" ? null : { host: trimTrailingSlash(host), token };
}

/** The folder a connector reads, as an absolute path. */
export async function loadFolder(ctx: SyncContext): Promise<string | null> {
  const dir = await secretText(ctx, "dir");
  return dir === "" ? null : resolve(dir);
}
