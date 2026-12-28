# Images, audio and video

Descriptions and transcripts of media in the index, and when a remote model may see one. Part of the [Nimbus CLI reference](../cli-reference.md), which lists every command, the flags they share, the exit codes and the environment variables.

## `nimbus media understand`

Transcribe audio/video already in the index — local files and, as of PR 3 (2026-09-04),
cloud-backed artifacts from Google Drive and OneDrive — caption still images,
and — as of PR 2 (2026-09-03) — caption a small number of uniformly sampled frames from each
video alongside its transcript. Output is stored as searchable derived items
(`nimbus:video_understanding`, `nimbus:image_understanding`).

**Local models by default, with one narrow exception.** As of PR 4 (2026-09-05), a STILL IMAGE —
never audio or video — may instead be described by a remote vision model, but only for an
artifact the owner has explicitly granted with `nimbus media allow-remote` (below). Absent a
grant, images are captioned locally exactly as before PR 4. **Audio and video are never sent to a
remote model in this release, full stop** — transcription and frame sampling stay entirely local,
and the pass refuses rather than reaching for the cloud when no local whisper/vision model is
available, unchanged from PR 1. A cloud candidate's BYTES leaving the machine (bounded, ledgered —
see below, PR 3) is a separate question from whether its UNDERSTANDING does — granting one grants
neither the other. Schema **V58** (`media_pass_cursor`); the per-artifact remote-consent grant
below is schema **V59** (`media_grant`).

**Off by default, twice.** Both switches must be set:

```toml
[multimodal]
enabled = true            # DEFAULT false

[[filesystem.roots]]
path        = "~/recordings"
media_index = true        # DEFAULT false — per root
```

`media_index` is per-root and separate on purpose: enabling the capability should not
silently start walking every configured root for large binaries.

**The whole `[multimodal]` section — seven keys, all optional:**

