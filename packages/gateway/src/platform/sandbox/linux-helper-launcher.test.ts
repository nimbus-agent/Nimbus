import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BWRAP,
  bunProbe,
  bwrapUsable,
  FIND_FORWARDER,
  HELPER,
  HELPER_DIR,
  helperBuilt,
  IS_LINUX,
  IS_ROOT,
  LISTEN_443,
  outerBwrap,
  type Ran,
  REQUIRED,
  RESOLVER_IP,
  ready,
  run,
  setupHelperUnderBwrap,
  TEST_TIMEOUT_MS,
} from "./testing/linux-helper-launcher.test-helpers.ts";

const ZERO_CAPS = "0000000000000000";

function exitWith(code: number, payload: string): string {
  return `console.log(JSON.stringify(${payload})); process.exit(${String(code)});`;
}

describe.skipIf(!IS_LINUX || (!helperBuilt() && !REQUIRED))(
  "nimbus-sandbox-helper arguments",
  () => {
    beforeAll(() => {
      expect(helperBuilt()).toBe(true);
    });

    /** Everything here fails in parsing, before any namespace, so it runs with no `bwrap`. */
    function exitOf(args: readonly string[]): number | null {
      // windows-console-ok: this suite runs only on Linux, where the flag is ignored.
      return spawnSync(HELPER, [...args], { encoding: "utf8" }).status;
    }

    const good = ["--socket", "/tmp/s", "--listen", LISTEN_443, "--dns", RESOLVER_IP];

    test("--check prints OK and exits 0", () => {
      // windows-console-ok: this suite runs only on Linux, where the flag is ignored.
      const r = spawnSync(HELPER, ["--check"], { encoding: "utf8" });
      expect(r.status).toBe(0);
      expect(r.stdout).toBe("OK\n");
    });

    describe("--connect-probe", () => {
      /** Replies to each connection's first byte with `reply`. Returns the port. */
      async function answering(reply: string): Promise<{ port: number; close(): void }> {
        const server = createServer((socket) => {
          socket.once("data", () => socket.end(reply));
          socket.on("error", () => undefined);
        });
        await new Promise<void>((done) => {
          server.listen(0, "127.0.0.1", () => done());
        });
        const address = server.address();
        const port = typeof address === "object" && address !== null ? address.port : 0;
        return { port, close: () => server.close() };
      }

      test.each<[string]>([
        ["nope"],
        ["127.0.0.1"],
        ["127.0.0.1:"],
        ["127.0.0.1:0"],
        ["127.0.0.1:65536"],
        ["::1:443"],
      ])("refuses the target %s with exit 2", (target) => {
        expect(exitOf(["--connect-probe", target])).toBe(2);
      });

      test("exits 0 only when the answer comes back", async () => {
        const good = await answering("K");
        const wrong = await answering("X");
        const silent = await answering("");
        try {
          const probe = (port: number): Promise<Ran> =>
            run([HELPER, "--connect-probe", `127.0.0.1:${String(port)}`]);
          expect((await probe(good.port)).exitCode).toBe(0);
          expect((await probe(wrong.port)).exitCode).toBe(8);
          expect((await probe(silent.port)).exitCode).toBe(8);
        } finally {
          good.close();
          wrong.close();
          silent.close();
        }
      });

      test("nothing listening is exit 8", async () => {
        const closed = await answering("K");
        closed.close();
        const r = await run([HELPER, "--connect-probe", `127.0.0.1:${String(closed.port)}`]);
        expect(r.exitCode).toBe(8);
      });
    });

    test.each<[string, readonly string[]]>([
      ["no arguments", []],
      ["an unknown mode", ["--check-caps"]],
      ["--check with anything after it", ["--check", "x"]],
      ["the old --allow mode", ["--allow", "example.com", "--", "/bin/true"]],
      ["no child argv", good],
      ["an empty child argv", [...good, "--"]],
      ["no --socket", ["--listen", LISTEN_443, "--dns", RESOLVER_IP, "--", "/bin/true"]],
      ["no --listen", ["--socket", "/tmp/s", "--dns", RESOLVER_IP, "--", "/bin/true"]],
      ["no --dns", ["--socket", "/tmp/s", "--listen", LISTEN_443, "--", "/bin/true"]],
      ["a flag with no value", ["--socket"]],
      ["a repeated --socket", ["--socket", "/tmp/t", ...good, "--", "/bin/true"]],
      ["a repeated --dns", ["--dns", RESOLVER_IP, ...good, "--", "/bin/true"]],
      [
        "a socket path too long for sockaddr_un",
        ["--socket", "/".repeat(108), "--listen", LISTEN_443],
      ],
      [
        "an empty socket path",
        ["--socket", "", "--listen", LISTEN_443, "--dns", RESOLVER_IP, "--", "x"],
      ],
      [
        "a --dns that is not IPv4",
        ["--socket", "/tmp/s", "--listen", LISTEN_443, "--dns", "::1", "--", "x"],
      ],
      ["an --alias that is not IPv4", ["--alias", "nope", ...good, "--", "/bin/true"]],
    ])("refuses %s with exit 2", (_name, args) => {
      expect(exitOf(args)).toBe(2);
    });

    test.each<[string]>([
      ["127.0.0.2:0:1"],
      ["127.0.0.2:65536:1"],
      ["127.0.0.2:443:65536"],
      ["127.0.0.2:443:-1"],
      ["127.0.0.2:443:"],
      ["127.0.0.2::1"],
      ["127.0.0.2:44x:1"],
      ["127.0.0.2:443"],
      ["not-an-ip:443:1"],
      ["127.0.0.2:99999999999999999999:1"],
      ["127.0.0.2:443:99999999999999999999"],
    ])("refuses the listen entry %s with exit 2", (entry) => {
      expect(
        exitOf(["--socket", "/tmp/s", "--listen", entry, "--dns", RESOLVER_IP, "--", "/bin/true"]),
      ).toBe(2);
    });

    /**
     * That many arguments are over the default ARG_MAX, a quarter of the stack limit, so a shell
     * raises the limit and `xargs` builds the command line. It reports the helper's own exit code.
     */
    function exitWithListenEntries(count: number): string {
      const script = [
        "ulimit -s 65536 || exit 99",
        `{ yes -- '--listen\n1.1.1.1:1:1' | head -n ${String(count * 2)}; printf -- '--\\n/bin/true\\n'; }` +
          ` | xargs -s 6000000 sh -c '"$0" "$@"; echo "rc=$?"' "$HELPER" --socket /tmp/s --dns ${RESOLVER_IP}`,
      ].join("\n");
      // windows-console-ok: this suite runs only on Linux, where the flag is ignored.
      const r = spawnSync("/bin/sh", ["-c", script], {
        encoding: "utf8",
        env: { ...process.env, HELPER },
      });
      return r.stdout.trim();
    }

    test("refuses 65536 listen entries with exit 2, and takes 65535 on to the bind", () => {
      expect(exitWithListenEntries(65536)).toBe("rc=2");
      // 1.1.1.1 is not an address here, so a parse that passed fails at the first bind.
      expect(exitWithListenEntries(65535)).toBe("rc=3");
    });
  },
);

