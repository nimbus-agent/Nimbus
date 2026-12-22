import { describe, expect, test } from "bun:test";

import { fixture, seed } from "../../test/helpers/panic-fixture.ts";
import { panicAuditFor, runPanic } from "./panic-run.ts";
import { buildPanicSteps, type PanicStepsDeps } from "./panic-steps.ts";

describe("federation grants", () => {
  test("one grant store failing is reported and the other is still revoked", async () => {
    const f = fixture();
    await seed(f);
    let teamVaultRevocations = 0;
    const fail = (): never => {
      throw new Error("store is locked");
    };
    const deps: PanicStepsDeps = {
      ...f.deps,
      grants: { ...f.deps.grants, revokeAll: fail },
      teamVaultGrants: {
        ...f.deps.teamVaultGrants,
        revokeAll: () => {
          teamVaultRevocations += 1;
          return 1;
        },
      },
    };
    const before = await f.inventory();
    const result = await runPanic(buildPanicSteps(deps), panicAuditFor(f.db), () => 5, before);
    expect(teamVaultRevocations).toBe(1);
    expect(JSON.stringify(result)).toContain("federation grants: store is locked");

    const other = fixture();
    await seed(other);
    const second = await runPanic(
      buildPanicSteps({
        ...other.deps,
        teamVaultGrants: { ...other.deps.teamVaultGrants, revokeAll: fail },
      }),
      panicAuditFor(other.db),
      () => 5,
      await other.inventory(),
    );
    expect(JSON.stringify(second)).toContain("team-vault grants: store is locked");
  });
});
