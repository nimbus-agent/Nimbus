/**
 * The child's seccomp filter: an x86-64 allowlist.
 *
 * Order of verdicts, first match wins: allow (`SYS_ALLOW`), refuse with EPERM (`SYS_BLOCK_EPERM`),
 * kill (`SYS_KILL_ALWAYS`), and anything else answers ENOSYS ("function not implemented"). A call
 * from another architecture is killed before any of that.
 *
 * Why the default is ENOSYS and not a kill. The default used to be SECCOMP_RET_KILL_PROCESS, and an
 * allowlist can never be complete across distros and CLIs, so each call it missed killed a connector
 * with SIGSYS, exit 159 and no stderr, which nothing could report or diagnose. That cost three
 * separate bugs on real systems: DNS died on glibc's `sendmmsg`, every subprocess died on Bun's
 * `pidfd_open`, and every shell script died on Fedora, where bash calls `getresuid`. ENOSYS refuses
 * the call exactly as the kill did, so confinement is unchanged: only the failure mode differs, from
 * a silent death to an ordinary error that a program reports or falls back from, as it does for a
 * kernel that predates the call. Docker's default profile answers the same way.
 *
 * `clone3` is on no list, so it answers ENOSYS: its flags live in user memory, where a filter cannot
 * read them, so it cannot be told apart from a namespace request. libc and the runtimes fall back to
 * `clone`, which the filter can check, and Docker's default profile answers the same way.
 *
 * The kill stays for two things. A call from the wrong architecture is a 32-bit ABI bypass attempt
 * (the numbers mean other calls there), not a missing entry. And `SYS_KILL_ALWAYS` lists the calls
 * a confined child has no innocent use for and that could be an escape attempt, so loudly
 * ending that process is the better answer than letting it carry on.
 */
import { SYS_ALLOW, SYS_BLOCK_EPERM, SYS_KILL_ALWAYS } from "./seccomp-filter/syscall-lists.ts";
import { SYSCALL_NR } from "./seccomp-filter/syscall-numbers.ts";

export { SYS_ALLOW, SYS_BLOCK_EPERM, SYS_KILL_ALWAYS } from "./seccomp-filter/syscall-lists.ts";
export { SYSCALL_NR } from "./seccomp-filter/syscall-numbers.ts";

const BPF_LD = 0x00,
  BPF_W = 0x00,
  BPF_ABS = 0x20;
const BPF_JMP = 0x05,
  BPF_JEQ = 0x10,
  BPF_K = 0x00;
const BPF_JSET = 0x40;
const BPF_RET = 0x06;
const SECCOMP_DATA_ARG0_OFFSET = 16;
const SECCOMP_DATA_NR_OFFSET = 0;
const SECCOMP_DATA_ARCH_OFFSET = 4;
const AUDIT_ARCH_X86_64 = 0xc000003e;
const SECCOMP_RET_ALLOW = 0x7fff0000;
const SECCOMP_RET_ERRNO_EPERM = 0x00050001;
const SECCOMP_RET_ERRNO_ENOSYS = 0x00050000 | 38;
const SECCOMP_RET_KILL_PROCESS = 0x80000000;

/**
 * `clone` flags that ask for a new namespace. A child that got one could set up a view the outer
 * bwrap never gave it, so a `clone` carrying any of them is killed, the same answer `unshare` gets.
 * Read from the low 32 bits of arg0, as the kernel does. `CLONE_NEWTIME` shares its bit with the
 * exit-signal byte, where 0x80 is not a signal `clone` accepts, so it costs a real call nothing.
 */
const CLONE_NEWTIME = 0x00000080;
const CLONE_NEWNS = 0x00020000;
const CLONE_NEWCGROUP = 0x02000000;
const CLONE_NEWUTS = 0x04000000;
const CLONE_NEWIPC = 0x08000000;
const CLONE_NEWUSER = 0x10000000;
const CLONE_NEWPID = 0x20000000;
const CLONE_NEWNET = 0x40000000;
export const CLONE_NAMESPACE_FLAGS =
  (CLONE_NEWTIME |
    CLONE_NEWNS |
    CLONE_NEWCGROUP |
    CLONE_NEWUTS |
    CLONE_NEWIPC |
    CLONE_NEWUSER |
    CLONE_NEWPID |
    CLONE_NEWNET) >>>
  0;

interface SockFilter {
  code: number;
  jt: number;
  jf: number;
  k: number;
}

function instr(code: number, jt: number, jf: number, k: number): SockFilter {
  return { code, jt, jf, k };
}

