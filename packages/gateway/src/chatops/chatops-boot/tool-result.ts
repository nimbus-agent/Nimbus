/** Reading what a connector tool answers: the MCP envelope, and a user's email. */

import type { ChatPlatform } from "../types.ts";

/** MCP tool results may arrive as plain JSON or as an MCP content envelope — unwrap tolerantly. */
export function unwrapToolResult(result: unknown): unknown {
  if (result === null || typeof result !== "object") return result;
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) return result;
  const textBlock = content.find(
    (c): c is { text: string } =>
      c !== null && typeof c === "object" && typeof (c as { text?: unknown }).text === "string",
  );
  if (textBlock === undefined) return result;
  try {
    return JSON.parse(textBlock.text);
  } catch {
    return textBlock.text;
  }
}

export function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v !== null && typeof v === "object" ? (v as Record<string, unknown>) : undefined;
}

/** Extract the user's email from a `slack_user_info` / `teams_user_info` result (tolerant of the
 *  Slack `users.info` shape and the Graph user / list shapes). */
export function emailFromUserInfo(platform: ChatPlatform, result: unknown): string | undefined {
  const r = asRecord(result);
  if (r === undefined) return undefined;
  if (platform === "slack") {
    const profile = asRecord(asRecord(r["user"])?.["profile"]);
    const email = profile?.["email"];
    return typeof email === "string" && email !== "" ? email : undefined;
  }
  const candidates: unknown[] = [r];
  for (const key of ["items", "value"]) {
    const list = r[key];
    if (Array.isArray(list) && list.length > 0) candidates.push(list[0]);
  }
  for (const c of candidates) {
    const rec = asRecord(c);
    const email = rec?.["mail"] ?? rec?.["userPrincipalName"];
    if (typeof email === "string" && email !== "") return email;
  }
  return undefined;
}
