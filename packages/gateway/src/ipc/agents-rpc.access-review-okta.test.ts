/** `agents.accessReview` with its Okta part (I74): which part answers, over the real dispatcher. */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accessStore } from "../access/store.ts";
import { oktaAccessStore } from "../okta-access/store.ts";
import { type OktaHarness, oktaHarness } from "../okta-access/testing/okta-org.test-helpers.ts";
import { dispatchAgentsRpc } from "./agents-rpc.ts";

let h: OktaHarness | undefined;
let dir: string | undefined;
afterEach(() => {
  h?.db.close();
  h = undefined;
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

const live = new AbortController().signal;
const both = "[access_review]\naws = true\nokta = true\n";
const onlyOkta = "[access_review]\nokta = true\n";

/** A database where each source that is named was read once, just now. */
function stored(...read: readonly ("aws" | "okta")[]): OktaHarness {
  h = oktaHarness([]);
  if (read.includes("aws")) {
    const aws = accessStore(h.db, live);
    aws.begin("123456789012", Date.now());
    aws.saveInventory(
      "123456789012",
      { principals: [], policies: [], untrackedRegions: [] },
      0,
      Date.now(),
    );
  }
  if (read.includes("okta")) {
    const okta = oktaAccessStore(h.db, live);
    okta.begin("https://acme.okta.com");
    okta.saveApps([{ appId: "0oa1", label: "CRM", mode: "SAML_2_0" }], 0, Date.now());
    okta.startLog(Date.now());
  }
  return h;
}

async function ask(x: OktaHarness, toml: string, target?: string): Promise<string> {
  dir ??= mkdtempSync(join(tmpdir(), "nimbus-okta-access-"));
  writeFileSync(join(dir, "nimbus.toml"), toml, "utf8");
  const seen: { method: string; params: unknown }[] = [];
  await dispatchAgentsRpc("agents.accessReview", target === undefined ? {} : { target }, {
    db: x.db,
    configDir: dir,
    notify: (method, params) => seen.push({ method, params }),
    caller: { clientId: "c1", kind: "cli" },
  });
  for (let i = 0; i < 500 && seen.length === 0; i += 1) await Bun.sleep(10);
  expect(seen.map((s) => s.method)).toEqual(["accessReview.briefReady"]);
  return (seen[0]?.params as { brief: string } | undefined)?.brief ?? "";
}
async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return (e as Error).message;
  }
  return "answered";
}

describe("which part answers", () => {
  test("those that are turned on", async () => {
    const x = stored("aws", "okta");
    expect(await ask(x, both)).toContain("# Unused access · AWS account 123456789012 · Okta");
    const okta = await ask(x, onlyOkta);
    expect(okta).toContain("# Unused access · Okta\n");
    expect(okta).toContain("The read of Okta has not started: it needs a stored Okta credential");
    expect(okta).not.toContain("AWS");
    expect(await ask(x, "[access_review]\naws = true\n")).not.toContain("Okta");
  });

  test("the one that knows the target", async () => {
    const text = await ask(stored("aws", "okta"), both, "crm");
    expect(text).toContain("# Unused access · Okta · crm");
  });

  test("a target neither knows is refused, once both were read", async () => {
    expect(await refusal(ask(stored("aws", "okta"), both, "nobody"))).toContain(
      "no policy, user, role or group in AWS account 123456789012 and no judged application or person in Okta is called nobody",
    );
    expect(await refusal(ask(stored("okta"), onlyOkta, "nobody"))).toContain(
      "agents.accessReview: no judged application or person in Okta is called nobody",
    );
  });

  test("while one was not read yet, both answer", async () => {
    const text = await ask(stored("okta"), both, "nobody");
    expect(text).toContain("# Unused access · AWS account · Okta · nobody");
    expect(text).toContain("has not been read whole yet");
  });
});
