- **Legacy summaries:** Preserved aggregate counts when adding compacted events in [playbackLogSync.js](src/services/playbackLogSync.js:269).
- **Analysed count:** Selected the dominant vector space among ready tracks in [App.jsx](src/App.jsx:975).
- **Artist listens:** Counted separate plays within a session in [tastePassportService.js](src/services/tastePassportService.js:53).
- **Listening minutes:** Grouped stop and resume snapshots by play, retained positions through compaction, and kept the labelled estimate fallback in [tastePassportService.js](src/services/tastePassportService.js:79).

Added regression tests for all four fixes. The full suite passed: **595 passed, 1 skipped**. ESLint passed. No requested fixes remain open.

