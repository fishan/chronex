# Chronex Test Suite & Security Verification Guide

This document describes all automated tests in Chronex, how to run them locally or in CI, and which security, concurrency, and data-integrity guarantees each suite verifies.

---

## Quick Commands

| Command | Runtime Required | What It Runs |
|---|---|---|
| `npm run test:security` | **Node.js only** (no VS Code, no network) | Compiles TypeScript and runs **62 standalone security, storage reliability, track import security, headless MCP E2E, and billing API tests** (`security_and_reliability.test.ts` + `billing_security.test.mjs`). |
| `npm test` | VS Code Extension Host (`@vscode/test-cli`) | Runs all suites in `src/test/suite/*.test.ts` inside a real headless VS Code instance (tracks, switching, AI mode, Evolution Map, Workshop, MCP bridge, security). |
| `npm run build` | Node.js | Strict TypeScript type-check and compilation (`tsc -p ./`). |
| `npm run lint` | Node.js | ESLint static analysis across `src/`. |
| `npm run bundle` | Node.js | Production `esbuild` bundle (`out/extension.js` + `out/mcp/server.js`). |

> **For independent auditors:** `npm run test:security` runs completely offline against real temporary directories, real OS symlinks/junctions, real child Node.js processes, real stdio JSON-RPC pipes, and real ephemeral Ed25519 / HMAC-SHA256 keys — no mocked filesystem layer is used for storage or path tests.

---

## Test Suites Overview

### 1. Security, Concurrency & Storage Reliability Suite (`src/test/suite/security_and_reliability.test.ts` — 49 tests)

Runs directly on Node.js + Mocha (`--ui tdd`) with isolated temporary workspaces (`os.tmpdir()`). Covers:

