import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { OncallIdentityUnresolvedError } from "../agents/oncall.ts";
import { StandupIdentityUnresolvedError } from "../agents/standup.ts";

// The `[user]` key is `me_person_id` (`config/nimbus-toml/audit-security-user.ts`). Messages once
// advised `[user] mePersonId`, which the parser did not read, so following the advice changed
// nothing. Nothing a person reads may name that spelling again.

const REPO = join(import.meta.dir, "..", "..", "..", "..");
const WRONG = ["[user] mePersonId", "`mePersonId` in nimbus.toml"];

function* files(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist" || name.startsWith(".")) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* files(p);
    else if (/\.(ts|tsx|md)$/.test(name) && !name.endsWith(".test.ts")) yield p;
  }
}

describe("the [user] key's spelling", () => {
  test("no source or doc names the key as mePersonId", () => {
    const roots = [
      join(REPO, "packages", "gateway", "src"),
      join(REPO, "packages", "cli", "src"),
      join(REPO, "docs"),
    ];
    const offenders: string[] = [];
    for (const root of roots) {
      for (const f of files(root)) {
        if (f.endsWith("CHANGELOG.md")) continue;
        const text = readFileSync(f, "utf8");
        for (const w of WRONG) if (text.includes(w)) offenders.push(`${f}: ${w}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test("the identity refusals name me_person_id and claim only the tiers they try", () => {
    for (const e of [new StandupIdentityUnresolvedError(), new OncallIdentityUnresolvedError()]) {
      expect(e.message).toContain("`[user] me_person_id`");
      expect(e.message).not.toContain("mePersonId");
      // The one mention of the OS username is the refusal to guess from it.
      expect(e.message).toContain("it does not guess from your OS username");
      expect(e.message.split("OS username")).toHaveLength(2);
    }
  });
});
