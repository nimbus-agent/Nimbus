import { afterAll, beforeAll } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { extensionProcessEnv } from "../../../src/extensions/spawn-env.ts";
import type { SandboxPolicy } from "../../../src/platform/sandbox/sandbox-policy.ts";
import {
  createSandboxRunner,
  type SandboxRunner,
} from "../../../src/platform/sandbox/sandbox-runner.ts";

/**
 * D3a Task A0: does a REAL `kubectl` run inside the gateway's sandbox with the grants the `kube`
 * profile would hand it, against a throwaway TLS stub API server on 127.0.0.1?
 *
 * Probe items, through the gateway's real sandbox runner (the one `wrapServerSpec` uses):
 *   1. `kubectl version --client` starts. On Linux it starts WITHOUT the iac flag too: Go probes
 *      `pidfd_send_signal` only when it starts a child, and kubectl starts none (an exec credential
 *      plugin would, and the gateway's kubeconfig refuses one). The kube profile keeps the flag
 *      anyway (OR-D2-5 extended), so a future kubectl that does start a child is not killed.
 *   2. `kubectl get --raw /version` reaches the owner-configured loopback `host:port` (Linux through
 *      the forwarder, macOS by port, Windows all-or-nothing).
 *   3. A host NOT in the policy is refused (asserted on Linux, where the forwarder enforces it;
 *      recorded as an observation elsewhere: macOS is ports-only and Windows is all-or-nothing).
 *      On a Linux box with no sandbox helper the runner's `canConfine` refuses every policy that
 *      declares a network, so the production child never starts; that refusal is what is asserted
 *      there (this file's direct `spawn` would take the degraded fallback production never reaches).
 *   4. `kubectl apply --server-side --dry-run=server -o json` and `kubectl get ... -o json
 *      --ignore-not-found` return parseable JSON (the connector's built-in diff reads both). The
 *      stub serves no OpenAPI document, so the apply passes `--validate=false`: the stub cannot
 *      exercise client-side schema validation, which is a stub limit and not a sandbox one.
 *   5. kubectl's cache lands in the write-granted scratch directory (`KUBECACHEDIR`).
 *   6. A kubeconfig outside the granted directories is NOT readable.
 *   7. Windows: no AppContainer ACE is left on the grants after the child exits.
 *   8. Timing of a no-op round trip is printed for the budgets.
 *
 * Skipped, with the reason in the test name, when `kubectl` or `openssl` is not on PATH or this OS
 * cannot confine. No real cluster is involved: an apply against a real cluster is NOT probed.
 */

export const IS_WIN = process.platform === "win32";
const WIN_HELPER =
  process.env["NIMBUS_SANDBOX_HELPER_PATH"] ??
  resolve(import.meta.dir, "../../../src-native/sandbox-helper-win32/nimbus-sandbox-helper.exe");
if (IS_WIN && process.env["NIMBUS_SANDBOX_HELPER_PATH"] === undefined && existsSync(WIN_HELPER)) {
  process.env["NIMBUS_SANDBOX_HELPER_PATH"] = WIN_HELPER;
}

export const KUBECTL = Bun.which("kubectl");

/**
 * The real kubectl behind a Chocolatey shim (`<choco>\\bin\\kubectl.exe`, a launcher that starts
 * the real exe from `<choco>\\lib\\kubernetes-cli\\tools\\...` and waits for it), else `null`.
 * The windows-2025 runner installs kubectl through Chocolatey, and a shim spawned inside the
 * AppContainer never returned there (every run hit the time limit), so the probe runs the real exe.
 */
function realBehindChocolateyShim(path: string): string | null {
  const bin = dirname(path);
  if (!IS_WIN || !/[\\/]chocolatey[\\/]bin$/i.test(bin)) return null;
  const tools = join(dirname(bin), "lib", "kubernetes-cli", "tools");
  const stack = [tools];
  while (stack.length > 0) {
    const dir = stack.pop() as string;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const e of entries) {
      const full = join(dir, e);
      if (e.toLowerCase() === "kubectl.exe") return realpathSync(full);
      if (!e.includes(".")) stack.push(full);
    }
  }
  return null;
}

export const KUBECTL_REAL =
  KUBECTL === null ? null : (realBehindChocolateyShim(KUBECTL) ?? realpathSync(KUBECTL));
