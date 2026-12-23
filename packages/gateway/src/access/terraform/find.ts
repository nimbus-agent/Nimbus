/** Finds the one resource that writes a policy, or says why it cannot tell. */
import { posix } from "node:path";
import { type Attribute, type Block, terraformBlocks } from "./blocks.ts";
import { type Literal, policyLiteral } from "./literal.ts";
import { DraftRefusal, NOT_UNDERSTOOD } from "./refusal.ts";

export interface SourceFile {
  readonly path: string;
  readonly text: string;
}

export interface WantedPolicy {
  readonly name: string;
  /** For an inline policy, the user or role that has it. */
  readonly holder: { readonly kind: "user" | "role"; readonly name: string } | undefined;
}

export interface FoundPolicy {
  readonly file: SourceFile;
  /** Where the value of `policy` is in the file. */
  readonly start: number;
  readonly end: number;
  readonly document: Literal;
}

interface Resource {
  readonly file: SourceFile;
  readonly block: Block;
}

/** Each can make one block stand for several policies, or for one in another account. */
const REFUSED_ATTRIBUTES = ["count", "for_each", "provider", "name_prefix"] as const;

function resourcesOf(file: SourceFile): readonly Resource[] {
  let blocks: readonly Block[];
  try {
    blocks = terraformBlocks(file.text);
  } catch (error) {
    if (error instanceof DraftRefusal) throw new DraftRefusal(`${file.path} ${NOT_UNDERSTOOD}`);
    throw error;
  }
  return blocks
    .filter((b) => b.type === "resource" && b.labels.length === 2)
    .map((block) => ({ file, block }));
}

function literalText(attribute: Attribute | undefined): string | undefined {
  const [only, more] = attribute?.expression ?? [];
  return only?.kind === "string" && more === undefined ? only.value : undefined;
}

const where = ({ file, block }: Resource): string => `${block.labels.join(".")} in ${file.path}`;

function assertPlain(resource: Resource): void {
  const { attributes, blocks } = resource.block;
  const refused = REFUSED_ATTRIBUTES.find((name) => attributes.has(name));
  if (refused !== undefined) {
    throw new DraftRefusal(`${where(resource)} uses ${refused}, so it is not drafted`);
  }
  for (const nested of blocks) {
    if (nested.type !== "lifecycle" || nested.attributes.has("ignore_changes")) {
      throw new DraftRefusal(
        `${where(resource)} has a ${nested.type} block this release does not edit`,
      );
    }
  }
}

/** The name in `role = "name"`, or in `role = aws_iam_role.<label>.name` when that resource is plain. */
function holderName(
  resource: Resource,
  kind: "user" | "role",
  all: readonly Resource[],
): string | undefined {
  const attribute = resource.block.attributes.get(kind);
  const text = literalText(attribute);
  if (text !== undefined) return text;
  const parts = (attribute?.expression ?? []).map((t) => t.text);
  const [type, dot, label, secondDot, field] = parts;
  if (parts.length !== 5 || dot !== "." || secondDot !== ".") return undefined;
  if (type !== `aws_iam_${kind}` || (field !== "name" && field !== "id")) return undefined;
  const directory = posix.dirname(resource.file.path);
  const targets = all.filter(
    (r) =>
      r.block.labels[0] === type &&
      r.block.labels[1] === label &&
      posix.dirname(r.file.path) === directory,
  );
  const target = targets[0];
  if (target === undefined || targets.length > 1) return undefined;
  if (REFUSED_ATTRIBUTES.some((name) => target.block.attributes.has(name))) return undefined;
  return literalText(target.block.attributes.get("name"));
}

/** Of the resources with the right name, those of this holder. Several roles can each have a `default`. */
function heldBy(
  named: readonly Resource[],
  holder: NonNullable<WantedPolicy["holder"]>,
  all: readonly Resource[],
): readonly Resource[] {
  return named.filter((resource) => {
    const name = holderName(resource, holder.kind, all);
    if (name === undefined) {
      throw new DraftRefusal(
        `${where(resource)} has the policy's name, but whose it is cannot be told: ${holder.kind} must be a name or a ${holder.kind} in the same listed directory`,
      );
    }
    return name === holder.name;
  });
}

export function findPolicy(files: readonly SourceFile[], wanted: WantedPolicy): FoundPolicy {
  const { name, holder } = wanted;
  const type = holder === undefined ? "aws_iam_policy" : `aws_iam_${holder.kind}_policy`;
  const all = files.flatMap(resourcesOf);
  const named = all.filter(
    ({ block }) => block.labels[0] === type && literalText(block.attributes.get("name")) === name,
  );
  const matches = holder === undefined ? named : heldBy(named, holder, all);
  const [resource, second] = matches;
  if (resource === undefined) {
    throw new DraftRefusal(`no ${type} with this policy's name written out is in the listed files`);
  }
  if (second !== undefined) {
    throw new DraftRefusal(
      `two resources write this policy: ${where(resource)} and ${where(second)}`,
    );
  }
  assertPlain(resource);
  const policy = resource.block.attributes.get("policy");
  if (policy === undefined) throw new DraftRefusal(`${where(resource)} has no policy`);
  const { file } = resource;
  const document = policyLiteral(file.text, policy.expression);
  return { file, start: policy.start, end: policy.end, document };
}
