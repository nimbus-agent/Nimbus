import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalIndex } from "../../../index/local-index.ts";
import type { SpawnCaptureOptions, SpawnCaptureResult } from "../../../platform/spawn-capture.ts";
import { createMockVault } from "../../../vault/mock.ts";
import type { NimbusVault } from "../../../vault/nimbus-vault.ts";
import { type IacLease, IacLeaseRecord } from "./iac-jit-leases.ts";
import { IacVaultJit, type IacVaultJitDeps } from "./iac-jit-vault.ts";
import { IAC_RUNNER_REFUSALS } from "./iac-refusals.ts";

const ADDR = "https://vault.example.com:8200";
const PATH = "aws/creds/deploy";
const TOKEN = "hvs.token-sentinel";
const NOW = Date.parse("2026-12-22T12:00:00Z");
const CALL = { toolId: "iac_terraform_plan", budgetMs: 60_000 };
const OK: SpawnCaptureResult = { ok: true, stdout: "", stderr: "", code: 0 };
const FAILED: SpawnCaptureResult = { ok: false, stdout: "", stderr: "secret words", code: 2 };

let dir: string;
let file: string;
let db: Database;
let vault: NimbusVault;
let stopping: AbortController;
let ran: Array<{ argv: readonly string[]; env: Record<string, string>; rows: number }>;
let waits: number[];

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "nimbus-hcv-"));
  file = join(dir, "iac", "jit-leases.json");
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  vault = createMockVault();
  await vault.set("hashicorp_vault.token", TOKEN);
  stopping = new AbortController();
  ran = [];
  waits = [];
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const reply = (over: Record<string, unknown> = {}, data: Record<string, unknown> = {}) => ({
  ...OK,
  stdout: JSON.stringify({
    lease_id: `${PATH}/abc123`,
    lease_duration: 3600,
    data: { access_key: "AKIANEW", secret_key: "new-secret", session_token: null, ...data },
    ...over,
  }),
});
const rows = () =>
  db
    .query(
      "SELECT destination, method FROM egress_ledger WHERE source_type = 'credential' ORDER BY id",
    )
    .all() as Array<{ destination: string; method: string }>;
const audits = (type: string) =>
  (
    db.query("SELECT action_json FROM audit_log WHERE action_type = ?").all(type) as Array<{
      action_json: string;
    }>
  ).map((r) => JSON.parse(r.action_json) as Record<string, unknown>);
const recorded = (): IacLease[] =>
  existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as IacLease[]) : [];
const leave = (leases: ReadonlyArray<Partial<IacLease>>): void => {
  mkdirSync(join(dir, "iac"), { recursive: true });
  const full = leases.map((l) => ({ addr: ADDR, expiresAt: NOW + 1e6, ...l }));
  writeFileSync(file, JSON.stringify(full));
};

type Run = (argv: readonly string[]) => SpawnCaptureResult | Promise<SpawnCaptureResult>;
function make(run: Run = () => reply(), over: Partial<IacVaultJitDeps> = {}): IacVaultJit {
  return new IacVaultJit({
    source: { kind: "vault", path: PATH, addr: ADDR },
    vault,
    db,
    platform: "linux",
    leases: new IacLeaseRecord(file),
    resolveCli: () => "/opt/bin/vault",
    mayHaveOrphans: () => false,
    signal: stopping.signal,
    now: () => NOW,
    wait: async (ms) => void waits.push(ms),
    run: async (argv: readonly string[], o: SpawnCaptureOptions = {}) => {
      const seen = { argv, env: o.env ?? {}, rows: 0 };
      ran.push(seen); // before the query, which can throw
      seen.rows = rows().length;
      return await run(argv);
    },
    ...over,
  });
}
/** Answers a read with a credential and a revocation with `revoked`. */
const both =
  (revoked: SpawnCaptureResult = OK): Run =>
  (argv) =>
    argv[1] === "lease" ? revoked : reply();
const text = (e: unknown): string => (e as Error).message;

