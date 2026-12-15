import { describe, expect, test } from "bun:test";
import type { FileEntry } from "./_shared.ts";
import { checkClipFetchAppenderConfinement } from "./clip-fetch-egress.ts";

const file = (relPath: string, contents: string): FileEntry => ({ relPath, contents });
const APPENDER = "packages/gateway/src/egress/clip-fetch-egress.ts";
const FETCHER = "packages/gateway/src/clips/pdf/pdf-fetch.ts";
const OTHER = "packages/gateway/src/clips/pdf/clip-pdf-service.ts";

describe("D22 (clip-fetch): recordClipFetchEgress is named only by its appender and the fetcher", () => {
  test("the control: the appender and the fetcher are clean", () => {
    expect(
      checkClipFetchAppenderConfinement([
        file(APPENDER, "export function recordClipFetchEgress() {}"),
        file(FETCHER, "recordClipFetchEgress(db, { label, now });"),
      ]),
    ).toEqual([]);
  });

  test("FAILS when another file names it; a comment or a test file does not count", () => {
    const v = checkClipFetchAppenderConfinement([file(OTHER, "recordClipFetchEgress(db, x);")]);
    expect(v.map((e) => [e.rule, e.file, e.line])).toEqual([
      ["clip-fetch-appender-confined", OTHER, 1],
    ]);
    expect(checkClipFetchAppenderConfinement([file(OTHER, "// recordClipFetchEgress")])).toEqual(
      [],
    );
    expect(
      checkClipFetchAppenderConfinement([
        file(`${OTHER.slice(0, -3)}.test.ts`, "recordClipFetchEgress();"),
      ]),
    ).toEqual([]);
  });
});
