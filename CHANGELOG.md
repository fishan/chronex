# Change Log

All notable changes to the "Chronex" extension will be documented in this file.

## [0.1.5] - 2027-01-02

### Added
- **Copy Prompt for AI Agent (`chronex.copyAgentPrompt`)**: copies a ready prompt with the paths to the MCP server and the current project. Paste it into Claude Code, Antigravity, Cursor or another agent: it connects itself to Chronex for this project and adds a short reminder to its project instruction file. Available in the Command Palette, as a plug button in the Chronicle panel and in the walkthrough.
- Pressing **Start Chronicle Tracking** opens a window that offers to copy the prompt, until it is copied or the window is turned off for the project. When tracking resumes by itself, the usual notification has the same button.

## [0.1.4] - 2026-12-31

### Added
- **AI Mode Burst Guard, Ephemeral Churn Detector & History Purge (`ChronicleService.ts`, `TrackService.ts`, `IndexingService.ts`, `extension.ts`, `package.json`)**:
  - **Configurable Burst Threshold (`chronex.aiMode.burstThreshold`, default `10`)**: When AI Mode sees `≥ 10` brand-new untracked files appearing simultaneously in one folder, it pauses auto-tracking for that folder and prompts to **Exclude Folder**, **Track Anyway**, or **Ignore This Session**.
  - **Ephemeral File Churn Detector**: Detects folders where files are repeatedly created and quickly deleted (e.g. runtime/temp folders) and prompts to **Exclude & Purge History** or **Exclude Folder Only**.
  - **History Purge Command (`Chronex: Purge Excluded or Noisy Folder from History`)**: Available in the Command Palette and on the `Deleted` folder context menu — safely removes matching files from `.chronexed`, daily logs, `.chronicles/deltas`, AST index shards, and episode caches without touching files on disk.
- **Deleted files in the Chronicle panel**:
  - Hovering a deleted file shows when it was deleted, the folder it was in, its full path, track, and the size of the last saved version. It also tells when the folder no longer exists or a file with the same path is on disk again.
  - The original folder is shown next to the deletion time in the list.
  - New context menu items: open the last version, open the deletion location in the system file manager, show it in the VS Code Explorer, save the last version as a file, and copy the file name, relative path or full path. If the folder is gone, the nearest existing one opens.

### Changed
- **More default exclusions (`chronex.exclude`)**: logs (`*.log`, `*.log.*`), temporary (`*.tmp`) and lock (`*.lock`) files, `.data`, all `.env*` files, key stores (`*.p12`, `*.pfx`), Terraform state, tool caches, Python virtual environments, minified files and source maps. A project that already has its own `chronex.exclude` keeps its list.

### Fixed
- **Batched AI Mode Deletions (`ChronicleService.ts`, `TrackService.ts`)**: Mass deletions on disk are now recorded in a **single batched DELETE commit**, single manifest write, single episode, and single refresh — preventing Extension Host hangs/crashes when hundreds or thousands of ephemeral files are deleted at once.
- **Comment-Aware AST Parsing & Call Flow Variable Filtering (`utils.ts`, `ParserService.ts`, `disk-reader.ts`, `IndexingService.ts`, `EvolutionMapManager.ts`, `callGraph.ts`)**:
  - Single-line, JSDoc, and multi-line comments are now stripped before matching code rules so comments (e.g. `/** ... the others (Luhn rule) ... */` above a function) are never misparsed as functions/classes or swallow following code.
  - Comments are excluded from AST shard indexing, Call Flow focus (`◎`), and version collection (display-only).
  - Shadowed local variables (`const others = ...`, `others.map(...)`, `!others`, `const [others, setOthers] = useState(...)`) no longer create false Call Flow links to external functions.
- Opening or comparing a deleted file shows its last content instead of a "not found" message.
- Track switching and checkpoint restore no longer change files that match `chronex.exclude`. Before, a file excluded after it had been tracked could be overwritten with an old copy.
- An edit made while another commit was running is now recorded. Before, it stayed out of history until the next edit or manual save.

## [0.1.3] - 2026-12-27

