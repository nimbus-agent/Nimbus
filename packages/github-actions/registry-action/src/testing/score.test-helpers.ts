import { afterAll, afterEach, beforeAll, beforeEach } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { validatePublish } from "../../../../registry-format/src/index.ts";
import * as gitTree from "../git-tree.ts";
import type { ActionIo } from "../report.ts";
import { runScore, type ScoreDeps, type ScoresFile } from "../score.ts";
import type { RoleRun } from "../score-role.ts";
import {
  copyRegistryRepo,
  makeExtension,
  makeRegistryRepo,
  type RegistryRepo,
  writePublish,
} from "./registry-repo.ts";

export const SUITE = JSON.stringify({ format: 1, name: "basic", cases: [] });

export const REPORT = {
  scorer: 1 as const,
  score: 50,
  cases: 2,
  passed: 1,
  rubrics: {
    exact: { cases: 2, passed: 1 },
    "json-match": { cases: 0, passed: 0 },
    "one-of": { cases: 0, passed: 0 },
  },
  results: [
    { suite: "basic", case: "a", rubric: "exact", pass: true, reason: null },
    { suite: "basic", case: "b", rubric: "exact", pass: false, reason: "mismatch" },
  ],
};
export const { results: _results, ...QUALITY } = REPORT;

export function okDoc(id: string, version: string, report: unknown = REPORT): string {
  return `${JSON.stringify({ ok: true, extensionId: id, version, report })}\n`;
}

export const BASELINE = { scorer: 1 as const, passed: true as const, tools: 3 };

export function baselineDoc(id: string, version: string, baseline: unknown = BASELINE): string {
  return `${JSON.stringify({ ok: true, extensionId: id, version, baseline })}\n`;
}

export const run = (over: Partial<RoleRun> = {}): RoleRun => ({
  code: 0,
  stdout: "",
  stderrTail: "",
  timedOut: false,
  overflow: false,
  ...over,
});

export const sha256 = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");

/** Lists what the role would see, relative to the dir it is handed. */
export function listFiles(dir: string, prefix = ""): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? listFiles(join(dir, e.name), `${prefix}${e.name}/`) : [`${prefix}${e.name}`],
  );
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupScoreTests() {
  let templateDir: string;

  let template: RegistryRepo;

  beforeAll(async () => {
    templateDir = mkdtempSync(join(tmpdir(), "nimbus-registry-score-template-"));
    template = await makeRegistryRepo(join(templateDir, "reg"));
  });

  afterAll(() => {
    rmSync(templateDir, { recursive: true, force: true });
  });

  let tmp: string;

  let scratch: string;

  let repo: RegistryRepo;

  let gateway: string;

  let out: string;

  let summaries: string[];

  let warnings: string[];

  let logs: string[];

  /** Every role run in order, suite or baseline: the order is part of what is tested. */
  let order: string[];

  let baselineCalls: { dir: string; timeoutMs: number | undefined }[];

  let roleCalls: { gateway: string; dir: string; files: string[]; timeoutMs: number | undefined }[];

  /** The fake clock score mode reads its run budget from. */
  let clock: number;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "nimbus-registry-score-"));
    scratch = join(tmp, "scratch");
    mkdirSync(scratch);
    repo = copyRegistryRepo(template, join(tmp, "reg"));
    gateway = join(tmp, "nimbus-gateway");
    writeFileSync(gateway, "not run: the role is faked");
    out = join(tmp, "out", "scores.json");
    mkdirSync(dirname(out));
    summaries = [];
    warnings = [];
    logs = [];
    roleCalls = [];
    baselineCalls = [];
    order = [];
    clock = 1_000_000;
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  const io: ActionIo = {
    annotate: (level, msg) => {
      if (level === "warning") warnings.push(msg);
    },
    summary: (md) => void summaries.push(md),
    log: (line) => void logs.push(line),
  };

  /** A fake role answering per `<id>@<version>` (read from the extracted manifest). */
  function fakeRole(answer: (ref: string) => RoleRun | Promise<RoleRun>): ScoreDeps["runRole"] {
    return async (gw, dir, timeoutMs) => {
      roleCalls.push({ gateway: gw, dir, files: listFiles(dir).sort(), timeoutMs });
      const m = JSON.parse(readFileSync(join(dir, "nimbus.extension.json"), "utf8")) as {
        id: string;
        version: string;
      };
      order.push(`suite ${m.id}@${m.version}`);
      return answer(`${m.id}@${m.version}`);
    };
  }

  /** A fake baseline role answering per `<id>@<version>`. */
  function fakeBaseline(
    answer: (ref: string) => RoleRun | Promise<RoleRun>,
  ): ScoreDeps["runBaseline"] {
    return async (_gw, dir, timeoutMs) => {
      baselineCalls.push({ dir, timeoutMs });
      const m = JSON.parse(readFileSync(join(dir, "nimbus.extension.json"), "utf8")) as {
        id: string;
        version: string;
      };
      order.push(`baseline ${m.id}@${m.version}`);
      return answer(`${m.id}@${m.version}`);
    };
  }

  const baselineOk = fakeBaseline((ref) => {
    const [id = "", version = ""] = ref.split("@");
    return run({ stdout: baselineDoc(id, version) });
  });

  function deps(
    runRole: ScoreDeps["runRole"],
    runBaseline: ScoreDeps["runBaseline"] = baselineOk,
  ): ScoreDeps {
    return {
      git: gitTree,
      io,
      tmpdir: () => scratch,
      validate: validatePublish,
      runRole,
      runBaseline,
      now: () => clock,
    };
  }

  const score = (
    runRole: ScoreDeps["runRole"],
    gw = gateway,
    runBaseline: ScoreDeps["runBaseline"] = baselineOk,
  ): Promise<ScoresFile> =>
    runScore({ workspace: repo.workspace, gateway: gw, out }, deps(runRole, runBaseline));

  const readScores = (): unknown => JSON.parse(readFileSync(out, "utf8"));

  async function publish(
    o: Parameters<typeof makeExtension>[1],
  ): Promise<{ id: string; version: string; pkgSha: string }> {
    const ext = await makeExtension(scratch, o);
    writePublish(repo.maintainer, ext);
    return { id: ext.id, version: ext.version, pkgSha: sha256(ext.pkg) };
  }

  const echoOk = fakeRole((ref) => {
    const [id = "", version = ""] = ref.split("@");
    return run({ stdout: okDoc(id, version) });
  });

  return {
    get tmp() {
      return tmp;
    },
    get scratch() {
      return scratch;
    },
    get repo() {
      return repo;
    },
    get gateway() {
      return gateway;
    },
    get out() {
      return out;
    },
    get summaries() {
      return summaries;
    },
    set summaries(value: typeof summaries) {
      summaries = value;
    },
    get warnings() {
      return warnings;
    },
    get order() {
      return order;
    },
    get baselineCalls() {
      return baselineCalls;
    },
    get roleCalls() {
      return roleCalls;
    },
    get clock() {
      return clock;
    },
    set clock(value: typeof clock) {
      clock = value;
    },
    io,
    fakeRole,
    fakeBaseline,
    baselineOk,
    deps,
    score,
    readScores,
    publish,
    echoOk,
  };
}
