// The address of the owner's monitoring server. Many run without encryption and without a sign-in inside a
// company network, so plain http is allowed there, but never together with a secret. Pure.

import { stripTrailingSlashes } from "../../string/strip-trailing-slashes.ts";
import { safeBase } from "../safe-base-url.ts";

export type MonitoringBase =
  /** `encrypted` is true for https and for a server on this computer. */
  | { readonly kind: "ok"; readonly root: string; readonly encrypted: boolean }
  | { readonly kind: "http_with_secret" }
  | { readonly kind: "invalid" };

const HTTP = /^http:/i;

export function monitoringBase(raw: string, hasSecret: boolean): MonitoringBase {
  const safe = safeBase(raw);
  if (safe !== null) return { kind: "ok", root: safe.root, encrypted: true };
  // Every other rule of `safeBase` (no user, password, `?` or `#`) holds for plain http too.
  if (!HTTP.test(raw) || safeBase(raw.replace(HTTP, "https:")) === null) return { kind: "invalid" };
  if (hasSecret) return { kind: "http_with_secret" };
  return { kind: "ok", root: stripTrailingSlashes(raw), encrypted: false };
}
