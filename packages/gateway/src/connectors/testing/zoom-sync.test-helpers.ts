import { createStubVault, urlFromFetchInput } from "../connector-sync-test-helpers.ts";

export const CURSOR_PREFIX = "nimbus-zoom1:";

export function makeZoomVault(accessToken = "test-access-token") {
  return createStubVault({
    "zoom.oauth": JSON.stringify({
      accessToken,
      refreshToken: "test-refresh-token",
      expiresAt: Date.now() + 60 * 60 * 1000, // 1 hour from now — well past 2-min margin
    }),
  });
}

// ----- Walk B (recordings + transcripts) shared fixtures -----

export const VTT_SAMPLE = [
  "WEBVTT",
  "",
  "1",
  "00:00:00.500 --> 00:00:03.200",
  "<v Alice>Welcome to the design review.",
  "",
  "2",
  "00:00:03.500 --> 00:00:08.100",
  "<v Bob>Thanks Alice.",
].join("\n");

export function makeRecording(opts: {
  meetingId: number;
  uuid: string;
  topic?: string;
  fileId?: string;
  hasTranscript?: boolean;
  hostId?: string;
}) {
  const files: Array<Record<string, unknown>> = [];
  if (opts.hasTranscript !== false) {
    files.push({
      id: opts.fileId ?? "tx-1",
      meeting_id: opts.uuid,
      file_type: "TRANSCRIPT",
      recording_start: "2026-06-01T10:05:00Z",
      play_url: `https://zoom.us/rec/play/${opts.fileId ?? "tx-1"}`,
      download_url: `https://api.zoom.us/v2/transcript-download/${opts.fileId ?? "tx-1"}.vtt`,
    });
  }
  files.push({
    id: `mp4-${opts.fileId ?? "1"}`,
    meeting_id: opts.uuid,
    file_type: "MP4",
    download_url: `https://api.zoom.us/v2/video-download/${opts.fileId ?? "1"}.mp4`,
  });
  return {
    id: opts.meetingId,
    uuid: opts.uuid,
    topic: opts.topic ?? `Meeting ${opts.meetingId}`,
    host_id: opts.hostId ?? "host-1",
    start_time: "2026-06-01T10:00:00Z",
    recording_files: files,
  };
}

/**
 * Stubs every Zoom URL pattern used by Walk A + Walk B in one place. Caller
 * controls meetings / recordings / transcript bodies; defaults are empty
 * lists + the canonical VTT sample (so the transcript-download path is
 * exercised by default).
 */
export function stubAllZoomUrls(opts: {
  meetings?: unknown[];
  recordingsMeetings?: unknown[];
  vttByDownloadUrl?: Record<string, { body: string; status?: number }>;
  recordingsStatus?: number;
}): { fetchCount: { n: number }; loggedUrls: string[] } {
  const fetchCount = { n: 0 };
  const loggedUrls: string[] = [];
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    const url = urlFromFetchInput(input);
    loggedUrls.push(url);
    fetchCount.n += 1;
    if (url.includes("/v2/users/me/meetings")) {
      return new Response(JSON.stringify({ meetings: opts.meetings ?? [], next_page_token: "" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.includes("/v2/users/me/recordings")) {
      const status = opts.recordingsStatus ?? 200;
      if (status !== 200) {
        return new Response("err", { status });
      }
      return new Response(
        JSON.stringify({
          meetings: opts.recordingsMeetings ?? [],
          next_page_token: "",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    // Treat any other URL as a download_url for a recording file.
    const entry = opts.vttByDownloadUrl?.[url];
    if (entry !== undefined) {
      return new Response(entry.body, {
        status: entry.status ?? 200,
        headers: { "Content-Type": "text/vtt" },
      });
    }
    return new Response(VTT_SAMPLE, {
      status: 200,
      headers: { "Content-Type": "text/vtt" },
    });
  }) as typeof fetch;
  return { fetchCount, loggedUrls };
}
