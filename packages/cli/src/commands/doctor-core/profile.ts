/** `nimbus doctor` lines for the running profile, its config layers, role packs and fleet jobs. */

import type { IPCClient } from "../../ipc-client/index.ts";
import { PROFILE_NAME_RE } from "../../lib/active-profile.ts";
import { stripControlChars } from "../../lib/strip-control-chars.ts";

function packFromVersion(versionUnknown: boolean, version: unknown): string {
  if (versionUnknown || typeof version !== "string") return "version unknown";
  return stripControlChars(version);
}

/**
 * Role packs: one `[info]` line naming each installed pack the bundled copy differs from. "Update
 * available" means the digest differs, not that the bundled copy is newer, so a missing
 * `bundledVersion` prints "a different build". Never affects the exit code (a stale pack is not a fault), and
 * silent when the gateway cannot answer `pack.list` (an older binary, or any error).
 */
export async function doctorPrintPackUpdates(client: Pick<IPCClient, "call">): Promise<void> {
  const raw = await client.call<unknown>("pack.list", {}).catch(() => undefined);
  if (raw === null || typeof raw !== "object") return;
  const { profile, installed } = raw as { profile?: unknown; installed?: unknown };
  if (typeof profile !== "string" || !Array.isArray(installed)) return;
  const updates: string[] = [];
  for (const row of installed as unknown[]) {
    if (row === null || typeof row !== "object") continue;
    const p = row as {
      id?: unknown;
      version?: unknown;
      updateAvailable?: unknown;
      bundledVersion?: unknown;
      versionUnknown?: unknown;
    };
    if (p.updateAvailable !== true || typeof p.id !== "string") continue;
    const from = packFromVersion(p.versionUnknown === true, p.version);
    // An equal version means the digest differs with no version bump: "1.1.0 -> 1.1.0" would
    // read as a no-op.
    const to =
      typeof p.bundledVersion === "string" && p.bundledVersion !== p.version
        ? stripControlChars(p.bundledVersion)
        : "a different build";
    updates.push(`${stripControlChars(p.id)} ${from} -> ${to}`);
  }
  if (updates.length > 0) {
    console.log(
      `[info] pack updates available (profile "${stripControlChars(profile)}"): ${updates.join(", ")}. Re-install with: nimbus pack install <id>`,
    );
  }
}

/**
 * Profile lines from `diag.snapshot.configLayers`. The field is optional: an older gateway omits it
 * and doctor stays silent. A marker the next restart would apply is a `[warn]`, as is a layer the
 * gateway could not read; a profile with no file is `[info]` only and never changes the exit code.
 */
export function doctorPrintProfile(raw: unknown): number {
  if (raw === null || typeof raw !== "object") return 0;
  const c = raw as {
    runningProfile?: unknown;
    runningProfileSource?: unknown;
    markerProfile?: unknown;
    layers?: unknown;
    activePacks?: unknown;
    skippedPacks?: unknown;
    packListError?: unknown;
    droppedFleetJobs?: unknown;
  };
  if (typeof c.runningProfile !== "string") return 0;
  let exit = 0;
  const running = c.runningProfile;
  // An argument or NIMBUS_PROFILE beats the marker, so a restart would not apply it. A gateway
  // that predates `runningProfileSource` is treated as marker-resolved.
  const markerDecides =
    c.runningProfileSource === undefined ||
    c.runningProfileSource === "marker" ||
    c.runningProfileSource === "default";
  if (markerDecides && typeof c.markerProfile === "string" && c.markerProfile !== running) {
    const says = `[warn] profile: marker says ${JSON.stringify(c.markerProfile)} but the gateway runs "${running}"`;
    console.log(
      PROFILE_NAME_RE.test(c.markerProfile)
        ? `${says} — restart to apply`
        : `${says}; that is not a profile name, and the gateway will not start with it. Run: nimbus profile switch default`,
    );
    exit = 1;
  }
  const layers = Array.isArray(c.layers) ? (c.layers as unknown[]).filter(isLayerRecord) : [];
  for (const l of layers) {
    if (typeof l.readError === "string") {
      console.log(
        `[warn] config: could not read ${String(l.path)} (${l.readError}); that layer is ignored, and sections read through the default loader fall back to built-in defaults until it is readable`,
      );
      exit = 1;
    }
  }
  const own = layers.find((l) => l.kind === "profile" && l.id === running);
  if (running !== "default" && own?.exists === false && own.readError === undefined) {
    console.log(
      `[info] profile "${running}" has no nimbus.${running}.toml; running on nimbus.toml alone`,
    );
  }
  return Math.max(exit, doctorPrintPacks(c), doctorPrintFleetJobs(c));
}

/** One warning per fleet job the gateway dropped; silent when the field is absent (older gateway). */
function doctorPrintFleetJobs(c: { droppedFleetJobs?: unknown }): number {
  const dropped = Array.isArray(c.droppedFleetJobs) ? (c.droppedFleetJobs as unknown[]) : [];
  let exit = 0;
  for (const d of dropped) {
    if (d === null || typeof d !== "object") continue;
    const { name, file, reason, layerKind, layerId } = d as {
      name?: unknown;
      file?: unknown;
      reason?: unknown;
      layerKind?: unknown;
      layerId?: unknown;
    };
    if (name !== null && typeof name !== "string") continue;
    if (typeof file !== "string" || typeof reason !== "string") continue;
    const shown = name === null ? "(unnamed)" : stripControlChars(name);
    const layer =
      typeof layerKind === "string" && typeof layerId === "string"
        ? `${stripControlChars(layerKind)}:${stripControlChars(layerId)}, `
        : "";
    console.log(
      `[warn] fleet job "${shown}" dropped (${layer}${stripControlChars(file)}): ${stripControlChars(reason)}`,
    );
    exit = 1;
  }
  return exit;
}

/** Pack lines; each field is optional and filtered like `layers`, so an older gateway prints nothing. */
function doctorPrintPacks(c: {
  activePacks?: unknown;
  skippedPacks?: unknown;
  packListError?: unknown;
}): number {
  let exit = 0;
  const skipped = Array.isArray(c.skippedPacks) ? (c.skippedPacks as unknown[]) : [];
  for (const s of skipped) {
    if (s === null || typeof s !== "object") continue;
    const { packId, reason } = s as { packId?: unknown; reason?: unknown };
    if (typeof packId !== "string" || typeof reason !== "string") continue;
    console.log(`[warn] pack "${stripControlChars(packId)}" skipped: ${stripControlChars(reason)}`);
    exit = 1;
  }
  if (typeof c.packListError === "string") {
    console.log(`[warn] packs not applied: ${stripControlChars(c.packListError)}`);
    exit = 1;
  }
  const active = Array.isArray(c.activePacks)
    ? (c.activePacks as unknown[]).filter((p): p is string => typeof p === "string")
    : [];
  if (active.length > 0) {
    console.log(`[info] packs active: ${active.map(stripControlChars).join(", ")}`);
  }
  return exit;
}

type LayerRecord = {
  kind?: unknown;
  id?: unknown;
  path?: unknown;
  exists?: unknown;
  readError?: unknown;
};

function isLayerRecord(l: unknown): l is LayerRecord {
  return l !== null && typeof l === "object";
}
