// packages/gateway/src/connectors/connector-writes/iac-plan-preview.test.ts
// Phase 9.7 D2 (Task 2): the pure plan-preview renderer over `terraform show -json` output.
//
// FIXTURE PROVENANCE. No `terraform` binary is installed where this was written, so the fixtures
// are built by hand to follow HashiCorp's documented JSON output format
// (https://developer.hashicorp.com/terraform/internals/json-format): top-level `format_version`,
// `terraform_version`, `resource_changes[]` (each `address`, `mode`, `type`, `name`,
// `provider_name`, optional `action_reason`, and a `change` of `actions`, `before`, `after`,
// `after_unknown`, `before_sensitive`, `after_sensitive`), `output_changes` (name -> change) and
// `errored` / `applyable`. ASSUMED from that document, not observed: the exact spelling of
// `action_reason` values and that `applyable` is false for a plan that cannot be applied. The
// coordinator's Task 0 re-records goldens from a real terraform.
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { renderedText } from "./iac-plan-preview.ts";
import { change, plan, reason, render, SHA } from "./testing/iac-plan-preview.test-helpers.ts";

const MIXED = plan(
  [
    change("aws_s3_bucket.new", ["create"], {
      after: { bucket: "new-bucket", acl: "private" },
      after_unknown: { id: true, arn: true },
    }),
    change("aws_s3_bucket.logs", ["update"], {
      before: { acl: "private", versioning: true, tags: { a: "1" } },
      after: { acl: "public-read", versioning: true, tags: { a: "1" } },
    }),
    change("aws_instance.web", ["delete", "create"], {
      before: { ami: "ami-1", instance_type: "t3.micro" },
      after: { ami: "ami-2", instance_type: "t3.micro" },
      action_reason: "replace_because_cannot_update",
    }),
    change("aws_instance.old", ["delete"], { before: { ami: "ami-9" } }),
    change("data.aws_caller_identity.me", ["read"], {
      mode: "data",
      type: "aws_caller_identity",
      after_unknown: { account_id: true },
    }),
    change("aws_vpc.main", ["no-op"], {
      before: { cidr: "10.0.0.0/16" },
      after: { cidr: "10.0.0.0/16" },
    }),
  ],
  {
    output_changes: {
      bucket_arn: {
        actions: ["create"],
        before: null,
        after: null,
        after_unknown: true,
        before_sensitive: false,
        after_sensitive: false,
      },
      unchanged: { actions: ["no-op"], before: 1, after: 1 },
    },
  },
);

