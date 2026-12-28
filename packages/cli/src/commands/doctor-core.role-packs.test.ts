import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { captureOutput } from "../../test/helpers/cli-output.ts";
import type { IPCClient } from "../ipc-client/index.ts";
import { doctorPrintPackUpdates, doctorPrintProfile } from "./doctor-core.ts";

const out = captureOutput();

afterAll(() => {
  out.restore();
});

describe("doctorPrintProfile (role packs)", () => {
  beforeEach(() => out.reset());
  const layers = (exists: boolean) => [
    { kind: "base", id: "base", path: "/c/nimbus.toml", exists: true },
    { kind: "profile", id: "work", path: "/c/nimbus.work.toml", exists },
  ];

  it("warns per skipped pack and for a pack list error, each exit 1", () => {
    const exit = doctorPrintProfile({
      runningProfile: "default",
      markerProfile: "default",
      layers: [],
      activePacks: [],
      skippedPacks: [{ packId: "x", reason: "[llm] prefer_local is not pack-settable" }],
    });
    expect(exit).toBe(1);
    expect(out.stdout).toContain(
      '[warn] pack "x" skipped: [llm] prefer_local is not pack-settable',
    );
    out.reset();
    const exit2 = doctorPrintProfile({
      runningProfile: "default",
      markerProfile: "default",
      layers: [],
      packListError: "active.json is not valid JSON",
    });
    expect(exit2).toBe(1);
    expect(out.stdout).toContain("[warn] packs not applied: active.json is not valid JSON");
  });

  const profileBase = { runningProfile: "default", markerProfile: "default", layers: [] };

  it("doctor warns per dropped fleet job and exits 1", () => {
    const exit = doctorPrintProfile({
      ...profileBase,
      droppedFleetJobs: [
        {
          name: "nightly",
          layerKind: "pack",
          layerId: "ops",
          file: "nimbus.ops.toml",
          reason: "agent is not eligible",
        },
        { name: null, file: "nimbus.toml", reason: "[[fleet.job]] needs a name" },
        { name: 5, file: "x" },
      ],
    });
    expect(exit).toBe(1);
    expect(out.stdout).toContain(
      '[warn] fleet job "nightly" dropped (pack:ops, nimbus.ops.toml): agent is not eligible',
    );
    expect(out.stdout).toContain(
      '[warn] fleet job "(unnamed)" dropped (nimbus.toml): [[fleet.job]] needs a name',
    );
  });

  it("doctor is silent without the field", () => {
    expect(doctorPrintProfile(profileBase)).toBe(0);
    expect(out.stdout).not.toContain("fleet job");
  });

  it("doctor strips control characters from a dropped job", () => {
    const exit = doctorPrintProfile({
      ...profileBase,
      droppedFleetJobs: [
        { name: "n\u001b[31m", file: "f\u0007.toml", reason: "bad\r\nline\u009b" },
      ],
    });
    expect(exit).toBe(1);
    expect(out.stdout).toContain('[warn] fleet job "n[31m" dropped (f.toml): badline');
    for (const ch of ["\u001b", "\u0007", "\u009b", "\r"]) {
      expect(out.stdout).not.toContain(ch);
    }
  });

  it("strips control characters from pack ids, reasons and the list error", () => {
    const esc = "\u001b[31m";
    const exit = doctorPrintProfile({
      runningProfile: "default",
      markerProfile: "default",
      layers: [],
      activePacks: [`p${esc}m`],
      skippedPacks: [{ packId: `x${esc}\u0007`, reason: "bad\r\nline\u009b" }],
      packListError: `list\u0000${esc}err`,
    });
    expect(exit).toBe(1);
    expect(out.stdout).toContain('[warn] pack "x[31m" skipped: badline');
    expect(out.stdout).toContain("[warn] packs not applied: list[31merr");
    expect(out.stdout).toContain("[info] packs active: p[31mm");
    for (const ch of ["\u001b", "\u0007", "\u0000", "\u009b", "\r"]) {
      expect(out.stdout).not.toContain(ch);
    }
  });

  it("lists active packs as info, exit 0", () => {
    const exit = doctorPrintProfile({
      runningProfile: "default",
      markerProfile: "default",
      layers: [],
      activePacks: ["pm", "devops"],
      skippedPacks: [],
    });
    expect(exit).toBe(0);
    expect(out.stdout).toContain("[info] packs active: pm, devops");
  });

  it("filters malformed pack fields and prints nothing for an older payload", () => {
    const base = { runningProfile: "default", markerProfile: "default", layers: [] };
    expect(doctorPrintProfile(base)).toBe(0);
    expect(out.stdout).toBe("");
    const exit = doctorPrintProfile({
      ...base,
      activePacks: "pm",
      skippedPacks: [{ packId: "x" }, { reason: "r" }, null, 3, { packId: 1, reason: "r" }],
      packListError: 5,
    });
    expect(exit).toBe(0);
    expect(out.stdout).toBe("");
    const mixed = doctorPrintProfile({ ...base, activePacks: [1, "pm", null] });
    expect(mixed).toBe(0);
    expect(out.stdout).toContain("[info] packs active: pm");
    expect(out.stdout).not.toContain("null");
  });

  it("is silent when an older gateway omits configLayers", () => {
    expect(doctorPrintProfile(undefined)).toBe(0);
    expect(out.stdout).toBe("");
  });

  it("says that a marker which is no profile name stops the next start", () => {
    const exit = doctorPrintProfile({
      runningProfile: "work",
      markerProfile: "bad\u001b[31m name!",
      layers: [],
    });
    expect(exit).toBe(1);
    expect(out.stdout).toContain("will not start with it. Run: nimbus profile switch default");
    expect(out.stdout).not.toContain("restart to apply");
    expect(out.stdout).not.toContain("\u001b");
  });

  it("warns when the marker and the running profile differ", () => {
    const exit = doctorPrintProfile({
      runningProfile: "default",
      markerProfile: "work",
      layers: [],
    });
    expect(exit).toBe(1);
    expect(out.stdout).toContain(
      '[warn] profile: marker says "work" but the gateway runs "default" — restart to apply',
    );
  });

  it("prints an info line, exit 0, when the profile has no file", () => {
    const exit = doctorPrintProfile({
      runningProfile: "work",
      markerProfile: "work",
      layers: layers(false),
    });
    expect(exit).toBe(0);
    expect(out.stdout).toContain(
      '[info] profile "work" has no nimbus.work.toml; running on nimbus.toml alone',
    );
  });

  it("is silent when the profile file exists and the marker agrees", () => {
    expect(
      doctorPrintProfile({ runningProfile: "work", markerProfile: "work", layers: layers(true) }),
    ).toBe(0);
    expect(out.stdout).toBe("");
  });

  it("does not warn when the running profile came from NIMBUS_PROFILE or an argument", () => {
    for (const source of ["env", "argument"]) {
      out.reset();
      const exit = doctorPrintProfile({
        runningProfile: "work",
        runningProfileSource: source,
        markerProfile: "home",
        layers: layers(true),
      });
      expect(exit).toBe(0);
      expect(out.stdout).not.toContain("restart");
    }
  });

  it("warns when a marker-sourced profile's marker has changed since boot", () => {
    const exit = doctorPrintProfile({
      runningProfile: "work",
      runningProfileSource: "marker",
      markerProfile: "home",
      layers: layers(true),
    });
    expect(exit).toBe(1);
    expect(out.stdout).toContain('marker says "home" but the gateway runs "work"');
  });

  it("warns, exit 1, naming a layer the gateway could not read", () => {
    const exit = doctorPrintProfile({
      runningProfile: "work",
      runningProfileSource: "argument",
      markerProfile: "work",
      layers: [
        { kind: "base", id: "base", path: "nimbus.toml", exists: true },
        {
          kind: "profile",
          id: "work",
          path: "nimbus.work.toml",
          exists: false,
          readError: "EISDIR: illegal operation on a directory",
        },
      ],
    });
    expect(exit).toBe(1);
    expect(out.stdout).toContain(
      "[warn] config: could not read nimbus.work.toml (EISDIR: illegal operation on a directory); that layer is ignored, and sections read through the default loader fall back to built-in defaults until it is readable",
    );
    expect(out.stdout).not.toContain("has no nimbus.work.toml");
  });

  it("tolerates malformed layer entries and a non-array layers field", () => {
    const base = { runningProfile: "work", markerProfile: "work" };
    expect(doctorPrintProfile({ ...base, layers: [null, 7, "x", { kind: "profile" }] })).toBe(0);
    expect(doctorPrintProfile({ ...base, layers: "nope" })).toBe(0);
    expect(doctorPrintProfile({ runningProfile: 3 })).toBe(0);
    expect(doctorPrintProfile("nope")).toBe(0);
    expect(out.stdout).toBe("");
  });
});

