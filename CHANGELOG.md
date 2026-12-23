# Change Log

All notable changes to the "Chronex" extension will be documented in this file.

## [0.0.13] - 2026-12-23

### Fixed
- **Evolution Map Episode Ordering & Overlapping Legacy Episode Replay (`HistoryService`)**: Preserved strict per-track `episodeId` ordering in `getEvolutionManifest()` and `getEpisodeFiles()` so overlapping legacy episodes (where a stored episode's `startTime` predated the previous episode's `endTime`) can never jump to the front of a track and corrupt subsequent diffs; overlapping episodes now reconstruct directly from chunks at `endTime`, and `_createEpisodeFromCommits()` filters strictly to `ts > lastSavedEndTime` to prevent creating out-of-order episodes in the future.
- **Extension Host Hang in "Collect Element Versions" (`HistoryService.getElementHistory`)**: Cached `getFileHistory()` per `(trackId, filePath)` instead of reconstructing full file history from scratch on every element version, and yielded between iterations with `setImmediate()`—eliminating 100% CPU / high-RAM hangs of the VS Code Extension Host on large files.
- **Accurate Function Rename Detection (`IndexingService` & `HistoryService`)**: Fixed false `renamed` entries when a function shifted lines without changing signature (always `modified`), removed the 10-entity lookahead cap, and added body-similarity verification (`bodyHash` + Jaccard token similarity on function bodies) so inserting a new function above an existing one is never misclassified as a rename. Also merges split legacy shard records, filters unrelated functions against the requested anchor identifier, deduplicates unchanged versions, and adds a direct file-history fallback when an element is missing from shards.
- **Evolution Map Version History Popup UI (`EvolutionMapManager`)**: Fixed popup layout jumping when toggling between Code and Diff views, removed nested vertical scrollbars inside `.version-content .diff-view`, auto-expanded collapsed `<details>` blocks when clicking Diff, added bottom padding for horizontal scrollbars, and matched syntax highlighting language dynamically to the file extension.

### Performance
- **Faster Backward Episode Navigation**: Reduced `REPLAY_KEYFRAME_INTERVAL` from 10 to 3 and cached the `ordinal - 1` keyframe during replay so stepping backward through episodes in the Evolution Map loads near-instantly.
- **Production `esbuild` Bundling**: Kept `minifyIdentifiers: false` without `keepNames` helpers so `renderDiffContext` and webview scripts run cleanly inside the 513-file bundled VSIX (`out/extension.js` + `out/mcp/server.js`).

## [0.0.12] - 2026-12-22

### Fixed
- **Evolution Map Element Diff Rendering (`esbuild.js` & `EvolutionMapManager.ts`)**: Disabled identifier minification (`minifyIdentifiers: false`) in `esbuild.js` and explicitly bound `const renderDiffContext = ...` inside the Evolution Map webview script, fixing the `"Error loading diff"` regression introduced by `esbuild` renaming `renderDiffContext` in `v0.0.11`.

## [0.0.11] - 2026-12-22

### Security
- **Track Import Hardening (`TransferService` & `TrackService`)**: Added a 200 MB uncompressed size cap (Zip Bomb guard) in `readAndDecompress()` and strict `resolveSafeWorkspacePath()` validation for every file path and rename target in imported `.chronex` deltas, plus workspace boundary checks on all file writes/deletes/renames in `switchTrack`, `revertWorkspaceToCommit`, `applyOperations`, and `restoreCheckpoint`.
- **Webview Content-Security-Policy (`EvolutionMapManager`)**: Added a strict `Content-Security-Policy` meta tag using `panel.webview.cspSource` and per-render `nonce`.
- **Delta Chunk Containment (`disk-reader.ts`)**: `readChunkOnDisk` and `writeChunkOnDisk` now enforce `resolveSafeSubpath()` inside `.chronicles/deltas`, preventing path traversal via forged chunk references.
- **MCP Bridge Hardening (`bridge.ts`)**: Enforced a 16 MB TCP message buffer cap, restricted `mcp-bridge.json` permissions to owner-only (`0o600`), and switched bridge token comparison to `crypto.timingSafeEqual`.
- **ReDoS Protection (`utils.ts` & `disk-reader.ts`)**: Added `isSafeRegexPattern()` to reject nested quantifiers and overly long regexes in untrusted `.chronicles/chronex.parsers.json` files.