### Added
- **Interactive Call & Dependency Flow in Evolution Map (`callGraph.ts`, `EvolutionMapManager.ts`)**:
  - Click **`◎`** on any function, class, or method to trace exact AST-resolved callers and callees (including nested class methods, with built-in/stdlib/comment/docstring/`.txt` filtering and zero class-hub multi-hop explosion).
  - **Overlay Mode**: Automatically zooms strictly onto focused elements, auto-expands only flow-involved folders while keeping unrelated folders collapsed, temporarily spreads any overlapping folders (`48px` clearance) without mutating saved user positions, draws GPU-accelerated viewport `<canvas>` Bezier arrows with numbered call-sequence badges (`#1`, `#2`, `#3`…), and cleanly restores original folder positions and collapsed states on **Exit Flow**.
  - **Isolate Flow Mode**: Clean 3-column `← Callers` → `◎ Focus Target` → `Callees →` stage with focused call-site snippets, gold target highlighting, green callee highlighting, and clickable readable card expansion (`720px` `white-space: pre`).
  - **Direction, Depth & Draggable/Resizable Focus Control Bar**: Switch between **Both / Callers / Callees**, **1 hop / 2 hops / Chain**, and drag or horizontally resize the floating Focus Bar smoothly between compact **3-row** mode and single-line **1-row** mode (double-click handle to toggle; position and width persist across sessions).
- **Skyline Masonry Folder Packing, Persistent Per-Episode Layout & Collapsible Classes (`EvolutionMapManager.ts`, `ParserService.ts`, `HistoryService.ts`)**:
  - Compact 2D Skyline Masonry folder placement + multi-column `.files-column` layout inside large folders.
  - Per-episode persistent folder positions (`episodeFolderPositions`) so collapsing/expanding folders never re-shuffles the canvas; instant `<5 ms` in-place folder collapse/expand (`applyFolderCollapseInPlace`) and zero-jump in-place file/class expansion (`resolveOverlapsAroundAnchor`).
  - Pure folder-like collapsible `.class-container` headers with member counts, per-method diff status (`added`/`modified`/`deleted`/`renamed`), and zero duplicate `__init__` rendering.
- **Interactive Metro Navigator Canvas (`EvolutionMapManager.ts`)**:
  - Pan and zoom the left track/episode metro graph via mouse drag, wheel scroll with automatic horizontal glide along deep branches, `−`/`100%`/`+`/`◎` controls, parallel-track-safe timestamp leaders, and a localized control legend across all 10 languages.
- **Instant Welcome Screen & Resume Last Viewed**: Opening Evolution Map renders instantly (<200 ms, zero blocking episode replay on open) with a **Resume Last Viewed** button restoring the last viewed episode and camera transform.

### Performance
- **20× Faster Episode Loading (`HistoryService.ts`)**: Skipped redundant intermediate reconstructions before overlapping legacy episodes and cached validated chunk paths in `readChunk()` — reducing heavy episode load times from ~120 s down to ~5 s, accompanied by live stage progress (`replay` / `parse` / `enrich`).
- **Lag-Free Panning with Call Flow Arrows**: Replaced DOM `<svg>` overlays with a viewport-culled DPR-aware HTML5 `<canvas>` overlay (`#call-flow-canvas`).

### Changed
- **AI Mode Enabled by Default (`package.json`, `ChronicleService.ts`)**: `chronex.aiMode.enabled` now defaults to `true` so edits made by external AI coding agents are captured automatically out of the box.
- **`.chronex` Excluded by Default (`utils.ts`, `ChronicleService.ts`, `disk-reader.ts`, `EvolutionMapManager.ts`, `package.json`)**: Added `isChronexInternalPath()` ensuring `.chronex`, `.chronicles`, and `.workshop` are always excluded from tracking, MCP untracked file scans, and Evolution Map display.

## [0.0.14] - 2026-12-24

