- **2026-12-28: `nimbus negotiate` can count Google Docs, and a check finds item types nobody stores (`agents/_lib/negotiate/lanes-writing.ts`, `audit:lane-census`).**
  What changed: the writing section counted documents under a type name the index never uses (`document`; a Google Doc is
  stored as `doc`), so Google Docs were left out without a word. They now count for their owner in Drive. A Google
  account is as often a private one, so this needs the same consent as Obsidian and Notion: `google_drive` in
  `[negotiate] personal_sources`.
  `nimbus ghost` and `nimbus conflicts` had the same kind of mistake. `bun run audit:lane-census --check` therefore reads
  the lists of item types in the gateway's code too (`const X_TYPES = [...]`, `types: [...]`), and fails when one names
  a type that no connector stores.
  Stated bounds: a document in a shared drive has no owner and is not counted. Other files in Drive and OneDrive are not
  counted, because they may be anything. The check reads a list only when at least half of its words are stored types.
  Who must act: nobody. Whoever wants Google Docs in the brief adds `google_drive` to that setting.
