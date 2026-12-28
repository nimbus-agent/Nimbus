import { afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMockVault } from "../../../vault/mock.ts";
import type { IacGrants, IacPathDeps } from "../../connector-writes/iac-grants.ts";
import { type IacChild, IacRunner, type IacRunnerDeps, iacRootFor } from "../iac-runner.ts";
export type Behaviour =
  | "answer"
  | "answer-linger"
  | "hang"
  | "hang-ignore-term"
  | "immortal"
  | "exit-early"
  | "silent";

// ---------------------------------------------------------------------------------------------
// A scripted child.

// Far above any real process id, so a recorded fake pid is never "alive" by accident.
let nextFakePid = 2_000_000_000;

export class FakeChild implements IacChild {
  readonly sent: Array<Record<string, unknown>> = [];
  readonly kills: boolean[] = [];
  private lineCb: ((l: string) => void) | undefined;
  private readonly exitCbs: Array<(c: number | null) => void> = [];
  exited = false;
  inputClosed = false;
  readonly pid = nextFakePid++;
  constructor(
    readonly spec: { command: string; args: string[]; env: Record<string, string> },
    private readonly behaviour: Behaviour,
    private readonly reply: unknown,
  ) {}
  send(line: string): void {
    const msg = JSON.parse(line) as Record<string, unknown>;
    this.sent.push(msg);
    if (this.behaviour === "silent") return;
    if (msg["method"] === "initialize") {
      queueMicrotask(() =>
        this.lineCb?.(JSON.stringify({ jsonrpc: "2.0", id: msg["id"], result: {} })),
      );
    } else if (msg["method"] === "tools/call") {
      if (this.behaviour === "answer" || this.behaviour === "answer-linger") {
        queueMicrotask(() => {
          this.lineCb?.(JSON.stringify({ jsonrpc: "2.0", id: msg["id"], result: this.reply }));
        });
      } else if (this.behaviour === "exit-early") {
        queueMicrotask(() => this.exit(1));
      }
    }
  }
  onLine(cb: (l: string) => void): void {
    this.lineCb = cb;
  }
  onExit(cb: (c: number | null) => void): void {
    if (this.exited) cb(0);
    else this.exitCbs.push(cb);
  }
  kill(force: boolean): void {
    this.kills.push(force);
    if (this.behaviour === "immortal") return;
    if (force || (this.behaviour !== "hang-ignore-term" && this.behaviour !== "answer-linger")) {
      this.exit(null);
    }
  }
  closeInput(): void {
    this.inputClosed = true;
    if (this.behaviour === "answer") queueMicrotask(() => this.exit(0));
  }
  exit(code: number | null): void {
    if (this.exited) return;
    this.exited = true;
    for (const cb of this.exitCbs) cb(code);
  }
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupIacRunnerTests() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "nimbus-iac-runner-")));

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const work = join(root, "work");

  mkdirSync(work, { recursive: true });

  const paths = {
    sandboxDir: join(root, "cache", "sandbox"),
    configDir: join(root, "config"),
    dataDir: join(root, "data"),
  };

  const iacRoot = iacRootFor(paths);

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

  function runner(
    behaviour: Behaviour,
    over: Partial<IacRunnerDeps> = {},
    reply: unknown = { content: [{ type: "text", text: "{}" }] },
  ): { r: IacRunner; children: FakeChild[] } {
    const children: FakeChild[] = [];
    const r = new IacRunner({
      paths,
      vault: createMockVault(),
      platform: "linux",
      grants: () => GRANTS,
      pathDeps,
      spawnChild: (spec) => {
        const c = new FakeChild(spec, behaviour, reply);
        children.push(c);
        return c;
      },
      resolveBinary: () => "/opt/tf/terraform",
      randomHex: (n) =>
        Math.random()
          .toString(16)
          .slice(2)
          .padEnd(n * 2, "0")
          .slice(0, n * 2),
      ...over,
    });
    return { r, children };
  }

  async function openRun(r: IacRunner): Promise<{ release: () => void }> {
    const o = await r.preflight("iac_terraform_apply", { workingDirectory: work });
    if (!o.ok) throw new Error(`preflight refused: ${o.reason}`);
    return o;
  }

  const PLAN_INPUT = { workingDirectory: work };

  return { root, work, paths, iacRoot, pathDeps, GRANTS, runner, openRun, PLAN_INPUT };
}
