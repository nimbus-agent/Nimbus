import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HELPER_IN_SANDBOX } from "./linux-forwarder.ts";
import {
  expectExit,
  FILE_READY_LIMIT_MS,
  helperBuilt,
  IS_LINUX,
  LEFTOVER_LIMIT_MS,
  newSandbox,
  ownerPolicy,
  parseLast,
  policyOf,
  processesCarrying,
  REQUIRED,
  RUN_TIMEOUT_MS,
  reportOf,
  runChild,
  setupLinuxForwarder,
  TEST_TIMEOUT_MS,
  until,
  wrapped,
} from "./testing/linux-forwarder-network.test-helpers.ts";

describe.skipIf(!IS_LINUX || (!helperBuilt() && !REQUIRED))(
  "the Linux network forwarder, end to end",
  () => {
    const scene = setupLinuxForwarder();
    const { declared } = scene;

    describe("the child's life", () => {
      test(
        "its exit code reaches the wrapper's caller, and the directory is removed",
        async () => {
          const box = newSandbox(scene.root, "exit");
          const ran = await runChild(ownerPolicy([declared()]), box, "process.exit(7);");
          expectExit(ran, 7);
          expect(readdirSync(box.socketParent)).toEqual([]);
        },
        TEST_TIMEOUT_MS,
      );

      test(
        "its stdout closes when it exits, even with a connection open",
        async () => {
          const box = newSandbox(scene.root, "eof");
          const ran = await runChild(
            ownerPolicy([`127.0.0.1:${String(scene.silentPort)}`]),
            box,
            `await new Promise((done) => {
               const s = net.connect({ host: "127.0.0.1", port: ${String(scene.silentPort)} });
               s.on("connect", () => { s.write("x"); setTimeout(done, 300); });
             });
             report({ opened: true });
             process.exit(4);`,
          );
          expectExit(ran, 4);
          expect(ran.stdout).toContain('"opened":true');
          // Far under the run timeout, which is what a held pipe would run into.
          expect(ran.elapsedMs).toBeLessThan(RUN_TIMEOUT_MS - 10_000);
          expect(readdirSync(box.socketParent)).toEqual([]);
        },
        TEST_TIMEOUT_MS,
      );

      test(
        "it can spawn a subprocess and wait for it",
        async () => {
          const box = newSandbox(scene.root, "subprocess");
          const { report } = await reportOf(
            ownerPolicy([declared()]),
            box,
            `const { spawn } = require("node:child_process");
             const code = await new Promise((done, fail) => {
               const c = spawn("/usr/bin/env", ["true"]);
               c.on("error", fail);
               c.on("exit", done);
             });
             report({ code });`,
          );
          expect(report["code"]).toBe(0);
        },
        TEST_TIMEOUT_MS,
      );

      test(
        "a file it writes in its cwd belongs to the real uid on the host",
        async () => {
          const box = newSandbox(scene.root, "owner");
          await reportOf(
            ownerPolicy([declared()]),
            box,
            `fs.writeFileSync("written.txt", "x"); report({ ok: true });`,
          );
          expect(statSync(join(box.cwd, "written.txt")).uid).toBe(process.getuid?.() ?? -1);
        },
        TEST_TIMEOUT_MS,
      );

      test.each<[string, "SIGKILL" | "SIGTERM"]>([
        ["killed outright", "SIGKILL"],
        ["stopped by a signal it can handle", "SIGTERM"],
      ])(
        "a wrapper %s leaves no child or forwarder within 5 s",
        async (_name, signal) => {
          const box = newSandbox(scene.root, `kill-${signal}`);
          const token = `nimbus-forwarder-test-${signal}-${String(process.pid)}`;
          const marker = join(box.cwd, "ready");
          const spawned = wrapped(
            ownerPolicy([declared()]),
            box,
            `fs.writeFileSync("ready", "x"); await new Promise(() => setInterval(() => undefined, 1000));`,
            [token],
          );
          // windows-console-ok: this suite runs only on Linux, where the flag is ignored.
          const proc = Bun.spawn(spawned.argv, {
            env: spawned.env,
            stdin: "ignore",
            stdout: "ignore",
            stderr: "ignore",
            timeout: RUN_TIMEOUT_MS,
          });
          await until("the child to start", () => existsSync(marker), FILE_READY_LIMIT_MS);
          expect(processesCarrying(token).length).toBeGreaterThan(0);
          proc.kill(signal);
          await proc.exited;
          await until(
            "every sandbox process to be gone",
            () => processesCarrying(token).length === 0,
            LEFTOVER_LIMIT_MS,
          );
          // A signal it can handle also clears up. SIGKILL cannot, and leaves the small directory.
          if (signal === "SIGTERM") expect(readdirSync(box.socketParent)).toEqual([]);
        },
        TEST_TIMEOUT_MS,
      );

      test(
        "after the forwarder is killed, the next connection fails and nothing falls back",
        async () => {
          const box = newSandbox(scene.root, "dead-forwarder");
          const token = `nimbus-forwarder-test-dead-${String(process.pid)}`;
          const ready = join(box.cwd, "ready");
          const go = join(box.cwd, "go");
          const body = `
            const before = await outcome("127.0.0.1", ${String(scene.port)});
            const answered = await fetch("http://127.0.0.1:${String(scene.port)}/").then((r) => r.status);
            fs.writeFileSync("ready", "x");
            while (!fs.existsSync("go")) await new Promise((r) => setTimeout(r, 50));
            const after = await fetch("http://127.0.0.1:${String(scene.port)}/").then(
              (r) => "ANSWERED " + String(r.status),
              (e) => e.code ?? "failed",
            );
            report({
              before,
              answered,
              after,
              lookup: await Promise.race([
                lookup("undeclared-name.example"),
                new Promise((r) => setTimeout(() => r("no answer"), 3000)),
              ]),
              publicIp: await outcome("1.1.1.1", 443),
            });`;
          const spawned = wrapped(ownerPolicy([declared()]), box, body, [token]);
          // windows-console-ok: this suite runs only on Linux, where the flag is ignored.
          const proc = Bun.spawn(spawned.argv, {
            env: spawned.env,
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
            timeout: RUN_TIMEOUT_MS,
          });
          await until("the first connection", () => existsSync(ready), FILE_READY_LIMIT_MS);
          // From the host. Its argv is still the launcher's, and relay children share it.
          const forwarders = processesCarrying(token).filter(
            (p) => p.cmdline[0] === HELPER_IN_SANDBOX,
          );
          expect(forwarders.length).toBeGreaterThan(0);
          for (const { pid } of forwarders) process.kill(pid, "SIGKILL");
          writeFileSync(go, "x");
          const [stdout, exitCode] = await Promise.all([
            new Response(proc.stdout).text(),
            proc.exited,
          ]);
          expect(exitCode).toBe(0);
          const report = parseLast(stdout.trim());
          expect(report["before"]).toBe("connected");
          expect(report["answered"]).toBe(200);
          expect(String(report["after"])).not.toContain("ANSWERED");
          expect(report["lookup"]).not.toBe("127.0.0.1");
          expect(report["publicIp"]).not.toBe("connected");
        },
        TEST_TIMEOUT_MS,
      );

      test(
        "the wrapper does not wait for a dial pending on a blackholed address",
        async () => {
          const box = newSandbox(scene.root, "pending-dial");
          // 192.0.2.0/24 is refused for everyone; an RFC 1918 literal the owner declared is dialed.
          const ran = await runChild(
            ownerPolicy(["10.255.255.1:18443"]),
            box,
            `await new Promise((done) => {
               const s = net.connect({ host: "10.255.255.1", port: 18443 });
               s.on("connect", () => setTimeout(done, 200));
             });
             process.exit(5);`,
          );
          expectExit(ran, 5);
          expect(ran.elapsedMs).toBeLessThan(RUN_TIMEOUT_MS - 10_000);
        },
        TEST_TIMEOUT_MS,
      );
    });

    describe("the way a real child starts", () => {
      test(
        "through wrapServerSpec, the child has no route, and neither wrapper-only variable",
        async () => {
          const box = newSandbox(scene.root, "wrapped");
          const { report } = await reportOf(
            policyOf(["a-declared-name.example:8443"]),
            box,
            `report({
              routeLines: fs.readFileSync("/proc/net/route", "utf8").trim().split("\\n").length,
              helper: process.env.NIMBUS_SANDBOX_HELPER_PATH ?? null,
              runtime: process.env.XDG_RUNTIME_DIR ?? null,
              policy: process.env.NIMBUS_SANDBOX_POLICY_JSON ?? null,
            });`,
          );
          expect(report).toEqual({ routeLines: 1, helper: null, runtime: null, policy: null });
        },
        TEST_TIMEOUT_MS,
      );
    });
  },
);