### Added
- **Storage Integrity Self-Check Command (`Chronex: Verify Chronicle Storage Integrity`)**: New `chronex.verifyStorage` command (`ChronexDiskReader.verifyStorageOnDisk`) validates `.chronexed`, all daily `logs/*.json`, and every referenced chunk offset/length in `deltas/`.
- **Inter-Process Storage Lock (`withChroniclesLock`)**: Advisory `.chronicles/.lock` file prevents concurrent write clobbering between multiple VS Code windows or headless MCP + VS Code, with same-process re-entrancy and automatic stale-lock recovery (>15 s).
- **Atomic `switchTrack` Rollback & Dirty Editor Protection**: Unsaved workspace editors are saved before switching tracks, and pre-switch file snapshots are automatically rolled back if a disk I/O error (e.g. Windows `EBUSY`/`EPERM`) interrupts switching.
- **Automatic Headless Chunk Rotation**: `writeChunkOnDisk` now rotates to `0002.chunk`, `0003.chunk`, etc. once a chunk file reaches 1 MB.

### Performance & Packaging
- **esbuild Bundling (`esbuild.js`)**: Extension (`out/extension.js`) and MCP server (`out/mcp/server.js`) are now bundled and minified via `esbuild`, removing `node_modules/` (~988 files) from the VSIX package—reducing total VSIX files from **1,539 to 511** and significantly accelerating VS Code startup.

### Fixed
- **Batch Tracking Timestamp Ordering (`disk-reader.ts`)**: Fixed monotonic timestamps in `trackFilesOnDisk` and `commitChangesOnDisk` so tracking 50+ files in one batch followed by an immediate commit always preserves chronological replay order.
- **Headless Child Track Lookup (`findTrackById`)**: Fixed `ChronexDiskReader.findTrackById` to traverse `t.tracks` (fixing `chronex_pin_track` on nested child tracks in headless mode).
- **Expanded Test Coverage**: Verified **43/43 passing tests** across all 9 VS Code Extension Host suites, including 20 dedicated Security & Reliability tests (path traversal, symlink escape, Zip/chunk/ReDoS guards, 100-edit stress test, 50-file batch commit stress test, lock contention, chunk rotation, storage verification, and headless MCP `stdio` E2E).

## [0.0.10] - 2026-12-22

### Security
- **Symlink Escape Guard in Margin Notes**: `MarginNotesService.addNoteProgrammatic` now validates target paths with `resolveSafeWorkspacePath()` (lexical + `fs.realpathSync()`), blocking symlink escapes when creating margin notes via MCP.

### Improved
- **End-to-End Crash-Safe Atomic Storage Writes**: Extended `writeFileAtomic()` (`*.tmp` + `fs.renameSync()`) to all remaining persistent JSON writes across the extension—including live daily commit logs and state in `ChronicleService`, episode deltas/caches/index in `HistoryService`, and `.workshop/margin-notes.json` in `MarginNotesService`.
- **Full Extension Test Suite Verification**: Verified all 9 VS Code Extension Host suites (28/28 tests passing), including track switching, deep inheritance, AI Mode, Workshop MCP notes, Evolution Map, and the Security & Reliability suite.

### Fixed
- **Track Creation Commit Race Condition**: Added `waitForCommitCompletion()` after `flushPendingCommitsForTrack()` in `TrackService.createTrack()` so branching immediately after a file save always captures the latest commit on the parent track.

## [0.0.9] - 2026-12-22

### Security
- **Workspace Boundary & Symlink Escape Guard (`resolveSafeWorkspacePath`)**: Added strict lexical + `fs.realpathSync()` workspace containment validation across headless MCP (`disk-reader.ts`), live VS Code bridge (`ChronicleService`), and Workshop (`WorkshopProvider`), blocking path traversal (`../`) and symlink/junction escapes when reading/writing/deleting notes or tracking/creating/committing files.

