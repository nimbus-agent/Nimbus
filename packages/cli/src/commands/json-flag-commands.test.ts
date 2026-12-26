import { expect, test } from "bun:test";

import { parseAdminArgs } from "./admin.ts";
import { parsePolicyArgs } from "./policy.ts";

test("admin and policy take --json where the output is JSON, and refuse it elsewhere", () => {
  expect(parseAdminArgs(["--json"])).toEqual({ kind: "status" });
  expect(parseAdminArgs(["status", "--json"])).toEqual({ kind: "status" });
  expect(() => parseAdminArgs(["token", "--json"])).toThrow(/admin status/);

  expect(parsePolicyArgs(["--json"])).toEqual({ kind: "show" });
  expect(parsePolicyArgs(["verify", "--json"])).toEqual({ kind: "verify" });
  expect(parsePolicyArgs(["sign", "--json", "p.toml"])).toEqual({
    kind: "sign",
    file: "p.toml",
    json: true,
  });
  expect(parsePolicyArgs(["sign", "p.toml"])).toEqual({ kind: "sign", file: "p.toml" });
  expect(() => parsePolicyArgs(["freeze", "--json"])).toThrow(/no --json/);
});