### Security
- **Pre-Import `.chronex` Track Security Scanner & Runtime `switchTrack` Guards (`utils.ts`, `TransferService.ts`, `TrackService.ts`)**: Added `validateImportedTrackArchive()` + `getProtectedControlPathReason()` checking both lexical `relPath` and symlink-resolved `realRelPath` before any imported track touches `.chronicles` or disk — hard-blocking workspace root wipes (`.`), `../`/symlink escapes (including internal symlinks such as `lnk -> .git`), nested or top-level `.git/**`, `.gitmodules`, `.gitattributes`, `.githooks/**`, `.pre-commit-config.yaml`, `.vscode/**`, `*.code-workspace`, `.idea/**`, `.zed/**`, `.continue/**`, `.chronicles/**`, `.workshop/**`, `.chronex`, `.husky/**`, `.claude/**`, `.cursor/**`, `.devcontainer/**`, `.mcp.json`, `.envrc`, `CLAUDE.md`, `GEMINI.md`, `.github/copilot-instructions.md`, Windows 8.3 short-name aliases (`GIT~1`), executable payloads (`.exe`, `.ps1`, `.bat`, `.dll`, etc.), Windows ADS/reserved names, binary NUL injections, `__proto__` track IDs, and zip entry floods (>100 entries), plus showing a modal Security Review warning for CI workflows, `package.json` `install`/`prepare`/`pack` lifecycle hooks, `.env`/`.npmrc`/`*.sh`, or file deletions. In `TrackService.switchTrack()` / `applyOperations()` / `restoreTrackToCheckpoint()`, blocked recursive directory deletion, core protected control paths (`relPath` + `realRelPath`), and excluded secret files (`isSensitiveSecretPath` so legacy tracked `.env`/`.npmrc`/`*.pem`/`*.key` are never overwritten or lost during track switches), while allowing normal local `.gitattributes` / `.githooks` track switches.
- **`chronex_create_file` Overwrite & Control-File Protection (`disk-reader.ts`, `ChronicleService.ts`)**: Blocked `chronex_create_file` from creating protected IDE/Git/agent control files (checking both `relPath` and symlink-resolved `realRelPath`, e.g. `lnk/hooks/pre-commit`) or sensitive secret files (`.env`, `*.pem`, `*.key`), and prevented silent overwrites of existing files.
- **Workshop Note Containment & Link Path Validation (`utils.ts`, `WorkshopProvider.ts`, `disk-reader.ts`, `extension.ts`)**: Added `resolveSafeWorkshopNotePath()` restricting all Workshop note reads, writes, edits, tooltips, opens, and deletions strictly to `.md` files inside `.workshop/notes/` (or legacy `.chronicles/notes/`), preventing a forged `.chronex` note entry (e.g. `filePath: ".git/hooks/pre-commit"`) from modifying or trashing arbitrary workspace files. Guarded all remaining `WorkshopProvider` and Workshop command paths (`openFile`, `openToSide`, `openWith`, `revealInCExplorer`) via `resolveSafeWorkspacePath()`.
- **External / UNC `storagePath` Trust Flow, `.chronicles` Symlink Guard, Secret Exclusions & Sanitized Temp Diffs (`utils.ts`, `disk-reader.ts`, `ChronicleService.ts`, `extension.ts`, `ParserService.ts`, `bridge.ts`, `package.json`)**:
  - Blocked UNC/SMB network paths (`\\server\share`) unconditionally across `resolveSafeWorkspacePath()`, `findChroniclesDir()`, `ChronicleService.getStoragePathConfig()`, `runStorageSetupWizard()`, and `WorkshopProvider`.
  - Added explicit one-time user confirmation for external `chronex.storagePath` in `.vscode/settings.json` persisted outside the repository (`~/.chronex-trusted-storage.json` + VS Code `globalState`) and auto-trusted when selected via the "External Location" setup wizard — preserving existing external storages while blocking untrusted repos from redirecting history in VS Code or headless MCP.
  - Guarded default `.chronicles` folder against untrusted symlinks escaping `workspaceRoot` in both `findChroniclesDir()` and `ChronicleService.tryInitializeFromConfig()`.
  - Added `.env`, `.env.*` (excluding `.env.example`), `*.pem`, `*.key`, `.npmrc`, `.pypirc`, `.netrc` to default exclusions (`package.json`, `ChronicleService`, `disk-reader.ts`).
  - Sanitized `commitId` and filename components in `extension.ts` temp diff files strictly inside `os.tmpdir()/chronex-diff` via `resolveSafeSubpath()`.
  - Kept all 30 trusted built-in parser regexes (`BUILTIN_PARSER_REGEXES`, verified by exact pattern string) running natively with pre-compiled `RegExp` caching (zero VM overhead, never circuit-broken, parsing 2,000+ lines in milliseconds), collapsed long whitespace runs (`\s{17,}` → 16 chars) inside `matchBuiltinParserRegex()` / `safeRegexMatch()` to prevent backtracking hangs on 4,000-space lines, and enforced a **500 ms file-level parse budget** in `ParserService` & `disk-reader` (preventing crafted multi-megabyte repeated-keyword files from stalling VS Code), while isolating custom non-builtin regexes from `chronex.parsers.json` into a single file-level `vm.runInContext` call with a shared 150 ms budget (disabling a custom rule only after 3 consecutive timeouts). Also guarded `ChronicleService.restoreFile()` with workspace/control/secret path validation, removed unused `TrackService.restoreWorkspaceToCommit()`, set `md.isTrusted = false` on Workshop tooltips, and added TCP `socket.on('error')` handling in `McpBridgeService`.