### Improved
- **Crash-Safe Atomic Storage Writes (`writeFileAtomic`)**: All writes to `.chronexed` track index and daily commit logs (`logs/YYYY-MM-DD.json`) in `disk-reader.ts` and `TrackService.ts` now write to a unique `.tmp` file and atomically replace via `fs.renameSync()`, preventing corrupted JSON on unexpected shutdowns.
- **Consistent 5 MB & Binary Guard in Headless Commits**: `commitChangesOnDisk` now enforces the same 5 MB file size limit, binary extension filter, and null-byte detection as `trackFilesOnDisk`.
- **Security & Reliability Test Suite**: Added `src/test/suite/security_and_reliability.test.ts` covering path traversal blocking, symlink/junction escape blocking, 5 MB/binary commit guards, atomic write cleanliness, and a 100-sequential-edits SHA-256 reconstruction stress test.

## [0.0.8] - 2026-12-22

### Improved
- **Healthy Context & Token Savings Benchmark**: Added real-world benchmark documentation in README explaining how Chronex's sharded local AST index + `@fishan/cdiff` deltas prevent Context Rot and cut token usage dramatically.
- **Stronger MCP Tool Guidance**: Updated tool descriptions for `chronex_find_entity`, `chronex_find_callers`, `chronex_get_entity_history`, and `chronex_get_recent_episodes` so AI models prioritize targeted AST/delta queries over reading whole files.
- **Opt-in Always-On Agent Rules**: Added user-consent step in `https://chronexplorer.dev/setup.md` for adding a concise Chronex rule to `AGENTS.md` / `CLAUDE.md` / `.cursor/rules/`.

### Fixed
- **Headless MCP `.vscode/settings.json` JSONC Parsing**: Stripped `//` and `/* */` comments when resolving `chronex.storagePath` in headless MCP mode (`disk-reader.ts`).

## [0.0.5] - 2026-12-21

### Improved
- **Dynamic Container-Based Track Layout (Structure of History)**: Tracks in the Project History Graph are now measured as exact asymmetric containers (`[leftExtent, rightExtent]`) from their actual rendered files, icons, and labels, and packed horizontally with uniform spacing—eliminating overlaps and excessive gaps while keeping vertical timeline positions intact.
- **Official Agent Skill & 1-Prompt Setup**: Added `skills/chronex/SKILL.md` (`npx skills add fishan/chronex`), `https://chronexplorer.dev/llms.txt`, and `https://chronexplorer.dev/setup.md` so AI agents can install and configure Chronex automatically.
- **Automated Release Pipeline**: Added GitHub Actions workflow (`release.yml`) for automatic publishing to VS Code Marketplace (OIDC Trusted Publishing), Open VSX, and GitHub Releases.

### Fixed
- **Workshop `track-link` Initialization Crash**: Guarded `track-link` entries (which have no `path`/`filePath`) during Workshop cache loading and tree traversal in `WorkshopProvider`, preventing initialization errors in workspaces containing linked tracks.

## [0.0.4] - 2026-12-19

### Added
- **AI Mode (Automatic Disk Watcher)**: Toggleable toolbar button in the Chronicle panel. Watches workspace changes made on disk by AI agents, scripts, or CLI tools and batches them into commits marked `source: "ai"` without modal "modified outside of VS Code" dialogs. Deletions of files and folders are recorded and restorable. Human edits in the editor keep normal batching and are not marked `ai`.
- **AI Mode Settings**: `chronex.aiMode.enabled`, `chronex.aiMode.exclude`, `chronex.aiMode.include`, and `chronex.aiMode.debounce`.
- **Multi-Language Collect Links (`LinkCollectorService`)**: Local dependency collection in Chronex File Explorer now supports **JS/TS/JSX/TSX/Vue/Svelte** (including `tsconfig.json` / `jsconfig.json` path aliases, `index.*`, and TS ESM `.js` → `.ts`), **Python** (relative and absolute imports + `__init__.py`), **C/C++/Obj-C**, **CSS/SCSS/Sass/Less** (including partials and `_index.scss`), **Rust** (`mod` / `use crate::`), **Go** (`go.mod`), **PHP** (`require`/`include` and PSR-4 via `composer.json`), **Java/Kotlin/C#**, **HTML**, and **Markdown**.
- **Full-Height Diff Toggle in File History**: Added an Expand / Restore button directly in the Diff header to expand the Monaco Diff Editor to full viewport height.
- **Ctrl + Mouse Wheel Diff Scrolling in Evolution Map**: Hold `Ctrl` while scrolling over any diff or code block (`.diff-view`, `.entity-content`, `.version-diff-container`) to scroll its contents instead of zooming the canvas (`Ctrl + Shift + Wheel` scrolls horizontally).
- **Localized Welcome Walkthrough**: Walkthrough pages now automatically match the VS Code display language (Russian when VS Code is in Russian, English by default) and reflect Time Machine, AI Mode, MCP, Margin Notes, and Pro Explorer features.
- **MCP Workshop Note Tools & Status**: Added `chronex_workshop_create_note`, `chronex_workshop_delete_note`, and `aiModeActive` reporting in `chronex_status`.

