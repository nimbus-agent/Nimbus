import { expect, test } from "bun:test";

import { safeBase } from "./safe-base-url.ts";

test("https anywhere, http only to this machine", () => {
  expect(safeBase("https://backstage.example/")).toEqual({
    root: "https://backstage.example",
    host: "backstage.example",
  });
  expect(safeBase("http://localhost:7007")).toEqual({
    root: "http://localhost:7007",
    host: "localhost:7007",
  });
  expect(safeBase("http://127.0.0.1:7007")?.host).toBe("127.0.0.1:7007");
  expect(safeBase("http://backstage.example")).toBeNull();
  expect(safeBase("ftp://backstage.example")).toBeNull();
  expect(safeBase("not a url")).toBeNull();
});

test("userinfo, a query or a fragment is refused", () => {
  expect(safeBase("https://user:pw@backstage.example")).toBeNull();
  expect(safeBase("https://backstage.example/?token=x")).toBeNull();
  expect(safeBase("https://backstage.example/#x")).toBeNull();
});
