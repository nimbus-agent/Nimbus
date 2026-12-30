// A made-up `aws` for the AWS slot's tests: no test asks AWS or reads the owner's profiles.
import { Database } from "bun:sqlite";

import { LocalIndex } from "../../../index/local-index.ts";
import type { spawnCapture } from "../../../platform/spawn-capture.ts";
import type { NimbusVault } from "../../../vault/nimbus-vault.ts";
import { type AwsCredentialSeams, resolveAwsToolCredential } from "../aws-tool-credential.ts";
import { buildAwsServers } from "../connector-spawns.ts";
import type { ServerSpec } from "../slot.ts";

export const FAKE_AWS = "/opt/fake/aws.exe";

export type AwsReply = Awaited<ReturnType<typeof spawnCapture>>;

export const replied = (stdout: string): AwsReply => ({ ok: true, stdout, stderr: "", code: 0 });
export const exited = (code: number | null, stderr = ""): AwsReply => ({
  ok: false,
  stdout: "",
  stderr,
  code,
});

/** What `aws configure export-credentials --format process` prints. */
export const exportJson = (over: Record<string, unknown> = {}): string =>
  JSON.stringify({
    Version: 1,
    AccessKeyId: "ASIAEXPORTED",
    SecretAccessKey: "exported-secret",
    SessionToken: "exported-token",
    ...over,
  });

export interface FakeAws extends AwsCredentialSeams {
  /** Each command after the program, and its environment. */
  readonly calls: { readonly args: readonly string[]; readonly env: Record<string, string> }[];
  exports(): number;
}

/** `exportReply` may be a function, asked at each export. The region command fails unless a region is given. */
export function fakeAws(
  opts: {
    readonly exportReply?: AwsReply | (() => AwsReply | Promise<AwsReply>);
    readonly region?: string | AwsReply;
    readonly aws?: string | undefined;
    readonly now?: () => number;
  } = {},
): FakeAws {
  const calls: { args: readonly string[]; env: Record<string, string> }[] = [];
  const reply = opts.exportReply ?? replied(exportJson());
  return {
    calls,
    exports: () => calls.filter((c) => c.args[1] === "export-credentials").length,
    resolveAws: () => ("aws" in opts ? opts.aws : FAKE_AWS),
    ...(opts.now === undefined ? {} : { now: opts.now }),
    run: async (argv, options) => {
      if (argv[0] !== FAKE_AWS) throw new Error(`started ${String(argv[0])}`);
      calls.push({ args: argv.slice(1), env: { ...(options?.env as Record<string, string>) } });
      if (argv[2] === "export-credentials") return typeof reply === "function" ? reply() : reply;
      if (typeof opts.region === "string") return replied(`${opts.region}\n`);
      return opts.region ?? exited(1);
    },
  };
}

export function ledgerDb(): Database {
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  return db;
}

type Add = (
  vault: NimbusVault,
  servers: Record<string, ServerSpec>,
  sandboxCwd: string,
) => Promise<void>;

/** Adds one server of the AWS slot, in the shape of the `phase3Add*Mcp` functions the bundle's tests share. */
export function addAwsServer(
  id: "aws" | "athena" | "cloudwatch" | "sagemaker",
  seams: AwsCredentialSeams = fakeAws(),
): Add {
  return async (vault, servers, sandboxCwd) => {
    const db = ledgerDb();
    try {
      const credential = await resolveAwsToolCredential({
        vault,
        auditDb: db,
        platform: "linux",
        ...seams,
      });
      if (credential.kind === "none") return;
      const spec = buildAwsServers(credential, sandboxCwd)[id];
      if (spec !== undefined) servers[id] = spec;
    } finally {
      db.close();
    }
  };
}
