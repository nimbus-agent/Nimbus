/** What the owner reads before a generated tool is registered or saved, and how the answer goes back. */

import {
  type AskOwner,
  isExplicitApproval,
  type RespondToApproval,
  stringArrayOrEmpty,
} from "../../lib/approval-broadcast.ts";
import { asRecord } from "../../lib/json-object.ts";

/** Mirrors the gateway's `ToolInputScalar` (packages/gateway/src/toolgen/toolgen-types.ts). */
type ToolInputScalar = "string" | "number" | "boolean";

/** Mirrors the gateway's `ToolInputProperty` (packages/gateway/src/toolgen/toolgen-types.ts). */
type ToolInputProperty =
  | { readonly type: ToolInputScalar; readonly description?: string }
  | {
      readonly type: "array";
      readonly items: { readonly type: ToolInputScalar };
      readonly description?: string;
    };

/** Mirrors the gateway's `ToolInputSchema` (packages/gateway/src/toolgen/toolgen-types.ts). */
interface ToolInputSchema {
  readonly type: "object";
  readonly properties: Readonly<Record<string, ToolInputProperty>>;
  readonly required?: readonly string[];
}

/** Mirrors the gateway's `DraftGrounding` (packages/gateway/src/toolgen/toolgen-grounding.ts). */
type DraftGrounding =
  | { readonly kind: "endpoints"; readonly count: number; readonly services: readonly string[] }
  | { readonly kind: "description_only" };

/** What a `toolgen.approvalRequest` broadcast carries, prior to validation. */
export interface ToolApprovalPrompt {
  readonly toolName: string;
  readonly description: string;
  readonly body: string;
  readonly approvedHosts: readonly string[];
  readonly credentialHosts: readonly string[];
  /** The parameters the owner is being asked to approve -- the same object the gateway hashed. */
  readonly inputSchema: ToolInputSchema;
  /** How the draft was grounded -- disclosed so the owner can see whether it is a guess. */
  readonly grounding: DraftGrounding;
}

const list = (v: readonly string[]): string => (v.length === 0 ? "none" : v.join(", "));

// `string[]` rather than a bare `array`: the element type is part of what the owner is approving,
// and this prompt is the security boundary -- it should say the most it can in the space it has.
const formatPropType = (p: ToolInputProperty): string =>
  p.type === "array" ? `${p.items.type}[]` : p.type;

/**
 * `(required)` is spelled out rather than left to the absence of a `?` suffix: a required
 * parameter is the one an owner most needs to notice, and a marker that reads as "not marked
 * optional" is easy to miss at a glance in a security prompt.
 */
const formatParams = (s: ToolInputSchema): string => {
  const required = new Set(s.required ?? []);
  const names = Object.entries(s.properties).map(([n, def]) => {
    const type = formatPropType(def);
    return required.has(n) ? `${n}: ${type} (required)` : `${n}: ${type}?`;
  });
  return names.length === 0 ? "none" : names.join(", ");
};

/**
 * Whether the body was written against real indexed endpoints or guessed from the description
 * alone. Without this the owner cannot tell those two apart, and they are very different things
 * to be approving (spec § 6.2).
 */
const formatGrounding = (g: DraftGrounding): string =>
  g.kind === "description_only"
    ? "no indexed API specification matched — drafted from the description alone"
    : `${g.count} indexed endpoint(s) from ${g.services.join(", ")}`;

/**
 * Everything both prompts disclose about the tool, under their own titles.
 *
 * The body is shown VERBATIM, never as a digest -- the human is the entire security boundary for
 * this capability. `credentialHosts` names only HOSTS, never a credential value: the wire shape
 * this reads from (`ToolgenApprovalInput`) never carries a token, header value, or password, so
 * there is nothing here that could leak one even by omission of care.
 *
 * The trailing `note:` line is I39's WHERE-not-WHAT residual, made real rather than merely
 * documented: the host list this prompt shows bounds WHERE the tool may send a request, never
 * WHAT it sends there -- an approved host may receive anything the tool can compute, including
 * data it legitimately read through the same broker. `docs/SECURITY-INVARIANTS.md`'s I39 section
 * says this belongs in the approval prompt as well as in the doc; this is that placement.
 */
