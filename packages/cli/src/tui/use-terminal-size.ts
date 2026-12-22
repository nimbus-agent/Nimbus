import { useStdout } from "ink";
import React from "react";

/**
 * Ink 8 types `useStdout().stdout` as a bare `NodeJS.WritableStream`; `columns` and `rows` exist
 * only on a TTY, so they are read through an optional view and fall back to the old 120x40.
 */
function terminalSizeOf(stdout: NodeJS.WritableStream): { columns: number; rows: number } {
  const tty = stdout as { columns?: number; rows?: number };
  return { columns: tty.columns ?? 120, rows: tty.rows ?? 40 };
}

/** The terminal's size, kept current as it is resized. */
export function useTerminalSize(): { cols: number; rows: number } {
  const { stdout } = useStdout();
  const [cols, setCols] = React.useState(terminalSizeOf(stdout).columns);
  const [rows, setRows] = React.useState(terminalSizeOf(stdout).rows);

  React.useEffect(() => {
    const onResize = (): void => {
      setCols(terminalSizeOf(stdout).columns);
      setRows(terminalSizeOf(stdout).rows);
    };
    (stdout as { on: (e: string, cb: () => void) => void }).on("resize", onResize);
    return () => {
      (stdout as { off: (e: string, cb: () => void) => void }).off("resize", onResize);
    };
  }, [stdout]);

  return { cols, rows };
}
