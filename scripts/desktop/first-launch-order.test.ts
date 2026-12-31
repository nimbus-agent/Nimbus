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

/** The balanced `open`…`close` span that starts at the first `open` at or after `from`. */
function balancedFrom(src: string, from: number, open = "{", close = "}"): string {
  const start = src.indexOf(open, from);
  if (from < 0 || start < 0) throw new Error(`${open} not found`);
  let depth = 0;
  for (let i = start; i < src.length; i++) {
    if (src[i] === open) depth++;
    else if (src[i] === close) {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error("unbalanced");
}

/** The top-level, trimmed arguments of a balanced `( … )` span (empty trailing comma dropped). */
function topLevelArgs(parens: string): string[] {
  const args: string[] = [];
  let depth = 0;
  let current = "";
  for (const ch of parens.slice(1, -1)) {
    if (ch === "(" || ch === "{" || ch === "[") depth++;
    else if (ch === ")" || ch === "}" || ch === "]") depth--;
    if (ch === "," && depth === 0) {
      args.push(current.trim());
      current = "";
    } else current += ch;
  }
  if (current.trim() !== "") args.push(current.trim());
  return args;
}

/** The arguments of the first `callee(` at or after `from`. */
function argsOfCall(src: string, callee: string, from: number): string[] {
  const at = src.indexOf(`${callee}(`, from);
  if (from < 0 || at < 0) throw new Error(`missing ${callee}(`);
  return topLevelArgs(balancedFrom(src, at + callee.length, "(", ")"));
}

function blockAfter(src: string, marker: string): string {
  const at = src.indexOf(marker);
  if (at < 0) throw new Error(`missing ${marker}`);
  return balancedFrom(src, at);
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

function expectAscending(order: number[]): void {
  expect([...order].sort((a, b) => a - b)).toEqual(order);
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
    expectAscending(
      offsets(SPAWNED, [
        "first_launch::run(&handle).await",
        "FirstLaunch::Quit",
        "tray::focus_main(",
        "autostart::first_run(",
        "supervisor_run::boot(",
        "connect_and_run(",
      ]),
    );
  });

  test("Quit exits and returns before the window is shown", () => {
    const quitArm = SPAWNED.slice(
      SPAWNED.indexOf("FirstLaunch::Quit"),
      SPAWNED.indexOf("tray::focus_main("),
    );
    expect(quitArm).toContain(".exit(0)");
    expect(quitArm).toMatch(/\breturn;/);
  });

  test("the window opens only on a launch that is not hidden", () => {
    expect(SETUP).toContain("let hidden = is_hidden_launch(std::env::args());");
    expect(SPAWNED).toMatch(/if !hidden \{\s*tray::focus_main\(&handle\);?\s*\}/);
  });

  test("the login item is registered only when the outcome allows it", () => {
    // Nor when `nimbus update` started the app: that is no wish to have it at every login.
    expect(SPAWNED).toMatch(
      /if login_item && !std::env::args\(\)\.any\(\|a\| a == UPDATE_REQUESTED_FLAG\) \{\s*autostart::first_run\(&handle\);?\s*\}/,
    );
  });

  test("a waiting update request is followed after boot, and answered when the step quits", () => {
    expect(SPAWNED).toMatch(
      /supervisor_run::boot\(&handle\);\s*update_request_run::at_startup\(&handle\);/,
    );
    expect(SPAWNED).toMatch(
      /FirstLaunch::Quit => \{\s*update_request_run::refuse_at_first_launch_quit\(&handle\);\s*handle\.exit\(0\);/,
    );
  });

  test("setup has no other focus_main and the file no other first_run", () => {
    expect(count(SETUP, "tray::focus_main(")).toBe(1);
    expect(count(LIB, "autostart::first_run(")).toBe(1);
  });

  test("an OS exit passes booted() inside stop_on_exit's arguments", () => {
    // The `RunEvent::Exit` arm itself, not `RunEvent::ExitRequested`.
    const arm = /RunEvent::Exit\s+if\s+stop_on_exit\(/.exec(LIB);
    expect(arm).not.toBeNull();
    const openParen = (arm?.index ?? -1) + (arm?.[0].length ?? 0) - 1;
    const args = topLevelArgs(balancedFrom(LIB, openParen, "(", ")"));
    // `stop_on_exit(quit_started, booted, phase)`: a swap of the two flags must fail here.
    expect(args).toEqual([
      "supervisor_run::quit_started()",
      "supervisor_run::booted()",
      "supervisor_run::current_phase(app)",
    ]);
  });
});

describe("first_launch.rs run falls back without a stray login item (I1)", () => {
  const RUN = blockAfter(read("first_launch.rs"), "pub async fn run(");

  test("exactly two fallbacks: unresolved paths, then a failed blocking task", () => {
    expect(count(RUN, "fallback(")).toBe(2);
  });

  test("a resolve failure passes no location", () => {
    const args = argsOfCall(RUN, "fallback", RUN.indexOf("match resolve("));
    expect(args[1]).toBe("None");
    expect(args[2]).toContain("cli-link: skipped: ");
  });

  test("a join failure passes the location copied out before spawn_blocking", () => {
    const copied = RUN.indexOf("let location = setup.location;");
    expect(copied).toBeGreaterThan(-1);
    expect(copied).toBeLessThan(RUN.indexOf("spawn_blocking("));
    const args = argsOfCall(RUN, "fallback", RUN.indexOf("match joined"));
    expect(args[1]).toBe("Some(location)");
  });
});

describe("supervisor_run.rs boots only when told to (R-PREBOOT)", () => {
  test("spawn sends no Boot; boot does, after finding the handle", () => {
    expect(blockAfter(SUPERVISOR, "pub fn spawn(")).not.toContain("Event::Boot");
    const boot = blockAfter(SUPERVISOR, "pub fn boot(");
    expectAscending(
      offsets(boot, ["try_state::<SupervisorHandle>()", "boot_in(&LIFE", "Event::Boot"]),
    );
  });

  test("boot_in refuses after a quit and sends under the same lock (M4)", () => {
    const bootIn = blockAfter(SUPERVISOR, "fn boot_in(");
    expectAscending(offsets(bootIn, ["if l.quitting", "l.booted = true", "send()"]));
    expect(count(SUPERVISOR, "booted = true")).toBe(1);
  });

  test("quit exits before sending Quit unless the supervisor booted", () => {
    const quit = blockAfter(SUPERVISOR, "pub async fn quit(");
    const cond = "if !quit_sends_stop(booted())";
    const at = quit.indexOf(cond);
    expect(at).toBeGreaterThan(-1);
    const early = balancedFrom(quit, at + cond.length);
    expect(early).toContain("app.exit(0);");
    expect(early).toMatch(/\breturn;/);
    const earlyEnd = quit.indexOf(early, at) + early.length;
    expect(earlyEnd).toBeLessThan(quit.indexOf("Event::Quit"));
  });

  test("the renderer's Start Gateway refuses before boot", () => {
    const start = blockAfter(SUPERVISOR, "pub fn supervisor_start(");
    expect(start).toContain("if !booted()");
    expect(start).toContain("Nimbus is still setting up");
  });
});

describe("the Task 2-3 lint allowances are gone (F1)", () => {
  test("lib.rs declares the cli_link modules without allow attributes", () => {
    expect(LIB).not.toContain("allow(dead_code)");
    expect(LIB).not.toContain("allow(unused");
  });

  test("cli_link.rs and cli_link_exec.rs carry no temporary allow", () => {
    expect(read("cli_link.rs")).not.toContain("allow(unused_imports)");
    expect(read("cli_link_exec.rs")).not.toContain("allow(");
  });
});
