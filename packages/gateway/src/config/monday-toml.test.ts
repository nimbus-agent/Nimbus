import { describe, expect, test } from "bun:test";
import { parseNimbusTomlMonday } from "./monday-toml.ts";

function parse(source: string) {
  const reports: string[] = [];
  const config = parseNimbusTomlMonday(source, (m) => reports.push(m));
  return { config, reports };
}

describe("[monday]", () => {
  test("reads the daily calls and each board's columns", () => {
    const { config, reports } = parse(`
[monday]
daily_calls = 500 # a number

[monday.boards."123"]
status = "status_1"
owner = "none"

[monday.boards.456]
due = "date4"

[other]
daily_calls = 1
`);
    expect(reports).toEqual([]);
    expect(config.dailyCalls).toBe(500);
    expect([...config.boards]).toEqual([
      ["123", { status: "status_1", owner: "none" }],
      ["456", { due: "date4" }],
    ]);
  });

  test.each(["0", "-1", "1.5", "200000", '"9"'])(
    "reports daily_calls = %s and leaves it out",
    (v) => {
      const { config, reports } = parse(`[monday]\ndaily_calls = ${v}\n`);
      expect(config.dailyCalls).toBeUndefined();
      expect(reports).toHaveLength(1);
    },
  );

  test("an unknown table or key changes nothing", () => {
    const { config } = parse('[monday.boards."x"]\nstatus = "a"\n[monday]\nother = 1\n');
    expect(config.boards.size).toBe(0);
    expect(config.dailyCalls).toBeUndefined();
  });
});
