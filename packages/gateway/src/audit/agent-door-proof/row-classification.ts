/**
 * What one audit row says: its door (by the prefix the executor writes), its lifecycle fields, and
 * the escaped form of a client's label.
 */

import { escapeUnverifiedLine } from "../../engine/proposer-block.ts";
import { redactAuditPayload } from "../format-audit-payload.ts";

// ---- row classification -------------------------------------------------------------------------

/** A JSON string's body: any run of non-quote, non-backslash characters and escapes. */
const STR = String.raw`(?:[^"\\]|\\.)*`;
/** The keys `auditPayload` writes BEFORE `action`: a standing-rule link, then the bound write's digests. */
const LEADING = String.raw`\{(?:"standingRule":\{[^{}]*\},)?(?:"(?:boundValuesSha256|diffSha256|filesSha256)":"[0-9a-f]{64}",)*"action":\{"type":"(${STR})"`;
const GATE_RE = new RegExp(
  String.raw`^${LEADING},"proposer":\{"door":"agent","captureId":"(cap_[0-9a-f]{32})"(?:,"label":(null|"${STR}"),"labelSource":"(declared|kit)")?\}`,
);
const SUB_STEP_RE = new RegExp(
  String.raw`^\{"onBehalfOf":\{"door":"agent","captureId":"(cap_[0-9a-f]{32})"\},"action":\{"type":"(${STR})"`,
);
const MODEL_RE = new RegExp(`^${LEADING},"origin":"model"[,}]`);
// Only a workflow run's action carries a `provenance` key, and only right after the type; this
// module names no provenance kind (static D44(a) confines that literal).
const WORKFLOW_RE = new RegExp(String.raw`^${LEADING},"provenance":\{"kind":"[a-z_]+"`);
const OUTCOME_CUT_RE = new RegExp(
  String.raw`^\{"captureId":"(cap_[0-9a-f]{32})"(?:,"actionType":"${STR}")?,"outcome":"(${STR})"`,
);

export type RowClass =
  | {
      readonly door: "agent";
      readonly subStep: false;
      readonly captureId: string;
      readonly type: string;
      /** The client's own label; `undefined` on a row written before AD4 (the two-field projection). */
      readonly label: string | null | undefined;
      readonly labelSource: "declared" | "kit" | undefined;
      readonly legacyProjection: boolean;
    }
  | {
      readonly door: "agent";
      readonly subStep: true;
      readonly captureId: string;
      readonly type: string;
    }
  | { readonly door: "model" | "workflow" | "other" };

function decodeString(quoted: string): string | undefined {
  try {
    const v: unknown = JSON.parse(quoted);
    return typeof v === "string" ? v : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Which door an executor audit row came through, from its PREFIX only (design D-6). A proposer
 * object inside an input sits later in the row and can never match. Anything the gateway does not
 * mark is `other`.
 */
export function classifyAuditRow(_actionType: string, actionJson: string): RowClass {
  const gate = GATE_RE.exec(actionJson);
  if (gate !== null) {
    const type = decodeString(`"${gate[1] ?? ""}"`);
    const rawLabel = gate[3];
    const label = rawLabel === undefined || rawLabel === "null" ? null : decodeString(rawLabel);
    // A label or type that does not decode is not a row the gateway wrote.
    if (type === undefined || label === undefined) return { door: "other" };
    const source = gate[4];
    return {
      door: "agent",
      subStep: false,
      captureId: gate[2] ?? "",
      type,
      label: rawLabel === undefined ? undefined : label,
      labelSource: source === "declared" || source === "kit" ? source : undefined,
      legacyProjection: rawLabel === undefined,
    };
  }
  const sub = SUB_STEP_RE.exec(actionJson);
  if (sub !== null) {
    const type = decodeString(`"${sub[2] ?? ""}"`);
    return type === undefined
      ? { door: "other" }
      : { door: "agent", subStep: true, captureId: sub[1] ?? "", type };
  }
  if (MODEL_RE.test(actionJson)) return { door: "model" };
  if (WORKFLOW_RE.test(actionJson)) return { door: "workflow" };
  return { door: "other" };
}

// ---- the lifecycle rows -------------------------------------------------------------------------

export interface AuditRow {
  readonly id: number;
  readonly actionType: string;
  readonly hitlStatus: string;
  readonly actionJson: string;
  readonly timestamp: number;
}

export interface Lifecycle {
  readonly captureId: string;
  readonly kind: string | undefined;
  readonly actionType: string | undefined;
  readonly outcome: string | undefined;
  readonly clientLabel: string | null | undefined;
  readonly hasLabelSource: boolean;
  readonly labelSource: "declared" | "kit" | undefined;
  readonly connection: string | undefined;
}

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/** Parse a `capture.*` row; a row the audit cap cut is read from its prefix, anything else is unreadable. */
export function parseLifecycle(actionType: string, actionJson: string): Lifecycle | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(actionJson);
  } catch {
    const cut = OUTCOME_CUT_RE.exec(actionJson);
    if (cut === null || actionType !== "capture.action.outcome") return undefined;
    return {
      captureId: cut[1] ?? "",
      kind: undefined,
      actionType: undefined,
      outcome: cut[2],
      clientLabel: undefined,
      hasLabelSource: false,
      labelSource: undefined,
      connection: undefined,
    };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const o = parsed as Record<string, unknown>;
  const captureId = str(o["captureId"]);
  const label = o["clientLabel"];
  const source = o["labelSource"];
  return {
    captureId: captureId ?? "",
    kind: str(o["kind"]),
    actionType: str(o["actionType"]),
    outcome: str(o["outcome"]),
    clientLabel: typeof label === "string" || label === null ? label : undefined,
    hasLabelSource: source === "declared" || source === "kit",
    labelSource: source === "declared" || source === "kit" ? source : undefined,
    connection: str(o["connection"]),
  };
}

/**
 * A label as the executor's audit row holds it: through the same redaction. Both commands group and
 * match by this value, so a credential-shaped label reads the same in `prove` and `audit --door`.
 */
export function redactLabel(label: string | null): string | null {
  const v: unknown = JSON.parse(redactAuditPayload(label, Number.MAX_SAFE_INTEGER));
  return typeof v === "string" ? v : null;
}

/**
 * The form `--proposer` compares: the label as the client declared it, redacted like the stored
 * rows and then escaped like the prompt. ONE form: the escaped text of one label is never also the
 * raw text of another.
 */
export function wantedLabel(byLabel: string): string {
  return escapeUnverifiedLine(redactLabel(byLabel) ?? byLabel);
}
