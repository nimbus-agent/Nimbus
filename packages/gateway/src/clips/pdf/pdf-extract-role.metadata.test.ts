import { describe, expect, test } from "bun:test";
import type { getDocumentProxy } from "unpdf";

import { extractPdfText } from "./pdf-extract-role.ts";

const OPTS = { maxPages: 10, maxChars: 1000 } as const;

/** One page of text, with the metadata read the case gives. */
function loader(getMetadata: () => Promise<unknown>): typeof getDocumentProxy {
  const page = {
    getTextContent: async () => ({ items: [null, "x", { str: "body" }] }),
    cleanup: () => {},
  };
  return (async () => ({
    numPages: 1,
    getPage: async () => page,
    getMetadata,
    loadingTask: { destroy: () => Promise.reject(new Error("already destroyed")) },
  })) as unknown as typeof getDocumentProxy;
}

describe("extractPdfText when the document misbehaves", () => {
  test.each([
    ["the metadata read fails", () => Promise.reject(new Error("bad xref"))],
    ["there is no info block", async () => ({})],
    ["the title is not text", async () => ({ info: { Title: 42 } })],
    ["the title is blank", async () => ({ info: { Title: " \u0007 " } })],
  ])("%s: the text survives without a title", async (_name, getMetadata) => {
    expect(await extractPdfText(new Uint8Array(), OPTS, loader(getMetadata))).toEqual({
      text: "body",
      numPages: 1,
      pagesRead: 1,
      stoppedEarly: false,
    });
  });
});
