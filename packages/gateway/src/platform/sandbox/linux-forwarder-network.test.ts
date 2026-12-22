import { describe, expect, test } from "bun:test";
import { HELPER_IN_SANDBOX } from "./linux-forwarder.ts";
import {
  helperBuilt,
  IS_LINUX,
  newSandbox,
  ownerPolicy,
  policyOf,
  REQUIRED,
  reportOf,
  setupLinuxForwarder,
  TEST_TIMEOUT_MS,
} from "./testing/linux-forwarder-network.test-helpers.ts";

const ZERO_CAPS = "0000000000000000";

describe.skipIf(!IS_LINUX || (!helperBuilt() && !REQUIRED))(
  "the Linux network forwarder, end to end",
  () => {
    const scene = setupLinuxForwarder();
    const { declared } = scene;

    describe("a declared entry", () => {
      test(
        "is reached by fetch, node:http, raw net.connect and a WebSocket, with no proxy set",
        async () => {
          const box = newSandbox(scene.root, "reach");
          const { report } = await reportOf(
            ownerPolicy([declared()]),
            box,
            `
            const url = "http://127.0.0.1:${String(scene.port)}/";
            const viaFetch = await fetch(url).then((r) => r.text());
            const viaHttp = await new Promise((done, fail) => {
              require("node:http").get(url, (res) => {
                let body = "";
                res.on("data", (d) => { body += d; });
                res.on("end", () => done(body));
              }).on("error", fail);
            });
            const viaNet = await new Promise((done, fail) => {
              const s = net.connect({ host: "127.0.0.1", port: ${String(scene.port)} });
              let got = "";
              s.on("connect", () => s.write("GET / HTTP/1.0\\r\\nHost: x\\r\\n\\r\\n"));
              s.on("data", (d) => { got += d; });
              s.on("end", () => done(got));
              s.on("error", fail);
            });
            const viaWs = await new Promise((done, fail) => {
              const ws = new WebSocket("ws://127.0.0.1:${String(scene.port)}/");
              ws.onopen = () => ws.send("ping");
              ws.onmessage = (m) => done(String(m.data));
              ws.onerror = () => fail(new Error("ws error"));
            });
            const proxied = Object.keys(process.env).filter((k) => /proxy/i.test(k));
            report({ viaFetch, viaHttp, viaNet: viaNet.includes("from-the-host"), viaWs, proxied });
          `,
          );
          expect(report).toEqual({
            viaFetch: "from-the-host",
            viaHttp: "from-the-host",
            viaNet: true,
            viaWs: "ping",
            proxied: [],
          });
          expect(scene.wsMessages).toBeGreaterThan(0);
        },
        TEST_TIMEOUT_MS,
      );

      test(
        "written as localhost keeps working, and with a trailing dot",
        async () => {
          const box = newSandbox(scene.root, "localhost");
          const entry = `localhost:${String(scene.port)}`;
          const { report } = await reportOf(
            ownerPolicy([entry]),
            box,
            `report({
              hosts: fs.readFileSync("/etc/hosts", "utf8"),
              plain: await outcome("localhost", ${String(scene.port)}),
              dotted: await outcome("localhost.", ${String(scene.port)}),
              body: await fetch("http://localhost:${String(scene.port)}/").then((r) => r.text()),
            });`,
          );
          expect(report).toEqual({
            hosts: "127.0.0.2 localhost localhost.\n",
            plain: "connected",
            dotted: "connected",
            body: "from-the-host",
          });
        },
        TEST_TIMEOUT_MS,
      );

      test(
        "a trailing-dot name and an underscore name resolve through the same entry",
        async () => {
          const box = newSandbox(scene.root, "spelling");
          const { report } = await reportOf(
            policyOf(["jenkins.corp:8080", "my_jenkins:8081"]),
            box,
            `report({
              plain: await lookup("jenkins.corp"),
              dotted: await lookup("jenkins.corp."),
              upper: await lookup("JENKINS.corp"),
              underscore: await lookup("my_jenkins"),
              underscoreDotted: await lookup("my_jenkins."),
            });`,
          );
          expect(report).toEqual({
            plain: "127.0.0.2",
            dotted: "127.0.0.2",
            upper: "127.0.0.2",
            underscore: "127.0.0.3",
            underscoreDotted: "127.0.0.3",
          });
        },
        TEST_TIMEOUT_MS,
      );

      test(
        "an IP literal outside loopback listens on its own address, and the child holds no capability",
        async () => {
          const box = newSandbox(scene.root, "alias");
          // Nothing answers there, and that the run still ends shows a pending dial holds nothing.
          const { report } = await reportOf(
            ownerPolicy(["192.168.77.5:18080"]),
            box,
            `const caps = fs.readFileSync("/proc/self/status", "utf8");
             report({
               self: await outcome("192.168.77.5", 18080),
               neighbour: await outcome("192.168.77.6", 18080),
               otherPort: await outcome("192.168.77.5", 18081),
               capEff: caps.match(/^CapEff:\\s*(\\w+)/m)?.[1],
               capPrm: caps.match(/^CapPrm:\\s*(\\w+)/m)?.[1],
               capBnd: caps.match(/^CapBnd:\\s*(\\w+)/m)?.[1],
             });`,
          );
          expect(report["self"]).toBe("connected");
          expect(report["neighbour"]).not.toBe("connected");
          expect(report["otherPort"]).not.toBe("connected");
          expect(report["capEff"]).toBe(ZERO_CAPS);
          expect(report["capPrm"]).toBe(ZERO_CAPS);
          expect(report["capBnd"]).toBe(ZERO_CAPS);
        },
        TEST_TIMEOUT_MS,
      );
    });

    describe("nothing else", () => {
      test(
        "not another port on that address, an undeclared name, a public IP, or DNS to 8.8.8.8",
        async () => {
          const box = newSandbox(scene.root, "refuse");
          const hitsBefore = scene.silentHits;
          const { report, ran } = await reportOf(
            ownerPolicy([declared()]),
            box,
            `
            const dgram = require("node:dgram");
            const udp = await new Promise((done) => {
              const s = dgram.createSocket("udp4");
              const t = setTimeout(() => { s.close(); done("no answer"); }, 1500);
              s.on("error", (e) => { clearTimeout(t); s.close(); done(e.code ?? "error"); });
              s.on("message", () => { clearTimeout(t); s.close(); done("ANSWERED"); });
              // A root NS query, so a resolver that was really reached would answer it.
              s.send(Buffer.from("000101000001000000000000000002000100", "hex"), 53, "8.8.8.8");
            });
            report({
              otherPort: await outcome("127.0.0.1", ${String(scene.silentPort)}),
              undeclared: await lookup("undeclared-name.example"),
              publicIp: await outcome("1.1.1.1", 443),
              udp,
              resolvConf: fs.readFileSync("/etc/resolv.conf", "utf8"),
            });
          `,
          );
          expect(report["otherPort"]).toBe("ECONNREFUSED");
          expect(report["undeclared"]).toBe("ENOTFOUND");
          expect(report["publicIp"]).not.toBe("connected");
          expect(report["udp"]).not.toBe("ANSWERED");
          expect(report["resolvConf"]).toBe("nameserver 127.0.0.53\n");
          expect(scene.silentHits).toBe(hitsBefore);
          // A refused lookup names the host, which is how a broken connector gets diagnosed.
          expect(ran.stderr).toContain("net-forward: undeclared-name.example: undeclared name");
          // A direct connection uses no name, so the wrapper and its log never see it.
          expect(ran.stderr).not.toContain("1.1.1.1");
        },
        TEST_TIMEOUT_MS,
      );

      test(
        "a package-declared 127.0.0.1 is closed by the wrapper, and the log names it",
        async () => {
          const box = newSandbox(scene.root, "package");
          const entry = `127.0.0.1:${String(scene.silentPort)}`;
          const hitsBefore = scene.silentHits;
          const { report, ran } = await reportOf(
            policyOf([entry]),
            box,
            `const result = await new Promise((done) => {
               const s = net.connect({ host: "127.0.0.1", port: ${String(scene.silentPort)} });
               let opened = false;
               s.on("connect", () => { opened = true; s.write("x"); });
               s.on("data", () => done("DATA"));
               s.on("close", () => done(opened ? "closed" : "refused"));
               s.on("error", () => undefined);
             });
             report({ result });`,
          );
          expect(report["result"]).toBe("closed");
          await Bun.sleep(100);
          expect(scene.silentHits).toBe(hitsBefore);
          expect(ran.stderr).toContain(`net-forward: ${entry}: refused address`);
        },
        TEST_TIMEOUT_MS,
      );

      test(
        "a child with only a name declared cannot reach the host's loopback or a public address",
        async () => {
          const box = newSandbox(scene.root, "no-route");
          const hitsBefore = scene.silentHits;
          const { report } = await reportOf(
            policyOf(["a-declared-name.example:8443"]),
            box,
            `report({
              hostLoopback: await outcome("127.0.0.1", ${String(scene.silentPort)}),
              publicIp: await outcome("1.1.1.1", 443),
              route: fs.readFileSync("/proc/net/route", "utf8").trim().split("\\n").length,
            });`,
          );
          expect(report["hostLoopback"]).toBe("ECONNREFUSED");
          expect(report["publicIp"]).not.toBe("connected");
          // The header alone: this namespace has no route anywhere.
          expect(report["route"]).toBe(1);
          expect(scene.silentHits).toBe(hitsBefore);
        },
        TEST_TIMEOUT_MS,
      );

      test(
        "with no entry naming localhost, it means this namespace: a child can listen there, and the host's listener is not reached",
        async () => {
          const box = newSandbox(scene.root, "no-localhost");
          const hitsBefore = scene.silentHits;
          const { report } = await reportOf(
            ownerPolicy(["a-declared-name.example:8443"]),
            box,
            `const own = await new Promise((done, fail) => {
               const server = net.createServer((s) => s.end("own"));
               server.on("error", fail);
               server.listen(0, "localhost", () => {
                 const c = net.connect({ host: "localhost", port: server.address().port });
                 let got = "";
                 c.on("data", (d) => { got += d; });
                 c.on("end", () => done(got));
                 c.on("error", fail);
               });
             });
             report({
               hosts: fs.readFileSync("/etc/hosts", "utf8"),
               own,
               hostListener: await outcome("localhost", ${String(scene.silentPort)}),
             });`,
          );
          expect(report["hosts"]).toBe(
            "127.0.0.1 localhost localhost.\n127.0.0.2 a-declared-name.example a-declared-name.example.\n",
          );
          expect(report["own"]).toBe("own");
          // A real listener on the host's own loopback, at that port.
          expect(report["hostListener"]).toBe("ECONNREFUSED");
          expect(scene.silentHits).toBe(hitsBefore);
        },
        TEST_TIMEOUT_MS,
      );

      test(
        "the child cannot see the socket, its directory or the helper",
        async () => {
          const box = newSandbox(scene.root, "hidden");
          const { report } = await reportOf(
            ownerPolicy([declared()]),
            box,
            `report({
              // The mount point. The root column names where /etc/hosts came from, which reaches nothing.
              mounts: fs.readFileSync("/proc/self/mountinfo", "utf8").split("\\n").some((l) => (l.split(" ")[4] ?? "").startsWith(${JSON.stringify(box.socketParent)})),
              parent: fs.existsSync(${JSON.stringify(box.socketParent)}),
              helper: fs.existsSync(${JSON.stringify(HELPER_IN_SANDBOX)}),
              uid: process.getuid(),
              processes: fs.readdirSync("/proc").filter((d) => /^\\d+$/.test(d)).length,
            });`,
          );
          expect(report["mounts"]).toBe(false);
          expect(report["parent"]).toBe(false);
          expect(report["helper"]).toBe(false);
          expect(report["uid"]).toBe(process.getuid?.() ?? -1);
          // bwrap's pid 1 and the child: neither the launcher nor the forwarder is in this namespace.
          expect(report["processes"]).toBeLessThanOrEqual(2);
        },
        TEST_TIMEOUT_MS,
      );
    });
  },
);