describe("asking HashiCorp Vault for a credential", () => {
  test("the command: ledgered first, no token in its arguments, redirects off", async () => {
    const jit = make(undefined, {
      source: { kind: "vault", path: PATH, addr: ADDR, namespace: "admin" },
    });
    const got = await jit.mint(CALL, "eu-west-1");
    const [cmd] = ran;
    expect(cmd?.argv).toEqual(["/opt/bin/vault", "read", "-format=json", PATH, "ttl=900s"]);
    expect(cmd?.rows).toBe(1);
    expect(cmd?.env).toMatchObject({
      VAULT_ADDR: ADDR,
      VAULT_TOKEN: TOKEN,
      VAULT_NAMESPACE: "admin",
      VAULT_MAX_RETRIES: "0",
      VAULT_DISABLE_REDIRECTS: "true",
    });
    expect(rows()).toEqual([{ destination: "vault.example.com:8200", method: "vault.aws_creds" }]);
    expect(got.env).toEqual({
      AWS_ACCESS_KEY_ID: "AKIANEW",
      AWS_SECRET_ACCESS_KEY: "new-secret",
      AWS_REGION: "eu-west-1",
      AWS_DEFAULT_REGION: "eu-west-1",
      AWS_CONFIG_FILE: "/dev/null",
      AWS_SHARED_CREDENTIALS_FILE: "/dev/null",
      AWS_EC2_METADATA_DISABLED: "true",
    });
    expect(waits).toEqual([10_000]);
    const [mint] = audits("credential.jit.mint");
    expect(mint).toMatchObject({ outcome: "minted", revocable: true, leaseId: `${PATH}/abc123` });
    expect(JSON.stringify(mint)).not.toMatch(/new-secret|token-sentinel/);
    expect(recorded()).toHaveLength(1);
    expect(readFileSync(file, "utf8")).not.toMatch(/new-secret|AKIANEW|token-sentinel/);
  });

  test("a session credential is used at once, not recorded and not revoked", async () => {
    const jit = make(() => reply({}, { session_token: "tok" }));
    const got = await jit.mint(CALL, "eu-west-1");
    expect(got.env["AWS_SESSION_TOKEN"]).toBe("tok");
    got.release();
    await jit.settle(1000);
    expect(waits).toEqual([]);
    expect(recorded()).toEqual([]);
    expect(ran).toHaveLength(1);
  });

  test("what can be seen without asking refuses without asking", async () => {
    const jit = make();
    expect(await jit.refusal("eu-west-1")).toBeUndefined();
    expect(await jit.refusal("")).toBe(IAC_RUNNER_REFUSALS.hcvNoRegion);
    expect(await make(undefined, { resolveCli: () => undefined }).refusal("x")).toBe(
      IAC_RUNNER_REFUSALS.hcvNoCli,
    );
    for (const bad of ["  ", "two words", "a\nb"]) {
      await vault.set("hashicorp_vault.token", bad);
      expect(await jit.mint(CALL, "eu-west-1").catch(text)).toBe(IAC_RUNNER_REFUSALS.hcvNoToken);
    }
    await vault.set("hashicorp_vault.token", TOKEN);
    mkdirSync(join(dir, "iac"), { recursive: true });
    writeFileSync(file, "{");
    expect(await jit.mint(CALL, "eu-west-1").catch(text)).toBe(IAC_RUNNER_REFUSALS.hcvRecord);
    expect(readFileSync(file, "utf8")).toBe("{");
    expect(ran).toEqual([]);
    expect(rows()).toEqual([]);
  });

  test("a refusal and a silence have their own fixed text and leave nothing to revoke", async () => {
    expect(
      await make(() => FAILED)
        .mint(CALL, "x")
        .catch(text),
    ).toBe(IAC_RUNNER_REFUSALS.hcvRefused);
    expect(
      await make(() => ({ ...FAILED, code: null }))
        .mint(CALL, "x")
        .catch(text),
    ).toBe(IAC_RUNNER_REFUSALS.hcvNoAnswer);
    expect(JSON.stringify(audits("credential.jit.mint"))).not.toContain("secret words");
    expect(ran).toHaveLength(2);
  });

  test("a request that cannot be ledgered is not made", async () => {
    db.run("DROP TABLE egress_ledger");
    await expect(make().mint(CALL, "x")).rejects.toThrow();
    expect(ran).toEqual([]);
    expect(waits).toEqual([]);
    expect(recorded()).toEqual([]);
  });

  test("a stop that begins while the token is read asks for nothing", async () => {
    let reads = 0;
    const slow = {
      ...vault,
      get: async (key: string) => {
        reads += 1;
        if (reads === 2) stopping.abort();
        return await vault.get(key);
      },
    };
    const jit = make(undefined, { vault: slow });
    expect(await jit.mint(CALL, "x").catch(text)).toBe(IAC_RUNNER_REFUSALS.stopping);
    expect(reads).toBe(2);
    expect(ran).toEqual([]);
    expect(rows()).toEqual([]);
  });

  test("an older server's STS answer names its token security_token", async () => {
    const jit = make(() => reply({}, { security_token: "sts-token" }));
    const got = await jit.mint(CALL, "x");
    expect(got.env).toMatchObject({ AWS_SESSION_TOKEN: "sts-token" });
    got.release();
    await jit.settle(1000);
    expect(ran).toHaveLength(1);
    expect(recorded()).toEqual([]);
  });

  test("an unusable answer that names its lease is given back", async () => {
    const answers = [
      reply({ lease_duration: 60 }),
      reply({ lease_duration: "3600" }),
      reply({}, { secret_key: "a b" }),
      reply({}, { access_key: undefined }),
      reply({}, { session_token: "a\nb" }),
    ];
    for (const a of answers) {
      ran = [];
      const jit = make((argv) => (argv[1] === "lease" ? OK : a));
      expect(await jit.mint(CALL, "x").catch(text)).toBe(IAC_RUNNER_REFUSALS.hcvUnusable);
      await jit.settle(1000);
      expect(ran.at(-1)?.argv.slice(1)).toEqual(["lease", "revoke", "-sync", `${PATH}/abc123`]);
      expect(recorded()).toEqual([]);
    }
  });

  test("a lease with no usable duration is not forgotten when it cannot be revoked", async () => {
    const run: Run = (argv) => (argv[1] === "lease" ? FAILED : reply({ lease_duration: "x" }));
    const jit = make(run);
    expect(await jit.mint(CALL, "x").catch(text)).toBe(IAC_RUNNER_REFUSALS.hcvUnusable);
    await jit.settle(1000);
    const next = make(run, { now: () => NOW + 24 * 3_600_000 });
    next.sweep();
    await next.settle(1000);
    expect(recorded()).toHaveLength(1);
  });

  test("a lease id that is not one of this path is never put in a command", async () => {
    for (const lease_id of ["-force", "other/creds/x/1", `${PATH}/a b`, "", undefined, 7]) {
      ran = [];
      const jit = make(() => reply({ lease_id }));
      expect(await jit.mint(CALL, "x").catch(text)).toBe(IAC_RUNNER_REFUSALS.hcvUnusable);
      await jit.settle(1000);
      expect(ran).toHaveLength(1);
    }
  });

  test("a failure after the answer gives the credential back: no record, no audit row", async () => {
    mkdirSync(file, { recursive: true });
    const unreadable = make(both(), {
      leases: Object.assign(new IacLeaseRecord(file), { read: () => [] }),
    });
    expect(await unreadable.mint(CALL, "x").catch(text)).toBe(IAC_RUNNER_REFUSALS.hcvRecord);
    await unreadable.settle(1000);
    expect(ran.at(-1)?.argv[1]).toBe("lease");
    expect(readdirSync(join(dir, "iac"))).toEqual(["jit-leases.json"]);
    rmSync(file, { recursive: true });
    ran = [];
    db.run("ALTER TABLE audit_log RENAME TO gone");
    const jit = make(both());
    await expect(jit.mint(CALL, "x")).rejects.toThrow();
    await jit.settle(1000);
    expect(ran.at(-1)?.argv[1]).toBe("lease");
  });
});

