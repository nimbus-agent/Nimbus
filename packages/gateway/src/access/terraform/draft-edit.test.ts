import { describe, expect, test } from "bun:test";
import { policyDocumentHash } from "../../iam-policy/canonical.ts";
import { type RemovedEntry, withoutEntries } from "./edit.ts";
import { findPolicy, type SourceFile, type WantedPolicy } from "./find.ts";
import { plainValue } from "./literal.ts";

const MANAGED: WantedPolicy = { name: "deploy", holder: undefined };
const tf = (text: string, path = "iam.tf"): SourceFile => ({ path, text });

function edited(text: string, removed: readonly RemovedEntry[], wanted = MANAGED): string {
  const files = [tf(text)];
  return withoutEntries(findPolicy(files, wanted), removed, files, wanted);
}

const reason = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    return (error as Error).message;
  }
  return "no refusal";
};

const FILE = `# Who may deploy. "quoted" { and a brace
locals {
  names = [for n in var.names : "x-\${n}-\${join(",", ["a", "}"])}"]
}

resource "aws_iam_policy" "deploy" {
  name        = "deploy"
  description = <<-TEXT
    Any text, with a } brace.
    TEXT
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "s3:GetObject", # read
          "s3:PutObject",
          "sqs:SendMessage"
        ]
        Resource = "arn:aws:s3:::acme/$\${aws:username}/*"
      },
      {
        Effect   = "Allow"
        Action   = ["dynamodb:*", "sns:Publish"]
        Resource = ["*"]
      },
    ]
  })
}
`;

describe("taking entries out of a policy in Terraform", () => {
  test("a line of its own goes whole, and no comma is left before the bracket", () => {
    expect(
      edited(FILE, [
        { statement: 0, entry: "S3:putobject" },
        { statement: 0, entry: "sqs:SendMessage" },
      ]),
    ).toBe(
      FILE.replace('          "s3:PutObject",\n          "sqs:SendMessage"\n', "").replace(
        '"s3:GetObject", # read',
        '"s3:GetObject"# read',
      ),
    );
  });

  test("an entry in a line with others leaves the line in order", () => {
    expect(edited(FILE, [{ statement: 1, entry: "dynamodb:*" }])).toBe(
      FILE.replace('["dynamodb:*", "sns:Publish"]', '["sns:Publish"]'),
    );
    expect(edited(FILE, [{ statement: 1, entry: "sns:Publish" }])).toBe(
      FILE.replace('["dynamodb:*", "sns:Publish"]', '["dynamodb:*"]'),
    );
  });

  test("a statement with no action left goes whole", () => {
    const text = edited(FILE, [
      { statement: 1, entry: "dynamodb:*" },
      { statement: 1, entry: "sns:Publish" },
    ]);
    expect(text).not.toContain("dynamodb");
    expect(text).toContain("      },\n    ]\n  })\n}\n");
  });

  test("windows line ends are kept", () => {
    const crlf = FILE.replaceAll("\n", "\r\n");
    expect(edited(crlf, [{ statement: 0, entry: "s3:PutObject" }])).toBe(
      crlf.replace('          "s3:PutObject",\r\n', ""),
    );
  });

  test("the document read from the text is the one Terraform would send", () => {
    expect(plainValue(findPolicy([tf(FILE)], MANAGED).document)).toEqual({
      Version: "2012-10-17",
      Statement: [
        {
          Effect: "Allow",
          Action: ["s3:GetObject", "s3:PutObject", "sqs:SendMessage"],
          Resource: `arn:aws:s3:::acme/$${"{aws:username}"}/*`,
        },
        { Effect: "Allow", Action: ["dynamodb:*", "sns:Publish"], Resource: ["*"] },
      ],
    });
  });

  test("a heredoc of JSON stays JSON", () => {
    const variable = `$${"{aws:userid}"}`;
    const document = {
      Version: "2012-10-17",
      Statement: { Effect: "Allow", Action: ["a:B", "c:D"], Resource: `x/${variable}` },
    };
    const body = JSON.stringify(document, null, 2).split(variable).join(`$${variable}`);
    const text = `resource "aws_iam_policy" "p" {\n  name = "deploy"\n  policy = <<-EOF\n${body}\n  EOF\n}\n`;
    const out = edited(text, [{ statement: 0, entry: "c:D" }]);
    expect(out).toBe(text.replace('"a:B",\n      "c:D"', '"a:B"'));
    const found = plainValue(findPolicy([tf(text)], MANAGED).document);
    expect(policyDocumentHash(found)).toBe(policyDocumentHash(document));
  });

  test("refuses to empty the policy, and to touch a statement that is not a plain Allow", () => {
    const only = (statement: string): string =>
      `resource "aws_iam_policy" "p" {\n name = "deploy"\n policy = jsonencode({ Statement = ${statement} })\n}\n`;
    const cut = (statement: string): string =>
      reason(() => edited(only(statement), [{ statement: 0, entry: "a:B" }]));
    expect(cut('{ Effect = "Allow", Action = "a:B", Resource = "*" }')).toContain("by hand");
    expect(cut('[{ Effect = "Deny", Action = "a:B", Resource = "*" }]')).toContain("plain Allow");
    expect(cut('[{ Effect = "Allow", Action = ["a:B", "c:D"], NotResource = "*" }]')).toContain(
      "plain Allow",
    );
    expect(cut('[{ Effect = "Allow", Action = "c:D", Resource = "*" }]')).toContain("plain Allow");
    expect(cut("[]")).toContain("plain Allow");
  });
});

