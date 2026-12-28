- **2026-12-28: `nimbus audit export` writes the whole audit log.**
  What changed: the export held at most the oldest 10,000 records and said nothing about the rest, and it failed when they did not fit one reply of 1 MB. The CLI, the desktop app and `nimbus data export` now read the log in pages and write all of it. `audit.exportAll` and `audit.export` take `afterId`; without it they refuse a log of more than 10,000 records.
  Who must act: anyone who keeps exports of a longer log: export it again, the newest records are missing from the older files.