function disclosureLines(p: ToolApprovalPrompt): string[] {
  return [
    `  description: ${p.description}`,
    "",
    p.body,
    "",
    `  parameters:       ${formatParams(p.inputSchema)}`,
    `  grounding:        ${formatGrounding(p.grounding)}`,
    "",
    `  hosts:            ${list(p.approvedHosts)}`,
    `  credential hosts: ${list(p.credentialHosts)}`,
    "",
    "  note: an approved host may receive anything this tool can compute. The host list bounds",
    "        WHERE it may send, never WHAT.",
  ];
}

/** Render what the owner is being asked to approve. */
export function formatToolApprovalPrompt(p: ToolApprovalPrompt): string {
  return [`Register the generated tool "${p.toolName}"?`, "", ...disclosureLines(p)].join("\n");
}

type ToolApprovalBroadcast = Partial<ToolApprovalPrompt> & { requestId?: string };

const EMPTY_INPUT_SCHEMA: ToolInputSchema = { type: "object", properties: {} };
const UNGROUNDED: DraftGrounding = { kind: "description_only" };

const isToolInputScalar = (v: unknown): v is ToolInputScalar =>
  v === "string" || v === "number" || v === "boolean";

/**
 * A single malformed property is DROPPED, not treated as invalidating the whole schema -- the
 * owner still sees every parameter the wire shape got right, rather than "none" over one bad entry
 * (the same asymmetry `parseCredentials` on the gateway side applies to a malformed credential).
 */
function toToolInputProperty(v: unknown): ToolInputProperty | undefined {
  const r = asRecord(v);
  if (r["type"] === "array") {
    const items = asRecord(r["items"]);
    return isToolInputScalar(items["type"])
      ? { type: "array", items: { type: items["type"] } }
      : undefined;
  }
  return isToolInputScalar(r["type"]) ? { type: r["type"] } : undefined;
}

/** A malformed `inputSchema` -- wrong shape, or `type` not `"object"` -- renders as "none". */
function toToolInputSchema(v: unknown): ToolInputSchema {
  const r = asRecord(v);
  if (r["type"] !== "object") return EMPTY_INPUT_SCHEMA;
  // NULL-PROTOTYPE, mirroring the gateway validator: assigning a property literally named
  // `__proto__` onto a plain object invokes the inherited setter instead of creating an own
  // property, so `Object.entries` cannot see it afterwards. That matters here specifically because
  // `formatParams` renders this map into the APPROVAL PROMPT — the owner would be shown fewer
  // parameters than the tool actually takes, which is the one place in this feature where a
  // silently incomplete disclosure is worst.
  const properties: Record<string, ToolInputProperty> = Object.create(null);
  for (const [name, def] of Object.entries(asRecord(r["properties"]))) {
    const prop = toToolInputProperty(def);
    if (prop !== undefined) properties[name] = prop;
  }
  const required = Array.isArray(r["required"])
    ? r["required"].filter((e): e is string => typeof e === "string")
    : [];
  return required.length === 0
    ? { type: "object", properties }
    : { type: "object", properties, required };
}

/** A malformed `grounding` renders as `description_only` -- the "this was a guess" disclosure. */
function toDraftGrounding(v: unknown): DraftGrounding {
  const r = asRecord(v);
  if (r["kind"] !== "endpoints") return UNGROUNDED;
  const count = r["count"];
  const services = Array.isArray(r["services"])
    ? r["services"].filter((e): e is string => typeof e === "string")
    : undefined;
  return typeof count === "number" && services !== undefined
    ? { kind: "endpoints", count, services }
    : UNGROUNDED;
}

