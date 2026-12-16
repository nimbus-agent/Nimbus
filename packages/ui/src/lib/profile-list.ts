import { createIpcClient } from "../ipc/client";
import { useNimbusStore } from "../store";

let latest = 0;

/**
 * Reads `profile.list` into the store. Only the latest read commits: the header's sync (each
 * connect and `profile://switched`) and the Profiles panel both read, the bridge answers by
 * request id rather than in order, and an earlier reply landing last would put a profile name
 * back that a switch had already replaced. A failed read rejects only when it is the latest.
 */
export async function refreshProfileList(): Promise<void> {
  const seq = ++latest;
  try {
    const res = await createIpcClient().profileList();
    if (seq === latest) useNimbusStore.getState().setProfileList(res);
  } catch (e) {
    if (seq === latest) throw e;
  }
}