describe("renderPlanPreview: shape and order", () => {
  const p = render(MIXED);

  test("counts come first, then the version, the plan hash and the reads", () => {
    expect(p.lines.slice(0, 4)).toEqual([
      "Deletes: 1, Replaces: 1, Creates: 1, Updates: 1",
      "Terraform 1.9.5",
      `Plan SHA-256: ${SHA}`,
      "Reads: 1",
    ]);
    expect(p.counts).toEqual({ create: 1, update: 1, delete: 1, replace: 1, read: 1, move: 0 });
    expect(p.changeCount).toBe(4);
    expect(p.deleteCount).toBe(2);
  });

  test("the footer is last and states the change and delete counts", () => {
    expect(p.lines.at(-1)).toBe("End of plan: 4 changes (1 deletes, 1 replaces)");
  });

  test("lists every non-no-op change once, in plan order, and no no-op", () => {
    const aws = "registry.terraform.io/hashicorp/aws";
    expect(p.lines.filter((l) => l.startsWith("["))).toEqual([
      `[create] aws_s3_bucket.new (aws_s3_bucket, ${aws})`,
      `[update] aws_s3_bucket.logs (aws_s3_bucket, ${aws})`,
      `[replace: delete, create] aws_instance.web (aws_s3_bucket, ${aws})`,
      `[delete] aws_instance.old (aws_s3_bucket, ${aws})`,
      `[read] data.aws_caller_identity.me (aws_caller_identity, ${aws})`,
    ]);
    expect(p.text).not.toContain("aws_vpc.main");
  });

  test("an update names the attributes that differ, with scalar values, and skips equal ones", () => {
    expect(p.lines).toContain('    acl: "private" -> "public-read"');
    expect(p.text).not.toContain("versioning");
    expect(p.text).not.toContain("tags");
  });

  test("a replace shows its action_reason and its changed attributes", () => {
    const i = p.lines.indexOf("    reason: replace_because_cannot_update");
    expect(i).toBeGreaterThan(0);
    expect(p.lines).toContain('    ami: "ami-1" -> "ami-2"');
  });

  test("a create or delete shows no attribute lines; an unknown output is named, not valued", () => {
    const head = p.lines.findIndex((l) => l.startsWith("[create]"));
    expect(p.lines[head + 1]).not.toMatch(/^ {4}/u);
    expect(p.lines).toContain("Outputs:");
    expect(p.lines).toContain("  bucket_arn: create");
    expect(p.text).not.toContain("unchanged");
  });

  test("bytes and sha256 describe the text exactly, and rendering is deterministic", () => {
    expect(p.bytes).toBe(Buffer.byteLength(p.text, "utf8"));
    expect(p.sha256).toBe(createHash("sha256").update(p.text).digest("hex"));
    expect(p.text).toBe(p.lines.join("\n"));
    expect(render(MIXED).sha256).toBe(p.sha256);
  });
});

describe("renderPlanPreview: values", () => {
  test("a sensitive value never prints, on either side, whatever its type", () => {
    const hiddenValue = "masked-fixture-value";
    const p = render(
      plan([
        change("aws_db_instance.db", ["update"], {
          before: { password: hiddenValue, port: 5432, config: { token: hiddenValue } },
          after: {
            password: `${hiddenValue}-2`,
            port: 5433,
            config: { token: `${hiddenValue}-2` },
          },
          before_sensitive: { password: true, config: { token: true } },
          after_sensitive: { password: true, config: { token: true } },
        }),
      ]),
    );
    expect(p.text).not.toContain(hiddenValue);
    expect(p.lines).toContain("    password: (sensitive) -> (sensitive)");
    expect(p.lines).toContain("    config: (sensitive) -> (sensitive)");
    expect(p.lines).toContain("    port: 5432 -> 5433");
  });

  test("a wholly sensitive side (a bare true) hides every attribute of that side", () => {
    const p = render(
      plan([
        change("x.y", ["update"], {
          before: { a: "old-SECRET" },
          after: { a: "new" },
          before_sensitive: true,
          after_sensitive: {},
        }),
      ]),
    );
    expect(p.text).not.toContain("SECRET");
    expect(p.lines).toContain('    a: (sensitive) -> "new"');
  });

  test("a value known only after apply prints as such, a partly unknown object says so", () => {
    const p = render(
      plan([
        change("x.y", ["update"], {
          before: { id: "i-1", tags: { a: "1" } },
          after: { tags: { a: "1" } },
          after_unknown: { id: true, tags: { b: true } },
        }),
      ]),
    );
    expect(p.lines).toContain('    id: "i-1" -> (known after apply)');
    expect(p.lines).toContain("    tags: (object, 1 keys) -> (partly known after apply)");
  });

  test("a value over 120 characters is named by its length, not shown", () => {
    const long = "z".repeat(121);
    const p = render(
      plan([change("x.y", ["update"], { before: { a: long }, after: { a: "short" } })]),
    );
    expect(p.text).not.toContain("zzzz");
    expect(p.lines).toContain('    a: (string of 121 characters, not shown) -> "short"');
    const exact = "z".repeat(120);
    const q = render(
      plan([change("x.y", ["update"], { before: { a: exact }, after: { a: "short" } })]),
    );
    expect(q.text).toContain(`"${exact}"`);
  });

  test("objects, lists, null and absent values print as a description, never their content", () => {
    const p = render(
      plan([
        change("x.y", ["update"], {
          before: { o: { k: "SECRET-IN-OBJECT" }, l: [1, 2, 3], n: null },
          after: { o: { k: "other" }, l: [1, 2], z: true },
        }),
      ]),
    );
    expect(p.text).not.toContain("SECRET-IN-OBJECT");
    expect(p.lines).toContain("    o: (object, 1 keys) -> (object, 1 keys)");
    expect(p.lines).toContain("    l: (list, 3 items) -> (list, 2 items)");
    expect(p.lines).toContain("    n: null -> (none)");
    expect(p.lines).toContain("    z: (none) -> true");
  });

  test("a deep sensitive marker beyond the depth bound counts as sensitive (fail closed)", () => {
    let marker: unknown = true;
    for (let i = 0; i < 100; i += 1) marker = { k: marker };
    const p = render(
      plan([
        change("x.y", ["update"], {
          before: { a: "old-SECRET" },
          after: { a: "new" },
          before_sensitive: { a: marker },
        }),
      ]),
    );
    expect(p.text).not.toContain("SECRET");
  });
});

