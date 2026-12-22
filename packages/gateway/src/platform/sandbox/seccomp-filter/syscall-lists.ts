/** Which calls a confined child may make, which are refused with EPERM and which kill it. */

export const SYS_ALLOW: readonly string[] = Object.freeze([
  "read",
  "write",
  "open",
  "openat",
  "close",
  "stat",
  "fstat",
  "lstat",
  "mmap",
  "mprotect",
  "munmap",
  "brk",
  "rt_sigaction",
  "rt_sigprocmask",
  "rt_sigreturn",
  // No program asks for this one: the kernel makes it, through the filter, to resume a timed sleep
  // (`futex`, `nanosleep`, `poll`) that a signal woke with nothing to run. A thread is woken that way
  // when another thread takes the signal first, or by a stop and continue. Answered ENOSYS, the sleep
  // itself seemed to fail: when a Bun child's subprocess exited, one thread took the SIGCHLD and another
  // woke for nothing, and in about 1 run in 500 glibc read that ENOSYS as fatal and aborted ("The futex
  // facility returned an unexpected error code", exit 134). It takes no arguments and grants nothing:
  // it continues only a call the filter already allowed, with what the kernel saved.
  "restart_syscall",
  "ioctl",
  "pread64",
  "pwrite64",
  // Bun writes its transpile cache with `pwritev`, and answering ENOSYS makes it drop the cache.
  "preadv",
  "pwritev",
  "readv",
  "writev",
  "access",
  "faccessat",
  "pipe",
  "pipe2",
  "select",
  "pselect6",
  "poll",
  "ppoll",
  "epoll_create1",
  "epoll_ctl",
  "epoll_pwait",
  "dup",
  "dup2",
  "dup3",
  "nanosleep",
  "clock_gettime",
  "clock_nanosleep",
  "getpid",
  "gettid",
  "getuid",
  "geteuid",
  "getgid",
  "getegid",
  "getpgrp",
  "getppid",
  "getrandom",
  "fork",
  "vfork",
  "epoll_wait",
  "execve",
  "execveat",
  "wait4",
  "waitid",
  "exit",
  "exit_group",
  "rt_sigtimedwait",
  "arch_prctl",
  "set_tid_address",
  "set_robust_list",
  "prlimit64",
  "getrlimit",
  "socket",
  "socketpair",
  "bind",
  "connect",
  "accept",
  "accept4",
  "listen",
  "sendto",
  "recvfrom",
  "sendmsg",
  "recvmsg",
  "shutdown",
  "getsockname",
  "getpeername",
  "getsockopt",
  "setsockopt",
  "futex",
  "madvise",
  "mincore",
  "mremap",
  "msync",
  "sched_yield",
  "sched_getaffinity",
  "sched_setaffinity",
  "uname",
  "chdir",
  "getcwd",
  "fcntl",
  "lseek",
  "unlink",
  "unlinkat",
  "mkdir",
  "mkdirat",
  "rmdir",
  "rename",
  "renameat",
  "renameat2",
  "chmod",
  "fchmod",
  "fchmodat",
  "chown",
  "fchown",
  "fchownat",
  "link",
  "linkat",
  "symlink",
  "symlinkat",
  "readlink",
  "readlinkat",
  "statfs",
  "fstatfs",
  "getdents",
  "getdents64",
  "utime",
  "utimes",
  "utimensat",
  "futimesat",
  "statx",
  "openat2",
  // Modern-runtime calls (glibc startup + Bun event loop) — without these they fail with ENOSYS
  // (before the default changed, they killed every wrapped connector) on a current distro. None grant privilege: they are
  // thread/registration (rseq, sigaltstack, membarrier), stat (newfstatat), event-loop fds
  // (eventfd2, timerfd_*), fd hygiene (close_range), scheduling (sched_setscheduler), process
  // metadata (prctl, sysinfo).
  "newfstatat",
  "rseq",
  "prctl",
  "sysinfo",
  "eventfd2",
  "close_range",
  "timerfd_create",
  "timerfd_settime",
  "sigaltstack",
  "sched_setscheduler",
  "membarrier",
  // Hit once a wrapped connector processes a request: Bun's epoll event loop (epoll_pwait2),
  // thread/signal management (rt_sigsuspend, tgkill) and vectored positioned reads (preadv2).
  // None grant privilege — they are I/O wait + intra-process signalling.
  "epoll_pwait2",
  "rt_sigsuspend",
  "tgkill",
  "preadv2",
  // Needed the moment a sandboxed workload writes a file through an idiomatic API rather than a
  // raw fd. Measured on Bun 1.3 under this filter: `openSync`+`writeSync`+`closeSync` survives,
  // but BOTH `fs.writeFileSync` and `Bun.write` are SIGSYS-killed with no stderr at all — they
  // truncate through `ftruncate` rather than relying solely on `O_TRUNC`. Without this the
  // `--allow-fs-write` grant is nearly useless: the sandbox permits the write it was asked to
  // permit, and the process dies anyway, for a reason nothing surfaces.
  //
  // It grants no privilege, on the same reasoning as every entry above: `ftruncate` acts on an
  // ALREADY-OPEN fd, so it can only affect a file the bind mounts already made writable. It
  // cannot open anything, reach outside the mounts, or change what is reachable.
  "ftruncate",
  // glibc's resolver sends its A and AAAA queries together with `sendmmsg`. Without it DNS
  // fails on its first lookup on Ubuntu 24.04 (it used to kill the child with no stderr at all), so
  // a network connector started and then failed its first request. It grants nothing
  // `sendto` and `sendmsg` above do not: it is several of the same send on an open socket.
  "sendmmsg",
  // Bun's `child_process.spawn` and `Bun.spawn` call it on the subprocess they just started, to wait
  // for it. Without it a child that ran any subprocess was SIGSYS-killed with no stderr, in every
  // network mode. Measured with strace on Bun 1.4. It grants no reach: a pidfd names a process this
  // one can already see in its own pid namespace.
  "pidfd_open",
  // The rest of what an ordinary program does to its own children, which a connector's CLI is. Each
  // one here SIGSYS-killed the child with no stderr, measured on Bun 1.4.
  //
  // Signals: `child.kill()` and `process.kill(pid, 0)`. Every spawn passes `--unshare-pid`, in every
  // network mode, so a pid here names only a process in the child's own namespace, and `-1` reaches
  // only those. `buildBwrapArgv`'s test pins that. `tgkill` is listed above.
  "kill",
  "tkill",
  // Durability of a file the bind mounts already made writable. They open nothing.
  "fsync",
  "fdatasync",
  // This process's own file mode mask.
  "umask",
  // Sessions and process groups, within the pid namespace: `detached: true`, and a shell's job
  // control. bwrap's `--new-session` has already cut the child off the host's terminal, so a new
  // session cannot get back to it.
  "setsid",
  "setpgid",
  "getsid",
  "getpgid",
  // What strace showed the real CLIs call that the list above lacked. `gcloud` is a bash script, and
  // bash tests a file with `faccessat2`, which is `faccessat` with flags and reads no more than it
  // does. `cat` and the Python in `aws` and `az` call `fadvise64`, a read-ahead hint on an open fd.
  "faccessat2",
  "fadvise64",
  // On Fedora `/usr/bin/sh` is bash, which reads its own ids and scheduler at startup, so every shell
  // script died there before its first line, while Debian's dash passed. `id` calls `getgroups`. All
  // four only read this process's own credentials.
  "getresuid",
  "getresgid",
  "getgroups",
  "sched_getscheduler",
  // NOT here, on purpose, and the filter's test pins that they stay killed: `pidfd_getfd` copies a
  // descriptor out of another process, `pidfd_send_signal` signals through a descriptor that may
  // have been handed in from outside the namespace, and `setns` enters another namespace. `ptrace`
  // stays in `SYS_BLOCK_EPERM`.
  // Harmless calls an ordinary CLI makes, added when the default became ENOSYS. Each acts on an
  // already-open fd, on a path the bind mounts already made reachable, on this process's own clocks,
  // timers, signals or scheduling, or reads its own state; none opens a new route out or grants privilege.
  "flock",
  "getrusage",
  "truncate",
  "fallocate",
  "copy_file_range",
  "sendfile",
  "gettimeofday",
  "time",
  "times",
  "alarm",
  "setitimer",
  "getitimer",
  "inotify_init1",
  "inotify_add_watch",
  "inotify_rm_watch",
  "signalfd4",
  "splice",
  "sched_getparam",
  "ioprio_get",
  "pause",
  "getpriority",
  "sync",
  "syncfs",
  "capget",
  // Left unlisted on purpose, so they answer ENOSYS: `memfd_create`, `mknodat`, `shmget`, `semget`,
  // `mlock`, `setpriority`, `rt_sigqueueinfo`.
]);