### Improved
- **Evolution Map Loading Performance**: Added keyframe state snapshots every 10 episodes, last-episode replay cache, in-memory delta cache, LRU entity parser cache by content hash, in-place intermediate delta replay, and chunked `requestAnimationFrame` syntax highlighting.
- **Smooth Evolution Map Canvas Panning**: Switched to lazy per-layer `panzoom` initialization with automatic `pause()` for inactive layers and `dispose()` on refresh, eliminating pan startup lag on large histories.
- **Documentation & Demo Assets**: Updated README positioning around the Code Time Machine (`@fishan/cdiff` + `@fishan/myers-core-diff`), added a hero promo banner, and included a clean multi-language demo project (`examples/demo-project`) for recording walkthrough animations.

### Fixed
- **Monaco Diff Editor Highlighting in File History**: Switched Diff computation to Monaco's built-in main-thread `DefaultLinesDiffComputer` via `diffProviderFactoryService` and defined explicit dark/light diff colors, ensuring added, modified, and removed lines highlight reliably across all commits.
- **Exclude Pattern Matching for Dot-Folders/Files**: Updated `chronex.exclude` matching (`matchesExclude` with `{ dot: true }`) so patterns like `**/node_modules/**` and `**/dist/**` also ignore hidden directories and dot-files inside them (e.g., `node_modules/.cache/**`, `dist/.htaccess`).
- **External Edit Dialog Suppression**: Fixed `chronex_begin_external_edit` and pending editor commit timer lookup so "modified outside of VS Code" dialogs no longer appear unexpectedly.

## [0.0.2] - 2026-12-13

### Added
- Initial preview of AI mode disk watcher and MCP Workshop note tools (`chronex_workshop_create_note`, `chronex_workshop_delete_note`).

### Fixed
- Fixed external edit suppression and pending editor commit key lookup.

## [0.0.1] - 2025-12-10

### Added
- **Track Timeline Visualization**:
    - Introduced interactive "Swimlane" view for file history tracking.
    - Added **Activity Heatmaps**: Visual representation of work intensity on files.
    - **Time Travel**: Click on any point in the timeline to open the file version at that specific timestamp.
    - **Diff Integration**: Right-click on any activity block to compare the file state between the start and end of a session.
- **Enhanced Navigation**:
    - Added visual hierarchy lines to the Track Navigation tree for better readability.
    - Implemented a resizable sidebar for flexible workspace management.
    - Added a draggable "View Settings" panel to control opacity, blending, and compression.
- **UX Improvements**:
    - Added "Reset Layout" button to quickly restore the default view.
    - Implemented smart viewport constraints to prevent the timeline from scrolling out of view.
    - Improved Context Menus for both tracks and file activities.
- **Licensing & Legal**:
    - Added End-User License Agreement (EULA) enabling free personal use.
    - Included Third-Party Software Notices.

### Fixed
- Resolved an issue where the Webview canvas would disappear after initialization.
- Fixed viewport boundary logic to ensure the timeline stays within the visible area.
- Corrected hit-testing for small activity blocks (single commits are now clickable).
- Fixed hierarchy line rendering in the navigation tree (replaced dots with proper lines).
