import { beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  bunProbe,
  bwrapUsable,
  HELPER,
  helperBuilt,
  IS_LINUX,
  IS_ROOT,
  LISTEN_443,
  outerBwrap,
  REQUIRED,
  RESOLVER_IP,
  ready,
  run,
  setupHelperUnderBwrap,
  TEST_TIMEOUT_MS,
} from "./testing/linux-helper-launcher.test-helpers.ts";

describe.skipIf(!IS_LINUX || (!ready && !REQUIRED))("nimbus-sandbox-helper under bwrap", () => {
  const scene = setupHelperUnderBwrap();
  const { helperArgs } = scene;

  beforeAll(() => {
    expect(helperBuilt()).toBe(true);
    expect(bwrapUsable()).toBe(true);
  });

  describe("an IP literal's address", () => {
    const ALIAS = "10.1.2.3";
    const PROBE_ALIAS = `
const net = require("node:net");
const attempt = (host) => new Promise((resolve) => {
  const s = net.connect({ host, port: 8443 });
  const t = setTimeout(() => { s.destroy(); resolve("timeout"); }, 5000);
  s.on("connect", () => { clearTimeout(t); s.destroy(); resolve("connected"); });
  s.on("error", (e) => { clearTimeout(t); resolve(e.code); });
});
const bindable = (host) => new Promise((resolve) => {
  const server = net.createServer();
  server.on("error", (e) => resolve(e.code));
  server.listen(0, host, () => { server.close(); resolve("bound"); });
});
console.log(JSON.stringify({
  alias: await attempt(${JSON.stringify(ALIAS)}),
  neighbour: await attempt("10.1.2.4"),
  neighbourBind: await bindable("10.1.2.4"),
}));
process.exit(0);
`;

    test(
      "--alias makes exactly that address listenable, and its neighbours stay unreachable",
      async () => {
        const r = await run([
          ...outerBwrap({ extraCaps: ["CAP_NET_ADMIN"] }),
          HELPER,
          "--socket",
          scene.socketPath,
          "--alias",
          ALIAS,
          "--listen",
          `${ALIAS}:8443:3`,
          "--dns",
          RESOLVER_IP,
          "--",
          ...bunProbe(PROBE_ALIAS),
        ]);
        expect(r.stderr).toBe("");
        // With the classful /8 the kernel treats the whole of 10.0.0.0/8 as local, so the bind works.
        const outcome = JSON.parse(r.stdout) as {
          alias: string;
          neighbour: string;
          neighbourBind: string;
        };
        expect(outcome.alias).toBe("connected");
        expect(["ECONNREFUSED", "ENETUNREACH"]).toContain(outcome.neighbour);
        expect(outcome.neighbourBind).toBe("EADDRNOTAVAIL");
      },
      TEST_TIMEOUT_MS,
    );

    test.skipIf(IS_ROOT)(
      "an alias that cannot be applied exits 5 and names the address",
      async () => {
        const r = await run([
          ...outerBwrap(),
          HELPER,
          "--socket",
          scene.socketPath,
          "--alias",
          ALIAS,
          "--listen",
          `${ALIAS}:8443:3`,
          "--dns",
          RESOLVER_IP,
          "--",
          "/bin/true",
        ]);
        expect(r.exitCode).toBe(5);
        expect(r.stderr).toContain(ALIAS);
      },
      TEST_TIMEOUT_MS,
    );
  });

  describe("startup failures", () => {
    test.skipIf(IS_ROOT)(
      "a forwarder that cannot lock itself down refuses the start: exit 6, and the child never runs",
      async () => {
        // With no CAP_SETPCAP in the namespace it cannot clear its bounding set.
        const noSetpcap = outerBwrap().filter(
          (arg, i, all) => arg !== "CAP_SETPCAP" && all[i + 1] !== "CAP_SETPCAP",
        );
        const child = join(scene.dir, "child-ran");
        const r = await run([
          ...noSetpcap,
          "--bind",
          scene.dir,
          scene.dir,
          ...helperArgs(
            bunProbe(`require("node:fs").writeFileSync(${JSON.stringify(child)}, "x");`),
          ),
        ]);
        expect(r.exitCode).toBe(6);
        expect(r.stderr).toContain("lock itself down");
        expect(existsSync(child)).toBe(false);
      },
      TEST_TIMEOUT_MS,
    );

    test(
      "control: the same probe writes its file when the forwarder can lock itself down",
      async () => {
        const child = join(scene.dir, "child-ran");
        const r = await run([
          ...outerBwrap(),
          "--bind",
          scene.dir,
          scene.dir,
          ...helperArgs(
            bunProbe(`require("node:fs").writeFileSync(${JSON.stringify(child)}, "x");`),
          ),
        ]);
        expect(r.exitCode).toBe(0);
        expect(existsSync(child)).toBe(true);
      },
      TEST_TIMEOUT_MS,
    );

    test(
      "a listener already bound exits 3 and names the address",
      async () => {
        const r = await run([
          ...outerBwrap(),
          ...helperArgs(["/bin/true"], [LISTEN_443, "127.0.0.2:443:8"]),
        ]);
        expect(r.exitCode).toBe(3);
        expect(r.stderr).toContain("127.0.0.2:443");
      },
      TEST_TIMEOUT_MS,
    );

    test(
      "a --dns address that cannot be bound exits 3 and names it",
      async () => {
        const r = await run([
          ...outerBwrap(),
          HELPER,
          "--socket",
          scene.socketPath,
          "--listen",
          LISTEN_443,
          "--dns",
          "10.9.9.9",
          "--",
          "/bin/true",
        ]);
        expect(r.exitCode).toBe(3);
        expect(r.stderr).toContain("10.9.9.9:53");
      },
      TEST_TIMEOUT_MS,
    );

    test(
      "an exec failure exits 127",
      async () => {
        const r = await run([...outerBwrap(), ...helperArgs(["/nonexistent/child"])]);
        expect(r.exitCode).toBe(127);
        expect(r.stderr).toContain("/nonexistent/child");
      },
      TEST_TIMEOUT_MS,
    );
  });
});
