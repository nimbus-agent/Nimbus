import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  HIDDEN_FLAG,
  newRequest,
  PROGRESS_PHASES,
  PROGRESS_PREFIX,
  parseProgress,
  REQUEST_FILE,
  UPDATE_REQUESTED_FLAG,
} from "../../packages/cli/src/update/desktop-request.ts";
import { REPO_ROOT } from "../structure-audit/lib.ts";

/**
 * `nimbus update` in a desktop install reaches the app through two files and two flags, named in two
 * languages. A rename on one side would leave the terminal waiting for an app that never looks.
 */
const src = join(REPO_ROOT, "packages", "ui", "src-tauri", "src");
const read = (name: string): string => readFileSync(join(src, name), "utf8");
const request = read("update_request.rs");

/** The field names of a Rust struct, as serde writes them in camelCase. */
function fields(struct: string): string[] {
  const body = request.split(`pub struct ${struct} {`)[1]?.split("\n}")[0] ?? "";
  return [...body.matchAll(/^ {4}pub (\w+):/gm)].map((m) =>
    (m[1] ?? "").replace(/_(\w)/g, (_, c: string) => c.toUpperCase()),
  );
}

describe("the terminal and the app name the update request alike", () => {
  test("the flags", () => {
    expect(request).toContain(`UPDATE_REQUESTED_FLAG: &str = "${UPDATE_REQUESTED_FLAG}";`);
    expect(read("window_life.rs")).toContain(`HIDDEN_FLAG: &str = "${HIDDEN_FLAG}";`);
  });

  test("the files", () => {
    expect(request).toContain(`REQUEST_FILE: &str = "${REQUEST_FILE}";`);
    expect(request).toContain(`PROGRESS_PREFIX: &str = "${PROGRESS_PREFIX}";`);
  });

  test("the request's fields: a version, and no URL, path or key", () => {
    expect(fields("UpdateRequest")).toEqual(["id", "version", "requestedAt"]);
    expect(Object.keys(newRequest("1.2.3", 0))).toEqual(fields("UpdateRequest"));
  });

  test("the progress fields and phases", () => {
    expect(fields("Progress")).toEqual(["id", "phase", "percent", "error", "at"]);
    const body = request.split("pub enum Phase {")[1]?.split("\n}")[0] ?? "";
    const phases = [...body.matchAll(/^ {4}(\w+),$/gm)].map((m) => (m[1] ?? "").toLowerCase());
    expect(phases).toEqual([...PROGRESS_PHASES]);
    const text = JSON.stringify({ id: "x", phase: "failed", error: "e", at: 1 });
    expect(parseProgress(text, "x")).toMatchObject({ phase: "failed", error: "e" });
  });

  test("the request is installed by the function behind the Settings button", () => {
    expect(read("update_request_run.rs")).toContain(
      "install_offer(app, slot, update, Some(reporter)).await",
    );
    expect(read("desktop_update_run.rs")).toContain(
      "install_offer(&app, guard, update, None).await",
    );
  });
});