function compilerAvailable(): boolean {
  if (!IS_LINUX || process.arch !== "x64") return false;
  // windows-console-ok: this suite runs only on Linux, where the flag is ignored.
  return spawnSync("cc", ["--version"], { encoding: "utf8" }).status === 0;
}

/** The real `install_seccomp`, syscall by syscall. It needs a compiler, but no helper or `bwrap`. */
describe.skipIf(!IS_LINUX || (!compilerAvailable() && !REQUIRED))(
  "the forwarder's seccomp filter",
  () => {
    let dir = "";
    let lines: string[] = [];
    let exitCode: number | null = null;
    let harnessFailure: string | null = null;

    beforeAll(() => {
      expect(compilerAvailable()).toBe(true);
      dir = mkdtempSync(join(tmpdir(), "nh-seccomp-"));
      const binary = join(dir, "seccomp-harness");
      // windows-console-ok: this suite runs only on Linux, where the flag is ignored.
      const build = spawnSync(
        "cc",
        [
          "-O1",
          "-std=c99",
          "-D_GNU_SOURCE",
          "-Wall",
          "-Wextra",
          "-Werror",
          "-Wno-unused-function",
          "-static",
          "-o",
          binary,
          join(HELPER_DIR, "seccomp-harness.c"),
        ],
        { encoding: "utf8" },
      );
      expect(build.stderr).toBe("");
      expect(build.status).toBe(0);
      // windows-console-ok: this suite runs only on Linux, where the flag is ignored.
      const r = spawnSync(binary, [], { encoding: "utf8", timeout: TEST_TIMEOUT_MS - 5000 });
      lines = r.stdout.trim().split("\n");
      exitCode = r.status;
      // A null status alone says nothing: name the timeout or the signal.
      harnessFailure = r.error?.message ?? r.signal ?? null;
    }, TEST_TIMEOUT_MS);

    afterAll(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    test("every case behaves as the harness expects", () => {
      expect(lines.filter((line) => !line.startsWith("ok "))).toEqual([]);
      expect(harnessFailure).toBeNull();
      expect(exitCode).toBe(0);
    });

    test.each<[string]>([
      ["socket AF_UNIX"],
      ["socket 0x100000001"],
      ["socket AF_INET"],
      ["socket AF_NETLINK"],
      ["socket 0x100000002"],
      ["clone plain"],
      ["clone CLONE_NEWUSER"],
      ["clone CLONE_NEWNET"],
      ["clone CLONE_NEWNS"],
      ["clone CLONE_NEWPID"],
      ["clone CLONE_NEWIPC"],
      ["clone CLONE_NEWUTS"],
      ["clone CLONE_NEWCGROUP"],
      ["clone CLONE_NEWTIME"],
      ["clone3"],
      ["plain fork"],
      ["open"],
      ["openat"],
      ["execve"],
      ["ptrace"],
      ["mount"],
      ["unshare"],
      ["setns"],
      ["chroot"],
      ["ioctl"],
      ["setsockopt"],
      ["i386 socket"],
      ["i386 mkdir"],
      ["sweep"],
    ])("covers %s", (name) => {
      expect(lines).toContain(`ok ${name}`);
    });
  },
);

describe.skipIf(!IS_LINUX || (!ready && !REQUIRED))("nimbus-sandbox-helper under bwrap", () => {
  const scene = setupHelperUnderBwrap();
  const { helperArgs } = scene;

  beforeAll(() => {
    expect(helperBuilt()).toBe(true);
    expect(bwrapUsable()).toBe(true);
  });

  describe("the forwarder's confinement", () => {
    test(
      "no capability in any set, and a seccomp filter of its own",
      async () => {
        const script = `${FIND_FORWARDER}
const pid = await forwarder();
const status = statusOf(pid);
console.log(JSON.stringify({
  ...Object.fromEntries(["CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"].map((n) => [n, field(status, n)])),
  filtersAdded: filtersAbove(pid),
}));
`;
        const r = await run([...outerBwrap(), ...helperArgs(bunProbe(script))]);
        expect(r.stderr).toBe("");
        expect(JSON.parse(r.stdout)).toEqual({
          CapInh: ZERO_CAPS,
          CapPrm: ZERO_CAPS,
          CapEff: ZERO_CAPS,
          CapBnd: ZERO_CAPS,
          CapAmb: ZERO_CAPS,
          filtersAdded: 1,
        });
      },
      TEST_TIMEOUT_MS,
    );

    test(
      "control: the launcher's own capabilities reach its exec, since the inner bwrap needs them",
      async () => {
        const script = `${FIND_FORWARDER}
console.log(JSON.stringify({ capEff: field(statusOf("self"), "CapEff") }));
`;
        const r = await run([...outerBwrap(), ...helperArgs(bunProbe(script))]);
        const { capEff } = JSON.parse(r.stdout) as { capEff: string };
        expect(capEff).not.toBe(ZERO_CAPS);
      },
      TEST_TIMEOUT_MS,
    );

    test(
      "stdio is /dev/null and an inherited fd 3 is closed, in the forwarder only",
      async () => {
        const script = `${FIND_FORWARDER}
const pid = await forwarder();
const links = {};
for (const fd of ["0", "1", "2", "3"]) {
  try { links[fd] = fs.readlinkSync("/proc/" + pid + "/fd/" + fd); } catch (e) { links[fd] = e.code; }
}
console.log(JSON.stringify({ links, mine: fs.readlinkSync("/proc/self/fd/3") }));
`;
        // `sh` runs inside the namespace, so nothing between it and the launcher can touch fd 3.
        const r = await run([
          ...outerBwrap(),
          "/bin/sh",
          "-c",
          'exec 3</dev/null; exec "$0" "$@"',
          ...helperArgs(bunProbe(script)),
        ]);
        expect(r.stderr).toBe("");
        expect(JSON.parse(r.stdout)).toEqual({
          links: { "0": "/dev/null", "1": "/dev/null", "2": "/dev/null", "3": "ENOENT" },
          mine: "/dev/null",
        });
      },
      TEST_TIMEOUT_MS,
    );
  });

  test.skipIf(IS_ROOT)(
    "the real layout: an inner bwrap starts under the launcher, its child has no capability",
    async () => {
      scene.target.behaviour = (conn, event) => {
        if (event === "end") conn.socket.end("world");
      };
      const uid = String(process.getuid?.() ?? 0);
      const gid = String(process.getgid?.() ?? 0);
      const inner = [
        BWRAP,
        "--unshare-user",
        "--unshare-pid",
        "--uid",
        uid,
        "--gid",
        gid,
        "--ro-bind",
        "/",
        "/",
        "--dev",
        "/dev",
        "--proc",
        "/proc",
        "--die-with-parent",
      ];
      const script = `
const net = require("node:net");
const fs = require("node:fs");
const capEff = fs.readFileSync("/proc/self/status", "utf8").match(/^CapEff:\\s*(\\S+)$/m)[1];
const s = net.connect({ host: "127.0.0.2", port: 443, allowHalfOpen: true });
let got = "";
s.on("data", (d) => { got += d; });
s.on("end", () => { ${exitWith(7, "{ got, capEff, uid: process.getuid() }")} });
s.on("connect", () => s.end("hello"));
s.on("error", (e) => { ${exitWith(1, "{ error: e.code }")} });
`;
      const r = await run([...outerBwrap(), ...helperArgs([...inner, ...bunProbe(script)])]);
      expect(r.stderr).toBe("");
      expect(JSON.parse(r.stdout)).toEqual({ got: "world", capEff: ZERO_CAPS, uid: Number(uid) });
      expect(r.exitCode).toBe(7);
    },
    TEST_TIMEOUT_MS,
  );
});