/**
 * Validate a `toolgen.approvalRequest` or `toolgen.saveApprovalRequest` broadcast into the fields
 * both prompts display. ONE normaliser for both handlers: the save broadcast carries the create
 * broadcast's fields plus `persistence`, which nothing here reads -- WHICH prompt the owner sees is
 * decided by which broadcast arrived, never by a field inside it. Two copies of this were two places
 * for one prompt's validation to fall behind the other's. Never throws -- a malformed field renders
 * a safe fallback.
 */
function toToolApprovalPrompt(p: ToolApprovalBroadcast): ToolApprovalPrompt {
  return {
    toolName: typeof p.toolName === "string" ? p.toolName : "unknown",
    description: typeof p.description === "string" ? p.description : "",
    body: typeof p.body === "string" ? p.body : "",
    approvedHosts: stringArrayOrEmpty(p.approvedHosts),
    credentialHosts: stringArrayOrEmpty(p.credentialHosts),
    inputSchema: toToolInputSchema(p.inputSchema),
    grounding: toDraftGrounding(p.grounding),
  };
}

/**
 * Answer one approval broadcast with the prompt the caller names. Mirrors `exec.ts`'s
 * `handleApprovalBroadcast`: every field is validated (including nested arrays) before use, a
 * broadcast with no usable `requestId` is ignored rather than answered, and only an explicit `true`
 * approves. It must never throw on bad input -- it is the last thing standing between a
 * model-authored body and a human's yes.
 */
async function answerToolBroadcast(
  params: unknown,
  format: (prompt: ToolApprovalPrompt) => string,
  ask: AskOwner,
  respond: RespondToApproval,
): Promise<void> {
  const p = (params ?? {}) as ToolApprovalBroadcast;
  if (typeof p.requestId !== "string" || p.requestId === "") return;

  const answer = await ask(format(toToolApprovalPrompt(p)));
  await respond(p.requestId, isExplicitApproval(answer));
}

/** Answer one `toolgen.approvalRequest` broadcast. */
export async function handleToolApprovalBroadcast(
  params: unknown,
  ask: AskOwner,
  respond: RespondToApproval,
): Promise<void> {
  await answerToolBroadcast(params, formatToolApprovalPrompt, ask, respond);
}

/**
 * What a `toolgen.saveApprovalRequest` broadcast asks the owner to approve. Reuses
 * `ToolApprovalPrompt`'s shape (the fields are identical -- `persistence` adds no new datum to
 * DISPLAY, only a different meaning for the same body/hosts/schema) but renders under a DIFFERENT
 * title and with an EXTRA disclosure: this is a STANDING approval, not a one-off run, and
 * under-showing that distinction here would defeat the whole reason `toolgen.save` uses its own
 * broker and broadcast method rather than reusing `toolgen.create`'s (spec § 6.1).
 */
export function formatToolSaveApprovalPrompt(p: ToolApprovalPrompt): string {
  return [
    `Persist the generated tool "${p.toolName}" so it runs in EVERY future session --`,
    "without being asked again?",
    "",
    ...disclosureLines(p),
    "",
    "  note: THIS IS A STANDING APPROVAL, different from running the tool once. Approving means",
    "        it will run, unattended, in every future gateway session until you",
    "        `nimbus tool revoke` it. Its Vault credentials do NOT survive a restart -- re-bind",
    "        them with `nimbus tool credential set` when this tool needs one again.",
  ].join("\n");
}

/**
 * Answer one `toolgen.saveApprovalRequest` broadcast. Differs from `handleToolApprovalBroadcast`
 * only in rendering the SAVE prompt. It answers over the SAVE broker's own respond method
 * (`toolgen.saveApprovalRespond`, wired by the caller) -- never `toolgen.approvalRespond`.
 */
export async function handleToolSaveApprovalBroadcast(
  params: unknown,
  ask: AskOwner,
  respond: RespondToApproval,
): Promise<void> {
  await answerToolBroadcast(params, formatToolSaveApprovalPrompt, ask, respond);
}