| Category | Tests & Verified Guarantees |
|---|---|
| **Workspace Path Traversal & Symlink Containment** | - `resolveSafeWorkspacePath()` blocks `../`, absolute escapes, symlinked directories, and dangling symlinks.<br>- Blocks traversal via `.chronex` note paths (`readNoteOnDisk`, `getWorkshopSummary`).<br>- Blocks symlink escapes in `createFileOnDisk`, `trackFilesOnDisk`, and `readNoteOnDisk`.<br>- Headless MCP stdio E2E attacks (`../` and external symlink) blocked across **all** fallback handlers: `chronex_workshop_read_note`, `chronex_read_track_file_or_entity`, `chronex_find_entity`, `chronex_find_callers`, `chronex_margin_note_add`, and symlinked `.workshop` directories. |
| **Storage Subpath Symlink Isolation (`.chronicles/deltas` & `logs/`)** | - `resolveSafeSubpath()` validates every existing path segment via `fs.lstatSync` / `fs.realpathSync`.<br>- Rejects empty segments, `.`, `..`, absolute paths, and symlinked subdirectories inside `.chronicles/deltas`.<br>- `writeChunkOnDisk()` and `readChunkOnDisk()` refuse escaping paths and create zero files outside storage.<br>- `verifyStorageOnDisk()` flags symlinked `deltas/` or `logs/` directories as `severity: 'error'`. |
| **Inter-Process Locking (`withChroniclesLock`)** | - Prevents concurrent overlap, breaks genuinely stale locks, and leaves zero `.lock` / `.lock.reap` files.<br>- Times out cleanly without deleting a fresh lock owned by another process.<br>- **Stale-reclaim A/B/C ownership test:** verifies a delayed holder A **never** unlinks `.lock` after holder B reclaims it with a new `lockToken`, keeping holder C blocked.<br>- **Real multi-process contention test:** spawns **4 concurrent child Node.js processes** performing 5 locked read-increment-write cycles each (`4 × 5 = 20`) and asserts exact final count `20` with zero lost updates.<br>- Verifies `untrackFilesOnDisk`, `setMainstreamTrackOnDisk`, `pinTrackOnDisk`, `unpinTrackOnDisk`, and headless Margin Notes all honor locks and leave zero `.tmp` files. |
| **Crash-Durable Atomic Writes & Storage Verification** | - `writeFileAtomic()` (`open('wx')` → `write` → `fsyncSync` → `close` → `renameSync`) produces valid JSON with zero leftover `.tmp` files.<br>- `writeChunkOnDisk()` rotates to `0002.chunk` once `0001.chunk` exceeds 1 MB.<br>- `verifyStorageOnDisk()` reports healthy storage (`ok: true`) and catches truncated chunks, out-of-range offsets, and corrupted log JSON. |
| **Stress & Reconstruction Accuracy** | - **100 sequential edits** on a tracked file reconstruct byte-for-byte identically to the final state.<br>- **50 simultaneous files** batch-committed in a single transaction preserve exact SHA-256 digests and pass `verifyStorageOnDisk()`.<br>- Delete + recreate lifecycle records `DELETE` followed by `MODIFY` accurately.<br>- 5 MB file size limit and null-byte binary data guard enforced in `commitChangesOnDisk()`. |
| **Headless MCP Protocol E2E (`server.ts`)** | - Negotiates MCP `2025-03-26`, publishes `initialize.instructions` and `{ tools, prompts, resources }` capabilities.<br>- Exposes all **35 MCP tools** (`chronex_verify_storage` included), verifying every tool declares `additionalProperties: false` and complete `ToolAnnotations` (`title`, `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint: false`).<br>- Verifies `prompts/list` (4 prompts) + `prompts/get`, `resources/list` (4 resources) + `resources/read`, `ping`, `CHRONEX_WORKSPACE` env resolution, and `chronex_verify_storage`. |
| **Imported `.chronex` Track Security Scanner (`validateImportedTrackArchive`)** | - Blocks workspace root deletion (`.`), `../` escapes, external and internal symlinks (including `lnk -> .git`), nested/top-level `.git/**`, `.gitattributes`, `.githooks/**`, `.pre-commit-config.yaml`, `.vscode/**`, `*.code-workspace`, `.idea/**`, `.zed/**`, `.continue/**`, `.chronicles/**`, `.workshop/**`, `.husky/**`, `.claude/**`, `.cursor/**`, `.devcontainer/**`, `.mcp.json`, `.envrc`, `CLAUDE.md`, `GEMINI.md`, `.github/copilot-instructions.md`, Windows 8.3 short names (`GIT~1`), rename-into-protected-path, executable payloads (`.exe`, `.ps1`, `.bat`, `.dll`, etc.), Windows ADS (`:`), Windows reserved device names (`CON`, `NUL`), binary NUL injections, and `__proto__`/`../` track IDs.<br>- Flags `.github/workflows/*`, `package.json` `install`/`prepare`/`pack` lifecycle hooks, `.npmrc`/`.env`/`*.sh`, and `delete` operations for explicit modal user review prior to import. |
| **`chronex_create_file`, Workshop Notes, External `storagePath` & Secret Isolation** | - `chronex_create_file` refuses to overwrite existing files and blocks protected control files (including via internal symlinks like `lnk -> .git`) and secret files.<br>- `resolveSafeWorkshopNotePath()` restricts all Workshop note reads/writes/deletes strictly to `.md` files inside `.workshop/notes/` (or legacy `.chronicles/notes/`), rejecting forged `.chronex` note paths such as `.git/hooks/pre-commit` or `src/app.ts`.<br>- `findChroniclesDir()` ignores untrusted external `chronex.storagePath`, untrusted `.chronicles` symlinks escaping workspace, and UNC (`\\server\share`) paths; explicitly approved external paths persisted via `~/.chronex-trusted-storage.json` work seamlessly.<br>- `.env`, `.env.*` (excluding `.env.example`), `*.pem`, `*.key` are excluded from tracking by default. |
| **Parser & Config Resilience** | - Built-in parser regexes (`BUILTIN_PARSER_REGEXES`, matched by exact pattern) run natively via pre-compiled `RegExp` cache with zero VM overhead, collapse long whitespace runs (`\s{17,}` → 16 chars) to prevent 4,000-space ReDoS hangs, enforce a 500 ms file-level parse budget (verified on a crafted 1,000-line repeated-`import` file), and are never disabled.<br>- Custom non-builtin regexes from `chronex.parsers.json` run in a single file-level `vm.runInContext` batch with a 150 ms budget and disable only after 3 consecutive timeouts (aborting `^a*a*a*$` on 4,000-char lines without breaking other rules).<br>- AST parser extracts JS/TS and Python functions/classes while ignoring control-flow keywords.<br>- `findChroniclesDir()` parses JSONC `.vscode/settings.json` with comments and trailing commas.<br>- `listUntrackedFilesOnDisk()` skips `.git`, `node_modules`, hidden, binary, and secret files with pagination and `pathPrefix`. |

---

### 2. Cloudflare Billing & API Security Suite (`src/test/billing_security.test.mjs` — 13 tests)

