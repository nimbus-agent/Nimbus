import { noteVaultKeyChanged } from "../../connectors/sign-in-generation.ts";
import { asRecord } from "../../connectors/unknown-record.ts";
import type { ToolExecutor } from "../../engine/executor.ts";
import type { LocalIndex } from "../../index/local-index.ts";
import { validateVaultKeyOrThrow } from "../../vault/key-format.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import type { UnreadableVaultLedger } from "../../vault/unreadable-ledger.ts";
import { connectorsForVaultKeys } from "../../vault/vault-key-classes.ts";
import { unreadableItemMessage } from "../../vault/vault-recovery-messages.ts";
import {
  restartSyncs,
  retireChildrenFor,
  vaultKeyServices,
} from "../connector-rpc-handlers/sign-in-restart.ts";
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
  onSet?: (key: string, value: string) => Promise<void>,
  beforeDelete?: (key: string) => Promise<() => void>,
): Promise<VaultDispatchOutcome> {
  if ((method === "vault.set" || method === "vault.delete") && toolExecutor !== undefined) {
    const rec = asRecord(params);
    const key = rec !== undefined && typeof rec["key"] === "string" ? rec["key"] : "";
    const gateResult = await toolExecutor.gate({ type: method, payload: { key } });
    if (gateResult !== "proceed") {
      const reason = gateResult.status === "rejected" ? gateResult.reason : "Not approved";
      throw new RpcMethodError(-32000, reason);
    }
  }
  return dispatchVaultIfPresent(vault, method, params, ledger, onSet, beforeDelete);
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
  onSet: ((key: string, value: string) => Promise<void>) | undefined,
  beforeDelete: ((key: string) => Promise<() => void>) | undefined,
): Promise<VaultDispatchOutcome> {
  switch (method) {
    case "vault.set": {
      const rec = asRecord(params);
      if (rec === undefined || typeof rec["key"] !== "string" || typeof rec["value"] !== "string") {
        throw new RpcMethodError(-32602, "Invalid params");
      }
      assertWellFormedVaultKey(rec["key"]);
      await vault.set(rec["key"], rec["value"]);
      await onSet?.(rec["key"], rec["value"]);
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
      const afterDelete = await beforeDelete?.(rec["key"]);
      await vault.delete(rec["key"]);
      afterDelete?.();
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

/** After a `vault.set`: the connectors that use the key start again with the new value. */
async function restartForVaultKey(
  ctx: ServerCtx,
  index: LocalIndex,
  key: string,
  value: string,
): Promise<void> {
  noteVaultKeyChanged(key);
  if (value.trim() === "") return;
  const services = await vaultKeyServices(ctx.options.vault, key);
  if (services.length === 0) return;
  retireChildrenFor(ctx.options.connectorMesh, services);
  restartSyncs(index, ctx.options.syncScheduler, services);
}

/**
 * For a `vault.delete`: no child goes on with the value it read before. Who reads a shared Google or
 * Microsoft key can only be told while it is there, so the lookup comes first and the returned step
 * runs once the key is gone. A failed lookup stops every connector the key could serve.
 */
async function retireForVaultKey(ctx: ServerCtx, key: string): Promise<() => void> {
  const services = await vaultKeyServices(ctx.options.vault, key).catch(() =>
    connectorsForVaultKeys([key]),
  );
  return () => {
    noteVaultKeyChanged(key);
    retireChildrenFor(ctx.options.connectorMesh, services);
  };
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
    index === undefined ? undefined : (key, value) => restartForVaultKey(ctx, index, key, value),
    (key) => retireForVaultKey(ctx, key),
  );
  if (vaultOutcome.kind === "hit") {
    return vaultOutcome.value;
  }
  throw new RpcMethodError(-32601, `Method not found: ${method}`);
}
