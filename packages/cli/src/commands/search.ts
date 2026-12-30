import type { IPCClient } from "../ipc-client/index.ts";
import { gatewayStartCommand } from "../lib/gateway-not-running.ts";
import { readGatewayState } from "../lib/gateway-process.ts";
import { ProvingIpcClient } from "../lib/ipc-proof/proving-ipc-client.ts";
import { takeJsonFlag } from "../lib/json-flag.ts";
import { parseSearchRankedResponse } from "../lib/search-ranked-response.ts";
import { getCliBasePaths } from "../paths.ts";
import { printItemCard } from "./query.ts";

type SearchFlags = {
  limit: number;
  semantic: boolean;
  pretty: boolean;
  service?: string;
  itemType?: string;
  at?: string;
  positional: string[];
};

/** The flags whose value is taken only when one follows (a trailing one is consumed alone). */
const SEARCH_VALUE_FLAGS: Readonly<Record<string, (f: SearchFlags, v: string) => void>> = {
  "--limit": (f, v) => {
    f.limit = Math.min(500, Math.max(1, Number.parseInt(v, 10) || 20));
  },
  "--service": (f, v) => {
    f.service = v;
  },
  "--type": (f, v) => {
    f.itemType = v;
  },
};
const SEARCH_FLAG_ALIASES: Readonly<Record<string, string>> = {
  "-n": "--limit",
  "-s": "--service",
  "-t": "--type",
};

function consumeSearchArg(args: string[], i: number, f: SearchFlags): number {
  const a = args[i];
  if (a === undefined) {
    return i + 1;
  }
  const flag = Object.hasOwn(SEARCH_FLAG_ALIASES, a) ? (SEARCH_FLAG_ALIASES[a] as string) : a;
  const take = Object.hasOwn(SEARCH_VALUE_FLAGS, flag) ? SEARCH_VALUE_FLAGS[flag] : undefined;
  if (take !== undefined) {
    const v = args[i + 1];
    if (v === undefined) return i + 1;
    take(f, v);
    return i + 2;
  }
  if (a === "--semantic") {
    f.semantic = true;
    return i + 1;
  }
  if (a === "--no-semantic" || a === "--keyword-only") {
    f.semantic = false;
    return i + 1;
  }
  if (a === "--pretty") {
    f.pretty = true;
    return i + 1;
  }
  if (a === "--at") {
    // A valued flag that must never silently vanish: dropping it would answer from CURRENT data a
    // question that asked for an earlier time.
    const v = args[i + 1];
    if (v === undefined || v.trim() === "" || v.startsWith("--")) {
      throw new Error("--at needs a time (e.g. 2026-11-11T09:00, yesterday-09:00, -2h)");
    }
    f.at = v;
    return i + 2;
  }
  if (a.startsWith("-")) {
    throw new Error(`Unknown flag: ${a}`);
  }
  f.positional.push(a);
  return i + 1;
}

function parseSearchArgs(argv: string[]): {
  query: string;
  limit: number;
  semantic: boolean;
  pretty: boolean;
  service?: string;
  itemType?: string;
  at?: string;
} {
  const { args, json } = takeJsonFlag(argv);
  const f: SearchFlags = { limit: 20, semantic: true, pretty: false, positional: [] };
  let i = 0;
  while (i < args.length) {
    i = consumeSearchArg(args, i, f);
  }
  if (json && f.pretty) {
    throw new Error("--json and --pretty ask for different output: use one of them");
  }
  const query = f.positional.join(" ").trim();
  const out: {
    query: string;
    limit: number;
    semantic: boolean;
    pretty: boolean;
    service?: string;
    itemType?: string;
    at?: string;
  } = { query, limit: f.limit, semantic: f.semantic, pretty: f.pretty };
  if (f.service !== undefined) {
    out.service = f.service;
  }
  if (f.itemType !== undefined) {
    out.itemType = f.itemType;
  }
  if (f.at !== undefined) {
    out.at = f.at;
  }
  return out;
}

/**
 * `--pretty`: one card per result, as `nimbus query --pretty` draws an item, instead of the JSON
 * array. A row that is not an object is printed in its JSON form, so the count stays true.
 */
function printSearchCards(items: readonly unknown[]): void {
  if (items.length === 0) {
    console.log("(no results)");
    return;
  }
  items.forEach((item, i) => {
    if (typeof item === "object" && item !== null && !Array.isArray(item)) {
      printItemCard(item as Record<string, unknown>, i);
    } else {
      const number = `${String(i + 1)}.`.padEnd(4);
      console.log(`${number} ${JSON.stringify(item)}\n`);
    }
  });
  const noun = items.length === 1 ? "result" : "results";
  console.log(`(${String(items.length)} ${noun} · without --pretty the output is JSON)`);
}

