// packages/gateway/src/connectors/lazy-mesh/iac-runner/iac-profile.ts
// The six per-run sandbox profiles of the IaC runner, as pure functions of one request (invariants
// I15, I50; static D43(d)): what each kind may reach, read and write, and its non-credential env.
// The runner (`../iac-runner.ts`) builds the child from them.
import { dirname, join } from "node:path";

import type { ExtensionManifest } from "../../../extensions/manifest.ts";
import {
  IAC_TERRAFORM_INIT_HOSTS,
  iacCfnHosts,
  iacTerraformHosts,
} from "../../connector-writes/iac-clouds.ts";
import { manifestForFirstParty } from "../first-party-manifests.ts";
import { listOf, setEnvIfDefined, uniq } from "./iac-list-util.ts";
import type { IacProfile, IacProfileKind, IacProfileRequest } from "./iac-profile-types.ts";

const PROFILE_ID_PREFIX = "com.nimbus.iac-";

/** The profile id of a run: new on every run. */
export function iacProfileId(kind: IacProfileKind, runId: string): string {
  return `${PROFILE_ID_PREFIX}${kind}.${runId}`;
}

/** What one profile kind may reach, read and write, before the manifest is assembled. */
interface KindGrants {
  readonly network: readonly string[];
  readonly declaredRead: readonly string[];
  readonly write: readonly string[];
}

/** Phase 1 of a profile: the network, reads and writes of its kind (and the env they need). */
function kindGrants(
  req: IacProfileRequest,
  wd: readonly string[],
  env: Record<string, string>,
): KindGrants {
  let network: string[] = [];
  let declaredRead: string[] = [];
  let write: string[] = [];
  switch (req.kind) {
    case "plan":
      network = [...iacTerraformHosts(req.clouds), ...req.net];
      declaredRead = [...req.installTrees, ...(req.credentialFiles ?? [])];
      write = [...wd, ...(req.stagingDir === undefined ? [] : [req.stagingDir])];
      setEnvIfDefined(env, "NIMBUS_IAC_PLAN_DIR", req.stagingDir);
      break;
    case "init":
      // The plan's hosts (a backend such as S3 is read at init) plus the registry the providers
      // and registry modules come from; it writes `.terraform/` and the lock file, nothing else.
      network = [...iacTerraformHosts(req.clouds), ...IAC_TERRAFORM_INIT_HOSTS, ...req.net];
      declaredRead = [...req.installTrees, ...(req.credentialFiles ?? [])];
      write = [...wd];
      break;
    case "show":
      // No network, no credential, no write: it renders one saved plan and nothing else.
      declaredRead = [...wd, ...listOf(req.approvedRunDir), ...req.installTrees];
      setEnvIfDefined(env, "NIMBUS_IAC_PLAN_DIR", req.approvedRunDir);
      break;
    case "apply":
      network = [...iacTerraformHosts(req.clouds), ...req.net];
      declaredRead = [
        ...listOf(req.approvedRunDir),
        ...req.installTrees,
        ...(req.credentialFiles ?? []),
      ];
      write = [...wd];
      setEnvIfDefined(env, "NIMBUS_IAC_PLAN_DIR", req.approvedRunDir);
      break;
    case "cfn":
      network = iacCfnHosts(req.region ?? "");
      declaredRead = [...req.installTrees];
      write = req.scratchDir === undefined ? [] : [req.scratchDir];
      setEnvIfDefined(env, "NIMBUS_CONNECTOR_SCRATCH_DIR", req.scratchDir);
      break;
    case "kube":
      return kubeGrants(req, env);
  }
  return { network, declaredRead, write };
}

/**
 * The kube profile's grants (D3a). One owner-approved API server (an owner-configured entry: a
 * private or loopback cluster is reachable because the owner chose it; no wildcard). The ONLY
 * credential is the gateway's copy; the ONLY writable path is this call's scratch directory.
 */
function kubeGrants(req: IacProfileRequest, env: Record<string, string>): KindGrants {
  const network = req.server === undefined ? [] : [req.server];
  const declaredRead = [
    ...req.installTrees,
    ...(req.kubeconfigFile === undefined ? [] : [dirname(req.kubeconfigFile)]),
  ];
  const write = req.scratchDir === undefined ? [] : [req.scratchDir];
  if (req.kubeconfigFile !== undefined) env["KUBECONFIG"] = req.kubeconfigFile;
  if (req.context !== undefined) env["KUBE_CONTEXT"] = req.context;
  if (req.scratchDir !== undefined) {
    env["NIMBUS_CONNECTOR_SCRATCH_DIR"] = req.scratchDir;
    env["KUBECACHEDIR"] = join(req.scratchDir, "cache");
  }
  return { network, declaredRead, write };
}

/**
 * The hosts the owner configured (rather than the first-party table): the kube server, a terraform
 * plan's or apply's owner-typed extra hosts; none for show and cfn.
 */
function ownerConfiguredHosts(
  req: IacProfileRequest,
  network: readonly string[],
): readonly string[] {
  if (req.kind === "kube") return network;
  return req.kind === "show" || req.kind === "cfn" ? [] : req.net;
}

/**
 * The profile of one call, per the plan's table (section 2.7 as corrected by the Task 0 probe).
 * PURE: `show` has no network and writes nothing; `read` is always (declared reads) UNION (writes).
 * Two phases in order: the kind's grants (`kindGrants`), then the manifest built from them.
 */
export function buildIacProfile(req: IacProfileRequest): IacProfile {
  const { kind } = req;
  const env: Record<string, string> = {};
  const terraform = kind !== "cfn" && kind !== "kube";
  if (terraform) {
    env["TF_IN_AUTOMATION"] = "1";
    env["TF_INPUT"] = "0";
    env["CHECKPOINT_DISABLE"] = "1";
  }
  const { network, declaredRead, write } = kindGrants(req, listOf(req.workdir), env);
  const writes = uniq(write);
  const reads = uniq([...declaredRead, ...writes]);
  const base = manifestForFirstParty(
    kind === "kube" ? "kubernetes" : "iac",
    terraform && kind !== "show" ? req.clouds.map((c) => `iac_${c}`) : [],
  );
  const owned = ownerConfiguredHosts(req, network);
  const manifest: ExtensionManifest = {
    ...base,
    id: iacProfileId(kind, req.runId),
    permissions: {
      network: uniq(network),
      filesystem: { read: reads, write: writes },
    },
    ...(owned.length === 0 ? {} : { ownerConfiguredNetwork: uniq(owned) }),
    canonicalWritePaths: writes,
  };
  return { manifest, env };
}
