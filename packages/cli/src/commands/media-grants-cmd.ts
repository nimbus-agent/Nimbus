/**
 * `nimbus media allow-remote` and `nimbus media grants list|revoke` — the consent surface that
 * gates sending a user's photos to a third-party vision model (spec S2 multimodal PR 4, §§ 18-19).
 *
 * The gateway's three IPC methods (`media.allowRemote`, `media.grants.list`,
 * `media.grants.revoke` — `packages/gateway/src/ipc/media-rpc.ts`) are the source of truth for
 * their own wire shapes; this file never invents one. In particular `media.allowRemote` takes
 * `{ itemIds: string[], vendor: string }` and returns only `{ granted, alreadyGranted }` — no item
 * metadata comes back — so the enumerated, dual-ended PREVIEW this command shows before asking for
 * confirmation is built client-side, from the existing general-purpose `index.queryItems` read
 * surface (the same one `nimbus query` uses), never from a new or gateway-modified method.
 *
 * Argument parsing and rendering are pure and exported so they can be tested without a gateway,
 * matching `media-cmd.ts`'s own split.
 */

import { withGatewayIpc } from "../lib/with-gateway-ipc.ts";
import {
  extractVendorFlag,
  parseAllowRemoteArgs,
  parseGrantsRevokeArgs,
} from "./media-grants/args.ts";
import { resolveGrantCandidates } from "./media-grants/candidates.ts";
import {
  confirmationPrompt,
  type GrantPreviewItem,
  renderGrantList,
  renderGrantPreview,
} from "./media-grants/render.ts";
import {
  fetchAlreadyGrantedItemIds,
  fetchGrantList,
  toAllowRemoteResult,
  toRevokeResult,
} from "./media-grants/replies.ts";
import { readStdinLine } from "./read-stdin-line.ts";

export {
  type AllowRemoteArgs,
  type GrantsRevokeArgs,
  MAX_GRANT_LIMIT,
  parseAllowRemoteArgs,
  parseGrantsRevokeArgs,
} from "./media-grants/args.ts";
export {
  type CandidateRow,
  type ResolvedGrantCandidates,
  resolveGrantCandidates,
} from "./media-grants/candidates.ts";
export {
  type GrantListEntry,
  type GrantPreviewItem,
  renderGrantList,
  renderGrantPreview,
} from "./media-grants/render.ts";

export async function runAllowRemoteCmd(argv: string[]): Promise<void> {
  const { vendor, rest } = extractVendorFlag(argv);
  const parsed = parseAllowRemoteArgs(rest);

  await withGatewayIpc(async (c) => {
    const [{ rows: candidates, unresolvedIds }, alreadyGrantedIds] = await Promise.all([
      resolveGrantCandidates(c, parsed),
      fetchAlreadyGrantedItemIds(c, vendor),
    ]);

    // A consent preview must never assert a source it cannot substantiate: refuse outright rather
    // than show a partial preview or default an unresolved item to "local" (spec § 18.5/§ 19.6).
    if (unresolvedIds.length > 0) {
      throw new Error(
        `nimbus media allow-remote: could not resolve the source service for ` +
          `${unresolvedIds.length} item id${unresolvedIds.length === 1 ? "" : "s"} ` +
          `(${unresolvedIds.join(", ")}) -- refusing to preview or grant, since a source that ` +
          "cannot be named cannot be consented to. Re-run with a --service selector instead, or " +
          "sync the connector that holds the item, then try the explicit id again.",
      );
    }

    if (candidates.length === 0) {
      console.log("No matching artifacts found — nothing to grant.");
      return;
    }

    const items: GrantPreviewItem[] = candidates.map((row) => ({
      itemId: row.itemId,
      title: row.title,
      sizeBytes: row.sizeBytes,
      modifiedAt: row.modifiedAt,
      service: row.service,
      alreadyGranted: alreadyGrantedIds.has(row.itemId),
    }));

    console.log(renderGrantPreview({ items, vendor }));

    if (process.stdin.isTTY !== true) {
      throw new Error(
        "nimbus media allow-remote: refusing to grant without confirmation in non-TTY mode",
      );
    }
    process.stdout.write(confirmationPrompt(items.length, vendor));
    const answer = await readStdinLine();
    if (!/^y(es)?$/i.test(answer.trim())) {
      console.log("Aborted.");
      return;
    }

    const result = toAllowRemoteResult(
      await c.call<unknown>("media.allowRemote", {
        itemIds: items.map((i) => i.itemId),
        vendor,
      }),
    );
    console.log(`Granted ${result.granted} new, ${result.alreadyGranted} already granted.`);
  });
}

async function runGrantsListCmd(): Promise<void> {
  await withGatewayIpc(async (c) => {
    const grants = await fetchGrantList(c);
    console.log(renderGrantList(grants));
  });
}

async function runGrantsRevokeCmd(argv: string[]): Promise<void> {
  const parsed = parseGrantsRevokeArgs(argv);
  await withGatewayIpc(async (c) => {
    const result = toRevokeResult(
      await c.call<unknown>("media.grants.revoke", {
        itemId: parsed.itemId,
        ...(parsed.modelVendor === undefined ? {} : { modelVendor: parsed.modelVendor }),
      }),
    );
    console.log(`Revoked ${result.revoked} grant${result.revoked === 1 ? "" : "s"}.`);
  });
}

export async function runGrantsCmd(argv: string[]): Promise<void> {
  const sub = argv[0];
  if (sub === "list") {
    await runGrantsListCmd();
    return;
  }
  if (sub === "revoke") {
    await runGrantsRevokeCmd(argv.slice(1));
    return;
  }
  throw new Error(
    `nimbus media grants: unknown subcommand "${sub ?? ""}" (expected "list" or "revoke")`,
  );
}