| Key | Default | Meaning |
| --- | --- | --- |
| `enabled` | `false` | The capability kill switch, above. |
| `vlm_base_url` | `http://127.0.0.1:11434` | The Ollama base URL the LOCAL vision model is served from. **Must be a loopback address** (`127.0.0.0/8`, `localhost`, or `[::1]` — the same `isLoopbackBaseUrl` check I34 uses) **or the gateway refuses to load `[multimodal]` at all**, throwing an error that names the offending value and the reason, rather than silently substituting the loopback default. This key has nothing to do with sending an image to a remote vendor — that is `remote_vlm`, below, a wholly separate provider selected per artifact by an explicit grant, never by pointing this URL off-loopback. A non-loopback value here is still refused after PR 4: `av-understander.ts` computes `isLocal` as `stt.isLocal && vlm.isLocal`, so a non-local value on this key would silently disable the audio transcription that works today — the failure mode `remote_vlm`'s separate, grant-gated opt-in exists to avoid. Leave this at its default, or point it at another loopback port. |
| `vlm_model` | `qwen2.5vl:7b` | The Ollama model tag to caption with. **You must pull this yourself** (`ollama pull qwen2.5vl:7b` or your own tag) — nothing in this pass downloads a model. A daemon that is up but has not pulled a vision-capable model reports unavailable, and the pass refuses images/frames with `no_local_model` rather than guessing. |
| `max_frames` | `8` | The maximum keyframes sampled per video, clamped to 1–64. Actual sampling is also density-capped at one frame per 2 seconds of video, so a short clip samples fewer than the maximum. |
| `fetch_budget_bytes` | `2147483648` (2 GiB) | The byte budget for a single `nimbus media understand` run's cloud-backed fetches (Google Drive / OneDrive). A **negative** value is malformed for this key and fails the WHOLE `[multimodal]` section off (same fail-off direction as a malformed `enabled`), rather than substituting the default. `0` is accepted and means "no cloud bytes may be fetched this run" — a local-only pass still runs. Overridden per run by `--budget`, below. |
| `prefer_renditions` | `false` | **Ignored.** It asked for a downsized copy, which only the removed Google Photos connector offered. Still accepted, so an existing config keeps loading. |
| `remote_vlm` | unset | **As of PR 4 (2026-09-05).** Names the ONE vendor allowed to receive a per-artifact remote-vision grant: `anthropic`, `openai` or `gemini` — a deliberately narrower set than `[llm.remote.*]`'s four text vendors (no `xai`; it ships no vision adapter here). **Images only** — this key has no effect on audio or video, which stay local-only regardless of its value. Unset (the default) means no remote vendor is configured, and `nimbus media allow-remote` refuses every grant request outright rather than silently picking one. An unsupported or misspelled name **refuses to load `[multimodal]` at all**, naming the offending value — the same loud-refusal posture as a non-loopback `vlm_base_url`, and for the same reason: a silently-disabled section would be indistinguishable from the feature not existing. The vendor's API key is **reused**, never re-entered: it is the existing `[llm.remote.<vendor>]` Vault entry (`nimbus vault set <vendor>.api_key` — see [Cloud vendors](./configuration.md#cloud-vendors--llmremotevendor)). Reusing the credential is deliberate and its limit is stated plainly: having given that vendor a key for `nimbus ask` does **not** grant it permission to see this machine's photos — that permission is `nimbus media allow-remote`'s alone, artifact by artifact. |

**Requires three external binaries on PATH:** `ffmpeg` (transcode + frame extraction) and
`whisper-cli` (transcription) are required for audio/video; `ffprobe` (video duration,
needed to place sampled frames) is required for frame captions specifically — a video
still transcribes without it, just with no frame captions and the absence stated in the
row's body. Override with `NIMBUS_FFMPEG_PATH` / `NIMBUS_WHISPER_PATH` /
`NIMBUS_FFPROBE_PATH`.

```bash
nimbus media understand                        # up to 50 candidates
nimbus media understand --limit 10             # bound the run
nimbus media understand --service filesystem   # one service
nimbus media understand --modality image       # still images only
nimbus media understand --modality av          # audio/video only
nimbus media understand --since 30             # modified within 30 days
nimbus media understand --budget 500MB         # cap this run's cloud byte-fetches
nimbus media understand --renditions           # accepted, does nothing (says so on stderr)
nimbus media understand --originals            # accepted, does nothing: the original is always fetched
nimbus media understand --json                 # machine-readable summary
```

**Cloud-backed as of PR 3 (2026-09-04).** Alongside local files under `[[filesystem.roots]]`,
the pass now discovers and fetches candidate bytes from Google Drive and
OneDrive — OAuth-backed services already indexed elsewhere (Google Photos was a third until
its connector was removed). `--budget <size>`
bounds one run's cloud byte-fetches (a raw byte count, or a number with a unit suffix —
decimal `KB`/`MB`/`GB`, 10^3n, vs. binary `KiB`/`MiB`/`GiB`, 2^10n; the two are **not**
interchangeable, e.g. `4GB` = 4,000,000,000 bytes but `4GiB` = 4,294,967,296), overriding
`[multimodal] fetch_budget_bytes` for that run. `--renditions` and `--originals` are still
accepted (and still mutually exclusive) but change nothing: the original is always fetched.
The whole candidate batch is priced before any fetch: if the known cost already exceeds the
budget, the run refuses up front rather than fetching part of it and stopping mid-way.

**Resumable, with two different behaviors depending on WHY a run stopped.** Progress is a
cursor in `media_pass_cursor`. A per-artifact SKIP always advances the cursor — including a
**permanent** refusal, where a cloud candidate's size alone exceeds the ENTIRE run budget
(reported as `over_byte_cap`, below) — so a re-run does not retry an unprocessable artifact
forever. But a **transient** budget stop — a candidate that simply didn't fit what THIS run
had left, having already spent part of its budget on earlier candidates — leaves the cursor
on the last *completed* item instead, so the stopping artifact IS retried, not skipped, once
a later run has a fresh budget to offer it. The understanding-format version bumped to 2
with PR 2, so a video already transcribed under PR 1 is re-offered once and gains frame
captions on its next pass.

**The summary reports skips by reason, not just a total:**

```text
Understood 42 of 108.
Skipped:
  over_byte_cap: 51
  no_local_model: 15
```

`over_byte_cap` covers **two different bounds**, not one: the per-artifact cap AND, for a
cloud candidate whose declared size alone exceeds the entire per-run `fetch_budget_bytes`,
the permanent run-budget case described above. Only ONE of those two is tunable. The
per-artifact cap is a hardcoded 250 MiB (`DEFAULT_MAX_MEDIA_BYTES` in
`packages/gateway/src/multimodal/build-media-pass-deps.ts`), one value for images and audio/video alike — there is
no config key and no flag for it, so raising it means changing the code. `fetch_budget_bytes`
IS a `[multimodal]` config key. So a nonzero `over_byte_cap` is worth reading before acting:
check whether the skipped candidates are cloud-backed, because only that half of the count has
a knob at all.

A bare count would not tell you whether the other 66 were absent, too large, or refused.
The same discipline applies inside a `video_understanding` row's body: a caption count
("6 of 8 sampled frames captioned") and any reason frame captions are entirely absent
("no vision model was available", "the video duration could not be determined") are
stated in the text itself, not only in metadata — the text is what an agent's context
actually sees.

**What it does NOT do:** no dedicated OCR engine (a VLM's text extraction on a dense
screenshot is worse than a purpose-built OCR pass); no remote model for audio or video, at
any tier — transcription and frame sampling stay entirely local even for a cloud-fetched
artifact's bytes, refusing rather than reaching for the cloud when no local model is
available, unchanged since PR 1; and speaker diarization (`whisper-cli` cannot do it). A
sampled video is not a watched video: anything happening only between sampled frames goes
undescribed, and a caption is a model's guess, not an observation — nothing here stores a
confidence number. Transcripts and captions are embedded **locally** even when a remote
embedder is configured, so text and image descriptions extracted from a private recording
or a remotely-described image are never sent to a remote embedding service. **Still images
are the one exception to "no remote model"** — see `nimbus media allow-remote` immediately
below.

**Not reachable over LAN.** The whole `media` namespace is denied to paired peers,
alongside `exec` and `computer` — the command reads local files and spawns subprocesses.

**Org policy gates this capability.** `[policy.capabilities.ai_v2]`'s `multimodal_input`
flag is read live on every call (invariant I22); setting it disables `media.understand`
even when `[multimodal] enabled = true` locally, and the command also refuses fail-closed
if the policy accessor itself is unavailable rather than silently proceeding.

## `nimbus media allow-remote` — grant remote vision consent, per artifact

**As of PR 4 (2026-09-05). This grants a REMOTE MODEL permission to see an image, and
ONLY an image** — there is no way to grant audio or video: the grant store itself refuses
to write one for either modality, and the pass never even asks a granted-but-non-image
candidate whether it has one. Reading an image's bytes over the network (PR 3, `--budget`
above) and letting a remote model DESCRIBE those bytes (this command) are two independent
permissions; granting one never implies the other.

