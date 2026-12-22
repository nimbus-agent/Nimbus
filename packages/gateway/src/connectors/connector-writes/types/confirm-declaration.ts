// Declaring a Wave 4 row's typed confirm text, or that the gate refuses the row on every door.

import {
  confirmTemplateKeys,
  isCredentialLikePlaceholder,
  parseConfirmTemplate,
} from "../confirm-template.ts";
import type { ConfirmTemplate, ConnectorWriteRow } from "./row-types.ts";

/**
 * The `derive` rules of a confirm template (D3a): a derived `{target}` belongs to the bound Kubernetes
 * apply only, and that row must derive it (the connector has no `target` input). Returns the derived
 * placeholder name, or `undefined` when the template derives nothing.
 */
function checkDerive(
  r: ConnectorWriteRow,
  confirm: ConfirmTemplate,
  names: readonly string[],
): string | undefined {
  const isK8s = r.bound?.prepare.settle === "k8s-manifest";
  if (confirm.derive === undefined) {
    if (isK8s && names.includes("target")) {
      throw new Error(`connector write confirm: row ${r.toolId} names {target} without derive`);
    }
    return undefined;
  }
  if (!isK8s) {
    throw new Error(`connector write confirm: row ${r.toolId} may not derive its target`);
  }
  if (!names.includes("target") || confirm.whenUnset !== undefined) {
    throw new Error(
      `connector write confirm: row ${r.toolId} derives {target} but its template does not name it`,
    );
  }
  return "target";
}

/**
 * A frozen copy of `r` carrying `confirm`. Throws at declaration when the template is malformed or
 * names no placeholder, when a placeholder is a field the row's preview marks secret, or when a
 * placeholder's name looks like a credential (key, token, secret, password, credential, bearer,
 * auth: by word, with or without a preview template; `IDENTIFIER_PLACEHOLDERS` exempts a few vendor
 * ids, by row and field). A test checks each placeholder is a REQUIRED key of the installed schema.
 */
export function withConfirm(r: ConnectorWriteRow, confirm: ConfirmTemplate): ConnectorWriteRow {
  const parsed = parseConfirmTemplate(confirm.template);
  if (!parsed.ok) {
    throw new Error(`connector write confirm: row ${r.toolId} template ${parsed.reason}`);
  }
  const secrets = new Set(
    (r.preview?.fields ?? []).filter((f) => f.kind === "secret").map((f) => f.key),
  );
  const names = confirmTemplateKeys(parsed.segments);
  if (confirm.whenUnset !== undefined) {
    const alt = parseConfirmTemplate(confirm.whenUnset.template);
    if (!alt.ok) {
      throw new Error(`connector write confirm: row ${r.toolId} whenUnset template ${alt.reason}`);
    }
    names.push(...confirmTemplateKeys(alt.segments));
    if (names.includes(confirm.whenUnset.field)) {
      throw new Error(
        `connector write confirm: row ${r.toolId} whenUnset field is also a placeholder`,
      );
    }
  }
  const derivedTarget = checkDerive(r, confirm, names);
  for (const name of names) {
    if (name === derivedTarget) continue; // gateway-derived, not an input key
    if (secrets.has(name) || isCredentialLikePlaceholder(r.toolId, name)) {
      throw new Error(
        `connector write confirm: placeholder {${name}} names a secret-looking field (row ${r.toolId})`,
      );
    }
  }
  return Object.freeze({ ...r, confirm });
}

/**
 * A frozen copy of `r` that the gate refuses with `reason` on every door (D2). Throws at declaration
 * unless the row is a Wave 4 row with no preview, reader or bound prepare step (a refused write has
 * nothing to show or read), and the reason is a non-empty single line.
 */
export function withRefusal(r: ConnectorWriteRow, reason: string): ConnectorWriteRow {
  if (r.wave !== 4) throw new Error(`connector write refusal: row ${r.toolId} is not Wave 4`);
  if (r.preview !== undefined || r.before !== undefined || r.bound !== undefined) {
    throw new Error(
      `connector write refusal: row ${r.toolId} has a preview, reader or prepare step`,
    );
  }
  if (reason.trim() === "" || reason.includes("\n") || reason.includes("\r")) {
    throw new Error(`connector write refusal: row ${r.toolId} reason must be one non-empty line`);
  }
  return Object.freeze({ ...r, refuse: reason });
}
