import { type Instance, render } from "ink";
import type React from "react";

/** Renders `nimbus tui`. The app handles Ctrl+C itself: once stops the answer, twice exits. */
export function renderTui(app: React.ReactNode): Instance {
  return render(app, { exitOnCtrlC: false });
}
