- **2026-12-29: a request to a colleague waits for the person who must approve it.** A gateway that asked a
  colleague's gateway gave up after 5 seconds, even when a person had to answer (only a free/busy request waited). So
  their yes nearly always came too late: `nimbus team query` and `nimbus team invoke` failed, a delegate's yes counted
  for nothing, and a preflight command or a shared tool could still run on the colleague's computer when nobody was
  waiting for its result any more. **What changed:** the asking gateway waits 10 minutes for a query or a shared tool,
  40 minutes for each colleague in a preflight (all of them are asked at the same time), and for a delegate as long as
  its own `consent_timeout_seconds`, at most 2 minutes. A colleague who is offline is still noticed within 5 seconds.
  The other gateway is told how long the asker waits: it closes its question in time for the answer to travel back,
  and at once when the asker hangs up, so nothing starts for nobody. Silence is no longer taken for a no: the owner of
  a delegated action is asked, and a preflight lists "nobody answered in time" among its gaps. A delegation that runs
  out while the delegate is deciding no longer counts (I20), and `nimbus panic` also closes the calls that are open.
  `nimbus team schedule` no longer gives up before the gateway does. How long each side waits: `docs/cli/team.md`.
  **Stated bounds:** with the default settings an owner whose delegate is online but silent is asked after up to 35
  seconds instead of 5; a tool or command that is already running goes on when the asker hangs up; Ctrl+C does not
  take a request back; `nimbus team audit` and the briefs `ghost`, `conflicts` and `huddle` still wait 5 seconds, and
  get an answer that was given later in their next run. **Who must act:** nobody has to change a setting, but both
  gateways need the new version: an older one still gives up after 5 seconds when it asks.