describe("renderPlanPreview: injective escaping (the D1c escapeDiffText approach)", () => {
  const BS = String.fromCharCode(92);

  test("bidi, zero-width and control characters in an address are escaped, never printed", () => {
    const p = render(
      plan([change(`aws_x.a\u202Eb\u200Bc\u0007d\u001B[31m`, ["delete"], { before: {} })]),
    );
    expect(p.text).toContain("aws_x.a\\u{202E}b\\u{200B}c\\u{0007}d\\u{001B}[31m");
    expect(
      // biome-ignore lint/suspicious/noControlCharactersInRegex: the point of the assertion
      /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200B-\u200F\u202A-\u202E\u2066-\u2069]/u.test(
        p.text,
      ),
    ).toBe(false);
  });

  test("a newline in a name cannot start a fake line", () => {
    const p = render(plan([change("a\n[delete] fake.resource", ["create"])]));
    expect(p.lines.filter((l) => l.startsWith("[delete]"))).toEqual([]);
    expect(p.text).toContain("a\\u{000A}[delete] fake.resource");
  });

  test("a literal backslash is doubled, so a typed escape cannot pass for a real one", () => {
    const real = render(plan([change("a\u202Eb", ["create"])]));
    const typed = render(plan([change(`a${BS}u{202E}b`, ["create"])]));
    expect(typed.text).not.toBe(real.text);
    expect(typed.text).toContain(`a${BS}${BS}u{202E}b`);
    expect(real.text).toContain(`a${BS}u{202E}b`);
  });

  test("a quote inside a shown value cannot close the quoted value early", () => {
    const p = render(
      plan([change("x.y", ["update"], { before: { a: 'x" -> "y' }, after: { a: "z" } })]),
    );
    expect(p.lines).toContain(`    a: "x${BS}" -> ${BS}"y" -> "z"`);
  });

  test("two different names never render the same text (spot injectivity over a small alphabet)", () => {
    const alphabet = ["a", BS, "\n", "\t", "\u202E", '"', "u", "{", "}", "0"];
    const seen = new Map<string, string>();
    const build = (n: number, prefix: string): string[] =>
      n === 0 ? [prefix] : alphabet.flatMap((c) => build(n - 1, prefix + c));
    for (const name of build(3, "")) {
      const t = render(plan([change(name, ["create"])])).text;
      const earlier = seen.get(t);
      expect(earlier === undefined || earlier === name).toBe(true);
      seen.set(t, name);
    }
  });

  test("the version, type and provider are escaped too", () => {
    const p = render(
      plan([change("a.b", ["create"], { type: "t\u202E", provider_name: "p\u200B" })], {
        terraform_version: "1.9\u202E",
      }),
    );
    expect(p.text).toContain("Terraform 1.9\\u{202E}");
    expect(p.text).toContain("(t\\u{202E}, p\\u{200B})");
  });
});

