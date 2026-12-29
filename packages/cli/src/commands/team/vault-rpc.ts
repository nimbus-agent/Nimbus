/** The Team Vault, tool invocation, delegation and purge subcommands. */

import { confirm, isCancel } from "@clack/prompts";
import { isNamespaceNotFound } from "../../lib/feature-not-configured.ts";
import { sayNotWaiting } from "../../lib/say-not-waiting.ts";
import { askPerson } from "./ask-person.ts";
import type { TeamCommand, TeamRpcClient } from "./types.ts";

/**
 * Answers one request by its id: a decision for somebody else, or a vote (only the gateway knows which).
 * True when the gateway was waiting for it.
 */
async function respond(client: TeamRpcClient, id: string, approved: boolean): Promise<boolean> {
  const send = async (method: string): Promise<boolean> => {
    const params = { requestId: id, peerId: "self", approved };
    return (await client.call<{ matched?: boolean }>(method, params)).matched === true;
  };
  if (await send("federation.approvalRespond")) return true;
  try {
    return await send("federation.quorumRespond");
  } catch (e) {
    // With federation off there are no votes, but the chat bot's questions are answered here too.
    if (isNamespaceNotFound(e, "federation")) return false;
    throw e;
  }
}

/**
 * Executes the Slice-2 team-vault / invoke / delegation subcommands over an injected IPC client.
 * Returns true if it handled `cmd`, false otherwise (so `runTeam` falls through to the federation
 * subcommands). Exported (with `runTeamCommand`) so tests can drive it with a fake client.
 */
export async function runTeamVaultRpc(client: TeamRpcClient, cmd: TeamCommand): Promise<boolean> {
  switch (cmd.kind) {
    case "vaultPut": {
      await client.call("teamvault.put", {
        entry: cmd.entry,
        service: cmd.service,
        secrets: cmd.secrets,
      });
      process.stdout.write(
        `Stored ${Object.keys(cmd.secrets).length} secret(s) for ${cmd.entry}\n`,
      );
      return true;
    }
    case "vaultGrant": {
      await client.call("teamvault.grant", {
        entry: cmd.entry,
        peerId: cmd.peerId,
        toolId: cmd.toolId,
      });
      process.stdout.write(`Granted ${cmd.peerId} use of ${cmd.toolId} on ${cmd.entry}\n`);
      return true;
    }
    case "vaultRevoke": {
      await client.call("teamvault.revoke", {
        entry: cmd.entry,
        peerId: cmd.peerId,
        toolId: cmd.toolId,
      });
      process.stdout.write(`Revoked ${cmd.peerId} from ${cmd.toolId} on ${cmd.entry}\n`);
      return true;
    }
    case "vaultList": {
      const r = await client.call<unknown>("teamvault.list", {});
      process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
      return true;
    }
    case "invoke": {
      const params = {
        peerId: cmd.peerId,
        entry: cmd.entry,
        toolId: cmd.toolId,
        purpose: cmd.purpose,
        args: cmd.args,
      };
      const r = await askPerson(() => client.call<unknown>("federation.askInvoke", params));
      process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
      return true;
    }
    case "delegate": {
      // expires is seconds-from-now; the gateway stores an absolute expiresAt (ms).
      const expiresAt = Date.now() + cmd.expires * 1000;
      const r = await client.call<unknown>("hitl.delegate", {
        delegatePeer: cmd.delegatePeer,
        scopeKind: cmd.scopeKind,
        scopeValue: cmd.scopeValue,
        expiresAt,
      });
      process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
      return true;
    }
    case "delegations": {
      const r = await client.call<unknown>("hitl.listDelegations", {});
      process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
      return true;
    }
    case "respond": {
      if (await respond(client, cmd.requestId, cmd.approved)) {
        process.stdout.write(`${cmd.approved ? "approved" : "denied"} ${cmd.requestId}\n`);
      } else {
        sayNotWaiting(cmd.requestId);
      }
      return true;
    }
    case "purge": {
      // GDPR purge is irreversible: confirm before dispatching unless --yes/--force was passed.
      if (!cmd.yes) {
        const ok = await confirm({
          message: `Purge ALL data for user "${cmd.externalId}" across the team? This is irreversible.`,
        });
        if (isCancel(ok) || ok !== true) {
          process.stdout.write("aborted\n");
          return true;
        }
      }
      const r = await client.call<{ jobId?: string; localDeleted?: number }>("team.purge", {
        externalId: cmd.externalId,
      });
      process.stdout.write(
        `GDPR purge started for ${cmd.externalId}: job ${r.jobId ?? "?"} (${r.localDeleted ?? 0} local grant(s) revoked)\n`,
      );
      return true;
    }
    default:
      return false;
  }
}
