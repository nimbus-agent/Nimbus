import { describe, expect, test } from "bun:test";
import { parseGuardToml, parseNimbusGuardToml } from "./guard.ts";

describe("[guard]", () => {
  test("object form", () => {
    expect(parseGuardToml({ own_domains: ["acme.io"] })).toEqual({ ownDomains: ["acme.io"] });
    expect(parseGuardToml({})).toEqual({ ownDomains: [] });
    expect(parseGuardToml(undefined)).toEqual({ ownDomains: [] });
  });
  test("entries are trimmed and lower-cased; more than 64 throws", () => {
    expect(parseGuardToml({ own_domains: [" ACME.io "] })).toEqual({ ownDomains: ["acme.io"] });
    expect(() =>
      parseGuardToml({ own_domains: Array.from({ length: 65 }, () => "a.io") }),
    ).toThrow();
  });
  test("a non-string entry throws", () => {
    expect(() => parseGuardToml({ own_domains: ["a.io", 3] })).toThrow();
    expect(() => parseGuardToml({ own_domains: "a.io" })).toThrow();
  });
  test("text form", () => {
    expect(parseNimbusGuardToml('[guard]\nown_domains = ["acme.io", "acme.co.uk"]\n')).toEqual({
      ownDomains: ["acme.io", "acme.co.uk"],
    });
    expect(parseNimbusGuardToml("[other]\nx = 1\n")).toEqual({ ownDomains: [] });
    expect(() => parseNimbusGuardToml("[guard]\nown_domains = [acme.io]\n")).toThrow();
  });
  test("text form: an explicit empty list is no own domains; malformed lists still throw", () => {
    expect(parseNimbusGuardToml("[guard]\nown_domains = []\n")).toEqual({ ownDomains: [] });
    expect(parseNimbusGuardToml("[guard]\nown_domains = [ ]\n")).toEqual({ ownDomains: [] });
    expect(() => parseNimbusGuardToml("[guard]\nown_domains = [,]\n")).toThrow();
    expect(() => parseNimbusGuardToml('[guard]\nown_domains = ["a.io",]\n')).toThrow();
    const tooMany = Array.from({ length: 65 }, () => '"a.io"').join(", ");
    expect(() => parseNimbusGuardToml(`[guard]\nown_domains = [${tooMany}]\n`)).toThrow();
  });
});
