import { type SyncTestFetchParams, urlFromFetchInput } from "../connector-sync-test-helpers.ts";

export const ENABLED_VAULT = { "discord.enabled": "1", "discord.bot_token": "bot-tok" };

/** A routing fetch fake: dispatch on the request path to a queued JSON response. */
type RouteResponse = { status?: number; body: unknown };
export function routedFetch(routes: {
  guilds?: RouteResponse;
  channels?: (guildId: string) => RouteResponse;
  messages?: (channelId: string) => RouteResponse;
}): typeof fetch {
  return (async (input: SyncTestFetchParams[0]): Promise<Response> => {
    const u = urlFromFetchInput(input);
    if (u.includes("/users/@me/guilds")) {
      const r: RouteResponse = routes.guilds ?? { body: [] };
      return new Response(JSON.stringify(r.body), { status: r.status ?? 200 });
    }
    const chMatch = u.match(/\/guilds\/([^/]+)\/channels/);
    if (chMatch) {
      const r: RouteResponse = (routes.channels ?? (() => ({ body: [] })))(chMatch[1] ?? "");
      return new Response(JSON.stringify(r.body), { status: r.status ?? 200 });
    }
    const msgMatch = u.match(/\/channels\/([^/]+)\/messages/);
    if (msgMatch) {
      const r: RouteResponse = (routes.messages ?? (() => ({ body: [] })))(msgMatch[1] ?? "");
      return new Response(JSON.stringify(r.body), { status: r.status ?? 200 });
    }
    return new Response("[]", { status: 200 });
  }) as typeof fetch;
}
