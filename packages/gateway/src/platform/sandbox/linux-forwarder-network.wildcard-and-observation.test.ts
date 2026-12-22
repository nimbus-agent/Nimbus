import { describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  SANDBOX_OBSERVATION_FILE_ENV,
  SANDBOX_OBSERVATION_LABEL_ENV,
  type SandboxPolicy,
} from "./sandbox-policy.ts";
import {
  expectExit,
  FIRST_PARTY_WILDCARD,
  HOST_REACH_TIMEOUT_MS,
  helperBuilt,
  IS_LINUX,
  newSandbox,
  ownerPolicy,
  parseLast,
  policyOf,
  REAL_NETWORK,
  REAL_NETWORK_URL,
  REQUIRED,
  RUN_TIMEOUT_MS,
  reportOf,
  setupLinuxForwarder,
  TEST_TIMEOUT_MS,
  wrapped,
} from "./testing/linux-forwarder-network.test-helpers.ts";

describe.skipIf(!IS_LINUX || (!helperBuilt() && !REQUIRED))(
  "the Linux network forwarder, end to end",
  () => {
    const scene = setupLinuxForwarder();
    const { declared } = scene;

    describe("first-party wildcard hosts", () => {
      const wildcardPolicy = (network: readonly string[]): SandboxPolicy =>
        policyOf(network, {
          firstPartyPolicy: true,
          firstPartyWildcardHosts: [FIRST_PARTY_WILDCARD],
        });

      test(
        "with no exact entry, a matching name gets a slot and others are refused by name",
        async () => {
          const box = newSandbox(scene.root, "wildcard");
          const { report, ran } = await reportOf(
            wildcardPolicy([]),
            box,
            `const a = await lookup("us-central1-run.googleapis.com");
             report({
               a,
               again: await lookup("us-central1-run.googleapis.com"),
               other: await lookup("europe-west1-run.googleapis.com"),
               evil: await lookup("evil.googleapis.com"),
               twoLabels: await lookup("a.b-run.googleapis.com"),
               hosts: fs.readFileSync("/etc/hosts", "utf8"),
             });`,
          );
          expect(report["a"]).toMatch(/^127\.0\.0\.\d+$/);
          expect(report["again"]).toBe(report["a"]);
          expect(report["other"]).toMatch(/^127\.0\.0\.\d+$/);
          expect(report["other"]).not.toBe(report["a"]);
          expect(report["evil"]).toBe("ENOTFOUND");
          expect(report["twoLabels"]).toBe("ENOTFOUND");
          expect(report["hosts"]).toBe("127.0.0.1 localhost localhost.\n");
          expect(ran.stderr).toContain("evil.googleapis.com");
          expect(ran.stderr).toContain("a.b-run.googleapis.com");
        },
        TEST_TIMEOUT_MS,
      );

      test(
        "252 exact entries leave no pool: a matching name fails, and the log says the pool is full",
        async () => {
          const box = newSandbox(scene.root, "no-pool");
          const network = Array.from({ length: 252 }, (_v, i) => `h${String(i)}.example.com`);
          const { report, ran } = await reportOf(
            wildcardPolicy(network),
            box,
            `report({
               exact: await lookup("h251.example.com"),
               wild: await lookup("us-central1-run.googleapis.com"),
             });`,
          );
          expect(report["exact"]).toMatch(/^127\.0\.0\.\d+$/);
          expect(report["wild"]).not.toMatch(/^127\./);
          expect(ran.stderr).toContain("wildcard pool full");
        },
        TEST_TIMEOUT_MS,
      );

      test.skipIf(!REAL_NETWORK)(
        "real network: a matching name reaches its host over real TLS, and others fail to resolve",
        async () => {
          // The same URL from outside the sandbox first. Only that failing is an outage; a host that
          // answers while the sandboxed fetch below fails stays red.
          const hostReached = await fetch(REAL_NETWORK_URL, {
            signal: AbortSignal.timeout(HOST_REACH_TIMEOUT_MS),
          }).then(
            () => true,
            () => false,
          );
          if (!hostReached) {
            console.error(
              `SKIPPED, NOT PROVED: this machine cannot reach ${REAL_NETWORK_URL} even outside the sandbox`,
            );
            return;
          }
          const box = newSandbox(scene.root, "real");
          const { report, ran } = await reportOf(
            wildcardPolicy([]),
            box,
            `report({
               status: await fetch("${REAL_NETWORK_URL}").then((r) => r.status),
               evil: await fetch("https://evil.googleapis.com/").then((r) => r.status, (e) => e.code ?? "failed"),
               twoLabels: await fetch("https://a.b-run.googleapis.com/").then((r) => r.status, (e) => e.code ?? "failed"),
             });`,
          );
          expect(typeof report["status"]).toBe("number");
          expect(typeof report["evil"]).not.toBe("number");
          expect(typeof report["twoLabels"]).not.toBe("number");
          expect(ran.stderr).toContain("evil.googleapis.com");
          expect(ran.stderr).toContain("a.b-run.googleapis.com");
        },
        TEST_TIMEOUT_MS,
      );
    });

    describe("the observation channel", () => {
      test(
        "a child behind the forwarder is observed: what it reached and what it was refused",
        async () => {
          const box = newSandbox(scene.root, "observe");
          const obsDir = join(dirname(box.cwd), "obs");
          mkdirSync(obsDir, { mode: 0o700 });
          const label = { extensionId: "com.example.observed", version: "1.0.0" };
          const spawned = wrapped(
            ownerPolicy([declared()]),
            box,
            `report({
               body: await fetch("http://127.0.0.1:${String(scene.port)}/").then((r) => r.text()),
               refused: await lookup("undeclared.invalid"),
               sawChannel: Object.keys(process.env).filter((k) => k.includes("OBSERVATION")),
             });`,
          );
          // windows-console-ok: this suite runs only on Linux, where the flag is ignored.
          const proc = Bun.spawn(spawned.argv, {
            env: {
              ...spawned.env,
              [SANDBOX_OBSERVATION_FILE_ENV]: join(obsDir, "ext_observed.1.deadbeef"),
              [SANDBOX_OBSERVATION_LABEL_ENV]: JSON.stringify(label),
            },
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
            timeout: RUN_TIMEOUT_MS,
          });
          const [stdout, stderr, exitCode] = await Promise.all([
            new Response(proc.stdout).text(),
            new Response(proc.stderr).text(),
            proc.exited,
          ]);
          expectExit({ exitCode, stdout, stderr, elapsedMs: 0 }, 0);
          expect(parseLast(stdout.trim())).toEqual({
            body: "from-the-host",
            refused: "ENOTFOUND",
            sawChannel: [],
          });
          const files = readdirSync(obsDir)
            .filter((f) => f.endsWith(".json"))
            .sort((a, b) => (a < b ? -1 : 1));
          // File 0 is written at start, before the child runs; file 1 is the run's final window.
          expect(files).toEqual([
            "ext_observed.1.deadbeef.0.json",
            "ext_observed.1.deadbeef.1.json",
          ]);
          const file = JSON.parse(readFileSync(join(obsDir, files[1] ?? ""), "utf8")) as Record<
            string,
            unknown
          >;
          expect(file["networkObserved"]).toBe(true);
          expect(file["final"]).toBe(true);
          expect(file["label"]).toEqual(label);
          // One lookup is an A and an AAAA query, so a refusal's count is at least one.
          const entries = file["entries"] as { o: string; h: string; p: number; n: number }[];
          const keys = entries.map((e) => `${e.o} ${e.h}:${String(e.p)}`);
          expect(keys).toEqual([
            `used 127.0.0.1:${String(scene.port)}`,
            "refused undeclared.invalid:0",
          ]);
          expect(entries.every((e) => e.n >= 1)).toBe(true);
        },
        TEST_TIMEOUT_MS,
      );
    });
  },
);
