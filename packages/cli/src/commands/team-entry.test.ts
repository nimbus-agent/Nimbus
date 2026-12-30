import { expect, test } from "bun:test";
import { defaultTeamEntryDeps, routeTeam, runTeamEntry } from "./team-entry.ts";

test("schedule and revoke-peer are routed without their verb; everything else keeps it", async () => {
  const seen: string[] = [];
  const deps = {
    schedule: async (a: string[]) => void seen.push(`schedule:${a.join(" ")}`),
    team: async (a: string[]) => void seen.push(`team:${a.join(" ")}`),
    revokePeer: async (a: string[]) => void seen.push(`revoke:${a.join(" ")}`),
  };
  await routeTeam(["schedule", "peer:aa", "--from", "now"], deps);
  await routeTeam(["listen"], deps);
  await routeTeam(["pair", "h", "c"], deps);
  await routeTeam([], deps);
  await routeTeam(["revoke-peer", "laptop"], deps);
  expect(seen).toEqual([
    "schedule:peer:aa --from now",
    "team:listen",
    "team:pair h c",
    "team:",
    "revoke:laptop",
  ]);
});

test("the default deps route every verb, and runTeamEntry uses the ones it is given", async () => {
  const d = defaultTeamEntryDeps();
  expect(Object.keys(d).sort()).toEqual(["revokePeer", "schedule", "team"]);
  const seen: string[] = [];
  await runTeamEntry(["schedule", "x"], {
    schedule: async (a) => void seen.push(a.join(",")),
    team: async () => {},
    revokePeer: async () => {},
  });
  expect(seen).toEqual(["x"]);
});
