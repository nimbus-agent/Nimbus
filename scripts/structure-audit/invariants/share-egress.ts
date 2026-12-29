// Static invariant rule D22 (share): the I29 `share` appender and the share feature's web requests.
// docs/SECURITY-INVARIANTS.md describes it.

import { type FileEntry, matchesOutside, type Violation } from "./_shared.ts";

// `egress/share-egress.ts`'s `recordShareEgress` appends the one row before each request of the share feature. Its two
// callers are `share/share-fetch.ts` (a web address) and `ipc/share-rpc.ts` (a step of a replayed share). Three rules
// close the ways around it: (1) the appender named anywhere else is a forged row or a second, unreviewed way out; (2) a
// request to a web address made in the share feature outside `share-fetch.ts` has no row at all; (3) `sendShare` named
// anywhere but in `share.create` would write `approved` for a share nobody approved (I4).
// Stated bounds: a text scan, so an alias evades it, and it does not look for `node:http`, `Bun.connect` or a WebSocket.
// That a replayed step's row comes before `tool.execute(` is pinned by `security-invariants/i29-share-egress.test.ts`.
const SRC = "packages/gateway/src/";
const FETCHER = `${SRC}share/share-fetch.ts`;
const RPC = `${SRC}ipc/share-rpc.ts`;
/** The share feature: its folder, the RPC file and the folder beside that file. */
const FEATURE = [`${SRC}share/`, `${SRC}ipc/share-rpc`];
const APPENDER_RE = /\brecordShareEgress\b/;
const FETCH_RE = /\bsafeFetch(?:Following)?\b|\bfetch\s*\(/;
const SEND_RE = /\bsendShare\b/;

export function checkShareEgressConfinement(files: readonly FileEntry[]): Violation[] {
  const appenderFiles = [`${SRC}egress/share-egress.ts`, FETCHER, RPC];
  return [
    ...matchesOutside(files, SRC, APPENDER_RE, appenderFiles, "share-egress-appender-confined"),
    ...matchesOutside(files, SRC, SEND_RE, [FETCHER, RPC], "share-send-confined"),
    ...FEATURE.flatMap((prefix) =>
      matchesOutside(files, prefix, FETCH_RE, [FETCHER], "share-fetch-confined"),
    ),
  ];
}
