/** Asks once for what the header names: the gateway's version and the model for questions. */
import React from "react";

import type { Clock } from "./clock.ts";
import { HEADER_WAIT_MS } from "./constants.ts";
import type { ModelName } from "./entries.ts";
import type { useIpc } from "./ipc-context.ts";
import type { TuiStore } from "./tui-store.ts";

type Client = ReturnType<typeof useIpc>["client"];

interface Route {
  readonly providerId: string;
  readonly modelName: string;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function routeOf(value: unknown): Route | undefined {
  const { providerId, modelName } = record(value);
  if (typeof providerId !== "string" || typeof modelName !== "string") {
    return undefined;
  }
  return { providerId, modelName };
}

/** The route a question takes (`agent_step`): the preferred one, or the fallback when it is down. */
export function questionRoute(status: unknown): Route | undefined {
  const task = record(record(record(status)["decisions"])["agent_step"]);
  return routeOf(task["isAvailable"] === false ? task["fallback"] : task);
}

/** Where `llm.status` says a route runs; a provider's name does not say it. */
export function localityOf(status: unknown, route: Route): boolean | undefined {
  const routes = record(status)["routes"];
  const found = Array.isArray(routes)
    ? routes
        .map(record)
        .find((r) => r["providerId"] === route.providerId && r["modelName"] === route.modelName)
    : undefined;
  const local = found?.["isLocal"];
  return typeof local === "boolean" ? local : undefined;
}

/** `named` gets the name before the slower question where the model runs. */
async function questionModel(
  client: Client,
  named: (model: ModelName) => void,
): Promise<ModelName | undefined> {
  const route = questionRoute(await client.call<unknown>("llm.getRouterStatus"));
  if (route === undefined) {
    return undefined;
  }
  named({ name: route.modelName, isLocal: undefined });
  const isLocal = await client.call<unknown>("llm.status").then(
    (status) => localityOf(status, route),
    () => undefined,
  );
  return { name: route.modelName, isLocal };
}

async function gatewayVersion(client: Client): Promise<string | undefined> {
  const { version } = record(await client.call<unknown>("diag.getVersion"));
  return typeof version === "string" ? version : undefined;
}

export function useHeader(client: Client, store: TuiStore, clock: Clock): void {
  React.useEffect(() => {
    const none = (): undefined => undefined;
    void gatewayVersion(client)
      .catch(none)
      .then((version) => {
        store.dispatch({ type: "header-info", version });
      });
    void questionModel(client, (model) => {
      store.dispatch({ type: "header-info", model, partial: true });
    })
      .catch(none)
      .then((model) => {
        store.dispatch({ type: "header-info", model });
      });
    return clock.after(HEADER_WAIT_MS, () => {
      store.dispatch({ type: "header-due" });
    });
  }, [client, store, clock]);
}
