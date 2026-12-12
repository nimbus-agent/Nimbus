import type { ReactNode } from "react";
import { Outlet } from "react-router";
import { useHitlFeed } from "../hooks/useHitlFeed";

/**
 * The layout of the shell's small windows (Quick Query `#/quick`, the HITL popup `#/hitl-popup`):
 * the page alone, with no sidebar, banners or providers of the main window. It keeps the pending-
 * approval queue, which the HITL popup shows.
 */
export function PopupLayout(): ReactNode {
  useHitlFeed();
  return (
    <div className="h-screen">
      <Outlet />
    </div>
  );
}