- **Cloudflare Rate Limiting, Signed License Revocation on Refunds, Pinned CI Publishers, Isolated Test Workspace & Dependency Audit (`site/functions/`, `LicenseService.ts`, `.github/workflows/release.yml`, `.vscode-test.mjs`, `package-lock.json`)**:
  - Added anonymous, zero-telemetry Ed25519-signed license revocation (`GET /api/revocations`) driven by Stripe `charge.refunded` / `charge.dispute.created` webhooks (blocking `/api/license-from-session` with `403` after refunds) and an explicit manual **"Check License Status Online"** button in `Chronex: Manage License` — the extension itself makes **zero automatic background network requests**.
  - Upgraded `/api/feedback` (5/10m) and `/api/license-free` (10/10m) rate limiting with a synchronous in-memory isolate fallback so rate limits stay active even if KV is unbound/failing and block parallel `Promise.all` bursts.
  - Pinned `@vscode/vsce@4.1.1` (OIDC-capable) and `ovsx@0.10.5` in `release.yml` with `npm run test:security` gating, switched `.vscode-test.mjs` to an isolated `os.tmpdir()` workspace per run, and patched production dependency advisories (`picomatch`, `yauzl`).
- **Complete Workspace Containment Across All Headless MCP & Bridge Paths (`server.ts`, `bridge.ts`)**: Enforced `resolveSafeWorkspacePath()` (lexical + `fs.realpathSync` symlink validation) across `chronex_find_entity`, `chronex_find_callers`, `chronex_read_track_file_or_entity`, Margin Notes disk operations (`addMarginNoteOnDisk`, `listMarginNotesOnDisk`, `getMarginNotesStorePath`), and `McpBridgeService.getReconstructedFilesForTrack`, eliminating remaining `../` and symlink escape fallbacks.
- **Symlink-Safe Storage Subpaths Across Headless & VS Code Services (`utils.ts`, `disk-reader.ts`, `ChronicleService.ts`, `HistoryService.ts`)**: Upgraded `resolveSafeSubpath()` from lexical-only checking to full per-segment `fs.lstatSync` / `fs.realpathSync` validation (blocking escaping or dangling symlinks inside `.chronicles/deltas` and `.chronicles/logs`) and enforced it in both headless `disk-reader.ts` and VS Code's `ChronicleService.writeChunk()` and `HistoryService.readChunk()`.
- **Race-Free Inter-Process Storage Locking (`utils.ts`, `disk-reader.ts`, `ChronicleService.ts`, `MarginNotesService.ts`)**: Hardened `withChroniclesLock()` with unique ownership tokens (`pid:ts:randomHex` + `fsync`), serialized stale-lock reaping via an atomic `.lock.reap` gate, and strict ownership verification before unlinking `.lock` (preventing a delayed holder from deleting another process's reclaimed lock). Applied `withChroniclesLock()` to all remaining index mutations (`untrackFilesOnDisk`, `setMainstreamTrackOnDisk`, `pinTrackOnDisk`, `unpinTrackOnDisk`), VS Code daily log appends (`appendCommitToLog`, `commitImportedDelta`), and Margin Notes persistence (`.workshop/.lock` + `writeFileAtomic()`).
- **Crash-Durable Atomic Writes & Corruption-Safe Index Loading (`utils.ts`, `TrackService.ts`, `IndexingService.ts`, `ChronicleService.ts`)**: Added `fs.fsyncSync()` before atomic rename in `writeFileAtomic()` (with best-effort POSIX directory fsync) and after chunk appends, switched `IndexingService` (`global_index.json` and shards) and `createFile` to `writeFileAtomic()`, and hardened `TrackService.loadIndex()` so transient I/O errors (`EBUSY`/`EACCES`) never overwrite `.chronexed` and unreadable JSON is backed up to `.chronexed.corrupt.<ts>.bak` before re-initializing.
- **Safe Chronicle Reset Guard, Tooltip Command Isolation, Script Breakout XSS Prevention & Attachment Containment (`extension.ts`, `ParserService.ts`, `WorkshopProvider.ts`, `ChronicleProvider.ts`, `NotesContentProvider.ts`, `NotesFileSystemProvider.ts`, `NotesEditorViewProvider.ts`, `TransferService.ts`, `EvolutionMapManager.ts`, `ProjectGraphManager.ts`, `TrackTimelineManager.ts`, `FileHistoryManager.ts`)**:
  - Guarded `chronex.resetChronicle` against deleting root/home/workspace directories or paths lacking `.chronexed` (with explicit path confirmation).
  - Scoped `MarkdownString.isTrusted` in Workshop tooltips to `{ enabledCommands: ['vscode.open'] }` (removing `supportHtml` and stripping `command:` URIs from note previews), disabled `isTrusted` on Chronicle track tooltips, and validated tooltip file paths via `resolveSafeWorkspacePath()`.
  - Escaped `<`/`>` (`\u003c`/`\u003e`) in inline `<script>` data embeddings (`NotesEditorViewProvider`, `FileHistoryManager`, `EvolutionMapManager`) to block `</script>` breakout XSS, and HTML-escaped dynamic track names, file paths, and checkpoint details in webview DOM rendering.
  - Enforced `resolveSafeSubpath`/`resolveSafeWorkspacePath` on note URIs (`NotesContentProvider`, `NotesFileSystemProvider`, `openInMainEditor`), UI note deletion, imported track ID directories, `HistoryService` track snapshots & episode delta files, and `openAttachmentFolder()` (both `FileHistoryManager` and `EvolutionMapManager`, with `.isDirectory()` check); restricted `chronex:evolutionMap.openExternal` to `https:`/`http:` only, restricted MCP bridge discovery to `.chronicles/mcp-bridge.json`, and added `isSafeRegexPattern()` to `ParserService.ts`.
- **Billing & Cloud API Hardening (`site/functions/`)**: Fixed `/api/license-from-session` to require `payment_status === 'paid'` strictly and anchor license expiry to `session.created` (preventing unpaid issuance and replay-based expiry extension), pinned `/api/checkout` redirect origins to trusted domains, added Stripe webhook `event.id` deduplication, whitelisted KV counter keys in `/api/license-free`, and capped metadata size + stripped header CRLFs in `/api/feedback`.

### Added
- **New MCP Tool `chronex_verify_storage` (35 MCP Tools Total)**: Exposed local storage integrity verification (`verifyStorageOnDisk`) directly over MCP (both VS Code bridge and headless disk fallback), validating `.chronexed`, daily `logs/*.json`, and every delta chunk offset/length.
- **Full MCP 2025-03-26 Schema, Annotations, Prompts & Resources (`server.ts`, `types.ts`)**: Added `ToolAnnotations` (`title`, `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) and `additionalProperties: false` to all 35 MCP tools, `initialize.instructions`, 4 reusable MCP workflow prompts (`structured_feature_delivery`, `safe_ab_experiment`, `anti_context_rot`, `ai_margin_code_review`), 4 MCP resources (`chronex://status`, `chronex://tracks`, `chronex://recent-episodes`, `chronex://workshop`), `ping`, `CHRONEX_WORKSPACE` env fallback, and protocol version negotiation (`2025-03-26` / `2024-11-05`).
- **Expanded Standalone Security & Billing Test Suites + `TESTS_README.md`**: Added `npm run test:security` running **58 standalone automated tests** (`security_and_reliability.test.ts` + `billing_security.test.mjs`) covering pre-import malicious `.chronex` track blocking (35+ attack vectors including internal `lnk -> .git` symlinks), `chronex_create_file` overwrite/control-file/symlink guards, strict `.workshop/notes/*.md` note containment, trusted external storage flow + `.chronicles` symlink/UNC isolation, native built-in parser speed (<50 ms on 2,000-line / `HistoryService.ts` / `WorkshopProvider.ts`) + whitespace-run ReDoS protection (4,000 spaces) + 500 ms file-level parse budget + single-batch `vm.runInContext` custom ReDoS timeout (`^a*a*a*$` with 3-timeout threshold), `.env`/secret exclusions & track-switch preservation, `.gitattributes`/`.githooks` import vs local switch behavior, headless MCP stdio E2E, `../../` & symlink attacks across all fallback handlers, symlink escapes inside `.chronicles/deltas` & `.workshop`, stale-lock ownership A/B/C race prevention, 4-process concurrent lock contention, `chronex_verify_storage`, atomic Margin Notes, and Cloudflare Stripe/refund revocation/KV-less burst rate-limit/Ed25519 billing security, documented in `TESTS_README.md`.

### Changed
- **Standardized SPDX Dual Licensing (`LICENSE.md`, `COMMERCIAL_LICENSE.md`, `package.json`)**: Adopted the official SPDX `PolyForm-Noncommercial-1.0.0` license for free personal, educational, and non-commercial use alongside `COMMERCIAL_LICENSE.md` for paid commercial licenses, and standardized copyright headers across all project source files.
- **Build & CI Compatibility (`package.json`, `src/test/suite/`)**: Added `"build": "tsc -p ./"` script, replaced transitive `glob` in the test runner with built-in `fs`, and made `mockSecretStorage` compatible with `@types/vscode` 1.150+ under strict `pnpm` environments (Glama.ai).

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
