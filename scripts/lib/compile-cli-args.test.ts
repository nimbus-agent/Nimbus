import { expect, test } from "bun:test";

import { resolveCliBuildArgs } from "./compile-cli-args.ts";

test("no override keeps the default output and every other flag", () => {
  expect(resolveCliBuildArgs(["--minify"], "dist/nimbus")).toEqual({
    outfile: "dist/nimbus",
    rest: ["--minify"],
  });
});

test("--outfile <path> and --outfile=<path> replace the default; the last wins", () => {
  expect(resolveCliBuildArgs(["--outfile", "dist/a", "--minify"], "dist/nimbus")).toEqual({
    outfile: "dist/a",
    rest: ["--minify"],
  });
  expect(resolveCliBuildArgs(["--outfile=dist/a", "--outfile", "dist/b"], "dist/nimbus")).toEqual({
    outfile: "dist/b",
    rest: [],
  });
});

test("a trailing --outfile with no value is passed through for bun build to reject", () => {
  expect(resolveCliBuildArgs(["--outfile"], "dist/nimbus")).toEqual({
    outfile: "dist/nimbus",
    rest: ["--outfile"],
  });
});
