/** The chat transports this install turns on, and the Teams events surface that feeds one of them. */

import type { NimbusChatopsToml } from "../../config/nimbus-toml.ts";
import type { TeamsEventsSurface } from "../../ipc/http-write-routes.ts";
import type { RunChatopsTool } from "../chatops-tool-runner.ts";
import { bunSocketFactory } from "../transport/bun-socket.ts";
import {
  type SlackInteractive,
  SlackSocketAdapter,
  type SocketLike,
} from "../transport/slack-socket-adapter.ts";
import {
  type TeamsConfirmSubmit,
  TeamsWebhookAdapter,
} from "../transport/teams-webhook-adapter.ts";
import type { ChatTransport } from "../transport/transport.ts";
import { asRecord, unwrapToolResult } from "./tool-result.ts";

export interface TransportDeps {
  readonly cfg: NimbusChatopsToml;
  readonly runTool: RunChatopsTool;
  readonly socketFactory: ((url: string) => SocketLike) | undefined;
  readonly scheduleReconnect: ((ms: number, fn: () => void) => () => void) | undefined;
  readonly handleSlackInteractive: (i: SlackInteractive) => Promise<void>;
  readonly handleTeamsConfirmSubmit: (s: TeamsConfirmSubmit) => Promise<void>;
}

export function chatopsTransports(deps: TransportDeps): {
  readonly transports: ChatTransport[];
  readonly teamsAdapter: TeamsWebhookAdapter | undefined;
} {
  const { cfg, runTool, handleSlackInteractive, handleTeamsConfirmSubmit } = deps;

  const transports: ChatTransport[] = [];
  if (cfg.slackEnabled) {
    const slackAdapter = new SlackSocketAdapter({
      openSocket: async () => {
        const r = asRecord(unwrapToolResult(await runTool("slack", "slack_socket_open", {})));
        const url = r?.["url"];
        if (typeof url !== "string" || url === "") {
          throw new Error("chatops: slack_socket_open returned no socket url");
        }
        return { url };
      },
      socketFactory: deps.socketFactory ?? bunSocketFactory,
      ...(deps.scheduleReconnect === undefined
        ? {}
        : { scheduleReconnect: deps.scheduleReconnect }),
    });
    slackAdapter.onInteractive(handleSlackInteractive);
    transports.push(slackAdapter);
  }
  let teamsAdapter: TeamsWebhookAdapter | undefined;
  if (cfg.teamsEnabled) {
    teamsAdapter = new TeamsWebhookAdapter();
    teamsAdapter.onConfirmSubmit(handleTeamsConfirmSubmit);
    transports.push(teamsAdapter);
  }

  return { transports, teamsAdapter };
}

export interface TeamsSurfaceDeps {
  readonly cfg: NimbusChatopsToml;
  readonly validateTeamsJwt: TeamsEventsSurface["validateBotJwt"] | undefined;
  readonly teamsAdapter: TeamsWebhookAdapter | undefined;
  /** Filled from each activity: replies must target that conversation's regional endpoint. */
  readonly serviceUrlByConversation: Map<string, string>;
}

/** Undefined unless Teams is on, has a bot app id and has a JWT validator (fail closed). */
export function chatopsTeamsSurface(deps: TeamsSurfaceDeps): TeamsEventsSurface | undefined {
  const { cfg, teamsAdapter } = deps;
  const teamsServiceUrlByConversation = deps.serviceUrlByConversation;

  return cfg.teamsEnabled &&
    cfg.teamsBotAppId !== "" &&
    deps.validateTeamsJwt !== undefined &&
    teamsAdapter !== undefined
    ? {
        teamsBotAppId: cfg.teamsBotAppId,
        validateBotJwt: deps.validateTeamsJwt,
        onActivity: async (activity) => {
          const a = asRecord(activity);
          const serviceUrl = a?.["serviceUrl"];
          const conversationId = asRecord(a?.["conversation"])?.["id"];
          if (typeof serviceUrl === "string" && typeof conversationId === "string") {
            teamsServiceUrlByConversation.set(conversationId, serviceUrl);
          }
          await teamsAdapter?.onActivity(activity);
        },
      }
    : undefined;
}
