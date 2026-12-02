// `.trivyignore` mirrors the accepted-advisory registry (`accepted-advisories.ts`): Trivy reads its own file, and a
// second list that could drift is the risk. Every ignored id must sit under a `# <GHSA>` comment naming an open row of
// that registry, and its `exp:` date must be that row's `recheckBy`, so the Trivy gate reopens with `bun audit`.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ACCEPTED_ADVISORIES } from "./accepted-advisories.ts";

const ROOT = join(import.meta.dir, "..", "..");

function entries(): Array<{ ghsa: string | undefined; id: string; exp: string | undefined }> {
  const out: Array<{ ghsa: string | undefined; id: string; exp: string | undefined }> = [];
  let ghsa: string | undefined;
  for (const raw of readFileSync(join(ROOT, ".trivyignore"), "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "") continue;
    const comment = /^#\s*(GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4})\b/.exec(line);
    if (comment !== null) {
      ghsa = comment[1];
      continue;
    }
    if (line.startsWith("#")) continue;
    const [id, ...rest] = line.split(/\s+/);
    const exp = rest.find((r) => r.startsWith("exp:"))?.slice(4);
    out.push({ ghsa, id: id as string, exp });
    ghsa = undefined;
  }
  return out;
}

describe(".trivyignore mirrors the accepted-advisory registry", () => {
  test("every entry names an open registry row and expires on its recheck date", () => {
    const list = entries();
    expect(list.length).toBeGreaterThan(0);
    for (const e of list) {
      const row = ACCEPTED_ADVISORIES.find((r) => r.ghsa === e.ghsa);
      expect(row, `${e.id} has no '# <GHSA>' comment naming an accepted row`).toBeDefined();
      expect(e.exp, `${e.id} has no exp: date`).toBe(row?.recheckBy);
    }
  });
});
