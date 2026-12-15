import { describe, expect, test } from "bun:test";

import type { PdfHostEntry } from "../../config/clips-toml.ts";
import { checkAddresses, planHop } from "./pdf-hop.ts";

const NONE: readonly PdfHostEntry[] = [];
const LISTED: readonly PdfHostEntry[] = [
  { host: "pub.example" },
  { host: "wiki.corp.example", port: 8443 },
  { host: "fd00::12" },
];

function plan(raw: string, hosts: readonly PdfHostEntry[] = NONE, startListed = true) {
  return planHop(new URL(raw), hosts, startListed);
}

describe("planHop", () => {
  test("http to an unlisted host is refused", () => {
    expect(plan("http://pub.example/a.pdf")).toEqual({ refuse: "host_not_allowed" });
  });

  test("http to a listed host is planned on port 80", () => {
    const p = plan("http://pub.example/a.pdf", LISTED);
    expect(p).toMatchObject({ host: "pub.example", port: 80, listed: true });
    expect(p).toHaveProperty("destination", "pub.example");
  });

  test("https to an unlisted host is planned on 443, unlisted", () => {
    expect(plan("https://pub.example/a.pdf")).toMatchObject({
      host: "pub.example",
      port: 443,
      listed: false,
      destination: "pub.example",
    });
  });

  test("userinfo is refused, even for a listed host", () => {
    expect(plan("https://u:p@pub.example/", LISTED)).toEqual({ refuse: "host_not_allowed" });
    expect(plan("https://u@pub.example/", LISTED)).toEqual({ refuse: "host_not_allowed" });
  });

  test("an unlisted host on a non-default port is refused", () => {
    expect(plan("https://pub.example:8443/")).toEqual({ refuse: "host_not_allowed" });
  });

  test("an explicit default port is the default port", () => {
    expect(plan("https://pub.example:443/")).toMatchObject({
      port: 443,
      destination: "pub.example",
    });
  });

  test("a listed host:port allows that port only", () => {
    expect(plan("https://wiki.corp.example:8443/", LISTED)).toMatchObject({
      port: 8443,
      listed: true,
      destination: "wiki.corp.example:8443",
    });
    // The bare host is not the listed :8443 entry: unlisted, and the default port is fine.
    expect(plan("https://wiki.corp.example/", LISTED)).toMatchObject({ listed: false });
    expect(plan("http://wiki.corp.example:8443/", LISTED)).toMatchObject({ listed: true });
    expect(plan("http://wiki.corp.example/", LISTED)).toEqual({ refuse: "host_not_allowed" });
    expect(plan("https://wiki.corp.example:9000/", LISTED)).toEqual({ refuse: "host_not_allowed" });
  });

  test("a bare listed host allows the default port only", () => {
    expect(plan("https://pub.example/", LISTED)).toMatchObject({ port: 443, listed: true });
    expect(plan("https://pub.example:8443/", LISTED)).toEqual({ refuse: "host_not_allowed" });
    expect(plan("http://pub.example:443/", LISTED)).toEqual({ refuse: "host_not_allowed" });
  });

  test("a hostname ending in a dot is refused, listed or not", () => {
    expect(plan("https://pub.example./")).toEqual({ refuse: "host_not_allowed" });
    expect(plan("https://pub.example./", LISTED)).toEqual({ refuse: "host_not_allowed" });
  });

  test("a scheme other than http/https is refused", () => {
    expect(plan("ftp://pub.example/a.pdf", LISTED)).toEqual({ refuse: "host_not_allowed" });
    expect(plan("file:///etc/passwd", LISTED)).toEqual({ refuse: "host_not_allowed" });
  });

  test("an IPv6 literal is unbracketed in host and bracketed in destination", () => {
    expect(plan("http://[fd00::12]/x.pdf", LISTED)).toMatchObject({
      host: "fd00::12",
      listed: true,
      destination: "[fd00::12]",
    });
  });

  test("startListed=false never lists a hop, and its private address is then refused", () => {
    const p = plan("https://pub.example/", LISTED, false);
    expect(p).toMatchObject({ listed: false });
    expect(checkAddresses(["10.0.0.1"], false)).toBe("host_not_allowed");
    // And plain http to a listed host is refused when the chain did not start listed.
    expect(plan("http://pub.example/", LISTED, false)).toEqual({ refuse: "host_not_allowed" });
  });
});

describe("checkAddresses", () => {
  test("unlisted: one non-public address among public ones refuses", () => {
    expect(checkAddresses(["8.8.8.8", "10.0.0.1"], false)).toBe("host_not_allowed");
  });

  test("unlisted: all public passes", () => {
    expect(checkAddresses(["8.8.8.8", "2606:4700::1111"], false)).toBe("ok");
  });

  test("listed: private passes", () => {
    expect(checkAddresses(["10.0.0.1"], true)).toBe("ok");
    expect(checkAddresses(["fd00::12", "8.8.8.8"], true)).toBe("ok");
  });

  test("listed: any local address refuses", () => {
    expect(checkAddresses(["127.0.0.1"], true)).toBe("host_not_allowed");
    expect(checkAddresses(["10.0.0.1", "169.254.169.254"], true)).toBe("host_not_allowed");
    expect(checkAddresses(["224.0.0.1"], true)).toBe("host_not_allowed");
    expect(checkAddresses(["fe80::1%eth0"], true)).toBe("host_not_allowed");
    expect(checkAddresses(["::ffff:7f00:1"], true)).toBe("host_not_allowed");
  });

  test("an empty answer fails closed", () => {
    expect(checkAddresses([], false)).toBe("host_not_allowed");
    expect(checkAddresses([], true)).toBe("host_not_allowed");
  });
});