Tests the actual Cloudflare Pages Functions in `site/functions/` using ephemeral Ed25519 keypairs, real HMAC-SHA256 signatures, and in-memory KV/fetch stubs:

| Endpoint / Helper | Verified Security Controls |
|---|---|
| `verifyStripeWebhookSignature()` | Accepts valid fresh HMAC-SHA256 signatures; rejects modified payloads, wrong secrets, and replay timestamps older than 5 minutes. |
| `GET /api/license-from-session` | - Rejects `payment_status === 'unpaid'` even when `status === 'complete'` (async payment methods).<br>- Anchors `issuedAt` and `expiresAt` strictly to `session.created * 1000` so replaying an old `session_id` can never extend license expiry.<br>- Verifies generated `CHX1.*` Ed25519 signatures.<br>- Rejects malformed or path-traversal `session_id` inputs (`400`). |
| `POST /api/stripe-webhook` & `GET /api/revocations` | Deduplicates retried Stripe deliveries by `evt:${event.id}` in KV, sanitizes metadata `lang`, handles `charge.refunded` / `charge.dispute.created` to record anonymous `jti` revocations in KV, blocks `/api/license-from-session` with `403`, and publishes an Ed25519-signed zero-telemetry revocation list at `/api/revocations`. |
| `POST /api/license-free` | Whitelists `language` against the 10 supported locales (`other` fallback), validates `country` as a 2-letter ISO code (`XX` fallback), strips CRLF from email, and enforces per-IP rate limiting (10 req / 10 min → `429`) with synchronous in-memory fallback when KV is unavailable. |
| `POST /api/feedback` | Strips `\r\n` from `email` and `source` (prevents email header injection), truncates oversized `meta` JSON blobs to 2,000 characters, and enforces per-IP rate limiting (5 req / 10 min → `429`) with synchronous in-memory isolate fallback (blocking parallel `Promise.all` bursts and working even when KV is unbound or errors out). |
| `POST /api/checkout` | Pins `success_url` / `cancel_url` strictly to trusted `chronexplorer.dev` / `*.pages.dev` origins (prevents untrusted Host header redirect phishing). |
| `issueLicenseFromMetadata()` | Clamps seat counts strictly to `[1..500]`. |

---

### 3. VS Code Extension Host Integration Suites (`src/test/suite/*.test.ts`)

Executed inside a real VS Code instance via `npm test` (`.vscode-test.mjs`, Mocha TDD, 60s timeout):

| Test File | Scope |
|---|---|
| `agent_prompt.test.ts` | Prompt for AI agents: valid project configuration, safe path quoting, only existing MCP tools, and when the connect window or the notification is shown. |
| `ai_mode.test.ts` | AI Mode disk watcher batching, debounce, `source: "ai"` commits, and external edit suppression. |
| `burst_churn_purge.test.ts` | Batched AI Mode mass deletions, configurable burst guard (`chronex.aiMode.burstThreshold`), ephemeral create→delete churn detection, and `chronex.purgeHistory` QuickPick + modal cleanup without deleting disk files. |
| `chronex_workshop_notes.test.ts` | Workshop Workbenches, Markdown notes, checklist parsing/toggling, and note file management. |
| `deleted_files.test.ts` | Deleted-file lazy tooltips (`resolveTreeItem`, `isTrusted = false`, ThemeIcons, root/missing/recreated/no-content/cancelled states), all deleted-file context menu actions, default exclusion patterns, and 10-locale l10n & menu parity. |
| `edit_during_commit.test.ts` | Guarantees user edits arriving while another commit is in flight are queued and never dropped. |
| `evolution_map.test.ts` | Evolution Map episode generation, ordering, manifest building, and element version collection. |
| `history_chain.test.ts` | Sequential delta chains (`@fishan/cdiff`), commit reconstruction, and rollback integrity. |
| `indexing_refactor.test.ts` | AST entity indexing, shard persistence, and body-similarity rename vs. modify detection. |
| `inheritance.test.ts` | Multi-level Track branching, parent lineage inheritance, and file baseline reconstruction. |
| `mcp.test.ts` | Live VS Code TCP Bridge (`127.0.0.1` + timing-safe token auth) and MCP tool integration. |
| `switching.test.ts` | Switching between parallel Tracks, workspace file restoration, and dirty-editor handling. |

---

## Additional Hardened Controls Audited Across VS Code Extension Code