describe("giving it back", () => {
  test("once, ledgered, and then forgotten", async () => {
    const jit = make(both());
    const got = await jit.mint(CALL, "x");
    got.release();
    got.release();
    await jit.settle(1000);
    expect(ran).toHaveLength(2);
    expect(ran[1]?.rows).toBe(2);
    expect(rows()[1]?.method).toBe("vault.lease_revoke");
    expect(audits("credential.jit.revoke")).toEqual([
      { source: "vault", leaseId: `${PATH}/abc123`, outcome: "revoked" },
    ]);
    expect(recorded()).toEqual([]);
  });

  test("two tries; what is not revoked stays recorded and the next sweep tries again", async () => {
    const jit = make(both(FAILED));
    (await jit.mint(CALL, "x")).release();
    await jit.settle(1000);
    expect(ran).toHaveLength(3);
    expect(waits).toEqual([10_000, 2_000]);
    expect(audits("credential.jit.revoke")[0]?.["outcome"]).toBe("failed");
    expect(recorded()).toHaveLength(1);
    expect(jit.unreturned()).toBe(1);
    const next = make(both());
    next.sweep();
    await next.settle(1000);
    expect(recorded()).toEqual([]);
  });

  test("a revocation that cannot be ledgered is not made, and the lease stays recorded", async () => {
    const jit = make(both());
    const got = await jit.mint(CALL, "x");
    db.run("DROP TABLE egress_ledger");
    got.release();
    await jit.settle(1000);
    expect(ran).toHaveLength(1);
    expect(recorded()).toHaveLength(1);
  });

  test("a stop during the request, or during the pause, hands out nothing and gives it back", async () => {
    const during = make((argv) => {
      stopping.abort();
      return argv[1] === "lease" ? OK : reply();
    });
    const asked = during.mint(CALL, "x").catch(text);
    await during.settle(1000);
    expect(recorded()).toEqual([]);
    expect(await asked).toBe(IAC_RUNNER_REFUSALS.stopping);
    expect(waits).toEqual([]);

    stopping = new AbortController();
    const paused = new IacVaultJit({
      source: { kind: "vault", path: PATH, addr: ADDR },
      vault,
      db,
      platform: "linux",
      leases: new IacLeaseRecord(file),
      resolveCli: () => "/opt/bin/vault",
      mayHaveOrphans: () => false,
      signal: stopping.signal,
      run: async (argv: readonly string[]) => {
        if (argv[1] !== "lease") setTimeout(() => stopping.abort(), 5);
        return both()(argv);
      },
    });
    const started = Date.now();
    expect(await paused.mint(CALL, "x").catch(text)).toBe(IAC_RUNNER_REFUSALS.stopping);
    await paused.settle(1000);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(recorded()).toEqual([]);
  });

  test("the wait for work under way has a limit", async () => {
    const jit = make((argv) => (argv[1] === "lease" ? new Promise(() => undefined) : reply()));
    (await jit.mint(CALL, "x")).release();
    await jit.settle(20);
    expect(recorded()).toHaveLength(1);
  });
});

