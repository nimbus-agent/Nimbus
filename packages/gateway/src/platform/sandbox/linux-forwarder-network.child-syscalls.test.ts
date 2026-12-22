import { describe, expect, test } from "bun:test";
import {
  expectExit,
  helperBuilt,
  IS_LINUX,
  newSandbox,
  ownerPolicy,
  parseLast,
  policyOf,
  REQUIRED,
  runChild,
  SECCOMP_KILLED_EXIT,
  setupLinuxForwarder,
  TEST_TIMEOUT_MS,
} from "./testing/linux-forwarder-network.test-helpers.ts";

describe.skipIf(!IS_LINUX || (!helperBuilt() && !REQUIRED))(
  "the Linux network forwarder, end to end",
  () => {
    const scene = setupLinuxForwarder();
    const { declared } = scene;

    describe("what the child's filter lets an ordinary program do", () => {
      const SYS_PRCTL = 157;
      const PR_GET_DUMPABLE = 3;
      const PR_SET_DUMPABLE = 4;
      /**
       * Comes first in every row. `sys` makes a raw syscall from the child, for the calls no JavaScript
       * API makes on its own.
       *
       * A killed or aborted child must not dump core. On Ubuntu `core_pattern` pipes to apport, and each
       * dump took about 24 s on the runner. `ulimit -c 0` does not stop that: the kernel starts a pipe
       * handler whatever RLIMIT_CORE says, and passes the limit on for the handler to read. A process
       * that is not dumpable never gets as far as the handler. exec resets the flag, so the child must
       * set it itself, here in its own body, and not in a shell in front of it.
       */
      const NOT_DUMPABLE = `const { dlopen } = require("bun:ffi");
        const libc = dlopen("libc.so.6", { syscall: { args: ["i64", "i64", "i64", "i64"], returns: "i64" } }).symbols;
        const sys = (nr, a = 0, b = 0, c = 0) => Number(libc.syscall(nr, a, b, c));
        if (sys(${String(SYS_PRCTL)}, ${String(PR_SET_DUMPABLE)}, 0) !== 0) throw new Error("prctl(PR_SET_DUMPABLE) failed");`;
      const inChild = (body: string): string => `${NOT_DUMPABLE} ${body}`;
      const SYS_GETTID = 186;

      const ALLOWED: readonly [string, string, unknown][] = [
        [
          "child.kill(), which is kill",
          `const c = require("node:child_process").spawn("/usr/bin/sleep", ["30"]);
           await new Promise((r) => c.once("spawn", r));
           c.kill();
           report({ v: await new Promise((r) => c.once("exit", (_code, signal) => r(signal))) });`,
          "SIGTERM",
        ],
        ["process.kill(pid, 0)", `report({ v: process.kill(process.pid, 0) });`, true],
        ["tkill", `report({ v: sys(200, sys(${String(SYS_GETTID)}), 0) });`, 0],
        [
          "fsync",
          `const fd = fs.openSync("f", "w"); fs.fsyncSync(fd); fs.closeSync(fd); report({ v: "ok" });`,
          "ok",
        ],
        [
          "fdatasync",
          `const fd = fs.openSync("f", "w"); fs.fdatasyncSync(fd); fs.closeSync(fd); report({ v: "ok" });`,
          "ok",
        ],
        ["umask", `process.umask(0o077); report({ v: process.umask() });`, 0o077],
        [
          "setsid, through detached: true",
          `const c = require("node:child_process").spawn("/usr/bin/sh", ["-c", "exit 3"], { detached: true });
           report({ v: await new Promise((r) => c.once("exit", r)) });`,
          3,
        ],
        ["setpgid", `report({ v: sys(109, 0, 0) });`, 0],
        ["faccessat2, which survives its bad pointer", `report({ v: sys(439, -100, 0, 0) });`, -1],
        ["fadvise64, which survives its bad descriptor", `report({ v: sys(221, -1, 0, 0) });`, -1],
        ["getpgid", `report({ v: sys(121, 0) > 0 });`, true],
        ["getsid", `report({ v: sys(124, 0) > 0 });`, true],
        ["getgroups", `report({ v: sys(115, 0, 0) >= 0 });`, true],
        ["getresuid, which survives its bad pointers", `report({ v: sys(118, 0, 0, 0) });`, -1],
        ["getresgid, which survives its bad pointers", `report({ v: sys(120, 0, 0, 0) });`, -1],
        ["sched_getscheduler", `report({ v: sys(145, 0) >= 0 });`, true],
        // Added with the ENOSYS default. Each is called with arguments that make a real kernel
        // answer something other than ENOSYS, so a pass means the filter let it through.
        ["flock, which survives its bad descriptor", `report({ v: sys(73, -1, 8) });`, -1],
        ["gettimeofday", `report({ v: sys(96, 0, 0) });`, 0],
        ["getpriority", `report({ v: sys(140, 0, 0) >= 0 });`, true],
        ["capget, which survives its null header", `report({ v: sys(125, 0, 0) });`, -1],
        ["sched_getparam, which survives its null pointer", `report({ v: sys(143, 0, 0) });`, -1],
        ["alarm, cancelling nothing", `report({ v: sys(37, 0) });`, 0],
        [
          "/bin/sh -c, as a shell-script CLI starts",
          `const c = require("node:child_process").spawnSync("/bin/sh", ["-c", "echo from-sh"], { encoding: "utf8" });
           report({ v: c.stdout.trim() });`,
          "from-sh",
        ],
        [
          "a node:child_process spawn, which falls back from clone3 to clone",
          `const c = require("node:child_process").spawnSync("/usr/bin/sh", ["-c", "echo from-spawn"], { encoding: "utf8" });
           report({ v: c.stdout.trim() });`,
          "from-spawn",
        ],
        [
          "a Bun.spawn",
          `const p = Bun.spawn(["/usr/bin/sh", "-c", "echo from-bun-spawn"], { stdout: "pipe" });
           report({ v: (await new Response(p.stdout).text()).trim() });`,
          "from-bun-spawn",
        ],
        [
          "a worker thread, which is a clone with thread flags",
          `const path = require("node:path").resolve("worker.js");
           fs.writeFileSync(path, "postMessage('from-worker');");
           const w = new Worker(path);
           report({ v: await new Promise((done, fail) => { w.onmessage = (m) => done(m.data); w.onerror = (e) => fail(new Error(String(e.message))); }) });
           w.terminate();`,
          "from-worker",
        ],
        [
          "clone3 answering ENOSYS rather than killing",
          `
           const { read } = require("bun:ffi");
           const e = dlopen("libc.so.6", { __errno_location: { args: [], returns: "ptr" } }).symbols;
           const first = sys(435, 0, 0);
           report({ v: [first, read.i32(e.__errno_location())] });`,
          [-1, 38],
        ],
        [
          "restart_syscall, which with nothing to resume answers EINTR and not ENOSYS",
          `const { read } = require("bun:ffi");
           const e = dlopen("libc.so.6", { __errno_location: { args: [], returns: "ptr" } }).symbols;
           const first = sys(219);
           report({ v: [first, read.i32(e.__errno_location())] });`,
          [-1, 4],
        ],
        [
          // Only the kernel makes this call for real, and a stop and a continue with no handler make it
          // do so on demand. `sleep` exits 1 if its nanosleep answers ENOSYS.
          "a sleep stopped and continued, whose sleep resumes through restart_syscall",
          `const c = require("node:child_process").spawnSync("/usr/bin/sh", ["-c", "/usr/bin/sleep 2 & p=$!; /usr/bin/sleep 0.5; kill -STOP $p; /usr/bin/sleep 0.2; kill -CONT $p; wait $p; echo $?"], { encoding: "utf8" });
           report({ v: c.stdout.trim() });`,
          "0",
        ],
        [
          "the prelude every row starts with, which turns off core dumps",
          `report({ v: sys(${String(SYS_PRCTL)}, ${String(PR_GET_DUMPABLE)}) });`,
          0,
        ],
        [
          "a shell's own pipeline and job control",
          `const c = require("node:child_process").spawnSync("/bin/sh", ["-c", "set -m; (exit 4) & wait $!; echo $?"], { encoding: "utf8" });
           report({ v: c.stdout.trim() });`,
          "4",
        ],
      ];

      test.each(ALLOWED)(
        "%s",
        async (name, body, expected) => {
          const box = newSandbox(
            scene.root,
            `allow-${name.replaceAll(/[^a-z]/g, "").slice(0, 12)}`,
          );
          const ran = await runChild(ownerPolicy([declared()]), box, inChild(body));
          expectExit(ran, 0);
          expect(parseLast(ran.stdout)["v"]).toEqual(expected);
        },
        TEST_TIMEOUT_MS,
      );

      test(
        "/bin/sh works in the no-network mode too",
        async () => {
          const box = newSandbox(scene.root, "allow-nonet");
          const ran = await runChild(
            policyOf([]),
            box,
            inChild(`const c = require("node:child_process").spawnSync("/bin/sh", ["-c", "echo from-sh"], { encoding: "utf8" });
             report({ v: c.stdout.trim() });`),
          );
          expectExit(ran, 0);
          expect(parseLast(ran.stdout)["v"]).toBe("from-sh");
        },
        TEST_TIMEOUT_MS,
      );

      test.each<[string, number]>([
        ["pidfd_getfd", 438],
        ["pidfd_send_signal", 424],
        ["setns", 308],
        ["unshare", 272],
      ])(
        "%s stays killed",
        async (_name, nr) => {
          const box = newSandbox(scene.root, "killed");
          const ran = await runChild(
            ownerPolicy([declared()]),
            box,
            inChild(`report({ survived: true, v: sys(${String(nr)}) });`),
          );
          expectExit(ran, SECCOMP_KILLED_EXIT);
          expect(ran.stdout).not.toContain("survived");
        },
        TEST_TIMEOUT_MS,
      );

      test.each<[string, number]>([
        ["CLONE_NEWUSER", 0x10000000],
        ["CLONE_NEWNET", 0x40000000],
        ["CLONE_NEWNS", 0x00020000],
        ["CLONE_NEWPID", 0x20000000],
        ["CLONE_NEWIPC", 0x08000000],
        ["CLONE_NEWUTS", 0x04000000],
        ["CLONE_NEWCGROUP", 0x02000000],
        ["CLONE_NEWTIME", 0x00000080],
      ])(
        "clone(%s) is killed, as unshare is",
        async (_name, flag) => {
          const box = newSandbox(scene.root, "clone-ns");
          const ran = await runChild(
            ownerPolicy([declared()]),
            box,
            inChild(`report({ survived: true, v: sys(56, ${String(flag)}) });`),
          );
          expectExit(ran, SECCOMP_KILLED_EXIT);
          expect(ran.stdout).not.toContain("survived");
        },
        TEST_TIMEOUT_MS,
      );

      test(
        "an unlisted call answers ENOSYS and the child keeps running",
        async () => {
          const box = newSandbox(scene.root, "enosys");
          const ran = await runChild(
            ownerPolicy([declared()]),
            box,
            inChild(`
             const { read } = require("bun:ffi");
             const e = dlopen("libc.so.6", { __errno_location: { args: [], returns: "ptr" } }).symbols;
             const first = sys(319, 0, 0); // memfd_create with a null name
             const errno = read.i32(e.__errno_location());
             report({ first, errno });
             report({ after: "still running", pid: process.pid > 0 });`),
          );
          expectExit(ran, 0);
          expect(parseLast(ran.stdout)["after"]).toBe("still running");
          const first = ran.stdout.split("\n").find((l) => l.includes("errno"));
          expect(JSON.parse(first ?? "{}")).toEqual({ first: -1, errno: 38 });
        },
        TEST_TIMEOUT_MS,
      );

      test(
        "ptrace stays refused, with EPERM rather than a kill",
        async () => {
          const box = newSandbox(scene.root, "ptrace");
          const ran = await runChild(
            ownerPolicy([declared()]),
            box,
            inChild(`report({ v: sys(101, 0, process.ppid) });`),
          );
          expectExit(ran, 0);
          expect(parseLast(ran.stdout)["v"]).toBe(-1);
        },
        TEST_TIMEOUT_MS,
      );
    });
  },
);