In addition to the automated tests above, the following defensive guards are enforced directly in VS Code extension services and providers:

- **Corrupt `.chronexed` Protection (`src/services/TrackService.ts`):** Transient I/O lock errors (`EBUSY`, `EACCES`, `EPERM`, `EMFILE`) never overwrite `.chronexed`; corrupted JSON is backed up to `.chronexed.corrupt.<timestamp>.bak` before re-initializing.
- **Safe Reset Guard (`src/extension.ts`):** `chronex.resetChronicle` refuses to delete filesystem roots, user home directories, workspace roots, or any directory lacking a `.chronexed` marker, and requires explicit confirmation of the resolved path.
- **Note URI & Workshop Delete Containment (`NotesContentProvider.ts`, `NotesFileSystemProvider.ts`, `WorkshopProvider.ts`):** Validates `noteId` against `..`/`/`/`\` and enforces `resolveSafeSubpath` / `resolveSafeWorkspacePath` before reading, writing, or trashing note files.
- **Imported Archive & Runtime Track Protection (`TransferService.ts`, `TrackService.ts`, `utils.ts`):** Enforces a 200 MB uncompressed zip-bomb limit and 100-entry zip flood cap, runs `validateImportedTrackArchive()` before touching `.chronicles` or prompting merge/branch (hard-blocking `.git`, `.vscode`, `.chronicles`, `.workshop`, `.husky`, executables, and workspace/symlink escapes, and presenting an explicit Security Review modal for CI workflows, install scripts, or file deletions). In `TrackService` (`switchTrack`, `applyOperations`, `restoreCheckpoint`), blocks mutations to workspace root and `.git`/`.chronicles`/`.workshop` and refuses recursive directory deletion in single-file `delete` ops.
- **VS Code ReDoS Protection (`src/services/ParserService.ts`):** Rejects unsafe regex patterns in `.chronicles/chronex.parsers.json` via `isSafeRegexPattern()`.
- **Tooltip Command-Execution Isolation (`WorkshopProvider.ts`, `ChronicleProvider.ts`):** Sets `MarkdownString.isTrusted = false` (and disables `supportHtml`) on all Workshop and Chronicle tooltips and validates all Workshop tree links/notes with `resolveSafeWorkspacePath()` before `fs.statSync()` (preventing UNC NTLM leaks and any Markdown `command:` URI bypasses).
- **Temp Diff File Containment (`extension.ts`):** Sanitizes `commitId` and filenames strictly inside `os.tmpdir()/chronex-diff` via `resolveSafeSubpath()`.
- **Attachment Folder & External URL Isolation (`FileHistoryManager.ts`, `EvolutionMapManager.ts`, `TrackTimelineManager.ts`):** Validates `checkpointId` via `resolveSafeSubpath()` inside `.chronicles/attachments` and verifies `.isDirectory()` before calling `vscode.env.openExternal()`, and restricts `chronex:evolutionMap.openExternal` strictly to `https:`/`http:` URI schemes.
- **Episode, Snapshot & Bridge Containment (`HistoryService.ts`, `extension.ts`, `server.ts`):** Enforces `resolveSafeSubpath()` / `resolveSafeWorkspacePath()` across track snapshots (`createTrackSnapshot`), episode delta reads/unlinks/rebuilds, workspace state reads, `openInMainEditor` note URIs, and ignores repo-root `mcp-bridge.json` files (reading only inside `.chronicles` with port/token validation).
- **Webview XSS & `</script>` Breakout Protection (`NotesEditorViewProvider.ts`, `EvolutionMapManager.ts`, `ProjectGraphManager.ts`, `TrackTimelineManager.ts`, `FileHistoryManager.ts`):** Enforces strict per-render `nonce` Content-Security-Policy, escapes `<`/`>` (`\u003c`/`\u003e`) in all inline `<script>` data embeddings, and HTML-escapes dynamic file names, track names, checkpoint names, comments, and attachment filenames before DOM insertion.

---

## Running Storage Integrity Self-Check on Any Project

You can verify any Chronex repository at any time in two ways:
1. **In VS Code:** Command Palette → `Chronex: Verify Chronicle Storage Integrity` (`chronex.verifyStorage`).
2. **Via MCP / Headless CLI:** Call the read-only `chronex_verify_storage` MCP tool (verifies `.chronexed`, all `logs/*.json`, `deltas/` & `logs/` symlink containment, and every referenced chunk offset/length).