const policy = (inside: string, type = "aws_iam_policy", label = "p"): string =>
  `resource "${type}" "${label}" {\n${inside}\n}\n`;
const DOCUMENT =
  'policy = jsonencode({ Statement = [{ Effect = "Allow", Action = ["a:B", "c:D"], Resource = "*" }] })';
const TEMPLATE = `$${"{var.x}"}`;

describe("finding the one resource that writes a policy", () => {
  const find = (files: readonly SourceFile[], wanted = MANAGED): string =>
    reason(() => findPolicy(files, wanted));

  test.each([
    ["count", `name = "deploy"\n count = 2\n ${DOCUMENT}`, "uses count"],
    ["provider", `name = "deploy"\n provider = aws.other\n ${DOCUMENT}`, "uses provider"],
    ["for_each", `name = "deploy"\n for_each = {}\n ${DOCUMENT}`, "uses for_each"],
    ["a dynamic block", `name = "deploy"\n ${DOCUMENT}\n dynamic "x" {}`, "dynamic block"],
    [
      "ignored changes",
      `name = "deploy"\n ${DOCUMENT}\n lifecycle {\n ignore_changes = [policy]\n }`,
      "lifecycle block",
    ],
    ["a template name", `name = "${TEMPLATE}"\n ${DOCUMENT}`, "no aws_iam_policy"],
    ["a reference", 'name = "deploy"\n policy = data.x.y.json', "written out in full"],
    ["a call inside", 'name = "deploy"\n policy = jsonencode({ a = f("x") })', "written out"],
    [
      "a template inside",
      `name = "deploy"\n policy = jsonencode({ a = "${TEMPLATE}" })`,
      "written out",
    ],
    ["a heredoc that is no JSON", 'name = "deploy"\n policy = <<E\n{ a = 1 }\nE', "written out"],
    [
      "a heredoc template",
      `name = "deploy"\n policy = <<E\n{ "a": "${TEMPLATE}" }\nE`,
      "written out",
    ],
    ["a key twice", 'name = "deploy"\n policy = jsonencode({ a = 1, a = 2 })', "written out"],
    ["a list without commas", 'name = "deploy"\n policy = jsonencode(["a" "b"])', "written out"],
    ["no policy", 'name = "deploy"', "has no policy"],
  ])("refuses %s", (_what, inside, says) => {
    expect(find([tf(policy(inside))])).toContain(says);
  });

  test("a second match is refused, wherever it is", () => {
    const one = policy(`name = "deploy"\n ${DOCUMENT}`);
    expect(find([tf(one), tf(one, "b/iam.tf")])).toContain("two resources");
  });

  test.each([
    ["an open string", 'resource "a'],
    ["an open comment", "/* x"],
    ["an open block", 'resource "a" "b" {'],
    ["an open heredoc", "locals {\n a = <<E\nx\n"],
    ["a loose attribute", "a = 1"],
    ["two on one line", "locals {} locals {}"],
    ["three dollar signs", `locals {\n a = "$$${TEMPLATE}"\n}`],
    ["an unknown escape", 'locals {\n a = "\\q"\n}'],
    ["an unknown character", "locals {\n a = ~\n}"],
    ["an attribute twice", "locals {\n a = 1\n a = 2\n}"],
  ])("a file with %s is not drafted from", (_what, text) => {
    expect(find([tf(text, "envs/x.tf")])).toContain("envs/x.tf has Terraform this release");
  });

  const INLINE: WantedPolicy = { name: "default", holder: { kind: "role", name: "ci" } };
  const inline = (role: string, label = "p"): string =>
    policy(`name = "default"\n role = ${role}\n ${DOCUMENT}`, "aws_iam_role_policy", label);
  const role = (name: string, label: string, more = ""): string =>
    policy(`name = ${name}\n ${more}`, "aws_iam_role", label);

  test("an inline policy is told apart by its role, named or referred to", () => {
    const text = `${inline('"web"', "a")}${inline("aws_iam_role.ci.id", "b")}${role('"ci"', "ci")}`;
    expect(findPolicy([tf(text)], INLINE).start).toBeGreaterThan(text.indexOf('"b"'));
    expect(find([tf(inline('"ci"'))], INLINE)).toBe("no refusal");
    expect(find([tf(inline('"web"'))], INLINE)).toContain("no aws_iam_role_policy");
  });

  test.each([
    ["not in the files", inline("aws_iam_role.ci.name")],
    ["a variable", inline("var.role")],
    ["with count", `${inline("aws_iam_role.ci.name")}${role('"ci"', "ci", "count = 1")}`],
    ["with a computed name", `${inline("aws_iam_role.ci.name")}${role("var.n", "ci")}`],
  ])("a role that is %s is refused", (_what, text) => {
    expect(find([tf(text)], INLINE)).toContain("whose it is cannot be told");
  });

  test("a role of another directory is not the one referred to", () => {
    const files = [tf(inline("aws_iam_role.ci.name"), "a/x.tf"), tf(role('"ci"', "ci"), "b/x.tf")];
    expect(find(files, INLINE)).toContain("whose it is cannot be told");
  });
});

