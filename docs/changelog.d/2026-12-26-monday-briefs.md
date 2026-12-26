- **2026-12-26: monday.com in the briefs: "my work", opening an item by address, pull request links, pre-mortem, decisions and glossary (no schema change, no new IPC method).**
  What changed: after each monday.com sync the gateway lists your open items (at most 1,000, soonest
  due first), so the morning briefing, deadline notices and the on-call handoff read them.
  Once a UTC day it also asks monday.com which items are assigned to you, paid from the call budget,
  so an old open item is listed and an archived one leaves. `POST /v1/items/fetch` opens an item from
  its `https://<account>.monday.com/boards/<id>/pulses/<id>` address in one counted call, and answers
  `rate_limited` without asking once the day's budget is used. A pull request that names that address
  links to the item. `nimbus pre-mortem monday:<item id>` compares parent items through their
  subitems. The decisions and glossary passes read monday.com items, from the beginning once
  the first ones are there. As with every source, an item indexed after that with a change time older
  than what the pass has already read is missed until a rebuild. `nimbus index rebody` now counts monday.com among the services it can
  complete.
  Jira changes too: a Jira pre-mortem brief now says how many closed epics may not have been mined for
  themes, as a Linear brief already did.
  Jira and Linear briefs now say that their own ticket comments are not indexed, since monday.com's are. Briefs that list the trackers Nimbus reads now name monday.com.
  Stated bounds: not checked against a real account yet, and Nimbus still only reads monday.com. An
  item assigned to your team and not to you is not in your work. The daily question is skipped when it
  does not fit what a run may spend, so a very large account never gets it and its list comes from the
  index alone; until the next answer, and after `sync --full`, an archived item can show. An item's
  address is read from a pull request's title and first 512 characters, never from a bare number, and
  the link is made when the pull request is stored (`nimbus index regraph` links earlier ones).
  Pre-mortem reads only the latest five comments of a monday.com item. `nimbus decisions --service`
  does not find monday.com items.
  Who must act: nobody.
