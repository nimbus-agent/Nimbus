import { readFile } from "node:fs/promises";

import { declareCliClientKind } from "../lib/declare-client-kind.ts";
import { takeJsonFlag } from "../lib/json-flag.ts";
import { readLine } from "../lib/read-line.ts";
import { REAL_GATEWAY_CLI_IO, runGatewayCliCommand } from "../lib/run-gateway-cli-command.ts";

export type PolicyCommand =
  | { kind: "show" }
  | { kind: "verify" }
  | { kind: "sign"; file: string; json?: boolean }
  | { kind: "trust"; pubkey: string }
  | { kind: "refetch" }
  | { kind: "freeze"; yes: boolean };

/** The terminal effects `policy freeze` needs, injected so a test never reads stdin. */
export interface PolicyTerminal {
  readonly isTty: boolean;
  readonly ask: (question: string) => Promise<string>;
}

const FREEZE_USAGE = "Usage: nimbus policy freeze [--yes]";

const REAL_TERMINAL: PolicyTerminal = {
  isTty: process.stdin.isTTY === true && process.stdout.isTTY === true,
  ask: (q) => readLine(q),
};

/** Minimal client surface used by the policy dispatcher — satisfied by IPCClient. */
export interface PolicyIpc {
  call<T>(method: string, params?: unknown): Promise<T>;
}

export function parsePolicyArgs(argv: string[]): PolicyCommand {
  const { args, json } = takeJsonFlag(argv);
  const [sub, ...rest] = args;
  if (json && (sub === "trust" || sub === "freeze")) {
    throw new Error(`nimbus policy ${sub} has no --json output`);
  }
  switch (sub) {
    case undefined:
    case "show":
      return { kind: "show" };
    case "verify":
      return { kind: "verify" };
    case "sign":
    case "push": {
      const file = rest[0];
      if (!file) throw new Error(`Usage: nimbus policy ${sub} <file.toml>`);
      return { kind: "sign", file, ...(json ? { json } : {}) };
    }
    case "trust": {
      const pubkey = rest[0];
      if (!pubkey) throw new Error("Usage: nimbus policy trust <pubkeyBase64>");
      return { kind: "trust", pubkey };
    }
    case "refetch":
      return { kind: "refetch" };
    case "freeze": {
      const yes = rest.some((a) => a === "--yes" || a === "-y");
      if (rest.some((a) => a !== "--yes" && a !== "-y")) throw new Error(FREEZE_USAGE);
      return { kind: "freeze", yes };
    }
    default:
      throw new Error(
        `Unknown subcommand: ${sub}\nUsage: nimbus policy [show|verify|sign <file>|push <file>|trust <pubkey>|refetch|freeze [--yes]] [--json]`,
      );
  }
}

/** Execute a parsed policy subcommand over an injected client (test entry point + runtime path). */
export async function runPolicyCommand(
  client: PolicyIpc,
  cmd: PolicyCommand,
  terminal: PolicyTerminal = REAL_TERMINAL,
): Promise<void> {
  switch (cmd.kind) {
    case "show": {
      const r = await client.call<unknown>("policy.show", {});
      process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
      break;
    }
    case "verify": {
      const r = await client.call<unknown>("policy.verify", {});
      process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
      break;
    }
    case "sign": {
      const toml = await readFile(cmd.file, "utf8");
      const r = await client.call<unknown>("policy.sign", { toml });
      const heading = cmd.json === true ? "" : "Signed + applied policy:\n";
      process.stdout.write(`${heading}${JSON.stringify(r, null, 2)}\n`);
      break;
    }
    case "trust": {
      try {
        await client.call("policy.trust", { pubkey: cmd.pubkey });
      } catch (e) {
        if (!(e instanceof Error) || !e.message.includes("same_key_while_frozen")) throw e;
        process.stderr.write(
          "That key is the frozen anchor key; pinning it again would trust it again. Pin the anchor's NEW key to unfreeze.\n",
        );
        process.exitCode = 1;
        break;
      }
      process.stdout.write(`Pinned org policy anchor pubkey ${cmd.pubkey}\n`);
      break;
    }
    case "refetch": {
      const r = await client.call<unknown>("policy.refetch", {});
      process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
      break;
    }
    case "freeze":
      await runPolicyFreeze(client, cmd.yes, terminal);
      break;
  }
}

/**
 * `nimbus policy freeze`: stop trusting the pinned org policy anchor (it may be on a stolen laptop).
 * The last valid policy stays in force and every update is refused until `nimbus policy trust`
 * re-pins. Owner-only: the connection declares kind `cli` first, or the gateway refuses it.
 */
async function runPolicyFreeze(
  client: PolicyIpc,
  yes: boolean,
  terminal: PolicyTerminal,
): Promise<void> {
  if (!yes) {
    if (!terminal.isTty) {
      process.stderr.write(
        "nimbus policy freeze asks for confirmation; run it in a terminal, or pass --yes.\n",
      );
      process.exitCode = 2;
      return;
    }
    const answer = (
      await terminal.ask(
        "Freeze the pinned org policy anchor? The policy in force stays, and every policy update is refused until you re-pin with `nimbus policy trust <pubkey>`. [y/N] ",
      )
    ).toLowerCase();
    if (answer !== "y" && answer !== "yes") {
      process.stderr.write("Nothing changed.\n");
      process.exitCode = 1;
      return;
    }
  }
  await declareCliClientKind(client);
  const r = await client.call<{ frozen: boolean; reason?: string }>("policy.freeze", {});
  if (r.frozen) {
    process.stdout.write(
      "Org policy frozen: the policy in force stays, and every update is refused until you re-pin with `nimbus policy trust <pubkey>`.\n",
    );
    return;
  }
  process.stderr.write(
    r.reason === "no_anchor_pinned"
      ? "No org policy anchor is pinned on this machine; there is nothing to freeze.\n"
      : "The org policy was not frozen.\n",
  );
  process.exitCode = 1;
}

export async function runPolicy(argv: string[]): Promise<void> {
  await runGatewayCliCommand(argv, {
    parse: parsePolicyArgs,
    dispatch: runPolicyCommand,
    io: REAL_GATEWAY_CLI_IO,
  });
}
