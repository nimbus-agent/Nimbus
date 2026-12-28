import { describe, expect, test } from "bun:test";
import {
  BWRAP_APPARMOR_PROFILE_PATH,
  bwrapApparmorInstallShell,
  bwrapApparmorRemoveShell,
  createDoctorBwrapDeps,
  type DoctorBwrapHost,
} from "./doctor-bwrap.ts";
import { HELPER_BESIDE } from "./testing/doctor-bwrap.test-helpers.ts";

const INSTALLED_HELPER = "/usr/lib/nimbus/bin/nimbus-sandbox-helper";

const RESTRICT = "/proc/sys/kernel/apparmor_restrict_unprivileged_userns";

/** A stock Ubuntu 24.04 unless a test says otherwise. */
function host(over: Partial<DoctorBwrapHost> = {}, files?: readonly string[]): DoctorBwrapHost {
  const present = new Set(files ?? ["/usr/bin/bwrap", "/etc/apparmor.d/abi/4.0"]);
  return {
    exists: (p) => present.has(p),
    read: () => "1\n",
    which: () => "/usr/sbin/apparmor_parser",
    env: () => undefined,
    execPath: "/home/owner/.local/bin/nimbus",
    ...over,
  };
}

describe("createDoctorBwrapDeps", () => {
  test("the default host answers without throwing, whatever this machine is", () => {
    const real = createDoctorBwrapDeps("linux");
    expect(typeof real.apparmorFixApplies("/usr/bin/bwrap")).toBe("boolean");
    const found = real.findBwrap();
    expect(found === null || typeof found === "string").toBe(true);
  });

  test("finds the first candidate, and no candidate means null", () => {
    expect(createDoctorBwrapDeps("linux", host()).findBwrap()).toBe("/usr/bin/bwrap");
    expect(createDoctorBwrapDeps("linux", host({}, [])).findBwrap()).toBeNull();
  });

  test("NIMBUS_BWRAP_PATH wins, and a missing override does not fall back to a candidate", () => {
    const env = () => "/opt/bwrap";
    expect(createDoctorBwrapDeps("linux", host({ env }, ["/opt/bwrap"])).findBwrap()).toBe(
      "/opt/bwrap",
    );
    expect(createDoctorBwrapDeps("linux", host({ env })).findBwrap()).toBeNull();
  });

  test("an empty override is no override", () => {
    const env = () => "";
    expect(createDoctorBwrapDeps("linux", host({ env })).findBwrap()).toBe("/usr/bin/bwrap");
  });

  describe("findHelper, in the gateway's order", () => {
    const find = (h: DoctorBwrapHost) => createDoctorBwrapDeps("linux", h).findHelper();
    const OVERRIDE = "/opt/helper";
    const overriding = () => OVERRIDE;

    test("a set override wins over a helper beside the program", () => {
      expect(find(host({ env: overriding }, [OVERRIDE, HELPER_BESIDE]))).toEqual({
        kind: "found",
        path: OVERRIDE,
      });
    });

    test("an override naming nothing does not fall through to a real helper", () => {
      expect(find(host({ env: overriding }, [HELPER_BESIDE]))).toEqual({
        kind: "override-missing",
        path: OVERRIDE,
      });
    });

    test("then beside the program, as a tarball and an AppImage install it", () => {
      expect(find(host({}, [HELPER_BESIDE, INSTALLED_HELPER]))).toEqual({
        kind: "found",
        path: HELPER_BESIDE,
      });
    });

    test("then the package's directory", () => {
      expect(find(host({}, [INSTALLED_HELPER]))).toEqual({ kind: "found", path: INSTALLED_HELPER });
    });

    test("nowhere is missing", () => {
      expect(find(host({}, []))).toEqual({ kind: "missing" });
    });

    test("an empty override is no override", () => {
      expect(find(host({ env: () => "" }, [HELPER_BESIDE]))).toEqual({
        kind: "found",
        path: HELPER_BESIDE,
      });
    });
  });

  test("the default ids are this process's", () => {
    const { ids } = createDoctorBwrapDeps("linux", host());
    expect(ids().uid).toBe(process.getuid?.() ?? 0);
    expect(ids().gid).toBe(process.getgid?.() ?? 0);
  });

  test("run reports the real exit code and stderr", () => {
    const { run } = createDoctorBwrapDeps("linux", host());
    const r = run([process.execPath, "-e", "console.error('nope'); process.exit(3)"]);
    expect(r.code).toBe(3);
    expect(r.stderr).toContain("nope");
  });

  test("run reports a binary that cannot start rather than throwing", () => {
    const { run } = createDoctorBwrapDeps("linux", host());
    const r = run(["/no/such/nimbus-binary"]);
    expect(r.code === null || r.code !== 0).toBe(true);
  });

  describe("apparmorFixApplies matches what the install block would do", () => {
    const applies = (h: DoctorBwrapHost): boolean =>
      createDoctorBwrapDeps("linux", h).apparmorFixApplies("/usr/bin/bwrap");

    test("stock Ubuntu 24.04: yes", () => {
      expect(applies(host())).toBe(true);
    });

    test("restriction off: no", () => {
      expect(applies(host({ read: () => "0\n" }))).toBe(false);
    });

    test("no such sysctl: no", () => {
      const read = (p: string): string => {
        expect(p).toBe(RESTRICT);
        throw new Error("ENOENT");
      };
      expect(applies(host({ read }))).toBe(false);
    });

    test("an AppArmor too old for the rule: no", () => {
      expect(applies(host({}, ["/usr/bin/bwrap"]))).toBe(false);
    });

    test("a bwrap other than the profile's path: no, even when /usr/bin/bwrap also exists", () => {
      const deps = createDoctorBwrapDeps("linux", host());
      expect(deps.apparmorFixApplies("/opt/bwrap")).toBe(false);
    });

    test("a bwrap profile already installed: no", () => {
      for (const existing of ["/etc/apparmor.d/bwrap", "/etc/apparmor.d/bwrap-userns-restrict"]) {
        const files = ["/usr/bin/bwrap", "/etc/apparmor.d/abi/4.0", existing];
        expect(applies(host({}, files))).toBe(false);
      }
    });

    test("no apparmor_parser: no", () => {
      expect(applies(host({ which: () => null }))).toBe(false);
    });
  });
});

