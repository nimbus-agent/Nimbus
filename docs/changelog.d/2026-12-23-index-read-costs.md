- **2026-12-23: cheaper index reads for large code folders, and exact names in `why` and `impact`.** Replacing
  one file's indexed symbols now seeks to that file's rows instead of reading every symbol row, and the sync
  scheduler no longer reads each connector's saved cursor on every tick. An underscore in a name given to
  `nimbus why` or `nimbus impact` is matched literally: `get_user` no longer finds `getXuser`. No schema change.
