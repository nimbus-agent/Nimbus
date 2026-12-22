import { Database } from "bun:sqlite";
import { afterEach, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalIndex } from "../index/local-index.ts";
import { dispatchAgentsRpc } from "./agents-rpc.ts";
import { notifyCalls } from "./testing/notify-calls.test-helpers.ts";

// `[user] me_person_id` pins who "me" is for the contribution record, as it already did for
// standup, catchup and on-call. `handleNegotiate` used to ignore it.

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

test("agents.negotiate takes the subject from [user] me_person_id", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-negotiate-id-"));
  dirs.push(dir);
  writeFileSync(join(dir, "nimbus.toml"), '[user]\nme_person_id = "person-negotiate-1"\n', "utf8");
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  const ctx = { db, notify: mock(() => {}), configDir: dir };
  try {
    const out = await dispatchAgentsRpc("agents.negotiate", {}, ctx);
    expect(out.kind).toBe("hit");
    const deadline = Date.now() + 5_000;
    let ready: unknown;
    while (Date.now() < deadline && ready === undefined) {
      ready = notifyCalls(ctx.notify).find((c) => c[0] === "negotiate.briefReady")?.[1];
      if (ready === undefined) await new Promise((r) => setTimeout(r, 25));
    }
    const subject = (ready as { findings?: { subject?: unknown } } | undefined)?.findings?.subject;
    expect(subject).toMatchObject({ personId: "person-negotiate-1", source: "override" });
  } finally {
    db.close();
  }
});
