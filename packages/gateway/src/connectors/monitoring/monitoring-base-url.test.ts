import { expect, test } from "bun:test";
import { monitoringBase } from "./monitoring-base-url.ts";

test.each([
  ["https://p.example", true, "https://p.example", true],
  ["https://p.example/prometheus/", false, "https://p.example/prometheus", true],
  ["http://localhost:9090", true, "http://localhost:9090", true],
  ["http://127.0.0.1:9090/", true, "http://127.0.0.1:9090", true],
  ["http://10.0.0.5:9090", false, "http://10.0.0.5:9090", false],
  ["HTTP://prom.lan/base/", false, "HTTP://prom.lan/base", false],
])("%s (secret: %p) is usable", (raw, hasSecret, root, encrypted) => {
  expect(monitoringBase(raw, hasSecret)).toEqual({ kind: "ok", root, encrypted });
});

test.each(["http://10.0.0.5:9090", "HTTP://prom.lan"])(
  "%s with a secret is refused: the secret would travel in the open",
  (raw) => {
    expect(monitoringBase(raw, true)).toEqual({ kind: "http_with_secret" });
  },
);

test.each([
  "http://u:p@10.0.0.5",
  "http://10.0.0.5/?a",
  "http://10.0.0.5/#a",
  "https://u:p@p.example",
  "ftp://x",
  "httpx://p.example",
  "prom.lan:9090",
  "",
])("%p is no usable address, with or without a secret", (raw) => {
  expect(monitoringBase(raw, false)).toEqual({ kind: "invalid" });
  expect(monitoringBase(raw, true)).toEqual({ kind: "invalid" });
});
