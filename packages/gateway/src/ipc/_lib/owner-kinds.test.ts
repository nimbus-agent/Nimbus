import { describe, expect, test } from "bun:test";
import {
  isOwnerReadKind,
  isOwnerWriteKind,
  OWNER_READ_BY_KIND,
  OWNER_WRITE_BY_KIND,
} from "./owner-kinds.ts";

const trueKeys = (t: Readonly<Record<string, boolean>>): string[] =>
  Object.entries(t)
    .filter(([, v]) => v)
    .map(([k]) => k)
    .sort();

describe("owner kind tables", () => {
  test("OWNER_WRITE_BY_KIND is cli and ui only", () => {
    expect(trueKeys(OWNER_WRITE_BY_KIND)).toEqual(["cli", "ui"]);
  });

  test("OWNER_READ_BY_KIND is cli, ui and editor only", () => {
    expect(trueKeys(OWNER_READ_BY_KIND)).toEqual(["cli", "editor", "ui"]);
  });

  test("the helpers read the tables", () => {
    expect(isOwnerWriteKind("editor")).toBe(false);
    expect(isOwnerWriteKind("cli")).toBe(true);
    expect(isOwnerReadKind("editor")).toBe(true);
    expect(isOwnerReadKind("unknown")).toBe(false);
  });
});
