import type { ActionResult, PlannedAction } from "../../../engine/types.ts";
import type { ConnectorRpcHit } from "../../../ipc/connector-rpc-handlers/context.ts";
import type { adoptLocalAuth } from "../adopt-local-auth.ts";
import type { LocalAuthHostDeps, RunCli } from "../local-auth-host.ts";

export const TOKEN = "nimbus_SENTINEL_not_a_real_token_0123456789";
export const MULTI =
  "github.com:\n    users:\n        octocat:\n        work-user:\n    user: octocat\n";

interface Harness {
  readonly gated: PlannedAction[];
  readonly spawned: Array<readonly string[]>;
  readonly authed: Array<Record<string, unknown>>;
  deps(opts?: {
    gate?: ActionResult | "proceed";
    configured?: boolean;
    hosts?: string;
    run?: RunCli;
    gcpKeyPath?: string | null;
    githubApiBase?: string | null;
  }): Parameters<typeof adoptLocalAuth>[1];
}

export function harness(): Harness {
  const gated: PlannedAction[] = [];
  const spawned: Array<readonly string[]> = [];
  const authed: Array<Record<string, unknown>> = [];
  return {
    gated,
    spawned,
    authed,
    deps(opts = {}) {
      const run: RunCli =
        opts.run ??
        (async (argv) => {
          spawned.push(argv);
          const cmd = argv.join(" ");
          if (cmd.startsWith("gh auth token"))
            return { ok: true, stdout: `${TOKEN}\n`, stderr: "", code: 0 };
          if (cmd === "aws configure list-profiles")
            return { ok: true, stdout: "default\ndev\n", stderr: "", code: 0 };
          if (cmd.startsWith("aws configure get region"))
            return { ok: true, stdout: "eu-west-1\n", stderr: "", code: 0 };
          if (cmd === "kubectl config get-contexts -o name")
            return { ok: true, stdout: "kind-a\nprod-eu\n", stderr: "", code: 0 };
          if (cmd === "kubectl config current-context")
            return { ok: true, stdout: "prod-eu\n", stderr: "", code: 0 };
          if (cmd === "gcloud config list --format json")
            return {
              ok: true,
              stdout: JSON.stringify({ core: { account: "me@example.com" } }),
              stderr: "",
              code: 0,
            };
          return { ok: false, stdout: "", stderr: "", code: 1 };
        });
      const host: LocalAuthHostDeps = {
        run,
        which: () => true,
        readFile: () => opts.hosts ?? MULTI,
        exists: () => true,
        env: {},
        platform: "linux",
        homeDir: "/home/u",
      };
      return {
        detect: { host, isConfigured: async () => opts.configured ?? false },
        gate: async (a) => {
          gated.push(a);
          return opts.gate ?? "proceed";
        },
        authenticate: async (rec): Promise<ConnectorRpcHit> => {
          authed.push(rec);
          return {
            kind: "hit",
            value: {
              ok: true,
              serviceId: rec["service"],
              scopesGranted: ["repo"],
              verified: "verified",
            },
          };
        },
        readGcpKeyPath: async () => opts.gcpKeyPath ?? null,
        readGithubApiBase: async () => opts.githubApiBase ?? null,
      };
    },
  };
}