function emit(filters: SockFilter[]): Buffer {
  const buf = Buffer.alloc(filters.length * 8);
  for (let i = 0; i < filters.length; i++) {
    const f = filters[i];
    if (f === undefined) continue;
    buf.writeUInt16LE(f.code, i * 8);
    buf.writeUInt8(f.jt, i * 8 + 2);
    buf.writeUInt8(f.jf, i * 8 + 3);
    buf.writeUInt32LE(f.k, i * 8 + 4);
  }
  return buf;
}

/** Optional overrides for testing — production callers omit both parameters. */
export interface SeccompFilterOverrides {
  allowList?: readonly string[];
  blockList?: readonly string[];
  killList?: readonly string[];
}

/**
 * The one call an iac profile answers differently (D2, OR-D2-5). Go 1.23+ (Terraform, its
 * providers, kubectl) probes `pidfd_open` and then `pidfd_send_signal` when it first starts a child;
 * the default filter KILLS a process that calls the second (exit 159), so no provider could start.
 * With ENOSYS Go falls back to its non-pidfd mode (verified). It is removed from the kill list and
 * so lands on the catch-all ENOSYS. Used ONLY through {@link buildIacSeccompFilter}.
 */
export const IAC_ENOSYS_SYSCALLS: readonly string[] = Object.freeze(["pidfd_send_signal"]);

export function buildDefaultSeccompFilter(overrides: SeccompFilterOverrides = {}): Buffer {
  const allowList = overrides.allowList ?? SYS_ALLOW;
  const blockList = overrides.blockList ?? SYS_BLOCK_EPERM;
  const killList = overrides.killList ?? SYS_KILL_ALWAYS;

  const program: SockFilter[] = [];
  program.push(
    instr(BPF_LD | BPF_W | BPF_ABS, 0, 0, SECCOMP_DATA_ARCH_OFFSET),
    instr(BPF_JMP | BPF_JEQ | BPF_K, 1, 0, AUDIT_ARCH_X86_64),
    instr(BPF_RET | BPF_K, 0, 0, SECCOMP_RET_KILL_PROCESS),
    instr(BPF_LD | BPF_W | BPF_ABS, 0, 0, SECCOMP_DATA_NR_OFFSET),
  );

  for (const name of allowList) {
    const nr = SYSCALL_NR[name];
    if (nr === undefined) {
      throw new Error(`unknown syscall in allow list: ${name}`);
    }
    program.push(
      instr(BPF_JMP | BPF_JEQ | BPF_K, 0, 1, nr),
      instr(BPF_RET | BPF_K, 0, 0, SECCOMP_RET_ALLOW),
    );
  }
  for (const name of blockList) {
    const nr = SYSCALL_NR[name];
    if (nr === undefined) {
      throw new Error(`unknown syscall in block list: ${name}`);
    }
    program.push(
      instr(BPF_JMP | BPF_JEQ | BPF_K, 0, 1, nr),
      instr(BPF_RET | BPF_K, 0, 0, SECCOMP_RET_ERRNO_EPERM),
    );
  }
  for (const name of killList) {
    const nr = SYSCALL_NR[name];
    if (nr === undefined) {
      throw new Error(`unknown syscall in kill list: ${name}`);
    }
    program.push(
      instr(BPF_JMP | BPF_JEQ | BPF_K, 0, 1, nr),
      instr(BPF_RET | BPF_K, 0, 0, SECCOMP_RET_KILL_PROCESS),
    );
  }
  // clone: allowed unless it asks for a namespace. It is on no list, so this is its only verdict. Both
  // arms return, so loading arg0 into the accumulator leaves nothing after it to be misread.
  program.push(
    instr(BPF_JMP | BPF_JEQ | BPF_K, 0, 4, SYSCALL_NR["clone"] ?? -1),
    instr(BPF_LD | BPF_W | BPF_ABS, 0, 0, SECCOMP_DATA_ARG0_OFFSET),
    instr(BPF_JMP | BPF_JSET | BPF_K, 0, 1, CLONE_NAMESPACE_FLAGS),
    instr(BPF_RET | BPF_K, 0, 0, SECCOMP_RET_KILL_PROCESS),
    instr(BPF_RET | BPF_K, 0, 0, SECCOMP_RET_ALLOW),
    instr(BPF_RET | BPF_K, 0, 0, SECCOMP_RET_ERRNO_ENOSYS),
  );
  return emit(program);
}

/**
 * The seccomp program of the iac profiles (`connectors/lazy-mesh/iac-runner.ts`, through the
 * policy's `iacProfile` flag, which only `wrapIacServerSpec` sets): the default filter, except that
 * {@link IAC_ENOSYS_SYSCALLS} answer ENOSYS instead of killing. Every other kill, EPERM and allow
 * verdict is unchanged.
 */
export function buildIacSeccompFilter(): Buffer {
  return buildDefaultSeccompFilter({
    killList: SYS_KILL_ALWAYS.filter((n) => !IAC_ENOSYS_SYSCALLS.includes(n)),
  });
}
