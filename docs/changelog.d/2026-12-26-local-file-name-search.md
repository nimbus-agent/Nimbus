- **2026-12-26: `nimbus ask` finds files by name.** "Find files named report" asked an outside program about Nimbus's
  own data folder, not about your files.
  What changed: the search runs inside the gateway over your folders (`[[filesystem.roots]]` and `nimbus index add`),
  with no account, connector or indexing, also on an empty index. It reads folder listings only. Nimbus writes the list
  itself: no found name is sent to a model, and a turn that lists files is not saved. The outside program
  (`@modelcontextprotocol/server-filesystem`) and its write grant on the data folder are gone. Nimbus no longer offers to
  move or rename files. `nimbus ask` no longer stops when no connector is set up. `nimbus status` and `nimbus doctor`
  name a folder that adds nothing to the index, or is missing. A table written after a `[[filesystem.roots]]` block no
  longer changes that folder's settings.
  Stated bounds: by name only, not by content; only the command line offers it; at most 100 files, 200,000 entries,
  5 seconds and 40 levels; a link below a folder is not followed. A folder that was already scanned shows its numbers
  after its next pass.
  Who must act: nobody.
