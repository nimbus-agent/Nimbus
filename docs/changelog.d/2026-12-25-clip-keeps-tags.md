- **2026-12-25: clipping a page again keeps its tags, and "Related" leaves out the page itself.** A
  clip sent without `tags` now keeps the tags the saved copy has; an empty list still removes them.
  `GET /v1/items/resolve` tells a paired browser the tags of the clips of exactly that page, so the
  popup can show them. `POST /v1/clips/related` takes the page's address as `pageUrl`: the page's own
  rows are left out before the limit is applied, and other pages of the same site are no longer left
  out with them. A client that does not send `pageUrl` gets the old answer. The browser extension
  needs its next release to use both.
