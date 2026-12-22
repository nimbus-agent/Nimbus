import type { RollbackView } from "../RollbackSection";

/**
 * Phase 9 slice 4a: the desktop app updates itself (the gateway and the CLI are inside it). The
 * shell's updater does the work (`desktop_update_*` commands); the gateway's own `updater.*`
 * methods are not reachable from here, since a desktop gateway defers to the app.
 */
export interface DesktopUpdateView {
  readonly channel: "managed" | "apt" | "yum" | "unsupported";
  readonly reason: string | null;
  readonly currentVersion: string;
  readonly available: {
    readonly version: string;
    readonly date: string | null;
    readonly notes: string | null;
  } | null;
  readonly installing: boolean;
  readonly lastError: {
    readonly targetVersion: string;
    readonly message: string;
    readonly at: number;
    /** "rollback" when a rollback failed (slice 4c-2b). */
    readonly kind?: "rollback";
  } | null;
  readonly rollback: RollbackView;
}

export interface Progress {
  readonly downloaded: number;
  readonly total: number | null;
}
