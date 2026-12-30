import { confirm, isCancel } from "@clack/prompts";

import type { IPCClient } from "../ipc-client/index.ts";
import { INTERACTIVE_RPC_TIMEOUT_MS } from "../lib/rpc-timeouts.ts";
import {
  assertPipedSecretCanBeApproved,
  defaultSecretInputIo,
  readSecretValue,
  type SecretInputIo,
} from "../lib/secret-input.ts";
import { withGatewayIpc } from "../lib/with-gateway-ipc.ts";
import { runVaultChangeKey, runVaultUse } from "./vault-use.ts";

const VAULT_SET_USAGE =
  "Usage: nimbus vault set <key> (the value is read from a hidden prompt, or from stdin when stdin is not a terminal)";

/**
 * Printed when the value arrives as an argument, which still works but is deprecated: there it is
 * kept in shell history and shown in the process list. Never quotes the value.
 */
export const VAULT_SET_ARGV_DEPRECATION =
  "Warning: a value given on the command line is kept in shell history and shown in the process list. Run `nimbus vault set <key>` without it to be prompted (input is hidden), or pipe it on stdin. The value argument will be removed in a future major release.";

/**
 * `vault get` prints a secret, and asks at the terminal before it does. With no terminal on stdin
 * nobody can answer, and the prompt waited for ever; so it is refused before the gateway is
 * reached. (`vault set` and `vault delete` ask through the gateway's approval instead, which is
 * declined without a terminal unless `NIMBUS_SCRIPT_CONSENT_SOURCE` answers it. This prompt is the
 * CLI's own and has no scripted answer.)
 */
export const VAULT_GET_NEEDS_TERMINAL =
  "nimbus vault get prints a secret and asks before it does, so it needs an interactive terminal; refused without prompting. Run it in a terminal.";

/** `vault.set` and `vault.delete` wait on the owner's approval prompt, which the default 30s bound cuts off. */
const VAULT_APPROVED_IPC = { requestTimeoutMs: INTERACTIVE_RPC_TIMEOUT_MS } as const;

export async function runVaultSet(client: IPCClient, key: string, value: string): Promise<void> {
  await client.call("vault.set", { key, value });
  console.log("Stored.");
}

export async function runVaultGet(client: IPCClient, key: string): Promise<void> {
  const ok = await confirm({
    message: "Secrets echo to this terminal. Continue?",
  });
  if (isCancel(ok) || ok !== true) {
    return;
  }
  const v = await client.call<string | null>("vault.get", { key });
  console.log(v ?? "(not set)");
}

export async function runVaultDelete(client: IPCClient, key: string): Promise<void> {
  await client.call("vault.delete", { key });
  console.log("Deleted (if it existed).");
}

export async function runVaultList(client: IPCClient, prefix?: string): Promise<void> {
  const listKeysParams: { prefix?: string } = {};
  if (prefix !== undefined) {
    listKeysParams.prefix = prefix;
  }
  const keys = await client.call<string[]>("vault.listKeys", listKeysParams);
  for (const k of keys) {
    console.log(k);
  }
}

export async function runVault(
  args: string[],
  io: SecretInputIo = defaultSecretInputIo(),
): Promise<void> {
  const sub = args[0];
  const rest = args.slice(1);
  switch (sub) {
    case "set": {
      const [key, value, extra] = rest;
      if (key === undefined || key.trim() === "" || extra !== undefined) {
        throw new Error(VAULT_SET_USAGE);
      }
      if (value !== undefined) {
        console.warn(VAULT_SET_ARGV_DEPRECATION);
        await withGatewayIpc((c) => runVaultSet(c, key, value), undefined, VAULT_APPROVED_IPC);
        return;
      }
      assertPipedSecretCanBeApproved(io);
      // Read inside the connection: a stopped gateway is reported before anyone types a secret.
      await withGatewayIpc(
        async (c) => runVaultSet(c, key, await readSecretValue(io, key)),
        undefined,
        VAULT_APPROVED_IPC,
      );
      return;
    }
    case "get": {
      const [key] = rest;
      if (key === undefined) {
        throw new Error("Usage: nimbus vault get <key>");
      }
      if (!io.stdinIsTty) {
        throw new Error(VAULT_GET_NEEDS_TERMINAL);
      }
      await withGatewayIpc((c) => runVaultGet(c, key));
      return;
    }
    case "delete": {
      const [key] = rest;
      if (key === undefined) {
        throw new Error("Usage: nimbus vault delete <key>");
      }
      await withGatewayIpc((c) => runVaultDelete(c, key), undefined, VAULT_APPROVED_IPC);
      return;
    }
    case "list": {
      const [prefix] = rest;
      await withGatewayIpc((c) => runVaultList(c, prefix));
      return;
    }
    case "use":
      await runVaultUse(rest);
      return;
    case "change-key":
      await runVaultChangeKey(rest);
      return;
    default:
      throw new Error(`Unknown vault subcommand: ${sub ?? "(none)"}`);
  }
}