describe("the AppArmor shell blocks", () => {
  test("the profile allows user namespaces for /usr/bin/bwrap and names nothing else", () => {
    const block = bwrapApparmorInstallShell(false);
    expect(block).toContain("'profile nimbus-bwrap /usr/bin/bwrap flags=(unconfined) {'");
    expect(block).toContain("'  userns,'");
    expect(block.match(/'profile /g)?.length).toBe(1);
  });

  test("install is skipped where the rule cannot parse or a bwrap profile already exists", () => {
    const block = bwrapApparmorInstallShell(false);
    expect(block).toContain("[ -e /proc/sys/kernel/apparmor_restrict_unprivileged_userns ]");
    expect(block).toContain("[ -e /etc/apparmor.d/abi/4.0 ]");
    expect(block).toContain("[ ! -e /etc/apparmor.d/bwrap ]");
  });

  test("every line continuation is ONE backslash, so sh joins the condition into one command", () => {
    for (const sudo of [true, false]) {
      for (const block of [bwrapApparmorInstallShell(sudo), bwrapApparmorRemoveShell(sudo)]) {
        const continued = block.split("\n").filter((line) => line.endsWith("\\"));
        for (const line of continued) expect(line).not.toMatch(/\\\\$/);
      }
    }
    expect(
      bwrapApparmorInstallShell(false)
        .split("\n")
        .filter((l) => l.endsWith(" \\")),
    ).toHaveLength(2);
  });

  test("a failed load removes the file, so it cannot fail at every boot", () => {
    expect(bwrapApparmorInstallShell(false)).toContain(`rm -f ${BWRAP_APPARMOR_PROFILE_PATH}`);
  });

  test("sudo appears only in the form that asks for it", () => {
    expect(bwrapApparmorInstallShell(false)).not.toContain("sudo");
    expect(bwrapApparmorRemoveShell(false)).not.toContain("sudo");
    expect(bwrapApparmorInstallShell(true)).toContain(`sudo apparmor_parser -r`);
    expect(bwrapApparmorRemoveShell(true)).toContain(`sudo apparmor_parser -R`);
  });
});
