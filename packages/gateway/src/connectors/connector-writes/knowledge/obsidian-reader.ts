// The before-state reader of the Obsidian daily-note append.

import {
  beforeReplyJson,
  excerptHead,
  excerptTail,
  requiredStringAt,
  stringAt,
} from "../before-select.ts";
import type { BeforeStateField } from "../types.ts";

// ---------------------------------------------------------------------------------------------
// The Obsidian daily-note append (B4b, plan R2/R3). The before reads the note the append will
// write, through the connector's own read `obsidian_daily_note_get` (`@nimbus-dev/connectors`
// 0.5.0): it resolves the path with the SAME resolver the append uses and returns at most the last
// 16 KiB, cut on a character boundary; the selection caps it again with `excerptTail`. Stated
// bounds: the note can change between the read and the write, and with `date_iso` unset the read
// and the write can straddle UTC midnight and name different notes (the before then shows the
// wrong note; the write is still the approved input). The append runs only while the Obsidian
// opt-in approved it, because that approval is also its sandbox write grant (I15, OR-B4-1).
// ---------------------------------------------------------------------------------------------

/**
 * Obsidian `obsidian_daily_note_get` (before-state), for a daily-note append: `Vault` (its folder
 * name; absent: throws, so the prompt reads `unavailable (failed)`), `Daily note` (vault-relative
 * path), `Exists`, `Current length` and `Current end` (the tail, `excerptTail`).
 */
export function selectObsidianDailyNote(reply: unknown): readonly BeforeStateField[] {
  const j = beforeReplyJson(reply);
  const vault = requiredStringAt(j, ["vault_name"]);
  const path = requiredStringAt(j, ["path"]);
  const own = (key: string): unknown =>
    typeof j === "object" && j !== null && Object.hasOwn(j, key)
      ? (j as Record<string, unknown>)[key]
      : undefined;
  const exists = own("exists");
  if (typeof exists !== "boolean") throw new Error("obsidian daily note: no exists flag");
  const size = own("size_bytes");
  const tail = stringAt(j, ["tail"]) ?? "";
  const out: BeforeStateField[] = [
    { label: "Vault", value: excerptHead(vault) },
    { label: "Daily note", value: excerptHead(path) },
    { label: "Exists", value: exists ? "yes" : "no: the append creates it (and its folder)" },
  ];
  if (typeof size === "number" && Number.isSafeInteger(size) && size >= 0) {
    out.push({ label: "Current length", value: `${String(size)} bytes (kept)` });
  }
  out.push({ label: "Current end", value: tail === "" ? "(empty)" : excerptTail(tail) });
  return out;
}
