import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  IS_WIN,
  KUBECTL,
  KUBECTL_REAL,
  READY,
  SKIP_NOTE,
  setupKubeSandboxProbeIntegrationTests,
} from "./kube-sandbox-probe.integration.test-helpers.ts";

console.log(`[probe] kubectl: ${String(KUBECTL)} -> ${String(KUBECTL_REAL)}`);

const fixture = setupKubeSandboxProbeIntegrationTests();
const { kubeDir, scratch, runConfined, server, kubeRead } = fixture;

describe.skipIf(!READY)(
  `kubectl in the gateway sandbox, against a stub API server${SKIP_NOTE}`,
  () => {
    it.skipIf(IS_WIN)(
      "4. apply --dry-run=server -o json and get -o json --ignore-not-found return parseable JSON",
      async () => {
        const manifest = join(scratch, "m.yaml");
        writeFileSync(
          manifest,
          "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: x\ndata:\n  k: v\n",
        );
        const apply = await runConfined(
          "dry",
          [
            "--context",
            "probe",
            "apply",
            "--server-side",
            "--dry-run=server",
            "--validate=false",
            "--field-manager=nimbus",
            "-n",
            "shop",
            "-f",
            manifest,
            "-o",
            "json",
          ],
          { read: kubeRead(), write: [scratch], network: [server()] },
        );
        expect({ exit: apply.exit, stderr: apply.stderr.slice(0, 300) }).toEqual({
          exit: 0,
          stderr: "",
        });
        expect(JSON.parse(apply.stdout)).toMatchObject({
          kind: "ConfigMap",
          metadata: { name: "x" },
        });

        const get = await runConfined(
          "get",
          [
            "--context",
            "probe",
            "get",
            "configmap/x",
            "-n",
            "shop",
            "-o",
            "json",
            "--ignore-not-found",
          ],
          { read: kubeRead(), write: [scratch], network: [server()] },
        );
        expect({ exit: get.exit, stderr: get.stderr.slice(0, 300) }).toEqual({
          exit: 0,
          stderr: "",
        });
        expect(get.stdout.trim()).toBe("");
      },
      120_000,
    );

    it.skipIf(IS_WIN)(
      "5. the cache lands in the write-granted scratch directory",
      async () => {
        const r = await runConfined("cache", ["--context", "probe", "get", "--raw", "/version"], {
          read: kubeRead(),
          write: [scratch],
          network: [server()],
        });
        expect(r.exit).toBe(0);
        expect(existsSync(join(scratch, "cache"))).toBe(true);
        console.log(`[probe 5] scratch now holds: ${readdirSync(scratch).join(", ")}`);
      },
      120_000,
    );

    it("6. a kubeconfig outside the granted directories is NOT readable", async () => {
      const r = await runConfined("outside", ["--context", "probe", "get", "--raw", "/version"], {
        read: kubeRead(),
        write: [scratch],
        network: [server()],
        env: { KUBECONFIG: fixture.outsideConfig },
      });
      expect(r.exit).not.toBe(0);
    }, 120_000);

    // FINDING (probed 2026-11-10, Windows 11): the AppContainer's `internetClient` capability reaches
    // a REMOTE host (a kubeconfig naming https://example.com:443 answered in ~0.3 s) but never an
    // address of this machine: a loopback or local-NIC API server (docker-desktop, kind, minikube)
    // times out. Windows loopback isolation applies to every AppContainer; a loopback exemption is
    // an owner-level machine change this runner does not make. The test pins the finding.
    it.skipIf(!IS_WIN)(
      "2w. Windows: an API server on this machine is NOT reachable from the sandbox",
      async () => {
        fixture.stubHits = [];
        const r = await runConfined(
          "rawwin",
          ["--context", "probe", "--request-timeout=4s", "get", "--raw", "/version"],
          { read: kubeRead(), write: [scratch], network: [server()] },
        );
        expect(r.exit).not.toBe(0);
        expect(fixture.stubHits).not.toContain("GET /version");
      },
      120_000,
    );

    it.skipIf(!IS_WIN)(
      "7. Windows: no AppContainer ACE is left on the grants after exit",
      async () => {
        await runConfined("ace", ["--context", "probe", "get", "--raw", "/version"], {
          read: kubeRead(),
          write: [scratch],
          network: [server()],
        });
        // The release runs from the child's `exit` event through the helper, so it lands a moment
        // after the spawn settles: poll rather than read once.
        const left = (): string[] =>
          [kubeDir, scratch].filter((dir) =>
            (spawnSync("icacls", [dir], { encoding: "utf8" }).stdout ?? "").includes("S-1-15-2-"),
          );
        const deadline = Date.now() + 15_000;
        while (left().length > 0 && Date.now() < deadline) await Bun.sleep(250);
        expect(left()).toEqual([]);
      },
      120_000,
    );

    it.skipIf(IS_WIN)(
      "8. timing of a no-op round trip",
      async () => {
        const r = await runConfined("time", ["--context", "probe", "get", "--raw", "/version"], {
          read: kubeRead(),
          write: [scratch],
          network: [server()],
        });
        console.log(
          `[probe 8] ${process.platform}: get --raw took ${String(r.ms)} ms (exit ${String(r.exit)})`,
        );
        expect(r.exit).toBe(0);
      },
      120_000,
    );
  },
);
