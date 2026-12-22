import { stripTrailingSlashes } from "../string/strip-trailing-slashes.ts";
import { type Syncable, type SyncContext, type SyncResult, syncNoopResult } from "../sync/types.ts";
import { basicAuthHeader } from "./basic-auth.ts";
import { SERVICE_ID } from "./jenkins-sync/base.ts";
import { fetchOneBuild } from "./jenkins-sync/fetch-one.ts";
import { runJenkinsSyncAfterAuth } from "./jenkins-sync/job-builds.ts";

export { jenkinsBuildMetadata } from "./jenkins-sync/build-row.ts";
export { JENKINS_BUILD_URL_RE, jenkinsFetchOneUrlIsSupported } from "./jenkins-sync/fetch-one.ts";

export type JenkinsSyncableOptions = {
  ensureJenkinsMcpRunning: () => Promise<void>;
};

export function createJenkinsSyncable(options: JenkinsSyncableOptions): Syncable {
  const initialSyncDepthDays = 14;
  return {
    serviceId: SERVICE_ID,
    defaultIntervalMs: 120 * 1000,
    initialSyncDepthDays,
    fetchOne: fetchOneBuild,
    async sync(ctx: SyncContext, cursor: string | null): Promise<SyncResult> {
      const t0 = performance.now();
      await options.ensureJenkinsMcpRunning();

      const baseRaw = await ctx.getSecret("base_url");
      const user = await ctx.getSecret("username");
      const token = await ctx.getSecret("api_token");
      if (
        baseRaw === null ||
        baseRaw.trim() === "" ||
        user === null ||
        user.trim() === "" ||
        token === null ||
        token.trim() === ""
      ) {
        return syncNoopResult(cursor, t0);
      }
      const base = stripTrailingSlashes(baseRaw);
      const auth = basicAuthHeader(user.trim(), token.trim());

      return runJenkinsSyncAfterAuth(ctx, cursor, base, auth, initialSyncDepthDays, t0);
    },
  };
}
