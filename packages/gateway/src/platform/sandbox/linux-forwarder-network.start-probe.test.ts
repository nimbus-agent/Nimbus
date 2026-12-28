import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  HELPER,
  helperBuilt,
  IS_LINUX,
  LINUX_MODULE,
  parseLast,
  REQUIRED,
  RUN_TIMEOUT_MS,
  setupLinuxForwarder,
  TEST_TIMEOUT_MS,
} from "./testing/linux-forwarder-network.test-helpers.ts";

describe.skipIf(!IS_LINUX || (!helperBuilt() && !REQUIRED))(
  "the Linux network forwarder, end to end",
  () => {
    const scene = setupLinuxForwarder();

    describe("the start probe", () => {
      type ProbeAnswer = {
        active: boolean;
        reason: string | null;
        canConfine: string | null;
        badName: string | null;
      };

      async function probeWith(helperPath: string, extraEnv = {}): Promise<ProbeAnswer> {
        const script = join(mkdtempSync(join(scene.root, "probe-")), "probe.ts");
        writeFileSync(
          script,
          `import { createLinuxSandboxRunner } from ${JSON.stringify(LINUX_MODULE)};
           const runner = createLinuxSandboxRunner();
           await runner.probeForwarderStart();
           console.log(JSON.stringify({
             active: runner.isFullyActive(),
             reason: runner.degradedReason(),
             canConfine: runner.canConfine({
               id: "p",
               permissions: { network: ["a.example.com"], filesystem: { read: [], write: [] } },
             }),
             badName: runner.canConfine({
               id: "p",
               permissions: { network: ["bad name.example.com"], filesystem: { read: [], write: [] } },
             }),
           }));
           process.exit(0);`,
        );
        // windows-console-ok: this suite runs only on Linux, where the flag is ignored.
        const proc = Bun.spawn([process.execPath, "--no-env-file", script], {
          env: {
            PATH: "/usr/bin:/bin",
            HOME: homedir(),
            NIMBUS_SANDBOX_HELPER_PATH: helperPath,
            ...extraEnv,
          },
          stdout: "pipe",
          stderr: "pipe",
          timeout: RUN_TIMEOUT_MS,
        });
        const [stdout, stderr] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        const line = stdout.trim().split("\n").at(-1);
        if (line === undefined || line === "") throw new Error(`no answer: ${stderr}`);
        return JSON.parse(line) as ProbeAnswer;
      }

      function stubHelper(body: string): string {
        const path = join(mkdtempSync(join(scene.root, "stub-")), "helper");
        writeFileSync(
          path,
          `#!/usr/bin/sh\nif [ "$1" = "--check" ]; then echo OK; exit 0; fi\n${body}\n`,
        );
        chmodSync(path, 0o755);
        return path;
      }

      test(
        "a real start with a real connection answers yes",
        async () => {
          const answer = await probeWith(HELPER);
          expect(answer).toMatchObject({ active: true, reason: null, canConfine: null });
          // What the spawn would refuse, it refuses here too.
          expect(answer.badName).toContain("/etc/hosts");
        },
        TEST_TIMEOUT_MS,
      );

      test(
        "a start reporting exit 6 is reported and refused (a stub, so this proves the reporting; the launcher's own exit 6 is in linux-helper-launcher.test.ts)",
        async () => {
          const answer = await probeWith(stubHelper("exit 6"));
          expect(answer.active).toBe(false);
          expect(answer.reason).toContain("exit 6");
          expect(answer.canConfine).toContain("exit 6");
        },
        TEST_TIMEOUT_MS,
      );

      test(
        "a start reporting exit 8 is reported and refused (a stub, so this proves the reporting)",
        async () => {
          const answer = await probeWith(stubHelper("exit 8"));
          expect(answer.active).toBe(false);
          expect(answer.canConfine).toContain("exit 8");
        },
        TEST_TIMEOUT_MS,
      );

      test(
        "a helper that is present and hangs is bounded and refuses, rather than falling back",
        async () => {
          // Waits on its own: the probe's timeout is the only thing that can end this.
          const answer = await probeWith(stubHelper("while :; do /usr/bin/sleep 1; done"));
          expect(answer.active).toBe(false);
          expect(answer.canConfine).toContain("did not finish");
        },
        TEST_TIMEOUT_MS,
      );

      test(
        "a helper that hangs on --check is bounded, and is refused as present",
        async () => {
          const hanging = join(mkdtempSync(join(scene.root, "stub-")), "helper");
          writeFileSync(hanging, "#!/usr/bin/sh\nexec /usr/bin/sleep 60\n");
          chmodSync(hanging, 0o755);
          const startedAt = Date.now();
          const answer = await probeWith(hanging);
          expect(Date.now() - startedAt).toBeLessThan(30_000);
          expect(answer.active).toBe(false);
          expect(answer.canConfine).toContain("--check failed");
        },
        TEST_TIMEOUT_MS,
      );

      test(
        "a start that timed out is not kept: it is asked again in the background, one at a time",
        async () => {
          const dir = mkdtempSync(join(scene.root, "retry-"));
          const hang = join(dir, "hang");
          const count = join(dir, "count");
          writeFileSync(hang, "");
          const stub = join(dir, "helper");
          // Every start appends a line, so the count is the number of starts.
          writeFileSync(
            stub,
            `#!/usr/bin/sh\nif [ "$1" = "--check" ]; then echo OK; exit 0; fi\nexit 0\n`,
          );
          chmodSync(stub, 0o755);
          const bwrap = join(dir, "bwrap");
          writeFileSync(
            bwrap,
            // Only the forwarder's start is counted and hangs. The runner's own bwrap checks pass.
            `#!/bin/sh\ncase "$*" in *--socket*) ;; *) exit 0 ;; esac\necho x >> ${count}\nif [ -e ${hang} ]; then exec /usr/bin/sleep 60; fi\nexit 0\n`,
          );
          chmodSync(bwrap, 0o755);
          const script = join(dir, "retry.ts");
          writeFileSync(
            script,
            `import { readFileSync, rmSync } from "node:fs";
             import { createLinuxSandboxRunner } from ${JSON.stringify(LINUX_MODULE)};
             const policy = { id: "p", permissions: { network: ["a.example.com"], filesystem: { read: [], write: [] } } };
             const runner = createLinuxSandboxRunner({ startProbeTimeoutMs: 300 });
             await runner.probeForwarderStart();
             const first = runner.canConfine(policy);
             // Many asks while a retry hangs must start only that one.
             for (let i = 0; i < 20; i += 1) {
               runner.isFullyActive();
               await Bun.sleep(10);
             }
             const starts = () => readFileSync(${JSON.stringify(count)}, "utf8").trim().split("\\n").length;
             while (starts() < 2) {
               runner.isFullyActive();
               await Bun.sleep(20);
             }
             rmSync(${JSON.stringify(hang)});
             await Bun.sleep(1000);
             const second = runner.canConfine(policy);
             await Bun.sleep(1000);
             const third = runner.canConfine(policy);
             console.log(JSON.stringify({ first, second, third }));
             process.exit(0);`,
          );
          // windows-console-ok: this suite runs only on Linux, where the flag is ignored.
          const proc = Bun.spawn([process.execPath, "--no-env-file", script], {
            env: {
              PATH: "/usr/bin:/bin",
              HOME: homedir(),
              NIMBUS_SANDBOX_HELPER_PATH: stub,
              NIMBUS_BWRAP_PATH: bwrap,
            },
            stdout: "pipe",
            stderr: "pipe",
            timeout: RUN_TIMEOUT_MS,
          });
          const stdout = await new Response(proc.stdout).text();
          await proc.exited;
          const out = parseLast(stdout.trim());
          expect(String(out["first"])).toContain("did not finish");
          expect(out["third"]).toBeNull();
          // Far fewer starts than the 20 asks, since each hangs for its whole 300 ms bound.
          expect(readFileSync(count, "utf8").trim().split("\n").length).toBeLessThanOrEqual(6);
        },
        TEST_TIMEOUT_MS,
      );

      test(
        "a runner leaves no seccomp directory behind when its process exits",
        async () => {
          const tmp = mkdtempSync(join(scene.root, "seccomp-"));
          const script = join(tmp, "make.ts");
          writeFileSync(
            script,
            `import { createLinuxSandboxRunner } from ${JSON.stringify(LINUX_MODULE)};
             createLinuxSandboxRunner();
             createLinuxSandboxRunner();
             process.exit(0);`,
          );
          // windows-console-ok: this suite runs only on Linux, where the flag is ignored.
          const proc = Bun.spawn([process.execPath, "--no-env-file", script], {
            env: { PATH: "/usr/bin:/bin", HOME: homedir(), TMPDIR: tmp },
            stdout: "ignore",
            stderr: "ignore",
            timeout: RUN_TIMEOUT_MS,
          });
          await proc.exited;
          expect(readdirSync(tmp).filter((name) => name.startsWith("nimbus-sandbox-"))).toEqual([]);
        },
        TEST_TIMEOUT_MS,
      );

      test(
        "a missing helper keeps the documented refusal, and no start is attempted",
        async () => {
          const answer = await probeWith(join(scene.root, "no-such-helper"));
          expect(answer.active).toBe(false);
          expect(answer.reason).toContain("not found");
          expect(answer.canConfine).toContain("not found");
        },
        TEST_TIMEOUT_MS,
      );
    });

    describe("a helper override that names nothing", () => {
      test(
        "refuses a network child in canConfine and spawn, never falling back to the host network",
        async () => {
          const script = join(mkdtempSync(join(scene.root, "typo-")), "typo.ts");
          writeFileSync(
            script,
            `import { createLinuxSandboxRunner } from ${JSON.stringify(LINUX_MODULE)};
             const runner = createLinuxSandboxRunner();
             const net = { id: "p", permissions: { network: ["a.example.com"], filesystem: { read: [], write: [] } } };
             const none = { id: "q", permissions: { network: [], filesystem: { read: [], write: [] } } };
             let spawned = "no throw";
             try {
               const c = runner.spawn("/usr/bin/true", [], { policy: net, cwd: "/tmp", stdio: "ignore" });
               c.kill();
             } catch (e) { spawned = String(e instanceof Error ? e.message : e); }
             console.log(JSON.stringify({
               canConfine: runner.canConfine(net),
               noNet: runner.canConfine(none),
               refused: runner.networkRefused(),
               spawned,
             }));
             process.exit(0);`,
          );
          // windows-console-ok: this suite runs only on Linux, where the flag is ignored.
          const proc = Bun.spawn([process.execPath, "--no-env-file", script], {
            env: {
              PATH: "/usr/bin:/bin",
              HOME: homedir(),
              NIMBUS_SANDBOX_HELPER_PATH: join(scene.root, "no-such-helper"),
            },
            stdout: "pipe",
            stderr: "pipe",
            timeout: RUN_TIMEOUT_MS,
          });
          const [stdout, stderr] = await Promise.all([
            new Response(proc.stdout).text(),
            new Response(proc.stderr).text(),
            proc.exited,
          ]);
          const line = stdout.trim().split("\n").at(-1);
          if (line === undefined || line === "") throw new Error(`no answer: ${stderr}`);
          const out = JSON.parse(line) as Record<string, unknown>;
          expect(String(out["canConfine"])).toContain("no-such-helper");
          expect(String(out["spawned"])).toContain("refusing to spawn");
          expect(String(out["spawned"])).toContain("no-such-helper");
          expect(out["refused"]).toBe(true);
          expect(out["noNet"]).toBeNull();
        },
        TEST_TIMEOUT_MS,
      );
    });
  },
);
