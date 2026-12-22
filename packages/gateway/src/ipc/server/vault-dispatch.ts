import { asRecord } from "../../connectors/unknown-record.ts";
import type { ToolExecutor } from "../../engine/executor.ts";
import { validateVaultKeyOrThrow } from "../../vault/key-format.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import type { UnreadableVaultLedger } from "../../vault/unreadable-ledger.ts";
import { unreadableItemMessage } from "../../vault/vault-recovery-messages.ts";
import { secretResult } from "../proof/secret-result.ts";
import type { ServerCtx } from "./context.ts";
import { buildGateOnlyExecutor } from "./gate-only-executor.ts";
import { RpcMethodError } from "./rpc-error.ts";

function assertWellFormedVaultKey(key: string): void {
  try {
    validateVaultKeyOrThrow(key);
  } catch {
    throw new RpcMethodError(-32602, "Invalid vault key format");
  }
}

type VaultDispatchHit = { readonly kind: "hit"; readonly value: unknown };
type VaultDispatchMiss = { readonly kind: "miss" };
type VaultDispatchOutcome = VaultDispatchHit | VaultDispatchMiss;

export async function dispatchVaultGated(
  vault: NimbusVault,
  toolExecutor: ToolExecutor | undefined,
  method: string,
  params: unknown,
  ledger?: UnreadableVaultLedger,
): Promise<VaultDispatchOutcome> {
  if ((method === "vault.set" || method === "vault.delete") && toolExecutor !== undefined) {
    const rec = asRecord(params);
    const key = rec !== undefined && typeof rec["key"] === "string" ? rec["key"] : "";
    const gateResult = await toolExecutor.gate({ type: method, payload: { key } });
    if (gateResult !== "proceed" && gateResult.status === "rejected") {
      throw new RpcMethodError(-32000, gateResult.reason);
    }
  }
  return dispatchVaultIfPresent(vault, method, params, ledger);
}

/**
 * `vault.get`'s value, or M1 when the item is in the keychain but a different Nimbus build stored
 * it: the recovering vault answers `null` for it, and "not set" would be untrue. Only the key
 * name reaches the message.
 */
async function readVaultValue(
  vault: NimbusVault,
  key: string,
  ledger: UnreadableVaultLedger | undefined,
): Promise<string | null> {
  const value = await vault.get(key);
  if (value === null && ledger?.has(key) === true) {
    throw new RpcMethodError(-32000, unreadableItemMessage(key));
  }
  return value;
}

async function dispatchVaultIfPresent(
  vault: NimbusVault,
  method: string,
  params: unknown,
  ledger: UnreadableVaultLedger | undefined,
): Promise<VaultDispatchOutcome> {
  switch (method) {
    case "vault.set": {
      const rec = asRecord(params);
      if (rec === undefined || typeof rec["key"] !== "string" || typeof rec["value"] !== "string") {
        throw new RpcMethodError(-32602, "Invalid params");
      }
      assertWellFormedVaultKey(rec["key"]);
      await vault.set(rec["key"], rec["value"]);
      return { kind: "hit", value: { ok: true } };
    }
    case "vault.get": {
      const rec = asRecord(params);
      if (rec === undefined || typeof rec["key"] !== "string") {
        throw new RpcMethodError(-32602, "Invalid params");
      }
      assertWellFormedVaultKey(rec["key"]);
      return { kind: "hit", value: secretResult(await readVaultValue(vault, rec["key"], ledger)) };
    }
    case "vault.delete": {
      const rec = asRecord(params);
      if (rec === undefined || typeof rec["key"] !== "string") {
        throw new RpcMethodError(-32602, "Invalid params");
      }
      assertWellFormedVaultKey(rec["key"]);
      await vault.delete(rec["key"]);
      return { kind: "hit", value: { ok: true } };
    }
    case "vault.listKeys": {
      const rec = asRecord(params);
      const prefix =
        rec !== undefined && typeof rec["prefix"] === "string" ? rec["prefix"] : undefined;
      return { kind: "hit", value: await vault.listKeys(prefix) };
    }
    default:
      return { kind: "miss" };
  }
}

export async function rpcVaultOrMethodNotFound(
  ctx: ServerCtx,
  method: string,
  params: unknown,
  clientId: string,
): Promise<unknown> {
  const index = ctx.options.localIndex;
  const toolExecutor =
    index === undefined
      ? undefined
      : buildGateOnlyExecutor(ctx, index, clientId, "IPC-native gate does not dispatch to MCP");
  const vaultOutcome = await dispatchVaultGated(
    ctx.options.vault,
    toolExecutor,
    method,
    params,
    ctx.options.vaultLedger,
  );
  if (vaultOutcome.kind === "hit") {
    return vaultOutcome.value;
  }
  throw new RpcMethodError(-32601, `Method not found: ${method}`);
}
