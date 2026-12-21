import { declareCliClientKind } from "../lib/declare-client-kind.ts";
import { gatewayNotRunningMessage } from "../lib/gateway-not-running.ts";
import { readGatewayState } from "../lib/gateway-process.ts";
import { ProvingIpcClient } from "../lib/ipc-proof/proving-ipc-client.ts";
import { readLine } from "../lib/read-line.ts";
import { getCliPlatformPaths } from "../paths.ts";
import type { PanicClient } from "./panic.ts";

/**
 * `nimbus team revoke-peer <fingerprint|name> [--yes]`: on one of the owner's OTHER machines, stop
 * trusting a possibly stolen laptop. One `team.revokePeer` call revokes every namespace grant that
 * peer holds and removes its LAN pairing, audited by the gateway. A name must match exactly one
 * peer (the gateway refuses an ambiguous one and lists the fingerprints).
 *
 * Owner-only: the connection declares kind `cli` first. Asks y/n; `--yes` skips it. In a non-TTY
 * without `--yes` it refuses (exit 2) and reads nothing.
 */

export const REVOKE_PEER_USAGE = "Usage: nimbus team revoke-peer <fingerprint|name> [--yes]";

export const REVOKE_PEER_HELP = `${REVOKE_PEER_USAGE}

Stop trusting a peer on THIS machine (run it on your other machines when a laptop is lost or stolen):
revokes every namespace grant, team-vault grant and approval delegation the peer holds, and removes
its LAN pairing. A session it has open is cut at its next message.

  <fingerprint>  the peer's key fingerprint (32 hex characters; case-insensitive). The panic card
                 (\`nimbus panic --plan\`) on the lost machine prints its own.
  <name>         the peer's name, matched exactly (case-sensitive); it must name exactly one peer,
                 otherwise the fingerprints to choose from are listed.
  --yes, -y      do not ask for confirmation (required without a terminal).
`;

export type RevokePeerArgs = { peer: string; yes: boolean } | { help: true };

/** Mirrors the gateway's `RevokePeerResult` (`ipc/team-revoke-peer-rpc.ts`); never a key or value. */
export type RevokePeerResult = {
  peerId: string;
  name: string;
  grantsRevoked: number;
  teamVaultGrantsRevoked: number;
  delegationsRevoked: number;
  pairingRemoved: boolean;
  policyAnchorPinned: boolean;
};

export function parseRevokePeerArgs(argv: readonly string[]): RevokePeerArgs {
  if (argv.some((a) => a === "--help" || a === "-h")) return { help: true };
  const yes = argv.some((a) => a === "--yes" || a === "-y");
  const rest = argv.filter((a) => a !== "--yes" && a !== "-y");
  const [peer, ...extra] = rest;
  if (peer === undefined || peer.trim() === "" || peer.startsWith("-") || extra.length > 0) {
    throw new Error(REVOKE_PEER_USAGE);
  }
  return { peer, yes };
}

export interface RevokePeerIo {
  readonly isTty: boolean;
  readonly ask: (question: string) => Promise<string>;
  readonly out: (s: string) => void;
  readonly err: (s: string) => void;
  readonly setExitCode: (code: number) => void;
  readonly readState: () => Promise<{ socketPath: string } | undefined>;
  readonly makeClient: (socketPath: string) => PanicClient;
  readonly demo: boolean;
}

export const FREEZE_REMINDER =
  "This machine has an org policy anchor pinned. If the revoked machine is that anchor, run `nimbus policy freeze` here too: the pin trusts the anchor's signing key, not a LAN peer, so revoking the peer does not stop trusting its policy.";

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

function projectResult(v: unknown): RevokePeerResult {
  const r = typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
  return {
    peerId: str(r["peerId"]),
    name: str(r["name"]),
    grantsRevoked: num(r["grantsRevoked"]),
    teamVaultGrantsRevoked: num(r["teamVaultGrantsRevoked"]),
    delegationsRevoked: num(r["delegationsRevoked"]),
    pairingRemoved: r["pairingRemoved"] === true,
    policyAnchorPinned: r["policyAnchorPinned"] === true,
  };
}

async function confirmed(args: { peer: string; yes: boolean }, io: RevokePeerIo): Promise<boolean> {
  if (args.yes) return true;
  if (!io.isTty) {
    io.err(
      "nimbus team revoke-peer asks for confirmation; run it in a terminal, or pass --yes. Nothing was sent to the gateway.\n",
    );
    io.setExitCode(2);
    return false;
  }
  const answer = (
    await io.ask(
      `Revoke every grant of peer "${args.peer}" and remove its LAN pairing on this machine? [y/N] `,
    )
  ).toLowerCase();
  if (answer === "y" || answer === "yes") return true;
  io.err("Nothing changed.\n");
  io.setExitCode(1);
  return false;
}

function render(r: RevokePeerResult): string {
  const lines = [
    `Revoked ${r.name} (${r.peerId}): ${plural(r.grantsRevoked, "namespace grant", "namespace grants")}, ${plural(r.teamVaultGrantsRevoked, "team-vault grant", "team-vault grants")} and ${plural(r.delegationsRevoked, "delegation", "delegations")} revoked; ${r.pairingRemoved ? "LAN pairing removed" : "no LAN pairing was left"}.`,
  ];
  if (r.policyAnchorPinned) lines.push(FREEZE_REMINDER);
  return `${lines.join("\n")}\n`;
}

export async function runRevokePeerWithIo(
  argv: readonly string[],
  io: RevokePeerIo,
): Promise<void> {
  let parsed: RevokePeerArgs;
  try {
    parsed = parseRevokePeerArgs(argv);
  } catch (e) {
    io.err(`${e instanceof Error ? e.message : String(e)}\n`);
    io.setExitCode(2);
    return;
  }
  if ("help" in parsed) {
    io.out(REVOKE_PEER_HELP);
    return;
  }
  const args = parsed;
  if (!(await confirmed(args, io))) return;
  const state = await io.readState();
  if (state === undefined) {
    io.err(`${gatewayNotRunningMessage(io.demo)}\n`);
    io.setExitCode(1);
    return;
  }
  const client = io.makeClient(state.socketPath);
  try {
    await client.connect();
    await declareCliClientKind(client);
    const result = projectResult(
      await client.call<unknown>("team.revokePeer", { peer: args.peer.trim() }),
    );
    io.out(render(result));
  } catch (e) {
    io.err(`nimbus team revoke-peer: ${e instanceof Error ? e.message : String(e)}\n`);
    io.setExitCode(1);
  } finally {
    await client.disconnect().catch(() => {});
  }
}

export async function runTeamRevokePeer(argv: string[]): Promise<void> {
  const paths = getCliPlatformPaths();
  await runRevokePeerWithIo(argv, {
    isTty: process.stdin.isTTY === true && process.stdout.isTTY === true,
    ask: (q) => readLine(q),
    out: (s) => process.stdout.write(s),
    err: (s) => process.stderr.write(s),
    setExitCode: (code) => {
      process.exitCode = code;
    },
    readState: () => readGatewayState(paths),
    makeClient: (socketPath) => new ProvingIpcClient(socketPath),
    demo: paths.demo === true,
  });
}
