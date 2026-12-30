import { describe, expect, test } from "bun:test";
import { serviceTagOf } from "./service-tag.ts";

describe("serviceTagOf", () => {
  test("takes the first of the known keys, whatever its case, and no other tag", () => {
    expect(
      serviceTagOf([
        ["owner", "dana"],
        ["app", "second"],
        ["Service", "payments"],
      ]),
    ).toBe("payments");
    expect(serviceTagOf([["App.Kubernetes.io/Name", "cart"]])).toBe("cart");
    expect(serviceTagOf([["owner", "dana"]])).toBeNull();
  });

  test("skips an empty value and one that is no text, and cuts a long one", () => {
    expect(
      serviceTagOf([
        ["service", ""],
        ["application", 5],
        ["app", "a".repeat(200)],
      ]),
    ).toBe("a".repeat(128));
  });
});