describe("what the text says, however it is written", () => {
  const named = (name: string): string => policy(`name = "${name}"\n ${DOCUMENT}`);

  test("a name written with escapes is the name Terraform would send", () => {
    for (const name of ["dep\\u006Coy", "dep\\U0000006Coy"]) {
      expect(reason(() => findPolicy([tf(named(name))], MANAGED))).toBe("no refusal");
    }
  });

  test.each([
    ["a code point beyond Unicode", `locals {\n a = "\\U00110000"\n}`],
    ["a heredoc end with a space after it", "locals {\n a = <<E\nx\nE \ny\nE\n}\n"],
    ["a heredoc end with a space after it and nothing more", "locals {\n a = <<E\nx\nE \n}\n"],
  ])("a file with %s is refused in words for the owner", (_what, text) => {
    expect(reason(() => findPolicy([tf(text)], MANAGED))).toContain(
      "iam.tf has Terraform this release",
    );
  });

  test.each([
    ["nothing inside jsonencode", "jsonencode()"],
    ["a number too large to keep exactly", "jsonencode({ a = 9007199254740993 })"],
    ["such a number in a heredoc", '<<E\n{ "a": 9007199254740993 }\nE'],
  ])("a policy with %s is not read", (_what, value) => {
    const text = policy(`name = "deploy"\n policy = ${value}`);
    expect(reason(() => findPolicy([tf(text)], MANAGED))).toContain("not written out in full");
  });

  test("a lifecycle block that ignores nothing does not stop a draft", () => {
    const text = policy(
      `name = "deploy"\n ${DOCUMENT}\n lifecycle {\n create_before_destroy = true\n }`,
    );
    expect(edited(text, [{ statement: 0, entry: "c:D" }])).toBe(
      text.replace('["a:B", "c:D"]', '["a:B"]'),
    );
  });

  test("a role referred to by another field than its name or id is not guessed", () => {
    const text = `${policy(
      `name = "default"\n role = aws_iam_role.ci.arn\n ${DOCUMENT}`,
      "aws_iam_role_policy",
    )}${policy('name = "ci"', "aws_iam_role", "ci")}`;
    const wanted: WantedPolicy = { name: "default", holder: { kind: "role", name: "ci" } };
    expect(reason(() => findPolicy([tf(text)], wanted))).toContain("whose it is cannot be told");
  });

  test.each([
    ["no Statement", '{ Version = "2012-10-17" }'],
    ["a Statement that is not an object", '{ Statement = ["a:B"] }'],
  ])("a document with %s is not edited", (_what, document) => {
    const text = policy(`name = "deploy"\n policy = jsonencode(${document})`);
    expect(reason(() => edited(text, [{ statement: 0, entry: "a:B" }]))).toContain("plain Allow");
  });

  test("the edit is checked against all listed files, a role in another one included", () => {
    const wanted: WantedPolicy = { name: "default", holder: { kind: "role", name: "ci" } };
    const files = [
      tf(policy('name = "ci"', "aws_iam_role", "ci"), "roles.tf"),
      tf(
        policy(
          `name = "default"\n role = aws_iam_role.ci.name\n ${DOCUMENT}`,
          "aws_iam_role_policy",
        ),
      ),
    ];
    const out = withoutEntries(
      findPolicy(files, wanted),
      [{ statement: 0, entry: "c:D" }],
      files,
      wanted,
    );
    expect(out).toContain('Action = ["a:B"]');
  });
});