describe("renderPlanPreview: remaining edges", () => {
  test("renderedText joins lines and describes the joined text exactly", () => {
    const r = renderedText(["a", "bé"]);
    expect(r.text).toBe("a\nbé");
    expect(r.bytes).toBe(Buffer.byteLength("a\nbé", "utf8"));
    expect(r.sha256).toBe(createHash("sha256").update("a\nbé").digest("hex"));
    expect(r.lines).toEqual(["a", "bé"]);
  });

  test("a create-then-delete pair is a replace and lists both actions in order", () => {
    const p = render(
      plan([change("a.b", ["create", "delete"], { before: { x: 1 }, after: { x: 2 } })]),
    );
    expect(p.counts.replace).toBe(1);
    expect(p.text).toContain("[replace: create, delete] a.b");
    expect(p.deleteCount).toBe(1);
  });

  test("an output value that is not an object is unshowable", () => {
    expect(reason(plan([], { output_changes: { o: "create" } }))).toBe("unshowable");
  });

  test("a non-string action_reason is ignored, a string one is shown", () => {
    const withNumber = { ...change("a.b", ["update"], { before: { x: 1 }, after: { x: 2 } }) };
    withNumber["action_reason"] = 5;
    expect(render(plan([withNumber])).text).not.toContain("reason:");
    const p = render(
      plan([
        change("a.b", ["update"], { action_reason: "tainted", before: { x: 1 }, after: { x: 2 } }),
      ]),
    );
    expect(p.text).toContain("    reason: tainted");
  });

  test("an attribute only unknown after apply is listed, with an absent before side", () => {
    const p = render(
      plan([change("a.b", ["update"], { before: {}, after: {}, after_unknown: { id: true } })]),
    );
    expect(p.text).toContain("    id: (none) -> (known after apply)");
  });

  test("a partly unknown nested attribute says so; a nested marker object marks its attribute", () => {
    const p = render(
      plan([
        change("a.b", ["update"], {
          before: { tags: { a: 1 } },
          after: { tags: { a: 1 } },
          after_unknown: { tags: { b: true } },
        }),
      ]),
    );
    expect(p.text).toContain("    tags: (object, 1 keys) -> (partly known after apply)");
  });

  test("objects of equal shape are the same, arrays of unequal length differ", () => {
    const same = render(
      plan([
        change("a.b", ["update"], {
          before: { o: { a: [1, 2] }, l: [1] },
          after: { o: { a: [1, 2] }, l: [1, 2] },
        }),
      ]),
    );
    expect(same.text).toContain("    l: (list, 1 items) -> (list, 2 items)");
    expect(same.text).not.toContain("    o:");
    const keyDiff = render(
      plan([change("a.b", ["update"], { before: { o: { a: 1 } }, after: { o: { b: 1 } } })]),
    );
    expect(keyDiff.text).toContain("    o: (object, 1 keys) -> (object, 1 keys)");
  });

  test("a non-JSON value kind prints as not shown", () => {
    const p = render(
      plan([change("a.b", ["update"], { before: { v: 1 }, after: { v: BigInt(2) } })]),
    );
    expect(p.text).toContain("    v: 1 -> (value not shown)");
  });

  test("a class instance is not a plain object and is shown as not-shown", () => {
    class Odd {}
    const p = render(
      plan([change("a.b", ["update"], { before: { v: new Odd() }, after: { v: new Odd() } })]),
    );
    expect(p.text).toContain("    v: (value not shown) -> (value not shown)");
  });

  test("a null-prototype object is a plain object", () => {
    const o = Object.assign(Object.create(null) as Record<string, unknown>, { k: 1 });
    const p = render(plan([change("a.b", ["update"], { before: { v: 0 }, after: { v: o } })]));
    expect(p.text).toContain("    v: 0 -> (object, 1 keys)");
  });
});
