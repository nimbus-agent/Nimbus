import { createIpcClient } from "../ipc/client";
import { useNimbusStore } from "../store";

/** `stopped`: the owner let go of it here. The gateway goes on waiting, five minutes at most. */
export type BrowserSignInResult = "signed-in" | "stopped";

/**
 * Signs in to a service through the browser and waits for the gateway's answer; throws what the
 * gateway refused. A closed browser tab sends no answer, so the owner can stop waiting: the store
 * holds the running sign-in with its `stop`. One that finishes after that still counts and calls
 * `onLateSignIn`; one that fails after that is nobody's business any more.
 */
export async function signInThroughBrowser(
  service: { readonly id: string; readonly displayName: string },
  onLateSignIn: () => void,
): Promise<BrowserSignInResult> {
  const { setBrowserSignIn } = useNimbusStore.getState();
  let stopped = false;
  let stop: () => void = () => undefined;
  const stopping = new Promise<"stopped">((resolve) => {
    stop = () => {
      stopped = true;
      resolve("stopped");
    };
  });
  const running = { service: service.id, displayName: service.displayName, stop };
  setBrowserSignIn(running);

  const answer = createIpcClient()
    .call("connector.auth", { service: service.id })
    .then(
      (): BrowserSignInResult => {
        if (stopped) onLateSignIn();
        return "signed-in";
      },
      (e: unknown): BrowserSignInResult => {
        if (stopped) return "stopped";
        throw e;
      },
    );
  try {
    return await Promise.race([answer, stopping]);
  } finally {
    // Only its own entry: another sign-in may have begun since.
    if (useNimbusStore.getState().browserSignIn === running) setBrowserSignIn(null);
  }
}
