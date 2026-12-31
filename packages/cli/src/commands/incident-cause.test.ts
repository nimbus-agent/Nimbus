import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import type { IPCClient } from "../ipc-client/index.ts";
import {
  type AskCause,
  askCauseWith,
  type CauseCandidate,
  type CauseMark,
  causeFromFlag,
  parseCauseFlag,
} from "./incident-cause.ts";
import {
  type PostmortemFs,
  parsePostmortemArgs,
  runPostmortemWith,
} from "./incident-postmortem.ts";

const candidate = (n: number, over: Partial<CauseCandidate> = {}): CauseCandidate => ({
  deploymentId: `argocd:dep-${String(n)}`,
  title: `Deploy ${String(n)}`,
  service: "pay",
  group: "own",
  minutesBefore: n * 5,
  undoneAfterwards: false,
  ...over,
});
const LIST = [candidate(1), candidate(2, { undoneAfterwards: true })];
const marked = (deploymentId: string, olderVersion = false): CauseMark => ({
  verdict: "deployment",
  deploymentId,
  recordVersion: 1,
  decidedAtMs: 1,
  olderVersion,
});
const NONE: CauseMark = { verdict: "none", recordVersion: 1, decidedAtMs: 1, olderVersion: false };

describe("--cause", () => {
  test("takes a number from 1 on, none or unsure", () => {
    expect(["1", "12", "none", "unsure"].map(parseCauseFlag)).toEqual([1, 12, "none", "unsure"]);
    for (const bad of ["0", "-1", "2x", "1.5", "", "None", "1e3", "12345"]) {
      expect(parseCauseFlag(bad), bad).toBeUndefined();
    }
  });

  test("means the entry of the list; another number prints the list", () => {
    expect(causeFromFlag(2, LIST)).toEqual({ deploymentId: "argocd:dep-2" });
    expect(causeFromFlag("none", LIST)).toBe("none");
    expect(causeFromFlag(99, LIST)).toEqual({
      wrong:
        "There is no number 99 in the list:\n  1. Deploy 1, pay, 5 min before the alert\n  2. Deploy 2, pay, 10 min before the alert, undone afterwards",
    });
  });
});

describe("the question", () => {
  type Shown = {
    message: string;
    options: { value: string; label: string }[];
    initialValue?: string;
  };
  async function ask(
    pick: (s: Shown) => unknown,
    mark: CauseMark | null = null,
    list: readonly CauseCandidate[] = LIST,
  ): Promise<{ shown: Shown; answer: unknown }> {
    let shown: Shown | undefined;
    const answer = await askCauseWith(
      async (s) => {
        shown = s;
        return pick(s);
      },
      (v) => v === "ESC",
    )(list, mark);
    if (shown === undefined) throw new Error("nothing was asked");
    return { shown, answer };
  }
  const labelled = (start: string) => (s: Shown) =>
    s.options.find((o) => o.label.startsWith(start))?.value;

  test("names every deployment, then none, then not sure", async () => {
    const { shown, answer } = await ask(labelled("2."));
    expect(shown.message).toBe("Which of these deployments was the cause?");
    expect(shown.options.map((o) => o.label)).toEqual([
      "1. Deploy 1, pay, 5 min before the alert",
      "2. Deploy 2, pay, 10 min before the alert, undone afterwards",
      "None of these",
      "Not sure yet",
    ]);
    // Without a mark nothing claims a cause by itself.
    expect(shown.initialValue).toBe(shown.options[3]?.value);
    expect(answer).toEqual({ deploymentId: "argocd:dep-2" });
    expect((await ask(labelled("None"))).answer).toBe("none");
    expect((await ask(labelled("Not sure"))).answer).toBe("unsure");
  });

  test("Esc and Ctrl+C stop the command", async () => {
    expect((await ask(() => "ESC")).answer).toBe("stop");
    expect((await ask(() => undefined)).answer).toBe("keep");
  });

  test("starts at the mark, and offers to remove it", async () => {
    const on = await ask((s) => s.initialValue, marked("argocd:dep-2"));
    expect(on.answer).toEqual({ deploymentId: "argocd:dep-2" });
    expect(on.shown.options.at(-1)?.label).toBe("Not sure any more: remove the mark");
    expect((await ask((s) => s.initialValue, NONE)).answer).toBe("none");
  });

  test("a mark on one that is no longer listed is kept by Enter", async () => {
    const { shown, answer } = await ask((s) => s.initialValue, marked("argocd:gone"));
    expect(shown.options[0]?.label).toBe("Keep the mark on a deployment that is no longer listed");
    expect(answer).toBe("keep");
  });

  test("a hostile title is one clean, short line", async () => {
    const title = `a\u001b[2J\n\u202eb${"x".repeat(500)}`;
    const { shown } = await ask(() => "ESC", null, [
      candidate(1, { title, service: "p\n\u001by" }),
    ]);
    const label = shown.options[0]?.label ?? "";
    expect(label).toStartWith("1. a [2J b");
    expect(label).not.toMatch(/[\p{Cc}\p{Cf}]/u);
    expect(label.length).toBeLessThan(130);
  });
});

