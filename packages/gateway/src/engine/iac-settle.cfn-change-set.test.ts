import { describe, expect, test } from "bun:test";
import { installedConnectorSource } from "../connectors/testing/installed-connector-source.ts";
import { expectLinearGrowth, GROWTH_TEST_TIMEOUT_MS } from "../testing/linear-growth.ts";
import { type BoundWriteCapabilities, settleCfnChangeSet } from "./iac-settle.ts";
import { PREPARE_REFUSALS, PrepareRefusedError } from "./prepare-step.ts";
import { setupIacSettleTests, sha } from "./testing/iac-settle.test-helpers.ts";

setupIacSettleTests();

// ---------------------------------------------------------------------------------------------
// CloudFormation

const TEMPLATE = '{"Resources":{"B":{"Type":"AWS::S3::Bucket"}}}';
const T_SHA = sha(TEMPLATE);
const NAME = `nimbus-${T_SHA}-0123456789ab`;
const ARN = `arn:aws:cloudformation:eu-west-1:123456789012:changeSet/${NAME}/11111111-2222-3333-4444-555555555555`;
const CHANGE = {
  action: "Add",
  logicalId: "B",
  resourceType: "AWS::S3::Bucket",
  replacement: "False",
  scope: [] as string[],
};

/** The shape connectors/iac/src/tools.ts `changeSetCreate` replies with (pinned against its source below). */
function cfnReply(over: Record<string, unknown> = {}) {
  return {
    changeSetId: ARN,
    changeSetName: NAME,
    stackId: "arn:aws:cloudformation:eu-west-1:123456789012:stack/app/aaaa",
    stackName: "app",
    changeSetType: "UPDATE",
    templateSha256: T_SHA,
    capabilities: [] as string[],
    changes: [CHANGE],
    ...over,
  };
}

const cfnInput = (over: Record<string, unknown> = {}) => ({
  stackName: "app",
  templateBody: TEMPLATE,
  ...over,
});

function cfnRefusal(reply: unknown, input: Record<string, unknown> = cfnInput()): string {
  try {
    settleCfnChangeSet({ input, reply });
  } catch (e) {
    if (e instanceof PrepareRefusedError) return e.reason;
    throw e;
  }
  throw new Error("expected a PrepareRefusedError");
}

