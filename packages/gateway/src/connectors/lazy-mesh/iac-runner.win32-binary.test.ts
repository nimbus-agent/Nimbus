// On Windows a per-user Terraform (WinGet, Scoop) runs inside the AppContainer only when the child
// may read the binary FILE and finds it by name: the runner grants the file and puts its real folder
// first on the child's PATH. The pure rules are in iac-runner/iac-install-reads.win32.test.ts.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseSandboxPolicy, SANDBOX_POLICY_ENV } from "../../platform/sandbox/sandbox-policy.ts";
import { createMockVault } from "../../vault/mock.ts";
import type { IacGrants, IacPathDeps } from "../connector-writes/iac-grants.ts";
import { type IacChild, type IacLedgerEntry, IacRunner, iacRootFor } from "./iac-runner.ts";

const BIN =
  "C:\\Users\\me\\AppData\\Local\\Microsoft\\WinGet\\Packages\\Hashicorp.Terraform_x\\terraform.exe";
const BIN_DIR = "C:\\Users\\me\\AppData\\Local\\Microsoft\\WinGet\\Packages\\Hashicorp.Terraform_x";

/** A child that answers `initialize` and one tool call, then exits when its input closes. */
class AnsweringChild implements IacChild {
  private lineCb: ((l: string) => void) | undefined;
  private readonly exitCbs: Array<(c: number | null) => void> = [];
  private exited = false;
  readonly pid = 4242;
  constructor(readonly spec: { command: string; args: string[]; env: Record<string, string> }) {}
  send(line: string): void {
    const msg = JSON.parse(line) as Record<string, unknown>;
    const result =
      msg["method"] === "initialize" ? {} : { content: [{ type: "text", text: "{}" }] };
    if (msg["id"] === undefined) return;
    queueMicrotask(() => this.lineCb?.(JSON.stringify({ jsonrpc: "2.0", id: msg["id"], result })));
  }
  onLine(cb: (l: string) => void): void {
    this.lineCb = cb;
  }
  onExit(cb: (c: number | null) => void): void {
    if (this.exited) cb(0);
    else this.exitCbs.push(cb);
  }
  kill(): void {
    this.exit(null);
  }
  closeInput(): void {
    queueMicrotask(() => this.exit(0));
  }
  private exit(code: number | null): void {
    if (this.exited) return;
    this.exited = true;
    for (const cb of this.exitCbs) cb(code);
  }
}

const root = realpathSync(mkdtempSync(join(tmpdir(), "nimbus-iac-win32-bin-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const work = join(root, "work");
mkdirSync(work, { recursive: true });
const paths = {
  sandboxDir: join(root, "cache", "sandbox"),
  configDir: join(root, "config"),
  dataDir: join(root, "data"),
};
mkdirSync(iacRootFor(paths), { recursive: true });
const pathDeps: IacPathDeps = {
  platform: process.platform,
  realpath: (p) => realpathSync.native(p),
  isDirectory: (p) => {
    try {
      return statSync(p).isDirectory();
    } catch {
      return false;
    }
  },
  homeDir: join(root, "home"),
  tmpDir: join(root, "tmp"),
  protectedRoots: [],
  gitScan: () => "clean" as const,
};
const GRANTS: IacGrants = { workdirs: [work], clouds: [], regions: [], net: [] };

function windowsRunner(): { r: IacRunner; children: AnsweringChild[] } {
  const children: AnsweringChild[] = [];
  let entries: IacLedgerEntry[] = [];
  const r = new IacRunner({
    paths,
    vault: createMockVault(),
    platform: "win32",
    grants: () => GRANTS,
    pathDeps,
    spawnChild: (spec) => {
      const c = new AnsweringChild(spec);
      children.push(c);
      return c;
    },
    resolveBinary: () => BIN,
    randomHex: (n) => "a".repeat(n * 2),
    revokerFor: () => ({ active: true, revoke: async () => undefined }),
    ledger: {
      load: () => entries,
      save: (e) => {
        entries = [...e];
      },
    },
  });
  return { r, children };
}

describe("a per-user Terraform on Windows", () => {
  test("the plan child may read the binary file and finds it first on its PATH", async () => {
    const { r, children } = windowsRunner();
    const run = await r.preflight("iac_terraform_apply", { workingDirectory: work });
    if (!run.ok) throw new Error(`preflight refused: ${run.reason}`);
    await r.execute("iac_terraform_plan", { workingDirectory: work });
    const env = children[0]?.spec.env ?? {};
    const policy = parseSandboxPolicy(env[SANDBOX_POLICY_ENV] ?? "");
    expect(policy.permissions.filesystem.read).toContain(BIN);
    expect(policy.permissions.filesystem.read).not.toContain(BIN_DIR);
    expect(env["PATH"]?.split(";")[0]).toBe(BIN_DIR);
    run.release();
  });
});
