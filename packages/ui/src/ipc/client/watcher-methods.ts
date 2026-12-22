/** Watchers. */

import type {
  WatcherCandidateRelationsResult,
  WatcherCreateParams,
  WatcherCreateResult,
  WatcherListHistoryResult,
  WatcherListResult,
  WatcherValidateConditionResult,
} from "../types";
import type { NimbusIpcClient } from "./client-types";

export const watcherMethods: Pick<
  NimbusIpcClient,
  | "watcherList"
  | "watcherCreate"
  | "watcherDelete"
  | "watcherPause"
  | "watcherResume"
  | "watcherListCandidateRelations"
  | "watcherValidateCondition"
  | "watcherListHistory"
> &
  ThisType<NimbusIpcClient> = {
  async watcherList(): Promise<WatcherListResult> {
    const res = await this.call<unknown>("watcher.list", {});
    if (typeof res !== "object" || res === null) throw new Error("watcher.list: expected object");
    return res as WatcherListResult;
  },
  async watcherCreate(params: WatcherCreateParams): Promise<WatcherCreateResult> {
    return await this.call<WatcherCreateResult>("watcher.create", params);
  },
  async watcherDelete(id: string): Promise<{ ok: boolean }> {
    return await this.call<{ ok: boolean }>("watcher.delete", { id });
  },
  async watcherPause(id: string): Promise<{ ok: boolean }> {
    return await this.call<{ ok: boolean }>("watcher.pause", { id });
  },
  async watcherResume(id: string): Promise<{ ok: boolean }> {
    return await this.call<{ ok: boolean }>("watcher.resume", { id });
  },
  async watcherListCandidateRelations(): Promise<WatcherCandidateRelationsResult> {
    const res = await this.call<unknown>("watcher.listCandidateRelations", {});
    if (typeof res !== "object" || res === null)
      throw new Error("watcher.listCandidateRelations: expected object");
    return res as WatcherCandidateRelationsResult;
  },
  async watcherValidateCondition(
    graphPredicateJson: string,
    sinceMs: number,
  ): Promise<WatcherValidateConditionResult> {
    const res = await this.call<unknown>("watcher.validateCondition", {
      graphPredicateJson,
      sinceMs,
    });
    if (typeof res !== "object" || res === null)
      throw new Error("watcher.validateCondition: expected object");
    return res as WatcherValidateConditionResult;
  },
  async watcherListHistory(watcherId: string, limit: number): Promise<WatcherListHistoryResult> {
    const res = await this.call<unknown>("watcher.listHistory", { watcherId, limit });
    if (
      typeof res !== "object" ||
      res === null ||
      !Array.isArray((res as WatcherListHistoryResult).events)
    ) {
      throw new Error("watcher.listHistory: expected { events: [] }");
    }
    return res as WatcherListHistoryResult;
  },
};
