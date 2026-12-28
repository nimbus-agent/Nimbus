import { createHostActivity } from "../platform/host-activity.ts";
import { isAcceptableWorkerOrigin } from "../platform/worker-security.ts";
import { createBatteryBackfillGate } from "./backfill-gate.ts";
import { EmbeddingWorkerCore, type InitMsg } from "./embedding-worker-core.ts";
import { setupDb } from "./embedding-worker-db.ts";
import { createLocalEmbedder } from "./model.ts";
import { SqliteEmbeddingPipeline } from "./pipeline.ts";
import { COMPACTION_CHECK_MS, createCompactionCheck } from "./vec-compaction-schedule.ts";

function sendToMain(data: unknown): void {
  const w = globalThis as unknown as { postMessage?: (d: unknown) => void };
  w.postMessage?.(data);
}

const core = new EmbeddingWorkerCore({
  sendToMain,
  setup: async (msg: InitMsg) => {
    const db = setupDb(msg.dbPath);
    try {
      const embedder = await createLocalEmbedder({
        cacheDir: msg.cacheDir,
        // Forwarded to the bridge so `gateway.ping` can report REAL download progress
        // instead of a generic spinner while the gateway serves everything else (#928).
        onProgress: (p) => {
          sendToMain({
            type: "model_progress",
            file: p.file,
            loadedBytes: p.loadedBytes,
            totalBytes: p.totalBytes,
            percent: p.percent,
          });
        },
      });
      // `[embedding] pause_on_battery`. The worker builds its OWN `HostActivity` rather than
      // receiving one: the gate is a function and functions do not survive `postMessage`, and a
      // per-batch probe pushed from the main thread would be a second source of truth for the same
      // fact. Absent on the wire means `true`, matching `DEFAULT_NIMBUS_EMBEDDING_TOML`.
      //
      // This leg matters more than the two in-process ones: `provider = "local"` is the DEFAULT, so
      // on a stock install the worker IS the backfill. Gating only the lazy/hybrid runtimes would
      // have left the key exactly as inert as it has always been for most users.
      const pauseOnBattery = msg.toml.pauseOnBattery ?? true;
      // Only the gate function is kept: nothing in the worker realm outlives the worker itself,
      // and the worker is terminated with the gateway process, so there is no teardown to register.
      const { gate: backfillGate } = createBatteryBackfillGate({
        pauseOnBattery,
        hostActivity: await createHostActivity(),
      });
      const pipeline = new SqliteEmbeddingPipeline({
        db,
        embedder,
        backfillGate,
        backfillBatchSize: msg.toml.backfillBatchSize,
        chunkOptions: {
          maxChunkTokens: msg.toml.chunkTokens,
          overlapTokens: msg.toml.chunkOverlapTokens,
        },
      });
      // Ends with the worker; a group cut off by that is rolled back.
      setInterval(createCompactionCheck({ db, isIdle: () => core.isIdle() }), COMPACTION_CHECK_MS);
      return { db, pipeline };
    } catch (err) {
      // The pipeline was never constructed, so it can't own the handle. Close it
      // here to avoid leaking the SQLite connection on a setup failure.
      db.close();
      throw err;
    }
  },
});

(globalThis as unknown as { onmessage: ((ev: MessageEvent<unknown>) => void) | null }).onmessage = (
  ev: MessageEvent<unknown>,
) => {
  // Origin check is the Worker realm boundary — it stays here, not in the core.
  if (!isAcceptableWorkerOrigin(ev)) {
    return;
  }
  // `ev.data` is untrusted cross-realm input; the core narrows it via `isInMsg`.
  core.handleMessage(ev.data);
};