describe("the leases an earlier gateway left", () => {
  const revokedIds = () => ran.filter((r) => r.argv[1] === "lease").map((r) => r.argv[4]);

  test("are revoked, except the expired, another server's and another namespace's", async () => {
    leave([
      { leaseId: `${PATH}/old` },
      { leaseId: `${PATH}/over`, expiresAt: NOW - 1 },
      { leaseId: `${PATH}/other`, addr: "https://elsewhere.example.com" },
      { leaseId: `${PATH}/ns`, namespace: "admin" },
    ]);
    const jit = make(both());
    jit.sweep();
    await jit.settle(1000);
    expect(revokedIds()).toEqual([`${PATH}/old`]);
    expect(recorded().map((l) => l.leaseId)).toEqual([`${PATH}/other`, `${PATH}/ns`]);
  });

  test("are left alone while a child of that gateway may be running, or without a token", async () => {
    leave([{ leaseId: `${PATH}/old` }]);
    const busy = make(both(), { mayHaveOrphans: () => true });
    busy.sweep();
    await busy.settle(1000);
    await vault.delete("hashicorp_vault.token");
    const poor = make(both());
    poor.sweep();
    await poor.settle(1000);
    expect(ran).toEqual([]);
    expect(rows()).toEqual([]);
    expect(recorded()).toHaveLength(1);
  });

  test("a second run's request does not revoke the first run's credential", async () => {
    let n = 0;
    const jit = make((argv) => {
      if (argv[1] === "lease") return OK;
      n += 1;
      return reply({ lease_id: `${PATH}/run${String(n)}` });
    });
    await jit.mint(CALL, "x");
    await jit.mint(CALL, "x");
    await jit.settle(1000);
    expect(revokedIds()).toEqual([]);
    expect(recorded()).toHaveLength(2);
    expect(jit.unreturned()).toBe(0);
  });

  test("a stop ends the sweep between two leases", async () => {
    leave([{ leaseId: `${PATH}/a` }, { leaseId: `${PATH}/b` }]);
    const jit = make(() => {
      stopping.abort();
      return OK;
    });
    jit.sweep();
    await jit.settle(1000);
    expect(revokedIds()).toEqual([`${PATH}/a`]);
    expect(recorded().map((l) => l.leaseId)).toEqual([`${PATH}/b`]);
  });
});

describe("a stop and a run too long", () => {
  test("a run longer than any session can last is not asked for", async () => {
    const long = { ...CALL, budgetMs: 13 * 3_600_000 };
    expect(await make().mint(long, "x").catch(text)).toBe(IAC_RUNNER_REFUSALS.jitTooLong);
    expect(ran).toEqual([]);
    expect(rows()).toEqual([]);
  });

  test("a stop after a failed revocation leaves no second try", async () => {
    const jit = make(both(FAILED));
    const got = await jit.mint(CALL, "x");
    stopping.abort();
    got.release();
    await jit.settle(1000);
    expect(ran.filter((r) => r.argv[1] === "lease")).toHaveLength(1);
    expect(recorded()).toHaveLength(1);
  });
});
