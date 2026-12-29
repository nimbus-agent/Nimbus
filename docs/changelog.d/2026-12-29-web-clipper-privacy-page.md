- **2026-12-29: the privacy page of the browser extension names two more cases in which something is sent.** The page
  on the website (`web-clipper-privacy`, where the store listing points) now says the same as the copy in the
  extension's repository ([nimbus-web-clipper#219](https://github.com/nimbus-agent/nimbus-web-clipper/pull/219)).
  **What changed:** (1) with *Surface automatically* switched on for a site, the extension asks your gateway about a page
  without a click, as soon as it recognises it as a pull request or an issue, for example; (2) the questions "What has my
  team been doing?" and "Is this resource still used?" make your gateway ask the gateways of the teammates you paired it
  with, and the second one sends them the name of the resource; (3) the two marks for hints you closed are in the list
  of what is stored. **Stated bounds:** only the text changed; the extension behaved like this before. **Who must act:**
  nobody.
