import type { ProfileSwitchNotice } from "../store/slices/profile";

const FROM_SHELL = new Set(["now", "afterApprovals", "manual"]);

/** The shell's `profile://switched` payload, or `null` when it is not one (Phase 9 slice 5b). */
export function switchNoticeFrom(p: unknown): ProfileSwitchNotice | null {
  if (typeof p !== "object" || p === null) return null;
  const { name, restart } = p as { name?: unknown; restart?: unknown };
  if (typeof name !== "string" || name.trim() === "") return null;
  if (typeof restart !== "string" || !FROM_SHELL.has(restart)) return null;
  return { name, restart: restart as ProfileSwitchNotice["restart"] };
}

/** What the Profiles panel says about the last switch. */
export function switchNoticeText(n: ProfileSwitchNotice): string {
  switch (n.restart) {
    case "now":
      return `Restarting the gateway with profile "${n.name}"…`;
    case "afterApprovals":
      return `The gateway restarts with profile "${n.name}" once the pending approvals are answered.`;
    case "manual":
      return `Profile "${n.name}" is set. Restart the Gateway for it to take effect (nimbus stop && nimbus start).`;
    case "applied":
      return `The gateway restarted with profile "${n.name}".`;
    case "set":
      return `Profile "${n.name}" is set.`;
  }
}
