// The `nimbus team` entry point: `schedule` (Phase 10, OR-S4-SCHED) and `revoke-peer` (`nimbus panic`) are
// routed here; every other subcommand is `runTeam`'s.

import { runTeam } from "./team.ts";
import { runTeamRevokePeer } from "./team-revoke-peer.ts";
import { runTeamSchedule } from "./team-schedule.ts";

export interface TeamEntryDeps {
  readonly schedule: (argv: string[]) => Promise<void>;
  readonly team: (argv: string[]) => Promise<void>;
  /** `nimbus team revoke-peer` (the peer side of `nimbus panic`). */
  readonly revokePeer: (argv: string[]) => Promise<void>;
}

export async function routeTeam(argv: string[], deps: TeamEntryDeps): Promise<void> {
  if (argv[0] === "schedule") return deps.schedule(argv.slice(1));
  if (argv[0] === "revoke-peer") return deps.revokePeer(argv.slice(1));
  return deps.team(argv);
}

export function defaultTeamEntryDeps(): TeamEntryDeps {
  return {
    schedule: runTeamSchedule,
    team: runTeam,
    revokePeer: runTeamRevokePeer,
  };
}

export function runTeamEntry(
  argv: string[],
  deps: TeamEntryDeps = defaultTeamEntryDeps(),
): Promise<void> {
  return routeTeam(argv, deps);
}
