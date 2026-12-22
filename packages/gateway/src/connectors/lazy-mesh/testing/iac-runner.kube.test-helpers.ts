import { afterAll } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMockVault } from "../../../vault/mock.ts";
import type { IacPathDeps } from "../../connector-writes/iac-grants.ts";
import type { K8sGrant } from "../../connector-writes/k8s-grants.ts";
import type { KubeFs } from "../../connector-writes/kubeconfig-facts.ts";
import type { IacChild } from "../iac-runner.ts";
import { IacRunner, type IacRunnerDeps } from "../iac-runner.ts";

export const OWNER_KUBECONFIG = "/home/me/.kube/config";
export const CONFIG = [
  "apiVersion: v1",
  "kind: Config",
  "clusters:",
  "- name: c1",
  "  cluster:",
  "    server: https://api.prod.example.com:6443",
  "- name: c2",
  "  cluster:",
  "    server: https://api.stage.example.com",
  "users:",
  "- name: u1",
  "  user:",
  "    token: PROD-TOKEN",
  "- name: u2",
  "  user:",
  "    token: STAGE-TOKEN",
  "contexts:",
  "- name: prod",
  "  context:",
  "    cluster: c1",
  "    user: u1",
  "- name: stage",
  "  context:",
  "    cluster: c2",
  "    user: u2",
].join("\n");

export function memFs(text: string): KubeFs {
  const bytes = new TextEncoder().encode(text);
  return {
    lstat: (p) =>
      p === OWNER_KUBECONFIG
        ? { isFile: true, isSymbolicLink: false, size: bytes.length }
        : undefined,
    readFile: (p) => {
      if (p !== OWNER_KUBECONFIG) throw new Error("ENOENT");
      return bytes;
    },
  };
}

export const PROD: K8sGrant = {
  context: "prod",
  namespace: "web",
  server: "api.prod.example.com:6443",
  credentialForm: "token",
};
export const STAGE: K8sGrant = {
  context: "stage",
  namespace: "web",
  server: "api.stage.example.com:443",
  credentialForm: "token",
};

export class FakeKubeChild implements IacChild {
  readonly sent: Array<Record<string, unknown>> = [];
  readonly pid = 2_100_000_000 + Math.floor(Math.random() * 1000);
  exited = false;
  private lineCb: ((l: string) => void) | undefined;
  private readonly exitCbs: Array<(c: number | null) => void> = [];
  /** The kubeconfig the child could read at start, captured before the runner removes it. */
  kubeconfigText: string | undefined;
  constructor(
    readonly spec: { command: string; args: string[]; env: Record<string, string> },
    private readonly stay: boolean,
  ) {
    const file = spec.env["KUBECONFIG"];
    // The runner hands the child its policy env; the child process itself sees KUBECONFIG via the
    // wrapper's inner env, so read it from the policy-less spec when present.
    if (file !== undefined && existsSync(file)) this.kubeconfigText = readFileSync(file, "utf8");
  }
  send(line: string): void {
    const msg = JSON.parse(line) as Record<string, unknown>;
    this.sent.push(msg);
    if (msg["method"] === "initialize") {
      queueMicrotask(() =>
        this.lineCb?.(JSON.stringify({ jsonrpc: "2.0", id: msg["id"], result: {} })),
      );
    } else if (msg["method"] === "tools/call") {
      queueMicrotask(() =>
        this.lineCb?.(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg["id"],
            result: { content: [{ type: "text", text: "{}" }] },
          }),
        ),
      );
    }
  }
  onLine(cb: (l: string) => void): void {
    this.lineCb = cb;
  }
  onExit(cb: (c: number | null) => void): void {
    if (this.exited) cb(0);
    else this.exitCbs.push(cb);
  }
  kill(): void {
    if (!this.stay) this.exit();
  }
  closeInput(): void {
    if (!this.stay) queueMicrotask(() => this.exit());
  }
  exit(): void {
    if (this.exited) return;
    this.exited = true;
    for (const cb of this.exitCbs) cb(0);
  }
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupIacRunnerKubeTests() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "nimbus-kube-runner-")));

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const paths = {
    sandboxDir: join(root, "cache", "sandbox"),
    configDir: join(root, "config"),
    dataDir: join(root, "data"),
  };

  const pathDeps: IacPathDeps = {
    platform: process.platform,
    realpath: (p) => realpathSync.native(p),
    isDirectory: () => true,
    homeDir: join(root, "home"),
    tmpDir: join(root, "tmp"),
    protectedRoots: [],
    gitScan: () => "clean" as const,
  };

  function makeRunner(
    over: Partial<IacRunnerDeps> = {},
    opts: { stay?: boolean; grants?: K8sGrant[]; config?: string } = {},
  ): { r: IacRunner; children: FakeKubeChild[] } {
    const children: FakeKubeChild[] = [];
    const grants = opts.grants ?? [PROD, STAGE];
    const r = new IacRunner({
      paths,
      vault: createMockVault(),
      platform: "linux",
      grants: () => ({ workdirs: [], clouds: [], regions: [], net: [] }),
      pathDeps,
      k8sGrants: () => grants,
      kubeFs: memFs(opts.config ?? CONFIG),
      kubeconfigPath: () => Promise.resolve(OWNER_KUBECONFIG),
      resolveBinary: () => "/opt/kube/kubectl",
      spawnChild: (spec) => {
        const c = new FakeKubeChild(spec, opts.stay === true);
        children.push(c);
        return c;
      },
      ...over,
    });
    return { r, children };
  }

  return { root, paths, makeRunner };
}
