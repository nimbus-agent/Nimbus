import type { SyncContext } from "../sync/types.ts";
import { fetchMicrosoftGraphJson, MicrosoftGraphHttpError } from "./microsoft-graph-sync-shared.ts";
import { OUTLOOK_SERVICE_ID } from "./outlook-message.ts";
import { asRecord, numberField, stringField } from "./unknown-record.ts";

/**
 * The owner's own Outlook addresses, for the customer-data guard: without them the mail the owner sent
 * counts as a customer's. The sender of a mail in Sent is not used, because it can be a shared mailbox.
 */

const ME = "https://graph.microsoft.com/v1.0/me?$select=mail,userPrincipalName";
const RETRY_MS = 4 * 60 * 1000;
const RETRY_AFTER_DENIED_MS = 24 * 60 * 60 * 1000;

export type OwnAddressCursor = { readonly done: true } | { readonly retryAt: number };

export function decodeOwnAddressCursor(v: unknown): OwnAddressCursor | undefined {
  const rec = asRecord(v);
  if (rec === undefined) return undefined;
  if (rec["done"] === true) return { done: true };
  const retryAt = numberField(rec, "retryAt");
  return retryAt === undefined ? undefined : { retryAt };
}

/** Asks for the addresses until they are recorded once. Never throws. */
export async function runOwnAddressStep(
  ctx: SyncContext,
  token: string,
  state: OwnAddressCursor | undefined,
  now: number,
): Promise<OwnAddressCursor> {
  if (state !== undefined && ("done" in state || now < state.retryAt)) return state;
  try {
    const { json } = await fetchMicrosoftGraphJson(ctx, token, null, ME, "Outlook account");
    const me = asRecord(json) ?? {};
    // They often differ at work ("dana@example.com", "dana@example.onmicrosoft.com").
    for (const key of ["mail", "userPrincipalName"]) {
      const address = stringField(me, key);
      if (address !== undefined) ctx.recordOwnAddress?.(address, OUTLOOK_SERVICE_ID);
    }
    return { done: true };
  } catch (err) {
    const status = err instanceof MicrosoftGraphHttpError ? err.status : undefined;
    ctx.logger.debug({ status }, "outlook: could not record the own address");
    const denied = status === 401 || status === 403;
    return { retryAt: now + (denied ? RETRY_AFTER_DENIED_MS : RETRY_MS) };
  }
}