export const SYS_BLOCK_EPERM: readonly string[] = Object.freeze([
  "ptrace",
  "process_vm_readv",
  "process_vm_writev",
  "mount",
  "umount2",
  "setuid",
  "setgid",
  "setreuid",
  "setregid",
  "setresuid",
  "setresgid",
  "setfsuid",
  "setfsgid",
  "bpf",
  "kexec_load",
  "kexec_file_load",
  "init_module",
  "finit_module",
  "delete_module",
  "pivot_root",
  "chroot",
  "swapon",
  "swapoff",
  "reboot",
  "quotactl",
  "iopl",
  "ioperm",
  "personality",
  "keyctl",
  "add_key",
  "request_key",
  "move_pages",
  "migrate_pages",
  "mbind",
  "set_mempolicy",
  "get_mempolicy",
  "userfaultfd",
  "perf_event_open",
  "io_uring_setup",
  "io_uring_enter",
  "io_uring_register",
]);

/**
 * Calls a confined child has no innocent use for and that could mean an escape attempt: they reach
 * other processes or namespaces, the mount table, kernel modules or the machine's clock and state,
 * or are known building blocks of exploits. They are killed (SIGSYS), not refused, so an attempt
 * ends the process loudly. Calls already in `SYS_BLOCK_EPERM` (mount, bpf, ...) stay there and answer
 * EPERM; none is repeated here.
 */
export const SYS_KILL_ALWAYS: readonly string[] = Object.freeze([
  "pidfd_getfd",
  "pidfd_send_signal",
  "setns",
  "unshare",
  "move_mount",
  "open_tree",
  "fsopen",
  "fsconfig",
  "fsmount",
  "fspick",
  "open_by_handle_at",
  "name_to_handle_at",
  "acct",
  "settimeofday",
  "clock_settime",
  "adjtimex",
  "lookup_dcookie",
  "nfsservctl",
  "vmsplice",
]);
