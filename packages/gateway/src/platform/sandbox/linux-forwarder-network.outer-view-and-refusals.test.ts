import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { buildBwrapArgv } from "./linux.ts";
import { buildForwarderArgv, HELPER_IN_SANDBOX, resolvConfTarget } from "./linux-forwarder.ts";
import { planForwardEntries } from "./net-forward-host.ts";
import type { SandboxPolicy } from "./sandbox-policy.ts";
import {
  expectExit,
  FIRST_PARTY_WILDCARD,
  HELPER,
  helperBuilt,
  IS_LINUX,
  newSandbox,
  ownerPolicy,
  policyOf,
  type Ran,
  REQUIRED,
  RUN_TIMEOUT_MS,
  realExecPath,
  runChild,
  type Sandbox,
  SINK_NAME,
  setupLinuxForwarder,
  TEST_TIMEOUT_MS,
  unixSink,
  wrapped,
} from "./testing/linux-forwarder-network.test-helpers.ts";

describe.skipIf(!IS_LINUX || (!helperBuilt() && !REQUIRED))(
  "the Linux network forwarder, end to end",
  () => {
    const scene = setupLinuxForwarder();
    const { declared } = scene;

    describe("the outer view", () => {
      /** The tail a compromised forwarder would be: a program run in the forwarder's exact view. */
      function outerViewArgv(
        policy: SandboxPolicy,
        box: Sandbox,
        socketDir: string,
        program: readonly string[],
      ): string[] {
        const target = resolvConfTarget();
        const hostsFile = join(socketDir, "hosts");
        const resolvFile = join(socketDir, "resolv.conf");
        writeFileSync(hostsFile, "");
        writeFileSync(resolvFile, "");
        const argv = buildForwarderArgv(policy, {
          cwd: box.cwd,
          helperPath: HELPER,
          socketDir,
          hostsFile,
          resolvFile,
          resolvConfTarget: target,
          entries: planForwardEntries(policy),
          innerArgv: [
            "/usr/bin/bwrap",
            ...buildBwrapArgv(policy, { mode: "per-host", cwd: box.cwd }),
          ],
        });
        return [
          ...argv.slice(0, argv.indexOf(HELPER_IN_SANDBOX, argv.indexOf("--chdir"))),
          ...program,
        ];
      }

      const CONNECT_ALL = `
        const net = require("node:net");
        const attempt = (path) => new Promise((done) => {
          const s = net.connect(path);
          s.on("connect", () => { s.destroy(); done("connected"); });
          s.on("error", (e) => done(e.code ?? "error"));
        });
        const out = {};
        for (const path of process.argv.slice(2)) out[path] = await attempt(path);
        console.log(JSON.stringify(out));
        process.exit(0);
      `;

      test(
        "a unix socket outside the policy gets nothing, and the view's own socket proves the probe works",
        async () => {
          const box = newSandbox(scene.root, "outer");
          const socketDir = mkdtempSync(join(scene.root, "s-"));
          const own = await unixSink(join(socketDir, SINK_NAME));
          const inTmp = mkdtempSync(join(scene.root, "outside-"));
          const tmpSink = await unixSink(join(inTmp, SINK_NAME));
          const inHome = mkdtempSync(join(homedir(), ".nimbus-forwarder-test-"));
          const homeSink = await unixSink(join(inHome, SINK_NAME));
          try {
            const script = join(box.cwd, "connect.js");
            writeFileSync(script, CONNECT_ALL);
            const policy = ownerPolicy([declared()]);
            const argv = outerViewArgv(policy, box, socketDir, [
              realExecPath,
              "--no-env-file",
              script,
              join(socketDir, SINK_NAME),
              join(inTmp, SINK_NAME),
              join(inHome, SINK_NAME),
              "/run/dbus/system_bus_socket",
            ]);
            // windows-console-ok: this suite runs only on Linux, where the flag is ignored.
            const proc = Bun.spawn(["/usr/bin/bwrap", ...argv], {
              env: { PATH: "/usr/bin:/bin" },
              stdin: "ignore",
              stdout: "pipe",
              stderr: "pipe",
              timeout: RUN_TIMEOUT_MS,
            });
            const [stdout, stderr, code] = await Promise.all([
              new Response(proc.stdout).text(),
              new Response(proc.stderr).text(),
              proc.exited,
            ]);
            if (code !== 0) throw new Error(`exit ${String(code)}: ${stderr}`);
            const out = JSON.parse(stdout.trim()) as Record<string, string>;
            expect(out[join(socketDir, SINK_NAME)]).toBe("connected");
            expect(own.hits()).toBe(1);
            expect(out[join(inTmp, SINK_NAME)]).not.toBe("connected");
            expect(out[join(inHome, SINK_NAME)]).not.toBe("connected");
            expect(out["/run/dbus/system_bus_socket"]).not.toBe("connected");
            expect(tmpSink.hits()).toBe(0);
            expect(homeSink.hits()).toBe(0);
          } finally {
            own.server.close();
            tmpSink.server.close();
            homeSink.server.close();
            rmSync(inHome, { recursive: true, force: true });
          }
        },
        TEST_TIMEOUT_MS,
      );
    });

    describe("the spawn refuses", () => {
      async function wrapperRefusal(policy: SandboxPolicy, label: string): Promise<Ran> {
        const box = newSandbox(scene.root, label);
        const ran = await runChild(policy, box, "process.exit(0);");
        expect(readdirSync(box.socketParent)).toEqual([]);
        return ran;
      }

      test(
        "a 253rd host",
        async () => {
          const network = Array.from({ length: 253 }, (_v, i) => `h${String(i)}.example.com`);
          const ran = await wrapperRefusal(policyOf(network), "too-many");
          expectExit(ran, 2);
          expect(ran.stderr).toContain("at most 252");
        },
        TEST_TIMEOUT_MS,
      );

      test(
        "wildcards without a first-party policy",
        async () => {
          const ran = await wrapperRefusal(
            policyOf([], { firstPartyWildcardHosts: [FIRST_PARTY_WILDCARD] }),
            "not-first-party",
          );
          expectExit(ran, 2);
          expect(ran.stderr).toContain("first-party");
        },
        TEST_TIMEOUT_MS,
      );

      test(
        "a policy path that would show the forwarder the runtime directory",
        async () => {
          const ran = await wrapperRefusal(
            policyOf(["a.example.com"], {
              permissions: {
                network: ["a.example.com"],
                filesystem: { read: ["/run"], write: [] },
              },
            }),
            "wide",
          );
          expectExit(ran, 2);
          expect(ran.stderr).toContain("runtime directory");
        },
        TEST_TIMEOUT_MS,
      );

      test(
        "a helper that is there and fails its check, and never falls back to the host network",
        async () => {
          const box = newSandbox(scene.root, "bad-helper");
          const broken = join(mkdtempSync(join(scene.root, "broken-")), "helper");
          writeFileSync(broken, "#!/usr/bin/sh\nexit 1\n");
          chmodSync(broken, 0o755);
          const spawned = wrapped(policyOf(["a.example.com"]), box, "process.exit(0);");
          spawned.env["NIMBUS_SANDBOX_HELPER_PATH"] = broken;
          // windows-console-ok: this suite runs only on Linux, where the flag is ignored.
          const proc = Bun.spawn(spawned.argv, {
            env: spawned.env,
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
            timeout: RUN_TIMEOUT_MS,
          });
          const [stderr, exitCode] = await Promise.all([
            new Response(proc.stderr).text(),
            proc.exited,
          ]);
          expect(exitCode).toBe(2);
          expect(stderr).toContain("refusing to spawn");
          expect(stderr).toContain("--check failed");
        },
        TEST_TIMEOUT_MS,
      );

      test(
        "a start bwrap cannot make: the child's exit carries it, and the directory still goes",
        async () => {
          const ran = await wrapperRefusal(
            policyOf(["a.example.com"], {
              permissions: {
                network: ["a.example.com"],
                filesystem: { read: [join(scene.root, "does-not-exist")], write: [] },
              },
            }),
            "bad-bind",
          );
          expect(ran.exitCode).not.toBe(0);
          expect(ran.stderr).toContain("does-not-exist");
        },
        TEST_TIMEOUT_MS,
      );
    });
  },
);
