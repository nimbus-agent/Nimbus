import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../structure-audit/lib.ts";
import { type SonarGateDeps, sonarGate } from "./sonar-gate.ts";

const TASK = "https://sonarcloud.io/api/ce/task?id=T1";
const REPORT = `projectKey=nimbus\nceTaskId=T1\nceTaskUrl=${TASK}\n`;
const DONE = JSON.stringify({ task: { status: "SUCCESS", analysisId: "A 1" } });
const verdict = (status: string): string =>
  JSON.stringify({
    projectStatus: {
      status,
      conditions: [
        { status: "OK", metricKey: "new_bugs" },
        {
          status: "ERROR",
          metricKey: "new_coverage",
          comparator: "LT",
          errorThreshold: "80",
          actualValue: "71.5",
        },
      ],
    },
  });
/** What SonarCloud sent on 2026-12-30 in place of the verdict. */
const PAGE = "<html><body>502 Bad Gateway</body></html>";

/** Each address answers with its texts in turn, the last one for good. An Error stands for a lost connection. */
async function gate(tasks: (string | Error)[], verdicts: (string | Error)[], report?: string) {
  const asked: string[] = [];
  const next = (list: (string | Error)[]) => (list.length > 1 ? list.shift() : list[0]);
  const deps: SonarGateDeps = {
    report: report === undefined ? REPORT : report === "" ? null : report,
    scanOutcome: "failure",
    get: async (url) => {
      asked.push(url);
      const answer = next(url === TASK ? tasks : verdicts) ?? "";
      if (answer instanceof Error) throw answer;
      return answer;
    },
    sleep: async () => {},
  };
  const { exitCode, lines } = await sonarGate(deps);
  return { exitCode, text: lines.join("\n"), asked };
}

describe("the verdict", () => {
  test("OK passes", async () => {
    const r = await gate([DONE], [verdict("OK")]);
    expect(r).toMatchObject({ exitCode: 0, text: "::notice::SonarQube quality gate passed." });
    expect(r.asked.at(-1)).toEndWith("/api/qualitygates/project_status?analysisId=A%201");
  });

  test("ERROR fails and names the conditions that did", async () => {
    const r = await gate([DONE], [verdict("ERROR")]);
    expect(r.exitCode).toBe(1);
    expect(r.text).toContain("FAILED: new_coverage actual=71.5 LT 80");
    expect(r.text).not.toContain("new_bugs");
    expect(r.text).toContain("::error::");
  });

  test.each([
    ["a page that is no JSON", PAGE],
    ["a lost connection", new Error("socket hang up")],
    ["an answer without a verdict", "{}"],
  ])("%s is asked again, and a verdict that comes then counts", async (_name, first) => {
    expect((await gate([DONE], [first, verdict("ERROR")])).exitCode).toBe(1);
    expect((await gate([DONE], [first, verdict("OK")])).text).toContain("passed");
  });

  test("none after five tries passes with a warning: the server's fault, not the change's", async () => {
    const r = await gate([DONE], [PAGE]);
    expect(r.exitCode).toBe(0);
    expect(r.text).toStartWith("::warning::");
    expect(r.asked).toHaveLength(6);
  });
});

describe("the analysis", () => {
  test("is waited for, through pages that are no JSON too", async () => {
    const pending = JSON.stringify({ task: { status: "PENDING" } });
    const r = await gate([pending, PAGE, new Error("reset"), DONE], [verdict("ERROR")]);
    expect(r.exitCode).toBe(1);
  });

  test.each(["FAILED", "CANCELED"])("%s on the server passes with a warning", async (status) => {
    const r = await gate([JSON.stringify({ task: { status } })], []);
    expect(r).toMatchObject({ exitCode: 0 });
    expect(r.text).toContain(status);
    expect(r.asked).toHaveLength(1);
  });

  test("one that never ends passes with a warning after forty looks", async () => {
    const r = await gate([PAGE], []);
    expect(r.exitCode).toBe(0);
    expect(r.asked).toHaveLength(40);
  });

  test("no report, or one without an address, fails: nothing was scored", async () => {
    const none = await gate([], [], "");
    expect(none.exitCode).toBe(1);
    expect(none.text).toContain("scan step outcome: failure");
    expect((await gate([], [], "projectKey=nimbus\n")).exitCode).toBe(1);
  });
});

test("the workflow runs this script as its enforced gate", () => {
  const suite = readFileSync(join(REPO_ROOT, ".github/workflows/_test-suite.yml"), "utf8");
  const step = suite.slice(suite.indexOf("- name: SonarQube quality gate (enforced)"));
  const body = step.slice(0, step.indexOf("\n      - name:", 10));
  expect(body).toContain("run: bun scripts/ci/sonar-gate.ts");
  expect(body).toContain("secrets.SONAR_TOKEN");
  expect(body).not.toContain("continue-on-error");
});
