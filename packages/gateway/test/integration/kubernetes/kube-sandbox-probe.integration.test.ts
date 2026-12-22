import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import type { SandboxRunner } from "../../../src/platform/sandbox/sandbox-runner.ts";
import {
  IS_WIN,
  KUBECTL,
  KUBECTL_REAL,
  PROBE_HOST,
  READY,
  RUNNER,
  SKIP_NOTE,
  setupKubeSandboxProbeIntegrationTests,
  WIN_HELPER,
} from "./kube-sandbox-probe.integration.test-helpers.ts";

const IS_LINUX = process.platform === "linux";
if (IS_WIN && process.env["NIMBUS_SANDBOX_HELPER_PATH"] === undefined && existsSync(WIN_HELPER)) {
  process.env["NIMBUS_SANDBOX_HELPER_PATH"] = WIN_HELPER;
}
console.log(`[probe] kubectl: ${String(KUBECTL)} -> ${String(KUBECTL_REAL)}`);

const fixture = setupKubeSandboxProbeIntegrationTests();
const { scratch, runConfined, server, kubeRead } = fixture;

describe.skipIf(!READY)(
  `kubectl in the gateway sandbox, against a stub API server${SKIP_NOTE}`,
  () => {
    it("1. kubectl version --client starts", async () => {
      const r = await runConfined("version", ["version", "--client"], {
        read: kubeRead(),
        write: [scratch],
        network: [],
      });
      expect({ exit: r.exit, stderr: r.stderr.slice(0, 300) }).toEqual({ exit: 0, stderr: "" });
      expect(r.stdout).toContain("Client Version");
    }, 120_000);

    it.skipIf(!IS_LINUX)(
      "1b. Linux: kubectl starts no child, so it also runs without the iac flag",
      async () => {
        const r = await runConfined("noflag", ["version", "--client"], {
          read: kubeRead(),
          write: [scratch],
          network: [],
          iacFlag: false,
        });
        // Exit 159 (SIGSYS) here would mean kubectl now starts a child and NEEDS the kube profile's
        // iac flag, which it has; the file comment then needs revising.
        expect({ exit: r.exit, stderr: r.stderr.slice(0, 300) }).toEqual({ exit: 0, stderr: "" });
      },
      120_000,
    );

    it.skipIf(IS_WIN)(
      "2. get --raw /version reaches the owner-configured loopback host:port",
      async () => {
        fixture.stubHits = [];
        const r = await runConfined("raw", ["--context", "probe", "get", "--raw", "/version"], {
          read: kubeRead(),
          write: [scratch],
          network: [server()],
        });
        expect({ exit: r.exit, stderr: r.stderr.slice(0, 300) }).toEqual({ exit: 0, stderr: "" });
        expect(JSON.parse(r.stdout)).toMatchObject({ gitVersion: "v1.30.0" });
        expect(fixture.stubHits).toContain("GET /version");
      },
      120_000,
    );

    it.skipIf(IS_WIN)(
      "3. a host and port NOT in the policy is refused (asserted on Linux; observed elsewhere)",
      async () => {
        fixture.stubHits = [];
        // The config names `port`; the policy allows only `otherPort`.
        const network = [`${PROBE_HOST}:${String(fixture.otherPort)}`];
        if (IS_LINUX) {
          const why = (RUNNER as SandboxRunner).canConfine({
            id: "kube-probe-confine",
            iacProfile: true,
            ownerConfiguredNetwork: network,
            permissions: { network, filesystem: { read: kubeRead(), write: [scratch] } },
          });
          if (why !== null) {
            // No helper: production refuses to start any network-bearing child at all. CI's helper
            // step sets NIMBUS_REQUIRE_SANDBOX_HELPER, so there a missing helper fails instead.
            console.log(`[probe 3] linux: canConfine refuses (${why})`);
            expect(process.env["NIMBUS_REQUIRE_SANDBOX_HELPER"]).not.toBe("1");
            expect(why).toContain("helper");
            return;
          }
        }
        const r = await runConfined(
          "unlisted",
          ["--context", "probe", "get", "--raw", "/version"],
          {
            read: kubeRead(),
            write: [scratch],
            network,
          },
        );
        console.log(
          `[probe 3] ${process.platform}: exit=${String(r.exit)} reachedStub=${String(fixture.stubHits.includes("GET /version"))}`,
        );
        if (IS_LINUX) {
          expect(r.exit).not.toBe(0);
          expect(fixture.stubHits).not.toContain("GET /version");
        }
      },
      120_000,
    );
  },
);