describe("settleCfnChangeSet", () => {
  test("a consistent reply binds exactly the change set ARN and shows the stack, account, region and template", () => {
    const out = settleCfnChangeSet({ input: cfnInput(), reply: cfnReply() });
    expect(out.values).toEqual({ changeSetId: ARN });
    expect(out.fields.map((f) => f.label)).toEqual([
      "Stack",
      "Account / Region",
      "Change set type",
      "Capabilities",
      "Template",
      "Changes",
    ]);
    expect(out.fields.find((f) => f.label === "Account / Region")?.value).toBe(
      "123456789012 / eu-west-1",
    );
    expect(out.fields.find((f) => f.label === "Capabilities")?.value).toBe("(none)");
    expect(out.fields.find((f) => f.label === "Template")?.value).toBe(
      `${String(Buffer.byteLength(TEMPLATE))} bytes, sha256 ${T_SHA.slice(0, 16)}`,
    );
    expect(out.plan?.lines.at(-1)).toBe(
      "End of change set: 1 changes (0 removals or replacements)",
    );
    expect(out.plan?.sha256).toBe(sha(out.plan?.text ?? ""));
  });

  test("removals and replacements are listed first", () => {
    const changes = [
      { ...CHANGE, logicalId: "Add1" },
      { ...CHANGE, action: "Modify", logicalId: "Rep", replacement: "True" },
      { ...CHANGE, action: "Remove", logicalId: "Gone" },
      {
        ...CHANGE,
        action: "Modify",
        logicalId: "Mod",
        replacement: "False",
        scope: ["Properties"],
      },
    ];
    const out = settleCfnChangeSet({ input: cfnInput(), reply: cfnReply({ changes }) });
    const heads = (out.plan?.lines ?? []).filter((l) => l.startsWith("["));
    expect(heads.map((l) => l.split(" ")[1])).toEqual(["Rep", "Gone", "Add1", "Mod"]);
    expect(out.plan?.lines.at(-1)).toBe(
      "End of change set: 4 changes (2 removals or replacements)",
    );
  });

  test("capabilities are compared as a set and shown", () => {
    const caps = ["CAPABILITY_NAMED_IAM", "CAPABILITY_IAM"];
    const out = settleCfnChangeSet({
      input: cfnInput({ capabilities: ["CAPABILITY_IAM", "CAPABILITY_NAMED_IAM"] }),
      reply: cfnReply({ capabilities: caps }),
    });
    expect(out.fields.find((f) => f.label === "Capabilities")?.value).toBe(
      "CAPABILITY_IAM, CAPABILITY_NAMED_IAM",
    );
  });

  test.each([
    ["a different stack", cfnReply({ stackName: "other" })],
    ["a different template hash", cfnReply({ templateSha256: sha("another template") })],
    [
      "a change set name that carries another hash",
      cfnReply({ changeSetName: `nimbus-${sha("x")}-0123456789ab` }),
    ],
    ["a change set name with a short suffix", cfnReply({ changeSetName: `nimbus-${T_SHA}-0123` })],
    [
      "a change set name with an upper-case suffix",
      cfnReply({ changeSetName: `nimbus-${T_SHA}-0123456789AB` }),
    ],
    ["a change set name that is not nimbus-made", cfnReply({ changeSetName: "prod-hotfix" })],
    [
      "an ARN whose name segment differs from the name",
      cfnReply({
        changeSetId: `arn:aws:cloudformation:eu-west-1:123456789012:changeSet/nimbus-${T_SHA}-ffffffffffff/11111111-2222-3333-4444-555555555555`,
      }),
    ],
    ["an ARN that is not a change set ARN", cfnReply({ changeSetId: "arn:aws:s3:::bucket" })],
    ["a file:// id", cfnReply({ changeSetId: "file:///etc/passwd" })],
    ["a missing change set id", cfnReply({ changeSetId: undefined })],
    ["an extra capability", cfnReply({ capabilities: ["CAPABILITY_IAM"] })],
    ["a repeated capability", cfnReply({ capabilities: ["CAPABILITY_IAM", "CAPABILITY_IAM"] })],
    ["capabilities that are not a list", cfnReply({ capabilities: "none" })],
    ["a change set type that is neither", cfnReply({ changeSetType: "IMPORT" })],
    ["a template hash that is not a string", cfnReply({ templateSha256: 1 })],
  ])("%s -> unbound", (_name, reply) => {
    expect(cfnRefusal(reply)).toBe(PREPARE_REFUSALS.unbound);
  });

  test.each([
    ["another template's hash", `nimbus-${sha("x")}-0123456789ab`],
    ["a short suffix", `nimbus-${T_SHA}-0123`],
    ["a name that is not nimbus-made", "prod-hotfix"],
  ])(
    "a change set name AND ARN that agree but do not carry this template's hash (%s) -> unbound",
    (_n, name) => {
      const id = `arn:aws:cloudformation:eu-west-1:123456789012:changeSet/${name}/11111111-2222-3333-4444-555555555555`;
      expect(cfnRefusal(cfnReply({ changeSetName: name, changeSetId: id }))).toBe(
        PREPARE_REFUSALS.unbound,
      );
    },
  );

  test("a missing capability (input asks for one, the reply has none) -> unbound", () => {
    expect(cfnRefusal(cfnReply(), cfnInput({ capabilities: ["CAPABILITY_AUTO_EXPAND"] }))).toBe(
      PREPARE_REFUSALS.unbound,
    );
  });

  test("a reply that is not an object -> unbound", () => {
    for (const r of [null, "x", 1, [], undefined])
      expect(cfnRefusal(r)).toBe(PREPARE_REFUSALS.unbound);
  });

  test("an input with a non-string stack name or template -> unbound (the gate refused it earlier; defence in depth)", () => {
    expect(cfnRefusal(cfnReply(), { stackName: 1, templateBody: TEMPLATE })).toBe(
      PREPARE_REFUSALS.unbound,
    );
    expect(cfnRefusal(cfnReply(), { stackName: "app", templateBody: 1 })).toBe(
      PREPARE_REFUSALS.unbound,
    );
  });

  test("the template hash is of the UTF-8 bytes", () => {
    const tpl = "# café\n{}";
    const name = `nimbus-${sha(tpl)}-0123456789ab`;
    const arn = `arn:aws:cloudformation:us-east-1:123456789012:changeSet/${name}/11111111-2222-3333-4444-555555555555`;
    const out = settleCfnChangeSet({
      input: cfnInput({ templateBody: tpl }),
      reply: cfnReply({ templateSha256: sha(tpl), changeSetName: name, changeSetId: arn }),
    });
    expect(out.values["changeSetId"]).toBe(arn);
  });

  test.each([
    ["more than 500 changes", cfnReply({ changes: Array.from({ length: 501 }, () => CHANGE) })],
    ["changes not a list", cfnReply({ changes: {} })],
    ["a change that is not an object", cfnReply({ changes: ["x"] })],
    ["a change with no logicalId", cfnReply({ changes: [{ ...CHANGE, logicalId: undefined }] })],
    ["a change with a numeric action", cfnReply({ changes: [{ ...CHANGE, action: 1 }] })],
    [
      "a change whose scope is not a list",
      cfnReply({ changes: [{ ...CHANGE, scope: "Properties" }] }),
    ],
    ["a change whose scope holds a number", cfnReply({ changes: [{ ...CHANGE, scope: [1] }] })],
    [
      "a change with a non-string physicalId",
      cfnReply({ changes: [{ ...CHANGE, physicalId: 5 }] }),
    ],
  ])("%s -> unshowable", (_name, reply) => {
    expect(cfnRefusal(reply)).toBe(PREPARE_REFUSALS.unshowable);
  });

  test("500 changes are accepted; a change set whose text is over the cap is refused diffTooLarge", () => {
    expect(
      settleCfnChangeSet({
        input: cfnInput(),
        reply: cfnReply({ changes: Array.from({ length: 500 }, () => CHANGE) }),
      }).fields.find((f) => f.label === "Changes")?.value,
    ).toBe("500");
    const fat = Array.from({ length: 500 }, (_, i) => ({
      ...CHANGE,
      logicalId: `${"L".repeat(200)}${String(i)}`,
    }));
    expect(cfnRefusal(cfnReply({ changes: fat }))).toBe(PREPARE_REFUSALS.diffTooLarge);
  });

  test("bidi, control and newline characters in a change are escaped injectively", () => {
    const evil = { ...CHANGE, logicalId: `A\u202EB\n[Remove] Fake`, physicalId: `p\u200B` };
    const out = settleCfnChangeSet({ input: cfnInput(), reply: cfnReply({ changes: [evil] }) });
    const text = out.plan?.text ?? "";
    expect(text).toContain("A\\u{202E}B\\u{000A}[Remove] Fake");
    expect(text).toContain("p\\u{200B}");
    expect((out.plan?.lines ?? []).filter((l) => l.startsWith("[Remove]"))).toEqual([]);
  });

  test("forged extra fields in the reply are ignored", () => {
    const out = settleCfnChangeSet({
      input: cfnInput(),
      reply: cfnReply({
        changeSetIdOverride: "arn:evil",
        values: { changeSetId: "arn:evil" },
        planSha256: "f".repeat(64),
      }),
    });
    expect(out.values).toEqual({ changeSetId: ARN });
    expect(JSON.stringify(out)).not.toContain("evil");
  });

  test("cleanup is a no-op (the discard of an unused change set is the gate's step)", async () => {
    await expect(
      settleCfnChangeSet({ input: cfnInput(), reply: cfnReply() }).cleanup(),
    ).resolves.toBeUndefined();
  });

  test(
    "the change text costs linear time in the size of the change list",
    () => {
      expectLinearGrowth({
        sizes: [25_000, 50_000, 100_000, 200_000],
        repeats: 1,
        perSizeCeilingMs: 3000,
        makeCall: (n) => {
          // one change whose logical id is n escapable characters; the cap is lifted for the timing
          const evil = { ...CHANGE, logicalId: `\u202E\n`.repeat(Math.ceil(n / 2)).slice(0, n) };
          const reply = cfnReply({ changes: [evil] });
          return () => {
            settleCfnChangeSet({ input: cfnInput(), reply }, { maxRenderedBytes: 1_000_000_000 });
          };
        },
      });
    },
    GROWTH_TEST_TIMEOUT_MS,
  );
});