```bash
nimbus media allow-remote <itemId>... --vendor <name>
nimbus media allow-remote --service <name> --limit N --vendor <name> [--since <days>]
```

Two mutually exclusive forms — explicit item ids, or a selector — and mixing them is
refused rather than resolved by precedence:

- **Explicit form:** name one or more indexed item ids directly.
- **Selector form:** `--service`/`--since` narrow a scan of indexed media; **`--limit` is
  MANDATORY here and has no default** — an unbounded "grant everything matching" must never
  be expressible. **`--limit` is capped at 500** (`MAX_GRANT_LIMIT`); a value above that is
  refused outright, not clamped down to it. If you hit that refusal, it is the documented
  ceiling working as intended, not a bug — split the grant across more than one invocation,
  or narrow the selector with `--service`/`--since` first.

`--vendor <name>` is required on every invocation and must match the configured
`[multimodal] remote_vlm` **exactly** — a mismatch is refused rather than silently granted
to whichever vendor actually is configured, since the caller named a specific third party.
Every invocation prints an enumerated preview — every matching artifact by **title**, never
just a count, naming BOTH ends of the transfer (`source <service>|local` and `destination
<vendor>`) and whether it is new or already granted — then asks for `[y/N]` confirmation
before writing anything. Refuses outright in non-interactive (non-TTY) mode rather than
defaulting to "no": a consent surface must never assume an answer. An explicit item id the
scan cannot resolve to a known source service is refused rather than shown with a
guessed or blank source, since a consent preview must never assert a source it cannot
substantiate.

A grant is durable and per `(artifact, modality, vendor)` until revoked — see
`nimbus media grants list`/`revoke` below — and, once written, the artifact is re-offered by
`nimbus media understand` even if it was already understood locally, so the next run
re-describes it through the granted remote vendor.

## `nimbus media grants list` / `nimbus media grants revoke`

```bash
nimbus media grants list
nimbus media grants revoke <itemId> [--vendor <name>]
```

`grants list` prints every currently ACTIVE grant — title (or a placeholder if the item is
no longer indexed), vendor, and the timestamp it was granted — with no filtering flags.
`grants revoke` **always requires an item id**; there is no "revoke everything" form, by
design (a blanket revoke is a `for` loop over `grants list`'s output, not a command this
surface offers). `--vendor` narrows a revoke to one vendor's grant on that item; omitted, it
revokes every vendor's active grant on that item.