export const OPENSSL = Bun.which("openssl");
/** The address the stub listens on and the kubeconfig names; set NIMBUS_KUBE_PROBE_HOST to a LAN address to compare with loopback. */
export const PROBE_HOST = process.env["NIMBUS_KUBE_PROBE_HOST"] ?? "127.0.0.1";

const PROBE_POLICY: SandboxPolicy = {
  id: "kube-probe-capability",
  permissions: { network: [], filesystem: { read: [], write: [] } },
};

async function skipReason(): Promise<{ reason: string | null; runner: SandboxRunner | null }> {
  if (KUBECTL_REAL === null) return { reason: "kubectl is not on PATH", runner: null };
  if (OPENSSL === null) {
    return { reason: "openssl is not on PATH (needed for the stub certificate)", runner: null };
  }
  if (IS_WIN && !existsSync(WIN_HELPER)) {
    return { reason: `Windows sandbox helper not found at ${WIN_HELPER}`, runner: null };
  }
  try {
    const runner = await createSandboxRunner();
    const why = runner.canConfine(PROBE_POLICY);
    return why === null ? { reason: null, runner } : { reason: `cannot confine: ${why}`, runner };
  } catch (e) {
    return { reason: `no sandbox runner: ${String(e)}`, runner: null };
  }
}

export const { reason: SKIP, runner: RUNNER } = await skipReason();
export const READY = SKIP === null && RUNNER !== null && KUBECTL_REAL !== null && OPENSSL !== null;
export const SKIP_NOTE = SKIP === null ? "" : ` [skipped: ${SKIP}]`;

export interface Run {
  readonly exit: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly ms: number;
}

// A sandboxed kubectl answers a no-op in well under a second (probe 8); a hang is a finding, and
// at 90 s each the Windows leg would spend six minutes per attempt on it.
export const RUN_TIMEOUT_MS = 30_000;

export function configBody(server: string, caB64: string): string {
  return [
    "apiVersion: v1",
    "kind: Config",
    "current-context: probe",
    "clusters:",
    "- name: probe",
    "  cluster:",
    `    server: ${server}`,
    `    certificate-authority-data: ${caB64}`,
    "users:",
    "- name: probe",
    "  user:",
    "    token: probe-token",
    "contexts:",
    "- name: probe",
    "  context:",
    "    cluster: probe",
    "    user: probe",
    "",
  ].join("\n");
}