describe("the connector's writers (source pins, so the fixtures cannot drift from them)", () => {
  const src = installedConnectorSource("iac");

  test("the Terraform plan reply is {planId, planFile, planSha256, hasChanges: code === 2}", () => {
    expect(src).toContain("jsonResult({ planId, planFile, planSha256, hasChanges: r.code === 2 })");
    expect(src).toContain('randomBytes(16).toString("hex")');
    expect(src).toContain('const PLAN_NAME = "plan.tfplan"');
    expect(src).toContain('const DESTROY_PLAN_NAME = "destroy.tfplan"');
    expect(src).toContain('const REFRESH_PLAN_NAME = "refresh.tfplan"');
    expect(src).toContain("const planFile = join(planDir, PLAN_FILE_OF_MODE[mode])");
  });

  test("the change set reply carries exactly the keys the CFN settler cross-checks", () => {
    // The reply that carries the template's hash (the read of a change set has one of its own).
    const m = [...src.matchAll(/const reply = \{([^}]*)\};/gu)].find((x) =>
      (x[1] ?? "").includes("templateSha256"),
    );
    const keys = (m?.[1] ?? "")
      .split(",")
      .map((k) => k.trim().split(":")[0]?.trim())
      .filter((k) => k !== undefined && k !== "");
    expect(keys).toEqual([
      "changeSetId",
      "changeSetName",
      "stackId",
      "stackName",
      "changeSetType",
      "templateSha256",
      "capabilities",
      "changes",
    ]);
    expect(Object.keys(cfnReply())).toEqual(keys as string[]);
  });

  test("the change set name is nimbus-<template sha256>-<12 hex> and the ARN regex has the name as its second segment", () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the connector source text, searched for literally
    expect(src).toContain('`nimbus-${templateSha256}-${randomBytes(6).toString("hex")}`');
    expect(src).toContain('arn.split("/")[1]');
    expect(src).toContain(
      "/^arn:aws[a-z-]*:cloudformation:[a-z0-9-]+:\\d{12}:changeSet\\/[A-Za-z][-A-Za-z0-9]{0,127}\\/[0-9a-f-]{36}$/",
    );
  });

  test("a change row is {action, logicalId, physicalId?, resourceType, replacement, scope}", () => {
    expect(src).toContain('action: str(c["Action"]) ?? "unknown"');
    expect(src).toContain('logicalId: str(c["LogicalResourceId"]) ?? ""');
    expect(src).toContain('scope: strings(c["Scope"])');
    expect(src).toContain("row.physicalId = physical");
  });

  test("show -json replies {planJson, planSha256} (planJson the raw text)", () => {
    expect(src).toContain("jsonResult({ planJson: r.stdout, planSha256 })");
  });
});

describe("BoundWriteCapabilities (type only here; the dispatcher and the gate wire it later)", () => {
  test("is satisfiable by an object with settle and preflight", () => {
    const caps: BoundWriteCapabilities = {
      settle: () => Promise.reject(new Error("unused")),
      preflight: () =>
        Promise.resolve({
          ok: false,
          reason: "iac: the working directory is not an approved directory",
        }),
    };
    expect(typeof caps.settle).toBe("function");
    expect(typeof caps.preflight).toBe("function");
  });
});
