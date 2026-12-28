import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** A rule that no report calls passes its own tests and guards nothing. */
test("every rule is called by another module of the checker", () => {
  const entryPoint = join("..", "check-nimbus-invariants.ts");
  const modules = [...readdirSync(import.meta.dir), entryPoint]
    .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
    .map((name) => readFileSync(join(import.meta.dir, name), "utf8"))
    .map((text) => text.replaceAll(/^\s*\/\/.*$/gm, ""));
  const rules = modules.flatMap((home) =>
    [...home.matchAll(/^export function (check\w+|find\w+|report\w+|\w+Pins)\b/gm)].map((m) => ({
      home,
      call: `${m[1]}(`,
    })),
  );
  expect(rules.length).toBeGreaterThan(100);
  const unused = rules.filter(({ home, call }) =>
    modules.every((other) => other === home || !other.includes(call)),
  );
  expect(unused.map(({ call }) => call)).toEqual([]);
});
