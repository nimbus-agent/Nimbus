import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Phase 9 slice 3d, R-ORDER and R-PREBOOT: the macOS first-launch step must finish before the
 * supervisor boots, before the bridge connects and before the start-at-login first run, and the
 * dashboard opens only once the step said Proceed. Before `boot` the supervisor owns no gateway,
 * so no exit and no Quit may stop one. These are source assertions: the wiring lives in Tauri
 * setup code that no unit test can run, and the step itself has real side effects (it stops
 * processes and rewrites `~/.local/bin`), so it is never run here.
 */

const SRC = join(import.meta.dir, "..", "..", "packages", "ui", "src-tauri", "src");

function read(file: string): string {
  return readFileSync(join(SRC, file), "utf8").replaceAll("\r\n", "\n");
}

/** The brace-balanced block that starts at the first `{` at or after `from`. */
function blockFrom(src: string, from: number): string {
  const open = src.indexOf("{", from);
  if (from < 0 || open < 0) throw new Error("block not found");
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") {
      depth--;
      if (depth === 0) return src.slice(open, i + 1);
    }
  }
  throw new Error("unbalanced block");
}

function blockAfter(src: string, marker: string): string {
  const at = src.indexOf(marker);
  if (at < 0) throw new Error(`missing ${marker}`);
  return blockFrom(src, at);
}

function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

/** Offsets of each needle, which must each appear exactly once in `src`. */
function offsets(src: string, needles: string[]): number[] {
  return needles.map((n) => {
    expect(count(src, n), n).toBe(1);
    return src.indexOf(n);
  });
}

const LIB = read("lib.rs");
const SETUP = blockAfter(LIB, ".setup(|app|");
const SPAWNED = blockAfter(SETUP, "tauri::async_runtime::spawn(async move");
const SUPERVISOR = read("supervisor_run.rs");

describe("lib.rs setup runs the first-launch step before everything that needs it", () => {
  test("the supervisor is spawned (listener first) before the step's task", () => {
    const spawn = SETUP.indexOf("supervisor_run::spawn(");
    expect(spawn).toBeGreaterThan(-1);
    expect(spawn).toBeLessThan(SETUP.indexOf("tauri::async_runtime::spawn(async move"));
  });

  test("the step is awaited, then the window, the login item, boot and the bridge, in order", () => {
    const order = offsets(SPAWNED, [
      "first_launch::run(&handle).await",
      "FirstLaunch::Quit",
      "tray::focus_main(",
      "autostart::first_run(",
      "supervisor_run::boot(",
      "connect_and_run(",
    ]);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  test("Quit exits and returns before the window is shown", () => {
    const quitArm = SPAWNED.slice(
      SPAWNED.indexOf("FirstLaunch::Quit"),
      SPAWNED.indexOf("tray::focus_main("),
    );
    expect(quitArm).toContain(".exit(0)");
    expect(quitArm).toContain("return");
  });

  test("the window opens only on a launch that is not hidden", () => {
    expect(SETUP).toContain("let hidden = is_hidden_launch(std::env::args());");
    expect(SPAWNED).toMatch(/if !hidden \{\s*tray::focus_main\(&handle\);?\s*\}/);
  });

  test("the login item is registered only when the outcome allows it", () => {
    expect(SPAWNED).toMatch(/if login_item \{\s*autostart::first_run\(&handle\);?\s*\}/);
  });

  test("setup has no other focus_main and the file no other first_run", () => {
    expect(count(SETUP, "tray::focus_main(")).toBe(1);
    expect(count(LIB, "autostart::first_run(")).toBe(1);
  });

  test("an OS exit passes booted() to stop_on_exit", () => {
    const exitArm = LIB.slice(LIB.indexOf("RunEvent::Exit"), LIB.indexOf("stop_on_exit_blocking"));
    expect(exitArm).toContain("stop_on_exit(");
    expect(exitArm).toContain("supervisor_run::booted()");
  });
});

describe("supervisor_run.rs boots only when told to (R-PREBOOT)", () => {
  test("spawn sends no Boot; boot does, after finding the handle", () => {
    expect(blockAfter(SUPERVISOR, "pub fn spawn(")).not.toContain("Event::Boot");
    const boot = blockAfter(SUPERVISOR, "pub fn boot(");
    const order = offsets(boot, [
      "try_state::<SupervisorHandle>()",
      "BOOTED.store(true",
      "Event::Boot",
    ]);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(count(SUPERVISOR, "BOOTED.store(")).toBe(1);
  });

  test("quit checks quit_sends_stop before sending Quit", () => {
    const quit = blockAfter(SUPERVISOR, "pub async fn quit(");
    const check = quit.indexOf("quit_sends_stop(");
    expect(check).toBeGreaterThan(-1);
    expect(check).toBeLessThan(quit.indexOf("Event::Quit"));
  });

  test("the renderer's Start Gateway refuses before boot", () => {
    const start = blockAfter(SUPERVISOR, "pub fn supervisor_start(");
    expect(start).toContain("booted()");
    expect(start).toContain("Nimbus is still setting up");
  });
});

describe("the Task 2-3 lint allowances are gone (F1)", () => {
  test("lib.rs declares the cli_link modules without allow attributes", () => {
    expect(LIB).not.toContain("allow(dead_code)");
  });

  test("cli_link.rs and cli_link_exec.rs re-export without a temporary allow", () => {
    expect(read("cli_link.rs")).not.toContain("allow(unused_imports)");
    const exec = read("cli_link_exec.rs");
    const real = exec.indexOf("pub use real::RealSystem;");
    expect(real).toBeGreaterThan(-1);
    expect(exec.slice(exec.lastIndexOf("\n", real - 2), real)).not.toContain("allow(");
  });
});