describe("nimbus incident postmortem", () => {
  const DRAFT = {
    recordId: "inc_0123456789abcdef",
    version: 2,
    markdown: "first",
    synthesis: null,
    candidates: LIST as readonly CauseCandidate[] | null | undefined,
    mark: null as CauseMark | null,
  };
  const PATH = join("D", "postmortems", `${DRAFT.recordId}.md`);

  type Setup = {
    readonly draft?: Partial<typeof DRAFT>;
    readonly answer?: Awaited<ReturnType<AskCause>>;
    readonly files?: string[];
    readonly fails?: Error;
  };
  async function run(argv: string[], { draft = {}, answer, files = [], fails }: Setup = {}) {
    const calls: { method: string; params: Record<string, unknown> }[] = [];
    const out: string[] = [];
    const err: string[] = [];
    const written: string[] = [];
    let asked = 0;
    let drafts = 0;
    const call = async (method: string, params: Record<string, unknown> = {}) => {
      if (method === "session.declareKind") return {};
      calls.push({ method, params });
      if (method === "incident.causeSet") {
        if (fails !== undefined) throw fails;
        return { recordId: DRAFT.recordId, mark: null };
      }
      drafts += 1;
      return { ...DRAFT, ...draft, markdown: drafts === 1 ? "first" : "second" };
    };
    const fs: PostmortemFs = {
      readText: () => "",
      exists: (p) => files.includes(p),
      writeText: (p, text, exclusive) => {
        if (exclusive && files.includes(p)) throw Object.assign(new Error(p), { code: "EEXIST" });
        written.push(`${p}: ${text}`);
      },
    };
    const ask: AskCause = async () => {
      asked += 1;
      return answer ?? "keep";
    };
    const a = parsePostmortemArgs(argv);
    if (a === undefined) throw new Error("usage");
    const code = await runPostmortemWith(
      { call } as unknown as Pick<IPCClient, "call">,
      a,
      { out: (s) => out.push(s), err: (s) => err.push(s) },
      { dataDir: "D", fs, ...(answer === undefined ? {} : { askCause: ask }) },
    );
    const methods = calls.map((c) => c.method.replace("incident.", ""));
    return { code, calls, methods, asked, written, out: out.join(""), err: err.join("") };
  }

  test("asks, stores the answer, and writes the draft that names it", async () => {
    const r = await run(["P123", "--template", "t.md"], {
      answer: { deploymentId: "argocd:dep-2" },
    });
    expect(r).toMatchObject({ code: 0, asked: 1, written: [`${PATH}: second`] });
    expect(r.methods).toEqual(["postmortem", "causeSet", "postmortem"]);
    expect(r.calls[1]?.params).toEqual({
      id: DRAFT.recordId,
      version: 2,
      cause: { deploymentId: "argocd:dep-2" },
    });
    expect(r.calls[2]?.params).toEqual({ id: DRAFT.recordId, template: "" });
    expect(r.out).toContain("Marked: Deploy 2.\n");
  });

  test("none of these, and a mark that is removed", async () => {
    const none = await run(["P123"], { answer: "none" });
    expect(none.calls[1]?.params["cause"]).toBe("none");
    expect(none.out).toContain("Marked: none of these.\n");
    const removed = await run(["P123"], { answer: "unsure", draft: { mark: NONE } });
    expect(removed.calls[1]?.params["cause"]).toBe("unsure");
    expect(removed.out).toContain("The mark is removed.\n");
  });

  test("nothing is stored, and one draft is enough, when the answer changes nothing", async () => {
    const same: [NonNullable<Setup["answer"]>, CauseMark | null][] = [
      ["keep", null],
      ["unsure", null],
      ["none", NONE],
      [{ deploymentId: "argocd:dep-1" }, marked("argocd:dep-1")],
    ];
    for (const [answer, mark] of same) {
      const r = await run(["P123"], { answer, draft: { mark } });
      expect(r).toMatchObject({ code: 0, methods: ["postmortem"], written: [`${PATH}: first`] });
      expect(r.out).not.toContain("Marked");
    }
    // The same answer for a newer version of the record is a new one.
    const again = await run(["P123"], {
      answer: { deploymentId: "argocd:dep-1" },
      draft: { mark: marked("argocd:dep-1", true) },
    });
    expect(again.methods).toContain("causeSet");
  });

  test("no question without a terminal, with --json, with --cause, or without a list", async () => {
    expect(await run(["P123"])).toMatchObject({ asked: 0, methods: ["postmortem"], code: 0 });
    const flags: [string[], Setup["draft"]][] = [
      [["P123", "--json"], {}],
      [["P123", "--cause", "1"], {}],
      [["P123"], { candidates: [] }],
      [["P123"], { candidates: null }],
      [["P123"], { candidates: undefined }], // an older gateway
    ];
    for (const [argv, draft] of flags) {
      const r = await run(argv, { answer: "none", ...(draft === undefined ? {} : { draft }) });
      expect(r, argv.join(" ")).toMatchObject({ asked: 0, code: 0 });
    }
  });

  test("--cause works without a terminal; with --json only the reply is printed", async () => {
    const r = await run(["P123", "--cause", "2"]);
    expect(r.calls[1]?.params["cause"]).toEqual({ deploymentId: "argocd:dep-2" });
    const json = await run(["P123", "--cause", "none", "--json"], { files: [PATH] });
    expect(json).toMatchObject({ code: 0, written: [] });
    expect(JSON.parse(json.out)).toMatchObject({ markdown: "second" });
  });

  test("--cause that cannot be used says why, and nothing is stored or written", async () => {
    const cases: [string, Setup["draft"], string][] = [
      ["99", {}, "There is no number 99 in the list:\n  1. Deploy 1"],
      ["1", { candidates: [] }, "No deployment is listed for this incident"],
      ["none", { candidates: null }, "No deployment is listed for this incident"],
      ["none", { candidates: undefined }, "the running gateway is older"],
    ];
    for (const [cause, draft, words] of cases) {
      const r = await run(["P123", "--cause", cause], draft === undefined ? {} : { draft });
      expect(r, words).toMatchObject({ code: 1, methods: ["postmortem"], written: [] });
      expect(r.err).toContain(words);
    }
  });

  test("Esc writes nothing over an edited draft and asks no model", async () => {
    const r = await run(["P123", "--force", "--synthesize"], { answer: "stop", files: [PATH] });
    expect(r).toMatchObject({ code: 1, methods: ["postmortem"], written: [], out: "" });
    expect(r.calls[0]?.params).toEqual({ id: "P123" });
    expect(r.err).toBe("Stopped: nothing was marked and nothing was written.\n");
  });

  test("without a terminal, or a list, an existing draft is an error that says how to mark", async () => {
    const r = await run(["P123"], { files: [PATH] });
    expect(r).toMatchObject({ code: 1, methods: ["postmortem"], written: [] });
    expect(r.err).toContain("already exists; pass --force");
    expect(r.err).toContain(
      "To mark the cause and leave the file as it is, pass --cause <number>, none or unsure:\n  1. Deploy 1, pay",
    );
    const none = await run(["P123"], { files: [PATH], answer: "none", draft: { candidates: [] } });
    expect(none).toMatchObject({ code: 1, asked: 0 });
    expect(none.err).not.toContain("--cause");
  });

  test("marking leaves an existing draft as it is, asked or by --cause", async () => {
    const files = [PATH];
    const left = `${PATH} is left as it is; pass --force to write it again.\n`;
    const answer = { deploymentId: "argocd:dep-2" };
    for (const r of [
      await run(["P123", "--cause", "2", "--synthesize"], { files }),
      await run(["P123", "--synthesize"], { files, answer }),
    ]) {
      expect(r).toMatchObject({
        code: 0,
        methods: ["postmortem", "causeSet"],
        written: [],
        err: "",
      });
      expect(r.out).toBe(`Marked: Deploy 2.\n${left}`);
    }
    const same = await run(["P123", "--cause", "none"], { files, draft: { mark: NONE } });
    expect(same).toMatchObject({ code: 0, methods: ["postmortem"], written: [] });
    expect(same.out).toBe(`Nothing to change.\n${left}`);
    const wrong = await run(["P123", "--cause", "9"], { files });
    expect(wrong).toMatchObject({ code: 1, methods: ["postmortem"], written: [], out: "" });
    const forced = await run(["P123", "--cause", "2", "--force"], { files });
    expect(forced.written).toEqual([`${PATH}: second`]);
  });

  test("--cause unsure removes a mark, also when nothing is listed any more", async () => {
    for (const candidates of [LIST, [], null]) {
      const r = await run(["P123", "--cause", "unsure"], { draft: { mark: NONE, candidates } });
      expect(r.calls[1]?.params["cause"]).toBe("unsure");
      expect(r).toMatchObject({ code: 0, written: [`${PATH}: second`] });
    }
    const unmarked = await run(["P123", "--cause", "unsure"], { draft: { candidates: [] } });
    expect(unmarked).toMatchObject({ code: 0, methods: ["postmortem"] });
  });

  test("a model is asked once, after the answer", async () => {
    for (const answer of ["keep", "none"] as const) {
      const r = await run(["P123", "--synthesize"], { answer });
      expect(r.calls.map((c) => c.params["synthesize"]).filter(Boolean)).toEqual([true]);
      expect(r.calls.at(-1)?.params["synthesize"]).toBe(true);
      expect(r.written).toEqual([`${PATH}: second`]);
    }
  });

  test("a record that changed meanwhile: the reason, exit 1 and no file", async () => {
    const r = await run(["P123"], {
      answer: "none",
      fails: new Error("ERR_INCIDENT_CHANGED: the record has changed since it was shown"),
    });
    expect(r).toMatchObject({ code: 1, written: [] });
    expect(r.err).toContain("ERR_INCIDENT_CHANGED");
  });

  test("usage: --cause needs a number or none, and not with --push", () => {
    expect(parsePostmortemArgs(["a", "--cause", "2"])).toMatchObject({ cause: 2 });
    for (const bad of [
      ["a", "--cause"],
      ["a", "--cause", "0"],
      ["a", "--cause", "2x"],
      ["a", "--push", "notion", "--parent", "p", "--cause", "1"],
    ]) {
      expect(parsePostmortemArgs(bad), bad.join(" ")).toBeUndefined();
    }
  });
});