describe("doctorPrintPackUpdates", () => {
  function byMethod(answer: (method: string) => unknown): Pick<IPCClient, "call"> {
    return {
      call: async <T>(method: string): Promise<T> => answer(method) as T,
    };
  }
  const pack = (id: string, version: string, extra: Record<string, unknown> = {}) => ({
    id,
    name: id,
    version,
    source: "bundled",
    updateAvailable: false,
    ...extra,
  });

  beforeEach(() => {
    out.reset();
  });

  it("one [info] line per profile naming each pack with an update", async () => {
    const client = byMethod(() => ({
      profile: "default",
      installed: [
        pack("pm", "1.0.0", { updateAvailable: true, bundledVersion: "1.1.0" }),
        pack("devops", "1.0.0", {
          updateAvailable: true,
          versionUnknown: true,
          bundledVersion: "1.1.0",
        }),
        pack("other", "2.0.0"),
      ],
    }));
    expect(await doctorPrintPackUpdates(client)).toBeUndefined();
    expect(out.stdout).toBe(
      '[info] pack updates available (profile "default"): pm 1.0.0 -> 1.1.0, devops version unknown -> 1.1.0. Re-install with: nimbus pack install <id>\n',
    );
  });

  it("says a different build when the bundled version is absent", async () => {
    const client = byMethod(() => ({
      profile: "default",
      installed: [pack("pm", "1.0.0", { updateAvailable: true })],
    }));
    expect(await doctorPrintPackUpdates(client)).toBeUndefined();
    expect(out.stdout).toContain("pm 1.0.0 -> a different build.");
  });

  it("says a different build when the bundled version equals the installed one", async () => {
    const client = byMethod(() => ({
      profile: "default",
      installed: [pack("pm", "1.1.0", { updateAvailable: true, bundledVersion: "1.1.0" })],
    }));
    await doctorPrintPackUpdates(client);
    expect(out.stdout).toContain("pm 1.1.0 -> a different build.");
    expect(out.stdout).not.toContain("1.1.0 -> 1.1.0");
  });

  it("says version unknown when the row's version is not a string", async () => {
    const client = byMethod(() => ({
      profile: "default",
      installed: [{ id: "pm", version: 3, updateAvailable: true, bundledVersion: "1.1.0" }],
    }));
    expect(await doctorPrintPackUpdates(client)).toBeUndefined();
    expect(out.stdout).toContain("pm version unknown -> 1.1.0.");
  });

  it("prints nothing for a null pack.list result", async () => {
    expect(await doctorPrintPackUpdates(byMethod(() => null))).toBeUndefined();
    expect(out.stdout).toBe("");
  });

  it("no line when no installed pack has updateAvailable", async () => {
    const client = byMethod(() => ({ profile: "default", installed: [pack("pm", "1.0.0")] }));
    expect(await doctorPrintPackUpdates(client)).toBeUndefined();
    expect(out.stdout).toBe("");
  });

  it("no line and exit 0 when pack.list rejects", async () => {
    const notFound = byMethod(() => {
      throw Object.assign(new Error("Method not found"), { code: -32601 });
    });
    expect(await doctorPrintPackUpdates(notFound)).toBeUndefined();
    const down = byMethod(() => {
      throw new Error("down");
    });
    expect(await doctorPrintPackUpdates(down)).toBeUndefined();
    expect(out.stdout).toBe("");
  });

  it("strips control characters from every printed field", async () => {
    const client = byMethod(() => ({
      profile: "pro\u001bfile",
      installed: [
        pack("i\u001bd", "1.\u001b0.0", { updateAvailable: true, bundledVersion: "1.\u001b1.0" }),
      ],
    }));
    await doctorPrintPackUpdates(client);
    expect(out.stdout).toContain("[info] pack updates available");
    expect(out.stdout).not.toContain("\u001b");
  });

  it("prints nothing for a malformed result and never throws", async () => {
    expect(await doctorPrintPackUpdates(byMethod(() => "garbage"))).toBeUndefined();
    expect(await doctorPrintPackUpdates(byMethod(() => ({ installed: "x" })))).toBeUndefined();
    const rows = byMethod(() => ({
      profile: "default",
      installed: [{ id: 7, version: "1", updateAvailable: true }, null],
    }));
    expect(await doctorPrintPackUpdates(rows)).toBeUndefined();
    expect(out.stdout).toBe("");
  });
});