export async function runSearch(args: string[]): Promise<void> {
  const { query, limit, semantic, pretty, service, itemType, at } = parseSearchArgs(args);
  if (query === "") {
    throw new Error(
      "Usage: nimbus search <query> [--limit N] [--semantic|--no-semantic] [--service S] [--type T] [--at <time>] [--json|--pretty]",
    );
  }
  const paths = getCliBasePaths();
  const state = await readGatewayState(paths);
  if (state === undefined) {
    throw new Error(
      `Gateway is not running (start with: ${gatewayStartCommand(paths.demo === true)})`,
    );
  }
  const client = new ProvingIpcClient(state.socketPath);
  try {
    await client.connect();
    const params: Record<string, unknown> = {
      name: query,
      limit,
      semantic,
      contextChunks: 2,
      // Ask for the retrieval disclosure. An older gateway ignores this and answers a bare array,
      // which parseSearchRankedResponse still reads.
      envelope: true,
    };
    if (service !== undefined) {
      params["service"] = service;
    }
    if (itemType !== undefined) {
      params["itemType"] = itemType;
    }
    if (at !== undefined) {
      params["at"] = at;
    }
    const { items, notes, asOf } = parseSearchRankedResponse(
      await searchWithWarmingFallback(client, params, semantic),
    );
    // An older gateway ignores `at` and would answer from CURRENT data: refuse rather than print it.
    if (at !== undefined && asOf === undefined) {
      console.error("this gateway does not support --at; upgrade it (nothing was searched)");
      process.exitCode = 1;
      return;
    }
    // stderr, never stdout: stdout stays the plain JSON array a script pipes into `jq`.
    for (const note of notes) {
      console.error(`note: ${note}`);
    }
    if (pretty) {
      printSearchCards(items);
    } else {
      console.log(JSON.stringify(items, null, 2));
    }
  } finally {
    await client.disconnect().catch(() => {});
  }
}

/**
 * Since #928 the gateway binds its IPC socket BEFORE the embedding model finishes
 * loading, so a semantic search on a cold machine can arrive while there are no
 * vectors yet. The gateway answers with JSON-RPC `-32021`
 * (`EMBEDDING_WARMING_RPC_CODE`) rather than silently degrading to BM25 — which is
 * the right call, but the CLI had no handler, so `nimbus search` on a first run
 * printed a raw JSON-RPC error.
 *
 * Recovery is LAZY — try the search, and only on failure ask `gateway.ping` what
 * the embedding runtime is doing — for two reasons. It keeps the happy path at a
 * single round-trip, and it avoids branching on the error's shape: the
 * `@nimbus-dev/client` transport rejects with a plain `Error` carrying only
 * `error.message`, discarding the JSON-RPC `code` and `data`, so `-32021` is not
 * visible to us here. Matching the message text would be brittle; asking the
 * gateway for structured state is not.
 *
 * (The durable fix is for the client to preserve `code`/`data` on rejection, which
 * would let this — and every other typed gateway error — be matched directly.)
 *
 * No race: readiness moves warming -> ready monotonically. It never returns to
 * `warming`, so a retry cannot land in the state that produced the error.
 */
async function searchWithWarmingFallback(
  client: IPCClient,
  params: Record<string, unknown>,
  semantic: boolean,
): Promise<unknown> {
  try {
    return await client.call<unknown>("index.searchRanked", params);
  } catch (err) {
    // A keyword-only search can never trip the warming gate, so nothing to recover.
    if (!semantic) {
      throw err;
    }
    if (!(await isEmbeddingWarming(client))) {
      throw err;
    }
    // stderr, not stdout: stdout carries the JSON result and must stay parseable
    // by anything piping this command into `jq`.
    console.error(
      "note: semantic search is still warming up; showing keyword-only results. Retry shortly for semantic ranking.",
    );
    return await client.call<unknown>("index.searchRanked", { ...params, semantic: false });
  }
}

/** Asks the gateway whether the embedding runtime is warming. Any doubt answers false. */
async function isEmbeddingWarming(client: IPCClient): Promise<boolean> {
  try {
    const ping = await client.call<{ embedding?: { state?: unknown } }>("gateway.ping", {});
    return ping.embedding?.state === "warming";
  } catch {
    // The ping is a diagnostic, not the operation. If it fails, the caller must
    // still see the ORIGINAL search error rather than one about pinging.
    return false;
  }
}
