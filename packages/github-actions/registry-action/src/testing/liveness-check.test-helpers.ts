import { beforeEach } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  publicKeyFromSeed,
  signIndex,
  validatePublish,
} from "../../../../registry-format/src/index.ts";
import * as gitTree from "../git-tree.ts";
import { type LivenessCheckDeps, runLivenessCheck } from "../liveness-check.ts";
import type { ActionIo } from "../report.ts";
import type { RoleRun } from "../score-role.ts";
import { runSign } from "../sign.ts";
import { setupRegistryCopies } from "./registry-fixture.test-helpers.ts";
import {
  makeExtension,
  originIndex,
  pushMaintainer,
  type RegistryRepo,
  ROOT_KEY_INPUT,
  ROOT_SEED,
  syncMaintainer,
  write,
  writePublish,
} from "./registry-repo.ts";
import { BASELINE, REPORT, SUITE } from "./role-reports.ts";

export { BASELINE, REPORT, SUITE };

export const run = (stdout: string): RoleRun => ({
  code: 0,
  stdout,
  stderrTail: "",
  timedOut: false,
  overflow: false,
});

export const LIVENESS_KEY = Buffer.from(publicKeyFromSeed(new Uint8Array(32).fill(5))).toString(
  "base64",
);

/** Re-sign `gh-pages`' index so it names a liveness key (or none, when `value` is undefined). */
export async function setIndexLivenessKey(
  repo: RegistryRepo,
  value: string | undefined,
): Promise<void> {
  syncMaintainer(repo, "gh-pages");
  const {
    signature: _s,
    livenessKey: _k,
    ...rest
  } = originIndex(repo) as unknown as Record<string, unknown>;
  const next = await signIndex(
    { ...rest, ...(value !== undefined && { livenessKey: value }) } as never,
    ROOT_SEED,
  );
  write(
    repo.maintainer,
    "index.json",
    `${JSON.stringify(next, null, 2)}
`,
  );
  pushMaintainer(repo, "gh-pages", "set liveness key");
}

export function idOf(dir: string): { id: string; version: string } {
  return JSON.parse(readFileSync(join(dir, "nimbus.extension.json"), "utf8")) as {
    id: string;
    version: string;
  };
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupLivenessCheckTests() {
  const copies = setupRegistryCopies("nimbus-liveness-", async (template, templateDir) => {
    const scratch = join(templateDir, "scratch");
    mkdirSync(scratch);
    const pubs = [
      { id: "acme/a", evals: { "basic.eval.json": SUITE } },
      { id: "acme/a", version: "0.9.0", evals: { "basic.eval.json": SUITE } },
      {
        id: "acme/a",
        version: "1.1.0",
        channel: "beta" as const,
        evals: { "basic.eval.json": SUITE },
      },
      { id: "acme/other", network: [] },
      { id: "acme/pack", starterPack: true },
    ];
    for (const o of pubs) writePublish(template.maintainer, await makeExtension(scratch, o));
    pushMaintainer(template, "main", "publish");
    const io: ActionIo = { annotate: () => {}, summary: () => {}, log: () => {} };
    await runSign(
      { workspace: template.workspace, rootKey: ROOT_KEY_INPUT },
      { validate: validatePublish, sign: signIndex, git: gitTree, io, tmpdir: () => scratch },
    );
    await setIndexLivenessKey(template, LIVENESS_KEY);
  });

  let gateway: string;

  let out: string;

  let logs: string[];

  let calls: string[];

  let probed: string[];

  let nowMs: number;

  beforeEach(() => {
    gateway = join(copies.tmp, "nimbus-gateway");
    writeFileSync(gateway, "not run: the role is faked");
    out = join(copies.tmp, "liveness-results.json");
    logs = [];
    calls = [];
    probed = [];
    nowMs = Date.parse("2026-11-02T10:00:00Z");
  });

  function deps(over: Partial<LivenessCheckDeps> = {}): LivenessCheckDeps {
    return {
      git: gitTree,
      io: { annotate: () => {}, summary: () => {}, log: (l) => void logs.push(l) },
      tmpdir: () => copies.scratch,
      now: () => nowMs,
      probe: {
        lookup: async (host) => {
          probed.push(host);
          return [{ address: "93.184.216.34", family: 4 }];
        },
        connect: async () => true,
      },
      runRole: async (_gw, dir) => {
        const m = idOf(dir);
        calls.push(`suite ${m.id}@${m.version}`);
        return run(
          `${JSON.stringify({ ok: true, extensionId: m.id, version: m.version, report: REPORT })}\n`,
        );
      },
      runBaseline: async (_gw, dir) => {
        const m = idOf(dir);
        calls.push(`baseline ${m.id}@${m.version}`);
        return run(
          `${JSON.stringify({ ok: true, extensionId: m.id, version: m.version, baseline: BASELINE })}\n`,
        );
      },
      ...over,
    };
  }

  const check = (over: Partial<LivenessCheckDeps> = {}, nimbusVersion = "10.14.1") =>
    runLivenessCheck({ workspace: copies.repo.workspace, gateway, nimbusVersion, out }, deps(over));

  return {
    get tmp() {
      return copies.tmp;
    },
    get scratch() {
      return copies.scratch;
    },
    get repo() {
      return copies.repo;
    },
    set repo(value: RegistryRepo) {
      copies.repo = value;
    },
    get out() {
      return out;
    },
    get logs() {
      return logs;
    },
    get calls() {
      return calls;
    },
    get probed() {
      return probed;
    },
    get nowMs() {
      return nowMs;
    },
    set nowMs(value: typeof nowMs) {
      nowMs = value;
    },
    deps,
    check,
  };
}