/** kubectl's install tree is granted read on POSIX only (a tree under C:\Program Files cannot be granted on Windows). */
export function treeGrants(): string[] {
  return IS_WIN || KUBECTL_REAL === null ? [] : [dirname(KUBECTL_REAL)];
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupKubeSandboxProbeIntegrationTests() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "nimbus-kube-probe-")));

  const kubeDir = join(root, "kube");

  const scratch = join(root, "scratch");

  const sbcwd = join(root, "sbcwd");

  const outside = join(root, "outside");

  let port = 0;

  let otherPort = 0;

  let stop: (() => void) | undefined;

  let stubHits: string[] = [];

  let configPath = "";

  let outsideConfig = "";

  function stubHandler(req: Request): Response {
    const u = new URL(req.url);
    stubHits.push(`${req.method} ${u.pathname}`);
    const j = (o: unknown, status = 200): Response =>
      new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
    if (u.pathname === "/version") return j({ major: "1", minor: "30", gitVersion: "v1.30.0" });
    if (u.pathname === "/api") return j({ kind: "APIVersions", versions: ["v1"] });
    if (u.pathname === "/apis") return j({ kind: "APIGroupList", apiVersion: "v1", groups: [] });
    if (u.pathname === "/api/v1") {
      return j({
        kind: "APIResourceList",
        groupVersion: "v1",
        resources: [
          {
            name: "configmaps",
            singularName: "configmap",
            namespaced: true,
            kind: "ConfigMap",
            verbs: ["get", "patch", "list"],
          },
        ],
      });
    }
    const m = /^\/api\/v1\/namespaces\/([^/]+)\/configmaps\/([^/]+)$/.exec(u.pathname);
    if (m !== null && req.method === "PATCH") {
      return j({
        apiVersion: "v1",
        kind: "ConfigMap",
        metadata: { name: m[2], namespace: m[1], uid: "u1", resourceVersion: "1" },
        data: { k: "v" },
      });
    }
    return j(
      { kind: "Status", apiVersion: "v1", status: "Failure", reason: "NotFound", code: 404 },
      404,
    );
  }

  beforeAll(() => {
    if (!READY) return;
    for (const d of [kubeDir, scratch, sbcwd, outside]) mkdirSync(d, { recursive: true });
    const key = join(root, "key.pem");
    const cert = join(root, "cert.pem");
    const gen = spawnSync(
      OPENSSL as string,
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        key,
        "-out",
        cert,
        "-days",
        "2",
        "-subj",
        "/CN=127.0.0.1",
        "-addext",
        `subjectAltName=IP:127.0.0.1${PROBE_HOST === "127.0.0.1" ? "" : `,IP:${PROBE_HOST}`}`,
      ],
      { encoding: "utf8", env: { ...process.env, MSYS_NO_PATHCONV: "1" } },
    );
    if (gen.status !== 0) throw new Error("openssl could not make the stub certificate");
    const tls = { cert: Bun.file(cert), key: Bun.file(key) };
    const a = Bun.serve({
      port: 0,
      hostname: PROBE_HOST === "127.0.0.1" ? "127.0.0.1" : "0.0.0.0",
      tls,
      fetch: stubHandler,
    });
    const b = Bun.serve({
      port: 0,
      hostname: PROBE_HOST === "127.0.0.1" ? "127.0.0.1" : "0.0.0.0",
      tls,
      fetch: stubHandler,
    });
    port = a.port ?? 0;
    otherPort = b.port ?? 0;
    stop = () => {
      void a.stop(true);
      void b.stop(true);
    };
    const caB64 = readFileSync(cert).toString("base64");
    const body = configBody(`https://${PROBE_HOST}:${String(port)}`, caB64);
    configPath = join(kubeDir, "config");
    writeFileSync(configPath, body, { mode: 0o600 });
    outsideConfig = join(outside, "config");
    writeFileSync(outsideConfig, body, { mode: 0o600 });
  });

  afterAll(() => {
    stop?.();
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      /* Windows handle race; harmless */
    }
  });

  function runConfined(
    profile: string,
    args: string[],
    opts: {
      read: string[];
      write: string[];
      network: string[];
      iacFlag?: boolean;
      env?: Record<string, string>;
    },
  ): Promise<Run> {
    const read = [...new Set([...opts.read, ...opts.write])];
    const policy: SandboxPolicy = {
      id: `kube-probe-${profile}-${Math.random().toString(36).slice(2, 10)}`,
      ...(opts.iacFlag === false ? {} : { iacProfile: true }),
      ownerConfiguredNetwork: opts.network,
      permissions: { network: opts.network, filesystem: { read, write: opts.write } },
    };
    const env = extensionProcessEnv({
      KUBECONFIG: configPath,
      KUBECACHEDIR: join(scratch, "cache"),
      NIMBUS_CONNECTOR_SCRATCH_DIR: scratch,
      ...opts.env,
    });
    const t0 = Date.now();
    return new Promise((resolveRun) => {
      const child = (RUNNER as SandboxRunner).spawn(KUBECTL_REAL as string, args, {
        policy,
        env,
        cwd: sbcwd,
        stdio: ["ignore", "pipe", "pipe"],
        releaseGrantsOnExit: true,
      });
      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (d: unknown) => {
        stdout += String(d);
      });
      child.stderr?.on("data", (d: unknown) => {
        stderr += String(d);
      });
      const timer = setTimeout(() => child.kill("SIGKILL"), RUN_TIMEOUT_MS);
      child.on("close", (code: number | null) => {
        clearTimeout(timer);
        resolveRun({ exit: code, stdout, stderr, ms: Date.now() - t0 });
      });
    });
  }

  const server = (): string => `${PROBE_HOST}:${String(port)}`;

  const kubeRead = (): string[] => [kubeDir, ...treeGrants()];

  return {
    kubeDir,
    scratch,
    get otherPort() {
      return otherPort;
    },
    get stubHits() {
      return stubHits;
    },
    set stubHits(value: typeof stubHits) {
      stubHits = value;
    },
    get outsideConfig() {
      return outsideConfig;
    },
    runConfined,
    server,
    kubeRead,
  };
}
